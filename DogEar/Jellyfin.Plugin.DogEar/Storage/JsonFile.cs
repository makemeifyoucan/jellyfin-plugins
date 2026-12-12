using System;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.Json;
using MediaBrowser.Common.Configuration;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Storage;

/// <summary>
/// One JSON file in the plugin's data folder (plugins/configurations/Audiobooks: the plugin's name until 1.8, kept so
/// existing progress, bookmarks and edits stay where they are). Reads tolerate a missing or broken
/// file, and keep a broken one aside (name.unreadable-time) rather than letting the next save overwrite it. Writes go
/// to a temporary file, flushed to disk, that then replaces the real one, one write at a time, so a crash or two saves
/// racing (the timer and a playback stop) can never leave a half-written or older file behind.
/// </summary>
public sealed class JsonFile
{
    private readonly object _writeLock = new();
    private readonly ILogger _logger;
    private long _written;

    public JsonFile(IApplicationPaths paths, string name, ILogger logger)
    {
        _logger = logger;
        Directory = DataDirectory(paths);
        Path = System.IO.Path.Combine(Directory, name);
    }

    public string Directory { get; }

    public string Path { get; }

    /// <summary>The plugin's data folder, created when missing.</summary>
    public static string DataDirectory(IApplicationPaths paths)
    {
        var dir = System.IO.Path.Combine(paths.PluginConfigurationsPath, "Audiobooks");
        System.IO.Directory.CreateDirectory(dir);
        return dir;
    }

    public T? Read<T>(JsonSerializerOptions? options = null)
        where T : class
    {
        if (!File.Exists(Path))
        {
            return null;
        }

        try
        {
            return JsonSerializer.Deserialize<T>(File.ReadAllText(Path), options);
        }
        catch (Exception ex)
        {
            // Everyone's positions or edits may be in there: keep it for a person to look at, then start fresh.
            var kept = Path + ".unreadable-" + DateTime.UtcNow.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture);
            try
            {
                File.Move(Path, kept, false);
                _logger.LogWarning(ex, "DogEar: {Path} is unreadable; kept it as {Kept} and started fresh", Path, kept);
            }
            catch (Exception moveEx) when (moveEx is IOException or UnauthorizedAccessException)
            {
                _logger.LogWarning(ex, "DogEar: {Path} is unreadable and could not be kept aside; starting fresh", Path);
            }

            return null;
        }
    }

    /// <summary>
    /// Writes text serialized by the caller. <paramref name="sequence"/> orders the snapshots: an older one that arrives
    /// after a newer one was written is dropped. Returns false when the write failed.
    /// </summary>
    public bool Write(string json, long sequence = 0)
    {
        lock (_writeLock)
        {
            if (sequence != 0 && sequence <= _written)
            {
                return true; // a newer snapshot is already on disk
            }

            try
            {
                var tmp = Path + ".tmp";
                using (var fs = new FileStream(tmp, FileMode.Create, FileAccess.Write, FileShare.None))
                {
                    var bytes = Encoding.UTF8.GetBytes(json);
                    fs.Write(bytes, 0, bytes.Length);
                    fs.Flush(true); // on disk before it replaces the real file
                }

                File.Move(tmp, Path, true);
                _written = Math.Max(_written, sequence);
                return true;
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "DogEar: could not save {Path}", Path);
                return false;
            }
        }
    }

    /// <summary>Deletes the file. Returns false when it is still there.</summary>
    public bool Delete()
    {
        lock (_writeLock)
        {
            try
            {
                File.Delete(Path);
                return true;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                _logger.LogWarning(ex, "DogEar: could not delete {Path}", Path);
                return false;
            }
        }
    }
}
