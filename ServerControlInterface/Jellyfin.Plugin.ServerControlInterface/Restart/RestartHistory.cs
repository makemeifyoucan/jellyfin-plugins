using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ServerControlInterface.Restart;

/// <summary>
/// The last restarts, newest last, and the record of a stop in progress, in history.json and stopping.json in the
/// plugin's data folder. Each write goes to a temporary file that then replaces the real one.
/// </summary>
public sealed class RestartHistory
{
    public const int MaxEntries = 30;

    /// <summary>
    /// A restart longer than this isn't a restart's own time: the server was off or asleep for a while, or ran without the
    /// plugin (turned off, or it failed to load), which nothing here tells apart. configPage.html says so (its long()).
    /// </summary>
    public static readonly TimeSpan LongestRestart = TimeSpan.FromMinutes(15);

    private readonly object _lock = new();
    private readonly StateFile<IReadOnlyList<RestartEntry>> _file; // history.json: not written under _lock, which every look takes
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
        _entries = (JsonStateFile.Read<List<RestartEntry>>(FilePath, logger, "starting fresh") ?? new List<RestartEntry>()).Where(e => e is not null).ToList();
        foreach (var e in _entries)
        {
            e.FailedPlugins ??= new List<string>();
        }

        _file = new StateFile<IReadOnlyList<RestartEntry>>(FilePath, null, () => Entries, logger);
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

    public void WriteStopping(StopRecord record) => JsonStateFile.Write(StopPath, record, _logger);

    /// <summary>Reads and removes the record of the last stop, or null when the server didn't stop cleanly.</summary>
    public StopRecord? TakeStopping()
    {
        var record = JsonStateFile.Read<StopRecord>(StopPath, _logger, "taken as a start without a clean stop");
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

    /// <summary>For the end of the service: <see cref="StateFile{T}.FinishAsync"/>.</summary>
    public Task FinishAsync() => _file.FinishAsync();

    public void Add(RestartEntry entry)
    {
        Task saving;
        lock (_lock)
        {
            _entries.Add(entry);
            if (_entries.Count > MaxEntries)
            {
                _entries.RemoveRange(0, _entries.Count - MaxEntries);
            }

            saving = _file.SaveAsync();
        }

        saving.GetAwaiter().GetResult();
    }
}
