using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Configuration;
using Jellyfin.Plugin.WebClientFixes.Web;
using MediaBrowser.Common.Configuration;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes.Retirement;

/// <summary>
/// Retires fixes Jellyfin no longer needs. After a Jellyfin upgrade each fix that is on is checked: devices report when
/// the situation behind its bug came up and Jellyfin handled it by itself (a clean pass), or when the bug happened.
/// Enough clean passes and no bug turn the fix off while devices keep watching; the bug coming back turns it on again.
/// Every check and watch ends by a set date, and a watch that ends quietly retires the fix for good.
/// </summary>
public sealed class FixRetirement
{
    public const int CleanNeeded = 5;
    public const int DaysNeeded = 2;

    /// <summary>Clean passes must come from this many devices: one device alone can't retire a fix for everyone.</summary>
    public const int DevicesNeeded = 2;

    /// <summary>The most devices a check keeps track of; clean passes from further new devices are ignored.</summary>
    public const int MaxDevicesTracked = 32;
    public const string AutoRetireSwitch = "auto-retire";
    public static readonly TimeSpan CheckFor = TimeSpan.FromDays(30);
    public static readonly TimeSpan WatchFor = TimeSpan.FromDays(30);
    public static readonly TimeSpan CleanSpacing = TimeSpan.FromHours(1);

    private static readonly JsonSerializerOptions JsonOptions = new() { WriteIndented = true, Converters = { new JsonStringEnumConverter() } };

    private readonly object _lock = new();
    private readonly string _path;
    private readonly ILogger _logger;
    private readonly Func<DateTime> _now;
    private readonly RetirementData _data;
    private readonly IReadOnlyList<FixInfo> _catalog;
    private Version? _jellyfin;

    public FixRetirement(IApplicationPaths paths, ILogger<FixRetirement> logger)
        : this(Path.Combine(paths.PluginConfigurationsPath, "WebClientFixes", "retirement.json"), logger, () => DateTime.UtcNow)
    {
    }

    /// <summary>Initializes a new instance of the <see cref="FixRetirement"/> class with a file, clock and list of fixes of its own (tests).</summary>
    public FixRetirement(string path, ILogger logger, Func<DateTime> now, IReadOnlyList<FixInfo>? catalog = null)
    {
        _catalog = catalog ?? FixCatalog.All;
        _path = path;
        _logger = logger;
        _now = now;
        _data = Load();
        Current = this;
    }

    /// <summary>Gets the instance the server runs, for the page injection; null before one exists.</summary>
    public static FixRetirement? Current { get; private set; }

    /// <summary>Gets the Jellyfin version as the settings page shows it.</summary>
    public string? JellyfinVersion
    {
        get
        {
            lock (_lock)
            {
                return _jellyfin is null ? Display(ParseVersion(_data.LastJellyfinVersion)) : Display(_jellyfin);
            }
        }
    }

    /// <summary>"12.4.1" for 12.4.1.0.</summary>
    public static string? Display(Version? v)
    {
        if (v is null)
        {
            return null;
        }

        var n = Normalize(v);
        return n.Revision > 0 ? n.ToString() : n.ToString(3);
    }

    /// <summary>At start-up: an upgrade starts checks, a downgrade brings back fixes it no longer has, known fixes retire.</summary>
    public void OnStartup(Version jellyfin, PluginConfiguration config)
    {
        lock (_lock)
        {
            jellyfin = Normalize(jellyfin);
            _jellyfin = jellyfin;
            var now = _now();
            var last = ParseVersion(_data.LastJellyfinVersion);
            var shown = Display(jellyfin);
            if (last is not null && jellyfin > last)
            {
                foreach (var info in _catalog)
                {
                    var s = State(info.Id);
                    if (s.Mode is FixMode.Active or FixMode.Checking && config.AutoRetire && SwitchOf(config, info.Id) && info.Checks != FixCatalog.None)
                    {
                        SetMode(info, s, FixMode.Checking, now, now + CheckFor, $"Jellyfin was upgraded from {Display(last)} to {shown}: checking whether it still needs this fix, until {(now + CheckFor):yyyy-MM-dd} at the latest");
                    }
                    else if (s.Mode == FixMode.Watching)
                    {
                        SetMode(info, s, FixMode.Watching, now, now + WatchFor, $"Jellyfin was upgraded to {shown}: off, and devices watch for the bug again until {(now + WatchFor):yyyy-MM-dd}");
                    }
                }
            }
            else if (last is not null && jellyfin < last)
            {
                foreach (var info in _catalog)
                {
                    var s = State(info.Id);
                    var fixedOn = ParseVersion(s.FixedOn);
                    if (s.Mode is FixMode.Watching or FixMode.Retired && (fixedOn is null || jellyfin < fixedOn))
                    {
                        s.FixedInApplied = null;
                        SetMode(info, s, FixMode.Active, now, null, $"Jellyfin went back to {shown}, older than {Display(fixedOn) ?? "the version"} that handled the bug: switched back on");
                    }
                    else if (s.Mode == FixMode.Checking)
                    {
                        SetMode(info, s, FixMode.Active, now, null, $"Jellyfin went back to {shown}: checks stopped");
                    }
                }
            }

            // A FixedIn retires its fix once (FixedInApplied): an admin who turns it back on afterwards keeps it on through
            // restarts. Going back below that Jellyfin clears it, so the next upgrade past it retires the fix again.
            foreach (var info in _catalog)
            {
                var s = State(info.Id);
                var fixedIn = info.FixedIn is null ? null : Display(info.FixedIn);
                if (fixedIn is not null && config.AutoRetire && jellyfin >= Normalize(info.FixedIn!) && s.FixedInApplied != fixedIn)
                {
                    s.FixedInApplied = fixedIn;
                    if (s.Mode != FixMode.Retired)
                    {
                        s.FixedOn = fixedIn;
                        SetMode(info, s, FixMode.Retired, now, null, $"Jellyfin {fixedIn} fixed this bug (the plugin's list of fixes Jellyfin has made)");
                    }
                }
            }

            _data.LastJellyfinVersion = Display(jellyfin);
            ExpireLocked(now);
            NoteSwitchesLocked(config, now);
            Save();
        }
    }

    /// <summary>Ends checks and watches that ran out (called hourly).</summary>
    public void Expire()
    {
        lock (_lock)
        {
            if (ExpireLocked(_now()))
            {
                Save();
            }
        }
    }

    /// <summary>A device's report.</summary>
    /// <param name="fix">The fix id.</param>
    /// <param name="result">One of <see cref="CheckResult.All"/>.</param>
    /// <param name="deviceId">The device's id, from its sign-in: one device counts once an hour at most.</param>
    /// <param name="deviceName">The device's name, from its sign-in, for the reason shown.</param>
    /// <param name="detail">What the device saw.</param>
    /// <returns>False for an unknown fix or result.</returns>
    public bool Record(string fix, string result, string? deviceId, string? deviceName, string? detail)
    {
        var info = Find(fix);
        if (info is null || !CheckResult.All.Contains(result))
        {
            return false;
        }

        lock (_lock)
        {
            var now = _now();
            var s = State(fix);
            var version = Display(_jellyfin) ?? s.JellyfinVersion ?? "this version";
            var where = Where(deviceName, detail);
            var changed = false;
            if (s.Mode == FixMode.Checking)
            {
                switch (result)
                {
                    case CheckResult.Bug:
                    case CheckResult.Native:
                        SetMode(info, s, FixMode.Active, now, null, $"Jellyfin {version} still needs it{where}: stays on until the next upgrade");
                        changed = true;
                        break;
                    case CheckResult.JellyfinOwn when info.Checks == FixCatalog.Probe:
                        s.FixedOn = version;
                        SetMode(info, s, FixMode.Retired, now, null, $"Jellyfin {version} uses its own subtitle element in Chromium by itself{where}: retired");
                        changed = true;
                        break;
                    case CheckResult.Clean when info.Checks == FixCatalog.Evidence:
                        changed = CountClean(info, s, Key(deviceId ?? deviceName), version, now);
                        break;
                }
            }
            else if (s.Mode == FixMode.Watching && result is CheckResult.Bug or CheckResult.Native)
            {
                s.FixedOn = null;
                SetMode(info, s, FixMode.Active, now, null, $"the bug came back on Jellyfin {version}{where}: switched back on");
                changed = true;
            }

            if (changed)
            {
                Save();
            }

            return true;
        }
    }

    /// <summary>An admin turns a watched or retired fix back on from the settings page.</summary>
    /// <returns>False for an unknown fix.</returns>
    public bool Restore(string fix)
    {
        var info = Find(fix);
        if (info is null)
        {
            return false;
        }

        lock (_lock)
        {
            var s = State(fix);
            if (s.Mode != FixMode.Active)
            {
                s.FixedOn = null;
                SetMode(info, s, FixMode.Active, _now(), null, "turned back on by an admin");
                Save();
            }

            return true;
        }
    }

    /// <summary>The settings were saved: a fix switched on comes back; retirement switched off sets every fix as its switch says.</summary>
    public void SwitchesChanged(PluginConfiguration config)
    {
        lock (_lock)
        {
            if (NoteSwitchesLocked(config, _now()))
            {
                Save();
            }
        }
    }

    /// <summary>What the device script runs for each fix switched on.</summary>
    public ScriptModes Modes(PluginConfiguration config)
    {
        lock (_lock)
        {
            var fix = new List<string>();
            var check = new List<string>();
            var watch = new List<string>();
            foreach (var id in config.EnabledFixes())
            {
                var mode = config.AutoRetire ? State(id).Mode : FixMode.Active;
                switch (mode)
                {
                    case FixMode.Checking:
                        check.Add(id);
                        break;
                    case FixMode.Watching:
                        watch.Add(id);
                        break;
                    case FixMode.Active:
                        fix.Add(id);
                        break;
                }
            }

            return new ScriptModes(fix, check, watch);
        }
    }

    /// <summary>A copy of every fix's state, for the settings page.</summary>
    public IReadOnlyDictionary<string, FixState> Snapshot()
    {
        lock (_lock)
        {
            return _catalog.ToDictionary(f => f.Id, f => State(f.Id).Copy());
        }
    }

    private FixInfo? Find(string id) => _catalog.FirstOrDefault(f => f.Id == id);

    private static Version Normalize(Version v) => new(v.Major, v.Minor, Math.Max(v.Build, 0), Math.Max(v.Revision, 0));

    private static Version? ParseVersion(string? s) => Version.TryParse(s, out var v) ? Normalize(v) : null;

    private static bool SwitchOf(PluginConfiguration config, string id) => config.EnabledFixes().Contains(id);

    private static string Where(string? deviceName, string? detail)
    {
        var device = FixLog.Clean(deviceName, 60);
        var what = FixLog.Clean(detail, 120);
        var parts = new List<string>();
        if (!string.IsNullOrWhiteSpace(device))
        {
            parts.Add("on " + device);
        }

        if (!string.IsNullOrWhiteSpace(what))
        {
            parts.Add(what);
        }

        return parts.Count == 0 ? string.Empty : " (" + string.Join(": ", parts) + ")";
    }

    /// <summary>Device ids aren't kept: a short hash tells devices apart.</summary>
    private static string Key(string? device) =>
        string.IsNullOrEmpty(device) ? "?" : Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(device)))[..16];

    private bool CountClean(FixInfo info, FixState s, string key, string version, DateTime now)
    {
        if (s.LastCleanByDevice.TryGetValue(key, out var last) && now - last < CleanSpacing)
        {
            return false;
        }

        // Device ids come from the device: past MaxDevicesTracked new ones are ignored, so retirement.json stays small.
        if (!s.LastCleanByDevice.ContainsKey(key) && s.LastCleanByDevice.Count >= MaxDevicesTracked)
        {
            return false;
        }

        s.LastCleanByDevice[key] = now;
        s.Clean++;
        var day = now.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        if (!s.CleanDays.Contains(day))
        {
            s.CleanDays.Add(day);
        }

        // The devices of this check: LastCleanByDevice starts empty with each check.
        var devices = s.LastCleanByDevice.Count;
        if (s.Clean >= CleanNeeded && s.CleanDays.Count >= DaysNeeded && devices >= DevicesNeeded)
        {
            s.FixedOn = version;
            var until = now + WatchFor;
            SetMode(info, s, FixMode.Watching, now, until, $"Jellyfin {version} handled it by itself {s.Clean} times on {s.CleanDays.Count} days, on {devices} devices: off, and devices watch for the bug until {until:yyyy-MM-dd}");
        }
        else
        {
            _logger.LogDebug("Web Client Fixes: {Fix} handled by Jellyfin {Version} by itself ({Clean} of {Needed}, on {Days} of {DaysNeeded} days, on {Devices} of {DevicesNeeded} devices)", info.Name, version, s.Clean, CleanNeeded, s.CleanDays.Count, DaysNeeded, devices, DevicesNeeded);
        }

        return true;
    }

    private bool NoteSwitchesLocked(PluginConfiguration config, DateTime now)
    {
        var changed = false;
        foreach (var info in _catalog)
        {
            var on = SwitchOf(config, info.Id);
            var known = _data.Switches.TryGetValue(info.Id, out var was);
            if (known && !was && on)
            {
                var s = State(info.Id);
                if (s.Mode != FixMode.Active)
                {
                    s.FixedOn = null;
                    SetMode(info, s, FixMode.Active, now, null, "switched on by an admin");
                }
            }

            if (!known || was != on)
            {
                _data.Switches[info.Id] = on;
                changed = true;
            }
        }

        var autoKnown = _data.Switches.TryGetValue(AutoRetireSwitch, out var autoWas);
        if (!config.AutoRetire && (!autoKnown || autoWas))
        {
            foreach (var info in _catalog)
            {
                var s = State(info.Id);
                if (s.Mode != FixMode.Active)
                {
                    s.FixedOn = null;
                    SetMode(info, s, FixMode.Active, now, null, "automatic retirement was switched off");
                    changed = true;
                }
            }
        }

        if (!autoKnown || autoWas != config.AutoRetire)
        {
            _data.Switches[AutoRetireSwitch] = config.AutoRetire;
            changed = true;
        }

        return changed;
    }

    private bool ExpireLocked(DateTime now)
    {
        var changed = false;
        foreach (var info in _catalog)
        {
            var s = State(info.Id);
            if (s.Until is null || now < s.Until)
            {
                continue;
            }

            var version = s.JellyfinVersion ?? "this version";
            if (s.Mode == FixMode.Checking)
            {
                var what = info.Checks == FixCatalog.Probe
                    ? "no device played a video with subtitles in a Chromium browser"
                    : $"{s.Clean} of {CleanNeeded} clean passes, on {s.CleanDays.Count} of {DaysNeeded} days, on {s.LastCleanByDevice.Count} of {DevicesNeeded} devices";
                SetMode(info, s, FixMode.Active, now, null, $"not enough evidence on Jellyfin {version} in {CheckFor.TotalDays:0} days ({what}): stays on, checks ended until the next upgrade");
                changed = true;
            }
            else if (s.Mode == FixMode.Watching)
            {
                SetMode(info, s, FixMode.Retired, now, null, $"no sign of the bug for {WatchFor.TotalDays:0} days since Jellyfin {s.FixedOn ?? version} handled it: retired");
                changed = true;
            }
            else
            {
                s.Until = null;
                changed = true;
            }
        }

        return changed;
    }

    private void SetMode(FixInfo info, FixState s, FixMode mode, DateTime now, DateTime? until, string reason)
    {
        s.Mode = mode;
        s.Since = now;
        s.Until = until;
        s.JellyfinVersion = Display(_jellyfin) ?? s.JellyfinVersion;
        s.Reason = reason;
        if (mode != FixMode.Watching)
        {
            s.Clean = mode == FixMode.Retired ? s.Clean : 0;
            s.CleanDays.Clear();
            s.LastCleanByDevice.Clear();
        }

        _logger.LogInformation("Web Client Fixes: {Fix} is now {Mode}: {Reason}", info.Name, mode, reason);
    }

    private FixState State(string id)
    {
        if (!_data.Fixes.TryGetValue(id, out var s))
        {
            s = new FixState();
            _data.Fixes[id] = s;
        }

        return s;
    }

    private RetirementData Load()
    {
        try
        {
            if (File.Exists(_path))
            {
                return Sanitize(JsonSerializer.Deserialize<RetirementData>(File.ReadAllText(_path), JsonOptions) ?? new RetirementData());
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException or NotSupportedException)
        {
            _logger.LogWarning(ex, "Web Client Fixes: could not read {Path}; every fix starts as its switch says", _path);
        }

        return new RetirementData();
    }

    // A hand-edited file can hold nulls that deserialize without an error: they read as empty.
    private static RetirementData Sanitize(RetirementData data)
    {
        data.Fixes = (data.Fixes ?? new()).Where(p => p.Value is not null).ToDictionary(p => p.Key, p => p.Value);
        data.Switches ??= new();
        foreach (var s in data.Fixes.Values)
        {
            s.CleanDays ??= new();
            s.LastCleanByDevice ??= new();
        }

        return data;
    }

    private void Save()
    {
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
}
