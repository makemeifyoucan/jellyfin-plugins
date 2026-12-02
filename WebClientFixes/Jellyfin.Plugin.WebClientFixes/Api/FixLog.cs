using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes.Api;

/// <summary>
/// When and where each fix last stepped in, since the server started, for the settings page; and one line in the
/// server log per device and fix at most every 10 minutes. A fix that no longer steps in after a Jellyfin update is
/// one Jellyfin has fixed.
/// </summary>
public sealed class FixLog
{
    public static readonly TimeSpan LogEvery = TimeSpan.FromMinutes(10);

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
        ["dashboard-pages"] = "kept a plugin page list that wasn't a list from crashing the dashboard (jellyfin-web #8190)"
    };

    private readonly ConcurrentDictionary<string, Entry> _entries = new();
    private readonly ConcurrentDictionary<string, DateTime> _logged = new();
    private readonly ILogger<FixLog> _logger;

    public FixLog(ILogger<FixLog> logger)
    {
        _logger = logger;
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
        _entries.AddOrUpdate(
            fix,
            _ => new Entry(count, at, device, client, detail),
            (_, e) => new Entry(e.Count + count, at, device, client, detail));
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
        return Fixes.Keys.Select(id =>
        {
            _entries.TryGetValue(id, out var e);
            return new FixStatus(id, on.Contains(id), e?.Count ?? 0, e?.LastUtc, e?.Device, e?.Client, e?.Detail);
        }).ToList();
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

    private sealed record Entry(int Count, DateTime LastUtc, string? Device, string? Client, string? Detail);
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

    public string? Reason { get; init; }

    /// <summary>Gets how devices check the fix after an upgrade: "evidence" (clean passes and bugs) or "probe".</summary>
    public string? Checks { get; init; }

    /// <summary>Gets the Jellyfin version the server runs.</summary>
    public string? JellyfinVersion { get; init; }

    /// <summary>Gets a value indicating whether automatic retirement is on.</summary>
    public bool AutoRetire { get; init; }
}
