using System;
using System.Buffers.Binary;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.WebClientFixes.Api;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Drawing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Picture = (string Path, string? MimeType, System.DateTime DateModified);

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// Jellyfin's image encoder, or its image processor, but for <see cref="EmptyImages"/>. Every other call is passed on as it
/// is. Made as the server runs (DispatchProxy), as <see cref="RemoteSessionsListener"/> is and for its reason.
/// </summary>
public class WholeImages : DispatchProxy, IDisposable
{
    // Held while a kept picture is made or deleted, each for the files whose names fall to it: two of them seldom share one.
    private static readonly Lock[] _making = [.. Enumerable.Range(0, 64).Select(_ => new Lock())];

    // Set as it is made (Before): a DispatchProxy's constructor takes nothing.
    private object _own = null!;
    private FixLog _log = null!;
    private ILogger _logger = null!;
    private IServerApplicationPaths _paths = null!;

    public static T Before<T>(T own, IServiceProvider services)
        where T : class
    {
        var made = Create<T, WholeImages>();
        var images = (WholeImages)(object)made;
        images._own = own;
        images._log = services.GetRequiredService<FixLog>();
        images._logger = services.GetRequiredService<ILogger<WholeImages>>();
        images._paths = services.GetRequiredService<IServerApplicationPaths>();
        return made;
    }

    public void Dispose()
    {
        GC.SuppressFinalize(this);
        (_own as IDisposable)?.Dispose();
    }

    /// <inheritdoc />
    protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
    {
        var call = targetMethod!; // an interface's call always names its method
        if (call.Name == nameof(IImageEncoder.EncodeImage) && args is [string, DateTime, string file, ..] && EmptyImages.IsOn)
        {
            return Encode(file, call, args);
        }

        return call.Name == nameof(IImageProcessor.ProcessImage) && call.ReturnType == typeof(Task<Picture>) && EmptyImages.IsOn
            ? ProcessAsync(call, args)
            : Own(call, args);
    }

    // Whether a picture is there with its end: Skia says nothing of a write that fails (SkiaEncoder.cs 720 and 762). It
    // writes WebP, JPEG and PNG; of anything else, only that something is there: not zeros, as a power cut can leave a file.
    private static bool IsWhole(string file)
    {
        try
        {
            using var picture = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 0);
            if (picture.Length < 12) // no picture is as short
            {
                return false;
            }

            Span<byte> start = stackalloc byte[8], end = stackalloc byte[8];
            picture.ReadExactly(start);
            picture.Seek(-end.Length, SeekOrigin.End);
            picture.ReadExactly(end);
            return start.IndexOfAnyExcept((byte)0) >= 0 && (start.StartsWith("RIFF"u8) ? picture.Length >= BinaryPrimitives.ReadUInt32LittleEndian(start[4..]) + 8L
                : start.StartsWith<byte>([0xFF, 0xD8]) ? end.EndsWith<byte>([0xFF, 0xD9])
                : !start.StartsWith<byte>([0x89, .. "PNG"u8]) || end.SequenceEqual<byte>([.. "IEND"u8, 0xAE, 0x42, 0x60, 0x82]));
        }
        catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException)
        {
            return false;
        }
    }

    private static Lock Making(string file) => _making[(file.GetHashCode(StringComparison.Ordinal) & int.MaxValue) % _making.Length];

    private object? Own(MethodInfo call, object?[]? args) => call.Invoke(_own, BindingFlags.DoNotWrapExceptions, null, args, null);

    // The encoder's call, args[2] being the file it is to write: written under another name first.
    private object? Encode(string file, MethodInfo call, object?[] args)
    {
        lock (Making(file))
        {
            if (IsWhole(file))
            {
                Record("kept a picture asked for twice at once from being sent before it was whole"); // made since Jellyfin looked
                return file;
            }

            var part = $"{file}.{Guid.NewGuid():N}.tmp"; // left by a kill, Clean Cache Directory takes it with the rest
            args[2] = part;
            try
            {
                if (Own(call, args) is var made && !part.Equals(made))
                {
                    return made; // the original, nothing to resize
                }

                if (!IsWhole(part))
                {
                    throw new IOException("The resized picture came out empty or cut off (is the disk full?)"); // Jellyfin sends the original
                }

                File.Move(part, file, overwrite: true); // an empty or cut off one
                return file;
            }
            finally
            {
                if (File.Exists(part)) // its folder may not be there either
                {
                    File.Delete(part);
                }
            }
        }
    }

    // The processor's answer; again, once, where it is a file left empty or cut off.
    private async Task<Picture> ProcessAsync(MethodInfo call, object?[]? args)
    {
        Task<Picture> Process() => (Task<Picture>)Own(call, args)!; // a method that returns a task never returns null
        var image = await Process().ConfigureAwait(false);
        var resized = Path.Combine(_paths.ImageCachePath, "resized-images"); // ImageProcessor.cs 77; the cache path can change
        return image.Path.StartsWith(resized + Path.DirectorySeparatorChar, StringComparison.Ordinal) && MustBeMadeAgain(image.Path) ? await Process().ConfigureAwait(false) : image;
    }

    // Whether a kept picture's file was empty or cut off, and is deleted here, or is gone since Jellyfin found it, as another request
    // deleted it. One made again since the first look stays.
    private bool MustBeMadeAgain(string file)
    {
        try
        {
            if (IsWhole(file))
            {
                return false;
            }

            lock (Making(file))
            {
                if (File.Exists(file) && !IsWhole(file))
                {
                    File.Delete(file);
                    Record("deleted a picture Jellyfin had left empty or cut off, to make it again");
                }
            }

            return true;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _logger.LogWarning(ex, "Web Client Fixes: could not make the picture {File} again", file);
            return false;
        }
    }

    private void Record(string what) => _log.Record(EmptyImages.FixId, "the server", "Jellyfin", what);
}
