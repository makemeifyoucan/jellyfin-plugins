using System.Net;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Security.Claims;
using System.Text;
using System.Text.Encodings.Web;
using Jellyfin.Data;
using Jellyfin.Database.Implementations.Enums;
using Jellyfin.Plugin.WebClientFixes;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Configuration;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using Jellyfin.Plugin.WebClientFixes.Web;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Net;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Controller.Dto;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Serialization;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using AccessSchedule = Jellyfin.Database.Implementations.Entities.AccessSchedule;
using BaseItemDto = MediaBrowser.Model.Dto.BaseItemDto;
using JfUser = Jellyfin.Database.Implementations.Entities.User;
using SaveReason = MediaBrowser.Model.Entities.UserDataSaveReason;
using UpdateUserItemDataDto = MediaBrowser.Model.Dto.UpdateUserItemDataDto;
using UserItemDataDto = MediaBrowser.Model.Dto.UserItemDataDto;
using HwAccel = MediaBrowser.Model.Entities.HardwareAccelerationType;
using TranscodingInfo = MediaBrowser.Model.Session.TranscodingInfo;

int pass = 0, fail = 0;
void Check(string name, bool ok, string? detail = null)
{
    if (ok) { pass++; } else { fail++; Console.WriteLine($"FAIL {name} {detail}"); }
}

// A check of one value against the one expected: a failure shows both.
void CheckEqual(string name, string actual, string expected) => Check(name, actual == expected, $"got {actual}, expected {expected}");

// ---------------- Settings -> fixes in the script URL
var cfg = Plugin.Config;
// Every fix's id in catalogue order (the order the script runs them in), and that list without the ones switched off.
const string AllIds = "stale-player,wake-audio,audio-route,bitrate-cap,home-refresh,app-fullscreen,app-links,app-autoplay,app-bitrate,cast-rejoin,app-script-cache,app-notification,nowplaying-stop,mouse-cursor,home-empty,pause-key,tv-header,tv-guide-scroll,native-subtitles,letter-bar,card-overlay,kde-media-keys,episode-end,queue-space,subtitle-offset,dashboard-pages,sidebar-links,user-policy,dashboard-live,sessions-hardware,library-add-scan,library-options,home-rows,shuffle-order,repeat-mode,library-flash,back-place,random-sort,stream-position,stream-speed,stream-stop,stream-early,next-stop,early-tracks,early-pause,playing-favorite,late-stop,audio-fade,still-watching,server-name,ui-language,movie-posters,cast-repair,parental-refusal,keep-sign-in";
string Enabled() => string.Join(",", cfg.EnabledFixes());
Check("config: all on by default, in catalogue order", Enabled() == AllIds && string.Join(",", FixCatalog.All.Select(f => f.Id)) == AllIds, Enabled());
// Every switch turns off one fix, its own, and every fix has one (each release from 0.10 on added some).
var fixesSwitched = new List<string>();
var switchOf = new Dictionary<string, string>();
foreach (var p in typeof(PluginConfiguration).GetProperties().Where(p => p.PropertyType == typeof(bool) && p.Name != nameof(PluginConfiguration.AutoRetire)))
{
    p.SetValue(cfg, false);
    var off = AllIds.Split(',').Except(cfg.EnabledFixes()).ToList();
    p.SetValue(cfg, true);
    Check($"config: {p.Name} switches off one fix, its own", off.Count == 1 && !fixesSwitched.Contains(off[0]), string.Join(",", off));
    fixesSwitched.AddRange(off);
    if (off.Count == 1)
    {
        switchOf[off[0]] = p.Name;
    }
}

Check("config: every fix has its own switch", fixesSwitched.Count == FixCatalog.All.Count && Enabled() == AllIds, string.Join(",", fixesSwitched));
// Every fix is named and logged with the issue it works around (nineteen were never reported to Jellyfin), and checked for
// evidence before it retires but for those with nothing to watch without letting the bug happen (app-links,
// app-notification, dashboard-pages, sidebar-links, early-pause, still-watching, keep-sign-in); native-subtitles' check is settled by one look,
// which its Waiting says it waits for.
var unreported = new[] { "wake-audio", "audio-route", "nowplaying-stop", "sidebar-links", "user-policy", "app-script-cache", "home-empty", "app-notification", "stream-speed", "stream-stop", "audio-fade", "stream-early", "next-stop", "early-tracks", "early-pause", "queue-space", "sessions-hardware", "library-add-scan", "late-stop" };
Check("catalogue: every fix named, logged with its issue", FixCatalog.All.All(f => f.Name.Length > 0 && (unreported.Contains(f.Id) ? f.Logged.Length > 0 : f.Logged.Contains('#'))) && FixCatalog.All.Select(f => f.Name).Distinct().Count() == FixCatalog.All.Count);
CheckEqual("catalogue: evidence-checked but app-links, app-script-cache, app-notification, dashboard-pages, sidebar-links, library-options, early-pause, still-watching and keep-sign-in (none)", string.Join(",", FixCatalog.All.Where(f => f.Checks != FixCatalog.Evidence).Select(f => f.Id + ":" + f.Checks)), "app-links:none,app-script-cache:none,app-notification:none,dashboard-pages:none,sidebar-links:none,library-options:none,early-pause:none,still-watching:none,keep-sign-in:none");
Check("0.17.1 catalogue: only native-subtitles is settled by one look, and says what it waits for", string.Join(",", FixCatalog.All.Where(f => f.Waiting is not null).Select(f => f.Id + ":" + f.Waiting)) == "native-subtitles:a video with subtitles in a Chromium browser on a computer");
// ---------------- Inject (pure)
const string Page = "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><script defer src=\"main.jellyfin.bundle.js\"></script></head><body><div id=\"reactRoot\"></div></body></html>";
var injected = FixesInjectionStartupFilter.Inject(Page, "1.0.0.0", ScriptModes.AllFix(new[] { "stale-player", "wake-audio" }));
Check("inject: tag with version and fixes", injected.Contains("<script defer src=\"../WebClientFixes/fixes.js?v=1.0.0.0\" data-f=\"stale-player,wake-audio\"></script>", StringComparison.Ordinal), injected);
Check("inject: ahead of jellyfin-web", injected.IndexOf("fixes.js", StringComparison.Ordinal) < injected.IndexOf("main.jellyfin.bundle.js", StringComparison.Ordinal));
Check("inject: once", FixesInjectionStartupFilter.Inject(injected, "1.0.0.0", ScriptModes.AllFix(new[] { "x" })) == injected);
var withModes = FixesInjectionStartupFilter.Inject(Page, "0.10.0.0", new ScriptModes(new[] { "wake-audio" }, new[] { "stale-player", "native-subtitles" }, new[] { "nowplaying-stop" }));
Check("0.14: modes in data attributes: data-f repair, data-c check, data-w watch; the URL only the version", withModes.Contains("fixes.js?v=0.10.0.0\" data-f=\"wake-audio\" data-c=\"stale-player,native-subtitles\" data-w=\"nowplaying-stop\"></script>", StringComparison.Ordinal), withModes);
Check("0.14: nothing checked or watched: no data-c or data-w", FixesInjectionStartupFilter.Inject(Page, "1", ScriptModes.AllFix(new[] { "wake-audio" })).Contains("fixes.js?v=1\" data-f=\"wake-audio\"></script>", StringComparison.Ordinal));

// ---------------- FixLog
var logger = new ListLogger();
var log = new FixLog(logger);
var t0 = new DateTime(2026, 11, 30, 12, 0, 0, DateTimeKind.Utc);
Check("log: unknown fix refused", !log.Record("made-up", "phone", "Jellyfin Android", null, t0));
Check("log: known fix kept", log.Record("stale-player", "phone", "Jellyfin Android", "before play (Html Audio Player)", t0));
log.Record("stale-player", "phone", "Jellyfin Android", "idle", t0.AddMinutes(2));
var st = log.Status().Single(s => s.Id == "stale-player");
Check("log: count, last time, device and detail", st.Count == 2 && st.LastUtc == t0.AddMinutes(2) && st.LastDevice == "phone" && st.LastDetail == "idle" && st.Enabled);
Check("log: one server log line per device and fix per 10 minutes", logger.Lines.Count == 1 && logger.Lines[0].Contains("#8900", StringComparison.Ordinal) && logger.Lines[0].Contains("phone", StringComparison.Ordinal), string.Join(" | ", logger.Lines));
log.Record("stale-player", "tablet", "Jellyfin Android", null, t0.AddMinutes(3));
log.Record("stale-player", "phone", "Jellyfin Android", null, t0.AddMinutes(11));
Check("log: another device, or 10 minutes later, logs again", logger.Lines.Count == 3);
Check("log: every fix listed, untouched ones with no time", log.Status().Count == FixCatalog.All.Count && log.Status().Single(s => s.Id == "wake-audio").LastUtc is null);
// Each fix's reports are kept and logged with the issue it works around. One check per row, its reports recorded in
// order on a log of their own: each report's fix, device, app and detail, then the issue its log line names.
var issueChecks = new (string Name, (string Fix, string Device, string Client, string Detail, string Issue)[] Reports)[]
{
    ("0.10: native-subtitles reports are kept and logged with its issue", new[] { ("native-subtitles", "desk", "Jellyfin Web", "subtitle styling Auto: Jellyfin's subtitle element (Chrome 157)", "#6728") }),
    ("0.11: pause-key reports are kept and logged with its issue", new[] { ("pause-key", "Living Room TV", "Jellyfin for webOS", "the remote's Pause key (keyCode 19, no code) passed on as Pause", "#8484") }),
    ("0.12: bitrate-cap reports are kept and logged with its issue", new[] { ("bitrate-cap", "Pixel 10 Pro", "Jellyfin Android", "Auto video quality on a 100 Mbps link: 28 Mbps, where Jellyfin's cap stops at 8.75", "#8554") }),
    ("0.13: subtitle-offset and dashboard-pages reports are kept and logged with their issues", new[]
    {
        ("subtitle-offset", "desk", "Jellyfin Web", "subtitle offset 45 s kept", "#3783"),
        ("dashboard-pages", "desk", "Jellyfin Web", "the plugin page list came back as an empty answer", "#8190"),
    }),
    ("0.14: home-refresh and app-fullscreen reports are kept and logged with their issues", new[]
    {
        ("home-refresh", "Pixel 8", "Jellyfin Android", "announced the end of \"Episode 1\"", "#822"),
        ("app-fullscreen", "Pixel 8", "Jellyfin Android", "left fullscreen: playback moved to Chromecast", "#1133"),
    }),
    ("0.16: tv-header reports are kept and logged with its issue", new[] { ("tv-header", "Living Room TV", "Jellyfin for webOS", "kept the TV layout's header after Settings › Display was saved on Auto", "#8868") }),
    ("tv-guide-scroll reports are kept and logged with its issue", new[] { ("tv-guide-scroll", "Living Room TV", "Jellyfin for webOS", "centred the focused row (708-767 px) in the guide at 514 px, where Jellyfin would have scrolled to 27 px", "#5705") }),
    ("0.17: cast-rejoin and cast-repair reports are kept and logged with their issues", new[]
    {
        ("cast-rejoin", "Pixel 8", "Jellyfin Android", "kept the casting controls when the app reconnected to the Chromecast it was casting to (held back Jellyfin's Identify)", "#459"),
        ("cast-repair", "Desk", "Jellyfin Web", "took the Chromecast back as the player: its session from before was still connected", "#1842"),
    }),
};
foreach (var (name, reports) in issueChecks)
{
    var issueLogger = new ListLogger();
    var issueLog = new FixLog(issueLogger);
    var kept = reports.All(x => issueLog.Record(x.Fix, x.Device, x.Client, x.Detail, t0));
    Check(name, kept && issueLogger.Lines.Count == reports.Length && reports.Select((x, i) => issueLogger.Lines[i].Contains(x.Issue, StringComparison.Ordinal)).All(c => c), string.Join(" | ", issueLogger.Lines));
}

var countLog = new FixLog(NullLogger<FixLog>.Instance);
countLog.Record("pause-key", "tv", "Jellyfin for webOS", "first", t0);
countLog.Record("pause-key", "tv", "Jellyfin for webOS", "latest", t0.AddMinutes(1), 4);
var counted = countLog.Status().Single(s => s.Id == "pause-key");
Check("0.11 log: a report counts the steps since the device's last one", counted.Count == 5 && counted.LastDetail == "latest", $"{counted.Count} {counted.LastDetail}");
countLog.Record("pause-key", "tv", null, null, t0.AddMinutes(2), 0);
countLog.Record("pause-key", "tv", null, null, t0.AddMinutes(3), -7);
countLog.Record("pause-key", "tv", null, null, t0.AddMinutes(4), int.MaxValue);
Check("0.11 log: a count under 1 counts once, and one report counts 1000 at most", countLog.Status().Single(s => s.Id == "pause-key").Count == 5 + 1 + 1 + FixLog.MaxCount);
// 0.14: the counts are kept across restarts, in all and on the Jellyfin version running
var countsDir = Directory.CreateTempSubdirectory().FullName;
var countsFile = Path.Combine(countsDir, "WebClientFixes", "applied.json");
var running = "12.4.0";
FixLog Counts() => new(NullLogger<FixLog>.Instance, countsFile, () => running);
var c1 = Counts();
c1.Record("wake-audio", "Pixel 8", "Jellyfin Android", "play (was suspended)", t0, 2);
Check("0.14 counts: the first report is written at once", File.Exists(countsFile) && File.ReadAllText(countsFile).Contains("\"Count\": 2", StringComparison.Ordinal), File.Exists(countsFile) ? File.ReadAllText(countsFile) : "no file");
c1.Record("wake-audio", "Pixel 8", "Jellyfin Android", "playing", t0.AddSeconds(20), 3);
Check("0.14 counts: reports within a minute wait (at most one write a minute)", File.ReadAllText(countsFile).Contains("\"Count\": 2", StringComparison.Ordinal));
c1.Flush();
var c2 = Counts();
var w1 = c2.Status().Single(x => x.Id == "wake-audio");
Check("0.14 counts: a restart keeps them (count, last time, device, detail)", w1.Count == 5 && w1.VersionCount == 5 && w1.CountVersion == "12.4.0" && w1.LastUtc == t0.AddSeconds(20) && w1.LastDevice == "Pixel 8" && w1.LastDetail == "playing" && w1.CountSince == t0, $"{w1.Count} {w1.VersionCount} {w1.CountVersion} {w1.LastUtc} {w1.CountSince}");
running = "12.5.0";
var w2 = c2.Status().Single(x => x.Id == "wake-audio");
Check("0.14 counts: after an upgrade, none yet on the new version; the total stays", w2.Count == 5 && w2.VersionCount == 0 && w2.CountVersion == "12.5.0" && w2.VersionSince is null);
c2.Record("wake-audio", "Pixel 8", "Jellyfin Android", "play", t0.AddDays(1));
var w3 = c2.Status().Single(x => x.Id == "wake-audio");
Check("0.14 counts: ...stepping in on the new version counts there from 1", w3.Count == 6 && w3.VersionCount == 1 && w3.VersionSince == t0.AddDays(1));
c2.Dispose();
Check("0.14 counts: shutdown writes what's unsaved", Counts().Status().Single(x => x.Id == "wake-audio").Count == 6);
Check("0.14 counts: untouched fixes show nothing", Counts().Status().Single(x => x.Id == "pause-key") is { Count: 0, VersionCount: 0, LastUtc: null });
// After a timed write (here Flush, as the timer would), the minute counts from the last report it included.
var cadenceFile = Path.Combine(countsDir, "cadence", "applied.json");
var c4 = new FixLog(NullLogger<FixLog>.Instance, cadenceFile, () => running);
c4.Record("pause-key", "tv", null, null, t0);
c4.Record("pause-key", "tv", null, null, t0.AddSeconds(50));
c4.Flush();
c4.Record("pause-key", "tv", null, null, t0.AddSeconds(70));
Check("0.14 counts: a report 20 s after the last written one waits (no second write at once after a timed one)", File.ReadAllText(cadenceFile).Contains("\"Count\": 2", StringComparison.Ordinal), File.ReadAllText(cadenceFile));
c4.Dispose();
File.WriteAllText(countsFile, "{ not json");
var countsWarn = new ListLogger();
var c3 = new FixLog(countsWarn, countsFile, () => running);
Check("0.14 counts: an unreadable file: the counts start again, with a warning", c3.Status().All(x => x.Count == 0) && countsWarn.Lines.Any(l => l.Contains("could not read", StringComparison.Ordinal)));
log.Record("wake-audio", "phone", null, new string('x', 500), t0);
Check("log: long details trimmed", log.Status().Single(s => s.Id == "wake-audio").LastDetail!.Length == 200);
log.Record("wake-audio", "phone\nINFO forged", "app", "line one\r\nline two", t0.AddHours(1));
var cleaned = log.Status().Single(s => s.Id == "wake-audio");
Check("1.0.1: device text can't start new log lines", cleaned.LastDetail == "line one  line two" && cleaned.LastDevice == "phone INFO forged" && logger.Lines.All(l => !l.Contains('\n')), cleaned.LastDetail);
// 0.15: reports of one fix from one device arriving at the same moment log one line (the spacing is checked and set
// under one lock), and all count.
var raceLogger = new CountingLogger();
var raceLog = new FixLog(raceLogger, null, () => null);
var raceCounts = 0;
const int raceRounds = 200;
for (var round = 0; round < raceRounds; round++)
{
    var start = new ManualResetEventSlim();
    var reporters = Enumerable.Range(0, 8).Select(_ => Task.Run(() => { start.Wait(); raceLog.Record("wake-audio", "phone " + round, "app", null, t0); })).ToArray();
    start.Set();
    Task.WaitAll(reporters);
    raceCounts += 8;
}

Check("0.15 log: reports arriving at once log one line per device, and all count", raceLogger.Count == raceRounds && raceLog.Status().Single(x => x.Id == "wake-audio").Count == raceCounts, $"{raceLogger.Count} lines for {raceRounds} devices");

// ---------------- Retirement (0.10): checks after a Jellyfin upgrade, with a clock of its own
var dir = Directory.CreateTempSubdirectory().FullName;
var file = Path.Combine(dir, "WebClientFixes", "retirement.json");
var now = new DateTime(2026, 12, 1, 10, 0, 0, DateTimeKind.Utc);
var rlog = new ListLogger();
FixRetirement R(IReadOnlyList<FixInfo>? catalog = null) => new(file, rlog, () => now, catalog);
// A retirement of its own, in <dir>/<name>/retirement.json: rlog and now unless given another log or clock.
FixRetirement Retirement(string name, IReadOnlyList<FixInfo>? catalog = null, Func<DateTime>? clock = null, ILogger? logger = null) =>
    new(Path.Combine(dir, name, "retirement.json"), logger ?? rlog, clock ?? (() => now), catalog);
// The catalogue with one fix changed, as a later plugin version might list it.
IReadOnlyList<FixInfo> CatalogWith(string id, Func<FixInfo, FixInfo> change) => FixCatalog.All.Select(f => f.Id == id ? change(f) : f).ToList();
// A retirement of its own (<id>-retired) whose catalogue lists the fix as fixed in Jellyfin 12.12, started on 12.12.0.
FixRetirement RetiredByJellyfin(string id, Func<DateTime>? clock = null)
{
    var retired = Retirement(id + "-retired", CatalogWith(id, f => f with { FixedIn = new Version(12, 12) }), clock);
    retired.OnStartup(new Version(12, 12, 0), cfg);
    return retired;
}

FixState S(FixRetirement x, string id) => x.Snapshot()[id];
// Sets every fix's switch (the Fix* settings and WakeAudio) but the ones named.
void Switches(PluginConfiguration c, bool on, params string[] except)
{
    foreach (var prop in typeof(PluginConfiguration).GetProperties().Where(p => p.PropertyType == typeof(bool) && (p.Name.StartsWith("Fix", StringComparison.Ordinal) || p.Name == "WakeAudio") && !except.Contains(p.Name)))
    {
        prop.SetValue(c, on);
    }
}

string Modes(FixRetirement x, PluginConfiguration c)
{
    var m = x.Modes(c);
    return $"f={string.Join(',', m.Fix)} c={string.Join(',', m.Check)} w={string.Join(',', m.Watch)}";
}

const string All4 = "stale-player,wake-audio,nowplaying-stop,native-subtitles";
// The walkthrough below spells out the first four fixes' modes, so it runs with the later fixes switched off.
var conf = new PluginConfiguration();
Switches(conf, false, nameof(conf.FixStalePlayer), nameof(conf.WakeAudio), nameof(conf.FixNowPlayingStop), nameof(conf.FixNativeSubtitles));
var r = R();
r.OnStartup(new Version(12, 4, 0, 0), conf);
Check("retire: first run only notes the version", r.Snapshot().Values.All(s => s.Mode == FixMode.Active) && r.JellyfinVersion == "12.4.0" && File.Exists(file));
CheckEqual("retire: every fix repairs", Modes(r, conf), $"f={All4} c= w=");
now = now.AddHours(5);
r = R();
r.OnStartup(new Version(12, 4, 0), conf);
Check("retire: a restart on the same version changes nothing", r.Snapshot().Values.All(s => s.Mode == FixMode.Active));

conf.WakeAudio = false;
r.SwitchesChanged(conf);
now = now.AddDays(1);
r = R();
r.OnStartup(new Version(12, 5, 0), conf);
var sp = S(r, "stale-player");
Check("retire: an upgrade checks every fix switched on", sp.Mode == FixMode.Checking && S(r, "native-subtitles").Mode == FixMode.Checking && sp.Until == now + FixRetirement.CheckFor && sp.Reason!.Contains("from 12.4.0 to 12.5.0", StringComparison.Ordinal), sp.Reason);
Check("retire: a fix switched off isn't checked", S(r, "wake-audio").Mode == FixMode.Active);
CheckEqual("retire: checked fixes ride in c= (still repairing), the one off in none", Modes(r, conf), "f= c=stale-player,nowplaying-stop,native-subtitles w=");
Check("retire: logged", rlog.Lines.Any(l => l.Contains("No audio after a video (Android) is now Checking", StringComparison.Ordinal)), string.Join(" | ", rlog.Lines));

Check("retire: unknown fix or result refused", !r.Record("made-up", "clean", "d1", "Test Phone", null) && !r.Record("stale-player", "fine", "d1", "Test Phone", null));
r.Record("stale-player", "clean", "d1", "Test Phone", null);
r.Record("stale-player", "clean", "d1", "Test Phone", null);
Check("retire: one device counts once an hour", S(r, "stale-player").Clean == 1);
now = now.AddHours(2);
r.Record("stale-player", "clean", "d1", "Test Phone", null);
r.Record("stale-player", "clean", "d2", "Test Tablet", null);
r.Record("stale-player", "clean", "d3", "Test Tablet 2", null);
r.Record("stale-player", "clean", "d4", "Test Tablet 3", null);
Check("retire: five clean passes on one day aren't enough", S(r, "stale-player").Mode == FixMode.Checking && S(r, "stale-player").Clean == 5 && S(r, "stale-player").CleanDays.Count == 1);
Check("retire: device ids aren't kept", !File.ReadAllText(file).Contains("\"d1\"", StringComparison.Ordinal));
now = now.AddDays(1);
r.Record("stale-player", "clean", "d1", "Test Phone", null);
sp = S(r, "stale-player");
Check("retire: ...on a second day: off, and watched", sp.Mode == FixMode.Watching && sp.Until == now + FixRetirement.WatchFor && sp.FixedOn == "12.5.0" && sp.Reason!.Contains("6 times on 2 days", StringComparison.Ordinal), sp.Reason);
CheckEqual("retire: watched fixes ride in w=", Modes(r, conf), "f= c=nowplaying-stop,native-subtitles w=stale-player");
r.Record("native-subtitles", "clean", "d1", "Test Phone", null);
Check("retire: subtitles aren't retired by clean passes", S(r, "native-subtitles").Mode == FixMode.Checking && S(r, "native-subtitles").Clean == 0);
r.Record("nowplaying-stop", "bug", "d1", "Test Phone", "Cannot read properties of undefined (reading 'Type')");
var np = S(r, "nowplaying-stop");
Check("retire: the bug while checking: on until the next upgrade", np.Mode == FixMode.Active && np.Until is null && np.Reason!.Contains("12.5.0 still needs it (on Test Phone: Cannot read", StringComparison.Ordinal), np.Reason);
r.Record("nowplaying-stop", "clean", "d2", "Test Tablet", null);
Check("retire: no checks once it's on again", S(r, "nowplaying-stop").Mode == FixMode.Active && S(r, "nowplaying-stop").Clean == 0);
r.Record("native-subtitles", "fixed", "d5", "Test Desktop", "subtitle styling Auto: Jellyfin's subtitle element (Chrome 157)");
Check("retire: Jellyfin's own subtitle element (fixed): retired at once, saying what the device saw", S(r, "native-subtitles").Mode == FixMode.Retired && S(r, "native-subtitles").FixedOn == "12.5.0" && S(r, "native-subtitles").Reason == "Jellyfin 12.5.0 handled it by itself (on Test Desktop: subtitle styling Auto: Jellyfin's subtitle element (Chrome 157)): retired", S(r, "native-subtitles").Reason);
CheckEqual("retire: retired fixes aren't in the script at all", Modes(r, conf), "f=nowplaying-stop c= w=stale-player");

var again = R();
Check("retire: state kept across restarts", S(again, "stale-player").Mode == FixMode.Watching && S(again, "native-subtitles").Mode == FixMode.Retired);
again.Record("stale-player", "bug", "d1", "Test Phone", "before play (Html Audio Player)");
Check("retire: the bug while watching: back on", S(again, "stale-player").Mode == FixMode.Active && S(again, "stale-player").Reason!.Contains("came back", StringComparison.Ordinal) && S(again, "stale-player").FixedOn is null);

// A check that runs out, a watch that runs out
now = now.AddDays(10);
r = R();
r.OnStartup(new Version(12, 6, 0), conf);
Check("retire: next upgrade checks again", S(r, "stale-player").Mode == FixMode.Checking && S(r, "nowplaying-stop").Mode == FixMode.Checking && S(r, "native-subtitles").Mode == FixMode.Retired);
r.Record("stale-player", "clean", "d1", "Test Phone", null);
now = now.AddDays(29);
r.Expire();
Check("retire: checks still on before 30 days", S(r, "stale-player").Mode == FixMode.Checking);
now = now.AddDays(1).AddMinutes(1);
r.Expire();
sp = S(r, "stale-player");
Check("retire: checks end after 30 days without enough evidence (fix stays on)", sp.Mode == FixMode.Active && sp.Reason!.Contains("not enough evidence", StringComparison.Ordinal) && sp.Reason.Contains("1 of 5 clean passes, on 1 of 2 days, on 1 of 2 devices", StringComparison.Ordinal), sp.Reason);
Check("retire: ...for every fix being checked", S(r, "nowplaying-stop").Mode == FixMode.Active);

conf.WakeAudio = true;
r.SwitchesChanged(conf);
now = now.AddDays(1);
r = R();
r.OnStartup(new Version(12, 7, 0), conf);
foreach (var day in new[] { 0, 1 })
{
    for (var i = 0; i < 3; i++)
    {
        r.Record("wake-audio", "clean", "dev" + i, "Test Phone", null);
    }

    now = now.AddDays(1);
}

Check("retire: wake-audio watched", S(r, "wake-audio").Mode == FixMode.Watching);
now = now.AddDays(10);
r = R();
r.OnStartup(new Version(12, 8, 0), conf);
Check("retire: an upgrade while watching watches again, from then on", S(r, "wake-audio").Mode == FixMode.Watching && S(r, "wake-audio").Until == now + FixRetirement.WatchFor && S(r, "wake-audio").FixedOn == "12.7.0");
now = now.AddDays(30).AddMinutes(1);
r.Expire();
Check("retire: a watch without the bug for 30 days retires the fix", S(r, "wake-audio").Mode == FixMode.Retired && S(r, "wake-audio").Reason!.Contains("since Jellyfin 12.7.0 handled it", StringComparison.Ordinal), S(r, "wake-audio").Reason);

// Downgrades
r = R();
r.OnStartup(new Version(12, 7, 1), conf);
Check("retire: a downgrade still at or past the version that handled it keeps it retired", S(r, "wake-audio").Mode == FixMode.Retired && S(r, "native-subtitles").Mode == FixMode.Retired);
r = R();
r.OnStartup(new Version(12, 6, 0), conf);
Check("retire: below it: back on", S(r, "wake-audio").Mode == FixMode.Active && S(r, "native-subtitles").Mode == FixMode.Retired);
r = R();
r.OnStartup(new Version(12, 4, 0), conf);
Check("retire: below the version Jellyfin's subtitle element showed up on: back on", S(r, "native-subtitles").Mode == FixMode.Active && S(r, "native-subtitles").Reason!.Contains("went back to 12.4.0", StringComparison.Ordinal), S(r, "native-subtitles").Reason);
Check("retire: a downgrade starts no checks", r.Snapshot().Values.All(s => s.Mode != FixMode.Checking));

// The admin
now = now.AddDays(1);
r = R();
r.OnStartup(new Version(12, 9, 0), conf);
// A device runs the script it loaded until its page reloads: those from 0.17.0 and before sent "jellyfin-own" and "native".
r.Record("native-subtitles", "jellyfin-own", "d5", "Test Desktop", null);
Check("0.17.1 retire: an older script's 'jellyfin-own' still retires the subtitle fix at once", S(r, "native-subtitles").Mode == FixMode.Retired && S(r, "native-subtitles").FixedOn == "12.9.0", S(r, "native-subtitles").Reason);
r.Record("nowplaying-stop", "native", "d1", "Test Phone", null);
Check("retire: an older script's 'native' counts as the bug", S(r, "nowplaying-stop").Mode == FixMode.Active && S(r, "nowplaying-stop").Reason!.Contains("still needs it", StringComparison.Ordinal));
Check("retire: Restore turns a retired fix back on", r.Restore("native-subtitles") && S(r, "native-subtitles").Mode == FixMode.Active && S(r, "native-subtitles").Reason == "turned back on by an admin" && !r.Restore("made-up"));
r.Record("native-subtitles", "fixed", "d5", "Test Desktop", null);
Check("retire: ...and isn't checked again until the next upgrade", S(r, "native-subtitles").Mode == FixMode.Active);
conf.FixStalePlayer = false;
r.SwitchesChanged(conf);
r.Record("stale-player", "bug", "d1", "Test Phone", "before play (Html Audio Player)");
r.Record("stale-player", "clean", "d2", "Test Tablet", null);
Check("retire: a fix switched off takes no reports (from a page loaded before the switch)", S(r, "stale-player").Mode == FixMode.Checking && S(r, "stale-player").Clean == 0, $"{S(r, "stale-player").Mode} {S(r, "stale-player").Clean}");
conf.FixStalePlayer = true;
r.SwitchesChanged(conf);
r = R();
r.OnStartup(new Version(12, 9, 1), conf);
r.Record("native-subtitles", "fixed", "d5", "Test Desktop", null);
conf.FixNativeSubtitles = false;
r.SwitchesChanged(conf);
Check("retire: switching a retired fix off keeps it retired", S(r, "native-subtitles").Mode == FixMode.Retired);
conf.FixNativeSubtitles = true;
r.SwitchesChanged(conf);
Check("retire: switching it on again brings it back", S(r, "native-subtitles").Mode == FixMode.Active && S(r, "native-subtitles").Reason == "switched on by an admin");
r = R();
r.OnStartup(new Version(12, 10, 0), conf);
conf.AutoRetire = false;
CheckEqual("retire: retirement off: every fix as its switch says", Modes(r, conf), $"f={All4} c= w=");
r.SwitchesChanged(conf);
Check("retire: ...and checks dropped", r.Snapshot().Values.All(s => s.Mode == FixMode.Active) && S(r, "stale-player").Reason == "automatic retirement was switched off");
now = now.AddDays(1);
r = R();
r.OnStartup(new Version(12, 11, 0), conf);
Check("retire: no checks after an upgrade while it's off", r.Snapshot().Values.All(s => s.Mode == FixMode.Active));
conf.AutoRetire = true;
r.SwitchesChanged(conf);

// A fix the plugin knows Jellyfin fixed
var known = CatalogWith("nowplaying-stop", f => f with { FixedIn = new Version(12, 12) });
r = R(known);
r.OnStartup(new Version(12, 11, 2), conf);
Check("retire: listed as fixed in a later Jellyfin: not retired", S(r, "nowplaying-stop").Mode == FixMode.Checking);
r = R(known);
r.OnStartup(new Version(12, 12, 0), conf);
Check("retire: on the Jellyfin that fixed it: retired, no checks", S(r, "nowplaying-stop").Mode == FixMode.Retired && S(r, "nowplaying-stop").FixedOn == "12.12.0" && S(r, "stale-player").Mode == FixMode.Checking, S(r, "nowplaying-stop").Reason);

// 0.11: pause-key, added to an existing retirement.json, is an evidence-checked fix like the first three
var pauseFile = Path.Combine(dir, "pause", "retirement.json");
File.WriteAllText(Path.Combine(Directory.CreateDirectory(Path.GetDirectoryName(pauseFile)!).FullName, "retirement.json"),
    "{\"LastJellyfinVersion\": \"12.4.0\", \"Fixes\": {}, \"Switches\": {\"stale-player\": true, \"nowplaying-stop\": true, \"wake-audio\": true, \"native-subtitles\": true, \"auto-retire\": true}}");
var pconf = new PluginConfiguration();
var pr = Retirement("pause");
pr.OnStartup(new Version(12, 4, 0), pconf);
Check("0.11 retire: after a plugin update the new fix simply repairs", S(pr, "pause-key").Mode == FixMode.Active && pr.Modes(pconf).Fix.Contains("pause-key"));
pr.OnStartup(new Version(12, 5, 0), pconf);
Check("0.11 retire: an upgrade checks it", S(pr, "pause-key").Mode == FixMode.Checking && pr.Modes(pconf).Check.Contains("pause-key"));
foreach (var d in new[] { "tv1", "tv2", "tv3", "tv4" })
{
    pr.Record("pause-key", "clean", d, "Living Room TV", "Jellyfin handled the remote's Pause key");
}

now = now.AddDays(1);
pr.Record("pause-key", "clean", "tv1", "Living Room TV", null);
Check("0.11 retire: handled by Jellyfin 5 times on 2 days: watched", S(pr, "pause-key").Mode == FixMode.Watching && pr.Modes(pconf).Watch.Contains("pause-key"), S(pr, "pause-key").Reason);
pr.Record("pause-key", "bug", "tv2", "Bedroom TV", "the remote's Pause key (keyCode 19, no code) went unhandled");
Check("0.11 retire: the bug while watched: back on", S(pr, "pause-key").Mode == FixMode.Active && S(pr, "pause-key").Reason!.Contains("on Bedroom TV", StringComparison.Ordinal), S(pr, "pause-key").Reason);

// 0.12: bitrate-cap is checked by evidence too: clean passes from two devices on two days retire it to watching
pr.OnStartup(new Version(12, 7, 0), pconf);
Check("0.12 retire: an upgrade checks bitrate-cap", S(pr, "bitrate-cap").Mode == FixMode.Checking && pr.Modes(pconf).Check.Contains("bitrate-cap"), S(pr, "bitrate-cap").Reason);
pr.Record("bitrate-cap", "bug", "phone1", "Pixel 10 Pro", "Auto video quality on a 100 Mbps link: at the cap Jellyfin's division by 8 gives");
Check("0.12 retire: at the divided cap: still needed, on until the next upgrade", S(pr, "bitrate-cap").Mode == FixMode.Active && S(pr, "bitrate-cap").Reason!.Contains("still needs it (on Pixel 10 Pro", StringComparison.Ordinal), S(pr, "bitrate-cap").Reason);

// 0.13: dashboard-pages is never checked (checking would mean letting the dashboard crash); subtitle-offset is
pr.OnStartup(new Version(12, 8, 0), pconf);
Check("0.13 retire: an upgrade checks subtitle-offset", S(pr, "subtitle-offset").Mode == FixMode.Checking && pr.Modes(pconf).Check.Contains("subtitle-offset"));
Check("0.14 retire: an upgrade checks home-refresh and app-fullscreen", S(pr, "home-refresh").Mode == FixMode.Checking && S(pr, "app-fullscreen").Mode == FixMode.Checking);
Check("0.15 retire: an upgrade checks home-rows, shuffle-order and stream-position", new[] { "home-rows", "shuffle-order", "stream-position" }.All(id => S(pr, id).Mode == FixMode.Checking && pr.Modes(pconf).Check.Contains(id)));
Check("0.15 retire: an upgrade checks the six newer fixes too", new[] { "app-autoplay", "app-bitrate", "mouse-cursor", "letter-bar", "card-overlay", "playing-favorite" }.All(id => S(pr, id).Mode == FixMode.Checking && pr.Modes(pconf).Check.Contains(id)));
Check("0.16 retire: an upgrade checks the four new fixes too", new[] { "tv-header", "kde-media-keys", "user-policy", "server-name" }.All(id => S(pr, id).Mode == FixMode.Checking && pr.Modes(pconf).Check.Contains(id)));
Check("0.17 retire: an upgrade checks the six new fixes too", new[] { "cast-rejoin", "tv-guide-scroll", "episode-end", "ui-language", "cast-repair", "parental-refusal" }.All(id => S(pr, id).Mode == FixMode.Checking && pr.Modes(pconf).Check.Contains(id)));
Check("retire: an upgrade checks queue-space too (a copy of the space shows what Jellyfin does with it)", S(pr, "queue-space").Mode == FixMode.Checking && pr.Modes(pconf).Check.Contains("queue-space"));
Check("0.15 retire: ...but not app-links (checking would mean trapping the app): it simply stays on", S(pr, "app-links").Mode == FixMode.Active && pr.Modes(pconf).Fix.Contains("app-links") && !pr.Modes(pconf).Check.Contains("app-links"));
Check("0.13 retire: ...but not dashboard-pages: it simply stays on", S(pr, "dashboard-pages").Mode == FixMode.Active && pr.Modes(pconf).Fix.Contains("dashboard-pages") && !pr.Modes(pconf).Check.Contains("dashboard-pages"));
var knownPages = CatalogWith("dashboard-pages", f => f with { FixedIn = new Version(12, 9) });
var pagesRetire = Retirement("pages", knownPages);
pagesRetire.OnStartup(new Version(12, 9, 0), pconf);
Check("0.13 retire: a plugin update naming the Jellyfin that fixed it retires it", S(pagesRetire, "dashboard-pages").Mode == FixMode.Retired);

// 0.15 (review): a FixedIn retires its fix once, so an admin turning it back on keeps it on through restarts
pagesRetire.Restore("dashboard-pages");
var pagesAgain = Retirement("pages", knownPages);
pagesAgain.OnStartup(new Version(12, 9, 0), pconf);
Check("0.15 retire: turned back on after a FixedIn retirement: stays on through a restart", S(pagesAgain, "dashboard-pages").Mode == FixMode.Active, S(pagesAgain, "dashboard-pages").Reason);
var pagesDown = Retirement("pages2", knownPages);
pagesDown.OnStartup(new Version(12, 9, 0), pconf);
pagesDown.OnStartup(new Version(12, 8, 0), pconf);
Check("0.15 retire: going back below the Jellyfin that fixed it switches it back on", S(pagesDown, "dashboard-pages").Mode == FixMode.Active);
pagesDown.OnStartup(new Version(12, 9, 1), pconf);
Check("0.15 retire: ...and up past it again retires it again", S(pagesDown, "dashboard-pages").Mode == FixMode.Retired, S(pagesDown, "dashboard-pages").Reason);
var pagesOff = Retirement("pagesoff", knownPages);
pagesOff.OnStartup(new Version(12, 9, 0), new PluginConfiguration { AutoRetire = false });
Check("0.15 retire: with AutoRetire off a FixedIn retires nothing", S(pagesOff, "dashboard-pages").Mode == FixMode.Active);

// 0.18.1 (review): a fix checked before a plugin update and not after (app-notification) isn't left in its check
var checkedNotification = CatalogWith("app-notification", f => f with { Checks = FixCatalog.Evidence });
var noneBefore = Retirement("nolongerchecked", checkedNotification);
noneBefore.OnStartup(new Version(12, 4, 0), pconf);
noneBefore.OnStartup(new Version(12, 5, 0), pconf);
var noneWasChecking = S(noneBefore, "app-notification").Mode == FixMode.Checking;
var noneAfter = Retirement("nolongerchecked");
noneAfter.OnStartup(new Version(12, 5, 0), pconf);
Check("0.18.1 retire: a fix being checked when a plugin update stops checking it: back on at the next start, saying why", noneWasChecking && S(noneAfter, "app-notification").Mode == FixMode.Active && S(noneAfter, "app-notification").Reason!.Contains("isn't checked", StringComparison.Ordinal) && noneAfter.Modes(pconf).Fix.Contains("app-notification") && !noneAfter.Modes(pconf).Check.Contains("app-notification"), S(noneAfter, "app-notification").Reason);

// 0.15 (review): device ids come from the device, so a check keeps track of a bounded number of them
var cap = Retirement("cap");
cap.OnStartup(new Version(12, 5, 0), pconf);
cap.OnStartup(new Version(12, 6, 0), pconf);
for (var i = 0; i < 100; i++)
{
    cap.Record("wake-audio", "clean", "device-" + i, "Device " + i, null);
}
Check("0.15 retire: clean passes from 100 device ids: at most MaxDevicesTracked kept", S(cap, "wake-audio").LastCleanByDevice.Count == FixRetirement.MaxDevicesTracked, S(cap, "wake-audio").LastCleanByDevice.Count.ToString(System.Globalization.CultureInfo.InvariantCulture));

// 0.15 (review): nulls in the saved files read as empty, instead of failing every page load
var nullDir = Path.Combine(dir, "nulls");
Directory.CreateDirectory(nullDir);
File.WriteAllText(Path.Combine(nullDir, "retirement.json"), "{\"LastJellyfinVersion\":\"12.5.0\",\"Fixes\":{\"stale-player\":null,\"wake-audio\":{\"Mode\":\"Active\",\"CleanDays\":null,\"LastCleanByDevice\":null}},\"Switches\":null}");
var nulls = Retirement("nulls");
nulls.OnStartup(new Version(12, 6, 0), pconf);
Check("0.15 retire: nulls in retirement.json read as empty", nulls.Modes(pconf).Check.Contains("wake-audio") && S(nulls, "stale-player").Mode == FixMode.Checking);
File.WriteAllText(Path.Combine(nullDir, "applied.json"), "{\"Fixes\":{\"wake-audio\":null}}");
var nullLog = new FixLog(NullLogger.Instance, Path.Combine(nullDir, "applied.json"), () => "12.6.0");
Check("0.15 log: a null in applied.json reads as empty", nullLog.Status().Count == FixCatalog.All.Count && nullLog.Record("wake-audio", "d", "c", null));
File.WriteAllText(Path.Combine(nullDir, "applied2.json"), "{\"Fixes\":null}");
Check("0.15 log: \"Fixes\": null in applied.json reads as empty", new FixLog(NullLogger.Instance, Path.Combine(nullDir, "applied2.json"), () => "12.6.0").Status().Count == FixCatalog.All.Count);

// 0.11: one device alone can't retire a fix for everyone
var solo = Retirement("solo");
var soloConf = new PluginConfiguration();
solo.OnStartup(new Version(12, 5, 0), soloConf);
solo.OnStartup(new Version(12, 6, 0), soloConf);
for (var i = 0; i < 8; i++)
{
    now = now.AddHours(7);
    solo.Record("wake-audio", "clean", "only-phone", "Only Phone", null);
}

var ws = S(solo, "wake-audio");
Check("0.11 retire: 8 clean passes on 3 days from one device: still checking", ws.Mode == FixMode.Checking && ws.Clean == 8 && ws.CleanDays.Count >= 2 && ws.LastCleanByDevice.Count == 1, $"{ws.Mode} {ws.Clean} {ws.CleanDays.Count}");
solo.Record("wake-audio", "clean", "second-phone", "Second Phone", null);
ws = S(solo, "wake-audio");
Check("0.11 retire: ...a second device: off, and watched", ws.Mode == FixMode.Watching && ws.Reason!.Contains("on 2 devices", StringComparison.Ordinal), ws.Reason);

// 0.17.1: "fixed" (one look settled that Jellyfin handles the bug) retires at once any fix with a Waiting, and only
// while it is checked; from a fix checked by clean passes it changes nothing (one device alone can't retire that). A
// one-look check that runs out says what it was still waiting for.
var lookCatalog = CatalogWith("pause-key", f => f with { Waiting = "a Pause press from a TV's remote" });
var oneLook = Retirement("onelook", lookCatalog);
var oneConf = new PluginConfiguration();
oneLook.OnStartup(new Version(12, 5, 0), oneConf);
Check("0.17.1 retire: fixed while a fix is simply on: nothing", oneLook.Record("pause-key", "fixed", "tv1", "Living Room TV", null) && S(oneLook, "pause-key").Mode == FixMode.Active);
oneLook.OnStartup(new Version(12, 6, 0), oneConf);
oneLook.Record("pause-key", "fixed", "tv1", "Living Room TV", "Jellyfin handled the remote's Pause key");
Check("0.17.1 retire: fixed from any fix with a Waiting: retired at once, saying what the device saw", S(oneLook, "pause-key").Mode == FixMode.Retired && S(oneLook, "pause-key").FixedOn == "12.6.0" && S(oneLook, "pause-key").Reason == "Jellyfin 12.6.0 handled it by itself (on Living Room TV: Jellyfin handled the remote's Pause key): retired", S(oneLook, "pause-key").Reason);
Check("0.17.1 retire: fixed from a fix checked by clean passes: still checking (one device alone can't retire it)", oneLook.Record("stale-player", "fixed", "p1", "Phone", null) && S(oneLook, "stale-player").Mode == FixMode.Checking && S(oneLook, "stale-player").Clean == 0);
oneLook.Record("native-subtitles", "clean", "p1", "Desk", null);
now = now.AddDays(30).AddMinutes(1);
oneLook.Expire();
var waited = S(oneLook, "native-subtitles");
Check("0.17.1 retire: a one-look check that runs out says what it waited for (its Waiting), not a count", waited.Mode == FixMode.Active && waited.Clean == 0 && waited.Reason!.Contains("(still waiting for a video with subtitles in a Chromium browser on a computer)", StringComparison.Ordinal), waited.Reason);
Check("0.17.1 retire: ...and one checked by clean passes its count, of what a check needs", S(oneLook, "stale-player").Reason!.Contains($"(0 of {FixRetirement.CleanNeeded} clean passes, on 0 of {FixRetirement.DaysNeeded} days, on 0 of {FixRetirement.DevicesNeeded} devices)", StringComparison.Ordinal), S(oneLook, "stale-player").Reason);
// A retirement.json from 0.17.0, with the subtitle fix being checked, loads, and takes an older script's reports.
var oldDir = Path.Combine(dir, "old");
Directory.CreateDirectory(oldDir);
File.WriteAllText(Path.Combine(oldDir, "retirement.json"), "{\"LastJellyfinVersion\": \"12.5.0\", \"Fixes\": {\"native-subtitles\": {\"Mode\": \"Checking\", \"Since\": \"2026-12-01T10:00:00Z\", \"Until\": \"2099-12-31T10:00:00Z\", \"JellyfinVersion\": \"12.5.0\", \"Clean\": 0, \"CleanDays\": [], \"LastCleanByDevice\": {}, \"Reason\": \"Jellyfin was upgraded from 12.4.0 to 12.5.0: checking whether it still needs this fix, until 2099-12-31 at the latest\"}}, \"Switches\": {\"native-subtitles\": true, \"auto-retire\": true}}");
var old = Retirement("old");
old.OnStartup(new Version(12, 5, 0), oneConf);
Check("0.17.1 retire: a 0.17.0 retirement.json loads (the subtitle fix still checking)", S(old, "native-subtitles").Mode == FixMode.Checking && old.Modes(oneConf).Check.Contains("native-subtitles"));
old.Record("native-subtitles", "native", "d5", "Test Desktop", "subtitle styling Auto: the browser's text track (Chrome 157)");
Check("0.17.1 retire: ...and an older script's 'native' keeps the fix on, as the bug", S(old, "native-subtitles").Mode == FixMode.Active && S(old, "native-subtitles").Reason!.Contains("12.5.0 still needs it (on Test Desktop: subtitle styling Auto: the browser's text track", StringComparison.Ordinal), S(old, "native-subtitles").Reason);

File.WriteAllText(file, "{ not json");
var warnLog = new ListLogger();
var unreadable = new FixRetirement(file, warnLog, () => now);
Check("retire: an unreadable file: every fix as its switch says, and a warning", unreadable.Snapshot().Values.All(s => s.Mode == FixMode.Active) && warnLog.Lines.Any(l => l.Contains("could not read", StringComparison.Ordinal)));

// ---------------- Controller
var apiRetirement = Retirement("api", logger: NullLogger.Instance);
apiRetirement.OnStartup(new Version(12, 4, 0), conf);
apiRetirement.OnStartup(new Version(12, 5, 0), conf);
// A request as Jellyfin's sign-in claims describe it (CustomAuthenticationHandler.cs 59-71 at v12.4).
FixesController Controller(FixLog l, FixRetirement? retirement = null, string user = "listener", bool admin = false, string deviceId = "test-device-id")
{
    var ctx = new DefaultHttpContext();
    ctx.User = new ClaimsPrincipal(new ClaimsIdentity(new[] { new Claim(ClaimTypes.Name, user), new Claim(ClaimTypes.Role, admin ? "Administrator" : "User"), new Claim("Jellyfin-UserId", user), new Claim("Jellyfin-Device", "Test Phone"), new Claim("Jellyfin-DeviceId", deviceId), new Claim("Jellyfin-Client", "Jellyfin Android") }, "test"));
    return new FixesController(l, retirement ?? apiRetirement) { ControllerContext = new ControllerContext { HttpContext = ctx } };
}

var log2 = new FixLog(NullLogger<FixLog>.Instance);
Check("api: report accepted", Controller(log2).Applied(new AppliedReport { Fix = "nowplaying-stop", Detail = "closed Now Playing" }) is NoContentResult);
var s2 = log2.Status().Single(s => s.Id == "nowplaying-stop");
Check("api: device and app from the sign-in", s2.LastDevice == "Test Phone" && s2.LastClient == "Jellyfin Android" && s2.Count == 1);
Controller(log2).Applied(new AppliedReport { Fix = "nowplaying-stop", Detail = "closed Now Playing", Count = 3 });
Check("0.11 api: a report's count is added", log2.Status().Single(s => s.Id == "nowplaying-stop").Count == 4);
Check("api: unknown or empty fix -> 400", Controller(log2).Applied(new AppliedReport { Fix = "nope" }) is BadRequestResult && Controller(log2).Applied(new AppliedReport()) is BadRequestResult);
// 0.24: a device sends every fix that stepped in that minute in one report.
var log3 = new FixLog(NullLogger<FixLog>.Instance);
int Count3(string fix) => log3.Status().Single(s => s.Id == fix).Count;
Check("0.24 api: one report for several fixes: each counted with its detail, device and app from the sign-in", Controller(log3).AppliedAll(new List<AppliedReport> { new() { Fix = "nowplaying-stop", Count = 2 }, new() { Fix = "stale-player", Detail = "before play" } }) is NoContentResult &&
    Count3("nowplaying-stop") == 2 && log3.Status().Single(s => s.Id == "stale-player") is { Count: 1, LastDetail: "before play", LastDevice: "Test Phone", LastClient: "Jellyfin Android" });
Check("0.24 api: an unknown, empty or missing fix among them: 400 (the device doesn't send it again), the known ones still counted", Controller(log3).AppliedAll(new List<AppliedReport> { new() { Fix = "nope" }, new() { Fix = "stale-player" }, new(), null! }) is BadRequestResult && Count3("stale-player") == 2);
Check("0.24 api: no list, an empty one or more reports than there are fixes: 400, nothing counted", Controller(log3).AppliedAll(null!) is BadRequestResult && Controller(log3).AppliedAll(new List<AppliedReport>()) is BadRequestResult &&
    Controller(log3).AppliedAll(Enumerable.Range(0, FixCatalog.All.Count + 1).Select(_ => new AppliedReport { Fix = "stale-player" }).ToList()) is BadRequestResult && Count3("stale-player") == 2);
Check("0.24 api: a fix named twice in one report: counted once, 400", Controller(log3).AppliedAll(new List<AppliedReport> { new() { Fix = "stale-player", Count = 1000 }, new() { Fix = "stale-player", Count = 1000 } }) is BadRequestResult && Count3("stale-player") == 1002);
Check("api: status lists the fixes", Controller(log2).Status().Result is OkObjectResult ok && ((IReadOnlyList<FixStatus>)ok.Value!).Count == FixCatalog.All.Count);
Check("0.10 api: a check accepted", Controller(log2).Checked(new CheckedReport { Fix = "stale-player", Result = "clean" }) is NoContentResult && S(apiRetirement, "stale-player").Clean == 1);
Check("0.10 api: unknown fix or result, or none -> 400", Controller(log2).Checked(new CheckedReport { Fix = "stale-player", Result = "great" }) is BadRequestResult && Controller(log2).Checked(new CheckedReport { Fix = "x", Result = "clean" }) is BadRequestResult && Controller(log2).Checked(new CheckedReport()) is BadRequestResult);
Controller(log2).Checked(new CheckedReport { Fix = "wake-audio", Result = "bug", Detail = "the audio output was still suspended 1.5 s after play" });
// A fix made on the server alone counts and checks itself: a device's report of it (any signed-in user can post one)
// could retire it, or count for it, so none is taken.
string ServerOnlyState() => $"{S(apiRetirement, "sessions-hardware").Clean} {S(apiRetirement, "library-add-scan").Mode} {Count3("sessions-hardware")} {Count3("app-script-cache")} {log2.Status().Single(x => x.Id == "playing-favorite").Count}";
var serverOnlyBefore = ServerOnlyState();
Check("api: a fix made on the server alone: a device's check, step-in or step-ins of it -> 400, nothing recorded",
    Controller(log2).Checked(new CheckedReport { Fix = "sessions-hardware", Result = "clean" }) is BadRequestResult
    && Controller(log2).Checked(new CheckedReport { Fix = "library-add-scan", Result = "bug" }) is BadRequestResult
    && Controller(log2).Applied(new AppliedReport { Fix = "playing-favorite" }) is BadRequestResult
    && Controller(log3).AppliedAll(new List<AppliedReport> { new() { Fix = "sessions-hardware" }, new() { Fix = "app-script-cache" } }) is BadRequestResult
    && Controller(log2).Checked(new CheckedReport { Fix = "playing-favorite", Result = "clean" }) is BadRequestResult
    && ServerOnlyState() == serverOnlyBefore, $"{serverOnlyBefore} -> {ServerOnlyState()}");
// pr has every fix on and checked since its upgrade. parental-refusal's clean passes are the server's to record
// (ParentalRefusal.cs), so a device's, which could only be forged, isn't taken.
var parentalBefore = S(pr, "parental-refusal");
var parentalClean = Controller(log2, pr).Checked(new CheckedReport { Fix = "parental-refusal", Result = "clean" });
Check("api: parental-refusal's clean passes are the server's: a device's clean -> 400, not counted", parentalBefore.Mode == FixMode.Checking && parentalClean is BadRequestResult && S(pr, "parental-refusal") is { Mode: FixMode.Checking } parentalAfter && parentalAfter.Clean == parentalBefore.Clean, $"{parentalClean.GetType().Name} {parentalBefore.Mode} {parentalBefore.Clean} -> {S(pr, "parental-refusal").Mode} {S(pr, "parental-refusal").Clean}");
Check("api: parental-refusal's step-in and its bug are still a device's to report", Controller(log2, pr).Applied(new AppliedReport { Fix = "parental-refusal" }) is NoContentResult && Controller(log2, pr).Checked(new CheckedReport { Fix = "parental-refusal", Result = "bug" }) is NoContentResult && S(pr, "parental-refusal").Mode == FixMode.Active, S(pr, "parental-refusal").Mode.ToString());
var staleBefore = Count3("stale-player");
Check("api: a step-ins report naming a fix made on the server alone and a device's: 400, the device's still counted", Controller(log3).AppliedAll(new List<AppliedReport> { new() { Fix = "sessions-hardware" }, new() { Fix = "stale-player" } }) is BadRequestResult && Count3("stale-player") == staleBefore + 1 && Count3("sessions-hardware") == 0, $"{Count3("stale-player") - staleBefore}");
Check("0.10 api: the device's name from its sign-in", S(apiRetirement, "wake-audio").Reason!.Contains("on Test Phone: the audio output was still suspended", StringComparison.Ordinal), S(apiRetirement, "wake-audio").Reason);
IReadOnlyList<FixStatus> Statuses(FixRetirement? x = null) => (IReadOnlyList<FixStatus>)((OkObjectResult)Controller(log2, x).Status().Result!).Value!;
var status = Statuses();
var spStatus = status.Single(x => x.Id == "stale-player");
Check("0.10 api: status carries mode, end date, clean passes and the Jellyfin version", spStatus.Mode == "Checking" && spStatus.Until == now + FixRetirement.CheckFor && spStatus.Clean == 1 && spStatus.CleanDays == 1 && spStatus.CleanDevices == 1 && spStatus.JellyfinVersion == "12.5.0" && spStatus.AutoRetire && status.Single(x => x.Id == "wake-audio").Mode == "Active", $"{spStatus.Mode} {spStatus.Until} {spStatus.Clean} {spStatus.JellyfinVersion}");
Check("0.17.1 api: status says what a one-look check waits for, and what a check needs (the page reads them)", status.Single(x => x.Id == "native-subtitles").Waiting == "a video with subtitles in a Chromium browser on a computer" && spStatus.Waiting is null && status.All(x => x.CleanNeeded == FixRetirement.CleanNeeded && x.DaysNeeded == FixRetirement.DaysNeeded && x.DevicesNeeded == FixRetirement.DevicesNeeded));
Check("0.17.1 api: an older script's results are taken", Controller(log2).Checked(new CheckedReport { Fix = "native-subtitles", Result = "native" }) is NoContentResult && Controller(log2).Checked(new CheckedReport { Fix = "native-subtitles", Result = "jellyfin-own" }) is NoContentResult && Controller(log2).Checked(new CheckedReport { Fix = "native-subtitles", Result = "fixed" }) is NoContentResult);
// parental-refusal: a user refused by their access schedule still reports (Jellyfin's policy for a sign-in without the schedule).
Check("0.17 api: reports and checks are taken from a user outside their access schedule", new[] { nameof(FixesController.Applied), nameof(FixesController.AppliedAll), nameof(FixesController.Checked) }.All(m => typeof(FixesController).GetMethod(m)!.GetCustomAttributes(typeof(AuthorizeAttribute), false).Cast<AuthorizeAttribute>().Single().Policy == MediaBrowser.Common.Api.Policies.IgnoreParentalControl));
Check("0.10 api: restore", Controller(log2).Restore("stale-player") is NoContentResult && S(apiRetirement, "stale-player").Mode == FixMode.Active && Controller(log2).Restore("nope") is BadRequestResult);
// ---------------- who says Jellyfin fixed it
// Any signed-in user can post a check, naming any device in the request's header, so what switches a fix off takes an
// administrator's report or two users': Jellyfin sets both claims from the token's user. The bug counts from anyone.
var saidNow = new DateTime(2027, 3, 1, 10, 0, 0, DateTimeKind.Utc);
FixRetirement Said(string name)
{
    var x = Retirement("said-" + name, clock: () => saidNow, logger: NullLogger.Instance);
    x.OnStartup(new Version(12, 5, 0), pconf);
    x.OnStartup(new Version(12, 6, 0), pconf);
    return x;
}

bool Says(FixRetirement x, string user, string fix, string result, string device = "phone", bool admin = false) =>
    Controller(log2, x, user, admin, device).Checked(new CheckedReport { Fix = fix, Result = result }) is NoContentResult;
// Five clean passes by one user on two days, naming a device each.
void SaysClean(FixRetirement x, string user, bool admin = false)
{
    foreach (var d in new[] { "a", "b", "c", "d" })
    {
        Says(x, user, "wake-audio", "clean", d, admin);
    }

    saidNow = saidNow.AddDays(1);
    Says(x, user, "wake-audio", "clean", "a", admin);
}

FixStatus Shown(FixRetirement x, string id) => Statuses(x).Single(f => f.Id == id);

var look = Said("look");
Check("said: one user's 'fixed' (taken, 204), again under another device's name: still checking", Says(look, "kid", "native-subtitles", "fixed") && Says(look, "kid", "native-subtitles", "fixed", "tablet") && S(look, "native-subtitles").Mode == FixMode.Checking, S(look, "native-subtitles").Mode.ToString());
look = Retirement("said-look", clock: () => saidNow, logger: NullLogger.Instance);
Says(look, "parent", "native-subtitles", "fixed");
Check("said: ...a second user's, after a restart: retired", S(look, "native-subtitles").Mode == FixMode.Retired, S(look, "native-subtitles").Mode.ToString());
var lookAdmin = Said("look-admin");
Says(lookAdmin, "admin", "native-subtitles", "fixed", admin: true);
Check("said: an administrator's 'fixed': retired at once", S(lookAdmin, "native-subtitles").Mode == FixMode.Retired, S(lookAdmin, "native-subtitles").Mode.ToString());

var kidOnly = Said("kid");
SaysClean(kidOnly, "kid");
Check("said: five clean passes on two days by one user naming four devices: still checking, all counted", S(kidOnly, "wake-audio") is { Mode: FixMode.Checking, Clean: 5 }, S(kidOnly, "wake-audio").Mode.ToString());
Check("said: the status says it needs someone else, not where nothing was reported or an administrator did", Shown(kidOnly, "wake-audio").NeedsAgreement && !Shown(kidOnly, "stale-player").NeedsAgreement && !Shown(kidOnly, "native-subtitles").NeedsAgreement);
Says(kidOnly, "kid", "native-subtitles", "fixed");
Check("said: ...nor once one user's 'fixed' is in", Shown(kidOnly, "native-subtitles").NeedsAgreement);
Check("said: the user's id isn't kept", !File.ReadAllText(Path.Combine(dir, "said-kid", "retirement.json")).Contains("kid", StringComparison.Ordinal));
Says(kidOnly, "parent", "wake-audio", "clean", "tv");
Check("said: ...and a second user's: watched", S(kidOnly, "wake-audio").Mode == FixMode.Watching, S(kidOnly, "wake-audio").Mode.ToString());
var kidAndAdmin = Said("kid-admin");
SaysClean(kidAndAdmin, "kid");
Says(kidAndAdmin, "admin", "wake-audio", "clean", "tv", admin: true);
Check("said: ...or an administrator's: watched", S(kidAndAdmin, "wake-audio").Mode == FixMode.Watching, S(kidAndAdmin, "wake-audio").Mode.ToString());
var adminOnly = Said("admin");
Says(adminOnly, "kid", "native-subtitles", "fixed");
Says(adminOnly, "admin", "stale-player", "clean", admin: true);
Says(adminOnly, "kid", "stale-player", "clean", "tablet");
Check("said: the status asks for no one else once an administrator has reported", Shown(adminOnly, "native-subtitles").NeedsAgreement && Shown(adminOnly, "stale-player") is { Mode: "Checking", Clean: 2, NeedsAgreement: false });
SaysClean(adminOnly, "admin", admin: true);
Check("said: an administrator's own five, on two days and more than one device: watched", S(adminOnly, "wake-audio").Mode == FixMode.Watching, S(adminOnly, "wake-audio").Mode.ToString());
Check("said: the bug from one user brings a watched fix back", Says(adminOnly, "kid", "wake-audio", "bug") && S(adminOnly, "wake-audio").Mode == FixMode.Active);
adminOnly.OnStartup(new Version(12, 7, 0), pconf);
SaysClean(adminOnly, "kid");
Check("said: an administrator's word is for its own check: the next upgrade's asks again", S(adminOnly, "wake-audio").Mode == FixMode.Checking, S(adminOnly, "wake-audio").Mode.ToString());

// Someone else's word is heard even when their pass isn't counted: a device counted within the hour (a shared browser),
// or a new one past the most a check keeps track of.
var shared = Said("shared");
SaysClean(shared, "kid");
Says(shared, "parent", "wake-audio", "clean", "a");
Check("said: a second user on a device counted within the hour: heard, so watched", S(shared, "wake-audio") is { Mode: FixMode.Watching, Clean: 5 }, S(shared, "wake-audio").Mode.ToString());
var full = Said("full");
for (var i = 0; i < FixRetirement.MaxDevicesTracked; i++)
{
    Says(full, "kid", "wake-audio", "clean", "made-up-" + i);
}

Says(full, "admin", "wake-audio", "clean", "desk", admin: true);
Check("said: an administrator past 32 made-up devices: heard, not counted", Shown(full, "wake-audio") is { Mode: "Checking", Clean: FixRetirement.MaxDevicesTracked, NeedsAgreement: false });

var ranOut = Said("ran-out");
SaysClean(ranOut, "kid");
Says(ranOut, "kid", "native-subtitles", "fixed");
saidNow += FixRetirement.CheckFor;
ranOut.Expire();
Check("said: a check one user alone reported in runs out with the fix on, saying what was missing", S(ranOut, "wake-audio") is { Mode: FixMode.Active, Users.Count: 0 } && S(ranOut, "wake-audio").Reason!.Contains("on 4 of 2 devices, without an administrator's report or a second user's)", StringComparison.Ordinal) && S(ranOut, "native-subtitles").Reason!.Contains("on a computer, without an administrator's report or a second user's)", StringComparison.Ordinal), S(ranOut, "wake-audio").Reason);
Check("said: ...and one nobody reported in doesn't say that", S(ranOut, "stale-player") is { Mode: FixMode.Active } quiet && !quiet.Reason!.Contains("without", StringComparison.Ordinal), S(ranOut, "stale-player").Reason);

// A check under way as the plugin updates: its file has no users (or, edited by hand, a null).
foreach (var (name, users) in new[] { ("before", string.Empty), ("null", ", \"Users\": null") })
{
    var saidDir = Directory.CreateDirectory(Path.Combine(dir, "said-" + name)).FullName;
    File.WriteAllText(Path.Combine(saidDir, "retirement.json"), "{\"LastJellyfinVersion\": \"12.6.0\", \"Fixes\": {\"wake-audio\": {\"Mode\": \"Checking\", \"Until\": \"2099-12-31T10:00:00Z\", \"Clean\": 4, \"CleanDays\": [\"2027-01-01\"], \"LastCleanByDevice\": {\"A\": \"2027-01-01T10:00:00Z\"}" + users + "}}}");
    var before = Retirement("said-" + name, clock: () => saidNow, logger: NullLogger.Instance);
    Says(before, "kid", "wake-audio", "clean");
    var asked = S(before, "wake-audio").Mode;
    Says(before, "admin", "wake-audio", "clean", "tv", admin: true);
    Check($"said: a check begun before users were noted ({name}) keeps its count and asks for one", asked == FixMode.Checking && S(before, "wake-audio").Mode == FixMode.Watching, $"{asked} {S(before, "wake-audio").Mode}");
}

var sc = Controller(log2);
sc.HttpContext.Request.QueryString = new QueryString("?v=1.0.0.0&f=stale-player");
var script = sc.GetScript() as FileContentResult;
var text = script is null ? string.Empty : Encoding.UTF8.GetString(script.FileContents);
Check("api: fixes.js served, immutable when versioned", script is not null && text.Contains("__webClientFixes", StringComparison.Ordinal) && sc.Response.Headers.CacheControl.ToString().Contains("immutable", StringComparison.Ordinal) && string.IsNullOrEmpty(sc.Response.Headers.ContentEncoding));
var gz = Controller(log2);
gz.HttpContext.Request.QueryString = new QueryString("?v=1.0.0.0");
gz.HttpContext.Request.Headers.AcceptEncoding = "gzip, deflate";
var gzScript = gz.GetScript() as FileContentResult;
string ReadAll(Stream s)
{
    using var reader = new StreamReader(s);
    return reader.ReadToEnd();
}

string Gunzip(byte[] b) => ReadAll(new System.IO.Compression.GZipStream(new MemoryStream(b), System.IO.Compression.CompressionMode.Decompress));
string Unbrotli(byte[] b) => ReadAll(new System.IO.Compression.BrotliStream(new MemoryStream(b), System.IO.Compression.CompressionMode.Decompress));

Check("0.14 api: gzipped when the device takes gzip, and the same script inside", gzScript is not null && gz.Response.Headers.ContentEncoding == "gzip" && gz.Response.Headers.Vary.ToString().Contains("Accept-Encoding", StringComparison.Ordinal) && Gunzip(gzScript.FileContents) == text && gzScript.FileContents.Length * 2 < script!.FileContents.Length, $"{gzScript?.FileContents.Length} vs {script?.FileContents.Length}");
Check("0.14 api: Accept-Encoding read properly", FixesController.AcceptsGzip("gzip, deflate, br") && FixesController.AcceptsGzip("*") && !FixesController.AcceptsGzip("br") && !FixesController.AcceptsGzip("gzip;q=0") && !FixesController.AcceptsGzip("") && FixesController.AcceptsGzip("GZIP;q=0.5"));
Check("api: Accept-Encoding: a coding named wins over \"*\" wherever it is, and q is read as a number", FixesController.AcceptsGzip("*;q=0, gzip") && !FixesController.AcceptsGzip("gzip;q=0, *") && !FixesController.AcceptsGzip("gzip;Q=0") && !FixesController.AcceptsGzip("gzip; q=0.") && FixesController.AcceptsGzip("gzip;q=0.001") && !FixesController.AcceptsBrotli("*, br;q=0") && FixesController.AcceptsBrotli("*;q=0, br"));
// 0.15: Brotli where the device takes it (every current browser and WebView says br), and the script without its
// whole-line comments, which were 40% of what was sent.
var br = Controller(log2);
br.HttpContext.Request.QueryString = new QueryString("?v=1.0.0.0");
br.HttpContext.Request.Headers.AcceptEncoding = "gzip, deflate, br, zstd";
var brScript = br.GetScript() as FileContentResult;
Check("0.15 api: Brotli when the device takes br, the same script inside, smaller than gzip", brScript is not null && br.Response.Headers.ContentEncoding == "br" && br.Response.Headers.Vary.ToString().Contains("Accept-Encoding", StringComparison.Ordinal) && Unbrotli(brScript.FileContents) == text && brScript.FileContents.Length < gzScript!.FileContents.Length, $"{brScript?.FileContents.Length} vs gzip {gzScript?.FileContents.Length}");
Check("0.15 api: br read properly (by name only: \"*\" gets gzip)", FixesController.AcceptsBrotli("gzip, deflate, br") && FixesController.AcceptsBrotli("BR;q=0.5") && !FixesController.AcceptsBrotli("br;q=0, gzip") && !FixesController.AcceptsBrotli("*") && !FixesController.AcceptsBrotli("gzip") && !FixesController.AcceptsBrotli(""));
string Resource(string name) => ReadAll(typeof(Plugin).Assembly.GetManifestResourceStream(name)!);
// fixes.js as written, from the repository (the checks below read its indentation and comments), and its path.
var repo = RepoRoot();
var sourceFile = repo is null ? null : Path.Combine(repo, "WebClientFixes", "Jellyfin.Plugin.WebClientFixes", "Web", "fixes.js");
var source = sourceFile is not null && File.Exists(sourceFile) ? File.ReadAllText(sourceFile) : string.Empty;
Check("api: Web/fixes.js read from the repository holding the suite", source.Length > 0, sourceFile ?? $"no build.sh above {AppContext.BaseDirectory}");
var configPage = Resource("Jellyfin.Plugin.WebClientFixes.Configuration.configPage.html");

// A new fix goes in four lists: the catalogue, the settings, fixes.js and the settings page. The settings check above;
// these the other two, in the same order. A fix that works on the server alone has no section in fixes.js.
var serverOnly = new[] { "playing-favorite", "late-stop", "app-script-cache", "sessions-hardware", "library-add-scan" };
Check("catalogue: the fixes made on the server alone are those marked OnServer", string.Join(",", FixCatalog.All.Where(f => f.OnServer).Select(f => f.Id).Order(StringComparer.Ordinal)) == string.Join(",", serverOnly.Order(StringComparer.Ordinal)));
// A fix checked by clean passes whose section in fixes.js sends none has them recorded by the server (CleanOnServer),
// and only such a fix: a device's clean of it is refused, so one marked by mistake could never be switched off.
var noCleanInScript = FixCatalog.All.Where(f => f.Checks == FixCatalog.Evidence && !f.OnServer && f.Waiting is null && !source.Contains($"evidence('{f.Id}', 'clean'", StringComparison.Ordinal)).Select(f => f.Id);
// sidebar-links sees only that the menu's list changed (the situation), never what React would do with it: not checked.
Check("catalogue: sidebar-links is not checked (a changed list shows the situation, not the bug)", FixCatalog.Find("sidebar-links") is { Checks: FixCatalog.None, CleanOnServer: false });
// library-options sees only that OK came early (the situation), never what Jellyfin would do with it: not checked.
Check("catalogue: library-options is not checked (an early OK shows the situation, not the bug)", FixCatalog.Find("library-options") is { Checks: FixCatalog.None, CleanOnServer: false });
Check("catalogue: the fixes whose clean passes the server records (CleanOnServer) are those checked by clean passes whose section sends none", string.Join(",", FixCatalog.All.Where(f => f.CleanOnServer).Select(f => f.Id)) == string.Join(",", noCleanInScript) && FixCatalog.Find("parental-refusal")!.CleanOnServer, string.Join(",", noCleanInScript));
var scriptFixes = string.Join(",", System.Text.RegularExpressions.Regex.Matches(source, @"^    FIXES\['([a-z-]+)'\] = ", System.Text.RegularExpressions.RegexOptions.Multiline).Select(m => m.Groups[1].Value));
Check("catalogue: fixes.js has every fix once, in catalogue order, but those on the server alone", scriptFixes == string.Join(",", AllIds.Split(',').Except(serverOnly)), scriptFixes);
// The size guard: every device downloads the script once a version and reads all of it on every page load, every fix
// in it whether on or off. Past the budget, serve only the fixes switched on and not retired (each section ends with
// FIXES['<id>'], so the server can leave one out), or raise the budget on purpose. The size goes to stderr, which
// build.sh shows (it shows only the last line of each suite's output).
const int ScriptBudgetKb = 60;
var scriptBytes = brScript?.FileContents.Length ?? -1;
Console.Error.WriteLine($"fixes.js: {Math.Round(scriptBytes / 1024.0)} KB with Brotli ({Math.Round((script?.FileContents.Length ?? 0) / 1024.0)} KB stripped) for {scriptFixes.Split(',').Length} fixes; budget {ScriptBudgetKb} KB");
Check($"size guard: fixes.js under {ScriptBudgetKb} KB with Brotli", scriptBytes >= 0 && scriptBytes <= ScriptBudgetKb * 1024, $"{scriptBytes} bytes");
// A fix settled by one look calls fixed('<id>', ...), which stands it down on the device at once, and the server takes
// that only from a fix with a Waiting (whose clean passes it ignores): one without a Waiting would stop repairing there
// while the server kept checking it, and a Waiting on a fix that doesn't call fixed() would drop its clean passes.
var oneLookInScript = string.Join(",", System.Text.RegularExpressions.Regex.Matches(source, @"\bfixed\('([a-z-]+)'").Select(m => m.Groups[1].Value).Distinct().Order(StringComparer.Ordinal));
Check("0.17.1 catalogue: the fixes fixes.js settles by one look (fixed) are exactly those with a Waiting", oneLookInScript.Length > 0 && oneLookInScript == string.Join(",", FixCatalog.All.Where(f => f.Waiting is not null).Select(f => f.Id).Order(StringComparer.Ordinal)), oneLookInScript);
var pageSwitches = string.Join(",", System.Text.RegularExpressions.Regex.Matches(configPage, "type=\"checkbox\" id=\"(\\w+)\"").Select(m => m.Groups[1].Value));
Check("catalogue: the settings page has AutoRetire, then every fix's switch once, in catalogue order", pageSwitches == string.Join(",", FixCatalog.All.Select(f => switchOf.GetValueOrDefault(f.Id, "?")).Prepend("AutoRetire")), pageSwitches);
// 0.18: each fix's row in the page's table carries the fix's id, which its status is found by, beside its own switch.
var pageRows = string.Join(",", System.Text.RegularExpressions.Regex.Matches(configPage, "<tr class=\"wcfFix\" data-fix=\"([a-z-]+)\">(?:(?!</tr>).)*?type=\"checkbox\" id=\"(\\w+)\"", System.Text.RegularExpressions.RegexOptions.Singleline).Select(m => m.Groups[1].Value + "=" + m.Groups[2].Value));
Check("0.18 catalogue: the settings page has a row for every fix, in catalogue order, its id beside its own switch", pageRows == string.Join(",", FixCatalog.All.Select(f => f.Id + "=" + switchOf.GetValueOrDefault(f.Id, "?"))), pageRows);
var sourceLines = source.Split('\n').Select(l => l.Trim()).ToArray();
var sentLines = text.Split('\n');
// 0.17.1: every line sent is a line of the source less its indentation, in order, and every line left out is blank, a
// line of the opening /* */ block (fixes.js's closes on a line of its own: checked below) or starts with //: a check
// of its own on tools/strip.js's rule (build.sh holds the embedded script to its bytes, and the script sent to the
// embedded one below). No line sent is blank or starts
// with // (strip.js keeps one where code follows a \r, U+2028 or U+2029 in it; fixes.js has none, and
// tools/tests/check-served.test.js holds that case).
var opening = sourceLines[0].StartsWith("/*", StringComparison.Ordinal) ? Array.FindIndex(sourceLines, l => l.Contains("*/", StringComparison.Ordinal)) + 1 : 0;
var at = 0;
var inOrder = true;
var onlyComments = true;
foreach (var line in sentLines.Append<string?>(null))
{
    while (at < sourceLines.Length && sourceLines[at] != line)
    {
        onlyComments &= at < opening || sourceLines[at].Length == 0 || sourceLines[at].StartsWith("//", StringComparison.Ordinal);
        at++;
    }

    inOrder &= line is null || at < sourceLines.Length;
    at++;
}

Check("api: fixes.js's opening block closes on a line of its own (where the 0.15 check counts it)", opening > 1 && sourceLines[opening - 1] == "*/", opening > 0 ? sourceLines[opening - 1] : "no */");
Check("0.15 api: the script is sent as lines of fixes.js in order, without their indentation, leaving out only comments and blank lines, at under half its size", inOrder && onlyComments && sentLines.All(l => l == l.Trim() && l.Length > 0 && !l.StartsWith("//", StringComparison.Ordinal)) && text.Length * 2 < source.Length, $"{sentLines.Length} of {sourceLines.Length} lines, {text.Length} of {source.Length} chars, in order {inOrder}, only comments {onlyComments}");
// Devices get the script as the build embedded it, byte for byte (the server's copy before compression; the checks
// above hold the compressed copies to it). That the embedded copy is tools/strip.js's output is build.sh's check on the
// built DLL (tools/check-embedded.js).
using var embeddedStream = typeof(Plugin).Assembly.GetManifestResourceStream(typeof(Plugin).Namespace + ".Web.fixes.js");
using var embeddedCopy = new MemoryStream();
embeddedStream?.CopyTo(embeddedCopy);
var embedded = embeddedStream is null ? null : embeddedCopy.ToArray();
Check("api: fixes.js is sent as the build embedded it, byte for byte", script is not null && embedded is not null && script.FileContents.AsSpan().SequenceEqual(embedded), embedded is null ? "no Web.fixes.js resource in the plugin" : $"{script?.FileContents.Length} bytes sent, {embedded.Length} embedded");
var nodeFiles = Directory.CreateTempSubdirectory();
// ...and the script sent parses (node --check), for a run of this suite alone: build.sh's tools/check-served.js checks
// it too.
var sentFile = Path.Combine(nodeFiles.FullName, "fixes.sent.js");
File.WriteAllBytes(sentFile, script?.FileContents ?? []);
var (checkExit, checkErrors) = RunNode(["--check", sentFile]);
Check("0.15 api: the script as sent parses (node --check)", script is not null && checkExit == 0, checkErrors);
nodeFiles.Delete(true);

// The repository holding the suite's build folder: the first folder up with a build.sh (the build maps source paths, so
// CallerFilePath can't; and a worktree inside another checkout must not reach that checkout's copy). Null when none.
string? RepoRoot()
{
    var up = new DirectoryInfo(AppContext.BaseDirectory);
    while (up is not null && !File.Exists(Path.Combine(up.FullName, "build.sh")))
    {
        up = up.Parent;
    }

    return up?.FullName;
}

// node with these arguments: its exit code (null when it didn't run or end within a minute) and what it
// printed on stderr, or why.
(int? Exit, string Errors) RunNode(string[] args)
{
    var start = new System.Diagnostics.ProcessStartInfo("node", args) { RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false };
    try
    {
        using var run = System.Diagnostics.Process.Start(start)!; // Start returns null only for UseShellExecute
        // Both read asynchronously, so the timeout below holds while node hangs with its streams open.
        var errors = run.StandardError.ReadToEndAsync();
        _ = run.StandardOutput.ReadToEndAsync();
        if (!run.WaitForExit(TimeSpan.FromMinutes(1)))
        {
            run.Kill(true);
            return (null, "node didn't end within a minute");
        }

        return (run.ExitCode, errors.Result.Trim());
    }
    catch (System.ComponentModel.Win32Exception ex)
    {
        return (null, "node didn't run: " + ex.Message);
    }
}

Check("0.14 api: status names each fix from the catalogue", status.Single(x => x.Id == "bitrate-cap").Name == "Auto quality capped far too low (Android, away from home)" && status.All(x => !string.IsNullOrEmpty(x.Name)));
Check("0.14: the catalogue, the switches and the log list the same fixes", FixCatalog.All.Count == new PluginConfiguration().EnabledFixes().Count && FixCatalog.All.All(f => new FixLog(NullLogger<FixLog>.Instance).Record(f.Id, "d", "c", null, t0)) && FixCatalog.All.Select(f => f.Id).Distinct().Count() == FixCatalog.All.Count);

// ---------------- The DLL
using (var pe = new PEReader(File.OpenRead(typeof(Plugin).Assembly.Location)))
{
    var md = pe.GetMetadataReader();
    var refs = md.AssemblyReferences.Select(h => md.GetAssemblyReference(h)).Select(r => md.GetString(r.Name) + " " + r.Version).ToList();
    Check("dll: binds to any Jellyfin 12.x", refs.Where(r => r.StartsWith("MediaBrowser", StringComparison.Ordinal)).All(r => r.EndsWith(" 12.0.0.0", StringComparison.Ordinal)), string.Join(", ", refs));
    var resources = md.ManifestResources.Select(h => md.GetString(md.GetManifestResource(h).Name)).ToList();
    Check("dll: page and script embedded", resources.Count == 2 && resources.Any(r => r.EndsWith("fixes.js", StringComparison.Ordinal)) && resources.Any(r => r.EndsWith("configPage.html", StringComparison.Ordinal)), string.Join(",", resources));
}

// ---------------- Live: page injection on a Kestrel server (gzip, a BaseUrl), with the other two plugins when built
// A Kestrel server on a free port, logging nothing: the services and pipeline each live test gives it, started; with
// its address (http://127.0.0.1:<port>, no trailing slash).
async Task<(WebApplication App, string Url)> TestHost(Action<IServiceCollection> services, Action<WebApplication> pipeline)
{
    var hostBuilder = WebApplication.CreateBuilder();
    hostBuilder.Logging.ClearProviders();
    hostBuilder.WebHost.UseUrls("http://127.0.0.1:0");
    services(hostBuilder.Services);
    hostBuilder.Services.AddSingleton(typeof(ILogger<>), typeof(NullLogger<>));
    var host = hostBuilder.Build();
    pipeline(host);
    await host.StartAsync();
    return (host, host.Urls.First());
}

var webRoot = Directory.CreateTempSubdirectory().FullName;
File.WriteAllText(Path.Combine(webRoot, "index.html"), Page);
File.WriteAllText(Path.Combine(webRoot, "config.json"), "{\"plugins\":[]}");
var (app, liveBase) = await TestHost(
    services =>
    {
        services.AddResponseCompression(); // as Jellyfin registers it: its defaults, so nothing over HTTPS
#if WITH_DOGEAR
        services.AddTransient<IStartupFilter, Jellyfin.Plugin.DogEar.Web.WebClientInjectionStartupFilter>();
#endif
#if WITH_PROBE
        services.AddTransient<IStartupFilter, Jellyfin.Plugin.HomeLoadProbe.Web.ProbeInjectionStartupFilter>();
        Jellyfin.Plugin.HomeLoadProbe.Plugin.Config.Enabled = true;
#endif
        services.AddTransient<IStartupFilter, FixesInjectionStartupFilter>();
    },
    live =>
    {
        live.Map("/jf", main =>
        {
            main.UseResponseCompression();
            main.UseDefaultFiles(new DefaultFilesOptions { FileProvider = new PhysicalFileProvider(webRoot), RequestPath = "/web" });
            main.UseStaticFiles(new StaticFileOptions { FileProvider = new PhysicalFileProvider(webRoot), RequestPath = "/web" });
        });
        // 1.0.1: a page whose own handler fails (the rest of Jellyfin's pipeline) must stay an error, not become an empty page.
        live.Map("/broken/web/index.html", b => b.Run(_ => throw new InvalidOperationException("Jellyfin's own failure")));
    });
using (var http = new HttpClient(new HttpClientHandler { AutomaticDecompression = DecompressionMethods.None }))
{
    async Task<(HttpResponseMessage Resp, string Body, byte[] Raw)> Get(string path)
    {
        var req = new HttpRequestMessage(HttpMethod.Get, liveBase + path);
        req.Headers.TryAddWithoutValidation("Accept-Encoding", "gzip, br");
        var resp = await http.SendAsync(req);
        // 0.15: compressed when Web Client Fixes is the outermost of the plugins (alone here); plain inside DogEar's.
        var raw = await resp.Content.ReadAsByteArrayAsync();
        var coding = string.Join(",", resp.Content.Headers.ContentEncoding);
        return (resp, coding == "br" ? Unbrotli(raw) : coding == "gzip" ? Gunzip(raw) : Encoding.UTF8.GetString(raw), raw);
    }

    Switches(cfg, false);
    var off = await Get("/jf/web/");
    Check("live: all fixes off -> script not added", off.Resp.StatusCode == HttpStatusCode.OK && !off.Body.Contains("WebClientFixes", StringComparison.Ordinal));
    Switches(cfg, true);
    var liveRetirement = Retirement("live", logger: NullLogger.Instance);
    liveRetirement.OnStartup(new Version(12, 4, 0), cfg);
    var on = await Get("/jf/web/index.html");
    Check("live: script added with every fix", on.Body.Contains("../WebClientFixes/fixes.js?v=", StringComparison.Ordinal) && on.Body.Contains(" data-f=\"" + AllIds + "\"></script>", StringComparison.Ordinal), on.Body);
    Check("live: ahead of jellyfin-web", on.Body.IndexOf("fixes.js", StringComparison.Ordinal) < on.Body.IndexOf("main.jellyfin.bundle.js", StringComparison.Ordinal));
    // The Content-Length the server sent: ContentLength alone falls back to the buffered body's length.
    var sentLength = on.Resp.Content.Headers.NonValidated.TryGetValues("Content-Length", out var sentHeader) ? sentHeader.ToString() : null;
    Check("live: length right (where one is given: a compressed page goes out chunked, as Jellyfin's own does)", sentLength == on.Raw.Length.ToString(System.Globalization.CultureInfo.InvariantCulture) || (sentLength is null && on.Resp.Content.Headers.ContentEncoding.Count > 0), sentLength + " for " + on.Raw.Length);
    liveRetirement.OnStartup(new Version(12, 5, 0), cfg);
    liveRetirement.Record("native-subtitles", "fixed", "d", "Test Desktop", null);
    var checking = await Get("/jf/web/");
    Check("0.10 live: after an upgrade the fixes are checked (c=), the unchecked ones (none) left on (f=), a retired one left out", checking.Body.Contains(" data-f=\"app-links,app-script-cache,app-notification,dashboard-pages,sidebar-links,library-options,early-pause,still-watching,keep-sign-in\" data-c=\"" + string.Join(",", AllIds.Split(',').Except(new[] { "app-links", "app-script-cache", "app-notification", "dashboard-pages", "sidebar-links", "library-options", "early-pause", "still-watching", "keep-sign-in", "native-subtitles" })) + "\"></script>", StringComparison.Ordinal), checking.Body);
    Switches(cfg, false, nameof(cfg.FixNativeSubtitles));
    var allRetired = await Get("/jf/web/");
    Check("0.10 live: every fix off or retired -> script not added", !allRetired.Body.Contains("WebClientFixes", StringComparison.Ordinal));
    Switches(cfg, true, nameof(cfg.FixNativeSubtitles));
    var broken = await Get("/broken/web/index.html");
    Check("live: an error further down the pipeline passes through (500, not an empty 200)", broken.Resp.StatusCode == HttpStatusCode.InternalServerError, broken.Resp.StatusCode.ToString());
#if WITH_DOGEAR
    Check("live: stacks with DogEar's injection", on.Body.Contains("../Audiobooks/Client/audiobooks.js", StringComparison.Ordinal));
#endif
#if WITH_PROBE
    Check("live: stacks with Home Load Probe's injection", on.Body.Contains("../HomeLoadProbe/probe.js", StringComparison.Ordinal));
#endif
}

await app.StopAsync();

// ---------------- 0.15 live: the edited page compressed as the device asks, with an ETag, and 304s
// Web Client Fixes alone, outermost, with Jellyfin's response compression inside it and Jellyfin's Cache-Control on
// index.html. A request marked X-Outer goes through StripsLikeAnOuterPlugin first, standing for DogEar or Home Load Probe
// wrapping Web Client Fixes: they take off Accept-Encoding and If-None-Match before it sees them.
var someTag = FixesInjectionStartupFilter.EntityTag(Encoding.UTF8.GetBytes(Page));
var someStrong = someTag.Substring(2); // the same tag without W/, as a device or proxy may send it back
Check("0.15 page: the ETag is weak (Brotli, gzip and plain share it), \"wcf-\" and 16 hex digits of the page's SHA-256, and another page has another", System.Text.RegularExpressions.Regex.IsMatch(someTag, "^W/\"wcf-[0-9a-f]{16}\"$") && someTag == FixesInjectionStartupFilter.EntityTag(Encoding.UTF8.GetBytes(Page)) && someTag != FixesInjectionStartupFilter.EntityTag(Encoding.UTF8.GetBytes(Page + " ")), someTag);
Check("0.15 page: If-None-Match parsed with care: tabs and a comma inside a tag are read right; junk, an unclosed quote or a bare tag match nothing (the page goes out in full)", FixesInjectionStartupFilter.NoneMatchHas("\t\"a,b\" ,\t" + someTag, someTag) && !FixesInjectionStartupFilter.NoneMatchHas("\"a," + someStrong.Trim('"') + "\"", someTag) && !FixesInjectionStartupFilter.NoneMatchHas("junk, " + someTag, someTag) && !FixesInjectionStartupFilter.NoneMatchHas("\"open", someTag) && !FixesInjectionStartupFilter.NoneMatchHas(someStrong.Trim('"'), someTag) && !FixesInjectionStartupFilter.NoneMatchHas(string.Empty, someTag) && FixesInjectionStartupFilter.NoneMatchHas(" " + someTag, someTag) && FixesInjectionStartupFilter.NoneMatchHas(someStrong, someTag));
var bigPage = Page.Replace("</head>", string.Concat(Enumerable.Repeat("<link rel=\"preload\" href=\"chunk.js\" as=\"script\">", 60)) + "</head>", StringComparison.Ordinal);
var pageRoot = Directory.CreateTempSubdirectory().FullName;
File.WriteAllText(Path.Combine(pageRoot, "index.html"), bigPage);
var (pageApp, pageBase) = await TestHost(
    services =>
    {
        services.AddResponseCompression(); // as Jellyfin registers it: its defaults, so nothing over HTTPS
        services.AddTransient<IStartupFilter, StripsLikeAnOuterPlugin>();
        services.AddTransient<IStartupFilter, FixesInjectionStartupFilter>();
    },
    pages =>
    {
        pages.UseResponseCompression();
        // The page with a Vary of another header whose name holds "Accept-Encoding".
        pages.Map("/varied/web/index.html", b => b.Run(async c =>
        {
            c.Response.ContentType = "text/html";
            c.Response.Headers.Vary = "X-Accept-Encoding-Hint";
            await c.Response.WriteAsync(bigPage);
        }));
        pages.UseDefaultFiles(new DefaultFilesOptions { FileProvider = new PhysicalFileProvider(pageRoot), RequestPath = "/web" });
        pages.UseStaticFiles(new StaticFileOptions { FileProvider = new PhysicalFileProvider(pageRoot), RequestPath = "/web", OnPrepareResponse = c => c.Context.Response.Headers.CacheControl = "no-cache" });
    });
using (var pageHttp = new HttpClient(new HttpClientHandler { AutomaticDecompression = DecompressionMethods.None }))
{
    async Task<(HttpResponseMessage Resp, byte[] Raw)> Load(string acceptEncoding, string? ifNoneMatch = null, bool outer = false, string path = "/web/", string? range = null, (string Name, string Value)? extra = null)
    {
        var req = new HttpRequestMessage(HttpMethod.Get, pageBase + path);
        if (extra is { } header)
        {
            req.Headers.TryAddWithoutValidation(header.Name, header.Value);
        }

        if (range is not null)
        {
            req.Headers.TryAddWithoutValidation("Range", range);
        }

        if (acceptEncoding.Length > 0)
        {
            req.Headers.TryAddWithoutValidation("Accept-Encoding", acceptEncoding);
        }

        if (ifNoneMatch is not null)
        {
            req.Headers.TryAddWithoutValidation("If-None-Match", ifNoneMatch);
        }

        if (outer)
        {
            req.Headers.Add("X-Outer", "1");
        }

        var resp = await pageHttp.SendAsync(req);
        return (resp, await resp.Content.ReadAsByteArrayAsync());
    }

    string CodingOf(HttpResponseMessage r) => string.Join(",", r.Content.Headers.ContentEncoding);
    string TagOf(HttpResponseMessage r) => r.Headers.ETag?.ToString() ?? string.Empty;
    bool Varies(HttpResponseMessage r) => r.Headers.Vary.Contains("Accept-Encoding", StringComparer.OrdinalIgnoreCase);
    // The Content-Length the server sent: ContentLength alone falls back to the buffered body's length.
    bool Sized(HttpResponseMessage r, byte[] raw) => r.Content.Headers.NonValidated.TryGetValues("Content-Length", out var sent) && sent.ToString() == raw.Length.ToString(System.Globalization.CultureInfo.InvariantCulture);
    var pageVersion = typeof(Plugin).Assembly.GetName().Version!.ToString();
    string Edited() => FixesInjectionStartupFilter.Inject(bigPage, pageVersion, FixesInjectionStartupFilter.CurrentModes());
    var edited = Edited();

    var brPage = await Load("gzip, deflate, br, zstd");
    var etag = TagOf(brPage.Resp);
    var hasTag = brPage.Resp.Headers.ETag is { IsWeak: true } && etag.Length > 4;
    Check("0.15 page: Brotli where the device takes br, compressed once (Jellyfin's compression inside doesn't again), the edited page inside, a weak ETag, Vary", brPage.Resp.StatusCode == HttpStatusCode.OK && CodingOf(brPage.Resp) == "br" && Unbrotli(brPage.Raw) == edited && edited.Contains(FixesInjectionStartupFilter.ScriptPath, StringComparison.Ordinal) && hasTag && Varies(brPage.Resp) && brPage.Raw.Length * 3 < Encoding.UTF8.GetByteCount(edited), $"{CodingOf(brPage.Resp)} {etag} {brPage.Raw.Length} of {Encoding.UTF8.GetByteCount(edited)} B");
    var gzPage = await Load("gzip, deflate");
    Check("0.15 page: gzipped where the device takes gzip and not br, the same page and ETag", gzPage.Resp.StatusCode == HttpStatusCode.OK && CodingOf(gzPage.Resp) == "gzip" && Gunzip(gzPage.Raw) == edited && hasTag && TagOf(gzPage.Resp) == etag && Varies(gzPage.Resp), $"{CodingOf(gzPage.Resp)} {TagOf(gzPage.Resp)}");
    var plainPage = await Load("deflate");
    var nonePage = await Load(string.Empty);
    Check("0.15 page: plain where the device takes neither (or says nothing), the same page and ETag, Vary", new[] { plainPage, nonePage }.All(p => p.Resp.StatusCode == HttpStatusCode.OK && CodingOf(p.Resp) == string.Empty && Encoding.UTF8.GetString(p.Raw) == edited && Sized(p.Resp, p.Raw) && Varies(p.Resp) && TagOf(p.Resp) == etag) && hasTag, $"{CodingOf(plainPage.Resp)} {TagOf(plainPage.Resp)} {TagOf(nonePage.Resp)}");
    // The device's whole header reaches Jellyfin's compression, q-values and all (the choice itself is ASP.NET Core's).
    var qCases = new[] { ("br;q=0, gzip", "gzip"), ("gzip;q=1.0, br;q=0.5", "gzip"), ("identity;q=1, gzip;q=0.5", string.Empty) };
    var qGot = new List<string>();
    var qTagged = true;
    foreach (var (accept, _) in qCases)
    {
        var p = await Load(accept);
        qGot.Add(CodingOf(p.Resp));
        qTagged &= TagOf(p.Resp) == etag && Varies(p.Resp);
    }

    Check("0.15 page: the device's q-values reach Jellyfin's compression: q=0 refuses a coding, the higher q wins, identity above both is plain", qGot.SequenceEqual(qCases.Select(c => c.Item2)) && qTagged && hasTag, string.Join(" | ", qCases.Select((c, i) => $"{c.Item1} -> {qGot[i]}")));
    Check("0.15 page: the ETag stays while the page does", TagOf((await Load("br")).Resp) == etag && hasTag);
    cfg.FixPauseKey = false;
    var fewer = await Load("br");
    Check("0.15 page: a switch changing the page changes its ETag", hasTag && fewer.Resp.Headers.ETag is not null && TagOf(fewer.Resp) != etag && Unbrotli(fewer.Raw) == Edited() && Edited() != edited, TagOf(fewer.Resp));
    var stale = await Load("br", TagOf(fewer.Resp));
    cfg.FixPauseKey = true;
    var restored = await Load("br", TagOf(fewer.Resp));
    Check("0.15 page: ...and back: the page's first ETag again, and the other one no longer answers 304", stale.Resp.StatusCode == HttpStatusCode.NotModified && restored.Resp.StatusCode == HttpStatusCode.OK && TagOf(restored.Resp) == etag && Unbrotli(restored.Raw) == edited && hasTag, $"{stale.Resp.StatusCode} {restored.Resp.StatusCode}");
    var reload = await Load("gzip, deflate, br, zstd", etag);
    Check("0.15 page: a reload with the page's ETag gets a 304: no body, the ETag, Vary, Jellyfin's Cache-Control", reload.Resp.StatusCode == HttpStatusCode.NotModified && reload.Raw.Length == 0 && TagOf(reload.Resp) == etag && Varies(reload.Resp) && reload.Resp.Headers.CacheControl?.NoCache == true && hasTag, $"{reload.Resp.StatusCode} {reload.Raw.Length} B {reload.Resp.Headers.CacheControl}");
    var listed = await Load("br", "\"older\", " + etag);
    var strong = await Load("br", etag.Substring(2));
    var any = await Load(string.Empty, "*");
    Check("0.15 page: If-None-Match read as a list, weakly (the tag without W/ matches too), and \"*\"", new[] { listed, strong, any }.All(p => p.Resp.StatusCode == HttpStatusCode.NotModified && p.Raw.Length == 0) && hasTag, $"{listed.Resp.StatusCode} {strong.Resp.StatusCode} {any.Resp.StatusCode}");
    var other = await Load("br", "\"wcf-0000000000000000\", W/\"x\"");
    Check("0.15 page: another ETag: the page in full", other.Resp.StatusCode == HttpStatusCode.OK && CodingOf(other.Resp) == "br" && Unbrotli(other.Raw) == edited && TagOf(other.Resp) == etag && hasTag, other.Resp.StatusCode.ToString());
    var wrapped = await Load("gzip, deflate, br", etag, outer: true);
    Check("0.15 page: inside a plugin that took Accept-Encoding and If-None-Match off: plain, in full, with the ETag (the outermost one decides what the device gets)", wrapped.Resp.StatusCode == HttpStatusCode.OK && CodingOf(wrapped.Resp) == string.Empty && Encoding.UTF8.GetString(wrapped.Raw) == edited && Sized(wrapped.Resp, wrapped.Raw) && TagOf(wrapped.Resp) == etag && hasTag, $"{wrapped.Resp.StatusCode} {CodingOf(wrapped.Resp)} {TagOf(wrapped.Resp)}");
    var varied = await Load(string.Empty, path: "/varied/web/index.html");
    Check("page: Vary gets Accept-Encoding as a token of its own, beside another header's name that holds it", varied.Resp.StatusCode == HttpStatusCode.OK && varied.Resp.Headers.Vary.Contains("Accept-Encoding", StringComparer.OrdinalIgnoreCase) && varied.Resp.Headers.Vary.Contains("X-Accept-Encoding-Hint"), string.Join(",", varied.Resp.Headers.Vary));
    var unmodified = await Load(string.Empty, extra: ("If-Unmodified-Since", "Mon, 01 Jan 1990 00:00:00 GMT"));
    var matching = await Load(string.Empty, extra: ("If-Match", "\"jellyfins-own-tag\""));
    Check("page: If-Unmodified-Since and If-Match aren't judged against the unedited file: the edited page (it has no Last-Modified, and its tag is its own)", new[] { unmodified, matching }.All(p => p.Resp.StatusCode == HttpStatusCode.OK && Encoding.UTF8.GetString(p.Raw) == edited && TagOf(p.Resp) == etag) && hasTag, $"{unmodified.Resp.StatusCode} {matching.Resp.StatusCode}");
    var ranged = await Load(string.Empty, range: "bytes=0-99");
    Check("page: a Range request gets the whole edited page (200), not part of the unedited file, and no Accept-Ranges", ranged.Resp.StatusCode == HttpStatusCode.OK && Encoding.UTF8.GetString(ranged.Raw) == edited && TagOf(ranged.Resp) == etag && !ranged.Resp.Headers.AcceptRanges.Any() && hasTag, $"{ranged.Resp.StatusCode} {ranged.Raw.Length} B {string.Join(",", ranged.Resp.Headers.AcceptRanges)}");
}

await pageApp.StopAsync();

// ---------------- 0.17 live: parental-refusal on the server: ParentalControl on the access schedule's refusals
// Jellyfin's authorization as its DefaultAuthorizationHandler decides (remote without remote access refused, then
// administrators pass, then the schedule), behind a sign-in read from test headers. Its user manager and network
// manager are fakes; the user manager counts the plugin's lookups. A request with X-Test-Code stands for a Jellyfin
// that marks the refusal itself (the code given). Last here: it sets FixRetirement.Current to retirements of its own.
var world = new ParentalWorld();
JfUser NewUser(string name, AccessSchedule? schedule, bool remoteAccess)
{
    var u = new JfUser(name, "test-auth", "test-reset");
    if (schedule is not null)
    {
        u.AccessSchedules.Add(schedule);
    }

    u.SetPermission(PermissionKind.EnableRemoteAccess, remoteAccess);
    world.Users[u.Id] = u;
    return u;
}

// Outside: one day of the week, two days on (not today, local time or UTC, even across midnight); inside: every day.
var notToday = Enum.Parse<DynamicDayOfWeek>(DateTime.Now.AddDays(2).DayOfWeek.ToString());
var kid = NewUser("kid", new AccessSchedule(notToday, 0, 24, Guid.Empty), true);
var homeKid = NewUser("home-kid", new AccessSchedule(notToday, 0, 24, Guid.Empty), false);
var allowedKid = NewUser("allowed-kid", new AccessSchedule(DynamicDayOfWeek.Everyday, 0, 24, Guid.Empty), true);
var scheduledAdmin = NewUser("admin", new AccessSchedule(notToday, 0, 24, Guid.Empty), true);
Check("0.17 parental: the test's users as Jellyfin sees them (outside, inside the schedule)", !kid.IsParentalScheduleAllowed() && !homeKid.IsParentalScheduleAllowed() && allowedKid.IsParentalScheduleAllowed() && kid.HasPermission(PermissionKind.EnableRemoteAccess) && !homeKid.HasPermission(PermissionKind.EnableRemoteAccess));
var parentalLogger = new ListLogger();
var parentalLog = new FixLog(parentalLogger);
var parentalClock = new ManualClock();
var (parentalApp, parentalBase) = await TestHost(
    services =>
    {
        services.AddTransient<IStartupFilter, ParentalRefusalStartupFilter>();
        services.AddSingleton(parentalLog);
        services.AddSingleton(world);
        services.AddSingleton<TimeProvider>(parentalClock);
        services.AddSingleton(Fake<IUserManager>.Of((m, a) => m.Name == nameof(IUserManager.GetUserById) ? world.Lookup((Guid)a![0]!) : null));
        services.AddSingleton(Fake<INetworkManager>.Of((m, a) => m.Name == nameof(INetworkManager.IsInLocalNetwork) ? !world.Remote : null));
        services.AddAuthentication("Test").AddScheme<AuthenticationSchemeOptions, TestSignIn>("Test", null);
        services.AddAuthorization(o =>
        {
            o.DefaultPolicy = new AuthorizationPolicyBuilder("Test").RequireAuthenticatedUser().AddRequirements(new ScheduleRequirement()).Build();
            // As Jellyfin's: administrators only, by their role alone; and the schedule ignored (the plugin's reports)
            o.AddPolicy("RequiresElevation", p => p.AddAuthenticationSchemes("Test").RequireClaim(ClaimTypes.Role, "Administrator"));
            o.AddPolicy("IgnoreParentalControl", p => p.AddAuthenticationSchemes("Test").AddRequirements(new ScheduleRequirement { ValidateParentalSchedule = false }));
        });
        services.AddSingleton<IAuthorizationHandler, ScheduleAuthorization>();
    },
    parental =>
    {
        parental.UseRouting();
        parental.Use((context, next) =>
        {
            var code = context.Request.Headers["X-Test-Code"].ToString();
            if (code.Length > 0)
            {
                context.Response.OnStarting(() =>
                {
                    if (context.Response.StatusCode == StatusCodes.Status403Forbidden)
                    {
                        context.Response.Headers[ParentalRefusalStartupFilter.ErrorCodeHeader] = code;
                    }

                    return Task.CompletedTask;
                });
            }

            return next();
        });
        parental.UseAuthentication();
        parental.UseAuthorization();
        parental.MapGet("/Users/Me", () => "me").RequireAuthorization();
        parental.MapGet("/System/Configuration", () => Results.StatusCode(StatusCodes.Status403Forbidden)).RequireAuthorization(); // a refusal of the endpoint's own
        parental.MapPost("/Users/AuthenticateByName", () => Results.StatusCode(StatusCodes.Status403Forbidden)); // sign-in asks for no authorization
        parental.MapGet("/Plugins/Configuration", () => "config").RequireAuthorization("RequiresElevation");
        parental.MapGet("/WebClientFixes/Refused", () => Results.StatusCode(StatusCodes.Status403Forbidden)).RequireAuthorization("IgnoreParentalControl"); // a refusal of its own
    });
var parentalRetire = Retirement("parental");
parentalRetire.OnStartup(new Version(12, 4, 0), cfg);
cfg.FixParentalRefusal = true;
using (var parentalHttp = new HttpClient())
{
    // Each a minute after the last (a device's refusals count once a minute), unless soon.
    var exposed = string.Empty; // the last answer's Access-Control-Expose-Headers
    async Task<(HttpStatusCode Status, string Code)> Ask(JfUser user, string path = "/Users/Me", bool admin = false, string? code = null, string device = "kid-tablet", bool soon = false, string? origin = null)
    {
        parentalClock.Now += soon ? TimeSpan.FromSeconds(1) : TimeSpan.FromSeconds(61);
        var req = new HttpRequestMessage(path == "/Users/AuthenticateByName" ? HttpMethod.Post : HttpMethod.Get, parentalBase + path);
        req.Headers.Add("X-Test-User", user.Id.ToString("N"));
        req.Headers.Add("X-Test-Device", device);
        if (admin)
        {
            req.Headers.Add("X-Test-Admin", "1");
        }

        if (code is not null)
        {
            req.Headers.Add("X-Test-Code", code);
        }

        if (origin is not null)
        {
            req.Headers.Add("Origin", origin);
        }

        using var resp = await parentalHttp.SendAsync(req);
        exposed = resp.Headers.TryGetValues("Access-Control-Expose-Headers", out var exposedHeaders) ? string.Join(",", exposedHeaders) : string.Empty;
        return (resp.StatusCode, resp.Headers.TryGetValues(ParentalRefusalStartupFilter.ErrorCodeHeader, out var codes) ? string.Join("|", codes) : string.Empty);
    }

    int Stepped() => parentalLog.Status().Single(x => x.Id == "parental-refusal").Count;
    var refused = (HttpStatusCode.Forbidden, "ParentalControl");
    var bare = (HttpStatusCode.Forbidden, string.Empty);

    var outside = await Ask(kid);
    Check("0.17 parental: a user outside their access schedule: the 403 says ParentalControl, looked up once, counted, logged with the issue", outside == refused && world.Lookups == 1 && Stepped() == 1 && parentalLogger.Lines.Count == 1 && parentalLogger.Lines[0].Contains("#17740", StringComparison.Ordinal) && parentalLogger.Lines[0].Contains("kid-tablet", StringComparison.Ordinal), $"{outside} lookups {world.Lookups} {string.Join(" | ", parentalLogger.Lines)}");
    // 0.17.1: a jellyfin-web on another origin can read the code only if the refusal exposes it (Jellyfin's CORS exposes
    // no header). Within the minute, so not counted again.
    var crossOrigin = await Ask(kid, origin: "https://web.example", soon: true);
    var crossExposed = exposed;
    var sameOrigin = await Ask(kid, soon: true);
    Check("0.17.1 parental: from another origin, the code exposed to it; from the server's own page, nothing added", crossOrigin == refused && crossExposed == ParentalRefusalStartupFilter.ErrorCodeHeader && sameOrigin == refused && exposed.Length == 0 && Stepped() == 1, $"{crossOrigin} '{crossExposed}' {sameOrigin} '{exposed}' {Stepped()}");
    var lookups = world.Lookups;
    var inside = await Ask(allowedKid);
    Check("0.17 parental: inside the schedule: 200, no code, nobody looked up", inside == (HttpStatusCode.OK, string.Empty) && world.Lookups == lookups, $"{inside} lookups {world.Lookups - lookups}");
    var own = await Ask(allowedKid, "/System/Configuration");
    Check("0.17 parental: another 403 (the endpoint's own, to a user inside the schedule): left alone", own == bare && Stepped() == 1, own.ToString());
    lookups = world.Lookups;
    var adminOk = await Ask(scheduledAdmin, admin: true);
    var adminRefused = await Ask(scheduledAdmin, "/System/Configuration", admin: true);
    Check("0.17 parental: an administrator (here with a schedule that rules now out) passes, and a 403 to one is left alone, without a lookup", adminOk == (HttpStatusCode.OK, string.Empty) && adminRefused == bare && world.Lookups == lookups && Stepped() == 1, $"{adminOk} {adminRefused} lookups {world.Lookups - lookups}");
    world.Remote = true;
    var remoteRefused = await Ask(homeKid);
    var remoteAllowed = await Ask(kid);
    world.Remote = false;
    var atHome = await Ask(homeKid, device: "home-tablet");
    Check("0.17 parental: from outside the network, refused for having no remote access: left alone (Jellyfin checks that first); with remote access, or without it at home: ParentalControl", remoteRefused == bare && remoteAllowed == refused && atHome == refused && Stepped() == 3, $"{remoteRefused} {remoteAllowed} {atHome}");
    var signIn = await Ask(kid, "/Users/AuthenticateByName");
    Check("0.17 parental: sign-in's own 403 (no authorization asked): left alone", signIn == bare && Stepped() == 3, signIn.ToString());
    var elevation = await Ask(kid, "/Plugins/Configuration");
    var ignoring = await Ask(kid, "/WebClientFixes/Refused");
    Check("0.17 parental: refusals by a policy that doesn't look at the schedule (administrators only; the schedule ignored, the endpoint's own 403): left alone, not counted", elevation == bare && ignoring == bare && Stepped() == 3, $"{elevation} {ignoring}");
    cfg.FixParentalRefusal = false;
    lookups = world.Lookups;
    var switchedOff = await Ask(kid);
    cfg.FixParentalRefusal = true;
    var switchedOn = await Ask(kid);
    Check("0.17 parental: switched off: a bare 403, nobody looked up; back on, no restart: ParentalControl", switchedOff == bare && world.Lookups == lookups + 1 && switchedOn == refused && Stepped() == 4, $"{switchedOff} {switchedOn}");
    var marked = await Ask(kid, code: "ParentalControl");
    var otherCode = await Ask(kid, code: "SomethingElse");
    Check("0.17 parental: a code Jellyfin gave is kept as it is (ParentalControl once, another code untouched), not counted", marked == refused && otherCode == (HttpStatusCode.Forbidden, "SomethingElse") && Stepped() == 4, $"{marked} {otherCode}");
    // A refused page: a dozen requests from one device within the minute count once; another device's count too.
    var page = new[] { await Ask(kid), await Ask(kid, soon: true), await Ask(kid, soon: true) };
    var otherDevice = await Ask(kid, device: "kid-phone", soon: true);
    var steppedPage = Stepped();
    var nextMinute = await Ask(kid);
    Check("0.17 parental: a device's refusals counted once a minute (all marked), another device's apart, the next minute's again", page.All(r => r == refused) && otherDevice == refused && nextMinute == refused && steppedPage == 6 && Stepped() == 7, $"stepped {steppedPage} then {Stepped()}");

    // Checking, after a Jellyfin upgrade: Jellyfin's own code a clean pass; a refusal without it the bug, and it is added.
    parentalRetire.OnStartup(new Version(12, 5, 0), cfg);
    var checkingModes = parentalRetire.Modes(cfg).Check.Contains("parental-refusal");
    var cleanPass = await Ask(kid, code: "ParentalControl");
    var cleanState = S(parentalRetire, "parental-refusal");
    Check("0.17 parental: checking, a refusal Jellyfin marked itself: a clean pass, from the device of the sign-in", checkingModes && cleanPass == refused && cleanState.Mode == FixMode.Checking && cleanState.Clean == 1 && Stepped() == 7, $"{cleanState.Mode} {cleanState.Clean}");
    var elevationChecked = await Ask(kid, "/Plugins/Configuration");
    var stillChecking = S(parentalRetire, "parental-refusal").Mode == FixMode.Checking;
    Check("0.17 parental: checking, an administrator-only endpoint's refusal: neither the bug nor marked", elevationChecked == bare && stillChecking && Stepped() == 7, elevationChecked.ToString());
    var checkedBug = await Ask(kid);
    var bugState = S(parentalRetire, "parental-refusal");
    Check("0.17 parental: checking, a bare refusal: the bug (on until the next upgrade), and marked all the same", checkedBug == refused && bugState.Mode == FixMode.Active && bugState.Reason!.Contains("on kid-tablet: the access schedule refused GET /Users/Me without X-Application-Error-Code", StringComparison.Ordinal) && Stepped() == 8, bugState.Reason);

    // Watching (off, after clean passes): a bare refusal brings it back, and is marked.
    parentalRetire.OnStartup(new Version(12, 6, 0), cfg);
    foreach (var device in new[] { "d1", "d2", "d3", "d4" })
    {
        await Ask(kid, code: "ParentalControl", device: device);
    }

    now = now.AddDays(1);
    await Ask(kid, code: "ParentalControl", device: "d1");
    var watched = S(parentalRetire, "parental-refusal").Mode == FixMode.Watching && parentalRetire.Modes(cfg).Watch.Contains("parental-refusal");
    var cameBack = await Ask(kid);
    var backState = S(parentalRetire, "parental-refusal");
    Check("0.17 parental: watched after clean passes; then a bare refusal: back on, and marked", watched && cameBack == refused && backState.Mode == FixMode.Active && backState.Reason!.Contains("came back", StringComparison.Ordinal) && Stepped() == 9, $"{watched} {cameBack} {backState.Mode} {backState.Reason}");

    // Retired (a Jellyfin listed as having fixed it): left alone.
    var retiredRetire = RetiredByJellyfin("parental-refusal");
    var retired = await Ask(kid);
    Check("0.17 parental: retired: left alone", S(retiredRetire, "parental-refusal").Mode == FixMode.Retired && retired == bare && Stepped() == 9, retired.ToString());
}

await parentalApp.StopAsync();

// ---------------- sessions-hardware on the server: a non-administrator's GET /Sessions clears a transcode's type for all
// Jellyfin 12.4's SessionController.GetSessions (SessionManager.cs 2161-2170), as SessionController below does it:
// for a user who isn't an administrator, their own sessions' live TranscodingInfo set to none (fixed: a Jellyfin that
// hides it on a copy), then answered with DTOs holding those same objects (ToSessionInfoDto), written as JSON once the
// action is done. hold: the action waits, after the clearing, until released; slow: the answer waits before it is written.
var hwWorld = new HwWorld();
var hwManager = Fake<ISessionManager>.Of((m, a) => m.Name == "get_Sessions" ? hwWorld.Sessions : null);
var bobId = Guid.NewGuid();
var aliceId = Guid.NewGuid();
var hwAdminId = Guid.NewGuid();
SessionInfo HwSession(Guid user, string device, HwAccel? type)
{
    var session = new SessionInfo(hwManager, NullLogger.Instance) { Id = device, UserId = user, DeviceId = device + "-id", DeviceName = device, Client = "Jellyfin Web", TranscodingInfo = type is null ? null : new TranscodingInfo { HardwareAccelerationType = type, VideoCodec = "h264", Bitrate = 4_000_000 } };
    hwWorld.Sessions.Add(session);
    return session;
}

var bobTv = HwSession(bobId, "bob-tv", HwAccel.vaapi);
var aliceTv = HwSession(aliceId, "alice-tv", HwAccel.qsv);
HwSession(hwAdminId, "admin-pc", null);
string HwLive() => $"{bobTv.TranscodingInfo!.HardwareAccelerationType},{aliceTv.TranscodingInfo!.HardwareAccelerationType}";
void HwReset()
{
    bobTv.TranscodingInfo!.HardwareAccelerationType = HwAccel.vaapi;
    aliceTv.TranscodingInfo!.HardwareAccelerationType = HwAccel.qsv;
}

var hwLog = new FixLog(new ListLogger());
var hwClock = new ManualClock();
var (hwApp, hwBase) = await TestHost(
    services =>
    {
        services.AddSingleton(hwLog);
        services.AddSingleton<TimeProvider>(hwClock);
        services.AddSingleton(hwManager);
        services.AddSingleton(hwWorld);
        services.AddSingleton<SessionsHardwareFilter>(); // as PluginServiceRegistrator registers it
        services.Configure<MvcOptions>(SessionsHardwareFilter.Register);
        services.AddControllers(o => o.Filters.Add(new HwSlowAnswer(hwWorld))).AddJsonOptions(o => o.JsonSerializerOptions.Converters.Add(new System.Text.Json.Serialization.JsonStringEnumConverter()));
        services.AddAuthentication("Test").AddScheme<AuthenticationSchemeOptions, TestSignIn>("Test", null);
    },
    hw =>
    {
        hw.UseRouting();
        hw.UseAuthentication();
        hw.MapControllers();
    });
var hwRetire = Retirement("hardware");
hwRetire.OnStartup(new Version(12, 4, 0), cfg);
cfg.FixSessionsHardware = true;
using (var hwHttp = new HttpClient())
{
    // Each a minute after the last (a device's listings count once a minute), unless soon. The answer as
    // "<device>=<type>,...".
    async Task<string> HwAsk(Guid user, string path = "/Sessions", bool admin = false, string device = "bob-phone", bool soon = false)
    {
        hwClock.Now += soon ? TimeSpan.FromSeconds(1) : TimeSpan.FromSeconds(61);
        var req = new HttpRequestMessage(HttpMethod.Get, hwBase + path);
        req.Headers.Add("X-Test-User", user.ToString("N"));
        req.Headers.Add("X-Test-Device", device);
        if (admin)
        {
            req.Headers.Add("X-Test-Admin", "1");
        }

        using var resp = await hwHttp.SendAsync(req);
        using var json = System.Text.Json.JsonDocument.Parse(await resp.Content.ReadAsStringAsync());
        return string.Join(",", json.RootElement.EnumerateArray().Select(e => e.GetProperty("deviceName").GetString() + "="
            + (e.GetProperty("transcodingInfo") is { ValueKind: System.Text.Json.JsonValueKind.Object } t ? t.GetProperty("hardwareAccelerationType").GetString() + (t.GetProperty("videoCodec").GetString() == "h264" ? string.Empty : "?") : "-")));
    }

    int HwStepped() => hwLog.Status().Single(x => x.Id == "sessions-hardware").Count;
    var adminList = await HwAsk(hwAdminId, admin: true, device: "admin-pc");
    Check("sessions-hardware: an administrator's listing: every type as it is, nothing changed or counted", adminList == "bob-tv=vaapi,alice-tv=qsv,admin-pc=-" && HwLive() == "vaapi,qsv" && HwStepped() == 0, $"{adminList} live {HwLive()}");
    var bobList = await HwAsk(bobId);
    Check("sessions-hardware: a non-administrator's listing: their own answer says none (a copy, the rest as it was), the live type put back, another user's untouched, counted", bobList == "bob-tv=none" && HwLive() == "vaapi,qsv" && HwStepped() == 1, $"{bobList} live {HwLive()} stepped {HwStepped()}");
    var bobAgain = await HwAsk(bobId, soon: true);
    var otherDevice = await HwAsk(bobId, device: "bob-tablet", soon: true);
    Check("sessions-hardware: a device's listings counted once a minute (all put back), another device's apart", bobAgain == "bob-tv=none" && otherDevice == "bob-tv=none" && HwLive() == "vaapi,qsv" && HwStepped() == 2, $"stepped {HwStepped()} live {HwLive()}");
    var slow = HwAsk(bobId, "/Sessions?slow=1");
    await hwWorld.Slowed.Task;
    var liveWhileWriting = HwLive();
    hwWorld.Proceed.TrySetResult();
    var slowAnswer = await slow;
    Check("sessions-hardware: the type is back before the answer is written (a slow client doesn't keep it none for everyone), the answer still none", liveWhileWriting == "vaapi,qsv" && slowAnswer == "bob-tv=none" && HwLive() == "vaapi,qsv", $"while writing {liveWhileWriting}, answer {slowAnswer}");
    var othersList = await HwAsk(bobId, "/Sessions?others=1&controllableByUserId=" + bobId.ToString("N"), device: "bob-remote");
    var othersDetail = hwLog.Status().Single(x => x.Id == "sessions-hardware").LastDetail;
    Check("sessions-hardware: a listing of other users' sessions too (a user who may control theirs): every type put back and counted", othersList == "bob-tv=none,alice-tv=none,admin-pc=-" && HwLive() == "vaapi,qsv" && othersDetail?.Contains("of 2 transcodes", StringComparison.Ordinal) == true, $"{othersList} live {HwLive()} detail {othersDetail}");
    var stepped = HwStepped();
    await HwAsk(bobId, "/Sessions/Playing");
    Check("sessions-hardware: another action isn't looked at (what it changed stays, nothing counted)", HwLive() == "none,qsv" && HwStepped() == stepped, HwLive());
    HwReset();

    // Listings at once: nothing is put back until the last non-administrator's has been answered, so the held one still
    // says none, as Jellyfin means, though an administrator's and another user's listings were answered meanwhile.
    var held = HwAsk(bobId, "/Sessions?hold=1");
    await hwWorld.Cleared.Task;
    var adminDuring = await HwAsk(hwAdminId, admin: true, device: "admin-pc", soon: true);
    var aliceDuring = await HwAsk(aliceId, device: "alice-phone", soon: true);
    var liveDuring = HwLive();
    hwWorld.Release.TrySetResult();
    var heldAnswer = await held;
    Check("sessions-hardware: listings at once: put back once the last has been answered, not before; the held answer says none", adminDuring == "bob-tv=none,alice-tv=qsv,admin-pc=-" && aliceDuring == "alice-tv=none" && liveDuring == "none,none" && heldAnswer == "bob-tv=none" && HwLive() == "vaapi,qsv", $"{adminDuring} | {aliceDuring} | during {liveDuring} | {heldAnswer} | after {HwLive()}");

    cfg.FixSessionsHardware = false;
    stepped = HwStepped();
    await HwAsk(bobId);
    var offLive = HwLive();
    HwReset();
    cfg.FixSessionsHardware = true;
    await HwAsk(bobId);
    Check("sessions-hardware: switched off, the bug: the type stays none for everyone; back on, no restart: put back", offLive == "none,qsv" && HwLive() == "vaapi,qsv" && HwStepped() == stepped + 1, $"off {offLive} on {HwLive()}");

    // Checking, after a Jellyfin upgrade: a Jellyfin that hides it on a copy a clean pass, from a plain listing only.
    hwRetire.OnStartup(new Version(12, 5, 0), cfg);
    var hwChecking = hwRetire.Modes(cfg).Check.Contains("sessions-hardware");
    stepped = HwStepped();
    await HwAsk(bobId, "/Sessions?fixed=1");
    var hwClean = S(hwRetire, "sessions-hardware");
    // Each from a device of its own: a device's clean passes count once.
    await HwAsk(bobId, "/Sessions?fixed=1&controllableByUserId=" + bobId.ToString("N"), device: "c1");
    await HwAsk(bobId, "/Sessions?fixed=1&deviceId=bob-tv-id", device: "c2");
    await HwAsk(bobId, "/Sessions?fixed=1&activeWithinSeconds=10", device: "c3");
    await HwAsk(hwAdminId, admin: true, device: "admin-pc");
    await HwAsk(aliceId, "/Sessions?fixed=1", device: "alice-phone");
    var hwNotClean = S(hwRetire, "sessions-hardware");
    Check("sessions-hardware: checking, a plain listing that kept the user's type: a clean pass; filtered (device, control, activity) or an administrator's: nothing; another user's own: one more", hwChecking && hwClean.Mode == FixMode.Checking && hwClean.Clean == 1 && hwNotClean.Clean == 2 && hwNotClean.Mode == FixMode.Checking && HwStepped() == stepped, $"{hwChecking} {hwClean.Mode} {hwClean.Clean} then {hwNotClean.Clean}");
    await HwAsk(bobId);
    var hwBug = S(hwRetire, "sessions-hardware");
    Check("sessions-hardware: checking, a listing that cleared it: the bug (on until the next upgrade), and put back all the same", hwBug.Mode == FixMode.Active && hwBug.Reason!.Contains("on bob-phone: listing sessions as a user who isn't an administrator set a transcode's hardware acceleration to none", StringComparison.Ordinal) && HwLive() == "vaapi,qsv" && HwStepped() == stepped + 1, hwBug.Reason);

    // Watching (off, after clean passes): a listing that clears it brings it back, and it is put back.
    hwRetire.OnStartup(new Version(12, 6, 0), cfg);
    foreach (var device in new[] { "d1", "d2", "d3", "d4" })
    {
        await HwAsk(bobId, "/Sessions?fixed=1", device: device);
    }

    now = now.AddDays(1);
    await HwAsk(bobId, "/Sessions?fixed=1", device: "d1");
    var hwWatched = S(hwRetire, "sessions-hardware").Mode == FixMode.Watching && hwRetire.Modes(cfg).Watch.Contains("sessions-hardware");
    await HwAsk(bobId);
    var hwBack = S(hwRetire, "sessions-hardware");
    Check("sessions-hardware: watched after clean passes; then a listing that cleared it: back on, and put back", hwWatched && hwBack.Mode == FixMode.Active && hwBack.Reason!.Contains("came back", StringComparison.Ordinal) && HwLive() == "vaapi,qsv", $"{hwWatched} {hwBack.Mode} {hwBack.Reason} {HwLive()}");

    // Retired (a Jellyfin listed as having fixed it): left alone.
    var hwRetired = RetiredByJellyfin("sessions-hardware");
    stepped = HwStepped();
    await HwAsk(bobId);
    Check("sessions-hardware: retired: left alone", S(hwRetired, "sessions-hardware").Mode == FixMode.Retired && HwLive() == "none,qsv" && HwStepped() == stepped, HwLive());
    HwReset();
}

await hwApp.StopAsync();

// ---------------- library-add-scan on the server: a library added while a library scan runs is left unscanned
// Jellyfin 12.4's LibraryManager.AddVirtualFolder with StartScanInBackground (3939-3949), as LibraryStructureController
// below does it: refreshLibrary=true while IsScanRunning drops the scan; while idle, Jellyfin's own scan starts; a name
// taken gets a number (Movies2). The test plays the scan's runs (LibWorld: started at a progress, ended with a status,
// which raises TaskCompleted as TaskManager does, then maybe a scan Jellyfin had queued) and whether a run reached a
// library (its folder's children). rerun: the run going ends during the add and another starts; fail: the add throws;
// shares: the library's folder is another library's; short: a filter of the action's own answers instead of it.
var libWorld = new LibWorld();
var libScanTask = Fake<MediaBrowser.Model.Tasks.IScheduledTask>.Of((m, a) => m.Name == "get_Key" ? "RefreshLibrary" : null);
var libWorker = Fake<MediaBrowser.Model.Tasks.IScheduledTaskWorker>.Of((m, a) => m.Name switch
{
    "get_ScheduledTask" => libScanTask,
    "get_CurrentProgress" => libWorld.Progress,
    "get_LastExecutionResult" => libWorld.Last,
    "get_State" => libWorld.Running ? MediaBrowser.Model.Tasks.TaskState.Running : MediaBrowser.Model.Tasks.TaskState.Idle,
    _ => null,
});
libWorld.Worker = libWorker;
// In both fakes below, a: the call's arguments, which every method answered with one of them takes (never null).
var libTasks = Fake<MediaBrowser.Model.Tasks.ITaskManager>.Of((m, a) =>
{
    switch (m.Name)
    {
        case "get_ScheduledTasks": return new[] { libWorker };
        case "add_TaskCompleted": libWorld.Completed += (EventHandler<MediaBrowser.Model.Tasks.TaskCompletionEventArgs>)a![0]!; return null;
        case "remove_TaskCompleted": libWorld.Completed -= (EventHandler<MediaBrowser.Model.Tasks.TaskCompletionEventArgs>)a![0]!; return null;
        default: return null;
    }
});
var libManager = Fake<ILibraryManager>.Of((m, a) => m.Name switch
{
    "get_IsScanRunning" => libWorld.ScanRunning(),
    "GetVirtualFolders" => libWorld.Libraries(),
    "FindByPath" => libWorld.FolderAt((string)a![0]!),
    "GetCount" => libWorld.Children(((InternalItemsQuery)a![0]!).ParentId),
    "QueueLibraryScan" => libWorld.Queue(),
    "IgnoreFile" => ((MediaBrowser.Model.IO.FileSystemMetadata)a![0]!).Name is ['.' or '@', ..], // as IgnorePatterns' .* and @eaDir
    _ => null,
});
var libLines = new ListLogger();
var libLog = new FixLog(libLines);
var (libApp, libBase) = await TestHost(
    services =>
    {
        services.AddSingleton(libLog);
        services.AddSingleton(libManager);
        services.AddSingleton(libTasks);
        services.AddSingleton(libWorld);
        // As PluginServiceRegistrator registers it, but asking a moment after a run's end sooner.
        services.AddSingleton(sp => new LibraryAddScanFilter(libManager, libTasks, libLog, NullLogger<LibraryAddScanFilter>.Instance) { Settle = TimeSpan.FromMilliseconds(50) });
        services.Configure<MvcOptions>(LibraryAddScanFilter.Register);
        services.AddControllers();
        services.AddAuthentication("Test").AddScheme<AuthenticationSchemeOptions, TestSignIn>("Test", null);
    },
    lib =>
    {
        lib.UseRouting();
        lib.UseAuthentication();
        lib.MapControllers();
    });
var libFilter = libApp.Services.GetRequiredService<LibraryAddScanFilter>();
var libRetire = Retirement("library");
libRetire.OnStartup(new Version(12, 4, 0), cfg);
cfg.FixLibraryAddScan = true;
using (var libHttp = new HttpClient())
{
    // Adds a library (a folder on disk holding a file, unless empty; junk: only what Jellyfin ignores), as the dashboard
    // does: refreshLibrary=true.
    async Task<HttpStatusCode> LibAddAsync(string name, bool refresh = true, string device = "admin-pc", string path = "/Library/VirtualFolders", string extra = "", bool empty = false, bool junk = false)
    {
        libWorld.Disk(name, empty, junk);
        var req = new HttpRequestMessage(HttpMethod.Post, $"{libBase}{path}?name={name}&refreshLibrary={(refresh ? "true" : "false")}{extra}");
        req.Headers.Add("X-Test-User", hwAdminId.ToString("N"));
        req.Headers.Add("X-Test-Device", device);
        req.Headers.Add("X-Test-Admin", "1");
        using var resp = await libHttp.SendAsync(req);
        return resp.StatusCode;
    }

    // The run going ends (then a scan Jellyfin had queued starts, when it had one), and the fix's ask a moment after.
    async Task LibEndAsync(MediaBrowser.Model.Tasks.TaskCompletionStatus status = MediaBrowser.Model.Tasks.TaskCompletionStatus.Completed, bool jellyfinQueued = false)
    {
        libWorld.End(status, jellyfinQueued);
        await libFilter.LastAsk;
    }

    int LibStepped() => libLog.Status().Single(x => x.Id == "library-add-scan").Count;
    string LibDetail() => libLog.Status().Single(x => x.Id == "library-add-scan").LastDetail ?? string.Empty;
    string LibReason() => S(libRetire, "library-add-scan").Reason ?? string.Empty;

    // Added while idle: Jellyfin's own scan; nothing more.
    await LibAddAsync("idle");
    var jellyfinStarted = libWorld.Running && libWorld.Progress == 0;
    libWorld.Reach("idle");
    await LibEndAsync();
    Check("library-add-scan: a library added while no scan runs: Jellyfin's own scan, nothing more", jellyfinStarted && libWorld.Queued == 0 && LibStepped() == 0, $"{jellyfinStarted} queued {libWorld.Queued}");

    // The bug: added at 58%, Jellyfin drops its scan. Not left in Jellyfin's queue while the scan runs (another task's
    // end would empty it): asked for once the scan has ended and the task is idle, and counted.
    libWorld.Start(58);
    await LibAddAsync("late");
    var atAdd = libWorld.Queued;
    await LibEndAsync();
    Check("library-add-scan: added during a scan: its scan asked for once the scan ends (not while it runs), counted", atAdd == 0 && libWorld.Queued == 1 && !libWorld.QueuedWhileRunning && LibStepped() == 1 && LibDetail().Contains("the library late,", StringComparison.Ordinal), $"at the add {atAdd}, queued {libWorld.Queued} while running {libWorld.QueuedWhileRunning}, stepped {LibStepped()}, {LibDetail()}");

    // A name taken: Jellyfin makes late2, which the count names.
    libWorld.Start(58);
    libWorld.Disk("late-other", empty: false);
    await LibAddAsync("late", extra: "&shares=late-other");
    await LibEndAsync();
    Check("library-add-scan: a name taken: the library counted as Jellyfin named it", libWorld.Queued == 2 && LibDetail().Contains("the library late2,", StringComparison.Ordinal), LibDetail());

    // Added as the run starts (0%, the libraries not listed yet): asked for all the same, the scan it didn't need.
    libWorld.Start(0);
    await LibAddAsync("early");
    libWorld.Reach("early");
    await LibEndAsync();
    Check("library-add-scan: added as a scan starts: asked for all the same", libWorld.Queued == 3 && LibStepped() == 3, $"queued {libWorld.Queued}");

    // Left alone: refreshLibrary=false, an add that failed, another action, an add a filter of the action's own answered
    // instead, a run ending while the scan is looked at before the add (its parts: running, with the next run's end).
    libWorld.Start(40);
    await LibAddAsync("norefresh", refresh: false);
    var failed = await LibAddAsync("broken", extra: "&fail=1");
    await LibAddAsync("otheraction", path: "/Library/VirtualFolders/Paths");
    var shortAnswer = await LibAddAsync("short", extra: "&short=1");
    var notAdded = !libWorld.Libraries().Any(l => l.Name == "short");
    libWorld.EndOnScanRead = true;
    await LibAddAsync("torn");
    await LibEndAsync();
    Check("library-add-scan: refreshLibrary=false, a failed add, another action, an add not run, a run ending as the scan is looked at: nothing", failed == HttpStatusCode.InternalServerError && shortAnswer == HttpStatusCode.Accepted && notAdded && libWorld.Queued == 3 && LibStepped() == 3, $"{failed} {shortAnswer} {notAdded} queued {libWorld.Queued}");

    // The run going ends during the add and another starts, which may have listed the libraries before it: asked for
    // once that one ends.
    libWorld.Start(95);
    await LibAddAsync("rerun", extra: "&rerun=1");
    await LibEndAsync();
    Check("library-add-scan: an add over two runs: asked for once the second ends", libWorld.Queued == 4, $"queued {libWorld.Queued}");

    // A scan Jellyfin queued meanwhile (AddMediaPath, a scheduled scan) starts as the run ends: it lists the libraries
    // afresh, so nothing more (and no second scan beside it).
    libWorld.Start(70);
    await LibAddAsync("queued");
    await LibEndAsync(jellyfinQueued: true);
    var jellyfinsRunning = libWorld.Running;
    libWorld.Reach("queued");
    await LibEndAsync();
    Check("library-add-scan: a scan Jellyfin queued, started as the run ends: nothing more", jellyfinsRunning && libWorld.Queued == 4 && LibStepped() == 4, $"{jellyfinsRunning} queued {libWorld.Queued}");

    // Two libraries in one run, from two devices: one scan, each counted for its own device.
    libWorld.Start(70);
    await LibAddAsync("two-a", device: "tablet-a");
    await LibAddAsync("two-b", device: "tablet-b");
    await LibEndAsync();
    Check("library-add-scan: two libraries added during one scan: one scan, each counted for its device", libWorld.Queued == 5 && LibStepped() == 6 && libLines.Lines.Any(l => l.Contains("tablet-a", StringComparison.Ordinal)) && libLines.Lines.Any(l => l.Contains("tablet-b", StringComparison.Ordinal)), $"queued {libWorld.Queued} stepped {LibStepped()} {string.Join(" | ", libLines.Lines)}");

    // Switched off: the bug; back on, no restart: asked for.
    cfg.FixLibraryAddScan = false;
    libWorld.Start(70);
    await LibAddAsync("off");
    await LibEndAsync();
    var offQueued = libWorld.Queued;
    cfg.FixLibraryAddScan = true;
    libWorld.Start(70);
    await LibAddAsync("on");
    await LibEndAsync();
    Check("library-add-scan: switched off, the bug: nothing asked for; back on, no restart: asked for", offQueued == 5 && libWorld.Queued == 6, $"off {offQueued} on {libWorld.Queued}");

    // Checking, after a Jellyfin upgrade: as the run ends, a library it reached (added past 0%) is a clean pass and owes
    // no scan, a missed one the bug. Nothing for the check (each asked for all the same): an add at 0%, nothing on disk,
    // a run cancelled, a folder another library holds (its items there before the add), looking at the libraries failing,
    // a folder holding only what Jellyfin ignores (.DS_Store, @eaDir: no items even when a scan reaches it).
    libRetire.OnStartup(new Version(12, 5, 0), cfg);
    var libChecking = libRetire.Modes(cfg).Check.Contains("library-add-scan");
    var queued = libWorld.Queued;
    libWorld.Start(58);
    await LibAddAsync("c-clean", device: "c1");
    libWorld.Reach("c-clean");
    await LibEndAsync();
    var libClean = S(libRetire, "library-add-scan");
    var cleanAsked = libWorld.Queued - queued;
    libWorld.Start(0);
    await LibAddAsync("c-zero", device: "c2");
    await LibEndAsync();
    libWorld.Start(58);
    await LibAddAsync("c-empty", device: "c3", empty: true);
    await LibEndAsync();
    libWorld.Start(58);
    await LibAddAsync("c-cancelled", device: "c5");
    await LibEndAsync(MediaBrowser.Model.Tasks.TaskCompletionStatus.Cancelled);
    libWorld.Start(58);
    await LibAddAsync("c-shared", device: "c6", extra: "&shares=c-clean");
    await LibEndAsync();
    libWorld.Start(58);
    libWorld.LibrariesFail = true;
    await LibAddAsync("c-error", device: "c7");
    libWorld.LibrariesFail = false;
    await LibEndAsync();
    libWorld.Start(58);
    await LibAddAsync("c-junk", device: "c8", junk: true);
    await LibEndAsync();
    var libNothing = S(libRetire, "library-add-scan");
    Check("library-add-scan: checking, a scan past 0% that reached the library: a clean pass, no scan; at 0%, nothing on disk, cancelled, another library's folder, looking failing, only ignored files: nothing, each asked for", libChecking && libClean.Mode == FixMode.Checking && libClean.Clean == 1 && cleanAsked == 0 && libNothing.Mode == FixMode.Checking && libNothing.Clean == 1 && libWorld.Queued == queued + 6, $"{libChecking} {libClean.Mode} {libClean.Clean} asked {cleanAsked}, then {libNothing.Mode} {libNothing.Clean}, queued {libWorld.Queued - queued}");

    // A run whose end was never raised (its history file couldn't be written): its adds are left to the next run, which
    // lists them afresh, and tell the check nothing.
    queued = libWorld.Queued;
    libWorld.Start(58);
    await LibAddAsync("c-stale", device: "c8");
    libWorld.EndSilently();
    libWorld.Start(58);
    libWorld.Reach("c-stale");
    await LibEndAsync();
    Check("library-add-scan: checking, a run whose end was never raised: the next run's end neither counts nor asks for its adds", S(libRetire, "library-add-scan").Clean == 1 && libWorld.Queued == queued, $"{S(libRetire, "library-add-scan").Clean} queued {libWorld.Queued - queued}");

    // The run ends while the new library is looked at for the check (a slow share): it is owed all the same.
    libWorld.Start(58);
    libWorld.EndOnLibrariesRead = 2;
    await LibAddAsync("c-slow", device: "c9");
    await libFilter.LastAsk;
    Check("library-add-scan: checking, the run ending while the new library is looked at: asked for all the same", libWorld.Queued == queued + 1, $"queued {libWorld.Queued - queued}");

    // A name taken: Jellyfin adds c-clean2 (on a folder of its own), which the run misses; the c-clean it has scanned
    // doesn't count for it.
    queued = libWorld.Queued;
    libWorld.Start(58);
    libWorld.Disk("c-other", empty: false);
    await LibAddAsync("c-clean", device: "c4", extra: "&shares=c-other");
    await LibEndAsync();
    var libBug = S(libRetire, "library-add-scan");
    Check("library-add-scan: checking, a missed library (its name taken, so renamed): the bug (on until the next upgrade), and asked for", libBug.Mode == FixMode.Active && LibReason().Contains("on c4: a library added during a library scan was left unscanned", StringComparison.Ordinal) && libWorld.Queued == queued + 1 && libWorld.Libraries().Any(l => l.Name == "c-clean2"), LibReason());

    // An error at the run's end doesn't reach Jellyfin's task manager (it runs its queued tasks after); the scan is
    // asked for all the same.
    libRetire.OnStartup(new Version(12, 5, 1), cfg);
    queued = libWorld.Queued;
    libWorld.Start(58);
    await LibAddAsync("throws");
    libWorld.Throwing.Add("throws");
    var endThrew = false;
    try
    {
        libWorld.End();
    }
    catch (Exception)
    {
        endThrew = true;
    }

    await libFilter.LastAsk;
    libWorld.Throwing.Clear();
    Check("library-add-scan: an error looking at the libraries as the run ends doesn't reach the task manager; asked for", !endThrew && libWorld.Queued == queued + 1, $"threw {endThrew} queued {libWorld.Queued - queued}");

    // Watching (off, after clean passes): a miss at 0% tells nothing and isn't asked for; a missed library past 0% brings
    // the fix back on, and is asked for, once the task is idle.
    async Task LibCleanPassAsync(string device, string name)
    {
        libWorld.Start(58);
        await LibAddAsync(name, device: device);
        libWorld.Reach(name);
        await LibEndAsync();
    }

    async Task<bool> LibWatchedAsync(Version jellyfin)
    {
        libRetire.OnStartup(jellyfin, cfg);
        foreach (var device in new[] { "d1", "d2", "d3", "d4" })
        {
            await LibCleanPassAsync(device, $"w-{device}-{jellyfin}");
        }

        now = now.AddDays(1);
        await LibCleanPassAsync("d1", $"w-again-{jellyfin}");
        return S(libRetire, "library-add-scan").Mode == FixMode.Watching && libRetire.Modes(cfg).Watch.Contains("library-add-scan");
    }

    var libWatched = await LibWatchedAsync(new Version(12, 6, 0));
    queued = libWorld.Queued;
    libWorld.Start(0);
    await LibAddAsync("w-zero");
    await LibEndAsync();
    var zeroLeft = libWorld.Queued == queued && S(libRetire, "library-add-scan").Mode == FixMode.Watching;
    libWorld.Start(58);
    await LibAddAsync("w-bug", device: "d5");
    await LibEndAsync();
    var libBack = S(libRetire, "library-add-scan");
    Check("library-add-scan: watched after clean passes: a miss at 0%: nothing; a missed library: back on, and asked for", libWatched && zeroLeft && libBack.Mode == FixMode.Active && LibReason().Contains("came back", StringComparison.Ordinal) && libWorld.Queued == queued + 1, $"{libWatched} {zeroLeft} {libBack.Mode} {LibReason()} queued {libWorld.Queued - queued}");

    // Watching, an admin turns the fix back on while the run goes: the library added before gets its scan.
    libWatched = await LibWatchedAsync(new Version(12, 7, 0));
    queued = libWorld.Queued;
    libWorld.Start(58);
    await LibAddAsync("w-restored");
    libRetire.Restore("library-add-scan");
    await LibEndAsync();
    Check("library-add-scan: watching, turned back on by an admin during the run: the library added before gets its scan", libWatched && libWorld.Queued == queued + 1, $"{libWatched} queued {libWorld.Queued - queued}");

    // Watching, two libraries missed in one run, the second unreadable as it ends: the first's bug still brings the scan.
    libWatched = await LibWatchedAsync(new Version(12, 8, 0));
    queued = libWorld.Queued;
    libWorld.Start(58);
    await LibAddAsync("w-first");
    await LibAddAsync("w-second");
    libWorld.Throwing.Add("w-second");
    await LibEndAsync();
    libWorld.Throwing.Clear();
    Check("library-add-scan: watching, a library unreadable as the run ends: the other's bug still brings the scan", libWatched && S(libRetire, "library-add-scan").Mode == FixMode.Active && libWorld.Queued == queued + 1, $"{libWatched} {S(libRetire, "library-add-scan").Mode} queued {libWorld.Queued - queued}");

    // Retired (a Jellyfin listed as having fixed it): left alone.
    var libRetired = RetiredByJellyfin("library-add-scan");
    queued = libWorld.Queued;
    libWorld.Start(58);
    await LibAddAsync("retired");
    await LibEndAsync();
    Check("library-add-scan: retired: left alone", S(libRetired, "library-add-scan").Mode == FixMode.Retired && libWorld.Queued == queued, $"queued {libWorld.Queued - queued}");

    // Stopped (Jellyfin 12.4's Restart disposes the host in the same process) while waiting to ask: nothing asked for.
    // Last: the filter hears no run's end after it.
    var libStopping = Retirement("library-stopping");
    libStopping.OnStartup(new Version(12, 4, 0), cfg);
    queued = libWorld.Queued;
    libWorld.Start(58);
    await LibAddAsync("stopping");
    libWorld.End(MediaBrowser.Model.Tasks.TaskCompletionStatus.Completed, false);
    libFilter.Dispose();
    await libFilter.LastAsk;
    Check("library-add-scan: stopped while waiting to ask: nothing asked for", libWorld.Queued == queued, $"queued {libWorld.Queued - queued}");
}

await libApp.StopAsync();

// ---------------- late-stop on the server: a transcoded item's Stop, handled late, clears the next item's Start
// Jellyfin 12.4's PlaystateController.ReportPlaybackStopped (254 and 258), as PlaystateController below does it: the
// Stop's transcode is ended first (unlisted at once, its files deleted DeleteMs later: TranscodeManager.cs 226 to 258),
// then the Stop is handled: it clears what the device plays and Jellyfin's stop handlers hear it (SessionManager.cs
// 1137 and 1171). StopFirst: a Jellyfin that handles the Stop before it ends the transcode. hold=<gate>: the handling
// waits for the test; slow=<ms>: it takes that long; fail: it throws. A play is named by its play session id.
var lsWorld = new LsWorld();
var lsTranscodes = Fake<MediaBrowser.Controller.MediaEncoding.ITranscodeManager>.Of((m, a) => m.Name switch
{
    "KillTranscodingJobs" => lsWorld.Kill((string)a![0]!, (string?)a[1]),
    "GetTranscodingJob" when a!.Length == 1 => lsWorld.Job((string?)a[0]),
    _ => null
});
var lsLog = new FixLog(new ListLogger());
var (lsApp, lsBase) = await TestHost(
    services =>
    {
        services.AddSingleton(lsLog);
        services.AddSingleton(lsWorld);
        services.AddSingleton(lsTranscodes);
        // As PluginServiceRegistrator registers them, with a shorter limit to a wait.
        services.AddSingleton(sp => new LateStopFilter(lsTranscodes, lsLog, NullLogger<LateStopFilter>.Instance, TimeSpan.FromMilliseconds(600)));
        services.Configure<MvcOptions>(LateStopFilter.Register);
        services.AddSingleton<MediaBrowser.Controller.Events.IEventConsumer<PlaybackStopEventArgs>, LateStopCheck>();
        services.AddControllers(o => o.Filters.Add(new LsArrival(lsWorld)));
        services.AddAuthentication("Test").AddScheme<AuthenticationSchemeOptions, TestSignIn>("Test", null);
    },
    ls =>
    {
        ls.UseRouting();
        ls.UseAuthentication();
        ls.MapControllers();
    });
var lsRetire = Retirement("late-stop");
lsRetire.OnStartup(new Version(12, 4, 0), cfg);
cfg.FixLateStop = true;
using (var lsHttp = new HttpClient())
{
    var lsUser = Guid.NewGuid().ToString("N");
    int LsStepped() => lsLog.Status().Single(x => x.Id == "late-stop").Count;

    // A Start or a Stop of the play. It returns once the request has reached late-stop's filter and taken its place
    // there (LsArrival), so that requests arrive in the order sent. Its answer is noted as answered:<play> (status when not 204).
    async Task<Task> LsSend(string what, string? play, string query = "", string device = "tv", string? user = null, string? client = null, CancellationToken hangUp = default)
    {
        var arrived = lsWorld.Arrived;
        var req = new HttpRequestMessage(HttpMethod.Post, lsBase + (what == "start" ? "/Sessions/Playing" : what == "stop" ? "/Sessions/Playing/Stopped" : "/Other/Stop") + query)
        {
            Content = new StringContent(play is null ? "{}" : $"{{\"PlaySessionId\":\"{play}\"}}", Encoding.UTF8, "application/json")
        };
        req.Headers.Add("X-Test-User", user ?? lsUser);
        req.Headers.Add("X-Test-Device", device);
        if (client is not null)
        {
            req.Headers.Add("X-Test-Client", client);
        }

        var answered = Answered();
        if (!await LsUntil(() => lsWorld.Arrived != arrived))
        {
            lsWorld.Note($"never-arrived:{play}");
        }

        return answered;

        async Task Answered()
        {
            try
            {
                using var resp = await lsHttp.SendAsync(req, hangUp);
                lsWorld.Note($"answered:{play}" + (resp.StatusCode == HttpStatusCode.NoContent ? string.Empty : ":" + (int)resp.StatusCode));
            }
            catch (OperationCanceledException)
            {
                lsWorld.Note($"hungup:{play}");
            }
        }
    }

    // Waits until it holds (2 s at most).
    async Task<bool> LsUntil(Func<bool> holds)
    {
        for (var i = 0; i < 400 && !holds(); i++)
        {
            await Task.Delay(5);
        }

        return holds();
    }

    // What the server noted, without the answers (an answer reaches the test a moment after what follows it there).
    string LsHandled(string? log = null) => string.Join(" ", (log ?? lsWorld.Log()).Split(' ').Where(e => !e.StartsWith("answered", StringComparison.Ordinal)));

    // What the server noted, without the answers and without when a transcode's files were deleted.
    string LsWithoutDeleted() => string.Join(" ", LsHandled().Split(' ').Where(e => !e.StartsWith("deleted", StringComparison.Ordinal)));

    // The bug's situation: a transcoded play's Stop, then the next play's Start while the transcode is still being ended.
    async Task<string> LsStopThenStart(string stopped, string started, string device = "tv")
    {
        lsWorld.Clear();
        lsWorld.Transcode(stopped);
        var stop = await LsSend("stop", stopped, device: device);
        var start = await LsSend("start", started, device: device);
        await Task.WhenAll(stop, start);
        return lsWorld.Log();
    }

    var lsStepped = LsStepped();
    var lsInOrder = await LsStopThenStart("a", "b");
    Check("late-stop: a Start during a Stop whose transcode is still being ended is handled after that Stop, which is handled before its files are deleted and answered after", LsHandled(lsInOrder) == "stop:a start:b deleted:a" && lsInOrder.EndsWith("deleted:a answered:a", StringComparison.Ordinal), lsInOrder);
    Check("late-stop: the next item stays shown; Jellyfin's own call found nothing left to end; counted once", lsWorld.Playing("tv") == "b" && lsWorld.Kills == 2 && LsStepped() == lsStepped + 1, $"playing {lsWorld.Playing("tv")} kills {lsWorld.Kills} stepped {LsStepped() - lsStepped}");

    // jellyfin-web's two Stops when an item runs out: the second finds nothing to end, the first still counts.
    lsStepped = LsStepped();
    lsWorld.Clear();
    lsWorld.Transcode("run-out");
    var lsRunOut = new[] { await LsSend("stop", "run-out"), await LsSend("stop", "run-out") };
    await Task.Delay(100);
    await await LsSend("start", "next");
    await Task.WhenAll(lsRunOut);
    Check("late-stop: two Stops of one play, then the Start while the files are still there: in order, counted once", LsHandled() == "stop:run-out stop:run-out start:next deleted:run-out" && LsStepped() == lsStepped + 1, $"{lsWorld.Log()} stepped {LsStepped() - lsStepped}");

    // What the filter keeps for a sign-in: only the Stops whose transcode is still being ended, however many it sends.
    System.Collections.IDictionary LsOrders() => (System.Collections.IDictionary)LsField(LsField(lsApp.Services.GetRequiredService<LateStopFilter>(), "_order"), "_turns");
    static object LsField(object of, string name) => of.GetType().GetField(name, System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!.GetValue(of)!;
    int LsKept()
    {
        return LsOrders().Values.Cast<object>().Sum(order => (order.GetType().GetProperty("Stops")!.GetValue(order) as System.Collections.ICollection)?.Count ?? 0);
    }

    lsWorld.Clear();
    lsWorld.Transcode("kept");
    var lsMany = new List<Task> { await LsSend("stop", "kept") };
    for (var i = 0; i < 5; i++)
    {
        lsMany.Add(await LsSend("stop", "nothing-" + i));
    }

    var lsKeptDuring = LsKept();
    await Task.WhenAll(lsMany);
    Check("late-stop: Stops with nothing to end aren't kept, and none is once its files are gone", lsKeptDuring == 1 && LsKept() == 0, $"kept {lsKeptDuring}, then {LsKept()}");

    // What isn't counted: a Stop the Start didn't wait out (it clears the Start when it is handled at last), with its
    // files still there or gone; and a Stop that came after the Start.
    foreach (var (lsFiles, lsDeleteMs) in new[] { ("still there", 3000), ("gone", 250) })
    {
        lsStepped = LsStepped();
        lsWorld.Clear();
        lsWorld.DeleteMs = lsDeleteMs;
        lsWorld.Transcode("held");
        var lsHeld = await LsSend("stop", "held", "?hold=uncounted-" + lsDeleteMs);
        await await LsSend("start", "passed");
        Check($"late-stop: a Start that went on at the limit, the Stop before it not handled and its files {lsFiles}: not counted", lsWorld.Log().Contains("start:passed", StringComparison.Ordinal) && !lsWorld.Log().Contains("stop:held", StringComparison.Ordinal) && LsStepped() == lsStepped, $"{lsWorld.Log()} stepped {LsStepped() - lsStepped}");
        lsWorld.Gate("uncounted-" + lsDeleteMs).SetResult();
        await lsHeld;
        lsWorld.DeleteMs = 250;
    }

    // A Stop that Jellyfin failed to handle cleared nothing, and wouldn't have without the fix: not counted either.
    lsStepped = LsStepped();
    lsWorld.Clear();
    lsWorld.Transcode("unhandled");
    var lsUnhandled = await LsSend("stop", "unhandled", "?fail=1");
    await await LsSend("start", "after");
    await lsUnhandled;
    Check("late-stop: a Stop that ended in an error, its files still there at the next Start: not counted", LsHandled().StartsWith("failed:unhandled start:after", StringComparison.Ordinal) && LsStepped() == lsStepped, $"{lsWorld.Log()} stepped {LsStepped() - lsStepped}");

    lsStepped = LsStepped();
    lsWorld.Clear();
    lsWorld.Transcode("a");
    lsWorld.Transcode("b");
    var lsAhead = await LsSend("stop", "a", "?slow=100");
    var lsBetween = await LsSend("start", "b");
    var lsBehind = await LsSend("stop", "b");
    await Task.WhenAll(lsAhead, lsBetween, lsBehind);
    Check("late-stop: a Start counts the Stop ahead of it, not the one that came after it", LsHandled().StartsWith("stop:a start:b stop:b", StringComparison.Ordinal) && LsStepped() == lsStepped + 1, $"{lsWorld.Log()} stepped {LsStepped() - lsStepped}");

    // A Start after a Stop whose files are gone, and after a Stop played directly: nothing to count.
    lsStepped = LsStepped();
    lsWorld.Clear();
    await await LsSend("stop", "direct");
    await await LsSend("start", "c");
    Check("late-stop: a Start after a Stop with no transcode isn't counted", LsHandled() == "stop:direct start:c" && LsStepped() == lsStepped, lsWorld.Log());

    lsWorld.Clear();
    lsWorld.Transcode("a");
    var lsFirst = await LsSend("stop", "a", "?slow=150");
    var lsSecond = await LsSend("start", "b");
    var lsThird = await LsSend("stop", "b");
    await Task.WhenAll(lsFirst, lsSecond, lsThird);
    var lsTogether = LsWithoutDeleted();
    Check("late-stop: Stop, Start, Stop sent together are handled in that order", lsTogether == "stop:a start:b stop:b" && lsWorld.Playing("tv") is null, lsWorld.Log());

    // A transcoded Stop waits for every Start and Stop ahead of it that Jellyfin is still handling, also for ones
    // played directly: otherwise, without Jellyfin's 1.5 seconds, it would overtake its own item's Start.
    lsWorld.Clear();
    lsWorld.Transcode("t");
    var lsOwnStart = await LsSend("start", "t", "?hold=own-start");
    var lsDirect = await LsSend("stop", "direct", "?hold=direct-stop");
    var lsOvertaker = await LsSend("stop", "t");
    lsWorld.Gate("direct-stop").SetResult();
    await Task.Delay(100);
    var lsWaitsForStart = !lsWorld.Log().Contains("stop:t", StringComparison.Ordinal);
    lsWorld.Gate("own-start").SetResult();
    await Task.WhenAll(lsOwnStart, lsDirect, lsOvertaker);
    Check("late-stop: a transcoded Stop waits for the Start and the direct Stop ahead of it, each until Jellyfin has handled it", lsWaitsForStart && LsWithoutDeleted().EndsWith("stop:t", StringComparison.Ordinal) && LsWithoutDeleted().Contains("start:t", StringComparison.Ordinal) && lsWorld.Playing("tv") is null, lsWorld.Log());

    // With no transcoded Stop under way, nothing waits, as without the fix: a slow Start or Stop of an item played
    // directly doesn't hold up the next request. (A wait would show here as the limit, 600 ms.)
    foreach (var (lsSlow, lsNext) in new[] { ("stop", "start"), ("start", "stop"), ("stop", "stop"), ("start", "start") })
    {
        lsWorld.Clear();
        var lsSlowOne = await LsSend(lsSlow, "slow", "?hold=free-" + lsSlow + lsNext);
        var lsFreeClock = System.Diagnostics.Stopwatch.StartNew();
        await await LsSend(lsNext, "next");
        var lsFreeMs = lsFreeClock.ElapsedMilliseconds;
        var lsFreeLog = LsHandled();
        lsWorld.Gate("free-" + lsSlow + lsNext).SetResult();
        await lsSlowOne;
        Check($"late-stop: a {lsNext} behind a slow {lsSlow}, neither a transcoded Stop, is handled at once", lsFreeLog == lsNext + ":next" && lsFreeMs < 400, $"{lsFreeLog} after {lsFreeMs} ms");
    }

    Check("late-stop: no sign-in's order is kept once its requests are done", await LsUntil(() => LsOrders().Count == 0), LsOrders().Count.ToString());

    // Behind a transcoded Stop that Jellyfin is still handling, every request waits its turn, a direct Stop too; once
    // it is handled, the next ones wait for nothing again, also while its files are still being deleted.
    lsWorld.Clear();
    lsWorld.DeleteMs = 1500;
    lsWorld.Transcode("t");
    var lsUnderWay = await LsSend("stop", "t", "?hold=under-way");
    var lsBehindStart = await LsSend("start", "u");
    var lsBehindStop = await LsSend("stop", "u");
    await Task.Delay(100);
    var lsBothWait = LsWithoutDeleted().Length == 0;
    lsWorld.Gate("under-way").SetResult();
    await Task.WhenAll(lsBehindStart, lsBehindStop);
    var lsInTurn = LsWithoutDeleted();
    var lsHandledSlow = await LsSend("start", "v", "?hold=after-handled");
    var lsAfterClock = System.Diagnostics.Stopwatch.StartNew();
    await await LsSend("stop", "v");
    var lsAfterMs = lsAfterClock.ElapsedMilliseconds;
    var lsFilesStillThere = !lsWorld.Log().Contains("deleted:t", StringComparison.Ordinal);
    lsWorld.Gate("after-handled").SetResult();
    await Task.WhenAll(lsUnderWay, lsHandledSlow);
    lsWorld.DeleteMs = 250;
    Check("late-stop: behind a transcoded Stop still being handled, a Start and a direct Stop wait their turn", lsBothWait && lsInTurn == "stop:t start:u stop:u", $"{lsBothWait} {lsInTurn}");
    Check("late-stop: once the transcoded Stop is handled, its files still being deleted, the next requests wait for nothing", lsFilesStillThere && lsAfterMs < 400, $"files there {lsFilesStillThere}, {lsAfterMs} ms: {lsWorld.Log()}");

    // A quick double skip after a transcoded item: the transcoded Stop is handled while the Start behind it still
    // waits its turn, so the requests after that Start wait theirs too. None overtakes one that still waits.
    lsWorld.Clear();
    lsWorld.Transcode("t");
    var lsSkipped = await LsSend("stop", "t", "?slow=60");
    var lsSkip1 = await LsSend("start", "one", "?hold=skip");
    var lsSkip2 = await LsSend("stop", "one");
    await LsUntil(() => lsWorld.Log().Contains("stop:t", StringComparison.Ordinal));
    await Task.Delay(100);
    var lsSkip3 = await LsSend("start", "two");
    await Task.Delay(100);
    var lsNoneOvertakes = LsWithoutDeleted() == "stop:t";
    lsWorld.Gate("skip").SetResult();
    await Task.WhenAll(lsSkipped, lsSkip1, lsSkip2, lsSkip3);
    Check("late-stop: a Start that arrives once the transcoded Stop is handled, while requests ahead of it still wait their turn, waits its turn too", lsNoneOvertakes && LsWithoutDeleted() == "stop:t start:one stop:one start:two" && lsWorld.Playing("tv") == "two", $"{lsNoneOvertakes} {lsWorld.Log()}");

    // A Stop keeps its arrival order while it looks its transcode up: the lookup waits for the lock Jellyfin holds while it
    // ends any transcode (TranscodeManager.cs 224 to 234, Jellyfin 12.4), and the next Start, which looks nothing up,
    // must not get ahead of the Stop meanwhile.
    lsWorld.Clear();
    lsWorld.Transcode("a");
    using (var lsLookup = new ManualResetEventSlim(false))
    {
        lsWorld.LookupHeld = lsLookup;
        var lsLooking = LsSend("stop", "a");
        await Task.Delay(100);
        var lsBehindLookup = LsSend("start", "b");
        await Task.Delay(150);
        var lsStartWaits = !lsWorld.Log().Contains("start:b", StringComparison.Ordinal);
        lsWorld.LookupHeld = null;
        lsLookup.Set();
        await Task.WhenAll(await lsLooking, await lsBehindLookup);
        Check("late-stop: a Start that arrives while the Stop before it still looks its transcode up waits for that Stop", lsStartWaits && LsWithoutDeleted() == "stop:a start:b" && lsWorld.Playing("tv") == "b", $"{lsStartWaits} {lsWorld.Log()}");
    }

    // The same while the Stop of an item played directly looks up: the Start behind it has its place only once the
    // lookup has answered, and then waits for nothing, however long Jellyfin takes to handle that Stop.
    lsWorld.Clear();
    using (var lsLookup = new ManualResetEventSlim(false))
    {
        lsWorld.LookupHeld = lsLookup;
        var lsDirectLooking = LsSend("stop", "direct", "?hold=direct-lookup");
        await Task.Delay(100);
        var lsBehindDirect = LsSend("start", "b");
        await Task.Delay(100);
        var lsNotYet = lsWorld.Log().Length == 0;
        lsWorld.LookupHeld = null;
        lsLookup.Set();
        var lsDirectClock = System.Diagnostics.Stopwatch.StartNew();
        await await lsBehindDirect;
        var lsDirectMs = lsDirectClock.ElapsedMilliseconds;
        var lsDirectLog = LsHandled();
        lsWorld.Gate("direct-lookup").SetResult();
        await await lsDirectLooking;
        Check("late-stop: a Start that arrives while a direct Stop still looks its transcode up doesn't wait for that Stop to be handled", lsNotYet && lsDirectLog == "start:b" && lsDirectMs < 400, $"{lsNotYet} {lsDirectLog} after {lsDirectMs} ms");
    }

    // A lookup that doesn't come back: the Start behind that Stop goes on at the limit (600 ms here), as it does
    // behind a Stop that Jellyfin doesn't finish handling.
    lsWorld.Clear();
    using (var lsLookup = new ManualResetEventSlim(false))
    {
        lsWorld.LookupHeld = lsLookup;
        var lsStuckLooking = LsSend("stop", "direct");
        await Task.Delay(100);
        var lsStuckClock = System.Diagnostics.Stopwatch.StartNew();
        await await LsSend("start", "b");
        var lsStuckMs = lsStuckClock.ElapsedMilliseconds;
        var lsStuckLog = LsHandled();
        lsWorld.LookupHeld = null;
        lsLookup.Set();
        await await lsStuckLooking;
        Check("late-stop: a Start goes on at the limit when the Stop before it still looks its transcode up", lsStuckLog == "start:b" && lsStuckMs is >= 400 and < 1500, $"{lsStuckLog} after {lsStuckMs} ms");
    }

    // Only waiting counts against the limit: a transcoded Stop whose own lookup took longer than the limit still
    // waits for its item's Start, which Jellyfin is handling.
    lsWorld.Clear();
    lsWorld.Transcode("t");
    using (var lsLookup = new ManualResetEventSlim(false))
    {
        var lsSlowStart = await LsSend("start", "t", "?hold=slow-own-start");
        lsWorld.LookupHeld = lsLookup;
        var lsSlowLookup = LsSend("stop", "t");
        await Task.Delay(750);
        lsWorld.LookupHeld = null;
        lsLookup.Set();
        await Task.Delay(200);
        var lsStillWaits = !lsWorld.Log().Contains("stop:t", StringComparison.Ordinal);
        lsWorld.Gate("slow-own-start").SetResult();
        await Task.WhenAll(lsSlowStart, await lsSlowLookup);
        Check("late-stop: a transcoded Stop whose lookup took longer than the limit still waits for the Start ahead of it", lsStillWaits && LsWithoutDeleted() == "start:t stop:t", $"{lsStillWaits} {lsWorld.Log()}");
    }

    // The limit (600 ms here): a Start goes on when the Stop before it doesn't end.
    lsWorld.Clear();
    lsWorld.Transcode("a");
    var lsClock = System.Diagnostics.Stopwatch.StartNew();
    var lsStuck = await LsSend("stop", "a", "?hold=stuck");
    var lsLate = await LsSend("start", "b");
    await lsLate;
    var lsWaited = lsClock.ElapsedMilliseconds;
    var lsBeforeRelease = lsWorld.Log().Replace("deleted:a ", string.Empty, StringComparison.Ordinal);
    lsWorld.Gate("stuck").SetResult();
    await lsStuck;
    Check("late-stop: a Start goes on after the limit when the transcoded Stop before it doesn't end", lsBeforeRelease == "start:b answered:b" && lsWaited is >= 500 and < 2500, $"{lsBeforeRelease} after {lsWaited} ms");

    // A Stop that ends long after the limit: by then the requests after it have an order of their own, which stays.
    lsWorld.Clear();
    lsWorld.Transcode("a");
    lsWorld.Transcode("d");
    var lsOld = await LsSend("stop", "a", "?hold=old");
    await await LsSend("start", "b");
    var lsNewer = await LsSend("start", "c", "?hold=newer");
    lsWorld.Gate("old").SetResult();
    await lsOld;
    var lsLast = await LsSend("stop", "d");
    await Task.Delay(100);
    var lsOrderKept = !lsWorld.Log().Contains("stop:d", StringComparison.Ordinal);
    lsWorld.Gate("newer").SetResult();
    await Task.WhenAll(lsNewer, lsLast);
    Check("late-stop: a Stop that ends after the limit leaves the requests after it in their order", lsOrderKept && LsWithoutDeleted() == "start:b stop:a start:c stop:d", lsWorld.Log());

    lsWorld.Clear();
    lsWorld.Transcode("a");
    var lsFailing = await LsSend("stop", "a", "?fail=1&slow=100");
    var lsAfterFailure = await LsSend("start", "b");
    await Task.WhenAll(lsFailing, lsAfterFailure);
    Check("late-stop: a Start goes on, in its turn, when the Stop before it ends in an error", LsWithoutDeleted() == "failed:a start:b" && lsWorld.Log().Contains("answered:a:500", StringComparison.Ordinal) && lsWorld.Log().Split(' ').Contains("answered:b"), lsWorld.Log());

    lsWorld.Clear();
    lsWorld.Transcode("a");
    using (var hangUp = new CancellationTokenSource())
    {
        var lsHeld = await LsSend("stop", "a", "?hold=hangup");
        var lsGone = await LsSend("start", "b", hangUp: hangUp.Token);
        hangUp.Cancel();
        await lsGone;
        await Task.Delay(50);
        var lsWhileWaiting = lsWorld.Log();
        lsWorld.Gate("hangup").SetResult();
        await lsHeld;
        var lsHandled = await LsUntil(() => lsWorld.Log().Split(' ').Contains("start:b"));
        Check("late-stop: a request whose app hangs up while it waits is still handled, in its turn", lsWhileWaiting == "hungup:b" && lsHandled && LsWithoutDeleted() == "hungup:b stop:a start:b" && lsWorld.Playing("tv") == "b", $"{lsWhileWaiting} | {lsWorld.Log()}");
    }

    foreach (var (how, set) in new (string, Action<bool>)[] { ("throws", on => lsWorld.KillThrows = on), ("fails while the files are deleted", on => lsWorld.KillFaults = on) })
    {
        set(true);
        var lsFailedEnd = await LsStopThenStart("a", "b");
        set(false);
        Check($"late-stop: a Stop is handled when ending its transcode {how}", LsHandled(lsFailedEnd) == "stop:a start:b" && lsFailedEnd.Contains("answered:a", StringComparison.Ordinal) && !lsFailedEnd.Contains("answered:a:", StringComparison.Ordinal) && lsWorld.Playing("tv") == "b", lsFailedEnd);
    }

    // Another user, device or app doesn't wait; the same sign-in in other letter case does.
    lsWorld.Clear();
    lsWorld.Transcode("a");
    var lsBusy = await LsSend("stop", "a", "?hold=others");
    await await LsSend("start", "other-user", user: Guid.NewGuid().ToString("N"));
    await await LsSend("start", "other-device", device: "phone");
    await await LsSend("start", "other-app", client: "Jellyfin Android");
    var lsOthers = LsWithoutDeleted();
    var lsSameInCapitals = await LsSend("start", "same", device: "TV", user: lsUser.ToUpperInvariant(), client: "JELLYFIN WEB");
    await Task.Delay(100);
    var lsSameWaits = !lsWorld.Log().Contains("start:same", StringComparison.Ordinal);
    lsWorld.Gate("others").SetResult();
    await Task.WhenAll(lsBusy, lsSameInCapitals);
    CheckEqual("late-stop: nothing waits for another user, device or app", lsOthers, "start:other-user start:other-device start:other-app");
    Check("late-stop: sign-ins that differ only in upper and lower case share one order", lsSameWaits && LsWithoutDeleted().EndsWith("stop:a start:same", StringComparison.Ordinal), lsWorld.Log());

    // A Stop without a play session id: Jellyfin ends no transcode for it, and neither does the fix.
    lsWorld.Clear();
    var lsUnnamed = lsWorld.Transcode(null);
    var lsKills = lsWorld.Kills;
    await await LsSend("stop", null);
    await await LsSend("stop", string.Empty);
    await await LsSend("stop", " ");
    Check("late-stop: a Stop without a play session id (none, empty, blank) ends no transcode", lsWorld.Kills == lsKills && lsWorld.Job(null) == lsUnnamed, $"kills {lsWorld.Kills - lsKills}");
    lsWorld.Drop(lsUnnamed);

    cfg.FixLateStop = false;
    lsStepped = LsStepped();
    lsKills = lsWorld.Kills;
    var lsOff = await LsStopThenStart("a", "b");
    var lsOffState = $"{lsOff} | playing {lsWorld.Playing("tv") ?? "nothing"}, kills {lsWorld.Kills - lsKills}, stepped {LsStepped() - lsStepped}";
    cfg.FixLateStop = true;
    var lsOnAgain = await LsStopThenStart("a", "b");
    CheckEqual("late-stop: switched off, the bug: the Start is handled first and the late Stop clears it", LsHandled(lsOffState), "start:b deleted:a stop:a | playing nothing, kills 1, stepped 0");
    Check("late-stop: switched on again, no restart: in order", LsHandled(lsOnAgain) == "stop:a start:b deleted:a" && lsWorld.Playing("tv") == "b", lsOnAgain);

    // Checking, after a Jellyfin upgrade. What tells nothing: a Stop with no transcode listed, a stop that reaches
    // Jellyfin another way, and a Stop without a play session id, also while a transcode without one is listed.
    lsRetire.OnStartup(new Version(12, 5, 0), cfg);
    var lsChecking = lsRetire.Modes(cfg).Check.Contains("late-stop");
    lsStepped = LsStepped();
    lsWorld.StopFirst = true;
    lsWorld.Clear();
    await await LsSend("stop", "nothing-listed");
    lsWorld.Transcode("elsewhere");
    await await LsSend("other", "elsewhere");
    lsUnnamed = lsWorld.Transcode(null);
    await await LsSend("stop", null);
    await await LsSend("stop", " ");
    lsWorld.Drop(lsUnnamed);
    var lsSilent = S(lsRetire, "late-stop");
    Check("late-stop: checking, a Stop with no transcode listed, a stop outside these requests and a Stop without a play session id record nothing", lsChecking && lsSilent.Mode == FixMode.Checking && lsSilent.Clean == 0 && lsWorld.Log().Contains("stop:elsewhere", StringComparison.Ordinal), $"{lsChecking} {lsSilent.Mode} {lsSilent.Clean} {lsWorld.Log()}");

    // A Jellyfin that handles the Stop first: the transcode still listed as its handlers hear the stop.
    lsWorld.Clear();
    lsWorld.Transcode("run-out");
    lsKills = lsWorld.Kills;
    var lsTwice = new[] { await LsSend("stop", "run-out"), await LsSend("stop", "run-out") };
    await Task.WhenAll(lsTwice);
    var lsOnce = S(lsRetire, "late-stop");
    Check("late-stop: checking, on a Jellyfin that handles the Stop first: two Stops of one play record one clean pass and no bug, and the fix ends no transcode", lsOnce.Mode == FixMode.Checking && lsOnce.Clean == 1 && lsWorld.Kills == lsKills + 2 && LsWithoutDeleted() == "stop:run-out stop:run-out", $"{lsOnce.Mode} {lsOnce.Clean} kills {lsWorld.Kills - lsKills} {lsWorld.Log()}");
    lsWorld.Transcode("exited", exited: true);
    await await LsSend("stop", "exited", device: "phone");
    Check("late-stop: checking, a transcode whose ffmpeg has ended, still listed: a clean pass too", S(lsRetire, "late-stop").Clean == 2, S(lsRetire, "late-stop").Clean.ToString());

    // Jellyfin 12.4's order: the transcode is no longer listed when the Stop is handled. Nothing waits while checked
    // (a Start held back for the Stop's 1.5 seconds is passed by its play's first progress report), so the bug shows.
    lsWorld.StopFirst = false;
    lsKills = lsWorld.Kills;
    var lsCheckedBug = await LsStopThenStart("a", "b");
    var lsBug = S(lsRetire, "late-stop");
    CheckEqual("late-stop: checking, the fix doesn't end the Stop's transcode and the next Start doesn't wait for the Stop", $"{LsHandled(lsCheckedBug)} | playing {lsWorld.Playing("tv") ?? "nothing"}, kills {lsWorld.Kills - lsKills}", "start:b deleted:a stop:a | playing nothing, kills 1");
    Check("late-stop: checking, the transcode no longer listed when Jellyfin handles the Stop: the bug (on until the next upgrade); nothing counted as stepped in while checked", lsBug.Mode == FixMode.Active && lsBug.Reason!.Contains("on tv: Jellyfin ended a play's transcode before it handled its Stop", StringComparison.Ordinal) && LsStepped() == lsStepped, $"{lsBug.Mode} {lsBug.Reason} stepped {LsStepped() - lsStepped}");

    // Watching (off, after clean passes on a Jellyfin that handles the Stop first).
    lsRetire.OnStartup(new Version(12, 6, 0), cfg);
    lsWorld.StopFirst = true;
    foreach (var device in new[] { "d1", "d2", "d3", "d4", "d1" })
    {
        if (S(lsRetire, "late-stop").Clean == 4)
        {
            now = now.AddDays(1);
        }

        lsWorld.Transcode("clean-" + device);
        await await LsSend("stop", "clean-" + device, device: device);
    }

    var lsWatched = S(lsRetire, "late-stop").Mode == FixMode.Watching && lsRetire.Modes(cfg).Watch.Contains("late-stop");
    lsStepped = LsStepped();

    // jellyfin-web's two Stops of one play, side by side: the one that noted the transcode second ends it before the
    // first reaches Jellyfin's handlers. The first there judged it, so the other says nothing.
    lsWorld.Clear();
    lsWorld.Transcode("run-out");
    var lsNoted = await LsSend("stop", "run-out", "?hold=side");
    await await LsSend("stop", "run-out");
    lsWorld.Gate("side").SetResult();
    await lsNoted;
    Check("late-stop: watched, on a Jellyfin that handles the Stop first: two Stops side by side, the second ending the transcode before the first is handled, leave the fix off", lsWatched && S(lsRetire, "late-stop").Mode == FixMode.Watching && LsHandled() == "stop:run-out deleted:run-out stop:run-out", $"{lsWatched} {S(lsRetire, "late-stop").Mode} {lsWorld.Log()}");

    lsWorld.Clear();
    var lsWatchedHeld = await LsSend("stop", "a", "?hold=watched");
    await await LsSend("start", "b");
    var lsWatchedLog = lsWorld.Log();
    lsWorld.Gate("watched").SetResult();
    await lsWatchedHeld;
    lsWorld.StopFirst = false;
    lsKills = lsWorld.Kills;
    var lsWatchedBug = await LsStopThenStart("a", "b");
    var lsBack = S(lsRetire, "late-stop");
    var lsBackOn = await LsStopThenStart("c", "d");
    Check("late-stop: watched, nothing waits and the fix ends no transcode", lsWatchedLog == "start:b answered:b" && LsHandled(lsWatchedBug) == "start:b deleted:a stop:a" && lsWorld.Kills == lsKills + 3, $"{lsWatchedLog} | {lsWatchedBug} | kills {lsWorld.Kills - lsKills}");
    Check("late-stop: watched, the bug brings the fix back on: the change after it keeps its item; nothing counted as stepped in while watched", lsBack.Mode == FixMode.Active && lsBack.Reason!.Contains("came back", StringComparison.Ordinal) && LsHandled(lsBackOn) == "stop:c start:d deleted:c" && lsWorld.Playing("tv") == "d" && LsStepped() == lsStepped + 1, $"{lsBack.Mode} {lsBack.Reason} | {lsBackOn} | stepped {LsStepped() - lsStepped}");

    // Retired (a Jellyfin listed as having fixed it): left alone, and the handler says nothing.
    var lsRetired = RetiredByJellyfin("late-stop");
    lsStepped = LsStepped();
    lsKills = lsWorld.Kills;
    var lsPassed = await LsStopThenStart("a", "b");
    Check("late-stop: retired: everything passes and nothing is recorded", S(lsRetired, "late-stop").Mode == FixMode.Retired && LsHandled(lsPassed) == "start:b deleted:a stop:a" && lsWorld.Kills == lsKills + 1 && LsStepped() == lsStepped, lsPassed);
}

await lsApp.StopAsync();

// ---------------- app-script-cache on the server: the Android app's main script request with a new URL at every start
// jellyfin-android's injectionScript.js asks for <index.html's src>?deferred=true&ts=<Date.now()>; index.html's src
// carries the build hash (main.jellyfin.bundle.js?<hash>). Only that shape is sent to the same URL without ts.
const string ScHash = "d66e3c0638b9381c83a7";
const string AppQuery = "?" + ScHash + "?deferred=true&ts=1764950400000";
const string FixedTarget = "main.jellyfin.bundle.js?" + ScHash + "?deferred=true";
Check("0.17.1 app-script-cache: the app's request: sent to the same file and build hash with deferred=true, without ts, relative to its folder (any base URL)", AppScriptCacheStartupFilter.RedirectTarget("/web/main.jellyfin.bundle.js", AppQuery) == FixedTarget && AppScriptCacheStartupFilter.RedirectTarget("/jellyfin/web/main.jellyfin.bundle.js", AppQuery) == FixedTarget && AppScriptCacheStartupFilter.RedirectTarget("/WEB/main.jellyfin.bundle.js", AppQuery) == FixedTarget);
var notRedirected = new (string Path, string Query)[]
{
    ("/web/main.jellyfin.bundle.js", "?" + ScHash), // a browser's, as index.html has it
    ("/web/main.jellyfin.bundle.js", "?" + ScHash + "?deferred=true"), // the redirect's target, or an app without ts
    ("/web/main.jellyfin.bundle.js", "?deferred=true&ts=1764950400000"), // no build hash: that URL would outlive an upgrade
    ("/web/main.jellyfin.bundle.js", "?" + ScHash + "?ts=1764950400000"),
    ("/web/main.jellyfin.bundle.js", "?" + ScHash + "?deferred=false&ts=1764950400000"),
    ("/web/main.jellyfin.bundle.js", "?" + ScHash + "?deferred=true&ts=1764950400000&x=1"),
    ("/web/main.jellyfin.bundle.js", "?" + ScHash + "?deferred=true&ts=now"),
    ("/web/main.jellyfin.bundle.js", "?" + ScHash + "?deferred=true&ts="),
    ("/web/main.jellyfin.bundle.js", "?" + ScHash + "&deferred=true&ts=1764950400000"),
    ("/web/runtime.bundle.js", AppQuery), // another of jellyfin-web's scripts
    ("/web/node_modules.%40mui.material.bundle.js", AppQuery),
    ("/web/main.jellyfin.bundle.js.map", AppQuery),
    ("/web/sub/../main.jellyfin.bundle.js/x", AppQuery),
    ("/main.jellyfin.bundle.js", AppQuery), // not jellyfin-web's folder
    ("/Plugins/web/x/main.jellyfin.bundle.jsx", AppQuery),
};
var wronglyRedirected = string.Join(" ", notRedirected.Where(r => AppScriptCacheStartupFilter.RedirectTarget(r.Path, r.Query) is not null).Select(r => r.Path + r.Query));
Check("0.17.1 app-script-cache: nothing else is redirected (browsers' requests, no build hash, another query or script)", wronglyRedirected.Length == 0, wronglyRedirected);
const string PixelAgent = "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240805.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36";
const string TabletAgent = "Mozilla/5.0 (Linux; Android 13; SM-X200; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0.6723.86 Safari/537.36";
Check("0.17.1 app-script-cache: the device named from the web view's user agent (not Chrome's reduced \"K\", nor a computer)", AppScriptCacheStartupFilter.DeviceName(PixelAgent) == "Pixel 8" && AppScriptCacheStartupFilter.DeviceName(TabletAgent) == "SM-X200" && AppScriptCacheStartupFilter.DeviceName("Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36") is null && AppScriptCacheStartupFilter.DeviceName("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36") is null && AppScriptCacheStartupFilter.DeviceName(string.Empty) is null);

// app-script-cache's sign-ins (the script request carries none): only the Android app's, signed in, from an address,
// vouch for that address, for 7 days; of several devices behind one address, the one the user agent names, else the
// latest; at most MaxKept, past it the one seen longest ago goes.
var siClock = new ManualClock();
var siSessions = Fake<ISessionManager>.Of((_, _) => null);
var signedUser = new Guid("5f3c1a6e-8b2d-4c71-9e0a-2d6b7c8e9f10");
SessionInfo AppSession(string device, string address, string client = "Jellyfin for Android", bool user = true) => new(siSessions, NullLogger.Instance) { Id = device, UserId = user ? signedUser : Guid.Empty, DeviceId = device + "-id", DeviceName = device, Client = client, RemoteEndPoint = address };
var signIns = new AndroidSignIns(siSessions, siClock);
signIns.Note(AppSession("Desk", "10.1.0.1", client: "Jellyfin Web"));
signIns.Note(AppSession("Living room", "10.1.0.1", client: "Android TV"));
signIns.Note(AppSession("Signed out", "10.1.0.1", user: false));
signIns.Note(AppSession("No address", string.Empty));
Check("0.18.1 app-script-cache sign-ins: a browser's, the Android TV app's, a session without a user, one without an address: vouch for nothing", signIns.Find("10.1.0.1", null) is null && signIns.Find(string.Empty, null) is null && AndroidSignIns.IsAndroidApp("Jellyfin for Android") && AndroidSignIns.IsAndroidApp("Jellyfin Android") && !AndroidSignIns.IsAndroidApp("Android TV") && !AndroidSignIns.IsAndroidApp("Jellyfin Android TV") && !AndroidSignIns.IsAndroidApp("Jellyfin Web") && !AndroidSignIns.IsAndroidApp(null));
signIns.Note(AppSession("Pixel 8", "10.1.0.2"));
siClock.Now += TimeSpan.FromMinutes(1);
signIns.Note(AppSession("SM-X200", "10.1.0.2"));
var tabletSignIn = signIns.Find("10.1.0.2", null);
Check("0.18.1 app-script-cache sign-ins: behind one address, the device the user agent names; none named, the address itself (one device, whichever it is); another address has none", signIns.Find("10.1.0.2", "Pixel 8") is { Device: "Pixel 8", DeviceId: "Pixel 8-id" } && tabletSignIn is { Device: "an Android device", DeviceId: "android@10.1.0.2", Client: "Jellyfin for Android" } && signIns.Find("10.1.0.2", "Pixel 6")?.DeviceId == "android@10.1.0.2" && signIns.Find("10.1.0.3", "Pixel 8") is null, tabletSignIn?.ToString());
siClock.Now += AndroidSignIns.Recent - TimeSpan.FromSeconds(30);
var olderGone = signIns.Find("10.1.0.2", "Pixel 8")?.Device;
siClock.Now += TimeSpan.FromMinutes(1);
var bothGone = signIns.Find("10.1.0.2", "Pixel 8") is null;
signIns.Note(AppSession("Pixel 8", "10.1.0.2"));
Check("0.18.1 app-script-cache sign-ins: a sign-in vouches for 7 days, and its next activity for 7 more", olderGone == "SM-X200" && bothGone && signIns.Find("10.1.0.2", "Pixel 8")?.Device == "Pixel 8", olderGone);
var manySignIns = new AndroidSignIns(siSessions, siClock);
for (var i = 0; i <= AndroidSignIns.MaxKept; i++)
{
    siClock.Now += TimeSpan.FromSeconds(1);
    manySignIns.Note(AppSession("Phone " + i, $"10.2.{i / 256}.{i % 256}"));
}

Check("0.18.1 app-script-cache sign-ins: at most MaxKept devices' addresses; past it, the one seen longest ago goes", manySignIns.Find("10.2.0.0", null) is null && manySignIns.Find("10.2.0.1", null)?.Device == "Phone 1" && manySignIns.Find($"10.2.{AndroidSignIns.MaxKept / 256}.{AndroidSignIns.MaxKept % 256}", null)?.Device == "Phone " + AndroidSignIns.MaxKept);

// The script request's client address, as Jellyfin gives a session's: through a proxy Jellyfin knows (the loopback, as
// its ConfigureForwardHeaders sets one up), the forwarded one; with an X-Forwarded-For left over, none. The request
// itself is left as it came (Jellyfin's UseForwardedHeaders reads it later).
string? AddressOf(string peer, string? forwardedFor, bool knownProxy)
{
    var services = new ServiceCollection().AddOptions();
    if (knownProxy)
    {
        services.Configure<ForwardedHeadersOptions>(o =>
        {
            o.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto | ForwardedHeaders.XForwardedHost;
            o.ForwardLimit = null;
        });
    }

    var context = new DefaultHttpContext { RequestServices = services.BuildServiceProvider() };
    context.Connection.RemoteIpAddress = IPAddress.Parse(peer);
    if (forwardedFor is not null)
    {
        context.Request.Headers["X-Forwarded-For"] = forwardedFor;
    }

    var address = AppScriptCacheStartupFilter.ClientAddress(context);
    return context.Request.Headers["X-Forwarded-For"].ToString() == (forwardedFor ?? string.Empty) && context.Connection.RemoteIpAddress.Equals(IPAddress.Parse(peer)) ? address : "request changed";
}

var bareContext = new DefaultHttpContext { RequestServices = new ServiceCollection().BuildServiceProvider() };
bareContext.Connection.RemoteIpAddress = IPAddress.Parse("10.1.0.6");
var addresses = new[]
{
    AddressOf("::ffff:10.1.0.5", null, knownProxy: false),
    AddressOf("10.1.0.5", "203.0.113.7", knownProxy: false),
    AddressOf("127.0.0.1", null, knownProxy: true),
    AddressOf("127.0.0.1", "203.0.113.7", knownProxy: true),
    AddressOf("192.0.2.10", "203.0.113.7", knownProxy: true),
    AddressOf("127.0.0.1", "198.51.100.1, 203.0.113.7", knownProxy: true),
    AppScriptCacheStartupFilter.ClientAddress(bareContext),
};
CheckEqual("0.18.1 app-script-cache address: the peer's (IPv4 unmapped) without a proxy; a forwarded one only through a known proxy; none through a proxy Jellyfin doesn't know (no forwarding, an unknown peer, or one more hop left over); the request untouched", string.Join(",", addresses.Select(a => a ?? "none")), "10.1.0.5,none,127.0.0.1,203.0.113.7,none,none,10.1.0.6");

var scLogger = new ListLogger();
var scLog = new FixLog(scLogger);
var scClock = new ManualClock();
// Jellyfin's session events, as the plugin subscribes to them: the Android app signing in (a session starting) and its
// activity, each with the address Jellyfin gave the session.
EventHandler<SessionEventArgs>? scSessionStarted = null, scSessionActivity = null;
var scSessionManager = Fake<ISessionManager>.Of((m, a) =>
{
    var handler = a is { Length: 1 } ? a[0] as EventHandler<SessionEventArgs> : null;
    switch (m.Name)
    {
        case "add_SessionStarted": scSessionStarted += handler; break;
        case "remove_SessionStarted": scSessionStarted -= handler; break;
        case "add_SessionActivity": scSessionActivity += handler; break;
        case "remove_SessionActivity": scSessionActivity -= handler; break;
    }

    return null;
});
var scSignIns = new AndroidSignIns(scSessionManager, scClock);
await scSignIns.StartAsync(CancellationToken.None);
void AppSignIn(string device, string address = "127.0.0.1", bool activity = false) => (activity ? scSessionActivity : scSessionStarted)?.Invoke(scSessionManager, new SessionEventArgs { SessionInfo = AppSession(device, address) });
var scServed = new List<string>(); // what reached Jellyfin's own handling, method and URL
var scArrived = new List<string>(); // and as what: its X-Forwarded-For, then the address it came from
var (scApp, scBase) = await TestHost(
    services =>
    {
        services.AddTransient<IStartupFilter, AppScriptCacheStartupFilter>();
        services.AddSingleton(scLog);
        services.AddSingleton<TimeProvider>(scClock);
        services.AddSingleton(scSignIns);
        // As Jellyfin with a known proxy (here the loopback, the test's own client): X-Forwarded-For names the client.
        services.Configure<ForwardedHeadersOptions>(o => o.ForwardedHeaders = ForwardedHeaders.XForwardedFor);
    },
    jellyfin => jellyfin.Run(context =>
    {
        lock (scServed)
        {
            scServed.Add(context.Request.Method + " " + context.Request.PathBase + context.Request.Path + context.Request.QueryString);
            scArrived.Add(context.Request.Headers["X-Forwarded-For"] + "@" + context.Connection.RemoteIpAddress);
        }

        context.Response.Headers.ETag = "\"jf\"";
        return context.Response.WriteAsync("script");
    }));
var scNow = now;
var scRetire = Retirement("app-script-cache", clock: () => scNow);
scRetire.OnStartup(new Version(12, 4, 0), cfg);
cfg.FixAppScriptCache = true;
using (var scHttp = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false }))
{
    // Each an hour and a bit after the last (a device's starts count once an hour), unless soon; from the test's own
    // address unless forwarded for another (through the known proxy).
    async Task<(HttpStatusCode Status, string Location, string CacheControl, string Body)> Start(string query = AppQuery, string agent = PixelAgent, string path = "/web/main.jellyfin.bundle.js", HttpMethod? method = null, bool soon = false, string? forwardedFor = null)
    {
        scClock.Now += soon ? TimeSpan.FromSeconds(5) : TimeSpan.FromMinutes(61);
        var req = new HttpRequestMessage(method ?? HttpMethod.Get, scBase + path + query);
        req.Headers.TryAddWithoutValidation("User-Agent", agent);
        if (forwardedFor is not null)
        {
            req.Headers.TryAddWithoutValidation("X-Forwarded-For", forwardedFor);
        }

        using var resp = await scHttp.SendAsync(req);
        return (resp.StatusCode, resp.Headers.Location?.OriginalString ?? string.Empty, resp.Headers.CacheControl?.ToString() ?? string.Empty, await resp.Content.ReadAsStringAsync());
    }

    int ScStepped() => scLog.Status().Single(x => x.Id == "app-script-cache").Count;
    var redirected = (HttpStatusCode.Found, FixedTarget, "no-store", string.Empty);
    bool Passed((HttpStatusCode Status, string Location, string CacheControl, string Body) r) => r.Status == HttpStatusCode.OK && r.Location.Length == 0 && r.Body == "script";

    var unvouched = await Start();
    Check("0.18.1 app-script-cache: the app's request from an address no app signed in from: redirected all the same, not counted or logged", unvouched == redirected && scServed.Count == 0 && ScStepped() == 0 && scLogger.Lines.Count == 0, $"{unvouched} stepped {ScStepped()}");
    AppSignIn("Pixel 8");
    var first = await Start();
    Check("0.17.1 app-script-cache: the app's request: a 302 to the URL without ts (not kept itself), Jellyfin not asked; counted, logged with the device and app of the app's sign-in from that address", first == redirected && scServed.Count == 0 && ScStepped() == 1 && scLogger.Lines.Count == 1 && scLogger.Lines[0].Contains("Pixel 8 (Jellyfin for Android)", StringComparison.Ordinal) && scLogger.Lines[0].Contains("main script", StringComparison.Ordinal), $"{first} served {scServed.Count} stepped {ScStepped()} {string.Join(" | ", scLogger.Lines)}");
    var follow = await Start("?" + ScHash + "?deferred=true", soon: true);
    Check("0.17.1 app-script-cache: the redirect's target is served as Jellyfin serves it (its ETag kept), and doesn't count", Passed(follow) && scServed.SequenceEqual(new[] { "GET /web/main.jellyfin.bundle.js?" + ScHash + "?deferred=true" }) && ScStepped() == 1, string.Join(",", scServed));
    using (var followingHttp = new HttpClient())
    {
        var req = new HttpRequestMessage(HttpMethod.Get, scBase + "/jellyfin/web/main.jellyfin.bundle.js" + AppQuery);
        using var resp = await followingHttp.SendAsync(req);
        Check("0.17.1 app-script-cache: under a base URL, the redirect is followed to the same folder, and the script arrives", resp.StatusCode == HttpStatusCode.OK && await resp.Content.ReadAsStringAsync() == "script" && resp.RequestMessage!.RequestUri!.PathAndQuery == "/jellyfin/web/" + FixedTarget, resp.RequestMessage?.RequestUri?.ToString());
    }

    var sameHour = await Start(soon: true);
    AppSignIn("SM-X200", activity: true);
    var otherDevice = await Start(agent: TabletAgent, soon: true);
    var steppedSoon = ScStepped();
    var nextHour = await Start();
    Check("0.17.1 app-script-cache: every start redirected; a device counted once an hour, another device signed in from there apart (each the one its user agent names)", sameHour == redirected && otherDevice == redirected && nextHour == redirected && steppedSoon == 2 && ScStepped() == 3 && scLogger.Lines.Count(l => l.Contains("SM-X200 (Jellyfin for Android)", StringComparison.Ordinal)) == 1, $"stepped {steppedSoon} then {ScStepped()} {string.Join(" | ", scLogger.Lines)}");

    // Through a reverse proxy Jellyfin knows: the client's address, as Jellyfin's own forwarded headers give it.
    var viaProxy = await Start(forwardedFor: "203.0.113.7");
    var viaProxyStepped = ScStepped();
    AppSignIn("Pixel 8", "203.0.113.7");
    var viaProxySignedIn = await Start(forwardedFor: "203.0.113.7");
    scServed.Clear();
    scArrived.Clear();
    var viaProxyPassed = await Start("?" + ScHash + "?deferred=true", forwardedFor: "203.0.113.7", soon: true);
    Check("0.18.1 app-script-cache: through a known proxy, the client's address counts, not the proxy's; the request reaches Jellyfin as it came", viaProxy == redirected && viaProxyStepped == 3 && viaProxySignedIn == redirected && ScStepped() == 4 && Passed(viaProxyPassed) && scArrived.SequenceEqual(new[] { "203.0.113.7@127.0.0.1" }), $"{viaProxyStepped} {ScStepped()} {string.Join(",", scArrived)}");

    scServed.Clear();
    var browser = await Start("?" + ScHash, agent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36");
    var chromeOnAndroid = await Start("?" + ScHash, agent: "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36");
    var noHash = await Start("?deferred=true&ts=1764950400000");
    var otherScript = await Start(path: "/web/runtime.bundle.js");
    var head = await Start(method: HttpMethod.Head);
    var post = await Start(method: HttpMethod.Post);
    Check("0.17.1 app-script-cache: browsers' requests, one without the build hash, another script, HEAD and POST: passed on untouched, not counted", Passed(browser) && Passed(chromeOnAndroid) && Passed(noHash) && Passed(otherScript) && head.Status == HttpStatusCode.OK && head.Location.Length == 0 && Passed(post) && scServed.Count == 6 && scServed[4].StartsWith("HEAD ", StringComparison.Ordinal) && scServed[5].StartsWith("POST ", StringComparison.Ordinal) && ScStepped() == 4, string.Join(",", scServed));

    cfg.FixAppScriptCache = false;
    scServed.Clear();
    var switchedOff = await Start();
    cfg.FixAppScriptCache = true;
    var switchedOn = await Start();
    Check("0.17.1 app-script-cache: switched off: passed on as it came, not counted; back on, no restart: redirected", Passed(switchedOff) && scServed.Count == 1 && switchedOn == redirected && ScStepped() == 5, $"{switchedOff} {switchedOn}");

    // Not checked after a Jellyfin upgrade: the request carries no sign-in, so a made-up one without ts must tell nothing.
    // An update from a version that checked it, mid-check or watching, puts it back on (0.18.1's "nolongerchecked").
    scRetire.OnStartup(new Version(12, 5, 0), cfg);
    var scUpgraded = S(scRetire, "app-script-cache").Mode == FixMode.Active && scRetire.Modes(cfg).Fix.Contains("app-script-cache");
    for (var i = 0; i < 6; i++)
    {
        scNow = scNow.AddHours(13);
        AppSignIn("Model " + i, "203.0.113.8");
        await Start("?" + ScHash + "?deferred=true", agent: PixelAgent.Replace("Pixel 8", "Model " + i, StringComparison.Ordinal), forwardedFor: "203.0.113.8");
    }

    var afterUpgrade = await Start(soon: true);
    Check("app-script-cache: not checked after an upgrade: requests without ts, from six phones over three days, change nothing; the app's is redirected", scUpgraded && S(scRetire, "app-script-cache") is { Mode: FixMode.Active, Clean: 0 } && afterUpgrade == redirected, S(scRetire, "app-script-cache").Mode.ToString());
    // Chrome's reduced user agent ("K") names no model: of the two devices signed in from there, the address counts as one.
    var reducedAgent = await Start(agent: "Mozilla/5.0 (Linux; Android 10; K; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36");
    Check("0.18.1 app-script-cache: a user agent naming no model, from an address several devices signed in from: counted once, as the address's Android device", reducedAgent == redirected && ScStepped() == 7 && scLogger.Lines[^1].Contains("an Android device (Jellyfin for Android)", StringComparison.Ordinal), $"{ScStepped()} {scLogger.Lines[^1]}");

    // Retired (a Jellyfin listed as having fixed it): left alone.
    var scRetired = RetiredByJellyfin("app-script-cache", () => scNow);
    var retiredStart = await Start();
    Check("0.17.1 app-script-cache: retired: passed on, not counted", S(scRetired, "app-script-cache").Mode == FixMode.Retired && Passed(retiredStart) && ScStepped() == 7, retiredStart.ToString());
}

await scSignIns.StopAsync(CancellationToken.None);
Check("0.18.1 app-script-cache sign-ins: stopped, it leaves Jellyfin's session events", scSessionStarted is null && scSessionActivity is null);
await scApp.StopAsync();

// FixLog's spacing map, shared by the server's fixes (parental-refusal a minute, app-script-cache an hour), whatever
// device ids requests carry: one fix's pruning past MaxLogged keeps another's spacing, and neither the spacing nor the
// log's map grows past MaxLogged (a new device then isn't counted, or isn't logged).
var spacedLog = new FixLog(NullLogger<FixLog>.Instance);
spacedLog.RecordSpaced("app-script-cache", "ua-phone", "Pixel 8", "Jellyfin Android", "x", TimeSpan.FromHours(1), now);
var spacedCounted = Enumerable.Range(0, FixLog.MaxLogged + 10).Count(i => spacedLog.RecordSpaced("parental-refusal", "dev-" + i, "Device " + i, "Jellyfin Web", "x", TimeSpan.FromMinutes(1), now.AddMinutes(2)));
var phoneSoon = spacedLog.RecordSpaced("app-script-cache", "ua-phone", "Pixel 8", "Jellyfin Android", "x", TimeSpan.FromHours(1), now.AddMinutes(5));
var laterDevice = spacedLog.RecordSpaced("parental-refusal", "dev-later", "Device later", "Jellyfin Web", "x", TimeSpan.FromMinutes(1), now.AddHours(2));
Check("0.17.2 FixLog: a minute's spacing pruned past MaxLogged keeps an hour's; new devices past MaxLogged not counted until spacings end", spacedCounted == FixLog.MaxLogged && !phoneSoon && laterDevice, $"{spacedCounted} {phoneSoon} {laterDevice}");
var floodLogger = new ListLogger();
var floodLog = new FixLog(floodLogger);
foreach (var i in Enumerable.Range(0, FixLog.MaxLogged + 100))
{
    floodLog.Record("app-script-cache", "Model " + i, "Jellyfin Android", "x", now);
}

Check("0.17.2 FixLog: past MaxLogged devices logged lately, a new one counts but isn't logged", floodLogger.Lines.Count == FixLog.MaxLogged + 1 && floodLog.Status().Single(x => x.Id == "app-script-cache").Count == FixLog.MaxLogged + 100, $"{floodLogger.Lines.Count}");

// ---------------- 0.17.1: playing-favorite on the server: a favourite set while the item plays survives its reports
// Jellyfin 12.4's user data (FavoriteWorld): each copy of an item holds the user data it was loaded with, refreshed only
// by a save through that copy, and every save writes every field and is announced on the saving thread. A Playback is
// SessionManager's: its session's own copy, loaded as playback starts, read for each report's save. The favourite
// button loads a copy of its own (as for a song). After the parental test: this sets FixRetirement.Current too.
var fav = new FavoriteWorld();
var favUsers = new Dictionary<Guid, JfUser>();
var favSessions = new List<SessionInfo>();
var favSessionManager = Fake<ISessionManager>.Of((m, a) => m.Name == "get_Sessions" ? favSessions : null);
var favUserManager = Fake<IUserManager>.Of((m, a) => m.Name == nameof(IUserManager.GetUserById) ? favUsers.GetValueOrDefault((Guid)a![0]!) : null);
JfUser FavUser(string name)
{
    var u = new JfUser(name, "test-auth", "test-reset");
    favUsers[u.Id] = u;
    return u;
}

SessionInfo FavSession(JfUser u, string device)
{
    var session = new SessionInfo(favSessionManager, NullLogger.Instance) { Id = device, UserId = u.Id, DeviceId = device + "-id", DeviceName = device, Client = "Jellyfin Android" };
    favSessions.Add(session);
    return session;
}

var listener = FavUser("listener");
var otherListener = FavUser("other-listener");
var phone = FavSession(listener, "Pixel 8");
var favLogger = new ListLogger();
var favLog = new FixLog(favLogger);
var favClock = new ManualClock();
var favRetire = Retirement("favorite", clock: () => favClock.Now.UtcDateTime);
favRetire.OnStartup(new Version(12, 4, 0), cfg);
cfg.FixPlayingFavorite = true;
var favService = new PlayingFavoriteService(fav, favUserManager, favSessionManager, favLog, favLogger, favClock);
await favService.StartAsync(CancellationToken.None);
int FavStepped() => favLog.Status().Single(x => x.Id == "playing-favorite").Count;
string Saves()
{
    var saves = string.Join(",", fav.Saves);
    fav.Saves.Clear();
    return saves;
}

var song = Guid.NewGuid();
var play = new Playback(fav, listener, phone, song);
fav.MarkFavorite(listener, song, true);
var rememberedWhilePlaying = favService.Remembered == 1;
Saves();
play.Progress(10);
Check("0.17.1 favorite: set while a song plays, undone by the progress report's save: put back at once (once, the save not heard again), counted, logged with the device and the issue",
    fav.IsFavorite(listener, song) && rememberedWhilePlaying && Saves() == "PlaybackProgress,UpdateUserRating" && fav.MaxDepth == 2 && FavStepped() == 1 &&
    favLogger.Lines.Count == 1 && favLogger.Lines[0].Contains("#14981", StringComparison.Ordinal) && favLogger.Lines[0].Contains("Pixel 8", StringComparison.Ordinal) && favLogger.Lines[0].Contains("progress report", StringComparison.Ordinal),
    $"{fav.IsFavorite(listener, song)} {string.Join(" | ", favLogger.Lines)}");
play.Progress(20);
var keptByProgress = fav.IsFavorite(listener, song) && Saves() == "PlaybackProgress";
play.Stop();
Check("0.17.1 favorite: the session's copy refreshed by that save: the next report and the stop keep it, nothing more done, forgotten at the stop",
    keptByProgress && fav.IsFavorite(listener, song) && Saves() == "PlaybackFinished" && FavStepped() == 1 && favService.Remembered == 0);

// Taken off, undone by the stop report itself.
var song2 = Guid.NewGuid();
fav.MarkFavorite(listener, song2, true); // nothing playing: not remembered
var notRemembered = favService.Remembered == 0;
var play2 = new Playback(fav, listener, phone, song2);
fav.MarkFavorite(listener, song2, false);
Saves();
play2.Stop();
Check("0.17.1 favorite: taken off while playing, undone by the stop report's save: taken off again, forgotten; a favourite set while nothing plays isn't remembered",
    notRemembered && !fav.IsFavorite(listener, song2) && Saves() == "PlaybackFinished,UpdateUserRating" && FavStepped() == 2 && favService.Remembered == 0, $"{fav.IsFavorite(listener, song2)}");

// No favourite changed: a playback, and a like while it plays (a rating save carrying the favourite as it is).
var song3 = Guid.NewGuid();
var play3 = new Playback(fav, listener, phone, song3);
fav.Like(listener, song3);
play3.Progress(10);
play3.Stop();
Check("0.17.1 favorite: no favourite changed (a like while it plays): nothing done", !fav.IsFavorite(listener, song3) && Saves() == "PlaybackStart,UpdateUserRating,PlaybackProgress,PlaybackFinished" && FavStepped() == 2 && favService.Remembered == 0);

// Changed and changed back before the next report: the report writes what the user chose last.
var song4 = Guid.NewGuid();
var play4 = new Playback(fav, listener, phone, song4);
fav.MarkFavorite(listener, song4, true);
fav.MarkFavorite(listener, song4, false);
Saves();
play4.Progress(10);
play4.Stop();
Check("0.17.1 favorite: set and taken off again before the next report: nothing done", !fav.IsFavorite(listener, song4) && Saves() == "PlaybackProgress,PlaybackFinished" && FavStepped() == 2);

// Another user's playback of the song: not this user's choice to keep.
var song5 = Guid.NewGuid();
var tablet = FavSession(otherListener, "Galaxy Tab");
var play5 = new Playback(fav, otherListener, tablet, song5);
fav.MarkFavorite(listener, song5, true);
var notTheirs = favService.Remembered == 0;
play5.Stop();
favSessions.Remove(tablet);
Check("0.17.1 favorite: a favourite set for a song another user plays: not remembered, nothing done", notTheirs && fav.IsFavorite(listener, song5) && FavStepped() == 2);

// Switched off: the bug (the world reproduces it); back on, no restart: put back.
cfg.FixPlayingFavorite = false;
var song6 = Guid.NewGuid();
var play6 = new Playback(fav, listener, phone, song6);
fav.MarkFavorite(listener, song6, true);
Saves();
play6.Progress(10);
var undoneWhenOff = !fav.IsFavorite(listener, song6) && Saves() == "PlaybackProgress" && favService.Remembered == 0 && FavStepped() == 2;
cfg.FixPlayingFavorite = true;
fav.MarkFavorite(listener, song6, true);
Saves();
play6.Progress(20);
Check("0.17.1 favorite: switched off: the progress report's save undoes it, nothing remembered or done; back on, no restart: put back", undoneWhenOff && fav.IsFavorite(listener, song6) && Saves() == "PlaybackProgress,UpdateUserRating" && FavStepped() == 3, $"{undoneWhenOff}");
play6.Stop();

// A restart: nothing remembered, so nothing is put back (a guess could undo a newer choice).
var song7 = Guid.NewGuid();
var play7 = new Playback(fav, listener, phone, song7);
fav.MarkFavorite(listener, song7, true);
await favService.StopAsync(CancellationToken.None);
favService = new PlayingFavoriteService(fav, favUserManager, favSessionManager, favLog, favLogger, favClock);
await favService.StartAsync(CancellationToken.None);
Saves();
play7.Progress(10);
Check("0.17.1 favorite: after a restart (the choice made before it): nothing remembered, nothing done", !fav.IsFavorite(listener, song7) && Saves() == "PlaybackProgress" && favService.Remembered == 0 && FavStepped() == 3);
play7.Stop();

// A day without a report: forgotten (and pruned as another choice is remembered).
var song8 = Guid.NewGuid();
var play8 = new Playback(fav, listener, phone, song8);
fav.MarkFavorite(listener, song8, true);
favClock.Now += PlayingFavoriteService.ForgetAfter;
var laptop = FavSession(listener, "Laptop");
var song9 = Guid.NewGuid();
var play9 = new Playback(fav, listener, laptop, song9);
fav.MarkFavorite(listener, song9, true);
var pruned = favService.Remembered == 1;
Saves();
play8.Progress(10);
Check("0.17.1 favorite: remembered a day at most: a stop that never came is forgotten (and dropped as another is remembered), nothing done", pruned && !fav.IsFavorite(listener, song8) && Saves() == "PlaybackProgress" && FavStepped() == 3);
play9.Stop();
Check("0.17.1 favorite: ...the other choice, made since, still remembered: put back at its stop", fav.IsFavorite(listener, song9) && Saves() == "PlaybackFinished,UpdateUserRating" && FavStepped() == 4 && favService.Remembered == 0);
play8.Stop();
favSessions.Remove(laptop);

// The same song on two devices of the user, both loaded before the choice: the first one stopping leaves the choice for
// the other, whose report's undoing is put back, for that device.
var song14 = Guid.NewGuid();
var favSpeaker = FavSession(listener, "Kitchen speaker");
var onPhone14 = new Playback(fav, listener, phone, song14);
var onSpeaker14 = new Playback(fav, listener, favSpeaker, song14);
fav.MarkFavorite(listener, song14, true);
Saves();
onPhone14.Stop();
var leftForSpeaker = fav.IsFavorite(listener, song14) && Saves() == "PlaybackFinished,UpdateUserRating" && favService.Remembered == 1;
onSpeaker14.Progress(10);
Check("0.17.1 favorite: the same song on two devices: the first stop leaves the choice for the other, whose report's undoing is put back, logged for that device",
    leftForSpeaker && fav.IsFavorite(listener, song14) && Saves() == "PlaybackProgress,UpdateUserRating" && FavStepped() == 6 && favLogger.Lines[^1].Contains("on Kitchen speaker", StringComparison.Ordinal),
    $"{leftForSpeaker} {string.Join(" | ", favLogger.Lines)}");
onSpeaker14.Stop();
Check("0.17.1 favorite: ...forgotten once it has stopped on both", favService.Remembered == 0 && fav.IsFavorite(listener, song14) && Saves() == "PlaybackFinished");
favSessions.Remove(favSpeaker);

// Another plugin marking a second song from inside the fix's own save (on the same thread): that save is looked at too.
var song15 = Guid.NewGuid();
var song16 = Guid.NewGuid();
var favRadio = FavSession(listener, "Radio");
var play15 = new Playback(fav, listener, phone, song15);
var play16 = new Playback(fav, listener, favRadio, song16);
fav.MarkFavorite(listener, song15, true);
void AlsoMark(object? sender, UserDataSaveEventArgs e)
{
    if (e.Item?.Id == song15 && e.SaveReason == SaveReason.UpdateUserRating && !fav.IsFavorite(listener, song16))
    {
        fav.MarkFavorite(listener, song16, true);
    }
}

fav.UserDataSaved += AlsoMark;
Saves();
play15.Progress(10); // undone, and put back: AlsoMark marks song16 from inside that save
fav.UserDataSaved -= AlsoMark;
play16.Progress(10);
Check("0.17.1 favorite: a save made from inside the fix's own (another plugin's, for another song playing) is looked at: its undoing is put back too",
    fav.IsFavorite(listener, song15) && fav.IsFavorite(listener, song16) && Saves() == "PlaybackProgress,UpdateUserRating,UpdateUserRating,PlaybackProgress,UpdateUserRating" && FavStepped() == 8,
    $"{fav.IsFavorite(listener, song16)} {FavStepped()}");
play15.Stop();
play16.Stop();
favSessions.Remove(favRadio);

// A failure is logged, and the save stands as Jellyfin made it.
var brokenWorld = new FavoriteWorld();
var brokenService = new PlayingFavoriteService(brokenWorld, Fake<IUserManager>.Of((m, a) => throw new InvalidOperationException("no users")), favSessionManager, favLog, favLogger, favClock);
await brokenService.StartAsync(CancellationToken.None);
var brokenSong = Guid.NewGuid();
var brokenPlay = new Playback(brokenWorld, listener, phone, brokenSong);
var threw = false;
try
{
    brokenWorld.MarkFavorite(listener, brokenSong, true);
    brokenPlay.Stop();
}
catch (Exception)
{
    threw = true;
}

await brokenService.StopAsync(CancellationToken.None);
Check("0.17.1 favorite: a lookup that fails: logged, the save goes on as Jellyfin made it", !threw && !brokenWorld.IsFavorite(listener, brokenSong) && brokenWorld.Saves.Last() == SaveReason.PlaybackFinished && favLogger.Lines.Any(l => l.Contains("could not look at a user data save", StringComparison.Ordinal)), string.Join(" | ", favLogger.Lines));

// Checking, after a Jellyfin upgrade.
favRetire.OnStartup(new Version(12, 5, 0), cfg);
var favChecking = S(favRetire, "playing-favorite").Mode == FixMode.Checking;
// A video whose copy is the session's own (LibraryManager keeps videos): Jellyfin 12.4 keeps it, which tells nothing.
var video = Guid.NewGuid();
var playVideo = new Playback(fav, listener, phone, video);
fav.MarkFavorite(listener, video, true, playVideo.Copy);
Saves();
playVideo.Progress(10);
playVideo.Stop();
Check("0.17.1 favorite check: set through the session's own copy (a kept video): kept, and no clean pass (not the situation)", favChecking && fav.IsFavorite(listener, video) && Saves() == "PlaybackProgress,PlaybackFinished" && S(favRetire, "playing-favorite").Clean == 0 && S(favRetire, "playing-favorite").Mode == FixMode.Checking);
var song10 = Guid.NewGuid();
var play10 = new Playback(fav, listener, phone, song10);
fav.MarkFavorite(listener, song10, true);
Saves();
play10.Progress(10);
var favBug = S(favRetire, "playing-favorite");
Check("0.17.1 favorite check: undone by the progress report: the bug, for the device playing it (on until the next upgrade), and put back",
    favBug.Mode == FixMode.Active && favBug.Reason!.Contains("on Pixel 8: the server's progress report undid a favourite set while the item played", StringComparison.Ordinal) && fav.IsFavorite(listener, song10) && Saves() == "PlaybackProgress,UpdateUserRating" && FavStepped() == 9, favBug.Reason);
play10.Stop();

// Checking again after the next upgrade: a video on two devices of the user, the favourite set through the TV's copy (the
// one LibraryManager keeps), the phone's loaded before Jellyfin replaced it. The TV's report keeping it is no clean pass
// (the save refreshed its copy: not the situation); the phone's undoing it is the bug, for the phone, and put back.
favRetire.OnStartup(new Version(12, 5, 1), cfg);
var video2 = Guid.NewGuid();
var favTv = FavSession(listener, "Living Room TV");
var onPhoneVideo = new Playback(fav, listener, phone, video2);
var onTvVideo = new Playback(fav, listener, favTv, video2);
fav.MarkFavorite(listener, video2, true, onTvVideo.Copy);
Saves();
onTvVideo.Progress(10);
var tvTellsNothing = S(favRetire, "playing-favorite") is { Mode: FixMode.Checking, Clean: 0 };
onPhoneVideo.Progress(10);
var phoneBug = S(favRetire, "playing-favorite");
Check("0.17.1 favorite check: a video on two devices, set through the TV's own copy: the TV's report is no clean pass; the phone's undoing it is the bug, for the phone, and put back",
    tvTellsNothing && phoneBug.Mode == FixMode.Active && phoneBug.Reason!.Contains("on Pixel 8: the server's progress report undid a favourite set", StringComparison.Ordinal) && fav.IsFavorite(listener, video2) && Saves() == "PlaybackProgress,PlaybackProgress,UpdateUserRating" && FavStepped() == 10,
    $"{tvTellsNothing} {phoneBug.Mode} {phoneBug.Reason}");
onPhoneVideo.Stop();
onTvVideo.Stop();
favSessions.Remove(favTv);

// A Jellyfin that reads the user data afresh for each report's save: a clean pass, once a choice, nothing done.
favRetire.OnStartup(new Version(12, 6, 0), cfg);
var song11 = Guid.NewGuid();
var play11 = new Playback(fav, listener, phone, song11) { Fresh = true };
fav.MarkFavorite(listener, song11, true);
Saves();
play11.Progress(10);
play11.Stop();
var favCleanState = S(favRetire, "playing-favorite");
Check("0.17.1 favorite check: a Jellyfin that keeps it: a clean pass from the device playing it, once for the choice, nothing saved", favCleanState.Mode == FixMode.Checking && favCleanState.Clean == 1 && fav.IsFavorite(listener, song11) && Saves() == "PlaybackProgress,PlaybackFinished" && FavStepped() == 10, $"{favCleanState.Mode} {favCleanState.Clean}");

// Watching, after clean passes from several devices on two days; then the bug: back on, and put back.
void CleanPass(string device)
{
    var session = FavSession(listener, device);
    var item = Guid.NewGuid();
    var p = new Playback(fav, listener, session, item) { Fresh = true };
    fav.MarkFavorite(listener, item, true);
    p.Progress(10);
    p.Stop();
    favSessions.Remove(session);
}

foreach (var device in new[] { "d1", "d2", "d3" })
{
    CleanPass(device);
}

favClock.Now += TimeSpan.FromDays(1);
CleanPass("d1");
var favWatched = S(favRetire, "playing-favorite").Mode == FixMode.Watching && FixRetirement.ModeOf("playing-favorite", cfg, favRetire) == FixMode.Watching;
var song12 = Guid.NewGuid();
var play12 = new Playback(fav, listener, phone, song12);
fav.MarkFavorite(listener, song12, true);
Saves();
play12.Progress(10);
var backOn = S(favRetire, "playing-favorite");
Check("0.17.1 favorite watch: watched after clean passes; then undone by a report: back on, and put back", favWatched && backOn.Mode == FixMode.Active && backOn.Reason!.Contains("came back", StringComparison.Ordinal) && fav.IsFavorite(listener, song12) && Saves() == "PlaybackProgress,UpdateUserRating" && FavStepped() == 11, $"{favWatched} {backOn.Mode} {backOn.Reason}");
play12.Stop();

// A report through a copy the choice didn't see (its session showed nothing as the choice was made): put back, and
// logged for its own device, not for the one the choice saw.
var song17 = Guid.NewGuid();
var favBedroom = FavSession(listener, "Bedroom TV");
var onPhone17 = new Playback(fav, listener, phone, song17);
var onTv17 = new Playback(fav, listener, favBedroom, song17);
favBedroom.FullNowPlayingItem = null;
fav.MarkFavorite(listener, song17, true);
favBedroom.FullNowPlayingItem = onTv17.Copy;
Saves();
onTv17.Progress(10);
Check("favorite: a report through a copy the choice didn't see: put back, logged for the device playing it",
    fav.IsFavorite(listener, song17) && Saves() == "PlaybackProgress,UpdateUserRating" && FavStepped() == 12 && favLogger.Lines[^1].Contains("on Bedroom TV", StringComparison.Ordinal),
    favLogger.Lines[^1]);
onTv17.Stop();
onPhone17.Stop(); // the phone's copy, loaded before the choice: its stop undoes it too, put back (13)
favSessions.Remove(favBedroom);

// Retired (a Jellyfin listed as having fixed it): left alone.
var favRetired = RetiredByJellyfin("playing-favorite", () => favClock.Now.UtcDateTime);
var song13 = Guid.NewGuid();
var play13 = new Playback(fav, listener, phone, song13);
fav.MarkFavorite(listener, song13, true);
Saves();
play13.Progress(10);
Check("0.17.1 favorite: retired: left alone", S(favRetired, "playing-favorite").Mode == FixMode.Retired && !fav.IsFavorite(listener, song13) && Saves() == "PlaybackProgress" && favService.Remembered == 0 && FavStepped() == 13);
play13.Stop();
await favService.StopAsync(CancellationToken.None);

// ---------------- Two copies of the plugin in one server
// Jellyfin 12.4 loads plugins only as it starts (its Restart starts it again in the same process). After an older version
// is installed over a newer one it loads both at the next start, each in a PluginLoadContext of its own: the newer one is
// marked superseded, its folder kept for that, then marked active again since nothing newer is enabled. Both copies'
// services, middleware and controllers are then in the one server. The copy Jellyfin's plugin manager gives for the id
// (the first loaded, which the settings API uses too) acts; the other stands aside. Here each copy is loaded in a context
// of its own the same way, sharing Jellyfin's and ASP.NET Core's assemblies, with Jellyfin's settings serializer as it is
// (which neither copy uses: the plugin keeps its settings file itself).
var notRunning = Fake<IPlugin>.Of((_, _) => null);
var anotherRunning = Fake<IPlugin>.Of((_, _) => null);
IPluginManager Manager(Func<IPlugin?> running) => Fake<IPluginManager>.Of((m, _) => m.Name == nameof(IPluginManager.GetPlugin)
    ? new LocalPlugin("/plugins/Web Client Fixes_0.22.2.1", true, new PluginManifest { Id = Plugin.PluginGuid, Name = Plugin.PluginName, Version = "0.22.2.1" }) { Instance = running() }
    : null);
var changing = Fake<IPluginManager>.Of((_, _) => throw new InvalidOperationException("Collection was modified"));
bool? IsCurrentIn(IPluginManager manager, IPlugin self) => Plugin.IsCurrentCopy(Plugin.RunningCopy(manager), self);
Check("copies: the copy Jellyfin runs is the one its plugin manager gives; can't tell with no plugin, no instance yet, or its list changing",
    IsCurrentIn(Manager(() => notRunning), notRunning) == true && IsCurrentIn(Manager(() => anotherRunning), notRunning) == false
    && IsCurrentIn(Fake<IPluginManager>.Of((_, _) => null), notRunning) is null && IsCurrentIn(Manager(() => null), notRunning) is null
    && Plugin.RunningCopy(changing) is null && IsCurrentIn(changing, notRunning) is null);
Check("copies: a plugin alone (no instance: these tests) never stands aside", !Plugin.StandsAside);

var copiesDir = Directory.CreateTempSubdirectory().FullName;
IApplicationPaths PathsIn(string root) => Fake<IApplicationPaths>.Of((m, _) => m.Name switch
{
    "get_PluginsPath" => Path.Combine(root, "plugins"),
    "get_PluginConfigurationsPath" => Path.Combine(root, "plugins", "configurations"),
    _ => null
});
// The settings file as Jellyfin keeps it, with one switch off (the defaults have every switch on).
string SettingsIn(string root)
{
    var file = Path.Combine(root, "plugins", "configurations", "Jellyfin.Plugin.WebClientFixes.xml");
    Directory.CreateDirectory(Path.GetDirectoryName(file)!);
    new JellyfinXmlSerializer().SerializeToFile(new PluginConfiguration { FixPauseKey = false }, file);
    return file;
}

var copyPaths = PathsIn(copiesDir);
var settingsFile = SettingsIn(copiesDir);
var settingsSaved = File.ReadAllText(settingsFile);
var copyServer = Fake<MediaBrowser.Controller.IServerApplicationHost>.Of((m, _) => m.Name == "get_ApplicationVersion" ? new Version(12, 4, 0) : null);

// The plugin's own registration puts each server fix's filter on its action (the tests above register them by hand).
var registered = new ServiceCollection();
new PluginServiceRegistrator().RegisterServices(registered, copyServer);
using (var registeredServices = registered.BuildServiceProvider())
{
    var onActions = string.Join(",", registeredServices.GetRequiredService<IOptions<MvcOptions>>().Value.Conventions.Select(c => c.GetType())
        .Where(t => t.Name.StartsWith("OnAction", StringComparison.Ordinal)).Select(t => t.GetGenericArguments()[0].Name).Order(StringComparer.Ordinal));
    Check("server fixes: the plugin's registration puts sessions-hardware's, library-add-scan's and late-stop's filters on their actions, and late-stop's check among Jellyfin's stop handlers", onActions == "LateStopFilter,LateStopFilter,LibraryAddScanFilter,SessionsHardwareFilter" && registered.Any(d => d.ServiceType == typeof(MediaBrowser.Controller.Events.IEventConsumer<MediaBrowser.Controller.Library.PlaybackStopEventArgs>) && d.ImplementationType == typeof(LateStopCheck)), onActions);
}
var jellyfinSerializer = new JellyfinXmlSerializer(); // one for the server, as Jellyfin has
Type In(System.Reflection.Assembly copy, Type type) => copy.GetType(type.FullName!, true)!;
object LoggerFor(Type category, List<string> lines) => Activator.CreateInstance(typeof(Lines<>).MakeGenericType(category), lines)!;
IPlugin NewPlugin(System.Reflection.Assembly copy, IApplicationPaths paths, IXmlSerializer serializer, IPluginManager manager, List<string> lines) =>
    (IPlugin)Activator.CreateInstance(In(copy, typeof(Plugin)), paths, serializer, manager, LoggerFor(In(copy, typeof(Plugin)), lines))!;
bool StandsAsideIn(System.Reflection.Assembly copy) => (bool)In(copy, typeof(Plugin)).GetProperty(nameof(Plugin.StandsAside))!.GetValue(null)!;
// The switches a copy's Plugin.Config has off, by name.
string OffIn(System.Reflection.Assembly copy)
{
    var config = In(copy, typeof(Plugin)).GetProperty(nameof(Plugin.Config))!.GetValue(null)!;
    return string.Join(",", config.GetType().GetProperties().Where(p => p.PropertyType == typeof(bool) && !(bool)p.GetValue(config)!).Select(p => p.Name));
}

var allSwitches = string.Join(",", typeof(PluginConfiguration).GetProperties().Where(p => p.PropertyType == typeof(bool)).Select(p => p.Name));
var pluginDll = typeof(Plugin).Assembly.Location;
var copyA = new PluginCopy("Web Client Fixes A").LoadPlugin(pluginDll);
var copyB = new PluginCopy("Web Client Fixes B").LoadPlugin(pluginDll);
var linesA = new List<string>();
var linesB = new List<string>();
IPlugin? runningCopy = null;
var copiesManager = Manager(() => runningCopy);
var pluginA = NewPlugin(copyA, copyPaths, jellyfinSerializer, copiesManager, linesA);
var pluginB = NewPlugin(copyB, copyPaths, jellyfinSerializer, copiesManager, linesB);
Check("copies: two copies loaded apart, as Jellyfin loads them", pluginA.GetType() != pluginB.GetType() && pluginA.GetType() != typeof(Plugin));
Check("copies: before Jellyfin has given either copy its instance, both act (as a plugin alone does) and look again later", !StandsAsideIn(copyA) && !StandsAsideIn(copyB) && linesA.Count == 0 && linesB.Count == 0);
runningCopy = pluginA;
var asideOnce = StandsAsideIn(copyB) && StandsAsideIn(copyB) && !StandsAsideIn(copyA);
// Both copies load for one start only: the start after deletes the older copy (seen live in 12.4). Dashboard › Plugins
// shows and uninstalls only the copy that runs (jellyfin-web's findBestPluginInfo keeps the first entry for an id, the
// server lists the older first): keeping the older version means deleting the newer copy's folder.
Check("copies: the copy Jellyfin runs acts, the other stands aside, and says so once, with both versions and its own folder", asideOnce && linesA.Count == 0 && linesB.Count == 1
    && linesB[0].StartsWith("Warning: Web Client Fixes " + pluginB.Version + " stands aside: Jellyfin runs Web Client Fixes 0.22.2.1 as well", StringComparison.Ordinal)
    && linesB[0].Contains("delete this copy's folder (" + Path.GetDirectoryName(pluginDll) + ")", StringComparison.Ordinal)
    && linesB[0].Contains("At its next start Jellyfin deletes the older copy and runs this one alone", StringComparison.Ordinal), string.Join(" | ", linesB));
CheckEqual("copies: the copy that acts reads the settings", OffIn(copyA), "FixPauseKey");
CheckEqual("copies: the copy that stands aside has every switch off, AutoRetire too", OffIn(copyB), allSwitches);
Check("copies: neither copy used Jellyfin's serializer; the file as it was", jellyfinSerializer.Uses == 0 && File.ReadAllText(settingsFile) == settingsSaved);
Check("copies: only the copy that acts offers its settings page (the dashboard lists every copy's)",
    ((MediaBrowser.Model.Plugins.IHasWebPages)pluginA).GetPages().Count() == 1 && !((MediaBrowser.Model.Plugins.IHasWebPages)pluginB).GetPages().Any());

// In one server, as Jellyfin registers them (each copy's PluginServiceRegistrator): B first, so its middleware is
// outermost and sees every request first. Only the plugins' own controllers, not the tests' copy's.
var copiesWeb = Directory.CreateTempSubdirectory().FullName;
File.WriteAllText(Path.Combine(copiesWeb, "index.html"), Page);
Func<System.Reflection.MethodInfo, object?[]?, object?> Subscriptions(Dictionary<string, int> heard) => (m, _) =>
{
    if (m.Name.StartsWith("add_", StringComparison.Ordinal))
    {
        lock (heard)
        {
            heard[m.Name[4..]] = heard.GetValueOrDefault(m.Name[4..]) + 1;
        }
    }

    return null;
};
string Heard(Dictionary<string, int> heard) => string.Join(",", heard.OrderBy(h => h.Key, StringComparer.Ordinal).Select(h => h.Key + ":" + h.Value));
Task<(WebApplication App, string Url)> CopiesHost(IApplicationPaths paths, Dictionary<string, int> heard, params System.Reflection.Assembly[] copies) => TestHost(
    services =>
    {
        services.AddResponseCompression();
        services.AddSingleton(paths);
        services.AddSingleton(copyServer);
        services.AddSingleton(Fake<ISessionManager>.Of(Subscriptions(heard)));
        services.AddSingleton(Fake<IUserDataManager>.Of(Subscriptions(heard)));
        services.AddSingleton(Fake<IUserManager>.Of((_, _) => null));
        foreach (var copy in copies)
        {
            ((MediaBrowser.Controller.Plugins.IPluginServiceRegistrator)Activator.CreateInstance(In(copy, typeof(PluginServiceRegistrator)))!).RegisterServices(services, copyServer);
        }

        services.AddControllers().ConfigureApplicationPartManager(parts =>
        {
            parts.ApplicationParts.Clear();
            foreach (var copy in copies)
            {
                parts.ApplicationParts.Add(new Microsoft.AspNetCore.Mvc.ApplicationParts.AssemblyPart(copy));
            }
        });
    },
    host =>
    {
        host.UseResponseCompression();
        host.UseDefaultFiles(new DefaultFilesOptions { FileProvider = new PhysicalFileProvider(copiesWeb), RequestPath = "/web" });
        host.UseStaticFiles(new StaticFileOptions { FileProvider = new PhysicalFileProvider(copiesWeb), RequestPath = "/web" });
        host.MapControllers();
    });
using (var copiesHttp = new HttpClient(new HttpClientHandler { AutomaticDecompression = DecompressionMethods.All }))
{
    var heardBoth = new Dictionary<string, int>();
    var (bothApp, bothBase) = await CopiesHost(copyPaths, heardBoth, copyB, copyA);
    var bothPage = await copiesHttp.GetAsync(bothBase + "/web/index.html");
    var bothBody = await bothPage.Content.ReadAsStringAsync();
    Check("copies: the page has one script tag, the acting copy's, with its switches (pause-key off)",
        System.Text.RegularExpressions.Regex.Matches(bothBody, "WebClientFixes/fixes\\.js").Count == 1 && bothBody.Contains(" data-f=\"" + string.Join(",", AllIds.Split(',').Where(id => id != "pause-key")) + "\"></script>", StringComparison.Ordinal)
        && bothPage.Headers.ETag?.Tag.StartsWith("\"wcf-", StringComparison.Ordinal) == true, bothBody);
    var bothScript = await copiesHttp.GetAsync(bothBase + "/WebClientFixes/fixes.js?v=1");
    Check("copies: fixes.js answers (both copies' routes, the one standing aside left out: not ambiguous)", bothScript.StatusCode == HttpStatusCode.OK && (await bothScript.Content.ReadAsStringAsync()).Contains("__webClientFixes", StringComparison.Ordinal), bothScript.StatusCode.ToString());
    CheckEqual("copies: only the acting copy's services listen (Android sign-ins, playing-favorite)", Heard(heardBoth), "SessionActivity:1,SessionStarted:1,UserDataSaved:1");
    // Jellyfin's API docs (Swashbuckle) refuse a method and path described twice: only the acting copy's are described.
    var described = bothApp.Services.GetRequiredService<Microsoft.AspNetCore.Mvc.ApiExplorer.IApiDescriptionGroupCollectionProvider>().ApiDescriptionGroups.Items
        .SelectMany(g => g.Items).Select(d => d.HttpMethod + " " + d.RelativePath).Where(d => d.Contains("WebClientFixes/", StringComparison.Ordinal)).ToList();
    Check("copies: the API description has each of the plugin's routes once (the copy standing aside left out)",
        described.Count > 0 && described.Count == described.Distinct().Count() && described.Contains("GET WebClientFixes/fixes.js"), string.Join(" | ", described));
    Check("copies: the acting copy's retirement started (retirement.json written)", File.Exists(Path.Combine(copiesDir, "plugins", "configurations", "WebClientFixes", "retirement.json")));
    await bothApp.StopAsync();
    Check("copies: the settings file as it was after the server ran with both", File.ReadAllText(settingsFile) == settingsSaved && OffIn(copyA) == "FixPauseKey" && jellyfinSerializer.Uses == 0);

    // The copy that stands aside alone in a server (its own folders): nothing it does shows.
    var asideDir = Directory.CreateTempSubdirectory().FullName;
    var heardAside = new Dictionary<string, int>();
    var (asideApp, asideBase) = await CopiesHost(PathsIn(asideDir), heardAside, copyB);
    var asidePage = await copiesHttp.GetAsync(asideBase + "/web/index.html");
    Check("copies: standing aside, the page goes out as Jellyfin's", await asidePage.Content.ReadAsStringAsync() == Page && asidePage.Headers.ETag?.Tag.StartsWith("\"wcf-", StringComparison.Ordinal) != true);
    var asideScript = await copiesHttp.GetAsync(asideBase + "/WebClientFixes/fixes.js?v=1");
    Check("copies: standing aside, its controller is left out", asideScript.StatusCode == HttpStatusCode.NotFound, asideScript.StatusCode.ToString());
    await asideApp.StopAsync();
    Check("copies: standing aside, its services listen to nothing and write nothing", heardAside.Count == 0 && Directory.GetFileSystemEntries(asideDir, "*", SearchOption.AllDirectories).Length == 0, Heard(heardAside));
}

// What keeping the file itself avoids: Jellyfin's serializer keeps one XmlSerializer per type name, so with the acting copy's
// made first the other copy's read would fail, and the defaults it then saved would empty the file. Once the acting copy is
// uninstalled while the server runs, the other answers Jellyfin's settings API: it has the file's settings, and saves new
// ones with its own serializer.
var asideSettings = In(copyB, typeof(Plugin)).GetProperty(nameof(Plugin.Configuration))!.GetValue(pluginB)!;
var asideChanged = Activator.CreateInstance(asideSettings.GetType())!;
foreach (var name in new[] { nameof(PluginConfiguration.FixPauseKey), nameof(PluginConfiguration.FixStalePlayer) })
{
    asideChanged.GetType().GetProperty(name)!.SetValue(asideChanged, false);
}

((IHasPluginConfiguration)pluginB).UpdateConfiguration((MediaBrowser.Model.Plugins.BasePluginConfiguration)asideChanged);
var asideSaved = (PluginConfiguration?)null;
using (var saved = File.OpenRead(settingsFile))
{
    asideSaved = new System.Xml.Serialization.XmlSerializer(typeof(PluginConfiguration)).Deserialize(saved) as PluginConfiguration;
}

Check("copies: the copy that stood aside has the file's settings, and saves new ones the file then has, without Jellyfin's serializer",
    !(bool)asideSettings.GetType().GetProperty(nameof(PluginConfiguration.FixPauseKey))!.GetValue(asideSettings)!
    && asideSaved is { FixPauseKey: false, FixStalePlayer: false, FixNowPlayingStop: true } && jellyfinSerializer.Uses == 0);

// A copy that acts, with a settings file it can't read (another program holding it, or broken): the defaults, logged once,
// the file left as it is and read again a minute later; no file yet: the defaults, nothing written. Jellyfin's serializer
// failing changes nothing.
var copyC = new PluginCopy("Web Client Fixes C").LoadPlugin(pluginDll);
var linesC = new List<string>();
IPlugin? runningC = null;
var brokenSerializer = new JellyfinXmlSerializer { Broken = true };
IPlugin NewC(string root) => runningC = NewPlugin(copyC, PathsIn(root), brokenSerializer, Manager(() => runningC), linesC);
var readableDir = Directory.CreateTempSubdirectory().FullName;
var readableFile = SettingsIn(readableDir);
NewC(readableDir);
Check("copies: Jellyfin's serializer failing: the file read all the same, nothing logged", OffIn(copyC) == "FixPauseKey" && linesC.Count == 0, string.Join(" | ", linesC));

var unreadableDir = Directory.CreateTempSubdirectory().FullName;
var unreadableFile = SettingsIn(unreadableDir);
File.WriteAllText(unreadableFile, "<PluginConfiguration><FixPauseKey>");
var pluginC = NewC(unreadableDir);
var offC = new[] { OffIn(copyC), OffIn(copyC), OffIn(copyC) };
Check("copies: a settings file that can't be read: the defaults, logged once, the file as it was",
    offC.All(o => o.Length == 0) && linesC.Count == 1 && linesC[0].StartsWith("Error: Web Client Fixes couldn't read its settings file", StringComparison.Ordinal)
    && File.ReadAllText(unreadableFile) == "<PluginConfiguration><FixPauseKey>", string.Join(",", offC) + " " + string.Join(" | ", linesC));
File.Copy(readableFile, unreadableFile, true);
var beforeMinute = OffIn(copyC);
var unreadAt = In(copyC, typeof(Plugin)).GetField("_unreadAt", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)!;
unreadAt.SetValue(pluginC, (long)unreadAt.GetValue(pluginC)! - 61_000); // a minute later
Check("copies: ...read again a minute later, once it can be: its settings, and said so",
    beforeMinute.Length == 0 && OffIn(copyC) == "FixPauseKey" && linesC.Count == 2 && linesC[1].StartsWith("Information: Web Client Fixes read its settings file at last", StringComparison.Ordinal),
    beforeMinute + " " + string.Join(" | ", linesC));

File.WriteAllText(unreadableFile, "garbage");
linesC.Clear();
pluginC = NewC(unreadableDir);
var savedC = Activator.CreateInstance(In(copyC, typeof(PluginConfiguration)))!;
savedC.GetType().GetProperty(nameof(PluginConfiguration.FixStalePlayer))!.SetValue(savedC, false);
((IHasPluginConfiguration)pluginC).UpdateConfiguration((MediaBrowser.Model.Plugins.BasePluginConfiguration)savedC);
Check("copies: ...settings saved meanwhile replace the file and are kept (the file not read again)", (long)unreadAt.GetValue(pluginC)! == 0 && OffIn(copyC) == "FixStalePlayer" && File.ReadAllText(unreadableFile).Contains("<FixStalePlayer>false</FixStalePlayer>", StringComparison.Ordinal) && linesC.Count == 1,
    OffIn(copyC) + " " + string.Join(" | ", linesC));

var noFileDir = Directory.CreateTempSubdirectory().FullName;
linesC.Clear();
NewC(noFileDir);
Check("copies: no settings file yet: the defaults, nothing logged or written", OffIn(copyC).Length == 0 && linesC.Count == 0 && Directory.GetFileSystemEntries(noFileDir, "*", SearchOption.AllDirectories).Length == 0,
    OffIn(copyC) + " " + string.Join(" | ", linesC));

Console.WriteLine($"\n{pass} passed, {fail} failed");
return fail == 0 ? 0 : 1;

sealed class CountingLogger : ILogger
{
    private int _count;

    public int Count => _count;

    public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

    public bool IsEnabled(LogLevel logLevel) => true;

    public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) => Interlocked.Increment(ref _count);
}

sealed class ListLogger : ILogger<FixLog>, ILogger<FixRetirement>, ILogger<PlayingFavoriteService>
{
    public List<string> Lines { get; } = new();

    public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

    public bool IsEnabled(LogLevel logLevel) => true;

    public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) => Lines.Add(formatter(state, exception));
}

// 0.15: stands for a plugin wrapping index.html the way Web Client Fixes does (DogEar, Home Load Probe), outside it: on a
// request marked X-Outer it takes off what the device asked for, so Web Client Fixes sees none of it.
sealed class StripsLikeAnOuterPlugin : IStartupFilter
{
    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
    {
        app.Use(async (context, inner) =>
        {
            if (context.Request.Headers.ContainsKey("X-Outer"))
            {
                context.Request.Headers.Remove("Accept-Encoding");
                context.Request.Headers.Remove("If-None-Match");
                context.Request.Headers.Remove("If-Modified-Since");
            }

            await inner();
        });
        next(app);
    };
}

// 0.17: the parental-refusal test's clock (its server counts a device's refusals once a minute).
sealed class ManualClock : TimeProvider
{
    public DateTimeOffset Now { get; set; } = new(2026, 12, 4, 20, 0, 0, TimeSpan.Zero);

    public override DateTimeOffset GetUtcNow() => Now;
}

// 0.17: the Jellyfin of the parental-refusal test: its users, whether requests come from outside the network, and how
// many times the plugin looked a user up.
sealed class ParentalWorld
{
    private int _lookups;

    public Dictionary<Guid, JfUser> Users { get; } = new();

    public bool Remote { get; set; }

    public int Lookups => _lookups;

    public JfUser? Lookup(Guid id)
    {
        Interlocked.Increment(ref _lookups);
        return Users.GetValueOrDefault(id);
    }
}

// A fake of one of Jellyfin's interfaces: each call answered by a function of the method and its arguments.
class Fake<T> : System.Reflection.DispatchProxy
    where T : class
{
    private Func<System.Reflection.MethodInfo, object?[]?, object?> _answer = (_, _) => null;

    public static T Of(Func<System.Reflection.MethodInfo, object?[]?, object?> answer)
    {
        var proxy = Create<T, Fake<T>>();
        ((Fake<T>)(object)proxy)._answer = answer;
        return proxy;
    }

    protected override object? Invoke(System.Reflection.MethodInfo? targetMethod, object?[]? args) => _answer(targetMethod!, args);
}

// Jellyfin's sign-in as its claims come out (the user, administrator or not, the device), from the test's headers.
// sessions-hardware's test world: the sessions SessionManager holds, and the waits a test sets the listing to.
public sealed class HwWorld
{
    public List<SessionInfo> Sessions { get; } = new();

    public TaskCompletionSource Cleared { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public TaskCompletionSource Release { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public TaskCompletionSource Slowed { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public TaskCompletionSource Proceed { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
}

// As Jellyfin 12.4's SessionController.GetSessions with SessionManager.GetSessions (2161-2170) and ToSessionInfoDto: a
// user who isn't an administrator gets their own sessions, their live TranscodingInfo set to none first (fixed: a
// Jellyfin that leaves it), in DTOs holding the same objects. Named as Jellyfin's, which the filter's convention (Web/OnAction.cs) goes by.
public sealed class SessionController : ControllerBase
{
    private readonly HwWorld _world;

    public SessionController(HwWorld world) => _world = world;

    [HttpGet("Sessions")]
    public async Task<ActionResult<IReadOnlyList<MediaBrowser.Model.Dto.SessionInfoDto>>> GetSessions()
    {
        var listed = Listed();
        if (Request.Query.ContainsKey("hold"))
        {
            _world.Cleared.TrySetResult();
            await _world.Release.Task;
        }

        return Ok(listed);
    }

    [HttpGet("Sessions/Playing")]
    public ActionResult<IReadOnlyList<MediaBrowser.Model.Dto.SessionInfoDto>> GetPlaying() => Ok(Listed());

    private List<MediaBrowser.Model.Dto.SessionInfoDto> Listed()
    {
        var user = Guid.Parse(User.FindFirstValue("Jellyfin-UserId")!);
        var admin = User.IsInRole("Administrator");
        var others = Request.Query.ContainsKey("others"); // a user with EnableRemoteControlOfOtherUsers, listing with controllableByUserId
        var listed = _world.Sessions.Where(s => admin || others || s.UserId.Equals(user)).ToList();
        if (!admin && !Request.Query.ContainsKey("fixed"))
        {
            foreach (var t in listed.Select(s => s.TranscodingInfo).OfType<TranscodingInfo>())
            {
                t.HardwareAccelerationType = HwAccel.none;
            }
        }

        return listed.Select(s => new MediaBrowser.Model.Dto.SessionInfoDto { Id = s.Id, DeviceName = s.DeviceName, TranscodingInfo = s.TranscodingInfo }).ToList();
    }
}

// slow: the answer waits before it is written (a slow client), until the test lets it go.
sealed class HwSlowAnswer : Microsoft.AspNetCore.Mvc.Filters.IAsyncResultFilter
{
    private readonly HwWorld _world;

    public HwSlowAnswer(HwWorld world) => _world = world;

    public async Task OnResultExecutionAsync(Microsoft.AspNetCore.Mvc.Filters.ResultExecutingContext context, Microsoft.AspNetCore.Mvc.Filters.ResultExecutionDelegate next)
    {
        if (context.HttpContext.Request.Query.ContainsKey("slow"))
        {
            _world.Slowed.TrySetResult();
            await _world.Proceed.Task;
        }

        await next();
    }
}

sealed class TestSignIn : AuthenticationHandler<AuthenticationSchemeOptions>
{
    public TestSignIn(IOptionsMonitor<AuthenticationSchemeOptions> options, ILoggerFactory logger, UrlEncoder encoder)
        : base(options, logger, encoder)
    {
    }

    protected override Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        var user = Request.Headers["X-Test-User"].ToString();
        if (user.Length == 0)
        {
            return Task.FromResult(AuthenticateResult.NoResult());
        }

        var device = Request.Headers["X-Test-Device"].ToString();
        var claims = new[]
        {
            new Claim(ClaimTypes.Name, user),
            new Claim("Jellyfin-UserId", user),
            new Claim(ClaimTypes.Role, Request.Headers.ContainsKey("X-Test-Admin") ? "Administrator" : "User"),
            new Claim("Jellyfin-DeviceId", "id-" + device),
            new Claim("Jellyfin-Device", device),
            new Claim("Jellyfin-Client", Request.Headers["X-Test-Client"] is { Count: > 0 } client ? client.ToString() : "Jellyfin Web")
        };
        return Task.FromResult(AuthenticateResult.Success(new AuthenticationTicket(new ClaimsPrincipal(new ClaimsIdentity(claims, Scheme.Name)), Scheme.Name)));
    }
}

// As Jellyfin's DefaultAuthorizationRequirement: the schedule looked at unless ValidateParentalSchedule is false.
sealed class ScheduleRequirement : IAuthorizationRequirement
{
    public bool ValidateParentalSchedule { get; init; } = true;
}

// As Jellyfin's DefaultAuthorizationHandler decides: refused from outside the network without remote access, then
// administrators pass, then refused outside the access schedule. It reads the users itself: only the plugin's lookups count.
sealed class ScheduleAuthorization : AuthorizationHandler<ScheduleRequirement>
{
    private readonly ParentalWorld _world;

    public ScheduleAuthorization(ParentalWorld world) => _world = world;

    protected override Task HandleRequirementAsync(AuthorizationHandlerContext context, ScheduleRequirement requirement)
    {
        if (Guid.TryParse(context.User.FindFirst("Jellyfin-UserId")?.Value, out var id) && _world.Users.TryGetValue(id, out var user))
        {
            if (_world.Remote && !user.HasPermission(PermissionKind.EnableRemoteAccess))
            {
                context.Fail();
            }
            else if (context.User.IsInRole("Administrator") || !requirement.ValidateParentalSchedule || user.IsParentalScheduleAllowed())
            {
                context.Succeed(requirement);
            }
            else
            {
                context.Fail();
            }
        }

        return Task.CompletedTask;
    }
}

// 0.17.1: playing-favorite's Jellyfin: user data as UserDataManager 12.4 keeps it. The database holds each user's data per
// item; each copy of an item (BaseItem) holds the user data it was loaded with (Jellyfin: BaseItem.UserData), refreshed
// only by a save through that copy; GetUserData reads the copy; SaveUserData writes every field, refreshes the copy and
// raises UserDataSaved on the saving thread. MaxDepth: how deep saves nested (a save from inside a save's event is 2).
sealed class FavoriteWorld : IUserDataManager
{
    private readonly Dictionary<(Guid User, Guid Item), UserItemData> _db = new();
    private readonly Dictionary<BaseItem, Dictionary<Guid, UserItemData>> _copies = new(ReferenceEqualityComparer.Instance);
    private int _depth;

    public event EventHandler<UserDataSaveEventArgs>? UserDataSaved;

    public List<SaveReason> Saves { get; } = new();

    public int MaxDepth { get; private set; }

    public bool IsFavorite(JfUser user, Guid item) => _db.TryGetValue((user.Id, item), out var d) && d.IsFavorite;

    // A copy of the item as LibraryManager loads a song: with the user data the database has now.
    public BaseItem Load(Guid id)
    {
        var copy = new MediaBrowser.Controller.Entities.Audio.Audio { Id = id };
        Refresh(copy);
        return copy;
    }

    // The favourite button (MarkFavorite), through a copy of its own unless given the one to use.
    public void MarkFavorite(JfUser user, Guid item, bool favorite, BaseItem? through = null)
    {
        var copy = through ?? Load(item);
        var data = GetUserData(user, copy)!;
        data.IsFavorite = favorite;
        SaveUserData(user, copy, data, SaveReason.UpdateUserRating, CancellationToken.None);
    }

    // A like (UpdateUserItemRating): the same reason, the favourite as the copy has it.
    public void Like(JfUser user, Guid item)
    {
        var copy = Load(item);
        var data = GetUserData(user, copy)!;
        data.Likes = true;
        SaveUserData(user, copy, data, SaveReason.UpdateUserRating, CancellationToken.None);
    }

    public UserItemData? GetUserData(JfUser user, BaseItem item) =>
        _copies.TryGetValue(item, out var rows) && rows.TryGetValue(user.Id, out var d) ? Copy(d) : new UserItemData { Key = item.Id.ToString("N") };

    public void SaveUserData(JfUser user, BaseItem item, UserItemData userData, SaveReason reason, CancellationToken cancellationToken)
    {
        Saves.Add(reason);
        MaxDepth = Math.Max(MaxDepth, ++_depth);
        try
        {
            _db[(user.Id, item.Id)] = Copy(userData);
            Refresh(item);
            UserDataSaved?.Invoke(this, new UserDataSaveEventArgs { UserId = user.Id, Item = item, UserData = userData, SaveReason = reason, Keys = new List<string> { userData.Key } });
        }
        finally
        {
            _depth--;
        }
    }

    public void SaveUserData(JfUser user, BaseItem item, UpdateUserItemDataDto userDataDto, SaveReason reason) => throw new NotSupportedException();

    public UserItemDataDto? GetUserDataDto(BaseItem item, JfUser user) => throw new NotSupportedException();

    public Dictionary<Guid, UserItemData> GetUserDataBatch(IReadOnlyList<BaseItem> items, JfUser user) => throw new NotSupportedException();

    public VersionResumeData? GetResumeUserData(JfUser user, BaseItem item) => null;

    public IReadOnlyDictionary<Guid, VersionResumeData> GetResumeUserDataBatch(IReadOnlyList<BaseItem> items, JfUser user) => new Dictionary<Guid, VersionResumeData>();

    public UserItemDataDto? GetUserDataDto(BaseItem item, BaseItemDto? itemDto, JfUser user, DtoOptions options) => throw new NotSupportedException();

    public bool UpdatePlayState(BaseItem item, UserItemData data, long? reportedPositionTicks) => throw new NotSupportedException();

    public void ResetPlaybackStreamSelections(JfUser user, BaseItem item) => throw new NotSupportedException();

    private void Refresh(BaseItem item) => _copies[item] = _db.Where(p => p.Key.Item == item.Id).ToDictionary(p => p.Key.User, p => Copy(p.Value));

    private static UserItemData Copy(UserItemData d) => new()
    {
        Key = d.Key, IsFavorite = d.IsFavorite, Likes = d.Likes, PlaybackPositionTicks = d.PlaybackPositionTicks, PlayCount = d.PlayCount,
        Played = d.Played, LastPlayedDate = d.LastPlayedDate, AudioStreamIndex = d.AudioStreamIndex, SubtitleStreamIndex = d.SubtitleStreamIndex
    };
}

// 0.17.1: a playback as SessionManager 12.4 runs it: the session's own copy of the item (FullNowPlayingItem), loaded as it
// starts, read for each report's save and saved through. Fresh: a Jellyfin that reads the user data afresh instead.
sealed class Playback
{
    private readonly FavoriteWorld _world;
    private readonly JfUser _user;
    private readonly SessionInfo _session;

    public Playback(FavoriteWorld world, JfUser user, SessionInfo session, Guid item)
    {
        _world = world;
        _user = user;
        _session = session;
        Copy = world.Load(item);
        session.FullNowPlayingItem = Copy;
        Save(SaveReason.PlaybackStart, d => d.PlayCount++);
    }

    public BaseItem Copy { get; }

    public bool Fresh { get; init; }

    public void Progress(long ticks) => Save(SaveReason.PlaybackProgress, d => d.PlaybackPositionTicks = ticks);

    // RemoveNowPlayingItem comes before the stop's save.
    public void Stop()
    {
        _session.FullNowPlayingItem = null;
        Save(SaveReason.PlaybackFinished, d => d.PlaybackPositionTicks = 0);
    }

    private void Save(SaveReason reason, Action<UserItemData> change)
    {
        var data = _world.GetUserData(_user, Fresh ? _world.Load(Copy.Id) : Copy)!;
        change(data);
        _world.SaveUserData(_user, Copy, data, reason, CancellationToken.None);
    }
}

// Two copies: a copy of the plugin loaded in a context of its own, as Jellyfin's PluginLoadContext loads each plugin folder:
// the plugin's assembly its own, Jellyfin's and ASP.NET Core's shared with the server.
sealed class PluginCopy : System.Runtime.Loader.AssemblyLoadContext
{
    private System.Reflection.Assembly? _own;

    public PluginCopy(string name)
        : base(name)
    {
    }

    public System.Reflection.Assembly LoadPlugin(string path) => _own = LoadFromAssemblyPath(path);

    protected override System.Reflection.Assembly? Load(System.Reflection.AssemblyName name) => name.Name == _own?.GetName().Name ? _own : null;
}

// Two copies: Jellyfin's settings serializer as 12.4 has it (MyXmlSerializer): one for the server, an XmlSerializer per type
// name, made at its first use; a file opened with FileMode.Create, so emptied, before it is written. Broken: every read
// and write fails before it opens the file (a file Jellyfin can't open). Uses: the files it was asked to read or write.
sealed class JellyfinXmlSerializer : IXmlSerializer
{
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, System.Xml.Serialization.XmlSerializer> _serializers = new();
    private int _uses;

    public bool Broken { get; init; }

    public int Uses => _uses;

    public object? DeserializeFromStream(Type type, Stream stream)
    {
        ThrowIfBroken();
        using var reader = System.Xml.XmlReader.Create(stream);
        return For(type).Deserialize(reader);
    }

    public void SerializeToStream(object obj, Stream stream)
    {
        ThrowIfBroken();
        using var writer = new StreamWriter(stream, null, -1, true);
        using var xml = new System.Xml.XmlTextWriter(writer) { Formatting = System.Xml.Formatting.Indented };
        For(obj.GetType()).Serialize(xml, obj);
    }

    public void SerializeToFile(object obj, string file)
    {
        Interlocked.Increment(ref _uses);
        ThrowIfBroken();
        using var stream = new FileStream(file, FileMode.Create, FileAccess.Write);
        SerializeToStream(obj, stream);
    }

    public object? DeserializeFromFile(Type type, string file)
    {
        Interlocked.Increment(ref _uses);
        ThrowIfBroken();
        using var stream = File.OpenRead(file);
        return DeserializeFromStream(type, stream);
    }

    public object? DeserializeFromBytes(Type type, byte[] buffer)
    {
        using var stream = new MemoryStream(buffer, false);
        return DeserializeFromStream(type, stream);
    }

    private System.Xml.Serialization.XmlSerializer For(Type type) => _serializers.GetOrAdd(type.FullName!, _ => new System.Xml.Serialization.XmlSerializer(type));

    private void ThrowIfBroken()
    {
        if (Broken)
        {
            throw new IOException("The process cannot access the file because it is being used by another process.");
        }
    }
}

// Two copies: a logger for any category, another copy's types too: each line as "Level: message", into a list it shares.
sealed class Lines<T> : ILogger<T>
{
    private readonly List<string> _lines;

    public Lines(List<string> lines) => _lines = lines;

    public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

    public bool IsEnabled(LogLevel logLevel) => true;

    public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
    {
        lock (_lines)
        {
            _lines.Add(logLevel + ": " + formatter(state, exception));
        }
    }
}

// library-add-scan's test world: the libraries (each a name and its folders), the folder items with the children a
// scan gave them, a folder on disk for each, the scan's runs, and the scans queued.
public sealed class LibWorld
{
    private readonly string _disk = Directory.CreateTempSubdirectory().FullName;
    private readonly Dictionary<string, string[]> _libraries = new();
    private readonly Dictionary<string, Folder> _folders = new();
    private readonly HashSet<Guid> _reached = new();
    private DateTime _ended = new(2026, 12, 1, 0, 0, 0, DateTimeKind.Utc);
    private DateTime _started;

    public event EventHandler<MediaBrowser.Model.Tasks.TaskCompletionEventArgs>? Completed;

    public MediaBrowser.Model.Tasks.IScheduledTaskWorker? Worker { get; set; }

    public bool Running { get; private set; }

    public double? Progress { get; private set; }

    public MediaBrowser.Model.Tasks.TaskResult? Last { get; private set; }

    public int Queued { get; private set; }

    // The last scan queued found a scan running: left in Jellyfin's queue.
    public bool QueuedWhileRunning { get; private set; }

    // GetVirtualFolders throws; FindByPath throws for these libraries' folders.
    public bool LibrariesFail { get; set; }

    public HashSet<string> Throwing { get; } = new();

    // The run ends at the next look at IsScanRunning, after answering it, and Jellyfin's queued scan starts.
    public bool EndOnScanRead { get; set; }

    // The run ends at that look at the libraries from now (1: the next), after answering it.
    public int EndOnLibrariesRead { get; set; }

    // The library's folder on disk: holding a file, nothing, or only what Jellyfin ignores (junk).
    public void Disk(string name, bool empty, bool junk = false)
    {
        Directory.CreateDirectory(PathOf(name));
        if (junk)
        {
            Directory.CreateDirectory(Path.Combine(PathOf(name), "@eaDir"));
            File.WriteAllText(Path.Combine(PathOf(name), ".DS_Store"), string.Empty);
        }
        else if (!empty)
        {
            File.WriteAllText(Path.Combine(PathOf(name), "film.mkv"), string.Empty);
        }
    }

    // As AddVirtualFolder: the library under a name of its own (a number after a name taken), on its own folder or on
    // another library's, and its folder item (ValidateTopLibraryFolders), nothing in a new one.
    public void Add(string name, string? shares = null)
    {
        var taken = name;
        for (var n = 2; _libraries.ContainsKey(taken); n++)
        {
            taken = name + n;
        }

        var path = PathOf(shares ?? name);
        _libraries[taken] = new[] { path };
        if (!_folders.ContainsKey(path))
        {
            _folders[path] = new Folder { Id = Guid.NewGuid(), Path = path };
        }
    }

    public List<MediaBrowser.Model.Entities.VirtualFolderInfo> Libraries()
    {
        if (LibrariesFail)
        {
            throw new IOException("a library's folder went away");
        }

        var libraries = _libraries.Select(l => new MediaBrowser.Model.Entities.VirtualFolderInfo { Name = l.Key, Locations = l.Value }).ToList();
        if (EndOnLibrariesRead > 0 && --EndOnLibrariesRead == 0)
        {
            End();
        }

        return libraries;
    }

    public Folder? FolderAt(string path) => Throwing.Any(n => PathOf(n) == path) ? throw new IOException("the disk went away") : _folders.GetValueOrDefault(path);

    public int Children(Guid folder) => _reached.Contains(folder) ? 3 : 0;

    public bool ScanRunning()
    {
        var running = Running;
        if (EndOnScanRead)
        {
            EndOnScanRead = false;
            End();
            Start(0);
        }

        return running;
    }

    // The run going reached the library's folder.
    public void Reach(string name) => _reached.Add(_folders[PathOf(name)].Id);

    public object? Queue()
    {
        Queued++;
        QueuedWhileRunning = Running;
        return null;
    }

    public void Start(double progress)
    {
        Running = true;
        Progress = progress;
        _started = DateTime.UtcNow;
    }

    // As ScheduledTaskWorker: idle, its result, then TaskManager's TaskCompleted, then a scan it had queued
    // (jellyfinQueued).
    public void End(MediaBrowser.Model.Tasks.TaskCompletionStatus status = MediaBrowser.Model.Tasks.TaskCompletionStatus.Completed, bool jellyfinQueued = false)
    {
        EndSilently(status);
        if (Worker is { } worker && Last is { } last)
        {
            Completed?.Invoke(worker, new MediaBrowser.Model.Tasks.TaskCompletionEventArgs(worker, last));
        }

        if (jellyfinQueued)
        {
            Start(0);
        }
    }

    // A run that ends without TaskCompleted (its history file couldn't be written: ScheduledTaskWorker.cs 524).
    public void EndSilently(MediaBrowser.Model.Tasks.TaskCompletionStatus status = MediaBrowser.Model.Tasks.TaskCompletionStatus.Completed)
    {
        Running = false;
        Progress = null;
        _ended = _ended.AddMinutes(1);
        Last = new MediaBrowser.Model.Tasks.TaskResult { StartTimeUtc = _started, EndTimeUtc = _ended, Status = status, Key = "RefreshLibrary" };
    }

    private string PathOf(string name) => Path.Combine(_disk, name);
}

// As Jellyfin 12.4's LibraryStructureController.AddVirtualFolder with LibraryManager.StartScanInBackground (3939-3949):
// refreshLibrary=true while a scan runs drops the scan; while idle, Jellyfin's own starts. Named as Jellyfin's, which
// the filter's convention goes by. AddMediaPath stands for another action of the controller, adding the same way.
public sealed class LibraryStructureController : ControllerBase
{
    private readonly LibWorld _world;

    public LibraryStructureController(LibWorld world) => _world = world;

    [HttpPost("Library/VirtualFolders")]
    [LibAnswersFirst]
    public ActionResult AddVirtualFolder([FromQuery] string name, [FromQuery] bool refreshLibrary = false, [FromQuery] string? shares = null)
    {
        if (Request.Query.ContainsKey("fail"))
        {
            throw new InvalidOperationException("A library's folder could not be made");
        }

        _world.Add(name, shares);
        if (Request.Query.ContainsKey("rerun"))
        {
            _world.End();
            _world.Start(10);
        }

        if (refreshLibrary && !_world.Running)
        {
            _world.Start(0);
        }

        return NoContent();
    }

    [HttpPost("Library/VirtualFolders/Paths")]
    public ActionResult AddMediaPath([FromQuery] string name, [FromQuery] bool refreshLibrary = false)
    {
        _world.Add(name);
        return NoContent();
    }
}

// short: a filter of the action's own, run inside the fix's (Order 1), answers instead of the action.
sealed class LibAnswersFirst : Microsoft.AspNetCore.Mvc.Filters.ActionFilterAttribute
{
    public LibAnswersFirst() => Order = 1;

    public override void OnActionExecuting(Microsoft.AspNetCore.Mvc.Filters.ActionExecutingContext context)
    {
        if (context.HttpContext.Request.Query.ContainsKey("short"))
        {
            context.Result = new StatusCodeResult(StatusCodes.Status202Accepted);
        }
    }
}

// late-stop's test world: the transcodes Jellyfin lists, what each device plays, and what happened, in order.
public sealed class LsWorld
{
    private readonly List<string> _log = new();
    private readonly List<MediaBrowser.Controller.MediaEncoding.TranscodingJob> _jobs = new();
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, string?> _playing = new();
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, TaskCompletionSource> _gates = new();
    private int _arrived;
    private int _kills;

    // A Jellyfin that handles a Stop before it ends the Stop's transcode.
    public bool StopFirst { get; set; }

    // Ending a transcode fails: at once (as ffmpeg's stop might), or while its files are deleted.
    public bool KillThrows { get; set; }

    public bool KillFaults { get; set; }

    // Jellyfin's 1.5 seconds before a transcode's files are deleted, shortened.
    public int DeleteMs { get; set; } = 250;

    public int Arrived => _arrived;

    public int Kills => _kills;

    public void Arrive() => Interlocked.Increment(ref _arrived);

    public TaskCompletionSource Gate(string name) => _gates.GetOrAdd(name, _ => new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously));

    public void Note(string what)
    {
        lock (_log)
        {
            _log.Add(what);
        }
    }

    public string Log()
    {
        lock (_log)
        {
            return string.Join(" ", _log);
        }
    }

    public void Clear()
    {
        lock (_log)
        {
            _log.Clear();
        }
    }

    public string? Playing(string device) => _playing.GetValueOrDefault("id-" + device);

    public void Started(string deviceId, string? play)
    {
        _playing[deviceId] = play;
        Note("start:" + play);
    }

    // As SessionManager.OnPlaybackStopped: whatever the device plays is cleared.
    public void Stopped(string deviceId, string? play)
    {
        _playing[deviceId] = null;
        Note("stop:" + play);
    }

    public MediaBrowser.Controller.MediaEncoding.TranscodingJob Transcode(string? play, bool exited = false)
    {
        var job = new MediaBrowser.Controller.MediaEncoding.TranscodingJob(NullLogger<MediaBrowser.Controller.MediaEncoding.TranscodingJob>.Instance) { PlaySessionId = play, DeviceId = "id-tv", HasExited = exited };
        lock (_jobs)
        {
            _jobs.Add(job);
        }

        return job;
    }

    public void Drop(MediaBrowser.Controller.MediaEncoding.TranscodingJob job)
    {
        lock (_jobs)
        {
            _jobs.Remove(job);
        }
    }

    // Set: a lookup waits for it (2 s at most), as Jellyfin's waits for the list's lock while a transcode is ended.
    public ManualResetEventSlim? LookupHeld { get; set; }

    // As TranscodeManager.GetTranscodingJob (100-106): a null id matches a transcode without one.
    public MediaBrowser.Controller.MediaEncoding.TranscodingJob? Job(string? play)
    {
        LookupHeld?.Wait(2000);
        lock (_jobs)
        {
            return _jobs.FirstOrDefault(j => string.Equals(j.PlaySessionId, play, StringComparison.OrdinalIgnoreCase));
        }
    }

    // As TranscodeManager.KillTranscodingJobs: the transcodes unlisted at once, their files deleted later.
    public Task Kill(string deviceId, string? play)
    {
        Interlocked.Increment(ref _kills);
        List<MediaBrowser.Controller.MediaEncoding.TranscodingJob> jobs;
        lock (_jobs)
        {
            jobs = _jobs.Where(j => string.IsNullOrWhiteSpace(play) ? string.Equals(deviceId, j.DeviceId, StringComparison.OrdinalIgnoreCase) : string.Equals(play, j.PlaySessionId, StringComparison.OrdinalIgnoreCase)).ToList();
            _jobs.RemoveAll(jobs.Contains);
        }

        if (KillThrows && jobs.Count > 0)
        {
            throw new InvalidOperationException("ffmpeg would not stop");
        }

        return Task.WhenAll(jobs.Select(async job =>
        {
            await Task.Delay(DeleteMs);
            if (KillFaults)
            {
                throw new IOException("the files would not go");
            }

            Note("deleted:" + job.PlaySessionId);
        }));
    }
}

// Counts the requests once they have reached late-stop's filter (a filter on every action wraps an action's own).
public sealed class LsArrival : Microsoft.AspNetCore.Mvc.Filters.IAsyncActionFilter
{
    private readonly LsWorld _world;

    public LsArrival(LsWorld world) => _world = world;

    public Task OnActionExecutionAsync(Microsoft.AspNetCore.Mvc.Filters.ActionExecutingContext context, Microsoft.AspNetCore.Mvc.Filters.ActionExecutionDelegate next)
    {
        var rest = next(); // late-stop's filter has run up to its first wait: the request has its place
        _world.Arrive();
        return rest;
    }
}

// As Jellyfin 12.4's PlaystateController (ReportPlaybackStart, and ReportPlaybackStopped 250-259) with
// SessionManager.OnPlaybackStopped, which clears what the device plays and publishes the stop to its handlers (1137,
// 1171). Named as Jellyfin's, which the filter's convention (Web/OnAction.cs) goes by. OtherStop: a stop that reaches
// Jellyfin another way than these requests.
public sealed class PlaystateController : ControllerBase
{
    private readonly LsWorld _world;
    private readonly MediaBrowser.Controller.MediaEncoding.ITranscodeManager _transcodes;

    public PlaystateController(LsWorld world, MediaBrowser.Controller.MediaEncoding.ITranscodeManager transcodes)
    {
        _world = world;
        _transcodes = transcodes;
    }

    private string DeviceId => User.FindFirstValue("Jellyfin-DeviceId")!;

    [HttpPost("Sessions/Playing")]
    public async Task<ActionResult> ReportPlaybackStart([FromBody] MediaBrowser.Model.Session.PlaybackStartInfo info)
    {
        await Wait();
        _world.Started(DeviceId, info.PlaySessionId);
        return NoContent();
    }

    [HttpPost("Sessions/Playing/Stopped")]
    public async Task<ActionResult> ReportPlaybackStopped([FromBody] MediaBrowser.Model.Session.PlaybackStopInfo info)
    {
        Task End() => string.IsNullOrWhiteSpace(info.PlaySessionId) ? Task.CompletedTask : _transcodes.KillTranscodingJobs(DeviceId, info.PlaySessionId, _ => true);
        if (!_world.StopFirst)
        {
            await End();
        }

        await Wait();
        if (Request.Query.ContainsKey("fail"))
        {
            _world.Note("failed:" + info.PlaySessionId);
            throw new InvalidOperationException("the Stop could not be handled");
        }

        await Handle(info);
        if (_world.StopFirst)
        {
            await End();
        }

        return NoContent();
    }

    [HttpPost("Other/Stop")]
    public async Task<ActionResult> OtherStop([FromBody] MediaBrowser.Model.Session.PlaybackStopInfo info)
    {
        await Handle(info);
        return NoContent();
    }

    private async Task Wait()
    {
        if (Request.Query.TryGetValue("hold", out var gate))
        {
            await _world.Gate(gate.ToString()).Task;
        }

        if (Request.Query.TryGetValue("slow", out var ms))
        {
            await Task.Delay(int.Parse(ms.ToString(), System.Globalization.CultureInfo.InvariantCulture));
        }
    }

    // As EventManager.PublishInternal: the handlers come from a scope of their own.
    private async Task Handle(MediaBrowser.Model.Session.PlaybackStopInfo info)
    {
        _world.Stopped(DeviceId, info.PlaySessionId);
        using var scope = HttpContext.RequestServices.GetRequiredService<IServiceScopeFactory>().CreateScope();
        foreach (var handler in scope.ServiceProvider.GetServices<MediaBrowser.Controller.Events.IEventConsumer<PlaybackStopEventArgs>>())
        {
            await handler.OnEvent(new PlaybackStopEventArgs { PlaySessionId = info.PlaySessionId });
        }
    }
}
