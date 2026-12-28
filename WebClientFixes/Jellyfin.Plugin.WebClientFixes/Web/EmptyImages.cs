using System;
using System.Collections.Concurrent;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Drawing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// empty-images, on the server alone (jellyfin #17135). A poster stays blank: Jellyfin resizes a picture the first time a
/// size of it is asked for, straight into the file it keeps it in, and takes that file for the picture as soon as it exists
/// (ImageProcessor.ProcessImage, src/Jellyfin.Drawing/ImageProcessor.cs 195-204, Jellyfin 12.4; SkiaEncoder.EncodeImage).
/// 1. Another request for the same size, meanwhile, is answered with the empty or half-written file: a 200 with no bytes,
///    or a 500. The 200 is one the device may keep for a year (ImageController.cs 1682 and 2032).
/// 2. Jellyfin stopped or killed meanwhile leaves the file empty, and every device gets no picture from then on.
/// Here, <see cref="WholeImages"/> stands before Jellyfin's encoder and its image processor:
/// 1. A picture is written beside its file under a name of its own, and takes the file's name once whole. Requests that
///    came meanwhile each make it, as the one that came first may fail; the first one done stays.
/// 2. An empty file where Jellyfin keeps resized pictures is made again when it is asked for.
/// The same as Jellyfin's own open fix (jellyfin pull request #17420), from outside. Not checked after an upgrade: a
/// Jellyfin with that fix can't be told from one where no two requests met.
/// </summary>
public static class EmptyImages
{
    public const string FixId = "empty-images";

    internal static bool IsOn => Plugin.Config.FixEmptyImages && FixRetirement.ModeNow(FixId) is not null;

    /// <summary>Puts a <see cref="WholeImages"/> before Jellyfin's image encoder and its image processor.</summary>
    /// <param name="services">The server's services, Jellyfin's own already there (made by a factory once another copy of the plugin has been here).</param>
    public static void Register(IServiceCollection services)
    {
        Before<IImageEncoder>(services);
        Before<IImageProcessor>(services);
    }

    private static void Before<T>(IServiceCollection services)
        where T : class
    {
        for (var i = 0; i < services.Count; i++)
        {
            if (services[i] is { IsKeyedService: false, Lifetime: ServiceLifetime.Singleton } own && own.ServiceType == typeof(T)
                && (own.ImplementationType is { } made ? sp => ActivatorUtilities.CreateInstance(sp, made) : own.ImplementationFactory) is { } make)
            {
                services[i] = ServiceDescriptor.Singleton(typeof(T), sp => WholeImages.Before((T)make(sp), sp));
            }
        }
    }
}

/// <summary>
/// Jellyfin's image encoder, or its image processor, but for <see cref="EmptyImages"/>. Every other call is passed on as it
/// is. Made as the server runs (DispatchProxy), as <see cref="RemoteSessionsListener"/> is and for its reason.
/// </summary>
public class WholeImages : DispatchProxy, IDisposable
{
    private static readonly Lock _emptied = new();
    private static readonly ConcurrentDictionary<string, bool> _making = new(); // the files being made, by their path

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
        object? Own() => targetMethod!.Invoke(_own, BindingFlags.DoNotWrapExceptions, null, args, null); // an interface's call always names its method
        if (targetMethod!.Name == nameof(IImageEncoder.EncodeImage) && args is [string, DateTime, string file, ..] && EmptyImages.IsOn)
        {
            return Encode(file, args, Own);
        }

        var answer = Own();
        return targetMethod.Name == nameof(IImageProcessor.ProcessImage) && answer is Task<(string Path, string? MimeType, DateTime DateModified)> image && EmptyImages.IsOn
            ? ProcessAsync(image, () => (Task<(string Path, string? MimeType, DateTime DateModified)>)Own()!)
            : answer;
    }

    // The encoder's call, args[2] being the file it is to write: written under another name first.
    private object? Encode(string file, object?[] args, Func<object?> encode)
    {
        var part = $"{file}.{Guid.NewGuid():N}.tmp"; // left by a kill, Clean Cache Directory takes it with the rest
        args[2] = part;
        var first = _making.TryAdd(file, true);
        if (!first)
        {
            Record("kept a picture asked for twice at once from being sent before it was whole");
        }

        try
        {
            if (encode() is var made && !part.Equals(made))
            {
                return made; // the original, nothing to resize
            }

            if (new FileInfo(part).Length == 0)
            {
                throw new IOException("The resized picture came out empty (is the disk full?)"); // Jellyfin sends the original
            }

            try
            {
                File.Move(part, file);
            }
            catch (IOException) when (File.Exists(file))
            {
                // Another request's is there, as whole. (Two at the same instant can both take the name: the last one stays.)
            }

            return file;
        }
        finally
        {
            if (first)
            {
                _making.TryRemove(file, out _);
            }

            if (File.Exists(part)) // its folder may not be there either
            {
                File.Delete(part);
            }
        }
    }

    // The processor's answer; again, once, where it is a file left empty.
    private async Task<(string Path, string? MimeType, DateTime DateModified)> ProcessAsync(Task<(string Path, string? MimeType, DateTime DateModified)> first, Func<Task<(string Path, string? MimeType, DateTime DateModified)>> again)
    {
        var image = await first.ConfigureAwait(false);
        var resized = Path.Combine(_paths.ImageCachePath, "resized-images"); // ImageProcessor.cs 77; the cache path can change
        return image.Path.StartsWith(resized + Path.DirectorySeparatorChar, StringComparison.Ordinal) && Emptied(image.Path) ? await again().ConfigureAwait(false) : image;
    }

    // Whether the file was empty, and is gone now. One look at a time: a file made again since another request's look stays.
    private bool Emptied(string file)
    {
        try
        {
            if (new FileInfo(file) is not { Exists: true, Length: 0 })
            {
                return false;
            }

            lock (_emptied)
            {
                if (new FileInfo(file) is { Exists: true, Length: 0 })
                {
                    File.Delete(file);
                    Record("made a picture again that Jellyfin had left empty");
                }
            }

            return true;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _logger.LogWarning(ex, "Web Client Fixes: could not delete the empty picture {File}", file);
            return false;
        }
    }

    private void Record(string what) => _log.Record(EmptyImages.FixId, "the server", "Jellyfin", what);
}
