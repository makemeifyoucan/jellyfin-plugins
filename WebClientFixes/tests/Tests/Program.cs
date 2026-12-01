using System.Net;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Security.Claims;
using System.Text;
using Jellyfin.Plugin.WebClientFixes;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Web;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

int pass = 0, fail = 0;
void Check(string name, bool ok, string? detail = null)
{
    if (ok) { pass++; } else { fail++; Console.WriteLine($"FAIL {name} {detail}"); }
}

// ---------------- Settings -> fixes in the script URL
var cfg = Plugin.Config;
Check("config: all on by default", string.Join(",", cfg.EnabledFixes()) == "stale-player,nowplaying-stop,wake-audio,native-subtitles");
cfg.FixNowPlayingStop = false;
Check("config: one off", string.Join(",", cfg.EnabledFixes()) == "stale-player,wake-audio,native-subtitles");
cfg.FixNowPlayingStop = true;
cfg.FixNativeSubtitles = false;
Check("0.10: native-subtitles has its own switch", string.Join(",", cfg.EnabledFixes()) == "stale-player,nowplaying-stop,wake-audio");
cfg.FixNativeSubtitles = true;

// ---------------- Inject (pure)
const string Page = "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><script defer src=\"main.jellyfin.bundle.js\"></script></head><body><div id=\"reactRoot\"></div></body></html>";
var injected = FixesInjectionStartupFilter.Inject(Page, "1.0.0.0", new[] { "stale-player", "wake-audio" });
Check("inject: tag with version and fixes", injected.Contains("<script defer src=\"../WebClientFixes/fixes.js?v=1.0.0.0&f=stale-player,wake-audio\"></script>", StringComparison.Ordinal), injected);
Check("inject: ahead of jellyfin-web", injected.IndexOf("fixes.js", StringComparison.Ordinal) < injected.IndexOf("main.jellyfin.bundle.js", StringComparison.Ordinal));
Check("inject: once", FixesInjectionStartupFilter.Inject(injected, "1.0.0.0", new[] { "x" }) == injected);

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
Check("log: every fix listed, untouched ones with no time", log.Status().Count == 4 && log.Status().Single(s => s.Id == "wake-audio").LastUtc is null);
var subsLogger = new ListLogger();
Check("0.10: native-subtitles reports are kept and logged with its issue", new FixLog(subsLogger).Record("native-subtitles", "desk", "Jellyfin Web", "subtitle styling Auto: Jellyfin's subtitle element (Chrome 157)", t0) && subsLogger.Lines.Count == 1 && subsLogger.Lines[0].Contains("#6728", StringComparison.Ordinal), string.Join(" | ", subsLogger.Lines));
log.Record("wake-audio", "phone", null, new string('x', 500), t0);
Check("log: long details trimmed", log.Status().Single(s => s.Id == "wake-audio").LastDetail!.Length == 200);
log.Record("wake-audio", "phone\nINFO forged", "app", "line one\r\nline two", t0.AddHours(1));
var cleaned = log.Status().Single(s => s.Id == "wake-audio");
Check("1.0.1: device text can't start new log lines", cleaned.LastDetail == "line one  line two" && cleaned.LastDevice == "phone INFO forged" && logger.Lines.All(l => !l.Contains('\n')), cleaned.LastDetail);

// ---------------- Controller
FixesController Controller(FixLog l)
{
    var ctx = new DefaultHttpContext();
    ctx.User = new ClaimsPrincipal(new ClaimsIdentity(new[] { new Claim(ClaimTypes.Name, "listener"), new Claim("Jellyfin-Device", "Test Phone"), new Claim("Jellyfin-Client", "Jellyfin Android") }, "test"));
    return new FixesController(l) { ControllerContext = new ControllerContext { HttpContext = ctx } };
}

var log2 = new FixLog(NullLogger<FixLog>.Instance);
Check("api: report accepted", Controller(log2).Applied(new AppliedReport { Fix = "nowplaying-stop", Detail = "closed Now Playing" }) is NoContentResult);
var s2 = log2.Status().Single(s => s.Id == "nowplaying-stop");
Check("api: device and app from the sign-in", s2.LastDevice == "Test Phone" && s2.LastClient == "Jellyfin Android" && s2.Count == 1);
Check("api: unknown or empty fix -> 400", Controller(log2).Applied(new AppliedReport { Fix = "nope" }) is BadRequestResult && Controller(log2).Applied(new AppliedReport()) is BadRequestResult);
Check("api: status lists the fixes", Controller(log2).Status().Result is OkObjectResult ok && ((IReadOnlyList<FixStatus>)ok.Value!).Count == 4);
var sc = Controller(log2);
sc.HttpContext.Request.QueryString = new QueryString("?v=1.0.0.0&f=stale-player");
var script = sc.GetScript() as FileStreamResult;
var text = script is null ? string.Empty : new StreamReader(script.FileStream).ReadToEnd();
Check("api: fixes.js served, immutable when versioned", script is not null && text.Contains("__webClientFixes", StringComparison.Ordinal) && sc.Response.Headers.CacheControl.ToString().Contains("immutable", StringComparison.Ordinal));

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
var webRoot = Directory.CreateTempSubdirectory().FullName;
File.WriteAllText(Path.Combine(webRoot, "index.html"), Page);
File.WriteAllText(Path.Combine(webRoot, "config.json"), "{\"plugins\":[]}");
var builder = WebApplication.CreateBuilder();
builder.Logging.ClearProviders();
builder.WebHost.UseUrls("http://127.0.0.1:18098");
builder.Services.AddResponseCompression(o => o.EnableForHttps = true);
#if WITH_DOGEAR
builder.Services.AddTransient<IStartupFilter, Jellyfin.Plugin.DogEar.Web.WebClientInjectionStartupFilter>();
#endif
#if WITH_PROBE
builder.Services.AddTransient<IStartupFilter, Jellyfin.Plugin.HomeLoadProbe.Web.ProbeInjectionStartupFilter>();
Jellyfin.Plugin.HomeLoadProbe.Plugin.Config.Enabled = true;
#endif
builder.Services.AddTransient<IStartupFilter, FixesInjectionStartupFilter>();
builder.Services.AddSingleton(typeof(ILogger<>), typeof(NullLogger<>));
var app = builder.Build();
app.Map("/jf", main =>
{
    main.UseResponseCompression();
    main.UseDefaultFiles(new DefaultFilesOptions { FileProvider = new PhysicalFileProvider(webRoot), RequestPath = "/web" });
    main.UseStaticFiles(new StaticFileOptions { FileProvider = new PhysicalFileProvider(webRoot), RequestPath = "/web" });
});
// 1.0.1: a page whose own handler fails (the rest of Jellyfin's pipeline) must stay an error, not become an empty page.
app.Map("/broken/web/index.html", b => b.Run(_ => throw new InvalidOperationException("Jellyfin's own failure")));
await app.StartAsync();
using (var http = new HttpClient(new HttpClientHandler { AutomaticDecompression = DecompressionMethods.None }))
{
    async Task<(HttpResponseMessage Resp, string Body)> Get(string path)
    {
        var req = new HttpRequestMessage(HttpMethod.Get, "http://127.0.0.1:18098" + path);
        req.Headers.TryAddWithoutValidation("Accept-Encoding", "gzip, br");
        var resp = await http.SendAsync(req);
        return (resp, await resp.Content.ReadAsStringAsync());
    }

    cfg.FixStalePlayer = cfg.FixNowPlayingStop = cfg.WakeAudio = cfg.FixNativeSubtitles = false;
    var off = await Get("/jf/web/");
    Check("live: all fixes off -> script not added", off.Resp.StatusCode == HttpStatusCode.OK && !off.Body.Contains("WebClientFixes", StringComparison.Ordinal));
    cfg.FixStalePlayer = cfg.FixNowPlayingStop = cfg.WakeAudio = cfg.FixNativeSubtitles = true;
    var on = await Get("/jf/web/index.html");
    Check("live: script added with every fix", on.Body.Contains("../WebClientFixes/fixes.js?v=", StringComparison.Ordinal) && on.Body.Contains("&f=stale-player,nowplaying-stop,wake-audio,native-subtitles", StringComparison.Ordinal), on.Body);
    Check("live: ahead of jellyfin-web", on.Body.IndexOf("fixes.js", StringComparison.Ordinal) < on.Body.IndexOf("main.jellyfin.bundle.js", StringComparison.Ordinal));
    Check("live: length right", Encoding.UTF8.GetByteCount(on.Body) == (on.Resp.Content.Headers.ContentLength ?? -1));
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

Console.WriteLine($"\n{pass} passed, {fail} failed");
return fail == 0 ? 0 : 1;

sealed class ListLogger : ILogger<FixLog>
{
    public List<string> Lines { get; } = new();

    public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

    public bool IsEnabled(LogLevel logLevel) => true;

    public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) => Lines.Add(formatter(state, exception));
}
