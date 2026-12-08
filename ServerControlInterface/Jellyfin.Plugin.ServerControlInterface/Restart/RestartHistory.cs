using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ServerControlInterface.Restart;

/// <summary>Why and when the server last began to stop, written as it stops and read on the next start.</summary>
public sealed class StopRecord
{
    public DateTime AtUtc { get; set; }

    /// <summary>Gets or sets "restart" or "shutdown".</summary>
    public string Kind { get; set; } = "restart";

    /// <summary>Gets or sets who asked for it through this plugin, or null (Jellyfin's own button, another client, Docker).</summary>
    public string? By { get; set; }

    /// <summary>Gets or sets how it was asked for: "now", "idle", "countdown", "at", or null.</summary>
    public string? How { get; set; }
}

/// <summary>One stop and start of the server, as the plugin saw it.</summary>
public sealed class RestartEntry
{
    /// <summary>Gets or sets when the server began to stop, or null when it started without stopping cleanly.</summary>
    public DateTime? StoppedUtc { get; set; }

    public DateTime StartedUtc { get; set; }

    /// <summary>Gets or sets when the server finished starting and answered requests again.</summary>
    public DateTime ReadyUtc { get; set; }

    /// <summary>Gets or sets "restart", "shutdown" (stopped, then started again, as Docker does) or "unexpected" (no clean stop: a crash or power loss).</summary>
    public string Kind { get; set; } = "restart";

    public string? By { get; set; }

    public string? How { get; set; }

    /// <summary>Gets or sets the plugins that failed to load on this start ("Name version").</summary>
    public List<string> FailedPlugins { get; set; } = new();

    /// <summary>Gets the seconds from the start of the stop to ready again, or null without a clean stop.</summary>
    [JsonIgnore]
    public double? Seconds => StoppedUtc is { } stopped ? Math.Max(0, (ReadyUtc - stopped).TotalSeconds) : null;
}

/// <summary>
/// The last restarts, newest last, and the record of a stop in progress, in history.json and stopping.json in the
/// plugin's data folder. Each write goes to a temporary file that then replaces the real one.
/// </summary>
public sealed class RestartHistory
{
    public const int MaxEntries = 30;

    /// <summary>A restart longer than this is a server that was off for a while, not a restart's own time.</summary>
    public static readonly TimeSpan LongestRestart = TimeSpan.FromMinutes(15);

    private static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase, WriteIndented = false };

    private readonly object _lock = new();
    private readonly ILogger _logger;
    private readonly List<RestartEntry> _entries;

    public RestartHistory(string directory, ILogger logger)
    {
        _logger = logger;
        FilePath = Path.Combine(directory, "history.json");
        StopPath = Path.Combine(directory, "stopping.json");
        Existed = File.Exists(FilePath);
        // A file edited by hand can hold null where the rest of the code expects a value: an entry (the typical time,
        // the snapshot and the health check would throw on it), or an entry's plugins.
        _entries = (Read<List<RestartEntry>>(FilePath) ?? new List<RestartEntry>()).Where(e => e is not null).ToList();
        foreach (var e in _entries)
        {
            e.FailedPlugins ??= new List<string>();
        }
    }

    public string FilePath { get; }

    public string StopPath { get; }

    /// <summary>Gets a value indicating whether the plugin had run on this server before this start.</summary>
    public bool Existed { get; }

    public IReadOnlyList<RestartEntry> Entries
    {
        get
        {
            lock (_lock)
            {
                return _entries.ToList();
            }
        }
    }

    /// <summary>
    /// Gets the usual time of a restart: the median of the last 5 restarts, or null before the first. Shutdowns don't
    /// count: the time until the next start is however long the server was left off.
    /// </summary>
    public double? TypicalSeconds
    {
        get
        {
            var recent = Entries.Where(e => e.Kind == "restart" && e.Seconds is { } s && s <= LongestRestart.TotalSeconds)
                .Select(e => e.Seconds!.Value).TakeLast(5).OrderBy(s => s).ToList();
            if (recent.Count == 0)
            {
                return null;
            }

            var m = recent.Count / 2;
            return recent.Count % 2 == 1 ? recent[m] : (recent[m - 1] + recent[m]) / 2;
        }
    }

    public void WriteStopping(StopRecord record)
    {
        Write(StopPath, record);
    }

    /// <summary>Reads and removes the record of the last stop, or null when the server didn't stop cleanly.</summary>
    public StopRecord? TakeStopping()
    {
        var record = Read<StopRecord>(StopPath);
        if (!File.Exists(StopPath))
        {
            return record; // nothing to remove (and, on a first start, no folder yet)
        }

        try
        {
            File.Delete(StopPath);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _logger.LogWarning(ex, "Server Control Interface: couldn't remove {Path}", StopPath);
        }

        return record;
    }

    public void Add(RestartEntry entry)
    {
        List<RestartEntry> copy;
        lock (_lock)
        {
            _entries.Add(entry);
            if (_entries.Count > MaxEntries)
            {
                _entries.RemoveRange(0, _entries.Count - MaxEntries);
            }

            copy = _entries.ToList();
        }

        Write(FilePath, copy);
    }

    private T? Read<T>(string path)
        where T : class
    {
        try
        {
            return File.Exists(path) ? JsonSerializer.Deserialize<T>(File.ReadAllText(path), Json) : null;
        }
        catch (Exception ex) when (ex is JsonException or IOException or UnauthorizedAccessException or NotSupportedException)
        {
            _logger.LogWarning(ex, "Server Control Interface: couldn't read {Path}, starting fresh", path);
            return null;
        }
    }

    private void Write<T>(string path, T value)
    {
        lock (_lock)
        {
            try
            {
                AtomicFile.Write(path, JsonSerializer.SerializeToUtf8Bytes(value, Json));
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                _logger.LogError(ex, "Server Control Interface: couldn't write {Path}", path);
            }
        }
    }
}
