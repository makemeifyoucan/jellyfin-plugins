using System.Globalization;
using System.Text;
using System.Text.Json;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.ServerControlInterface.Configuration;
using Jellyfin.Plugin.ServerControlInterface.Health;
using Jellyfin.Plugin.ServerControlInterface.Logs;
using Jellyfin.Plugin.ServerControlInterface.Maintenance;
using Microsoft.AspNetCore.Http;
using Jellyfin.Plugin.ServerControlInterface.Sessions;
using MediaBrowser.Controller.Net;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Session;
using MediaBrowser.Model.Tasks;
using Jellyfin.Plugin.ServerControlInterface.Restart;
using Jellyfin.Plugin.ServerControlInterface.Web;
using Microsoft.Extensions.Logging.Abstractions;
using MediaBrowser.Common.Plugins;

int pass = 0, fail = 0;
void Check(string name, bool ok, string? detail = null)
{
    if (ok) { pass++; } else { fail++; Console.WriteLine($"FAIL {name} {detail}"); }
}

// ---------------- Inject (pure)
const string Page = "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><script defer src=\"main.jellyfin.bundle.js\"></script></head><body><div id=\"reactRoot\"></div></body></html>";
var config = new PluginConfiguration();
var injected = ScriptInjectionStartupFilter.Inject(Page, "0.1.0.0", config);
var tagAt = injected.IndexOf("../ServerControlInterface/sci.js?v=0.1.0.0&replace=1&card=1&reload=1", StringComparison.Ordinal);
Check("inject: tag with the settings", tagAt > 0, injected);
Check("inject: before jellyfin-web's first script, so its holds are in place first", tagAt < injected.IndexOf("main.jellyfin.bundle.js", StringComparison.Ordinal));
Check("inject: deferred", injected.Contains("<script defer src=\"../ServerControlInterface/sci.js", StringComparison.Ordinal));
Check("inject: once", ScriptInjectionStartupFilter.Inject(injected, "0.1.0.0", config) == injected);
var off = new PluginConfiguration { ReplaceRestartButton = false, ReloadWhenBack = false };
Check("inject: switches off pass as 0", ScriptInjectionStartupFilter.Inject(Page, "1", off).Contains("replace=0&card=1&reload=0&alerts=1", StringComparison.Ordinal)
    && ScriptInjectionStartupFilter.Inject(Page, "1", new PluginConfiguration { HealthAlerts = false }).Contains("reload=1&alerts=0\"", StringComparison.Ordinal));
Check("inject: wanted with either part on", ScriptInjectionStartupFilter.Wanted(config) && ScriptInjectionStartupFilter.Wanted(off));
Check("inject: not wanted with every part off", !ScriptInjectionStartupFilter.Wanted(new PluginConfiguration { ReplaceRestartButton = false, ShowRestartCard = false, HealthAlerts = false }));
Check("inject: wanted for the health alerts alone", ScriptInjectionStartupFilter.Wanted(new PluginConfiguration { ReplaceRestartButton = false, ShowRestartCard = false }));
Check("inject: no head -> before </body>", ScriptInjectionStartupFilter.Inject("<body><p>x</p></body>", "2", config).EndsWith("</script></body>", StringComparison.Ordinal));
bool IsScript(string method, string path)
{
    var request = new DefaultHttpContext().Request;
    (request.Method, request.Path) = (method, path);
    return ScriptInjectionStartupFilter.IsScript(request);
}

Check("script: a request for it is told from the others, with and without a Base URL",
    IsScript("GET", "/ServerControlInterface/sci.js") && IsScript("GET", "/jellyfin/servercontrolinterface/SCI.js")
    && !IsScript("POST", "/ServerControlInterface/sci.js") && !IsScript("GET", "/ServerControlInterface/Ping") && !IsScript("GET", "/web/sci.js"));
Check("defaults: everything on, 5 minutes, a message", config.ReplaceRestartButton && config.ShowRestartCard && config.ReloadWhenBack && config.CountdownMinutes == 5 && config.ViewerMessage.Length > 0);

// ---------------- The page script as devices get it (PageScript)
// Every device that opens Jellyfin downloads sci.js once a version (then caches it for a year), stripped of its comments
// and indentation by the build (tools/strip.js), then compressed once by PageScript at the smallest size, Brotli for
// browsers and the apps, gzip for the rest, plain for a device that takes neither. The budget is on Brotli; every build
// prints all three. Raise it only on purpose, and say why in the commit (the root CLAUDE.md, Scripts every device loads).
const double ScriptBudgetKb = 24;
// sci.js as written, from the repository, and its path.
var repo = RepoRoot();
var sourceFile = repo is null ? null : Path.Combine(repo, "ServerControlInterface", "Jellyfin.Plugin.ServerControlInterface", "Web", "sci.js");
var source = sourceFile is not null && File.Exists(sourceFile) ? File.ReadAllText(sourceFile) : string.Empty;
Check("script: Web/sci.js read from the repository holding the suite", source.Length > 0, sourceFile ?? $"no build.sh above {AppContext.BaseDirectory}");

// The checks below need the script: a plugin built without it (the build's strip step lost or renamed the resource)
// fails here, and the suite stops with its count.
var served = PageScript.Get();
Check("script: sci.js is in the plugin's resources", served is not null);
if (served is null)
{
    Console.WriteLine($"\n{pass} passed, {fail} failed · the checks after the script's didn't run");
    return 1;
}

var stripped = Encoding.UTF8.GetString(served.Plain);
Check("script: served at under two thirds of its size, stripped", stripped.Length < source.Length * 2 / 3, $"{stripped.Length} of {source.Length} chars");
Check("script: its Brotli and gzip decode to it", IndexPage.Unbrotli(served.Brotli) == stripped && IndexPage.Gunzip(served.Gzip) == stripped);
// The plain copy (which the check above holds the compressed ones to) is the DLL's resource, byte for byte.
// tools/check-embedded.js, which build.sh runs before this suite, holds that resource to tools/strip.js's output.
using (var embedded = typeof(PageScript).Assembly.GetManifestResourceStream("Jellyfin.Plugin.ServerControlInterface.Web.sci.js")!) // PageScript read it: served isn't null
using (var resource = new MemoryStream())
{
    embedded.CopyTo(resource);
    Check("script: sci.js is sent as the DLL holds it, byte for byte", served.Plain.AsSpan().SequenceEqual(resource.ToArray()), $"{served.Plain.Length} bytes sent, {resource.Length} in the DLL");
}

// Deletes a temp folder, if one was made; one left behind fails no check.
static void DeleteTemp(string? dir)
{
    try
    {
        if (dir is null)
        {
            return;
        }

        Directory.Delete(dir, true);
    }
    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
    {
        // Left behind.
    }
}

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

// node with these arguments: its exit code (null when it didn't run, or it or a process it started kept its output open
// past a minute), what it printed on stdout, and on stderr, or why.
(int? Exit, string Output, string Errors) RunNode(string[] args)
{
    var start = new System.Diagnostics.ProcessStartInfo("node", args) { RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false };
    try
    {
        using var run = System.Diagnostics.Process.Start(start)!; // Start returns null only for UseShellExecute
        // Both read asynchronously, so the timeout below holds while node hangs with its streams open, and the reads
        // share it: a process node started can hold them open after node ends.
        var errors = run.StandardError.ReadToEndAsync();
        var output = run.StandardOutput.ReadToEndAsync();
        if (!Task.WaitAll([run.WaitForExitAsync(), output, errors], TimeSpan.FromMinutes(1)))
        {
            // Kill reaches node and what it started while node runs; a process node left behind once it ended isn't
            // node's any more, and goes on until it ends by itself. What node wrote on stderr says why, when its end
            // closed it.
            run.Kill(true);
            var said = errors.Wait(TimeSpan.FromSeconds(1)) ? errors.Result.Trim() : string.Empty;
            return (null, string.Empty, "node, or a process it started, didn't end within a minute" + (said.Length > 0 ? ": " + said : string.Empty));
        }

        return (run.ExitCode, output.Result, errors.Result.Trim());
    }
    catch (System.ComponentModel.Win32Exception ex)
    {
        return (null, string.Empty, "node didn't run: " + ex.Message);
    }
    catch (AggregateException ex)
    {
        // Task.WaitAll when a read failed, or Kill when part of node's tree couldn't be stopped.
        return (null, string.Empty, "node's run failed: " + ex.InnerException?.Message);
    }
}

// The same code: acorn finds the source's tokens in what is sent, with a line break between the same neighbours, so
// the stripping is safe (no string, template literal or comment but the opening one spans lines).

// For each pair, from same-code.js: where the served script stops being the source's code, null when nowhere. Null, with
// why, when node can't say.
(List<string?>? Results, string Output) SameCode(params (string Source, string Served)[] pairs)
{
    if (repo is null)
    {
        return (null, "no repository holding the suite");
    }

    string? dir = null;
    try
    {
        dir = Directory.CreateTempSubdirectory("sci-same-code-").FullName;
        var args = new List<string> { Path.Combine(repo, "ServerControlInterface", "tests", "js", "same-code.js") };
        for (var i = 0; i < pairs.Length; i++)
        {
            foreach (var (name, text) in new[] { ($"source{i}.js", pairs[i].Source), ($"served{i}.js", pairs[i].Served) })
            {
                File.WriteAllText(Path.Combine(dir, name), text);
                args.Add(Path.Combine(dir, name));
            }
        }

        var (exit, output, errors) = RunNode([.. args]);
        // The answer is stdout alone: node may write warnings on stderr (NODE_OPTIONS, a deprecation) and still answer.
        var shown = (output + errors).Trim();
        if (exit != 0)
        {
            return (null, shown);
        }

        try
        {
            using var answer = JsonDocument.Parse(output);
            var results = answer.RootElement.EnumerateArray().Select(e => e.GetString()).ToList();
            return results.Count == pairs.Length ? (results, shown) : (null, $"{results.Count} answers for {pairs.Length} pairs: {shown}");
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException)
        {
            return (null, $"same-code.js's answer doesn't read ({ex.Message}): {shown}");
        }
    }
    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
    {
        return (null, "the pairs weren't written: " + ex.Message);
    }
    finally
    {
        DeleteTemp(dir);
    }
}

// One node run: sci.js, then two changes of code.
var compared = SameCode((source, stripped), ("return\nx;", "return x;"), ("a;\nb;", "a;\nb;\nc;"));
Check("script: the source's code", compared.Results is [null, ..], compared.Results?[0] ?? compared.Output);
Check("script: a change of code is caught", compared.Results?.Skip(1)
    .All(r => r?.StartsWith("stripped, it isn't the same code", StringComparison.Ordinal) == true) == true, compared.Output);

string? Coding(params string[] acceptEncoding) => served.For(acceptEncoding).Encoding;
Check("coding: Brotli where named, in any case", Coding("gzip, deflate, br, zstd") == "br" && Coding("BR") == "br" && Coding("gzip", "br") == "br");
Check("coding: gzip where Brotli isn't named, or is refused", Coding("gzip, deflate") == "gzip" && Coding("br;q=0, gzip") == "gzip");
Check("coding: gzip for \"*\"", Coding("*") == "gzip" && Coding("deflate, *;q=0.5") == "gzip");
Check("coding: plain for no header, identity, a refusal, or a header that doesn't parse",
    Coding() is null && Coding("") is null && Coding("identity") is null && Coding("gzip;q=0, *") is null && Coding("*;q=0") is null && Coding("br;q=x") is null);
Check("coding: the one the device prefers by q, Brotli on a tie", Coding("gzip;q=1.0, br;q=0.1") == "gzip" && Coding("br;q=0.5, gzip;q=0.5") == "br" && Coding("br;q=0.2, *;q=0.8") == "gzip");
Check("coding: the body for each", served.For(new[] { "br" }).Body == served.Brotli && served.For(new[] { "gzip" }).Body == served.Gzip && served.For(Array.Empty<string>()).Body == served.Plain);

async Task<(IHeaderDictionary Headers, byte[] Body)> ScriptSentAsync(string acceptEncoding, string query, bool gone = false)
{
    var body = new MemoryStream();
    var context = new DefaultHttpContext { Response = { Body = body }, RequestAborted = new CancellationToken(gone) };
    (context.Request.Headers.AcceptEncoding, context.Request.QueryString) = (acceptEncoding, new QueryString(query));
    await PageScript.SendAsync(context);
    return (context.Response.Headers, body.ToArray());
}

var sent = await ScriptSentAsync("gzip, deflate, br", "?v=" + typeof(PageScript).Assembly.GetName().Version);
Check("endpoint: Brotli, with Vary and a year's cache", sent.Body.AsSpan().SequenceEqual(served.Brotli) && sent.Headers.ContentEncoding == "br" && sent.Headers.ContentLength == sent.Body.Length
    && sent.Headers.Vary == "Accept-Encoding" && sent.Headers.CacheControl.ToString().Contains("immutable", StringComparison.Ordinal)
    && sent.Headers.ContentType == "application/javascript; charset=utf-8", $"{sent.Headers.ContentEncoding} {sent.Headers.Vary}");
sent = await ScriptSentAsync(string.Empty, string.Empty);
Check("endpoint: plain without Accept-Encoding, not cached without ?v", sent.Body.AsSpan().SequenceEqual(served.Plain) && string.IsNullOrEmpty(sent.Headers.ContentEncoding)
    && sent.Headers.CacheControl == "no-cache");
sent = await ScriptSentAsync("br", "?v=0.1.0.0");
Check("endpoint: asked for as another version's (a page from before an update), this one's is sent and not kept", sent.Body.AsSpan().SequenceEqual(served.Brotli)
    && sent.Headers.CacheControl == "no-cache", sent.Headers.CacheControl);
string? thrown = null;
try
{
    await ScriptSentAsync("br", string.Empty, gone: true);
}
catch (OperationCanceledException ex)
{
    thrown = ex.GetType().Name;
}

Check("endpoint: a device that has gone as it is sent is no error (Jellyfin would log one)", thrown is null, thrown);

string Kb(int bytes) => (bytes / 1024.0).ToString("0.0", CultureInfo.InvariantCulture) + " KB";
var scriptSize = $"sci.js {Kb(served.Brotli.Length)} as devices get it (Brotli; gzip {Kb(served.Gzip.Length)}, plain {Kb(served.Plain.Length)} stripped from {Kb(Encoding.UTF8.GetByteCount(source))}), budget {Kb((int)(ScriptBudgetKb * 1024))}";
Check("budget: " + scriptSize, served.Brotli.Length <= ScriptBudgetKb * 1024);

// ---------------- RestartPlan: idle
var t0 = new DateTime(2026, 12, 7, 12, 0, 0, DateTimeKind.Utc);
var idle = RestartPlan.Idle(t0, "admin");
Check("idle: waits while someone watches", idle.Next(t0, true, false) == PlanStep.Wait && idle.IdleSinceUtc is null);
Check("idle: waits while a task runs", idle.Next(t0.AddSeconds(5), false, true) == PlanStep.Wait && idle.IdleSinceUtc is null);
Check("idle: idle starts the clock", idle.Next(t0.AddSeconds(10), false, false) == PlanStep.Wait && idle.IdleSinceUtc == t0.AddSeconds(10));
Check("idle: a pause shorter than 30 s doesn't restart", IdleSteps(idle, 15, 35) == PlanStep.Wait);
Check("idle: playing again resets the clock", idle.Next(t0.AddSeconds(38), true, false) == PlanStep.Wait && idle.IdleSinceUtc is null);
IdleSteps(idle, 40, 65);
Check("idle: 30 s idle restarts", idle.Next(t0.AddSeconds(70), false, false) == PlanStep.Restart);
Check("idle: never warns", idle.AtUtc is null);
idle = RestartPlan.Idle(t0, "admin");
IdleSteps(idle, 0, 25);
Check("idle: the time the server slept between two checks doesn't count", idle.Next(t0.AddHours(5), false, false) == PlanStep.Wait && idle.IdleSinceUtc == t0.AddHours(5));

// Checks that find nobody, 5 seconds apart, and the last one's step.
PlanStep IdleSteps(RestartPlan plan, int from, int to)
{
    var step = PlanStep.Wait;
    for (var s = from; s <= to; s += 5)
    {
        step = plan.Next(t0.AddSeconds(s), false, false);
    }

    return step;
}

// ---------------- RestartPlan: countdown
var cd = RestartPlan.Countdown(t0, 5, "Back soon.", "admin");
Check("countdown: at = now + 5 min", cd.AtUtc == t0.AddMinutes(5));
Check("countdown: warns at once", cd.Next(t0, true, false) == PlanStep.Warn);
Check("countdown: a warning is used up", cd.Next(t0.AddSeconds(5), true, false) == PlanStep.Wait);
Check("countdown: warns again a minute before", cd.Next(t0.AddMinutes(4), true, false) == PlanStep.Warn);
Check("countdown: then waits", cd.Next(t0.AddMinutes(4.5), true, false) == PlanStep.Wait);
Check("countdown: restarts at the time, whoever watches", cd.Next(t0.AddMinutes(5), true, true) == PlanStep.Restart);
var late = RestartPlan.Countdown(t0, 5, "", null);
Check("countdown: a late check sends one warning for both due", late.Next(t0.AddMinutes(4.2), false, false) == PlanStep.Warn && late.Next(t0.AddMinutes(4.3), false, false) == PlanStep.Wait);
var one = RestartPlan.Countdown(t0, 1, "", null);
Check("countdown: 1 minute warns once", one.Next(t0, false, false) == PlanStep.Warn && one.Next(t0.AddSeconds(30), false, false) == PlanStep.Wait && one.Next(t0.AddMinutes(1), false, false) == PlanStep.Restart);
Check("countdown: minutes clamped to a day", RestartPlan.Countdown(t0, 100000, "", null).AtUtc == t0.AddDays(1) && RestartPlan.Countdown(t0, 0, "", null).AtUtc == t0.AddMinutes(1));

// ---------------- RestartPlan: at
var at = RestartPlan.At(t0, t0.AddHours(2), "", null);
Check("at: no warning hours ahead", at.Next(t0, true, false) == PlanStep.Wait && at.Next(t0.AddMinutes(114), true, false) == PlanStep.Wait);
Check("at: warns 5 minutes before", at.Next(t0.AddMinutes(115), true, false) == PlanStep.Warn);
Check("at: and 1 minute before", at.Next(t0.AddMinutes(119), true, false) == PlanStep.Warn);
Check("at: restarts at the time", at.Next(t0.AddHours(2), false, false) == PlanStep.Restart);
var slept = RestartPlan.At(t0, t0.AddHours(2), "", null);
Check("at: checked first hours after its time (the server slept): missed, not restarted then", slept.Next(t0.AddHours(17), true, false) == PlanStep.Missed);
Check("at: once missed, a check that began before does nothing more", slept.Next(t0.AddHours(2), false, false) == PlanStep.Wait && slept.Missed);
Check("at: a check a little late still restarts", RestartPlan.At(t0, t0.AddHours(2), "", null).Next(t0.AddHours(2).AddMinutes(1), false, false) == PlanStep.Restart);
var soon = RestartPlan.At(t0, t0.AddMinutes(3), "", null);
Check("at: under 5 minutes ahead warns at once", soon.Next(t0, false, false) == PlanStep.Warn);
var threw = 0;
foreach (var bad in new[] { t0, t0.AddMinutes(-1), t0.AddDays(1).AddMinutes(1) })
{
    try { RestartPlan.At(t0, bad, "", null); } catch (ArgumentOutOfRangeException) { threw++; }
}

Check("at: refuses the past and beyond 24 hours", threw == 3);
Check("words: minutes left", RestartPlan.MinutesLeft(t0, t0.AddMinutes(5)) == "in 5 minutes" && RestartPlan.MinutesLeft(t0, t0.AddSeconds(50)) == "in 1 minute" && RestartPlan.MinutesLeft(t0, t0.AddSeconds(5)) == "in 1 minute");

// ---------------- RestartHistory
var dir = Directory.CreateTempSubdirectory().FullName;
var history = new RestartHistory(dir, NullLogger.Instance);
Check("history: new folder, nothing before", !history.Existed && history.Entries.Count == 0 && history.TypicalSeconds is null);
Check("history: no stop record -> null", history.TakeStopping() is null);
history.WriteStopping(new StopRecord { AtUtc = t0, Kind = "restart", By = "admin", How = "idle" });
var taken = history.TakeStopping();
Check("history: stop record read back", taken is { Kind: "restart", By: "admin", How: "idle" } && taken.AtUtc == t0);
Check("history: stop record used once", history.TakeStopping() is null && !File.Exists(history.StopPath));
foreach (var s in new[] { 10.0, 30, 20, 40, 25 })
{
    history.Add(new RestartEntry { StoppedUtc = t0, StartedUtc = t0, ReadyUtc = t0.AddSeconds(s) });
}

Check("history: typical is the median of the last 5", history.TypicalSeconds == 25, history.TypicalSeconds?.ToString());
history.Add(new RestartEntry { StoppedUtc = t0, StartedUtc = t0, ReadyUtc = t0.AddHours(3) });
history.Add(new RestartEntry { StartedUtc = t0, ReadyUtc = t0.AddSeconds(5), Kind = "unexpected" });
history.Add(new RestartEntry { StoppedUtc = t0, StartedUtc = t0, ReadyUtc = t0.AddSeconds(200), Kind = "shutdown" });
Check("history: a server off for hours, a crash and a shutdown don't count", history.TypicalSeconds == 25, history.TypicalSeconds?.ToString());
history.Add(new RestartEntry { StoppedUtc = t0, StartedUtc = t0, ReadyUtc = t0.AddSeconds(50) });
Check("history: the newest restart moves it", history.TypicalSeconds == 30, history.TypicalSeconds?.ToString());
Check("history: seconds from the stop", history.Entries[^1].Seconds == 50 && history.Entries[^3].Seconds is null);
var again = new RestartHistory(dir, NullLogger.Instance);
Check("history: saved and read back", again.Existed && again.Entries.Count == 9 && again.TypicalSeconds == 30);
for (var i = 0; i < 40; i++)
{
    again.Add(new RestartEntry { StoppedUtc = t0, StartedUtc = t0, ReadyUtc = t0.AddSeconds(i) });
}

Check("history: capped, oldest dropped", again.Entries.Count == RestartHistory.MaxEntries && again.Entries[^1].Seconds == 39);
Check("history: no temp file left", Directory.GetFiles(dir, "*.tmp").Length == 0, string.Join(",", Directory.GetFiles(dir)));
Check("history: camelCase JSON on disk", File.ReadAllText(again.FilePath).Contains("\"readyUtc\"", StringComparison.Ordinal));
File.WriteAllText(again.FilePath, "{not json");
File.WriteAllText(again.StopPath, "[1,2]");
var broken = new RestartHistory(dir, NullLogger.Instance);
Check("history: unreadable files start fresh", broken.Entries.Count == 0 && broken.TakeStopping() is null);
File.WriteAllText(again.FilePath, "[null,{\"stoppedUtc\":\"2026-12-07T12:00:00Z\",\"startedUtc\":\"2026-12-07T12:00:00Z\",\"readyUtc\":\"2026-12-07T12:00:20Z\",\"kind\":\"restart\",\"failedPlugins\":null}]");
string? handEditedError = null;
var handEdited = new RestartHistory(dir, NullLogger.Instance);
try
{
    _ = handEdited.TypicalSeconds;
    _ = handEdited.Entries.Select(HistoryLine.From).ToList();
}
catch (Exception ex)
{
    handEditedError = ex.GetType().Name;
}

Check("history: a hand-edited file's null entry left out, an entry's null plugins taken as none (the typical time and the snapshot read it)",
    handEditedError is null && handEdited.TypicalSeconds == 20 && handEdited.Entries.Count == 1 && handEdited.Entries[0].FailedPlugins?.Count == 0, handEditedError);

// ---------------- Snapshot lines
var line = HistoryLine.From(new RestartEntry { StoppedUtc = t0, StartedUtc = t0, ReadyUtc = t0.AddSeconds(12.345), Kind = "restart", FailedPlugins = { "X 1.0" } });
Check("snapshot: seconds rounded, plugins kept", line.Seconds == 12.3 && line.FailedPlugins.Count == 1);
var planLine = PlanLine.From(RestartPlan.Countdown(t0, 2, "m", "admin"));
Check("snapshot: plan words", planLine is { Mode: "countdown", By: "admin", Message: "m" } && planLine.AtUtc == t0.AddMinutes(2));
Check("snapshot: no plan -> null", PlanLine.From(null) is null);

// ---------------- The restart service: the plugins Jellyfin waits on or couldn't load
// Its dialog lists them, and a start that didn't follow a clean stop notes the ones that failed in the history.
var restartDir = Directory.CreateTempSubdirectory().FullName;
TwoCopies.StateFile(restartDir, "history.json", "[]"); // it ran here before: this start is "unexpected"
// waiting: as Jellyfin marks one installed, updated, or turned on or off since it started (its manifest never says so).
static LocalPlugin Installed(string name, string version, PluginStatus status, bool waiting = false) =>
    new($"/plugins/{name}_{version}", true, new PluginManifest { Id = Guid.NewGuid(), Name = name, Version = version, Status = status }) { RestartRequired = waiting };
var installed = new[]
{
    Installed("Broken", "1.0.0.0", PluginStatus.Malfunctioned), Installed("Old", "0.9.0.0", PluginStatus.NotSupported), Installed("New", "2.0.0.0", PluginStatus.Active, true),
    Installed("New", "1.0.0.0", PluginStatus.Superseded), Installed("New", "1.5.0.0", PluginStatus.Superseded, true), Installed("TurnedOff", "1.0.0.0", PluginStatus.Disabled, true),
    Installed("Gone", "3.0.0.0", PluginStatus.Deleted), Installed("Fine", "1.0.0.0", PluginStatus.Active), Installed("Off", "1.0.0.0", PluginStatus.Disabled)
};
var restartService = Services.Restart(TwoCopies.PathsIn(restartDir), Fake<IPluginManager>.Of((m, _) => m.Name == "get_Plugins" ? installed : null), true);
var restartSnapshot = restartService.Snapshot();
string Lines(IEnumerable<PluginLine> lines) => string.Join(",", lines.Select(p => $"{p.Name} {p.Version} {p.Status}"));
Check("restart: the dialog lists the plugins waiting for a restart (installed, updated, turned off, removed; not a version replaced since) and those that failed to load or aren't made for this version",
    Lines(restartSnapshot.WaitingPlugins) == "New 2.0.0.0 Restart,TurnedOff 1.0.0.0 Restart,Gone 3.0.0.0 Deleted" && Lines(restartSnapshot.FailedPlugins) == "Broken 1.0.0.0 Malfunctioned,Old 0.9.0.0 NotSupported",
    Lines(restartSnapshot.WaitingPlugins) + " | " + Lines(restartSnapshot.FailedPlugins));
await restartService.StartAsync(CancellationToken.None);
await TwoCopies.Until(() => restartService.History.Entries.Count > 0); // its first tick notes this start

await restartService.StopAsync(CancellationToken.None);
restartService.Dispose();
var noted = restartService.History.Entries.LastOrDefault();
Check("restart: a start that didn't follow a clean stop notes the plugins that failed to load",
    noted is { Kind: "unexpected" } && string.Join(",", noted.FailedPlugins) == "Broken 1.0.0.0,Old 0.9.0.0", noted is null ? "nothing noted" : noted.Kind + " " + string.Join(",", noted.FailedPlugins));
Directory.Delete(restartDir, true);
var json = JsonSerializer.Serialize(new ServerSnapshot { Plan = planLine });
Check("snapshot: serialises", json.Contains("\"Plan\"", StringComparison.Ordinal));

// ---------------- Server load (pure)
Check("load: one core busy of four = 25%", ServerLoad.CpuPercent(TimeSpan.FromSeconds(1), TimeSpan.FromSeconds(1), 4) == 25);
Check("load: capped at 100", ServerLoad.CpuPercent(TimeSpan.FromSeconds(10), TimeSpan.FromSeconds(1), 2) == 100);
Check("load: nothing measured = 0", ServerLoad.CpuPercent(TimeSpan.FromSeconds(1), TimeSpan.Zero, 4) == 0 && ServerLoad.CpuPercent(TimeSpan.FromSeconds(-1), TimeSpan.FromSeconds(1), 4) == 0);
var mem = ServerLoad.ParseMemInfo("MemTotal:       16303112 kB\nMemFree:  100 kB\nMemAvailable:    8151556 kB\n");
Check("load: meminfo in bytes", mem.Total == 16303112L * 1024 && mem.Available == 8151556L * 1024);
Check("load: a container's use of its limit leaves out the file cache it can give back (memory.stat's inactive_file)",
    ServerLoad.CgroupUsed("1000000\n", "anon 100000\nfile 890000\ninactive_file 800000\nactive_file 90000\n") == 200000 && ServerLoad.CgroupUsed("1000000", null) == 1000000
    && ServerLoad.CgroupUsed("5", "inactive_file 9\n") == 0 && ServerLoad.CgroupUsed(null, "inactive_file 9\n") is null);
Check("load: meminfo missing keys", ServerLoad.ParseMemInfo("junk") == (null, null));
Check("load: cgroup bytes", ServerLoad.ParseCgroupBytes("4294967296\n") == 4294967296L);
Check("load: cgroup max = no limit", ServerLoad.ParseCgroupBytes("max\n") is null && ServerLoad.ParseCgroupBytes(null) is null && ServerLoad.ParseCgroupBytes("0") is null);

// ---------------- Sessions (pure)
var reasons = SessionsService.ReasonNames(TranscodeReason.VideoCodecNotSupported | TranscodeReason.ContainerBitrateExceedsLimit);
Check("sessions: reason flags as names", reasons.Count == 2 && reasons.Contains("VideoCodecNotSupported") && reasons.Contains("ContainerBitrateExceedsLimit"), string.Join(",", reasons));
Check("sessions: no reasons", SessionsService.ReasonNames(0).Count == 0);
Check("sessions: direct play", SessionsService.How(PlayMethod.DirectPlay, null) == PlayHow.DirectPlay && SessionsService.How(null, null) == PlayHow.DirectPlay);
Check("sessions: direct stream", SessionsService.How(PlayMethod.DirectStream, null) == PlayHow.DirectStream);
// A stream Jellyfin transcodes, an h264 video with aac audio unless a codec is given as null (a part the file hasn't got).
PlayHow Transcoded(bool videoCopied, bool audioCopied, string? videoCodec = "h264", string? audioCodec = "aac") =>
    SessionsService.How(PlayMethod.Transcode, new TranscodingInfo { IsVideoDirect = videoCopied, IsAudioDirect = audioCopied, VideoCodec = videoCodec, AudioCodec = audioCodec });
Check("sessions: converting video", Transcoded(videoCopied: false, audioCopied: true) == PlayHow.Transcode);
Check("sessions: converting both", Transcoded(videoCopied: false, audioCopied: false) == PlayHow.Transcode);
Check("sessions: both copied = remux", Transcoded(videoCopied: true, audioCopied: true) == PlayHow.Remux);
// As Jellyfin 12.4 reports them (TranscodeManager.cs:347-363): IsVideoDirect and IsAudioDirect say whether that part is
// copied, and are false for a part the file hasn't got, whose codec is then null.
var audioOnly = Transcoded(videoCopied: true, audioCopied: false);
Check("sessions: the video copied and only the audio converted is converting the audio, not the video", audioOnly == PlayHow.AudioTranscode, audioOnly.ToString());
var song = Transcoded(videoCopied: false, audioCopied: false, videoCodec: null);
Check("sessions: a song converted is converting the audio (no video to convert)", song == PlayHow.AudioTranscode, song.ToString());
var songCopied = Transcoded(videoCopied: false, audioCopied: true, videoCodec: null);
Check("sessions: a song with its audio copied = remux (no video to convert)", songCopied == PlayHow.Remux, songCopied.ToString());
var silent = Transcoded(videoCopied: true, audioCopied: false, audioCodec: null);
Check("sessions: a video with no audio, copied = remux (no audio to convert)", silent == PlayHow.Remux, silent.ToString());
// As the API sends it: Jellyfin's own JSON options write How by name (Jellyfin.Extensions/Json/JsonDefaults.cs:42 in 12.4).
var howSent = JsonSerializer.Serialize(new PlayingLine { How = Transcoded(videoCopied: true, audioCopied: false) }, Jellyfin.Extensions.Json.JsonDefaults.PascalCaseOptions);
Check("sessions: How sent by name", howSent.Contains("\"How\":\"AudioTranscode\"", StringComparison.Ordinal), howSent);
Check("sessions: transcode with no info yet", SessionsService.How(PlayMethod.Transcode, null) == PlayHow.Transcode);

// ---------------- Health: disks
const long G = HealthRules.GB;
Check("disk: server folders, 1 GB = error", HealthRules.DiskLevel(1 * G, 500 * G, true) == Level.Error);
Check("disk: server folders, 8 GB = warning", HealthRules.DiskLevel(8 * G, 500 * G, true) == Level.Warning);
Check("disk: server folders, under 5% = warning", HealthRules.DiskLevel(20 * G, 1000 * G, true) == Level.Warning);
Check("disk: server folders, plenty = ok", HealthRules.DiskLevel(100 * G, 500 * G, true) == Level.Ok);
Check("disk: libraries only, 3 GB = warning, 0.5 GB = error, 6 GB = ok", HealthRules.DiskLevel(3 * G, 8000 * G, false) == Level.Warning && HealthRules.DiskLevel(G / 2, 8000 * G, false) == Level.Error && HealthRules.DiskLevel(6 * G, 8000 * G, false) == Level.Ok);
Check("disk: not measured = ok", HealthRules.DiskLevel(-1, 0, true) == Level.Ok);
Check("disk: server folders on a disk of unknown size: the fixed limits", HealthRules.DiskLevel(8 * G, 0, true) == Level.Warning && HealthRules.DiskLevel(G, 0, true) == Level.Error);
// A RAM disk kept small for conversions (4 GB): the limits are a tenth and a quarter of its size, or it would never be clear
// of them. Only a RAM disk: a ZFS dataset's size is what it uses plus what is left in its pool, so a small one on a nearly
// full pool (3 GB used, 1.5 GB left) would pass.
Check("disk: a RAM disk with server folders, against its size: 4 GB with 3 GB free = ok, 0.5 GB = warning, 0.25 GB = error",
    HealthRules.DiskLevel(3 * G, 4 * G, true, true) == Level.Ok && HealthRules.DiskLevel(G / 2, 4 * G, true, true) == Level.Warning && HealthRules.DiskLevel(G / 4, 4 * G, true, true) == Level.Error,
    string.Join(",", HealthRules.DiskLevel(3 * G, 4 * G, true, true), HealthRules.DiskLevel(G / 2, 4 * G, true, true), HealthRules.DiskLevel(G / 4, 4 * G, true, true)));
Check("disk: another small disk with server folders keeps the fixed limits: 1.5 GB free of 4.5 GB = error, 8 GB of 16 GB = warning",
    HealthRules.DiskLevel(3 * G / 2, 9 * G / 2, true) == Level.Error && HealthRules.DiskLevel(8 * G, 16 * G, true) == Level.Warning,
    string.Join(",", HealthRules.DiskLevel(3 * G / 2, 9 * G / 2, true), HealthRules.DiskLevel(8 * G, 16 * G, true)));
var folders = new List<FolderLine>
{
    new() { Label = "Server data", Path = "/config", Server = true, DeviceId = "a", FreeBytes = 50 * G, UsedBytes = 50 * G },
    new() { Label = "Anime", Path = "/config/anime", DeviceId = "a", FreeBytes = 50 * G, UsedBytes = 50 * G },
    new() { Label = "Cache", Path = "/cache", Server = true, DeviceId = "a", FreeBytes = 50 * G, UsedBytes = 50 * G },
    new() { Label = "Movies", Path = "/media/movies", DeviceId = "b", FreeBytes = 2 * G, UsedBytes = 3998 * G },
    new() { Label = "Shows", Path = "/media/shows", Found = false },
    new() { Label = "Music", Path = "/music", FreeBytes = 600 * G, UsedBytes = 400 * G },
};
var disks = HealthRules.Disks(folders);
Check("disks: grouped by device, missing left out", disks.Count == 3 && disks.Sum(d => d.Folders.Count) == 5);
Check("disks: worst first", disks[0].Folders[0].Label == "Movies" && disks[0].Level == Level.Warning && disks[0].TotalBytes == 4000 * G);
Check("disks: server folders first in a disk", string.Join(",", disks.First(d => d.Id == "a").Folders.Select(f => f.Label)) == "Cache,Server data,Anime" && disks.First(d => d.Id == "a").Level == Level.Ok);
Check("disks: unknown device grouped by path", disks.Any(d => d.Id == "/music"));
FolderLine Transcodes(string? type) => new() { Label = "Transcodes", Path = "/transcodes", Server = true, DeviceId = "t", StorageType = type, FreeBytes = 3 * G, UsedBytes = G };
Check("disks: a RAM disk (Jellyfin's StorageType Ram) is measured against its size, another type isn't",
    HealthRules.Disks(new[] { Transcodes("Ram") })[0].Level == Level.Ok && HealthRules.Disks(new[] { Transcodes("Fixed") })[0].Level == Level.Warning,
    HealthRules.Disks(new[] { Transcodes("Ram") })[0].Level + "," + HealthRules.Disks(new[] { Transcodes("Fixed") })[0].Level);

// ---------------- Health: the log
var log = new[]
{
    "[2026-12-07 08:00:00.000 +00:00] [INF] [1] Main: Starting",
    "[2026-12-07 08:01:00.000 +00:00] [ERR] [12] MediaBrowser.Providers.Manager.ProviderManager: Error downloading image \"https://a/1.jpg\" for 3f2b8c1d4e5f60718293a4b5c6d7e8f9",
    "System.Net.Http.HttpRequestException: Connection refused (a:443)",
    "   at System.Net.Http.Something()",
    "[2026-12-07 08:02:00.000 +00:00] [ERR] [13] MediaBrowser.Providers.Manager.ProviderManager: Error downloading image \"https://b/2.jpg\" for 0a2b8c1d4e5f60718293a4b5c6d7e8f9",
    "[2026-12-07 08:03:00.000 +00:00] [FTL] [1] Main: Database is locked at /config/data/library.db",
    "[2026-12-05 08:03:00.000 +00:00] [ERR] [1] Old: Too old to count",
    "a line in another format",
};
var groups = HealthRules.ScanLog(log, new DateTime(2026, 12, 6, 8, 30, 0, DateTimeKind.Utc));
Check("log: alike errors grouped, old ones and info left out", groups.Count == 2, string.Join(" | ", groups.Select(g => g.Source + ":" + g.Message)));
Check("log: latest first, fatal marked", groups[0].Fatal && groups[0].Source == "Main");
var dl = groups[1];
Check("log: count, short source, latest message", dl.Count == 2 && dl.Source == "ProviderManager" && dl.Message.Contains("2.jpg", StringComparison.Ordinal) && dl.LastUtc == new DateTime(2026, 12, 7, 8, 2, 0, DateTimeKind.Utc));
var mixed = HealthRules.ScanLog(new[] { "[2026-12-07 08:00:00.000 +00:00] [ERR] [1] Main: Database is locked", "[2026-12-07 08:01:00.000 +00:00] [FTL] [1] Main: Database is locked" }, DateTime.MinValue);
Check("log: a message logged as an error and as fatal: one group, one of its two entries fatal", mixed.Count == 1 && mixed[0].Count == 2 && mixed[0].FatalCount == 1 && mixed[0].Fatal,
    string.Join(" | ", mixed.Select(g => $"{g.Count} {g.FatalCount}")));
// A log written without the thread's id: Health counts the errors the Server log page shows as errors, line for
// line, each with no source (in such a format the words before a colon are the message's own).
string[] noThread = ["[2026-12-07 08:00:00.000 +00:00] [ERR] No thread here", "[2026-12-07 08:01:00.000 +00:00] [WRN] Only a warning"];
var noThreadGroups = HealthRules.ScanLog(noThread, DateTime.MinValue);
var noThreadErrors = LogReader.Entries(noThread.Select((l, i) => ((long)i, l))).Count(e => e.Level == "Error");
Check("log: an error without the thread's id counted, as the log page reads it", noThreadGroups.Count == 1 && noThreadGroups[0].Source == string.Empty && noThreadErrors == 1,
    $"{noThreadGroups.Count} groups, the page reads {noThreadErrors} errors");
// Jellyfin's older default file formats, which a logging.json kept from then still writes: "[{Level:u3}] {Message}", with
// no thread and no source (Jellyfin 12.4 knows them: Jellyfin.Server/Migrations/Routines/
// 20250420060000_CreateUserLoggingConfigFile.cs:28-32). A message's own words before a colon aren't its source: one
// error about two items is one group, and the page shows it with its level and no source.
string[] noSource = ["[2026-12-07 08:00:00.000 +00:00] [ERR] Error processing request for item 1234: Not found", "[2026-12-07 08:01:00.000 +00:00] [ERR] Error processing request for item 5678: Not found"];
var noSourceGroups = HealthRules.ScanLog(noSource, DateTime.MinValue);
// ...nor a first word that runs into the colon, a file's name: no source ("mkv"), on Health or on the page.
string[] fileFirstLines = ["[2026-12-07 08:00:00.000 +00:00] [ERR] Movie.2020.mkv: probe failed", "[2026-12-07 08:01:00.000 +00:00] [ERR] Show.S01E02.mkv: probe failed"];
var fileFirst = HealthRules.ScanLog(fileFirstLines, DateTime.MinValue);
var fileFirstEntry = LogReader.Entries(fileFirstLines.Select((l, i) => ((long)i, l))).First();
Check("log: an older format's error starting with a file's name: no source taken from it", fileFirst.Count > 0 && fileFirst.All(g => g.Source == string.Empty)
    && fileFirstEntry is { Level: "Error", Source: null, Message: "Movie.2020.mkv: probe failed" },
    string.Join(" | ", fileFirst.Select(g => $"{g.Source}: {g.Message} x{g.Count}")) + $" / {fileFirstEntry.Source}");
var noSourceEntry = LogReader.Entries(noSource.Select((l, i) => ((long)i, l))).First();
Check("log: an older format's error, with no source: one group for alike messages, the page's entry with its level, no source, the whole message",
    noSourceGroups.Count == 1 && noSourceGroups[0].Count == 2 && noSourceGroups[0].Source == string.Empty
    && noSourceEntry is { Level: "Error", Source: null, FullSource: null, Message: "Error processing request for item 1234: Not found" },
    string.Join(" | ", noSourceGroups.Select(g => $"{g.Source}: {g.Message} x{g.Count}")) + $" / {noSourceEntry.Level} {noSourceEntry.Source} {noSourceEntry.Message}");
var withEx = HealthRules.ScanLog(log.Take(4), DateTime.MinValue);
Check("log: the exception from the next line", withEx[0].Exception == "System.Net.Http.HttpRequestException: Connection refused (a:443)", withEx[0].Exception);
foreach (var named in new[] { "Microsoft.Data.Sqlite.SqliteException (0x80004005): SQLite Error 5: 'database is locked'.", "System.Net.Sockets.SocketException (111): Connection refused", "System.ComponentModel.Win32Exception (-2147467259): No such file" })
{
    var coded = HealthRules.ScanLog(new[] { log[1], named }, DateTime.MinValue);
    Check("log: the exception from the next line, one that names its error code: " + named.Split(':')[0], coded[0].Exception == named, coded[0].Exception);
}
var logFolder = new[] { "log_20261206.log", "log_20261206_001.log", "log_20261207.log", "log_20261207_001.log", "log_20261207_002.log", "log_20261208.log", "log_20261205_003.log", "log_20261207_x.log", "FFmpeg.Transcode-1.log" };
List<string> FilesIn(string[] names, DateTime now, TimeZoneInfo zone) => Named(HealthRules.LogFiles(names.Select(n => LogReader.FileLine(n, 1, t0.AddHours(-30))), now, zone));
static List<string> Named(IEnumerable<LogFileLine> files) => files.Select(f => f.Name).ToList();
Check("log: files, today and yesterday, every part, newest first (Jellyfin goes on in log_yyyyMMdd_001.log once a day's file reaches 100 MB: right after, the errors just written are in the part before)",
    string.Join(",", FilesIn(logFolder, t0, TimeZoneInfo.Utc)) == "log_20261207_002.log,log_20261207_001.log,log_20261207.log,log_20261206_001.log,log_20261206.log" && FilesIn([], t0, TimeZoneInfo.Utc).Count == 0,
    string.Join(",", FilesIn(logFolder, t0, TimeZoneInfo.Utc)));
// A logging.json of one's own names the log otherwise, or rolls it hourly: the server's files written in the last 24
// hours, newest first, after the days' logs (there for a day after the change). An older one, a conversion's log and an
// app's upload aren't read.
LogFileLine Written(string name, int hoursAgo) => LogReader.FileLine(name, 1, t0.AddHours(-hoursAgo));
var ownNames = new[] { Written("jellyfin.log", 30), Written("log_2026120711.log", 1), Written("log_2026120712.log", 0), Written("FFmpeg.Transcode-1.log", 0), Written("upload_x.log", 0), Written("log_20261101.log", 0) };
Check("log: files under another name than a day's log: the server's written in the last 24 hours, newest first, after the days' logs, which another program's in the folder mustn't crowd out",
    string.Join(",", Named(HealthRules.LogFiles(ownNames, t0, TimeZoneInfo.Utc))) == "log_20261101.log,log_2026120712.log,log_2026120711.log"
    && string.Join(",", Named(HealthRules.LogFiles(ownNames.Concat([Written("log_20261207.log", 2), Written("log_20261207_001.log", 1), Written("log_20261207_002.log", 1)]), t0, TimeZoneInfo.Utc)))
        == "log_20261207_002.log,log_20261207_001.log,log_20261207.log,log_20261101.log,log_2026120712.log,log_2026120711.log",
    string.Join(",", Named(HealthRules.LogFiles(ownNames, t0, TimeZoneInfo.Utc))));
// The files are named by the server's date: ahead of UTC, its today is UTC's tomorrow; behind it, until its midnight, its
// yesterday is UTC's day before yesterday.
var ahead = TimeZoneInfo.CreateCustomTimeZone("UTC+14", TimeSpan.FromHours(14), "UTC+14", "UTC+14");
var behind = TimeZoneInfo.CreateCustomTimeZone("UTC-5", TimeSpan.FromHours(-5), "UTC-5", "UTC-5");
var earlyUtc = new DateTime(2026, 12, 8, 2, 0, 0, DateTimeKind.Utc);
Check("log: files by the server's date: at noon UTC 14 hours ahead, its today and yesterday (UTC's tomorrow and today); at 02:00 UTC 5 hours behind, its 7th and 6th",
    string.Join(",", FilesIn(logFolder, t0, ahead)) == "log_20261208.log,log_20261207_002.log,log_20261207_001.log,log_20261207.log"
    && string.Join(",", FilesIn(logFolder, earlyUtc, behind)) == "log_20261207_002.log,log_20261207_001.log,log_20261207.log,log_20261206_001.log,log_20261206.log",
    string.Join(",", FilesIn(logFolder, t0, ahead)) + " / " + string.Join(",", FilesIn(logFolder, earlyUtc, behind)));

// ---------------- Health: findings
Check("size: words", HealthService.Size(812L * 1024 * 1024) == "812 MB" && HealthService.Size(4 * G + G / 5) == "4.2 GB" && HealthService.Size(1843L * G) == "1.8 TB");
var fine = new HealthReport { FfmpegPath = "/usr/lib/jellyfin-ffmpeg/ffmpeg" };
Check("findings: nothing wrong, nothing said", HealthService.Findings(fine, Array.Empty<(string, string, PluginStatus)>(), false).Count == 0);
var sick = new HealthReport
{
    Disks = { new DiskLine { FreeBytes = G, TotalBytes = 100 * G, Level = Level.Error, Folders = { new FolderLine { Label = "Transcodes" } } } },
    Missing = { new FolderLine { Label = "Shows", Path = "/media/shows" } },
    FailedTasks = { new TaskFailure { Name = "Scan Media Library" } },
    UncleanStarts = 2,
    LogFatal = 3,
};
var plugins = new[] { ("Broken", "1.0", PluginStatus.Malfunctioned), ("New", "2.0", PluginStatus.Restart), ("Fine", "1.0", PluginStatus.Active) };
var found = HealthService.Findings(sick, plugins, true);
Check("findings: errors before warnings", found.Count > 0 && found.TakeWhile(f => f.Level == Level.Error).Count() == found.Count(f => f.Level == Level.Error));
Check("findings: the full disk names its folders and why", found.Any(f => f.Text.StartsWith("The disk with Transcodes has 1.0 GB free of 100.0 GB.", StringComparison.Ordinal) && f.Text.Contains("playback stops", StringComparison.Ordinal)));
Check("findings: missing library asks about the mount", found.Any(f => f.Area == "Libraries" && f.Text.Contains("/media/shows", StringComparison.Ordinal) && f.Text.Contains("mounted", StringComparison.Ordinal)));
Check("findings: ffmpeg missing is an error", found.Any(f => f.Area == "Transcoding" && f.Level == Level.Error));
Check("findings: plugins", found.Any(f => f.Text.StartsWith("Broken 1.0 failed to load", StringComparison.Ordinal)) && found.Any(f => f.Text.StartsWith("New 2.0 waits for a restart", StringComparison.Ordinal)) && !found.Any(f => f.Text.StartsWith("Fine", StringComparison.Ordinal)));
Check("findings: a pending restart isn't said twice when a plugin explains it", !found.Any(f => f.Text.StartsWith("Jellyfin needs a restart", StringComparison.Ordinal)));
Check("findings: pending restart alone", HealthService.Findings(fine, Array.Empty<(string, string, PluginStatus)>(), true).Single().Text.StartsWith("Jellyfin needs a restart", StringComparison.Ordinal));
Check("findings: tasks, crashes, fatal errors", found.Any(f => f.Text.Contains("Scan Media Library", StringComparison.Ordinal)) && found.Any(f => f.Text.StartsWith("Jellyfin started 2 times", StringComparison.Ordinal)) && found.Any(f => f.Text.Contains("3 fatal errors", StringComparison.Ordinal)));
// The health alerts tell a device about a finding once, by its key: the same finding keeps its key from one check to
// the next, and a new one (a disk gone from low to full, a task failing again after it succeeded, another unclean start)
// gets a new one.
// A restart waiting, maintenance mode and the log have none: the card says the first two, and the log isn't read then.
string KeyOf(List<Finding> fs, string start) => fs.FirstOrDefault(f => f.Text.StartsWith(start, StringComparison.Ordinal))?.Key ?? "none";
Check("alerts: a key for each finding that alerts, none for a plugin waiting for a restart or the log",
    found.Where(f => f.Key is null).Select(f => f.Area).OrderBy(a => a).SequenceEqual(new[] { "Log", "Plugins" }) && KeyOf(found, "New 2.0") == "none",
    string.Join(" | ", found.Select(f => $"{f.Area}: {f.Key}")));
Check("alerts: no key for a restart waiting or maintenance mode", HealthService.Findings(fine, Array.Empty<(string, string, PluginStatus)>(), true).Single().Key is null && MaintenanceKey() is null);
string? KeyAlone(HealthReport r, params (string, string, PluginStatus)[] withPlugins) => HealthService.Findings(r, withPlugins, false).Single().Key;
string? MaintenanceKey() => KeyAlone(new HealthReport { FfmpegPath = "/ffmpeg", MaintenanceSinceUtc = DateTime.UtcNow });
HealthReport Disk(long free, Level level) => new() { FfmpegPath = "/ffmpeg", Disks = { new DiskLine { Id = "d1", FreeBytes = free, TotalBytes = 100 * G, Level = level, Folders = { new FolderLine { Label = "Movies" } } } } };
string DiskKey(long free, Level level) => KeyAlone(Disk(free, level))!;
Check("alerts: a disk's key stays as its free space changes, and changes with its level",
    DiskKey(G, Level.Error) == DiskKey(G / 2, Level.Error) && DiskKey(G, Level.Error) != DiskKey(4 * G, Level.Warning), DiskKey(G, Level.Error) + " " + DiskKey(4 * G, Level.Warning));
string UncleanKey(int count, DateTime last) => KeyAlone(new HealthReport { FfmpegPath = "/ffmpeg", UncleanStarts = count, LastUncleanStartUtc = last })!;
string PluginKey(string version) => KeyAlone(fine, ("Broken", version, PluginStatus.Malfunctioned))!;
Check("alerts: another unclean start or another version failing to load is told again",
    UncleanKey(2, t0) == UncleanKey(1, t0) && UncleanKey(2, t0) != UncleanKey(3, t0.AddHours(1))
    && PluginKey("1.0") != PluginKey("1.1"), $"{UncleanKey(2, t0)} {PluginKey("1.0")}");
// A task's runs, an hour apart, a check after each: its alert's key after each run, "-" for no alert.
string[] TaskKeys(params TaskCompletionStatus[] runs)
{
    var failingSince = new Dictionary<string, DateTime>();
    return runs.Select((status, i) =>
    {
        var last = new TaskResult { Status = status, EndTimeUtc = t0.AddHours(i) };
        var report = new HealthReport { FfmpegPath = "/ffmpeg", FailedTasks = HealthRules.FailedTasks([("id1", "Scan", last), ("id2", "Never run", null)], failingSince) };
        return HealthService.Findings(report, [], false).SingleOrDefault()?.Key ?? "-";
    }).ToArray();
}

const TaskCompletionStatus Failed = TaskCompletionStatus.Failed, Completed = TaskCompletionStatus.Completed;
var stillFailing = TaskKeys(Failed, Failed, Failed);
Check("alerts: a task that keeps failing is told once", stillFailing.Distinct().Count() == 1 && stillFailing[0] != "-", string.Join(" ", stillFailing));
var failingAgain = TaskKeys(Failed, Completed, Failed);
Check("alerts: a task that fails again after it succeeded is told again",
    failingAgain is [var firstFailure, "-", var laterFailure] && firstFailure != laterFailure, string.Join(" ", failingAgain));
Check("alerts: a run cancelled or cut short between two failures doesn't make the second a new alert",
    TaskKeys(Failed, TaskCompletionStatus.Cancelled, TaskCompletionStatus.Aborted, Failed) is [var before, "-", "-", var after] && before == after && before != "-");
var twoFailed = HealthRules.FailedTasks([("a", "Same name", new TaskResult { Status = Failed, EndTimeUtc = t0 }), ("b", "Same name", new TaskResult { Status = Failed, EndTimeUtc = t0.AddHours(1), ErrorMessage = "why" })], []);
Check("tasks: the latest failure first, with its error; two of one name are told apart",
    twoFailed.Select(t => t.EndUtc).SequenceEqual([t0.AddHours(1), t0]) && twoFailed.Select(t => t.FailingSinceUtc).SequenceEqual([t0.AddHours(1), t0]) && twoFailed[0].Error == "why");
// A part a check couldn't reach keeps the last check's alerts, marked as from an earlier check, so the card still
// tells them.
var lastAlerts = new List<AlertLine>
{
    new() { Key = "disk:d1:Warning", Text = "disk" }, new() { Key = "missing:Shows:/media/shows", Problem = true, Text = "missing" },
    new() { Key = "plugin:Broken:1.0:Malfunctioned", Problem = true, Text = "plugin" }, new() { Key = "task:Scan:1", Text = "task" },
};
var nowFound = new List<Finding> { new() { Level = Level.Warning, Key = "task:Scan:2", Text = "task again" }, new() { Level = Level.Warning, Area = "Log", Text = "no key" } };
string Published(bool storage, bool plugins, List<AlertLine>? last = null) => string.Join(",", HealthService.Publish(nowFound, last ?? lastAlerts, storage, plugins).Select(a => a.Key));
Check("alerts: a whole check tells what it found, nothing kept from the last", Published(false, false) == "task:Scan:2", Published(false, false));
Check("alerts: a storage check that didn't answer keeps the last disks and folders, problems first",
    Published(true, false) == "missing:Shows:/media/shows,task:Scan:2,disk:d1:Warning", Published(true, false));
Check("alerts: a plugin list that couldn't be read keeps the last plugins", Published(false, true) == "plugin:Broken:1.0:Malfunctioned,task:Scan:2", Published(false, true));
Check("alerts: nothing to keep before the first check", HealthService.Publish(nowFound, null, true, true).Select(a => a.Key).SequenceEqual(new[] { "task:Scan:2" }));
var kept = HealthService.Publish(nowFound, lastAlerts, true, false).Single(a => a.Key.StartsWith("disk:", StringComparison.Ordinal));
var keptAgain = HealthService.Publish(nowFound, new List<AlertLine> { kept }, true, false).Single(a => a.Key.StartsWith("disk:", StringComparison.Ordinal));
Check("alerts: what is kept says it is from an earlier check, once", kept.Text == "disk (From an earlier check.)" && keptAgain.Text == kept.Text, keptAgain.Text);
var unreadReport = new HealthReport { FfmpegPath = "/ffmpeg", UnreadTasks = { new() { Name = "Scan" }, new() { Name = "Clean", FailingSinceUtc = new DateTime(1) } } };
var unreadFound = HealthService.Findings(unreadReport, [], false);
Check("health: a task whose last result couldn't be read is said, an alert only when it was failing, and then the same one",
    unreadFound is [{ Level: Level.Warning, Key: null } unreadLine, { Key: "task:Clean:1" }] && unreadLine.Text.Contains("Scan", StringComparison.Ordinal));
var hjson = JsonSerializer.Serialize(new HealthReport());
Check("health: serialises", hjson.Contains("\"Findings\"", StringComparison.Ordinal));

// ---------------- Maintenance mode (pure)
Check("maint: BaseUrl taken off", MaintenanceRules.Relative("/jellyfin/Users/Me", "/jellyfin") == "/Users/Me" && MaintenanceRules.Relative("/jellyfin/Users/Me", "jellyfin/") == "/Users/Me");
Check("maint: no BaseUrl, or another path", MaintenanceRules.Relative("/Users/Me", "") == "/Users/Me" && MaintenanceRules.Relative("/jellyfinx/a", "/jellyfin") == "/jellyfinx/a" && MaintenanceRules.Relative("/jellyfin", "/jellyfin") == "/");
Check("maint: the web client's files, the plugin's own and the sign-in page's are open", new[] { "/web/", "/web/main.jellyfin.bundle.js", "/ServerControlInterface/Maintenance", "/ServerControlInterface/sci.js", "/System/Info/Public", "/Branding/Configuration", "/" }.All(p => MaintenanceRules.AlwaysOpen("GET", p)));
Check("maint: signing out is open, other requests aren't", MaintenanceRules.AlwaysOpen("POST", "/Sessions/Logout") && !MaintenanceRules.AlwaysOpen("GET", "/Sessions/Logout")
    && !new[] { "/Items", "/Videos/abc/stream", "/socket", "/System/Configuration", "/Users/abc", "/webx" }.Any(p => MaintenanceRules.AlwaysOpen("GET", p)));
Check("maint: the sign-in check as a page loads is open, so nobody is signed out", MaintenanceRules.AlwaysOpen("GET", "/System/Info") && MaintenanceRules.AlwaysOpen("GET", "/Users/Me")
    && !MaintenanceRules.AlwaysOpen("POST", "/Users/Me"));
Check("maint: the reports that end playback are open (the stream stopped, its conversion stopped); the progress reports aren't",
    MaintenanceRules.AlwaysOpen("POST", "/Sessions/Playing/Stopped") && MaintenanceRules.AlwaysOpen("delete", "/videos/activeencodings")
    && !MaintenanceRules.AlwaysOpen("POST", "/Sessions/Playing/Progress") && !MaintenanceRules.AlwaysOpen("POST", "/Sessions/Playing") && !MaintenanceRules.AlwaysOpen("GET", "/Sessions/Playing/Stopped")
    && !MaintenanceRules.AlwaysOpen("GET", "/Videos/ActiveEncodings"));
Check("maint: the old stop reports older clients send are open (DELETE PlayingItems/{itemId} and Users/{userId}/PlayingItems/{itemId}, a slash at the end too); their start and progress reports aren't",
    MaintenanceRules.AlwaysOpen("DELETE", "/PlayingItems/abc") && MaintenanceRules.AlwaysOpen("delete", "/users/7d1e2c5a9b8f4e3d8c7b6a5f4e3d2c1b/playingitems/abc/")
    && !MaintenanceRules.AlwaysOpen("POST", "/PlayingItems/abc") && !MaintenanceRules.AlwaysOpen("POST", "/Users/u/PlayingItems/abc") && !MaintenanceRules.AlwaysOpen("POST", "/PlayingItems/abc/Progress")
    && !MaintenanceRules.AlwaysOpen("DELETE", "/PlayingItems/abc/Progress") && !MaintenanceRules.AlwaysOpen("DELETE", "/PlayingItems") && !MaintenanceRules.AlwaysOpen("DELETE", "/PlayingItems//")
    && !MaintenanceRules.AlwaysOpen("DELETE", "/Users//PlayingItems/abc") && !MaintenanceRules.AlwaysOpen("DELETE", "/Users/u/PlayingItems/abc//") && !MaintenanceRules.AlwaysOpen("DELETE", "/Items/u/PlayingItems/abc")
    && !MaintenanceRules.AlwaysOpen("DELETE", "/Users/u/PlayedItems/abc") && !MaintenanceRules.AlwaysOpen("DELETE", "/x/PlayingItems/abc/y"));
Check("maint: the named routes that stay open take a slash at the end too, as Jellyfin's routing does (a stop report sent so isn't refused); two aren't one",
    MaintenanceRules.AlwaysOpen("POST", "/Sessions/Playing/Stopped/") && MaintenanceRules.AlwaysOpen("DELETE", "/Videos/ActiveEncodings/") && MaintenanceRules.AlwaysOpen("POST", "/Sessions/Logout/")
    && MaintenanceRules.AlwaysOpen("GET", "/System/Info/") && MaintenanceRules.AlwaysOpen("GET", "/Users/Me/") && MaintenanceRules.AlwaysOpen("GET", "/System/Info/Public/")
    && !MaintenanceRules.AlwaysOpen("POST", "/Sessions/Playing/Stopped//") && !MaintenanceRules.AlwaysOpen("GET", "/Sessions/Playing/Stopped/"));
Check("maint: sign-in found", MaintenanceRules.IsSignIn("POST", "/Users/AuthenticateByName") && MaintenanceRules.IsSignIn("post", "/users/authenticatebyname") && !MaintenanceRules.IsSignIn("GET", "/Users/AuthenticateByName")
    && MaintenanceRules.IsSignIn("POST", "/Users/AuthenticateWithQuickConnect"));
Check("maint: asking for a Quick Connect code is open (an administrator can want one where a viewer is signed in); authorizing one isn't",
    MaintenanceRules.AlwaysOpen("GET", "/QuickConnect/Enabled") && MaintenanceRules.AlwaysOpen("POST", "/QuickConnect/Initiate") && MaintenanceRules.AlwaysOpen("GET", "/QuickConnect/Connect")
    && !MaintenanceRules.AlwaysOpen("POST", "/QuickConnect/Authorize") && !MaintenanceRules.AlwaysOpen("GET", "/QuickConnect/Initiate"));
var someUser = Guid.NewGuid();
Check("maint: a sign-in by id (Jellyfin 12.4's old Users/{id}/Authenticate, any form of id) and with a slash at the end found; not another path",
    MaintenanceRules.IsSignIn("POST", $"/Users/{someUser:N}/Authenticate") && MaintenanceRules.IsSignIn("POST", $"/users/{someUser:B}/authenticate/") && MaintenanceRules.IsSignIn("POST", "/Users/AuthenticateByName/")
    && !MaintenanceRules.IsSignIn("GET", $"/Users/{someUser:N}/Authenticate") && !MaintenanceRules.IsSignIn("POST", "/Users/me/Authenticate") && !MaintenanceRules.IsSignIn("POST", $"/Users/{someUser:N}/Password")
    && !MaintenanceRules.IsSignIn("POST", "/Users/AuthenticateByName//") && !MaintenanceRules.IsSignIn("POST", "/Users//Authenticate"));
var film = Guid.NewGuid();
var finishing = new List<FinishingDevice> { new() { DeviceId = "tv", UserId = someUser, Tokens = ["playing", "before"], ItemId = film.ToString("N"), LastSeenUtc = t0 } };
var anotherUser = Guid.NewGuid();
bool LetsAs(bool signedIn, string? token, string? device, string method, string path, Guid? user = null, bool privileged = false, string? playback = null)
{
    var account = new User("someone", "provider", "reset") { Id = user ?? someUser };
    return MaintenanceRules.Passes(new AuthorizationInfo { IsAuthenticated = signedIn, Token = token, DeviceId = device, User = account }, privileged, method, path, playback, finishing);
}

bool Lets(string? token, string? device, Guid? stream = null, Guid? user = null) => LetsAs(true, token, device, "GET", stream is null ? "/UserViews" : $"/Videos/{stream}/stream", user);
Check("maint: anonymous, administrators and the sign-ins a finishing device plays with pass",
    LetsAs(false, null, null, "GET", "/UserViews") && LetsAs(true, "x", "x", "GET", "/UserViews", anotherUser, true) && Lets("playing", "tv") && Lets("before", "tv"));
Check("maint: another sign-in doesn't, whatever device it names or stream it asks for", !Lets("other", "phone") && !Lets("other", "tv") && !Lets("other", "phone", film) && !Lets("", "tv") && !Lets(null, "tv"));
Check("maint: that sign-in from a device that isn't the one finishing (the phone that started a Chromecast) passes for the item's stream alone",
    Lets("playing", "phone", film) && !Lets("playing", "phone") && !Lets("playing", "phone", Guid.NewGuid()) && !Lets("playing", null));
bool Reports(string path, string method = "POST", string? device = "tv", Guid? user = null) => LetsAs(true, "other", device, method, path, user);
Check("maint: the finishing device's progress reports pass with any sign-in of its user's (a Chromecast takes the last phone's): not a start, nor from another device or another user",
    Reports("/Sessions/Playing/Progress") && Reports("/sessions/playing/ping/") && !Reports("/Sessions/Playing") && !Reports("/Sessions/Playing/Progress", "GET")
    && !Reports("/Sessions/Playing/Progress", device: "phone") && !Reports("/Sessions/Playing/Progress", user: anotherUser));
finishing[0].PlaySessionId = "this one";
bool Plays(string? playback, Guid? stream = null, Guid? user = null) => LetsAs(true, "other", "phone", "GET", $"/Videos/{stream ?? film}/hls1/main/0.ts", user, playback: playback);
Check("maint: the item's stream passes with any sign-in of its user's when it names the finishing device's playback: not another playback, item or user",
    Plays("this one") && !Plays("another") && !Plays("") && !Plays(null) && !Plays("this one", Guid.NewGuid()) && !Plays("this one", user: anotherUser) && !LetsAs(true, "other", "tv", "GET", "/UserViews", playback: "this one"));
finishing[0].PlaySessionId = null;
Check("maint: a finishing device with no playback's id lets none by for naming none", !Plays(null) && !Plays(""));
finishing[0].Tokens = [];
Check("maint: while a finishing device's sign-in isn't known yet, its user's pass so, nobody else's",
    Lets("any", "tv") && Lets("any", "phone", film) && !Lets("any", "phone") && !Lets("any", "tv", user: anotherUser) && !Lets("any", "phone", film, anotherUser));
Check("maint: the item of a stream: a read under /Videos/{id}/ or /Audio/{id}/, any form of id, nothing else",
    MaintenanceRules.StreamItem("GET", $"/videos/{someUser}/hls1/main/0.ts") == someUser && MaintenanceRules.StreamItem("HEAD", $"/Audio/{someUser:N}/universal") == someUser
    && MaintenanceRules.StreamItem("POST", $"/Videos/{someUser}/AlternateSources") is null && MaintenanceRules.StreamItem("GET", $"/Items/{someUser}/PlaybackInfo") is null && MaintenanceRules.StreamItem("GET", "/Videos") is null
    && MaintenanceRules.StreamItem("GET", "/Videos/x/stream") is null);
(string, Guid, string)[] playing = [("tv", someUser, film.ToString("N"))];
Check("maint: still on its item, kept and seen", MaintenanceRules.Prune(finishing, playing, t0.AddMinutes(30)).Count == 0 && finishing[0].LastSeenUtc == t0.AddMinutes(30));
Check("maint: paused or between, kept within the grace", MaintenanceRules.Prune(finishing, [], t0.AddMinutes(31)).Count == 0 && finishing.Count == 1);
Check("maint: nothing for 2 minutes, done", MaintenanceRules.Prune(finishing, [], t0.AddMinutes(32)).Count == 1 && finishing.Count == 0);
var binge = new List<FinishingDevice> { new() { DeviceId = "tv", UserId = someUser, ItemId = "pilot", LastSeenUtc = t0 } };
Check("maint: the next episode ends its pass", MaintenanceRules.Prune(binge, [("tv", someUser, "episode2")], t0.AddSeconds(10)).Single().ItemId == "pilot" && binge.Count == 0);
Check("maint: turns off at its time", MaintenanceRules.Expired(new MaintenanceState { On = true, UntilUtc = t0 }, t0) && !MaintenanceRules.Expired(new MaintenanceState { On = true, UntilUtc = t0 }, t0.AddSeconds(-1))
    && !MaintenanceRules.Expired(new MaintenanceState { On = true }, t0.AddYears(1)) && !MaintenanceRules.Expired(new MaintenanceState { On = false, UntilUtc = t0 }, t0));
Check("maint: message trimmed, cut, or the default", MaintenanceRules.CleanMessage("  Back at 9  ") == "Back at 9" && MaintenanceRules.CleanMessage(" ") == MaintenanceRules.DefaultMessage
    && MaintenanceRules.CleanMessage(new string('x', 900)).Length == MaintenanceRules.MaxMessage);
Check("maint: the script added with m=1 while on", ScriptInjectionStartupFilter.Inject(Page, "1", config, true).Contains("alerts=1&m=1\"", StringComparison.Ordinal) && !injected.Contains("m=1", StringComparison.Ordinal));
Check("maint: the script is wanted while on, even with every part off", ScriptInjectionStartupFilter.Wanted(new PluginConfiguration { ReplaceRestartButton = false, ShowRestartCard = false, HealthAlerts = false }, true));
var maintReport = new HealthReport { FfmpegPath = "/ffmpeg", CheckedUtc = t0, MaintenanceSinceUtc = t0.AddHours(-30) };
var maintFinding = HealthService.Findings(maintReport, Array.Empty<(string, string, PluginStatus)>(), false).Single();
Check("health: maintenance mode on is a thing to look at, with how long when long", maintFinding.Level == Level.Warning && maintFinding.Text.StartsWith("Maintenance mode is on for 30 hours", StringComparison.Ordinal), maintFinding.Text);
var stateJson = JsonSerializer.Serialize(new MaintenanceState { On = true, Mode = "finish", Message = "Back soon", By = "admin", SinceUtc = t0, UntilUtc = t0.AddHours(1), Finishing = { new FinishingDevice { DeviceId = "tv" } } });
Check("maint: the state round-trips, without the devices finishing (a restart ends their playback)", JsonSerializer.Deserialize<MaintenanceState>(stateJson) is { On: true, Mode: "finish", Message: "Back soon", By: "admin", Finishing.Count: 0 } read
    && read.SinceUtc == t0 && read.UntilUtc == t0.AddHours(1) && !stateJson.Contains("tv", StringComparison.Ordinal), stateJson);

// ---------------- The log reader (pure)
const string LogText =
    "[2026-12-07 08:00:00.000 +00:00] [INF] [1] Main: Jellyfin version: \"12.4.0\"\n" +
    "[2026-12-07 08:00:01.000 +00:00] [DBG] [2] Emby.Server.Implementations.Thing: quiet detail\n" +
    "[2026-12-07 08:01:00.000 +00:00] [ERR] [12] MediaBrowser.Providers.Manager.ProviderManager: Error downloading image\n" +
    "System.Net.Http.HttpRequestException: Connection refused\n" +
    "   at System.Net.Http.Something()\n" +
    "[2026-12-07 08:02:00.000 +00:00] [WRN] [13] Jellyfin.Server.Startup: Slow start\r\n" +
    "[2026-12-07 08:03:00.000 +00:00] [FTL] [1] Main: Database is locked\n" +
    "[2026-12-07 08:04:00.000 +00:00] [INF] [1] Main: still writ";
LogPage ReadLog(string text, string? level = null, string? q = null, long? before = null, long? after = null, int limit = 100, string? mark = null, long? last = null)
    => LogReader.Read(new MemoryStream(System.Text.Encoding.UTF8.GetBytes(text)), "log_20261207.log", level, q, before, after, limit, mark, last: last);
var all = ReadLog(LogText);
Check("log: entries newest first, an unfinished last line left out", all.Entries.Count == 5 && all.Entries[0].Message == "Database is locked" && all.Entries[^1].Message.StartsWith("Jellyfin version", StringComparison.Ordinal),
    string.Join(" | ", all.Entries.Select(e => e.Message)));
var err = all.Entries.Single(e => e.Level == "Error");
Check("log: an error keeps its exception and stack as detail", err.Detail == "System.Net.Http.HttpRequestException: Connection refused\n   at System.Net.Http.Something()" && err.Source == "ProviderManager"
    && err.FullSource == "MediaBrowser.Providers.Manager.ProviderManager" && err.Time == "2026-12-07 08:01:00.000 +00:00", err.Detail);
Check("log: a Windows line end taken off", all.Entries.Single(e => e.Level == "Warning").Message == "Slow start");
Check("log: offsets are where entries start in bytes", all.Entries[^1].Offset == 0 && all.Entries.Single(e => e.Level == "Debug").Offset == LogText.IndexOf("[2026-12-07 08:00:01", StringComparison.Ordinal));
Check("log: level filter", string.Join(",", ReadLog(LogText, "Warning").Entries.Select(e => e.Level)) == "Fatal,Warning,Error");
Check("log: search in message, source and detail, any case", ReadLog(LogText, q: "STARTUP").Entries.Single().Level == "Warning" && ReadLog(LogText, q: "connection refused").Entries.Single().Level == "Error"
    && ReadLog(LogText, q: "nothing like this").Entries.Count == 0);
var firstTwo = ReadLog(LogText, limit: 2);
Check("log: a page of the newest, saying more are older", firstTwo.Entries.Count == 2 && firstTwo.More && firstTwo.Entries[0].Level == "Fatal");
var olderPage = ReadLog(LogText, before: firstTwo.Entries[^1].Offset, limit: 2);
Check("log: paging back from the last entry shown", olderPage.Entries.Count == 2 && olderPage.Entries[0].Level == "Error" && olderPage.More && !ReadLog(LogText, before: olderPage.Entries[^1].Offset, limit: 2).More);
var grown = LogText + "ing\n[2026-12-07 08:05:00.000 +00:00] [ERR] [1] Main: New error\nSystem.Exception: boom\n";
var followed = ReadLog(grown, after: all.Last);
Check("log: following from the last entry read: it again (finished now), and the new ones", followed.Entries.Count == 3 && followed.Entries[0].Message == "New error" && followed.Entries[0].Detail == "System.Exception: boom"
    && followed.Entries[2].Offset == all.Last && followed.Entries[2].Level == "Fatal", string.Join(" | ", followed.Entries.Select(e => e.Message)));
var quiet = ReadLog(grown, "Fatal", after: all.Last);
Check("log: a quiet filter still moves on to the last entry read", quiet.Entries.Single().Level == "Fatal" && quiet.Last == grown.IndexOf("[2026-12-07 08:05", StringComparison.Ordinal));
// The entry asked from is told by its mark: there still, also once it has grown, or another (or none) in its place.
var errorNow = all.Entries.Single(e => e.Level == "Error");
bool Gone(string text, string? mark, long? before = null, long? after = null, long? last = null) => ReadLog(text, "Fatal", before: before, after: after, mark: mark, last: last).Replaced;
var otherFile = LogText.Replace("Database is locked", "Database is closed", StringComparison.Ordinal) + "and a good deal longer\n";
Check("log: an entry asked from with its mark: still there, grown or hidden by a filter; replaced by another at the same place, in a larger file, cut off, or asked without a mark",
    all.LastMark == all.Entries[0].Mark && !Gone(grown, all.LastMark, after: all.Last) && !Gone(LogText, errorNow.Mark, before: errorNow.Offset)
    && Gone(otherFile, all.LastMark, after: all.Last) && Gone("short\n" + LogText, all.LastMark, after: all.Last) && Gone(LogText[..100], all.LastMark, after: all.Last)
    && Gone("short\n" + LogText, errorNow.Mark, before: errorNow.Offset) && !Gone(otherFile, null, after: all.Last) && Gone(string.Empty, all.LastMark, after: all.Last)
    && !Gone(grown, all.LastMark, last: all.Last) && Gone(otherFile, all.LastMark, last: all.Last));
var followedFew = ReadLog(grown, after: all.Last, limit: 1);
Check("log: following keeps the newest entries up to the limit, saying some were left out; it still moves on to the last entry read",
    followedFew.Entries.Count == 1 && followedFew.Entries[0].Message == "New error" && followedFew.More && followedFew.Last == followed.Last && !followed.More,
    $"{followedFew.Entries.Count} more={followedFew.More} last={followedFew.Last}/{followed.Last}");
// A file that grew by more than can be read since the offset followed: only its last MaxRead bytes, the first (cut) line
// left out, and the page told entries were left out. Long lines of filler between, so it reads fast.
var oldEntry = "[2026-12-07 08:00:00.000 +00:00] [INF] [1] Main: before the gap\n";
var newEntry = "[2026-12-07 09:00:00.000 +00:00] [INF] [1] Main: after the gap\n";
var filler = new string('x', 1024 * 1024 - 1) + "\n";
var hugeLog = new MemoryStream((int)LogReader.MaxRead + 4 * filler.Length);
hugeLog.Write(System.Text.Encoding.UTF8.GetBytes(oldEntry));
var fillerBytes = System.Text.Encoding.UTF8.GetBytes(filler);
for (var i = 0; i <= LogReader.MaxRead / fillerBytes.Length; i++)
{
    hugeLog.Write(fillerBytes);
}

hugeLog.Write(System.Text.Encoding.UTF8.GetBytes(newEntry));
var newAt = hugeLog.Length - System.Text.Encoding.UTF8.GetByteCount(newEntry);
var acrossTheGap = LogReader.Read(hugeLog, "log_20261207.log", null, "Main", null, 0, 100);
var oldMark = LogReader.Read(new MemoryStream(System.Text.Encoding.UTF8.GetBytes(oldEntry)), "log_20261207.log", null, null, null, null, 1).LastMark;
bool[] ReplacedFar(string? mark) => [LogReader.Read(hugeLog, "log_20261207.log", null, "Main", null, 0, 100, mark).Replaced, LogReader.Read(hugeLog, "log_20261207.log", null, "Main", null, null, 100, mark, last: 0).Replaced];
var (farStays, farGone) = (ReplacedFar(oldMark).All(r => !r), ReplacedFar("another").All(r => r));
hugeLog.Dispose();
Check("log: following a file grown by more than it reads: only the newest part read, saying entries were left out, and still whether the entry followed from is there",
    farStays && farGone && acrossTheGap.Entries.Count == 1 && acrossTheGap.Entries[0].Message == "after the gap" && acrossTheGap.More && acrossTheGap.Last == newAt,
    string.Join(" | ", acrossTheGap.Entries.Select(e => e.Message)) + $" more={acrossTheGap.More} last={acrossTheGap.Last}/{newAt}");
Check("log: size for following on", all.Size == System.Text.Encoding.UTF8.GetByteCount(LogText));
var ffmpegLog = LogReader.Read(new MemoryStream(System.Text.Encoding.UTF8.GetBytes("ffmpeg version 7.1\n\nStream #0:0: Video: h264\n")), "FFmpeg.Transcode-x.log", "Error", null, null, null, 100);
Check("log: another format: each line an entry without a level, shown at every level", ffmpegLog.Entries.Count == 2 && ffmpegLog.Entries.All(e => e.Level is null) && ffmpegLog.Entries[0].Message.StartsWith("Stream", StringComparison.Ordinal));
var big = new string('x', 10000);
var long1 = ReadLog("[2026-12-07 08:00:00.000 +00:00] [ERR] [1] Main: " + big + "\n" + string.Join("\n", Enumerable.Repeat(big, 3)) + "\n");
Check("log: long messages and details cut", long1.Entries[0].Message.Length == LogReader.MaxMessage + 1 && long1.Entries[0].Detail!.Length <= LogReader.MaxDetail + 1);
var deep = "[2026-12-07 08:00:00.000 +00:00] [ERR] [1] Main: " + big + " endofline\n" + big + "\n   ---> disk image is malformed\n[2026-12-07 08:01:00.000 +00:00] [INF] [1] Main: next\n";
Check("log: a search finds words past what the page shows of a long entry", ReadLog(deep, q: "MALFORMED").Entries.Count == 1 && ReadLog(deep, q: "endofline").Entries.Count == 1 && ReadLog(deep, q: "nowhere").Entries.Count == 0);
LogPage ReadAs(string name) => LogReader.Read(new MemoryStream(System.Text.Encoding.UTF8.GetBytes("one\ntwo")), name, null, null, null, null, 100);
Check("log: an app's uploaded log is shown to its last line, ended or not; Jellyfin's own, still being written, isn't",
    ReadAs("upload_App_1.0_1_a.log").Entries.Count == 2 && ReadAs("log_20261207.log").Entries.Count == 1);
Check("log: only bare log names", LogReader.SafeName("log_20261207.log") && LogReader.SafeName("FFmpeg.Transcode-2026.log") && !LogReader.SafeName("../config/system.xml") && !LogReader.SafeName("a/log.log")
    && !LogReader.SafeName(".jellyfin-log") && !LogReader.SafeName("data.db") && !LogReader.SafeName(null));
Check("log: levels from what a page sends", LogReader.MinLevel("warning") == "Warning" && LogReader.MinLevel("") is null && LogReader.MinLevel("loud") is null);
Check("log: the newest of Jellyfin's own logs first", LogReader.Newest(new[] {
    new LogFileLine { Name = "FFmpeg.Transcode-z.log", Kind = "ffmpeg", ModifiedUtc = t0.AddHours(2) },
    new LogFileLine { Name = "log_20261206.log", Kind = "server", ModifiedUtc = t0.AddDays(-1) },
    new LogFileLine { Name = "log_20261207.log", Kind = "server", ModifiedUtc = t0 } }) == "log_20261207.log" && LogReader.KindOf("FFmpeg.Transcode-z.log") == "ffmpeg");
// The folder's other files, from Jellyfin 12.4: a Live TV recording's ffmpeg log (src/Jellyfin.LiveTv/IO/EncodedRecorder.cs:99)
// and an app's uploaded log (MediaBrowser.Controller/ClientEvent/ClientEventLogger.cs:27). Every other file is Jellyfin's
// own; Health picks days' logs from them, those the page words by their day and part, when there are any.
string[] otherLogs = ["record-transcode-0c6d1b9a-2f3e-4d5c-8b7a-1e2f3a4b5c6d.txt", "upload_Jellyfin Android_2.7.3_20261219083000_0123456789abcdef0123456789abcdef.log", "notes.txt"];
var kinds = string.Join(",", otherLogs.Select(LogReader.KindOf));
var countedAsServer = string.Join(",", logFolder.Where(n => LogReader.KindOf(n) == "server"));
// A logging.json of one's own may roll by another interval than the day (Jellyfin 12.4 reads one from the config folder:
// Jellyfin.Server/Program.cs:403); Serilog then stamps the names yyyyMMddHHmm, yyyyMMddHH, yyyyMM, yyyy, or nothing.
// Jellyfin's own logs still, the page's newest and followed, and read by Health; only a day's file is worded as its day.
string[] otherIntervals = ["log_202612201405.log", "log_2026122014.log", "log_2026122014_001.log", "log_202612.log", "log_2026.log", "log_.log"];
var intervalKinds = string.Join(",", otherIntervals.Select(LogReader.KindOf));
var hourLine = LogReader.FileLine("log_2026122014.log", 1, t0);
// ...or writes Jellyfin's log under a name of its own: still Jellyfin's, as every file but the known others.
var ownName = string.Join(",", new[] { "jellyfin_20261220.log", "log-.txt" }.Select(LogReader.KindOf));
Check("log: Jellyfin's log under a name of one's own is Jellyfin's", ownName == "server,server", ownName);
// The newest of them: a day's log whenever there is one, so a file of anyone's written since (a tool's log) isn't taken
// for today's; a log under a name of one's own when there is none.
var stray = LogReader.FileLine("mytool.log", 1, t0.AddMinutes(1));
var newestWithDay = LogReader.Newest(new[] { LogReader.FileLine("log_20261207.log", 1, t0), stray });
var newestOwnName = LogReader.Newest(new[] { LogReader.FileLine("jellyfin_20261207.log", 1, t0), LogReader.FileLine("jellyfin_20261206.log", 1, t0.AddDays(-1)) });
Check("log: the newest is a day's log whenever there is one, else the newest of the others", newestWithDay == "log_20261207.log" && newestOwnName == "jellyfin_20261207.log",
    $"{newestWithDay} / {newestOwnName}");
// Two logs side by side: all of it, and its errors alone. The one followed stays, until another is written a while later.
LogFileLine[] Beside(int seconds) => [LogReader.FileLine("jellyfin.log", 1, t0), LogReader.FileLine("errors.log", 1, t0.AddSeconds(seconds))];
Check("log: following one of two logs written side by side stays with it; one written a minute later takes over, a day's log at once",
    LogReader.Newest(Beside(1), "jellyfin.log") == "jellyfin.log" && LogReader.Newest(Beside(1)) == "errors.log" && LogReader.Newest(Beside(60), "jellyfin.log") == "errors.log"
        && LogReader.Newest(new[] { LogReader.FileLine("log_20261207.log", 1, t0), LogReader.FileLine("log_20261207_001.log", 1, t0.AddSeconds(1)) }, "log_20261207.log") == "log_20261207_001.log");
Check("log: names rolled by another interval are Jellyfin's own, with no day to word them by; Health reads them",
    intervalKinds == "server,server,server,server,server,server" && hourLine is { Kind: "server", Day: null } && HealthRules.LogFiles(otherIntervals.Select(n => LogReader.FileLine(n, 1, t0)), t0, TimeZoneInfo.Utc).Count == otherIntervals.Length,
    $"{intervalKinds} / {hourLine.Kind} {hourLine.Day} {hourLine.Part}");
var partLine = LogReader.FileLine("log_20261207_002.log", 1, t0);
var otherLine = LogReader.FileLine("log_20261207_x.log", 1, t0);
Check("log: Jellyfin's own logs: a recording's ffmpeg log is a conversion's, an app's uploaded log is neither, the rest Jellyfin's; Health picks days' logs when there are any; the day and part from the name",
    kinds == "ffmpeg,other,server" && countedAsServer == "log_20261206.log,log_20261206_001.log,log_20261207.log,log_20261207_001.log,log_20261207_002.log,log_20261208.log,log_20261205_003.log,log_20261207_x.log"
    && FilesIn(logFolder, t0, TimeZoneInfo.Utc).All(n => LogReader.KindOf(n) == "server")
    && partLine is { Kind: "server", Day: "20261207", Part: 2 } && otherLine is { Kind: "server", Day: null, Part: null },
    $"{kinds} / {countedAsServer} / {partLine.Day} {partLine.Part} / {otherLine.Kind} {otherLine.Day} {otherLine.Part}");
// In an order that is neither the names' nor its reverse, so an order that keeps ties as they came doesn't pass by luck.
LogFileLine[] logFiles =
[
    new() { Name = "log_20261207.log", ModifiedUtc = t0 }, new() { Name = "log_20261206.log", ModifiedUtc = t0.AddDays(-1) }, new() { Name = "log_20261207_002.log", ModifiedUtc = t0 },
    new() { Name = "log_20261207_001.log", ModifiedUtc = t0 }, new() { Name = "log_20261208.log", ModifiedUtc = t0.AddHours(2) }
];
var orderedLogs = string.Join(",", LogReader.Ordered(logFiles).Select(f => f.Name));
Check("log: files newest first by write time, then by name (one write time, a copy or a restore: a day's later part first), the newest picked the same way",
    orderedLogs == "log_20261208.log,log_20261207_002.log,log_20261207_001.log,log_20261207.log,log_20261206.log" && LogReader.Newest(logFiles.Where(f => f.ModifiedUtc == t0)) == "log_20261207_002.log", orderedLogs);
// The server's clock put back (its time zone changed, say): the day's log still written is the newest, whatever its name. And one
// whose write time can't be read comes where its name puts it: yesterday's not before today's, nor part 0 before part 1.
string OrderOf(params (string Name, DateTime? At)[] those)
{
    var lines = those.Select(f => LogReader.FileLine(f.Name, 1, f.At)).ToArray();
    return string.Join(",", LogReader.Ordered(lines).Select(f => f.Name["log_2026".Length..^4])) + " " + LogReader.Newest(lines);
}

string[] orders =
[
    OrderOf(("log_20261208.log", t0.AddHours(-3)), ("log_20261207.log", t0)),
    OrderOf(("log_20261206.log", t0.AddDays(-1)), ("log_20261207.log", null)),
    OrderOf(("log_20261206.log", null), ("log_20261205.log", t0.AddDays(-2)), ("log_20261207.log", t0)),
    OrderOf(("log_20261207.log", null), ("log_20261206.log", t0.AddDays(-1)), ("log_20261207_001.log", t0))
];
Check("log: the newest day's log is the one written last, and one whose write time isn't known goes by its name",
    orders.SequenceEqual(["1207,1208 log_20261207.log", "1207,1206 log_20261207.log", "1207,1206,1205 log_20261207.log", "1207_001,1207,1206 log_20261207_001.log"]), string.Join(" | ", orders));

// ---------------- AtomicFile
var atomicDir = Directory.CreateTempSubdirectory("sci-atomic-").FullName;
var atomicPath = Path.Combine(atomicDir, "sub", "state.json");
Jellyfin.Plugin.ServerControlInterface.AtomicFile.Write(atomicPath, Encoding.UTF8.GetBytes("one"));
Jellyfin.Plugin.ServerControlInterface.AtomicFile.Write(atomicPath, Encoding.UTF8.GetBytes("two"));
var leftover = atomicPath + ".0123.tmp"; // an interrupted write's, from an hour ago; a recent one may be another copy's
var recent = atomicPath + ".4567.tmp";
File.WriteAllText(leftover, "old");
File.SetLastWriteTimeUtc(leftover, DateTime.UtcNow.AddHours(-1));
File.WriteAllText(recent, "new");
Jellyfin.Plugin.ServerControlInterface.AtomicFile.Write(atomicPath, Encoding.UTF8.GetBytes("two"));
Check("atomic file: an old leftover removed, a recent one left", !File.Exists(leftover) && File.Exists(recent));
File.Delete(recent);
Directory.CreateDirectory(Path.Combine(atomicDir, "taken")); // a folder where the file would go: the move fails
var atomicFailed = false;
try { Jellyfin.Plugin.ServerControlInterface.AtomicFile.Write(Path.Combine(atomicDir, "taken"), Encoding.UTF8.GetBytes("x")); } catch (IOException) { atomicFailed = true; } catch (UnauthorizedAccessException) { atomicFailed = true; }
Check("atomic file: written, its folder made, replaced; a failed move throws and leaves no temporary file",
    File.ReadAllText(atomicPath) == "two" && atomicFailed && Directory.GetFiles(atomicDir, "*.tmp", SearchOption.AllDirectories).Length == 0,
    string.Join(",", Directory.GetFiles(atomicDir, "*", SearchOption.AllDirectories)));
Directory.Delete(atomicDir, true);

await Services.Run(Check);
await Updates.Run(Check);
await Backups.Run(Check);
await PutBack.Run(Check);
await Upload.Run(Check);
await IndexPage.Run(Check);
await MaintenanceGate.Run(Check);
await Playback.Run(Check);
await TwoCopies.Run(Check);

Console.WriteLine($"\n{pass} passed, {fail} failed · {scriptSize}");
return fail == 0 ? 0 : 1;
