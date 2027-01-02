using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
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
/// Where one look settles it, the device reports that Jellyfin fixed the bug and the fix retires at once.
/// Any signed-in user can post a report, naming any device, so turning a fix off takes an administrator's word or that of
/// two users (<see cref="FixState.Agreed"/>); the bug counts from anyone.
/// Every check and watch ends by a set date, and a watch that ends quietly retires the fix for good. While all fixes are
/// off (<see cref="PluginConfiguration.UseFixes"/>) they wait, and end that much later.
/// </summary>
public sealed partial class FixRetirement
{
    public const int CleanNeeded = 5;
    public const int DaysNeeded = 2;

    /// <summary>Clean passes must come from this many devices: one device alone can't retire a fix for everyone.</summary>
    public const int DevicesNeeded = 2;

    /// <summary>Without an administrator's report, this many users must say Jellyfin handled the bug (<see cref="OneUser"/> and the settings page say "a second user").</summary>
    public const int UsersNeeded = 2;

    /// <summary>The most devices a check keeps track of; clean passes from further new devices are ignored.</summary>
    public const int MaxDevicesTracked = 32;
    public const string AutoRetireSwitch = "auto-retire";
    public static readonly TimeSpan CheckFor = TimeSpan.FromDays(30);
    public static readonly TimeSpan WatchFor = TimeSpan.FromDays(30);
    public static readonly TimeSpan CleanSpacing = TimeSpan.FromHours(1);

    // What a check with FixState.NeedsAgreement lacks, for its reason and the log (the settings page has its own words).
    private const string OneUser = "without an administrator's report or a second user's";

    private static readonly JsonSerializerOptions JsonOptions = new() { WriteIndented = true, Converters = { new JsonStringEnumConverter() } };

    private readonly object _lock = new();
    private readonly string _path;
    private readonly ILogger _logger;
    private readonly Func<DateTime> _now;
    private readonly RetirementData _data;
    private readonly IReadOnlyList<FixInfo> _catalog;
    private Version? _jellyfin;

    // The start-up so far went by the switches noted last: once the settings are read it is gone through again.
    private bool _unread;

    public FixRetirement(IApplicationPaths paths, ILogger<FixRetirement> logger)
        : this(JsonFile.PathFor(paths, "retirement.json"), logger, () => DateTime.UtcNow)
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
                return Display(_jellyfin ?? ParseVersion(_data.LastJellyfinVersion));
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
    /// <param name="jellyfin">The Jellyfin version running.</param>
    /// <param name="config">The settings; null while their file can't be read: it goes by those it noted last, and <see cref="SwitchesChanged"/> tells it once they are.</param>
    public void OnStartup(Version jellyfin, PluginConfiguration? config)
    {
        lock (_lock)
        {
            jellyfin = Normalize(jellyfin);
            _jellyfin = jellyfin;
            _unread = config is null;
            var now = _now();
            if (config is not null)
            {
                NoteAllOffLocked(config, now); // first: what follows starts checks and ends those that ran out
                NoteSwitchesLocked(config, now);
            }

            var autoRetire = NotedOn(AutoRetireSwitch);
            var last = ParseVersion(_data.LastJellyfinVersion);
            var shown = Display(jellyfin);
            if (last is not null && jellyfin > last)
            {
                foreach (var info in _catalog)
                {
                    var s = State(info.Id);
                    if (s.Mode is FixMode.Active or FixMode.Checking && autoRetire && NotedOn(info.Id) && info.Checks != FixCatalog.None)
                    {
                        SetMode(info, s, FixMode.Checking, now, now + CheckFor, $"Jellyfin was upgraded from {Display(last)} to {shown}: checking whether it still needs this fix");
                    }
                    else if (s.Mode == FixMode.Watching)
                    {
                        SetMode(info, s, FixMode.Watching, now, now + WatchFor, $"Jellyfin was upgraded to {shown}: off, and devices watch for the bug again");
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
                        SetMode(info, s, FixMode.Active, now, null, $"Jellyfin went back to {shown}, older than {Display(fixedOn) ?? "the version"} that handled the bug: switched back on");
                    }
                    else if (s.Mode == FixMode.Checking)
                    {
                        SetMode(info, s, FixMode.Active, now, null, $"Jellyfin went back to {shown}: checks stopped");
                    }
                }
            }

            // A fix no longer checked (FixCatalog.None since a plugin update) has nothing to settle a check or a watch it
            // was left in: back on.
            foreach (var info in _catalog.Where(i => i.Checks == FixCatalog.None))
            {
                var s = State(info.Id);
                if (s.Mode is FixMode.Checking or FixMode.Watching)
                {
                    SetMode(info, s, FixMode.Active, now, null, "this fix isn't checked any more (a plugin update): on");
                }
            }

            // A FixedIn retires its fix once (FixedInApplied): an admin who turns it back on afterwards keeps it on through
            // restarts. Going back below that Jellyfin clears it, so the next upgrade past it retires the fix again.
            foreach (var info in _catalog)
            {
                var s = State(info.Id);
                if (info.FixedIn is null)
                {
                    continue;
                }

                var fixedIn = Display(info.FixedIn);
                if (jellyfin < Normalize(info.FixedIn))
                {
                    s.FixedInApplied = null;
                }
                else if (autoRetire && s.FixedInApplied != fixedIn)
                {
                    s.FixedInApplied = fixedIn;
                    if (s.Mode != FixMode.Retired)
                    {
                        s.FixedOn = fixedIn;
                        SetMode(info, s, FixMode.Retired, now, null, $"Jellyfin {fixedIn} fixed this bug (the plugin's list of fixes Jellyfin has made)");
                    }
                }
            }

            // Settings unread: an upgrade or a downgrade is still to be gone through by them.
            if (!_unread)
            {
                _data.LastJellyfinVersion = shown;
            }

            ExpireLocked(now);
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

    /// <summary>A device's report; for a fix switched off, or while all are, none is taken.</summary>
    /// <param name="fix">The fix id.</param>
    /// <param name="result">One of <see cref="CheckResult"/>'s results, or an older script's (<see cref="CheckResult.Read"/>).</param>
    /// <param name="deviceId">The device's id, as Jellyfin's claims give it for the request (its Authorization header's, else its sign-in's): one device counts once an hour at most.</param>
    /// <param name="deviceName">The device's name, from the same claims, for the reason shown.</param>
    /// <param name="detail">What the device saw.</param>
    /// <param name="by">Whose report it is.</param>
    /// <returns>False for an unknown fix or result.</returns>
    public bool Report(string fix, string result, string? deviceId, string? deviceName, string? detail, Reporter by) =>
        Take(fix, result, deviceId, deviceName, detail, by);

    /// <summary>What the server saw by itself as it served a device: as <see cref="Report"/>, but nobody needs to agree.</summary>
    /// <returns>False for an unknown fix or result.</returns>
    public bool Record(string fix, string result, string? deviceId, string? deviceName, string? detail) =>
        Take(fix, result, deviceId, deviceName, detail, null);

    // by: whose report it is, null for the server's own.
    private bool Take(string fix, string result, string? deviceId, string? deviceName, string? detail, Reporter? by)
    {
        var info = Find(fix);
        var read = CheckResult.Read(result);
        if (info is null || read is null)
        {
            return false;
        }

        lock (_lock)
        {
            if (_data.OffSince is not null || !NotedOn(info.Id))
            {
                return true; // switched off: a page loaded before still runs it, and still reports
            }

            var now = _now();
            var s = State(fix);
            var version = Display(_jellyfin) ?? s.JellyfinVersion ?? "this version";
            var where = Where(deviceName, detail);
            var changed = false;
            if (s.Mode == FixMode.Checking)
            {
                switch (read)
                {
                    case CheckResult.Bug:
                        SetMode(info, s, FixMode.Active, now, null, $"Jellyfin {version} still needs it{where}: stays on until the next upgrade");
                        changed = true;
                        break;
                    // Only from a fix one look settles: one device alone can't retire a fix checked by clean passes.
                    case CheckResult.Fixed when info.Waiting is not null:
                        changed = Hear(s, by);
                        if (s.Agreed)
                        {
                            s.FixedOn = version;
                            SetMode(info, s, FixMode.Retired, now, null, $"Jellyfin {version} handled it by itself{where}: retired");
                        }

                        break;
                    case CheckResult.Clean when info.Waiting is null:
                        // Heard first: someone else's word counts even where their pass doesn't (a shared browser).
                        changed = Hear(s, by);
                        changed |= CountClean(s, Key(deviceId ?? deviceName), now);
                        if (changed)
                        {
                            WatchIfEnough(info, s, version, now);
                        }

                        break;
                }
            }
            else if (s.Mode == FixMode.Watching && read == CheckResult.Bug)
            {
                SwitchBackOn(info, s, now, $"the bug came back on Jellyfin {version}{where}: switched back on");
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
                SwitchBackOn(info, s, _now(), "turned back on by an admin");
                Save();
            }

            return true;
        }
    }

    /// <summary>The settings were saved: all fixes off or on again pauses or resumes the checks; a fix switched on comes back; retirement switched off sets every fix as its switch says.</summary>
    public void SwitchesChanged(PluginConfiguration config)
    {
        lock (_lock)
        {
            if (_unread)
            {
                OnStartup(_jellyfin!, config); // _unread: set there, with _jellyfin
                return;
            }

            var now = _now();
            if (NoteAllOffLocked(config, now) | NoteSwitchesLocked(config, now))
            {
                Save();
            }
        }
    }

    /// <summary>What the device script runs for each fix switched on.</summary>
    public ScriptModes Modes(PluginConfiguration config)
    {
        var fix = new List<string>();
        var check = new List<string>();
        var watch = new List<string>();
        lock (_lock)
        {
            foreach (var id in config.EnabledFixes())
            {
                switch (ModeLocked(id, config))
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
        }

        return new ScriptModes(fix, check, watch);
    }

    /// <summary>
    /// What a fix runs now (Active, Checking or Watching), as the device script gets it from <see cref="Modes"/>; null when
    /// it doesn't run: switched off (by its own switch, or with all of them), retired, or no such fix. Before retirement exists, a fix switched on is Active.
    /// </summary>
    public static FixMode? ModeOf(string id, PluginConfiguration config, FixRetirement? retirement)
    {
        if (FixCatalog.Find(id) is not { } info || !info.IsOn(config) || !(config.UseFixes || info.ProtectsFiles))
        {
            return null;
        }

        if (retirement is null)
        {
            return FixMode.Active;
        }

        lock (retirement._lock)
        {
            var mode = retirement.ModeLocked(id, config);
            return mode == FixMode.Retired ? null : mode;
        }
    }

    /// <summary>
    /// <see cref="ModeOf"/> for a server-side fix as it runs: with the plugin's settings and the retirement in place.
    /// </summary>
    public static FixMode? ModeNow(string id) => ModeOf(id, Plugin.Config, Current);

    /// <summary>Gets since when all fixes are off (UTC); null while they are on.</summary>
    public DateTime? OffSince
    {
        get
        {
            lock (_lock)
            {
                return _data.OffSince;
            }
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

    /// <summary>Device and user ids aren't kept: a short hash tells them apart.</summary>
    private static string Key(string? id) =>
        string.IsNullOrEmpty(id) ? "?" : Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(id)))[..16];

    /// <summary>Notes who says Jellyfin handled the bug. Returns whether that was new.</summary>
    private static bool Hear(FixState s, Reporter? by)
    {
        if (s.Agreed)
        {
            return false;
        }

        if (by is null || by.IsAdministrator)
        {
            s.Trusted = true;
            return true;
        }

        return s.Users.Add(Key(by.UserId));
    }

    /// <summary>Counts a clean pass, unless its device had one within the hour or is one too many. Returns whether it counted.</summary>
    private static bool CountClean(FixState s, string device, DateTime now)
    {
        if (s.LastCleanByDevice.TryGetValue(device, out var last) && now - last < CleanSpacing)
        {
            return false;
        }

        // Device ids come from the device: past MaxDevicesTracked new ones are ignored, so retirement.json stays small.
        if (!s.LastCleanByDevice.ContainsKey(device) && s.LastCleanByDevice.Count >= MaxDevicesTracked)
        {
            return false;
        }

        s.LastCleanByDevice[device] = now;
        s.Clean++;
        var day = now.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        if (!s.CleanDays.Contains(day))
        {
            s.CleanDays.Add(day);
        }

        return true;
    }

    /// <summary>Turns a checked fix off, to be watched, once its clean passes are enough and enough people agree.</summary>
    private void WatchIfEnough(FixInfo info, FixState s, string version, DateTime now)
    {
        // The devices of this check: LastCleanByDevice starts empty with each check.
        var devices = s.LastCleanByDevice.Count;
        if (s.Clean >= CleanNeeded && s.CleanDays.Count >= DaysNeeded && devices >= DevicesNeeded && s.Agreed)
        {
            s.FixedOn = version;
            SetMode(info, s, FixMode.Watching, now, now + WatchFor, $"Jellyfin {version} handled it by itself {s.Clean} times on {s.CleanDays.Count} days, on {devices} devices: off, and devices watch for the bug");
        }
        else
        {
            _logger.LogDebug("Web Client Fixes: {Fix} handled by Jellyfin {Version} by itself ({Clean} of {Needed}, on {Days} of {DaysNeeded} days, on {Devices} of {DevicesNeeded} devices{Agreement})", info.Name, version, s.Clean, CleanNeeded, s.CleanDays.Count, DaysNeeded, devices, DevicesNeeded, s.Agreed ? string.Empty : ", " + OneUser);
        }
    }

    // All fixes off: checks and watches wait, since nobody watches for the bugs. On again: each ends as much later as it
    // waited, which for one begun meanwhile (a Jellyfin upgrade) is from when it began.
    private bool NoteAllOffLocked(PluginConfiguration config, DateTime now)
    {
        if (config.UseFixes == (_data.OffSince is null))
        {
            return false;
        }

        if (!config.UseFixes)
        {
            _data.OffSince = now;
            _logger.LogInformation("Web Client Fixes: all fixes are off, except those that keep Jellyfin from deleting files; checks wait until they are on again");
            return true;
        }

        foreach (var s in _data.Fixes.Values)
        {
            var waited = now - (s.Since > _data.OffSince ? s.Since : _data.OffSince);
            if (s.Until is { } until && waited > TimeSpan.Zero)
            {
                s.Until = until + waited;
            }
        }

        _logger.LogInformation("Web Client Fixes: the fixes are on again, each as its own switch says, after being off since {Since:yyyy-MM-dd}", _data.OffSince);
        _data.OffSince = null;
        return true;
    }

    // A switch as the settings last had it; one never noted is on, as its default is.
    private bool NotedOn(string id) => !_data.Switches.TryGetValue(id, out var on) || on;

    private bool NoteSwitchesLocked(PluginConfiguration config, DateTime now)
    {
        var changed = false;
        foreach (var info in _catalog)
        {
            var on = info.IsOn(config);
            var known = _data.Switches.TryGetValue(info.Id, out var was);
            if (known && !was && on)
            {
                var s = State(info.Id);
                if (s.Mode != FixMode.Active)
                {
                    SwitchBackOn(info, s, now, "switched on by an admin");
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
                    SwitchBackOn(info, s, now, "automatic retirement was switched off");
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
        if (_data.OffSince is not null)
        {
            return false;
        }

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
                var what = info.Waiting is not null
                    ? "still waiting for " + info.Waiting
                    : $"{s.Clean} of {CleanNeeded} clean passes, on {s.CleanDays.Count} of {DaysNeeded} days, on {s.LastCleanByDevice.Count} of {DevicesNeeded} devices";
                if (s.NeedsAgreement)
                {
                    what += ", " + OneUser;
                }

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

    // On again after a watch, retirement or check: no Jellyfin version handles the bug any more.
    private void SwitchBackOn(FixInfo info, FixState s, DateTime now, string reason)
    {
        s.FixedOn = null;
        SetMode(info, s, FixMode.Active, now, null, reason);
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
            s.Users.Clear();
            s.Trusted = false;
        }

        if (until is null)
        {
            _logger.LogInformation("Web Client Fixes: {Fix} is now {Mode}: {Reason}", info.Name, mode, reason);
        }
        else if (_data.OffSince is not null)
        {
            _logger.LogInformation("Web Client Fixes: {Fix} is now {Mode}, waiting until the fixes are on again: {Reason}", info.Name, mode, reason);
        }
        else
        {
            _logger.LogInformation("Web Client Fixes: {Fix} is now {Mode} until {Until:yyyy-MM-dd} at the latest: {Reason}", info.Name, mode, until, reason);
        }
    }

    // A fix switched on: as retirement has it, or Active while automatic retirement is off.
    private FixMode ModeLocked(string id, PluginConfiguration config) => config.AutoRetire ? State(id).Mode : FixMode.Active;

    private FixState State(string id)
    {
        if (!_data.Fixes.TryGetValue(id, out var s))
        {
            s = new FixState();
            _data.Fixes[id] = s;
        }

        return s;
    }

    private RetirementData Load() =>
        Sanitize(JsonFile.Read<RetirementData>(_path, JsonOptions, _logger, "every fix starts as its switch says") ?? new RetirementData());

    // Up to 0.33 the reason of a check or a watch named its end, which moves while all fixes are off: Until has it.
    [GeneratedRegex(@",? until \d{4}-\d\d-\d\d( at the latest)?$", RegexOptions.CultureInvariant)]
    private static partial Regex EndInReason();

    // A hand-edited file can hold nulls that deserialize without an error: they read as empty.
    private static RetirementData Sanitize(RetirementData data)
    {
        data.Fixes = JsonFile.WithoutNulls(data.Fixes);
        data.Switches ??= new();
        foreach (var s in data.Fixes.Values)
        {
            s.CleanDays ??= new();
            s.LastCleanByDevice ??= new();
            s.Users ??= new();
            if (s.Mode is FixMode.Checking or FixMode.Watching && s.Reason is not null)
            {
                s.Reason = EndInReason().Replace(s.Reason, string.Empty);
            }
        }

        return data;
    }

    private void Save() => JsonFile.Write(_path, _data, JsonOptions, _logger);
}
