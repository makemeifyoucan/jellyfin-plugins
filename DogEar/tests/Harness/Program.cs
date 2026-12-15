using System.IO.Compression;
using System.Net;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Text;
using Jellyfin.Plugin.DogEar.Api;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Metadata;
using Jellyfin.Plugin.DogEar.Playback;
using Jellyfin.Plugin.DogEar.Web;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.AspNetCore.Mvc.ApplicationParts;
using Microsoft.AspNetCore.Mvc.Controllers;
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

var dots = BookPathParser.Parse(R, $"{R}/...And Others/A Dotted Book/x.mp3");
Eq("a folder named with leading dots is inside the library: author", "...And Others", dots.Author);
Eq("a folder named with leading dots is inside the library: title", "A Dotted Book", dots.Title);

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
Eq("a title that is all numbers: not an index and a rest", "11.22.63", BookPathParser.Parse(R, $"{R}/Stephen King/11.22.63/x.m4b").Title);
Eq("a loose file whose title is all numbers", "11.22.63", BookPathParser.Parse(R, $"{R}/Stephen King/11.22.63.m4b").Title);
Eq("a decimal number leading a title isn't book 4", "4.50 from Paddington", BookPathParser.Parse(R, $"{R}/Agatha Christie/4.50 from Paddington/x.m4b").Title);
var marple = BookPathParser.Parse(R, $"{R}/Agatha Christie/Miss Marple/4.50 from Paddington/x.m4b");
Check("...inside a series folder too", marple.Title == "4.50 from Paddington" && marple.SeriesIndex is null, $"{marple.Title} {marple.SeriesIndex}");
var novella = BookPathParser.Parse(R, $"{R}/Author/Series/1.5 - Novella/x.mp3");
Check("a half-step number before a dash is still an index", novella.Title == "Novella" && novella.SeriesIndex == 1.5m, $"{novella.Title} {novella.SeriesIndex}");
Eq("a year before a title is still a year", 2004, BookPathParser.Parse(R, $"{R}/Author/2004 - Some Book/x.mp3").Year);
var odyssey = BookPathParser.Parse(R, $"{R}/Arthur C. Clarke/Space Odyssey/Book 2 - 2010/x.m4b");
Check("a book number before a title that is a number: both kept", odyssey.Title == "2010" && odyssey.SeriesIndex == 2m, $"{odyssey.Title} {odyssey.SeriesIndex}");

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
Check("Jellyfin's played flag and newer date don't override the plugin's record (its 5-minute rules, reports while paused)", !rp.IsFinished && rp.PositionTicks == 125 * T);

rp = ResumeCalculator.Calculate(new[] { F(600, jfPos: 200, jfAgo: 100) });
Check("jellyfin only", rp.PositionTicks == 200 * T);

rp = ResumeCalculator.Calculate(new[] { F(10, 10, false, 1), F(10) });
Check("at end w/o flag -> next", rp.FileIndex == 1);

rp = ResumeCalculator.Calculate(Array.Empty<FileProgressInput>());
Check("empty", !rp.IsStarted);

// A file Jellyfin marks played without a date counts as heard as long ago as can be, for the order only: that time never
// comes out as when the book was heard (a finish dated year 1, a date sent to Jellyfin), so callers' own fallbacks apply.
rp = ResumeCalculator.Calculate(new[] { F(10, jfPlayed: true), F(10) });
Check("played in Jellyfin without a date: on to the next file, heard when isn't known", rp is { IsStarted: true, FileIndex: 1, LastActivityUtc: null }, $"{rp.FileIndex} {rp.LastActivityUtc:o}");
rp = ResumeCalculator.Calculate(new[] { F(10, jfPlayed: true), F(10, jfPlayed: true) });
Check("...a whole book played so: finished, heard when isn't known", rp is { IsFinished: true, LastActivityUtc: null }, $"{rp.IsFinished} {rp.LastActivityUtc:o}");
rp = ResumeCalculator.Calculate(new[] { F(10, jfPlayed: true), F(10, jfPos: 3, jfAgo: 5), F(10, jfPlayed: true) });
Check("...a file heard at a known time is later than any of those", rp.FileIndex == 1 && rp.PositionTicks == 3 * T && rp.LastActivityUtc == now.AddMinutes(-5), $"{rp.FileIndex} {rp.LastActivityUtc:o}");
Check("...nor is a date from before them known", ResumeCalculator.Known(DateTime.MinValue) is null && ResumeCalculator.Known(ResumeCalculator.PlayedWithoutDate) is null && ResumeCalculator.Known(now) == now);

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
Check("author: a short first name still matches", TextMatch.AuthorSimilarity("Matt Dinniman", new[] { "Matthew Dinniman" }) > 0.75, TextMatch.AuthorSimilarity("Matt Dinniman", new[] { "Matthew Dinniman" }).ToString("0.000"));
var good = TextMatch.Score("The Final Empire", "Brandon Sanderson", "The Final Empire", "Mistborn, Book 1", new[] { "Brandon Sanderson" });
var bad = TextMatch.Score("The Final Empire", "Brandon Sanderson", "The Well of Ascension", null, new[] { "Brandon Sanderson" });
Check("score ranks", good > 0.9 && bad < good - 0.2, $"{good} {bad}");
Check("accent", TextMatch.Similarity("Les Misérables", "Les Miserables") == 1);

// automatic matching (at the default threshold): the right book in, its neighbours out
var auto = new Jellyfin.Plugin.DogEar.Configuration.PluginConfiguration().MatchThreshold;
void Match(string name, bool expected, string title, string author, string candidate)
{
    var score = TextMatch.Score(title, author, candidate, null, new[] { author });
    Check($"{name} ('{title}' / '{candidate}')", score >= auto == expected, score.ToString("0.000"));
}

Match("'Series - Title' folder: the title after the dash", true, "Red Rising - Golden Son", "Pierce Brown", "Golden Son");
Match("'Series - Title' folder: not book 1 named after the series", false, "Red Rising - Golden Son", "Pierce Brown", "Red Rising");
Match("another volume number isn't the book", false, "The Primal Hunter 3", "Zogarth", "The Primal Hunter 4");
Match("the same volume is", true, "The Primal Hunter 3", "Zogarth", "The Primal Hunter 3");
Match("'Series 3' isn't book 1 named after the series", false, "Dungeon Crawler Carl 3", "Matt Dinniman", "Dungeon Crawler Carl");
Match("a sibling with different words isn't the book", false, "Harry Potter and the Goblet of Fire", "J.K. Rowling", "Harry Potter and the Order of the Phoenix");
Match("a sibling with different words isn't the book", false, "Children of Time", "Adrian Tchaikovsky", "Children of Ruin");
Match("still matched: a typo in the folder name", true, "Leviathon Wakes", "James S. A. Corey", "Leviathan Wakes");
Match("still matched: the series name in front of the candidate's title", true, "The Final Empire", "Brandon Sanderson", "Mistborn: The Final Empire");
Match("still matched: another country's title", true, "Harry Potter and the Philosopher's Stone", "J.K. Rowling", "Harry Potter and the Sorcerer's Stone");
Match("still matched: a number that is the title", true, "Fahrenheit 451", "Ray Bradbury", "Fahrenheit 451");
Match("still matched: a number that is the title", true, "Catch-22", "Joseph Heller", "Catch-22: 50th Anniversary Edition");
Check("still matched: subtitle words after a dash in the folder", TextMatch.Similarity("Circe - A Novel", "Circe") > 0.9);
Match("'Title - Series N' folder: the title before the dash", true, "Leviathan Wakes - The Expanse 1", "James S. A. Corey", "Leviathan Wakes");
Match("'Title - Series N' folder, a later book", true, "Caliban's War - The Expanse 2", "James S. A. Corey", "Caliban's War");
Match("'Series - N' isn't book 1 named after the series", false, "Dungeon Crawler Carl - 3", "Matt Dinniman", "Dungeon Crawler Carl");
Match("'Series - Book N' isn't either", false, "Dungeon Crawler Carl - Book 3 Part", "Matt Dinniman", "Dungeon Crawler Carl");
Match("a hyphenated series name before the dash", true, "Spider-Man - Forever Young", "Stefan Petrucha", "Forever Young");
Match("'Series 1' is book 1, named after the series", true, "Dungeon Crawler Carl 1", "Matt Dinniman", "Dungeon Crawler Carl");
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
Check("inject the player first", injected.IndexOf("Client/player.js?v=1.0.0.0", StringComparison.Ordinal) is var playerAt && playerAt > 0 && playerAt < injected.IndexOf("Client/audiobooks.js", StringComparison.Ordinal));
Check("inject ignores scripts in body", WebClientInjectionStartupFilter.Inject("<html><head></head><body><script src=x></script></body></html>", "3").Contains("</script></head>"));

// ---------------- InjectConfig()
var cfgJson = "{\"themes\":[],\"plugins\":[\"htmlAudioPlayer/plugin\",\"syncPlay/plugin\"]}";
var cfgOut = WebClientInjectionStartupFilter.InjectConfig(cfgJson);
var cfgPlugins = System.Text.Json.JsonDocument.Parse(cfgOut).RootElement.GetProperty("plugins").EnumerateArray().Select(e => e.GetString()).ToList();
Check("config: the player added after jellyfin's plugins", cfgPlugins.SequenceEqual(new[] { "htmlAudioPlayer/plugin", "syncPlay/plugin", "DogEarPlayer" }), string.Join(",", cfgPlugins));
Check("config: other settings kept", System.Text.Json.JsonDocument.Parse(cfgOut).RootElement.TryGetProperty("themes", out _));
Eq("config: added once", cfgOut, WebClientInjectionStartupFilter.InjectConfig(cfgOut));
Eq("config: unreadable left alone", "{not json", WebClientInjectionStartupFilter.InjectConfig("{not json"));
Eq("config: no plugin list left alone", "{\"themes\":[]}", WebClientInjectionStartupFilter.InjectConfig("{\"themes\":[]}"));

// ---------------- the edited files' ETag
var tagA = WebClientInjectionStartupFilter.EntityTag(System.Text.Encoding.UTF8.GetBytes("<html>a</html>"));
Check("etag: weak (a compressed copy is byte-different), dogear-, from the bytes", System.Text.RegularExpressions.Regex.IsMatch(tagA, "^W/\"dogear-[0-9a-f]{16}\"$") && tagA != WebClientInjectionStartupFilter.EntityTag(System.Text.Encoding.UTF8.GetBytes("<html>b</html>")), tagA);
bool NoneMatch(string header) => WebClientInjectionStartupFilter.NoneMatchHas(header, tagA);
Check("if-none-match: lists, tabs, a comma inside a tag, the same tag sent strong, *; junk and bare tags match nothing",
    NoneMatch("\t\"a,b\" ,\t" + tagA) && NoneMatch(" " + tagA[2..]) && NoneMatch("*")
    && !NoneMatch("junk, " + tagA) && !NoneMatch("\"open") && !NoneMatch(tagA[3..^1]) && !NoneMatch(string.Empty));

// ---------------- 1.8.1 review: what devices send to the log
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
    Check("resources", resources.Count == 5 && resources.Any(r => r.EndsWith("jellyfin-fallback.css", StringComparison.Ordinal)) && resources.Any(r => r.EndsWith("Web.player.js", StringComparison.Ordinal)));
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
// The page and config.json with a Vary of another header whose name holds "Accept-Encoding".
app.Map("/varied/web/index.html", b => b.Run(async c =>
{
    c.Response.ContentType = "text/html";
    c.Response.Headers.Vary = "X-Accept-Encoding-Hint";
    await c.Response.WriteAsync(bigHtml);
}));
app.Map("/varied/web/config.json", b => b.Run(async c =>
{
    c.Response.ContentType = "application/json";
    c.Response.Headers.Vary = "X-Accept-Encoding-Hint";
    await c.Response.WriteAsync(File.ReadAllText(Path.Combine(webRoot, "config.json")));
}));
await app.StartAsync();
using (var http = new HttpClient(new HttpClientHandler { AutomaticDecompression = DecompressionMethods.None }))
{
    async Task<(HttpResponseMessage Resp, string Body, byte[] Raw)> Load(string path, string? acceptEncoding, string? ifNoneMatch = null, (string Name, string Value)? extra = null)
    {
        var req = new HttpRequestMessage(HttpMethod.Get, "http://127.0.0.1:18096" + path);
        if (extra is { } header)
        {
            req.Headers.TryAddWithoutValidation(header.Name, header.Value);
        }

        if (acceptEncoding is not null)
        {
            req.Headers.TryAddWithoutValidation("Accept-Encoding", acceptEncoding);
        }

        if (ifNoneMatch is not null)
        {
            req.Headers.TryAddWithoutValidation("If-None-Match", ifNoneMatch);
        }

        var resp = await http.SendAsync(req);
        var raw = await resp.Content.ReadAsByteArrayAsync();
        var coding = string.Join(",", resp.Content.Headers.ContentEncoding);
        using var input = new MemoryStream(raw);
        using Stream decoded = coding == "br" ? new System.IO.Compression.BrotliStream(input, System.IO.Compression.CompressionMode.Decompress)
            : coding == "gzip" ? new System.IO.Compression.GZipStream(input, System.IO.Compression.CompressionMode.Decompress) : input;
        using var reader = new StreamReader(decoded);
        return (resp, reader.ReadToEnd(), raw);
    }

    string CodingOf(HttpResponseMessage r) => string.Join(",", r.Content.Headers.ContentEncoding);
    string TagOf(HttpResponseMessage r) => r.Headers.ETag?.ToString() ?? string.Empty;
    bool Varies(HttpResponseMessage r) => r.Headers.Vary.Contains("Accept-Encoding", StringComparer.OrdinalIgnoreCase);
    // Sent with its length, unless compressed (chunked, as Jellyfin's own compression sends it). Read from
    // TransferEncodingChunked: once the body is read, HttpClient fills ContentLength in from it, sent or not.
    bool Sized(HttpResponseMessage r) => r.Headers.TransferEncodingChunked != true || CodingOf(r).Length > 0;

    foreach (var path in new[] { "/jf/web/", "/jf/web/index.html" })
    {
        var (resp, body, raw) = await Load(path, "gzip, br", "\"abc\"");
        Eq("status " + path, HttpStatusCode.OK, resp.StatusCode);
        Check("injected " + path, body.Contains("../Audiobooks/Client/audiobooks.js") && body.Contains("<div id=\"reactRoot\">"), body.Length.ToString());
        Check("not chunked unless compressed (a compressed page goes out chunked, as Jellyfin's own does) " + path, Sized(resp), $"chunked {resp.Headers.TransferEncodingChunked} [{CodingOf(resp)}]");
        Check("Brotli where the device takes br (Jellyfin's compression), with a weak dogear- ETag and Vary " + path,
            CodingOf(resp) == "br" && raw.Length * 3 < System.Text.Encoding.UTF8.GetByteCount(body) && System.Text.RegularExpressions.Regex.IsMatch(TagOf(resp), "^W/\"dogear-[0-9a-f]{16}\"$") && Varies(resp),
            $"{CodingOf(resp)} {TagOf(resp)} {raw.Length} of {body.Length}");
    }

    var page = await Load("/jf/web/", "gzip, br");
    var etag = TagOf(page.Resp);
    var gz = await Load("/jf/web/", "gzip, deflate");
    Check("gzip where the device takes gzip and not br: the same page and ETag", CodingOf(gz.Resp) == "gzip" && gz.Body == page.Body && TagOf(gz.Resp) == etag && Varies(gz.Resp), CodingOf(gz.Resp));
    var plain = await Load("/jf/web/", null);
    var refused = await Load("/jf/web/", "identity;q=1, gzip;q=0.5");
    Check("plain where the device takes neither (or prefers identity): the same page and ETag, not chunked",
        new[] { plain, refused }.All(p => CodingOf(p.Resp) == string.Empty && p.Body == page.Body && TagOf(p.Resp) == etag && Sized(p.Resp)),
        $"[{CodingOf(plain.Resp)}] [{CodingOf(refused.Resp)}] chunked {plain.Resp.Headers.TransferEncodingChunked} {refused.Resp.Headers.TransferEncodingChunked}");
    var reload = await Load("/jf/web/", "gzip, br", etag);
    Check("a reload with the page's ETag gets a 304: no body, the ETag, Vary", reload.Resp.StatusCode == HttpStatusCode.NotModified && reload.Raw.Length == 0 && TagOf(reload.Resp) == etag && Varies(reload.Resp), $"{reload.Resp.StatusCode} {reload.Raw.Length}");
    var listed = await Load("/jf/web/index.html", "br", "\"older\", " + etag);
    var any = await Load("/jf/web/", null, "*");
    Check("If-None-Match read as a list, weakly, and \"*\"", listed.Resp.StatusCode == HttpStatusCode.NotModified && any.Resp.StatusCode == HttpStatusCode.NotModified, $"{listed.Resp.StatusCode} {any.Resp.StatusCode}");

    var cfgFile = await Load("/jf/web/config.json", "gzip, br");
    Check("config.json served with the player", cfgFile.Resp.StatusCode == HttpStatusCode.OK && cfgFile.Body.Contains("\"DogEarPlayer\"") && cfgFile.Body.Contains("htmlAudioPlayer/plugin"), cfgFile.Body.Length.ToString());
    Check("config.json not chunked unless compressed", Sized(cfgFile.Resp), $"chunked {cfgFile.Resp.Headers.TransferEncodingChunked} [{CodingOf(cfgFile.Resp)}]");
    var cfgTag = TagOf(cfgFile.Resp);
    var cfgReload = await Load("/jf/web/config.json", "gzip, br", cfgTag);
    Check("config.json: compressed, its own ETag, and a 304 on a reload", CodingOf(cfgFile.Resp) == "br" && cfgTag.StartsWith("W/\"dogear-", StringComparison.Ordinal) && cfgTag != etag && cfgReload.Resp.StatusCode == HttpStatusCode.NotModified, $"{CodingOf(cfgFile.Resp)} {cfgTag} {cfgReload.Resp.StatusCode}");

    // all-index-range-head, as Home Load Probe, Web Client Fixes and Server Control Interface fixed theirs: a Range
    // request, or a precondition judged against the unedited file, must not get Jellyfin's file without DogEar.
    foreach (var (path, marker) in new[] { ("/jf/web/index.html", "../Audiobooks/Client/audiobooks.js"), ("/jf/web/config.json", "\"DogEarPlayer\"") })
    {
        var whole = await Load(path, null);
        var ranged = await Load(path, null, extra: ("Range", "bytes=0-99"));
        var rangedBr = await Load(path, "br", extra: ("Range", "bytes=0-99"));
        var ifRange = await Load(path, null, extra: ("If-Range", "Mon, 01 Jan 1990 00:00:00 GMT"));
        Check("a Range request gets the whole edited file (200), not part of the unedited one, and no Accept-Ranges " + path,
            new[] { ranged, rangedBr, ifRange }.All(p => p.Resp.StatusCode == HttpStatusCode.OK && p.Body == whole.Body && p.Body.Contains(marker) && TagOf(p.Resp) == TagOf(whole.Resp) && !p.Resp.Headers.AcceptRanges.Any())
            && !whole.Resp.Headers.AcceptRanges.Any(),
            $"{ranged.Resp.StatusCode} {ranged.Raw.Length} B [{string.Join(",", ranged.Resp.Headers.AcceptRanges)}], br {rangedBr.Resp.StatusCode} {CodingOf(rangedBr.Resp)}, plain [{string.Join(",", whole.Resp.Headers.AcceptRanges)}]");
        var unmodified = await Load(path, null, extra: ("If-Unmodified-Since", "Mon, 01 Jan 1990 00:00:00 GMT"));
        var anyTag = await Load(path, null, extra: ("If-Match", "*"));
        Check("If-Unmodified-Since isn't judged against the unedited file's date (the edited one has none), and If-Match * passes: the edited file " + path,
            new[] { unmodified, anyTag }.All(p => p.Resp.StatusCode == HttpStatusCode.OK && p.Body == whole.Body && TagOf(p.Resp) == TagOf(whole.Resp)),
            $"{unmodified.Resp.StatusCode} {anyTag.Resp.StatusCode}");
        var ownTag = await Load(path, null, extra: ("If-Match", TagOf(whole.Resp)));
        Check("If-Match with the edited file's weak tag: 412, as no tag compared strongly matches a weak one (RFC 9110 13.1.1) " + path,
            ownTag.Resp.StatusCode == HttpStatusCode.PreconditionFailed, ownTag.Resp.StatusCode.ToString());
        var varied = await Load("/varied/web/" + Path.GetFileName(path), null);
        Check("Vary gets Accept-Encoding as a token of its own, beside another header's name that holds it " + path,
            varied.Resp.StatusCode == HttpStatusCode.OK && varied.Body.Contains(marker) && Varies(varied.Resp) && varied.Resp.Headers.Vary.Contains("X-Accept-Encoding-Hint"),
            string.Join(",", varied.Resp.Headers.Vary));
    }

    var js = new HttpRequestMessage(HttpMethod.Get, "http://127.0.0.1:18096/jf/web/main.js");
    js.Headers.TryAddWithoutValidation("Accept-Encoding", "gzip");
    var jsResp = await http.SendAsync(js);
    Check("other files untouched + still compressed", jsResp.Content.Headers.ContentEncoding.Contains("gzip") || (await jsResp.Content.ReadAsStringAsync()).Contains("console.log"));

    var broken = await http.GetAsync("http://127.0.0.1:18096/broken/web/index.html");
    Eq("1.8.1: an error further down the pipeline passes through (500, not an empty 200)", HttpStatusCode.InternalServerError, broken.StatusCode);
}
await app.StopAsync();

// ---------------- DogEar's web files (ClientController), compressed by DogEar, through Jellyfin's response compression
// A server set up around the plugin's controllers as Jellyfin 12.4 sets one up: ASP.NET's response compression with its
// defaults (Brotli and gzip at their fastest; over HTTPS only the files of the static files middleware, which asks for
// it), Jellyfin's own web files, then routing and authorization. Ahead of them, as in Jellyfin, ASP.NET's forwarded
// headers: a request with X-Forwarded-Proto: https from the loopback (a proxy it trusts) is taken as HTTPS, as
// Jellyfin's own TLS makes one too. Of DogEar's controllers only
// ClientController, made without the books and users its files don't need.
// The headers a check answers wrongly, by the answer each should get.
string WrongAnswers(Func<string, bool> accepts, params (string Header, bool Takes)[] cases)
    => string.Join("; ", cases.Where(c => accepts(c.Header) != c.Takes).Select(c => $"\"{c.Header}\" should be {c.Takes}"));
var wrongBrotli = WrongAnswers(ClientController.AcceptsBrotli, ("gzip, deflate, br, zstd", true), ("BR;q=0.5", true), ("*;q=0, br", true),
    ("br;q=0.5, gzip;q=0.5", true), ("br, *", true), ("br;q=0, gzip", false), ("br;q=0.5, *", false), ("br; q=0.000", false), ("gzip;q=1.0, br;q=0.1", false),
    ("*", false), ("gzip", false), ("brotli", false), (string.Empty, false));
Check("Accept-Encoding: br taken by name, in any case, with a q above 0 and none lower than gzip's or else \"*\"'s (Brotli on a tie); not by \"*\", q=0 or a header that can't be read",
    wrongBrotli.Length == 0, wrongBrotli);
var wrongGzip = WrongAnswers(ClientController.AcceptsGzip, ("gzip, deflate", true), ("GZIP;q=0.001", true), ("*", true), ("*;q=0, gzip", true),
    ("gzip;q=0, *", false), ("*;q=0", false), ("br", false), ("identity", false), (string.Empty, false));
Check("Accept-Encoding: gzip taken by name or else \"*\", with a q above 0; a coding named outranks \"*\" wherever it is", wrongGzip.Length == 0, wrongGzip);

var clientWeb = Directory.CreateTempSubdirectory().FullName;
byte[] Embedded(string name)
{
    using var stream = typeof(ClientController).Assembly.GetManifestResourceStream("Jellyfin.Plugin.DogEar.Web." + name)!;
    using var copy = new MemoryStream();
    stream.CopyTo(copy);
    return copy.ToArray();
}

// A script's source as the server reads it: one byte order mark left out, as its StreamReader does.
string Source(string name)
{
    var text = Encoding.UTF8.GetString(Embedded(name));
    return text.StartsWith('\ufeff') ? text[1..] : text;
}

// A file as DogEar sends it, from the server's own code (ClientController.AsSent, which its responses compress): a
// script without its comments, a style sheet as it is.
byte[] AsSent(string name) => ClientController.AsSent(name) ?? throw new InvalidOperationException("no web file " + name);

// The scripts go out without their comments (dogear-strip-comments-served, as Web Client Fixes' since its 0.15.0).
// StripComments on the edges of its rule, each case with what it gives...
var stripEdges = new[]
{
    ("/*\n * header\n */\nvar a = 1; // kept\n    // gone\nvar b = '//not a comment';\n", "var a = 1; // kept\nvar b = '//not a comment';"),
    ("/* one line */ var a;\n// gone\nvar b;", "/* one line */ var a;\nvar b;"),
    ("// c\nif (a) {\n\n    b()\n\t  (c)\n  }\r\n", "if (a) {\nb()\n(c)\n}"),
    // The header (Web Client Fixes' header cases): it goes only when nothing but white space and comments follows its
    // */, and its */ is the first after its /*.
    ("/* map */ 'use strict'; /* note */\nvar a;", "/* map */ 'use strict'; /* note */\nvar a;"),
    ("/* a\n */ init(); /* b */\nvar c;", "/* a\n*/ init(); /* b */\nvar c;"),
    ("/*/\n still comment */\nvar a;", "var a;"),
    ("/**/\nvar a;", "var a;"),
    ("/*\n * map\n */ /* global ApiClient */ // end\nx;", "x;"),
    ("/* a\n */ /* b\n c */\nx;", "/* a\n*/ /* b\nc */\nx;"),
    ("/* a */ // x\ry;\nz;", "/* a */ // x\ry;\nz;"),
    ("/* a */ // x\u2028y;\nz;", "/* a */ // x\u2028y;\nz;"),
    ("/* a */ // x\u2029y;\nz;", "/* a */ // x\u2029y;\nz;"),
    ("/* a\r\n */ // b\r\nx;", "x;"),
    // A line starting with // goes only after the header, and only when it holds only comments (a \r, U+2028 or U+2029
    // ends one): a header that stays keeps its line holding its */, and code after such a terminator stays.
    ("/* a\n// b */ code(); /* c */\n// d\nx();", "/* a\n// b */ code(); /* c */\nx();"),
    ("foo();\n  // note\rbar();\nbaz();", "foo();\n// note\rbar();\nbaz();"),
    ("foo();\n  // note\u2028bar();\nbaz();", "foo();\n// note\u2028bar();\nbaz();"),
    ("foo();\n  // note\u2029bar();\nbaz();", "foo();\n// note\u2029bar();\nbaz();"),
    ("foo();\n// a\r // b\u2028/* c */\u2029\nbaz();", "foo();\nbaz();"),
    ("/* a\n */ // x\r// y\u2028/* z */\nw;", "w;"),
};
Check("StripComments: a comment's text inside a line of code stays (only whole lines go); indentation and blank lines go, every other line break stays; the header goes whole, and only when nothing but comments follows its */; a // line goes only after the header, and only when it holds only comments",
    stripEdges.All(c => ClientController.StripComments(c.Item1) == c.Item2), string.Join(" | ", stripEdges.Select(c => ClientController.StripComments(c.Item1))));

// ...and against strip() in tools/check-served.js, a JavaScript copy of the plugins' StripComments, which every build
// holds the shipped scripts to (the same code stripped): both must give the same text, on DogEar's scripts and on the
// edges of the rule (Web Client Fixes' cases), or the build goes on checking a rule the server no longer follows. So
// StripComments and strip() change in one branch (tools/ is the All plugins conversation's): a branch that changes
// either alone fails here.
var scripts = new[] { "player.js", "audiobooks.js" };
var stripCases = scripts.Select(Source).Concat(stripEdges.Select(c => c.Item1)).Concat(new[]
{
    string.Empty,
    "  /* indented header */  \r\nvar a;",
    "/* header\n */ var a;\nvar b;",
    "/* never closed\nvar a;",
    "var a; /* not a header */\nvar b;",
    "var a;\n  /* a comment on its own line */\nvar b;\n/* over\n  lines */ var c;",
    "\u0085\u00a0var a;\u2028\u3000\n\ufeffvar b;\ufeff\n\u200b",
    "/* a */ /* b *//\nx;",
}).ToArray();
// Every run of up to three of these after a header's */, on a header of one line, of two, and of two whose last starts
// with //, and on a line of its own: hand-picked cases miss what the next change of the rule turns on, these find where
// DogEar's copy and strip() part (the white space is where .NET's trimming and JavaScript's differ). Web Client Fixes'
// suite runs only its own cases (wcf-strip-generated-headers).
var afterClose = new[] { string.Empty, " ", "\t", "\u00a0", "\u0085", "\ufeff", "/* x */", "/* x", "// x", "\r", "\u2028", "\u2029", "y;", "*/", "/" };
var tails = afterClose.SelectMany(x => afterClose.SelectMany(y => afterClose.Select(z => x + y + z))).Distinct();
// Each also on a line of its own between two of code, where the // line rule meets it.
var generated = tails.SelectMany(t => new[] { $"/* a */{t}\nz;", $"/* a\n */{t}\nz;", $"/* a\n// b */{t}\nz;", $"y;\n{t}\nz;" }).ToArray();
var (strippedByTool, stripError) = StripByCheckServed(stripCases.Concat(generated).ToArray());
Check("tools/check-served.js's strip() runs", stripError is null, stripError);
if (strippedByTool is not null)
{
    var differing = generated.Select((c, i) => (Input: c, Got: strippedByTool[stripCases.Length + i], Expected: ClientController.StripComments(c))).Where(c => c.Got != c.Expected).ToArray();
    Check($"tools/check-served.js's strip() gives what StripComments does (all {generated.Length} runs of up to three of white space, comments, code and line ends, after a header's */ or on a line of their own)",
        differing.Length == 0, differing.Length == 0 ? null : $"{differing.Length} differ, first {System.Text.Json.JsonSerializer.Serialize(differing[0])}");
}
for (var i = 0; strippedByTool is not null && i < stripCases.Length; i++)
{
    var name = i < scripts.Length ? scripts[i] : $"case {i - scripts.Length + 1}";
    var (got, expected) = (strippedByTool[i], ClientController.StripComments(stripCases[i]));
    Check($"tools/check-served.js's strip() gives what StripComments does ({name})", got == expected,
        Math.Max(got.Length, expected.Length) > 200 ? $"{got.Length} chars, StripComments {expected.Length}; first difference at {got.Zip(expected).TakeWhile(p => p.First == p.Second).Count()}"
            : $"got {System.Text.Json.JsonSerializer.Serialize(got)}, StripComments {System.Text.Json.JsonSerializer.Serialize(expected)}");
}

// Devices get node tools/strip.js's output on Web/player.js and Web/audiobooks.js, byte for byte (the bytes before
// compression; the HTTP checks below hold the compressed ones to them).
var repo = RepoRoot();
foreach (var name in scripts)
{
    var (fromTool, why) = StrippedByTool(name);
    var sentBytes = AsSent(name);
    Check($"{name} is sent as tools/strip.js leaves it, byte for byte", fromTool is not null && sentBytes.AsSpan().SequenceEqual(fromTool),
        fromTool is null ? why : $"{sentBytes.Length} bytes sent, {fromTool.Length} from tools/strip.js (an old plugin DLL? ./build.sh --plugin DogEar builds it)");
}

var player = AsSent("player.js"); // DogEar's player as sent, also the bytes of a file of Jellyfin's own and of an API answer
File.WriteAllBytes(Path.Combine(clientWeb, "main.js"), player); // a file of Jellyfin's own, the size of DogEar's player
var clientBuilder = WebApplication.CreateBuilder();
clientBuilder.Logging.ClearProviders();
clientBuilder.WebHost.UseUrls("http://127.0.0.1:0");
clientBuilder.Services.AddResponseCompression();
clientBuilder.Services.AddTransient(_ => new ClientController(null!, null!));
clientBuilder.Services.AddControllers().ConfigureApplicationPartManager(parts =>
{
    parts.ApplicationParts.Clear();
    parts.ApplicationParts.Add(new AssemblyPart(typeof(ClientController).Assembly));
    foreach (var provider in parts.FeatureProviders.OfType<ControllerFeatureProvider>().ToList())
    {
        parts.FeatureProviders.Remove(provider);
    }

    parts.FeatureProviders.Add(new OnlyClientController());
}).AddControllersAsServices();
var clientApp = clientBuilder.Build();
clientApp.UseForwardedHeaders(new ForwardedHeadersOptions { ForwardedHeaders = ForwardedHeaders.XForwardedProto });
clientApp.UseResponseCompression();
clientApp.UseStaticFiles(new StaticFileOptions { FileProvider = new PhysicalFileProvider(clientWeb), RequestPath = "/web" });
clientApp.UseRouting();
clientApp.UseAuthorization();
clientApp.MapControllers();
clientApp.MapGet("/Own/answer.js", () => Results.Bytes(player, "application/javascript")); // as Jellyfin's API answers
await clientApp.StartAsync();
var clientUrl = clientApp.Urls.First();
using (var clientHttp = new HttpClient(new HttpClientHandler { AutomaticDecompression = DecompressionMethods.None }))
{
    async Task<(HttpResponseMessage Resp, byte[] Raw)> Served(string path, string? acceptEncoding, bool https = false, HttpMethod? method = null)
    {
        var req = new HttpRequestMessage(method ?? HttpMethod.Get, clientUrl + path);
        if (acceptEncoding is not null)
        {
            req.Headers.TryAddWithoutValidation("Accept-Encoding", acceptEncoding);
        }

        if (https)
        {
            req.Headers.TryAddWithoutValidation("X-Forwarded-Proto", "https");
        }

        var resp = await clientHttp.SendAsync(req);
        return (resp, await resp.Content.ReadAsByteArrayAsync());
    }

    // Decoded once, by the one coding the response names: a body compressed twice, or named twice, isn't the file.
    byte[] Decoded(HttpResponseMessage resp, byte[] raw)
    {
        var coding = Coding(resp);
        if (coding is not ("" or "br" or "gzip"))
        {
            return Array.Empty<byte>();
        }

        using var input = new MemoryStream(raw);
        using Stream decoding = coding == "br" ? new BrotliStream(input, CompressionMode.Decompress)
            : coding == "gzip" ? new GZipStream(input, CompressionMode.Decompress) : input;
        using var output = new MemoryStream();
        try
        {
            decoding.CopyTo(output);
        }
        catch (InvalidDataException)
        {
            return Array.Empty<byte>();
        }

        return output.ToArray();
    }

    string Coding(HttpResponseMessage resp) => string.Join(", ", resp.Content.Headers.ContentEncoding);
    bool VariesOnce(HttpResponseMessage resp) => resp.Headers.Vary.Count(v => v.Equals("Accept-Encoding", StringComparison.OrdinalIgnoreCase)) == 1;
    string CacheOf(HttpResponseMessage resp) => resp.Headers.TryGetValues("Cache-Control", out var values) ? string.Join(", ", values) : string.Empty;

    var sent = new Dictionary<string, (int Plain, int Brotli, int Gzip)>(); // each file's size, and as DogEar sends it
    foreach (var (name, type) in new[] { ("player.js", "application/javascript"), ("audiobooks.js", "application/javascript"), ("audiobooks.css", "text/css"), ("jellyfin-fallback.css", "text/css") })
    {
        var asSent = AsSent(name);
        var path = $"/Audiobooks/Client/{name}?v=0.9.5.0";
        var asBrotli = await Served(path, "gzip, deflate, br, zstd");
        var asGzip = await Served(path, "gzip, deflate");
        var asIs = await Served(path, null);
        var asIdentity = await Served(path, "identity");
        // A length the server sent: once the body is read, HttpClient works one out itself where none came (chunked).
        string Detail((HttpResponseMessage Resp, byte[] Raw) r) => $"{(int)r.Resp.StatusCode} [{Coding(r.Resp)}] vary [{r.Resp.Headers.Vary}] {(r.Resp.Headers.TransferEncodingChunked == true ? "chunked" : "length " + r.Resp.Content.Headers.ContentLength)}, {r.Raw.Length} B, the file {asSent.Length} B";
        bool Sent((HttpResponseMessage Resp, byte[] Raw) r, string coding) => r.Resp.StatusCode == HttpStatusCode.OK && Coding(r.Resp) == coding && Decoded(r.Resp, r.Raw).SequenceEqual(asSent)
            && r.Resp.Headers.TransferEncodingChunked != true && r.Resp.Content.Headers.ContentLength == r.Raw.Length && VariesOnce(r.Resp) && r.Resp.Content.Headers.ContentType?.ToString() == type + "; charset=utf-8"
            && CacheOf(r.Resp).Contains("immutable", StringComparison.Ordinal);
        // Under 35%: stripped code compresses less well than commented code (player.js 27% at 0.9.8.0's strip). How
        // small Brotli gets against Jellyfin's own compression is the player's check below.
        Check($"{name}: Brotli where the device takes br, compressed once (by DogEar, at its smallest: Jellyfin's compression leaves it), the file inside, with its length, Vary, the type and charset, immutable",
            Sent(asBrotli, "br") && asBrotli.Raw.Length * 20 < asSent.Length * 7, Detail(asBrotli));
        Check($"{name}: gzip where the device takes gzip and not br, compressed once, the file inside, with its length and Vary", Sent(asGzip, "gzip") && asGzip.Raw.Length < asSent.Length / 2, Detail(asGzip));
        Check($"{name}: as it is where the device takes neither (no Accept-Encoding, or identity), with Vary", Sent(asIs, string.Empty) && Sent(asIdentity, string.Empty), Detail(asIs) + " / " + Detail(asIdentity));
        sent[name] = (asSent.Length, asBrotli.Raw.Length, asGzip.Raw.Length);
    }

    var refusedBr = await Served("/Audiobooks/Client/player.js", "br;q=0, gzip");
    var refusedBoth = await Served("/Audiobooks/Client/player.js", "br;q=0, gzip;q=0, deflate");
    var star = await Served("/Audiobooks/Client/player.js", "*");
    var gzipFirst = await Served("/Audiobooks/Client/player.js", "gzip;q=1.0, br;q=0.1");
    Check("q-values: br refused with q=0, or below gzip's, gets gzip; both refused gets the file as it is (Jellyfin's compression doesn't step in); \"*\" gets gzip",
        Coding(refusedBr.Resp) == "gzip" && Decoded(refusedBr.Resp, refusedBr.Raw).SequenceEqual(player)
        && Coding(gzipFirst.Resp) == "gzip" && Decoded(gzipFirst.Resp, gzipFirst.Raw).SequenceEqual(player)
        && Coding(refusedBoth.Resp) == string.Empty && refusedBoth.Raw.SequenceEqual(player) && VariesOnce(refusedBoth.Resp)
        && Coding(star.Resp) == "gzip" && Decoded(star.Resp, star.Raw).SequenceEqual(player),
        $"[{Coding(refusedBr.Resp)}] [{Coding(gzipFirst.Resp)}] [{Coding(refusedBoth.Resp)}] [{Coding(star.Resp)}]");
    var unversioned = await Served("/Audiobooks/Client/player.js", "br");
    Check("Cache-Control as before: an hour without ?v=", CacheOf(unversioned.Resp) == "public, max-age=3600" && Coding(unversioned.Resp) == "br", CacheOf(unversioned.Resp));

    var jellyfinsOwn = await Served("/web/main.js", "gzip, deflate, br");
    var jellyfinsOwnHttps = await Served("/web/main.js", "gzip, deflate, br", https: true);
    var apiAnswer = await Served("/Own/answer.js", "gzip, deflate, br");
    var apiAnswerHttps = await Served("/Own/answer.js", "gzip, deflate, br", https: true);
    var overHttps = await Served("/Audiobooks/Client/audiobooks.js?v=0.9.5.0", "gzip, deflate, br", https: true);
    Check("over HTTPS Jellyfin's compression sends an API answer whole (its web files it compresses: StaticFileOptions' default), and DogEar's scripts still go out with Brotli",
        Coding(apiAnswer.Resp) == "br" && Coding(apiAnswerHttps.Resp) == string.Empty && apiAnswerHttps.Raw.SequenceEqual(player)
        && Coding(jellyfinsOwn.Resp) == "br" && Coding(jellyfinsOwnHttps.Resp) == "br"
        && Coding(overHttps.Resp) == "br" && Decoded(overHttps.Resp, overHttps.Raw).SequenceEqual(AsSent("audiobooks.js")) && overHttps.Raw.Length == sent["audiobooks.js"].Brotli,
        $"an API answer [{Coding(apiAnswer.Resp)}] then over HTTPS [{Coding(apiAnswerHttps.Resp)}]; a web file [{Coding(jellyfinsOwn.Resp)}] then [{Coding(jellyfinsOwnHttps.Resp)}]; DogEar's over HTTPS [{Coding(overHttps.Resp)}] {overHttps.Raw.Length} B");
    Check("DogEar's Brotli of the player is at least a fifth smaller than Jellyfin's of the same bytes",
        sent["player.js"].Brotli * 5 < jellyfinsOwn.Raw.Length * 4, $"{sent["player.js"].Brotli} B vs Jellyfin's {jellyfinsOwn.Raw.Length} B");
    var head = await Served("/Audiobooks/Client/player.js?v=0.9.5.0", "br", method: HttpMethod.Head);
    Check("HEAD as before: the routes take GET only", head.Resp.StatusCode == HttpStatusCode.MethodNotAllowed && head.Raw.Length == 0, $"{(int)head.Resp.StatusCode} {head.Raw.Length} B");

    // The size budget (root CLAUDE.md, "Scripts every device loads"): every device downloads both scripts once a
    // version and runs them on every page load, whether or not it plays a book. Held here as DogEar sends them: without
    // their comments, with Brotli, to every browser and WebView over HTTPS (over plain HTTP browsers ask for gzip only).
    // Set when the scripts were first sent stripped, for 0.9.8.0 (11 KB and 48 KB then), with room for the planned work. Raise a budget only
    // on purpose, and say why in the commit. The sizes go to stderr, which build.sh shows (of the rest it shows only
    // the last line).
    foreach (var (name, budgetKb) in new[] { ("player.js", 14), ("audiobooks.js", 56) })
    {
        var (plain, brotli, gzip) = sent[name];
        Console.Error.WriteLine($"{name}: {Math.Round(brotli / 1024.0)} KB with Brotli as DogEar sends it ({Math.Round(gzip / 1024.0)} KB with gzip, {Math.Round(plain / 1024.0)} KB stripped, uncompressed); budget {budgetKb} KB");
        Check($"size budget: {name} at most {budgetKb} KB with Brotli as DogEar sends it", brotli <= budgetKb * 1024, $"{brotli} bytes");
    }
}
await clientApp.StopAsync();

Console.WriteLine($"\n{pass} passed, {fail} failed");
return fail == 0 ? 0 : 1;

// Each text as tools/check-served.js's strip() leaves it, through node (as JSON both ways, so no character is lost on
// the way); or why it couldn't run. The tool is in the repository holding the suite's build folder, the first folder up
// with a build.sh (the build maps source paths, so CallerFilePath can't; and a worktree inside another checkout must not
// reach that checkout's copy).
(string[]? Texts, string? Error) StripByCheckServed(string[] texts)
{
    var up = new DirectoryInfo(AppContext.BaseDirectory);
    while (up is not null && !File.Exists(Path.Combine(up.FullName, "build.sh")))
    {
        up = up.Parent;
    }

    var tool = up is null ? null : Path.Combine(up.FullName, "tools", "check-served.js");
    if (tool is null || !File.Exists(tool))
    {
        return (null, $"tools/check-served.js not found in the repository holding {AppContext.BaseDirectory}");
    }

    var start = new System.Diagnostics.ProcessStartInfo("node") { RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false, StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8 };
    start.ArgumentList.Add("-e");
    start.ArgumentList.Add("const { strip } = require(process.argv[1]); process.stdout.write(JSON.stringify(JSON.parse(require('fs').readFileSync(0, 'utf8')).map(s => strip(s))));");
    start.ArgumentList.Add(tool);
    try
    {
        using var run = System.Diagnostics.Process.Start(start)!; // Start returns null only for UseShellExecute
        var errors = run.StandardError.ReadToEndAsync();
        var outputRead = run.StandardOutput.ReadToEndAsync();
        try
        {
            run.StandardInput.Write(System.Text.Json.JsonSerializer.Serialize(texts));
            run.StandardInput.Close();
        }
        catch (IOException)
        {
            // node ended before reading it all (the tool failed to load): its exit code and output say why
        }

        if (!run.WaitForExit(TimeSpan.FromMinutes(1)))
        {
            run.Kill(true);
            return (null, "node didn't end within a minute");
        }

        var output = outputRead.Result;
        if (run.ExitCode != 0)
        {
            return (null, $"node exited {run.ExitCode}: {(output + errors.Result).Trim()}");
        }

        var stripped = System.Text.Json.JsonSerializer.Deserialize<string?[]>(output);
        return stripped?.Length == texts.Length && stripped.All(t => t is not null)
            ? (Array.ConvertAll(stripped, t => t ?? string.Empty), null)
            : (null, $"strip() gave {output.Length} chars that aren't one string per text: {output[..Math.Min(output.Length, 200)]}");
    }
    catch (System.ComponentModel.Win32Exception ex)
    {
        return (null, "node didn't run: " + ex.Message);
    }
    catch (System.Text.Json.JsonException ex)
    {
        return (null, "node's output isn't JSON: " + ex.Message);
    }
}

// Web/<name> as node tools/strip.js leaves it, from the repository's files; or why it couldn't run.
(byte[]? Bytes, string Why) StrippedByTool(string name)
{
    if (repo is null)
    {
        return (null, "no repository holding the suite");
    }

    string? dir = null;
    try
    {
        dir = Directory.CreateTempSubdirectory("dogear-strip-").FullName;
        var output = Path.Combine(dir, name);
        var source = Path.Combine(repo, "DogEar", "Jellyfin.Plugin.DogEar", "Web", name);
        var (exit, _, errors) = RunNode([Path.Combine(repo, "tools", "strip.js")], new() { ["STRIP_IN"] = source, ["STRIP_OUT"] = output });
        return exit == 0 ? (File.ReadAllBytes(output), string.Empty)
            : (null, exit is null ? $"tools/strip.js: {errors}" : $"tools/strip.js: exit {exit}, {errors}");
    }
    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
    {
        return (null, "tools/strip.js's files didn't write or read: " + ex.Message);
    }
    finally
    {
        DeleteTemp(dir);
    }
}

// The repository holding the suite's build folder: the first folder up with a build.sh (the build maps source paths, so
// CallerFilePath can't; and a worktree inside another checkout must not reach that checkout's copy). Null when none.
static string? RepoRoot()
{
    var up = new DirectoryInfo(AppContext.BaseDirectory);
    while (up is not null && !File.Exists(Path.Combine(up.FullName, "build.sh")))
    {
        up = up.Parent;
    }

    return up?.FullName;
}

// node with these arguments and environment: its exit code (null when it didn't run, or it or a process it started kept
// its output open past a minute), what it printed on stdout, and on stderr, or why.
static (int? Exit, string Output, string Errors) RunNode(string[] args, Dictionary<string, string>? env = null)
{
    var start = new System.Diagnostics.ProcessStartInfo("node", args) { RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false };
    foreach (var (name, value) in env ?? [])
    {
        start.Environment[name] = value;
    }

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

// Of the plugin's controllers, only ClientController: the others need Jellyfin's services.
sealed class OnlyClientController : ControllerFeatureProvider
{
    protected override bool IsController(System.Reflection.TypeInfo typeInfo) => typeInfo.AsType() == typeof(ClientController);
}
