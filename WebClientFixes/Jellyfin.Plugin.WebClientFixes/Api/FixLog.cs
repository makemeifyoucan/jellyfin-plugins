using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Threading;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Controller;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes.Api;

/// <summary>
/// How often, when and where each fix stepped in, for the settings page: in all, and on the Jellyfin version running
/// now (that count starts again after an upgrade, so a fix still stepping in shows Jellyfin still needs it). Kept in
/// applied.json next to retirement.json, so restarts don't clear it: written at most once a minute, and on shutdown.
/// One line in the server log per device and fix at most every 10 minutes.
/// </summary>
public sealed class FixLog : IDisposable
{
    public static readonly TimeSpan LogEvery = TimeSpan.FromMinutes(10);

    /// <summary>The longest the counts wait to be written after a report.</summary>
    public static readonly TimeSpan SaveEvery = TimeSpan.FromMinutes(1);

    private static readonly JsonSerializerOptions JsonOptions = new() { WriteIndented = true };

    /// <summary>Above this many device and fix pairs remembered for the log's spacing, the stale ones are dropped.</summary>
    public const int MaxLogged = 500;

    /// <summary>The most one report counts for: a device reports a fix at most once a minute, with its count since.</summary>
    public const int MaxCount = 1000;

    private readonly object _lock = new();
    private readonly Dictionary<string, DateTime> _logged = new(); // fix|device -> last log line, under _lock
    private readonly Dictionary<string, DateTime> _spaced = new(); // fix|device id -> last counted by RecordSpaced, under _lock
    private readonly ILogger _logger;
    private readonly string? _path;
    private readonly Func<string?> _version;
    private readonly AppliedData _data;
    private DateTime _lastSave = DateTime.MinValue;
    private DateTime _lastRecord = DateTime.MinValue;
    private bool _dirty;
    private Timer? _saveTimer;

    /// <summary>Initializes a new instance of the <see cref="FixLog"/> class in memory only, with no Jellyfin version (tests).</summary>
    public FixLog(ILogger<FixLog> logger)
        : this(logger, null, () => null)
    {
    }

    /// <summary>Initializes a new instance of the <see cref="FixLog"/> class as the server runs it.</summary>
    public FixLog(IApplicationPaths paths, IServerApplicationHost host, ILogger<FixLog> logger)
        : this(logger, Path.Combine(paths.PluginConfigurationsPath, "WebClientFixes", "applied.json"), () => FixRetirement.Display(host.ApplicationVersion))
    {
    }

    /// <summary>Initializes a new instance of the <see cref="FixLog"/> class with a file (null: memory only) and the running Jellyfin version.</summary>
    public FixLog(ILogger logger, string? path, Func<string?> version)
    {
        _logger = logger;
        _path = path;
        _version = version;
        _data = Load();
    }

    /// <summary>Records one report: <paramref name="count"/> times the fix stepped in since the device's last report. Returns false for an unknown fix id.</summary>
    public bool Record(string fix, string? device, string? client, string? detail, DateTime? now = null, int count = 1)
    {
        var info = FixCatalog.Find(fix);
        if (info is null)
        {
            return false;
        }

        var what = info.Logged;

        var at = now ?? DateTime.UtcNow;
        count = Math.Clamp(count, 1, MaxCount); // scripts from before 0.11 send none: once
        // All three come from the device (its sign-in names the device and app): one log line each, nothing forged.
        detail = Clean(detail, 200);
        device = Clean(device, 100);
        client = Clean(client, 100);
        var key = fix + "|" + device;
        bool log;
        lock (_lock)
        {
            if (!_data.Fixes.TryGetValue(fix, out var e))
            {
                e = new AppliedEntry();
                _data.Fixes[fix] = e;
            }

            var version = _version();
            if (e.Version != version)
            {
                e.Version = version;
                e.VersionCount = 0;
                e.VersionSince = at;
            }

            e.Count = Add(e.Count, count);
            e.VersionCount = Add(e.VersionCount, count);
            e.LastUtc = at;
            e.Device = device;
            e.Client = client;
            e.Detail = detail;
            _data.Since ??= at;
            SaveSoonLocked(at);

            // Checked and set together, so reports arriving at once log one line between them.
            log = !_logged.TryGetValue(key, out var last) || at - last >= LogEvery;
            if (log)
            {
                if (_logged.Count > MaxLogged)
                {
                    // Device names come from the device: old entries go, so this can't grow without end.
                    foreach (var old in _logged.Where(p => at - p.Value >= LogEvery).Select(p => p.Key).ToList())
                    {
                        _logged.Remove(old);
                    }
                }

                _logged[key] = at;
            }
        }

        if (log)
        {
            _logger.LogInformation("Web Client Fixes {What} on {Device} ({Client}){Detail}", what, device ?? "a device", client ?? "?", string.IsNullOrEmpty(detail) ? string.Empty : ": " + detail);
        }

        return true;
    }

    /// <summary>
    /// Records a fix stepping in on the server, for one device at most once in <paramref name="every"/> (a refused page is
    /// a dozen refused requests). Returns whether it counted.
    /// </summary>
    public bool RecordSpaced(string fix, string? deviceId, string? device, string? client, string? detail, TimeSpan every, DateTime? now = null)
    {
        if (FixCatalog.Find(fix) is null)
        {
            return false;
        }

        var at = now ?? DateTime.UtcNow;
        var key = fix + "|" + Clean(deviceId ?? device, 100);
        lock (_lock)
        {
            if (_spaced.TryGetValue(key, out var last) && at >= last && at - last < every)
            {
                return false;
            }

            if (_spaced.Count > MaxLogged)
            {
                foreach (var old in _spaced.Where(p => at - p.Value >= every).Select(p => p.Key).ToList())
                {
                    _spaced.Remove(old);
                }
            }

            _spaced[key] = at;
        }

        return Record(fix, device, client, detail, at);
    }

    public IReadOnlyList<FixStatus> Status()
    {
        var config = Plugin.Config;
        var version = _version();
        lock (_lock)
        {
            return FixCatalog.All.Select(f =>
            {
                _data.Fixes.TryGetValue(f.Id, out var e);
                var onThisVersion = e is not null && e.Version == version;
                return new FixStatus(f.Id, f.IsOn(config), e?.Count ?? 0, e?.LastUtc, e?.Device, e?.Client, e?.Detail)
                {
                    Name = f.Name,
                    Checks = f.Checks,
                    CountSince = _data.Since,
                    CountVersion = version,
                    VersionCount = onThisVersion ? e!.VersionCount : 0,
                    VersionSince = onThisVersion ? e!.VersionSince : null
                };
            }).ToList();
        }
    }

    /// <summary>Writes the counts now if any are unsaved (on shutdown, and in tests).</summary>
    public void Flush()
    {
        lock (_lock)
        {
            if (_dirty)
            {
                SaveLocked();
            }
        }
    }

    public void Dispose()
    {
        Flush();
        _saveTimer?.Dispose();
    }

    /// <summary>Capped, with control characters (line breaks included) as spaces.</summary>
    public static string? Clean(string? s, int max)
    {
        if (s is null)
        {
            return null;
        }

        var cut = s.Length > max ? s[..max] : s;
        return string.Create(cut.Length, cut, static (span, source) =>
        {
            for (var i = 0; i < source.Length; i++)
            {
                span[i] = char.IsControl(source[i]) ? ' ' : source[i];
            }
        });
    }

    private static int Add(int total, int count) => total > int.MaxValue - count ? int.MaxValue : total + count;

    // At once if the last write is a minute old, else once the minute is up.
    private void SaveSoonLocked(DateTime at)
    {
        _dirty = true;
        _lastRecord = at;
        if (_path is null)
        {
            return;
        }

        var wait = SaveEvery - (at - _lastSave);
        if (wait <= TimeSpan.Zero)
        {
            SaveLocked();
        }
        else if (_saveTimer is null)
        {
            _saveTimer = new Timer(_ => Flush(), null, wait > SaveEvery ? SaveEvery : wait, Timeout.InfiniteTimeSpan);
        }
    }

    // Counts the minute from the last report the write includes, so a timed write isn't followed by another at once.
    private void SaveLocked()
    {
        _dirty = false;
        _lastSave = _lastRecord;
        _saveTimer?.Dispose();
        _saveTimer = null;
        if (_path is null)
        {
            return;
        }

        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(_path)!);
            var tmp = _path + ".tmp";
            File.WriteAllText(tmp, JsonSerializer.Serialize(_data, JsonOptions));
            File.Move(tmp, _path, true);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _logger.LogWarning(ex, "Web Client Fixes: could not save {Path}", _path);
        }
    }

    private AppliedData Load()
    {
        try
        {
            if (_path is not null && File.Exists(_path))
            {
                var data = JsonSerializer.Deserialize<AppliedData>(File.ReadAllText(_path), JsonOptions) ?? new AppliedData();
                // A hand-edited file can hold nulls that deserialize without an error: they read as empty.
                data.Fixes = (data.Fixes ?? new()).Where(p => p.Value is not null).ToDictionary(p => p.Key, p => p.Value);
                return data;
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException or NotSupportedException)
        {
            _logger.LogWarning(ex, "Web Client Fixes: could not read {Path}; the counts start again", _path);
        }

        return new AppliedData();
    }
}
