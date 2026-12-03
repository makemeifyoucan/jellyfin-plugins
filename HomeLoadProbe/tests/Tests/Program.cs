using System.Net;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Security.Claims;
using System.Text;
using System.Text.Json.Nodes;
using Jellyfin.Plugin.HomeLoadProbe;
using Jellyfin.Plugin.HomeLoadProbe.Api;
using Jellyfin.Plugin.HomeLoadProbe.Storage;
using Jellyfin.Plugin.HomeLoadProbe.Web;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

#if WITH_DOGEAR
const bool WithDogEar = true; // the live test also checks that both plugins' page injections stack
#else
const bool WithDogEar = false;
#endif
int pass = 0, fail = 0;
void Check(string name, bool ok, string? detail = null)
{
    if (ok) { pass++; } else { fail++; Console.WriteLine($"FAIL {name} {detail}"); }
}

// ---------------- Inject (pure)
const string Page = "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><link rel=\"manifest\" href=\"manifest.json\"><script defer src=\"main.jellyfin.bundle.js\"></script></head><body><div id=\"reactRoot\"></div><script src=\"late.js\"></script></body></html>";
var injected = ProbeInjectionStartupFilter.Inject(Page, "1.0.0.0");
var tagAt = injected.IndexOf("../HomeLoadProbe/probe.js?v=1.0.0.0&amp;show=1", StringComparison.Ordinal);
tagAt = tagAt >= 0 ? tagAt : injected.IndexOf("../HomeLoadProbe/probe.js?v=1.0.0.0&show=1", StringComparison.Ordinal);
Check("inject: tag added", tagAt > 0, injected);
Check("inject: before jellyfin-web's first script in head", tagAt < injected.IndexOf("main.jellyfin.bundle.js", StringComparison.Ordinal));
Check("inject: deferred", injected.Contains("<script defer src=\"../HomeLoadProbe/probe.js", StringComparison.Ordinal));
Check("inject: once", ProbeInjectionStartupFilter.Inject(injected, "1.0.0.0") == injected);
Check("inject: show=0 when the note is off", ProbeInjectionStartupFilter.Inject(Page, "1.0.0.0", false).Contains("&show=0", StringComparison.Ordinal));
var noHeadScript = ProbeInjectionStartupFilter.Inject("<html><head><title>x</title></head><body><script src=\"a.js\"></script></body></html>", "2");
Check("inject: no head script -> before </head>", noHeadScript.IndexOf("probe.js", StringComparison.Ordinal) < noHeadScript.IndexOf("</head>", StringComparison.Ordinal));
Check("inject: no head at all -> before </body>", ProbeInjectionStartupFilter.Inject("<body><p>x</p></body>", "2").EndsWith("</script></body>", StringComparison.Ordinal));
Check("inject: no markup -> appended", ProbeInjectionStartupFilter.Inject("plain", "2").StartsWith("plain<script", StringComparison.Ordinal));

// ---------------- SampleStore
var dir = Directory.CreateTempSubdirectory().FullName;
var store = new SampleStore(dir, NullLogger<SampleStore>.Instance);
for (var i = 0; i < 7; i++)
{
    store.Add(new JsonObject { ["n"] = i }, 5);
}

Check("store: capped, oldest dropped", store.Count == 5 && JsonNode.Parse(store.ToJson())!.AsArray()[0]!["n"]!.GetValue<int>() == 2, store.ToJson());
store.Flush();
var reloaded = new SampleStore(dir, NullLogger<SampleStore>.Instance);
Check("store: saved and read back", reloaded.Count == 5 && reloaded.ToJson() == store.ToJson());
Check("store: no temp file left", !File.Exists(store.FilePath + ".tmp"));
reloaded.Clear();
Check("store: clear empties the file", new SampleStore(dir, NullLogger<SampleStore>.Instance).Count == 0 && File.ReadAllText(store.FilePath) == "[]");
File.WriteAllText(store.FilePath, "{not json");
Check("store: unreadable file starts fresh", new SampleStore(dir, NullLogger<SampleStore>.Instance).Count == 0);
var timed = new SampleStore(Directory.CreateTempSubdirectory().FullName, NullLogger<SampleStore>.Instance);
timed.Add(new JsonObject { ["x"] = 1 }, 10);
Check("store: writes batched (not yet on disk)", !File.Exists(timed.FilePath));
await Task.Delay(2600);
Check("store: written within ~2 s", File.Exists(timed.FilePath) && File.ReadAllText(timed.FilePath).Contains("\"x\":1"));
timed.Dispose();

// ---------------- Controller
ProbeController Controller(SampleStore s, string? body, long? length = null)
{
    var ctx = new DefaultHttpContext();
    ctx.User = new ClaimsPrincipal(new ClaimsIdentity(new[]
    {
        new Claim(ClaimTypes.Name, "listener"),
        new Claim("Jellyfin-Device", "Test Phone"),
        new Claim("Jellyfin-Client", "Jellyfin Android"),
        new Claim("Jellyfin-Version", "2.7.3"),
        new Claim("Jellyfin-UserId", Guid.NewGuid().ToString())
    }, "test"));
    var bytes = Encoding.UTF8.GetBytes(body ?? string.Empty);
    ctx.Request.Body = new MemoryStream(bytes);
    ctx.Request.ContentLength = length ?? bytes.Length;
    return new ProbeController(s) { ControllerContext = new ControllerContext { HttpContext = ctx } };
}

var cs = new SampleStore(Directory.CreateTempSubdirectory().FullName, NullLogger<SampleStore>.Instance);
Plugin.Config.Enabled = false;
var r0 = await Controller(cs, "{\"t\":{\"homeDone\":1500}}").AddSample();
Check("api: switched off -> nothing kept", r0 is NoContentResult && cs.Count == 0);
Plugin.Config.Enabled = true;
var r1 = await Controller(cs, "{\"t\":{\"homeDone\":1500},\"client\":{\"app\":true}}").AddSample();
var kept = JsonNode.Parse(cs.ToJson())!.AsArray().LastOrDefault();
Check("api: report kept", r1 is NoContentResult && cs.Count == 1 && kept!["t"]!["homeDone"]!.GetValue<int>() == 1500);
Check("api: who and what from the sign-in, not the report", kept!["user"]!.GetValue<string>() == "listener" && kept["device"]!.GetValue<string>() == "Test Phone"
    && kept["clientName"]!.GetValue<string>() == "Jellyfin Android" && kept["clientVersion"]!.GetValue<string>() == "2.7.3" && kept["received"] is not null);
var spoof = await Controller(cs, "{\"t\":{},\"user\":\"someone else\",\"device\":\"fake\"}").AddSample();
Check("api: report can't claim another user or device", JsonNode.Parse(cs.ToJson())!.AsArray().Last()!["user"]!.GetValue<string>() == "listener" && JsonNode.Parse(cs.ToJson())!.AsArray().Last()!["device"]!.GetValue<string>() == "Test Phone");
Check("api: not an object -> 400", await Controller(cs, "[1,2]").AddSample() is BadRequestResult && await Controller(cs, "nope").AddSample() is BadRequestResult);
var shapeBefore = cs.Count;
Check("1.0.1: not shaped like the probe's reports -> 400 (they would break the results page)",
    await Controller(cs, "{\"a\":1}").AddSample() is BadRequestResult
    && await Controller(cs, "{\"t\":5}").AddSample() is BadRequestResult
    && await Controller(cs, "{\"t\":{},\"audiobooks\":{\"requests\":[{\"path\":5}]}}").AddSample() is BadRequestResult
    && await Controller(cs, "{\"t\":{},\"audiobooks\":\"x\"}").AddSample() is BadRequestResult
    && cs.Count == shapeBefore);
Check("1.0.1: a full report with the plugin's requests is kept",
    await Controller(cs, "{\"t\":{\"homeDone\":900},\"audiobooks\":{\"active\":true,\"requests\":[{\"path\":\"/Audiobooks/Home\",\"start\":1,\"end\":2}]}}").AddSample() is NoContentResult && cs.Count == shapeBefore + 1);
Check("1.0.1: the size limit is the server's own (chunked uploads too)", typeof(ProbeController).GetMethod(nameof(ProbeController.AddSample))!.GetCustomAttributes(typeof(RequestSizeLimitAttribute), false).Length == 1);
var big = await Controller(cs, "{}", ProbeController.MaxReportBytes + 1).AddSample();
Check("api: oversized -> 413", big is StatusCodeResult sc && sc.StatusCode == 413);
var countBefore = cs.Count;
Plugin.Config.MaxSamples = 2;
await Controller(cs, "{\"t\":{},\"a\":1}").AddSample();
Check("api: keeps the configured number", cs.Count == 2 && countBefore > 2, countBefore.ToString());
Plugin.Config.MaxSamples = 1000;
var list = Controller(cs, null).GetSamples();
Check("api: results as a JSON array", list.ContentType!.StartsWith("application/json", StringComparison.Ordinal) && JsonNode.Parse(list.Content!) is JsonArray);
Controller(cs, null).Clear();
Check("api: clear", cs.Count == 0 && File.ReadAllText(cs.FilePath) == "[]");
cs.Flush();
Check("1.0.1: saving again after a clear writes nothing older", File.ReadAllText(cs.FilePath) == "[]");

var scriptCtl = Controller(cs, null);
scriptCtl.HttpContext.Request.QueryString = new QueryString("?v=1.0.0.0&show=1");
var script = scriptCtl.GetScript() as FileStreamResult;
var scriptText = script is null ? string.Empty : new StreamReader(script.FileStream).ReadToEnd();
Check("api: probe.js served", script is not null && script.ContentType.StartsWith("application/javascript", StringComparison.Ordinal) && scriptText.Contains("__homeLoadProbe", StringComparison.Ordinal));
Check("api: versioned probe.js is immutable", scriptCtl.Response.Headers.CacheControl.ToString().Contains("immutable", StringComparison.Ordinal));
var plainCtl = Controller(cs, null);
plainCtl.GetScript();
Check("api: unversioned probe.js revalidates", plainCtl.Response.Headers.CacheControl.ToString() == "no-cache");

// ---------------- The DLL
var dllPath = typeof(Plugin).Assembly.Location;
using (var pe = new PEReader(File.OpenRead(dllPath)))
{
    var md = pe.GetMetadataReader();
    var refs = md.AssemblyReferences.Select(h => md.GetAssemblyReference(h)).Select(r => md.GetString(r.Name) + " " + r.Version).ToList();
    Console.WriteLine("References: " + string.Join(", ", refs));
    Check("dll: binds to any Jellyfin 12.x", refs.Where(r => r.StartsWith("MediaBrowser", StringComparison.Ordinal)).All(r => r.EndsWith(" 12.0.0.0", StringComparison.Ordinal)));
    var resources = md.ManifestResources.Select(h => md.GetString(md.GetManifestResource(h).Name)).ToList();
    Check("dll: page and script embedded", resources.Count == 2 && resources.Any(r => r.EndsWith("probe.js", StringComparison.Ordinal)) && resources.Any(r => r.EndsWith("configPage.html", StringComparison.Ordinal)), string.Join(",", resources));
}

#if WITH_DOGEAR
Check("plugin: own id, not DogEar's", Plugin.PluginGuid != Jellyfin.Plugin.DogEar.Plugin.PluginGuid);
#endif

// ---------------- Live: both plugins' page injection on one server (Kestrel, gzip, a BaseUrl)
var webRoot = Directory.CreateTempSubdirectory().FullName;
File.WriteAllText(Path.Combine(webRoot, "index.html"), Page.Replace("</head>", new string(' ', 4000) + "</head>", StringComparison.Ordinal));
File.WriteAllText(Path.Combine(webRoot, "config.json"), "{\"plugins\":[]}");
var builder = WebApplication.CreateBuilder();
builder.Logging.ClearProviders();
builder.WebHost.UseUrls("http://127.0.0.1:18097");
builder.Services.AddResponseCompression(o => o.EnableForHttps = true);
#if WITH_DOGEAR
builder.Services.AddTransient<IStartupFilter, Jellyfin.Plugin.DogEar.Web.WebClientInjectionStartupFilter>();
#endif
builder.Services.AddTransient<IStartupFilter, ProbeInjectionStartupFilter>();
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
    async Task<(HttpResponseMessage Resp, string Body, byte[] Raw)> Get(string path)
    {
        var req = new HttpRequestMessage(HttpMethod.Get, "http://127.0.0.1:18097" + path);
        req.Headers.TryAddWithoutValidation("Accept-Encoding", "gzip, br");
        req.Headers.TryAddWithoutValidation("If-None-Match", "\"abc\"");
        var resp = await http.SendAsync(req);
        // Compressed when DogEar is the outermost plugin (it answers the device's Accept-Encoding); plain otherwise.
        var raw = await resp.Content.ReadAsByteArrayAsync();
        var coding = string.Join(",", resp.Content.Headers.ContentEncoding);
        using var input = new MemoryStream(raw);
        using Stream decoded = coding == "br" ? new System.IO.Compression.BrotliStream(input, System.IO.Compression.CompressionMode.Decompress)
            : coding == "gzip" ? new System.IO.Compression.GZipStream(input, System.IO.Compression.CompressionMode.Decompress) : input;
        using var reader = new StreamReader(decoded);
        return (resp, reader.ReadToEnd(), raw);
    }

    Plugin.Config.Enabled = false;
    var off = await Get("/jf/web/");
    Check("live: probe off -> its script not added", off.Resp.StatusCode == HttpStatusCode.OK && !off.Body.Contains("HomeLoadProbe", StringComparison.Ordinal) && (!WithDogEar || off.Body.Contains("audiobooks.js", StringComparison.Ordinal)));
    Plugin.Config.Enabled = true;
    foreach (var path in new[] { "/jf/web/", "/jf/web/index.html" })
    {
        var on = await Get(path);
        Check("live: both scripts on " + path, on.Body.Contains("../HomeLoadProbe/probe.js", StringComparison.Ordinal) && (!WithDogEar || on.Body.Contains("../Audiobooks/Client/audiobooks.js", StringComparison.Ordinal)), on.Body);
        Check("live: probe ahead of jellyfin-web " + path, on.Body.IndexOf("probe.js", StringComparison.Ordinal) < on.Body.IndexOf("main.jellyfin.bundle.js", StringComparison.Ordinal));
        Check("live: length right where one is given (a compressed page goes out chunked) " + path, on.Raw.Length == (on.Resp.Content.Headers.ContentLength ?? on.Raw.Length) && (on.Resp.Content.Headers.ContentLength is not null || on.Resp.Content.Headers.ContentEncoding.Count > 0));
        Check("live: rest of the page intact " + path, on.Body.Contains("<div id=\"reactRoot\"></div><script src=\"late.js\"></script>", StringComparison.Ordinal));
    }

    var broken = await Get("/broken/web/index.html");
    Check("live: an error further down the pipeline passes through (500, not an empty 200)", broken.Resp.StatusCode == HttpStatusCode.InternalServerError, broken.Resp.StatusCode.ToString());
}

await app.StopAsync();

Console.WriteLine($"\n{pass} passed, {fail} failed");
return fail == 0 ? 0 : 1;
