using System;
using System.Collections.Concurrent;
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

    /// <summary>The most one report counts for: a device reports a fix at most once a minute, with its count since.</summary>
    public const int MaxCount = 1000;

    /// <summary>The fixes a device may report, with what the log calls them.</summary>
    public static readonly IReadOnlyDictionary<string, string> Fixes = new Dictionary<string, string>
    {
        ["stale-player"] = "cleared the audio player Jellyfin left behind after a video (jellyfin-web #8900)",
        ["nowplaying-stop"] = "kept Now Playing's failing stop handler from blocking Jellyfin's stop cleanup",
        ["wake-audio"] = "woke a suspended audio output",
        ["native-subtitles"] = "used Jellyfin's subtitle element instead of the browser's, whose subtitles vanish in fullscreen (jellyfin-web #6728)",
        ["pause-key"] = "passed the remote's Pause key on to Jellyfin, which has ignored it on LG TVs since 12.0 (jellyfin-web #8484)",
        ["bitrate-cap"] = "raised the Auto quality cap jellyfin-web sets 8 times too low away from home (jellyfin-web #8554)",
        ["subtitle-offset"] = "kept a subtitle offset beyond the slider's 30 s (jellyfin-web #3783)",
        ["dashboard-pages"] = "kept a plugin page list that wasn't a list from crashing the dashboard (jellyfin-web #8190)",
        ["home-refresh"] = "announced the end of a video in the Android app's player, so the home screen refreshes (jellyfin-android #822)",
        ["app-fullscreen"] = "took the Android app out of fullscreen and landscape after a video ended or moved to another device (jellyfin-android #1133)"
    };

    private readonly object _lock = new();
    private readonly ConcurrentDictionary<string, DateTime> _logged = new();
    private readonly ILogger _logger;
    private readonly string? _path;
    private readonly Func<string?> _version;
    private readonly AppliedData _data;
    private DateTime _lastSave = DateTime.MinValue;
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
        if (!Fixes.TryGetValue(fix, out var what))
        {
            return false;
        }

        var at = now ?? DateTime.UtcNow;
        count = Math.Clamp(count, 1, MaxCount); // scripts from before 0.11 send none: once
        // All three come from the device (its sign-in names the device and app): one log line each, nothing forged.
        detail = Clean(detail, 200);
        device = Clean(device, 100);
        client = Clean(client, 100);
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
        }

        var key = fix + "|" + device;
        var last = _logged.GetValueOrDefault(key);
        if (at - last >= LogEvery)
        {
            _logged[key] = at;
            _logger.LogInformation("Web Client Fixes {What} on {Device} ({Client}){Detail}", what, device ?? "a device", client ?? "?", string.IsNullOrEmpty(detail) ? string.Empty : ": " + detail);
        }

        return true;
    }

    public IReadOnlyList<FixStatus> Status()
    {
        var on = Plugin.Config.EnabledFixes();
        var version = _version();
        lock (_lock)
        {
            return Fixes.Keys.Select(id =>
            {
                _data.Fixes.TryGetValue(id, out var e);
                var onThisVersion = e is not null && e.Version == version;
                return new FixStatus(id, on.Contains(id), e?.Count ?? 0, e?.LastUtc, e?.Device, e?.Client, e?.Detail)
                {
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
        if (_path is null)
        {
            return;
        }

        var wait = SaveEvery - (at - _lastSave);
        if (wait <= TimeSpan.Zero)
        {
            SaveLocked();
            _lastSave = at;
        }
        else if (_saveTimer is null)
        {
            _saveTimer = new Timer(_ => Flush(), null, wait > SaveEvery ? SaveEvery : wait, Timeout.InfiniteTimeSpan);
        }
    }

    private void SaveLocked()
    {
        _dirty = false;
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
                return JsonSerializer.Deserialize<AppliedData>(File.ReadAllText(_path), JsonOptions) ?? new AppliedData();
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException or NotSupportedException)
        {
            _logger.LogWarning(ex, "Web Client Fixes: could not read {Path}; the counts start again", _path);
        }

        return new AppliedData();
    }
}

/// <summary>applied.json: the counts, kept across restarts.</summary>
public sealed class AppliedData
{
    /// <summary>Gets or sets when the counts began (the first report).</summary>
    public DateTime? Since { get; set; }

    public Dictionary<string, AppliedEntry> Fixes { get; set; } = new();
}

/// <summary>One fix in applied.json.</summary>
public sealed class AppliedEntry
{
    /// <summary>Gets or sets the times it stepped in, in all.</summary>
    public int Count { get; set; }

    /// <summary>Gets or sets the Jellyfin version <see cref="VersionCount"/> counts on.</summary>
    public string? Version { get; set; }

    /// <summary>Gets or sets the times it stepped in on <see cref="Version"/>.</summary>
    public int VersionCount { get; set; }

    /// <summary>Gets or sets the first report on <see cref="Version"/>.</summary>
    public DateTime? VersionSince { get; set; }

    public DateTime? LastUtc { get; set; }

    public string? Device { get; set; }

    public string? Client { get; set; }

    public string? Detail { get; set; }
}

/// <summary>One fix on the settings page: when it last stepped in, and where retirement has it.</summary>
public sealed record FixStatus(string Id, bool Enabled, int Count, DateTime? LastUtc, string? LastDevice, string? LastClient, string? LastDetail)
{
    /// <summary>Gets the retirement mode: Active, Checking, Watching or Retired.</summary>
    public string Mode { get; init; } = "Active";

    public DateTime? Since { get; init; }

    /// <summary>Gets when the current check or watch ends at the latest.</summary>
    public DateTime? Until { get; init; }

    /// <summary>Gets the clean passes counted in the current check.</summary>
    public int Clean { get; init; }

    public int CleanDays { get; init; }

    /// <summary>Gets the devices the clean passes of the current check came from.</summary>
    public int CleanDevices { get; init; }

    /// <summary>Gets when <see cref="FixStatus.Count"/> began counting.</summary>
    public DateTime? CountSince { get; init; }

    /// <summary>Gets the Jellyfin version <see cref="VersionCount"/> counts on: the one running.</summary>
    public string? CountVersion { get; init; }

    /// <summary>Gets the times it stepped in on the Jellyfin version running.</summary>
    public int VersionCount { get; init; }

    /// <summary>Gets the first time it stepped in on the Jellyfin version running.</summary>
    public DateTime? VersionSince { get; init; }

    public string? Reason { get; init; }

    /// <summary>Gets how devices check the fix after an upgrade: "evidence" (clean passes and bugs) or "probe".</summary>
    public string? Checks { get; init; }

    /// <summary>Gets the Jellyfin version the server runs.</summary>
    public string? JellyfinVersion { get; init; }

    /// <summary>Gets a value indicating whether automatic retirement is on.</summary>
    public bool AutoRetire { get; init; }
}
