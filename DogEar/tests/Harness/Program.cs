using System.IO.Compression;
using System.Net;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Metadata;
using Jellyfin.Plugin.DogEar.Playback;
using Jellyfin.Plugin.DogEar.Web;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

int pass = 0, fail = 0;
void Check(string name, bool ok, string? detail = null)
{
    if (ok) { pass++; } else { fail++; Console.WriteLine($"FAIL {name} {detail}"); }
}
void Eq<T>(string name, T expected, T actual) => Check(name, EqualityComparer<T>.Default.Equals(expected, actual), $"expected [{expected}] got [{actual}]");

// ---------------- BookPathParser
const string R = "/media/Audiobooks";
var a = BookPathParser.Parse(R, $"{R}/Brandon Sanderson/Mistborn/01 - The Final Empire/Chapter 01.mp3");
Eq("series author", "Brandon Sanderson", a.Author);
Eq("series name", "Mistborn", a.Series);
Eq("series title", "The Final Empire", a.Title);
Eq("series index", 1m, a.SeriesIndex);
Eq("series folder", $"{R}/Brandon Sanderson/Mistborn/01 - The Final Empire", a.BookFolderPath);

var b = BookPathParser.Parse(R, $"{R}/Andy Weir/Project Hail Mary (2021)/Project Hail Mary.m4b");
Eq("standalone author", "Andy Weir", b.Author);
Eq("standalone series", null, b.Series);
Eq("standalone title", "Project Hail Mary", b.Title);
Eq("standalone year", 2021, b.Year);
Eq("standalone index null", null, b.SeriesIndex);

var c = BookPathParser.Parse(R, $"{R}/Stephen King/The Dark Tower/Book 3 - The Waste Lands/Disc 2/Track 05.mp3");
Eq("disc folds key", $"{R}/Stephen King/The Dark Tower/Book 3 - The Waste Lands", c.Key);
Eq("disc title", "The Waste Lands", c.Title);
Eq("disc index", 3m, c.SeriesIndex);

var d = BookPathParser.Parse(R, $"{R}/James S. A. Corey/The Expanse/The Expanse 03 - Abaddon's Gate/abaddon.m4b");
Eq("series prefix stripped", "Abaddon's Gate", d.Title);
Eq("series prefix index", 3m, d.SeriesIndex);

var e = BookPathParser.Parse(R, $"{R}/Author/Series/Some Title, Book 2.5/x.mp3");
Eq("trailing index title", "Some Title", e.Title);
Eq("trailing index", 2.5m, e.SeriesIndex);

var f = BookPathParser.Parse(R, $"{R}/Author Name/Loose Book.m4b");
Eq("loose author", "Author Name", f.Author);
Eq("loose key is file", $"{R}/Author Name/Loose Book.m4b", f.Key);
Eq("loose folder null", null, f.BookFolderPath);
Eq("loose title", "Loose Book", f.Title);

var g = BookPathParser.Parse(R, $"{R}/Author/1984 (Unabridged) [MP3]/1984.mp3");
Eq("numeric title kept", "1984", g.Title);

var h = BookPathParser.Parse(R, $"{R}/Author/Series/Deeper/Nested/file.mp3");
Eq("deep folds into book", $"{R}/Author/Series/Deeper", h.Key);

var i2 = BookPathParser.Parse(R + "/", $"{R}/A/B/f.mp3");
Eq("trailing slash root", "A", i2.Author);

var j = BookPathParser.Parse(R, $"{R}/Author/Catch-22/catch.m4b");
Eq("hyphen number title", "Catch-22", j.Title);

var k = BookPathParser.Parse(R, $"{R}/Author/Series/2. The Second One/f.mp3");
Eq("dot index", 2m, k.SeriesIndex);
Eq("dot index title", "The Second One", k.Title);

var l = BookPathParser.Parse(R, $"{R}/Author/Series/#4 - Fourth/f.mp3");
Eq("hash index", 4m, l.SeriesIndex);

var hp = BookPathParser.Parse(R, $"{R}/J.K. Rowling Audible/Harry Potter Audible/7 Harry Potter and the Deathly Hallows/hp7.m4b");
Eq("bare index in series", 7m, hp.SeriesIndex);
Eq("bare index title", "Harry Potter and the Deathly Hallows", hp.Title);
var orwell = BookPathParser.Parse(R, $"{R}/George Orwell/Classics/1984/1984.m4b");
Eq("4-digit title in series kept", "1984", orwell.Title);
var habits = BookPathParser.Parse(R, $"{R}/Stephen Covey/7 Habits of Highly Effective People/x.m4b");
Eq("bare number outside series kept", "7 Habits of Highly Effective People", habits.Title);

// ---------------- Natural sort + file ordering
var names = new[] { "Chapter 10.mp3", "Chapter 2.mp3", "Chapter 1.mp3", "chapter 11.mp3", "Chapter 02b.mp3" };
var sorted = names.OrderBy(x => x, NaturalStringComparer.Instance).ToArray();
Eq("natural sort", "Chapter 1.mp3|Chapter 2.mp3|Chapter 02b.mp3|Chapter 10.mp3|chapter 11.mp3", string.Join("|", sorted));

var files = new (string P, int? D, int? T)[] { ("/b/Part Two.mp3", null, 2), ("/b/Part One.mp3", null, 1), ("/b/Part Three.mp3", null, 3) };
var ordered = BookIndex.OrderFiles(files, x => x.P, x => x.D, x => x.T);
Eq("track order when no digits", "/b/Part One.mp3", ordered[0].P);
var files2 = new (string P, int? D, int? T)[] { ("/b/02.mp3", null, 1), ("/b/01.mp3", null, 1) };
Eq("name order when digits", "/b/01.mp3", BookIndex.OrderFiles(files2, x => x.P, x => x.D, x => x.T)[0].P);

var groups = BookIndex.GroupFiles(new[]
{
    $"{R}/A/S/B1/01.mp3", $"{R}/A/S/B1/02.mp3", $"{R}/A/S/B2/book.m4b", $"{R}/A/Solo/solo.m4b", $"{R}/A/S/B1/Disc 2/03.mp3"
}, p => p, new[] { R }).ToList();
Eq("groups count", 3, groups.Count);
Eq("group B1 size", 3, groups.First(x => x.Key.EndsWith("B1")).Count());

// ---------------- ResumeCalculator
var T = TimeSpan.TicksPerMinute;
var now = DateTime.UtcNow;
FileProgressInput F(long rtMin, long? tracked = null, bool fin = false, int ago = 0, long jfPos = 0, bool jfPlayed = false, int? jfAgo = null) => new()
{
    RuntimeTicks = rtMin * T,
    TrackedPositionTicks = tracked * T,
    TrackedFinished = fin,
    TrackedUpdatedUtc = tracked.HasValue ? now.AddMinutes(-ago) : null,
    JellyfinPositionTicks = jfPos * T,
    JellyfinPlayed = jfPlayed,
    JellyfinLastPlayedUtc = jfAgo.HasValue ? now.AddMinutes(-jfAgo.Value) : null
};

var rp = ResumeCalculator.Calculate(new[] { F(10), F(10), F(10) });
Check("not started", !rp.IsStarted && rp.FileIndex == 0 && rp.PositionTicks == 0);

rp = ResumeCalculator.Calculate(new[] { F(10, 10, true, 30), F(10, 4, false, 5), F(10) });
Check("mid file 2", rp.IsStarted && !rp.IsFinished && rp.FileIndex == 1 && rp.PositionTicks == 4 * T, $"{rp.FileIndex} {rp.PositionTicks}");
Eq("book pos", 14 * T, rp.BookPositionTicks);
Check("percent", Math.Abs(rp.Percent - 46.666) < 0.1, rp.Percent.ToString());

rp = ResumeCalculator.Calculate(new[] { F(10, 10, true, 5), F(10), F(10) });
Check("finished file -> next", rp.FileIndex == 1 && rp.PositionTicks == 0);

rp = ResumeCalculator.Calculate(new[] { F(10, 10, true, 9), F(10, 10, true, 5), F(10, 10, true, 1) });
Check("all finished", rp.IsFinished);

rp = ResumeCalculator.Calculate(new[] { F(600, 125, false, 60, jfPos: 0, jfAgo: 1) });
Check("tracked beats LastPlayedDate bump", rp.PositionTicks == 125 * T, rp.PositionTicks.ToString());

rp = ResumeCalculator.Calculate(new[] { F(600, 125, false, 60, jfPos: 0, jfPlayed: true, jfAgo: 1) });
Check("marked played in Jellyfin wins", rp.IsFinished);

rp = ResumeCalculator.Calculate(new[] { F(600, jfPos: 200, jfAgo: 100) });
Check("jellyfin only", rp.PositionTicks == 200 * T);

rp = ResumeCalculator.Calculate(new[] { F(10, 10, false, 1), F(10) });
Check("at end w/o flag -> next", rp.FileIndex == 1);

rp = ResumeCalculator.Calculate(Array.Empty<FileProgressInput>());
Check("empty", !rp.IsStarted);

// ---------------- Chapter files
var cue = "REM GENRE Audiobook\nFILE \"book.m4b\" MP4\n  TRACK 01 AUDIO\n    TITLE \"Opening Credits\"\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    TITLE \"Chapter 1\"\n    INDEX 01 00:35:37\n  TRACK 03 AUDIO\n    TITLE \"Chapter 2\"\n    INDEX 01 75:10:00\n";
var cc = ChapterFileParser.ParseCue(cue);
Eq("cue count", 3, cc.Count);
Eq("cue title", "Chapter 1", cc[1].Title);
Eq("cue frames", TimeSpan.FromSeconds(35).Ticks + (37 * TimeSpan.TicksPerSecond / 75), cc[1].StartTicks);
Eq("cue >60min", TimeSpan.FromMinutes(75).Ticks + TimeSpan.FromSeconds(10).Ticks, cc[2].StartTicks);

var txt = "00:00:00.000 Intro\n00:05:12.5 Chapter One\n1:02:03 Chapter Two\n\nnot a chapter line\n";
var tc = ChapterFileParser.ParseText(txt);
Eq("txt count", 3, tc.Count);
Eq("txt ms", TimeSpan.FromMinutes(5).Ticks + TimeSpan.FromSeconds(12).Ticks + 500 * TimeSpan.TicksPerMillisecond, tc[1].StartTicks);
Eq("txt hours", new TimeSpan(1, 2, 3).Ticks, tc[2].StartTicks);

var ogm = "CHAPTER01=00:00:00.000\nCHAPTER01NAME=Start\nCHAPTER02=00:10:00.000\nCHAPTER02NAME=Middle\n";
var oc = ChapterFileParser.ParseText(ogm);
Eq("ogm count", 2, oc.Count);
Eq("ogm name", "Middle", oc[1].Title);

// ---------------- TextMatch
Check("sim exact", TextMatch.Similarity("Project Hail Mary", "project hail mary") == 1);
Check("sim subtitle", TextMatch.Similarity("Dune", "Dune: Book One") > 0.9);
Check("sim different", TextMatch.Similarity("Dune", "The Martian") < 0.4);
Check("sim sequel is not the book", TextMatch.Similarity("Dune", "Dune Messiah") < 0.7, TextMatch.Similarity("Dune", "Dune Messiah").ToString());
Check("sim subtitle words", TextMatch.Similarity("Circe", "Circe A Novel") > 0.9);
Check("sim marked subtitle", TextMatch.Similarity("Leviathan Wakes", "Leviathan Wakes: The Expanse, Book 1") > 0.9);
Check("sim long titles compared fairly", TextMatch.Similarity(new string('x', 250), new string('y', 250)) < 0.05);
Check("author flip", TextMatch.AuthorSimilarity("Weir, Andy", new[] { "Andy Weir" }) == 1);
var good = TextMatch.Score("The Final Empire", "Brandon Sanderson", "The Final Empire", "Mistborn, Book 1", new[] { "Brandon Sanderson" });
var bad = TextMatch.Score("The Final Empire", "Brandon Sanderson", "The Well of Ascension", null, new[] { "Brandon Sanderson" });
Check("score ranks", good > 0.9 && bad < good - 0.2, $"{good} {bad}");
Check("accent", TextMatch.Similarity("Les Misérables", "Les Miserables") == 1);
Eq("html", "Para one.\n\nPara two & more", TextMatch.HtmlToText("<p>Para one.</p><p>Para two &amp; more</p>"));

// ---------------- RenameTracker.Match
var k1 = Guid.NewGuid(); var k2 = Guid.NewGuid(); var k3 = Guid.NewGuid();
var cands = new List<(Guid Id, FileKey Key)> { (k1, new FileKey(100, "a.mp3")), (k2, new FileKey(200, "b.mp3")), (k3, new FileKey(200, "c.mp3")) };
Eq("match exact", (Guid?)k1, RenameTracker.Match(cands, new FileKey(100, "renamed.mp3")));
Eq("match exact name among same size", (Guid?)k3, RenameTracker.Match(cands, new FileKey(200, "c.mp3")));
Eq("match ambiguous size", (Guid?)null, RenameTracker.Match(cands, new FileKey(200, "zzz.mp3")));
Eq("match none", (Guid?)null, RenameTracker.Match(cands, new FileKey(300, "a.mp3")));

// ---------------- Inject()
var html = "<html><head><title>Jellyfin</title></head><body></body></html>";
var injected = WebClientInjectionStartupFilter.Inject(html, "1.0.0.0");
Check("inject before head", injected.Contains("audiobooks.js?v=1.0.0.0\"></script></head>"));
Eq("inject idempotent", injected, WebClientInjectionStartupFilter.Inject(injected, "1.0.0.0"));
var withBundles = "<html><head><title>J</title><script defer=\"defer\" src=\"main.jellyfin.bundle.js\"></script></head><body></body></html>";
var beforeBundles = WebClientInjectionStartupFilter.Inject(withBundles, "2");
Check("inject before jellyfin-web's own scripts", beforeBundles.IndexOf("audiobooks.js?v=2", StringComparison.Ordinal) < beforeBundles.IndexOf("main.jellyfin.bundle.js", StringComparison.Ordinal));
Check("inject ignores scripts in body", WebClientInjectionStartupFilter.Inject("<html><head></head><body><script src=x></script></body></html>", "3").Contains("</script></head>"));

// ---------------- InjectConfig()
var cfgJson = "{\"themes\":[],\"plugins\":[\"htmlAudioPlayer/plugin\",\"syncPlay/plugin\"]}";
var cfgOut = WebClientInjectionStartupFilter.InjectConfig(cfgJson);
var cfgPlugins = System.Text.Json.JsonDocument.Parse(cfgOut).RootElement.GetProperty("plugins").EnumerateArray().Select(e => e.GetString()).ToList();
Check("config: bridge added after jellyfin's plugins", cfgPlugins.SequenceEqual(new[] { "htmlAudioPlayer/plugin", "syncPlay/plugin", "AudiobooksBridge" }), string.Join(",", cfgPlugins));
Check("config: other settings kept", System.Text.Json.JsonDocument.Parse(cfgOut).RootElement.TryGetProperty("themes", out _));
Eq("config: added once", cfgOut, WebClientInjectionStartupFilter.InjectConfig(cfgOut));
Eq("config: unreadable left alone", "{not json", WebClientInjectionStartupFilter.InjectConfig("{not json"));
Eq("config: no plugin list left alone", "{\"themes\":[]}", WebClientInjectionStartupFilter.InjectConfig("{\"themes\":[]}"));

// ---------------- 1.8.1 review: what devices send to the log
// 0.5.0.0: a library listing both names (Audiobooks put back beside DogEar) keeps one DogEar, where it was first
var bothNames = new MediaBrowser.Model.Configuration.LibraryOptions { TypeOptions = new[] { new MediaBrowser.Model.Configuration.TypeOptions { MetadataFetchers = new[] { "Audible", "DogEar", "Audiobooks" }, MetadataFetcherOrder = new[] { "Audiobooks", "Audible", "DogEar" } } } };
Check("0.5 rename: both names listed -> one DogEar", Jellyfin.Plugin.DogEar.Library.NameMigration.Rename(bothNames, "DogEar")
    && string.Join(",", bothNames.TypeOptions[0].MetadataFetchers) == "Audible,DogEar" && string.Join(",", bothNames.TypeOptions[0].MetadataFetcherOrder) == "Audible,DogEar",
    string.Join(",", bothNames.TypeOptions[0].MetadataFetcherOrder));
Check("0.5 rename: nothing to rename -> unchanged", !Jellyfin.Plugin.DogEar.Library.NameMigration.Rename(new MediaBrowser.Model.Configuration.LibraryOptions { TypeOptions = new[] { new MediaBrowser.Model.Configuration.TypeOptions { MetadataFetchers = new[] { "Audible" } } } }, "DogEar"));
// 1.8.2: Jellyfin's home section order (jellyfin-web: homesection{i} || default(i))
Check("1.8.2 home order: nothing stored = Jellyfin's defaults", string.Join(",", Jellyfin.Plugin.DogEar.Library.HomeLayout.Resolve(Array.Empty<(int, string)>())) == "smalllibrarytiles,resume,resumeaudio,resumebook,livetv,nextup,latestmedia,none,none,none");
Check("1.8.2 home order: stored slots win, lower case; out-of-range slots ignored", string.Join(",", Jellyfin.Plugin.DogEar.Library.HomeLayout.Resolve(new[] { (2, "None"), (5, "ResumeAudio"), (12, "LatestMedia"), (-1, "Resume") })) == "smalllibrarytiles,resume,none,resumebook,livetv,resumeaudio,latestmedia,none,none,none");
var gate = new Jellyfin.Plugin.DogEar.Api.RateGate(TimeSpan.FromMinutes(1));
var t0 = new DateTime(2026, 11, 30, 12, 0, 0, DateTimeKind.Utc);
Check("diagnostics: one report per device a minute",
    gate.TryPass("u|phone", t0) && !gate.TryPass("u|phone", t0.AddSeconds(30)) && gate.TryPass("u|tablet", t0.AddSeconds(30)) && gate.TryPass("u|phone", t0.AddSeconds(61)));
Eq("log text: control characters blanked (no forged log lines)", "a b  c x", Jellyfin.Plugin.DogEar.Api.LogText.Clean("a\nb\r\tc\u0007x", 100));
Eq("log text: capped", "abc", Jellyfin.Plugin.DogEar.Api.LogText.Clean("abcdef", 3));
Check("log text: null stays null", Jellyfin.Plugin.DogEar.Api.LogText.Clean(null, 3) is null);

// ---------------- Plugin DLL references
using (var fs = File.OpenRead("../../Jellyfin.Plugin.DogEar/bin/Release/net10.0/Jellyfin.Plugin.DogEar.dll"))
using (var pe = new PEReader(fs))
{
    var md = pe.GetMetadataReader();
    var refs = md.AssemblyReferences.Select(h => md.GetAssemblyReference(h)).Select(r => md.GetString(r.Name) + " " + r.Version).ToList();
    Console.WriteLine("References: " + string.Join(", ", refs.Where(r => !r.StartsWith("System") && !r.StartsWith("Microsoft"))));
    Check("refs 12.0", refs.Where(r => r.StartsWith("MediaBrowser") || r.StartsWith("Jellyfin")).All(r => r.EndsWith(" 12.0.0.0")));
    var resources = md.ManifestResources.Select(h => md.GetString(md.GetManifestResource(h).Name)).ToList();
    Console.WriteLine("Resources: " + string.Join(", ", resources));
    Check("resources", resources.Count == 4 && resources.Any(r => r.EndsWith("jellyfin-fallback.css", StringComparison.Ordinal)));
}

// ---------------- Live middleware test with Kestrel, gzip and a BaseUrl
var webRoot = Directory.CreateTempSubdirectory().FullName;
var bigHtml = "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>Jellyfin</title>" + new string(' ', 5000) + "</head><body><div id=\"reactRoot\"></div></body></html>";
File.WriteAllText(Path.Combine(webRoot, "index.html"), bigHtml);
File.WriteAllText(Path.Combine(webRoot, "main.js"), "console.log(1)");
File.WriteAllText(Path.Combine(webRoot, "config.json"), "{\"plugins\":[\"htmlAudioPlayer/plugin\"]," + new string(' ', 3000) + "\"servers\":[]}");

var builder = WebApplication.CreateBuilder();
builder.Logging.ClearProviders();
builder.WebHost.UseUrls("http://127.0.0.1:18096");
builder.Services.AddResponseCompression(o => o.EnableForHttps = true);
builder.Services.AddTransient<IStartupFilter, WebClientInjectionStartupFilter>();
builder.Services.AddSingleton(typeof(Microsoft.Extensions.Logging.ILogger<>), typeof(NullLogger<>));
var app = builder.Build();
app.Map("/jf", main =>
{
    main.UseResponseCompression();
    main.UseDefaultFiles(new DefaultFilesOptions { FileProvider = new PhysicalFileProvider(webRoot), RequestPath = "/web" });
    main.UseStaticFiles(new StaticFileOptions { FileProvider = new PhysicalFileProvider(webRoot), RequestPath = "/web" });
});
// 1.8.1: a page whose own handler fails (the rest of Jellyfin's pipeline) must stay an error, not become an empty page.
app.Map("/broken/web/index.html", b => b.Run(_ => throw new InvalidOperationException("Jellyfin's own failure")));
await app.StartAsync();
using (var http = new HttpClient(new HttpClientHandler { AutomaticDecompression = DecompressionMethods.None }))
{
    foreach (var path in new[] { "/jf/web/", "/jf/web/index.html" })
    {
        var req = new HttpRequestMessage(HttpMethod.Get, "http://127.0.0.1:18096" + path);
        req.Headers.TryAddWithoutValidation("Accept-Encoding", "gzip, br");
        req.Headers.TryAddWithoutValidation("If-None-Match", "\"abc\"");
        var resp = await http.SendAsync(req);
        var body = await resp.Content.ReadAsStringAsync();
        Eq("status " + path, HttpStatusCode.OK, resp.StatusCode);
        Check("injected " + path, body.Contains("../Audiobooks/Client/audiobooks.js") && body.Contains("<div id=\"reactRoot\">"), body.Length.ToString());
        Eq("length " + path, (long)System.Text.Encoding.UTF8.GetByteCount(body), resp.Content.Headers.ContentLength ?? -1);
    }

    var cfgReq = new HttpRequestMessage(HttpMethod.Get, "http://127.0.0.1:18096/jf/web/config.json");
    cfgReq.Headers.TryAddWithoutValidation("Accept-Encoding", "gzip, br");
    cfgReq.Headers.TryAddWithoutValidation("Cache-Control", "no-store");
    var cfgResp = await http.SendAsync(cfgReq);
    var cfgBody = await cfgResp.Content.ReadAsStringAsync();
    Check("config.json served with the bridge", cfgResp.StatusCode == HttpStatusCode.OK && cfgBody.Contains("\"AudiobooksBridge\"") && cfgBody.Contains("htmlAudioPlayer/plugin"), cfgBody.Length.ToString());
    Eq("config.json length", (long)System.Text.Encoding.UTF8.GetByteCount(cfgBody), cfgResp.Content.Headers.ContentLength ?? -1);

    var js = new HttpRequestMessage(HttpMethod.Get, "http://127.0.0.1:18096/jf/web/main.js");
    js.Headers.TryAddWithoutValidation("Accept-Encoding", "gzip");
    var jsResp = await http.SendAsync(js);
    Check("other files untouched + still compressed", jsResp.Content.Headers.ContentEncoding.Contains("gzip") || (await jsResp.Content.ReadAsStringAsync()).Contains("console.log"));

    var broken = await http.GetAsync("http://127.0.0.1:18096/broken/web/index.html");
    Eq("1.8.1: an error further down the pipeline passes through (500, not an empty 200)", HttpStatusCode.InternalServerError, broken.StatusCode);
}
await app.StopAsync();

Console.WriteLine($"\n{pass} passed, {fail} failed");
return fail == 0 ? 0 : 1;
