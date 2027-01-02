using System.Net;
using System.Reflection;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Security.Claims;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json.Nodes;
using System.Xml;
using System.Xml.Serialization;
using Jellyfin.Plugin.HomeLoadProbe;
using Jellyfin.Plugin.HomeLoadProbe.Api;
using Jellyfin.Plugin.HomeLoadProbe.Configuration;
using Jellyfin.Plugin.HomeLoadProbe.Storage;
using Jellyfin.Plugin.HomeLoadProbe.Web;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Infrastructure;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting.Internal;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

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

// Every folder the suite makes is in this one, deleted at the end.
var tempRoot = Directory.CreateTempSubdirectory("hlp-tests-");
string TempFolder() => tempRoot.CreateSubdirectory(Path.GetRandomFileName()).FullName;

// A body as the device reads it: Brotli, gzip or plain, by its Content-Encoding.
string Decode(byte[] raw, string coding)
{
    using var input = new MemoryStream(raw);
    using Stream decoded = coding == "br" ? new System.IO.Compression.BrotliStream(input, System.IO.Compression.CompressionMode.Decompress)
        : coding == "gzip" ? new System.IO.Compression.GZipStream(input, System.IO.Compression.CompressionMode.Decompress) : input;
    using var reader = new StreamReader(decoded);
    return reader.ReadToEnd();
}

// ---------------- Inject (pure)
const string Page = "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><link rel=\"manifest\" href=\"manifest.json\"><script defer src=\"main.jellyfin.bundle.js\"></script></head><body><div id=\"reactRoot\"></div><script src=\"late.js\"></script></body></html>";
var injected = ProbeInjectionStartupFilter.Inject(Page, "1.0.0.0");
var tagAt = injected.IndexOf("../HomeLoadProbe/probe.js?ver=1.0.0.0&show=1", StringComparison.Ordinal);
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
var dir = TempFolder();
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
foreach (var encoding in new Encoding[] { new UTF8Encoding(true), Encoding.Unicode, Encoding.BigEndianUnicode })
{
    File.WriteAllText(store.FilePath, "[{\"x\":1}]", encoding);
    Check("store: a file saved elsewhere with a byte order mark is read (" + encoding.WebName + ")", new SampleStore(dir, NullLogger<SampleStore>.Instance).ToJson() == "[{\"x\":1}]");
}

var timed = new SampleStore(TempFolder(), NullLogger<SampleStore>.Instance);
timed.Add(new JsonObject { ["x"] = 1 }, 10);
Check("store: writes batched (not yet on disk)", !File.Exists(timed.FilePath));
await Task.Delay(2600);
Check("store: written within ~2 s", File.Exists(timed.FilePath) && File.ReadAllText(timed.FilePath).Contains("\"x\":1"));
timed.Dispose();

// When the saves come, on a clock of the test's own. Each save leaves a new file, seen here as one deleted coming back.
var clock = new ManualClock();
SampleStore StoreIn(string folder) => new(folder, NullLogger<SampleStore>.Instance, clock);
var pacedLog = new List<string>();
var pacedFolder = TempFolder();
var paced = new SampleStore(pacedFolder, new Lines<SampleStore>(pacedLog), clock);
bool Saved(double seconds)
{
    File.Delete(paced.FilePath);
    clock.Advance(TimeSpan.FromSeconds(seconds));
    return File.Exists(paced.FilePath);
}

int OnDisk() => JsonNode.Parse(File.ReadAllText(paced.FilePath)).AsArray().Count;
void AddOne(int length = 1) => paced.Add(new JsonObject { ["x"] = new string('x', length) }, 1000);
int SavesOf(int samples, double apart = 1) => Enumerable.Range(0, samples).Count(_ =>
{
    AddOne();
    return Saved(apart);
});
void AddMb(int mb)
{
    for (var i = 0; i < mb * 1024 / 64; i++)
    {
        AddOne(65000);
    }
}

AddOne();
Check("store: a sample is saved after 2 s", !Saved(1.9) && Saved(0.1));
var steady = SavesOf(60);
Check("store: samples each second are saved every 2 s, not put off by the next", steady == 30, steady + " saves in a minute");
SavesOf(600);
steady = SavesOf(600);
Check("store: a sample each second for long is saved once a minute", steady == 10, steady + " saves in 10 minutes");
clock.Advance(TimeSpan.FromMinutes(1));
Check("store: nothing new, nothing saved", !Saved(7200));
AddMb(4);
Check("store: many samples at once are saved together after 2 s", !Saved(1.9) && Saved(0.1));
var loads = SavesOf(10, 2);
Check("store: ten home screens one after another are each saved after 2 s, with a file of 4 MB", loads == 10, loads + " saves");
AddMb(20);
Check("store: with 44 MB written just before, 24 MB more are saved after 2 s", Saved(2));
AddOne();
Check("store: and the next save waits until they are paid for", !Saved(300) && Saved(240));
AddOne();
paced.Clear();
Check("store: clear is saved at once", File.ReadAllText(paced.FilePath) == "[]");
AddOne();
Check("store: after clear, a sample is saved after 2 s again", !Saved(1.9) && Saved(0.1));
Check("store: the save that waited before clear is gone", !Saved(7200));

// A save that fails: here a folder has the temporary file's name.
Directory.CreateDirectory(paced.FilePath + ".tmp");
AddOne();
clock.Advance(TimeSpan.FromMinutes(10));
Check("store: a save that fails is logged once, not at each try", pacedLog.Count == 1 && pacedLog[0].Contains("could not save"), string.Join(" | ", pacedLog));
Directory.Delete(paced.FilePath + ".tmp");
Check("store: and tried again by itself", Saved(3600) && OnDisk() == 2);
AddMb(40);
Directory.CreateDirectory(paced.FilePath + ".tmp");
clock.Advance(TimeSpan.FromSeconds(62)); // fails twice
Directory.Delete(paced.FilePath + ".tmp");
Check("store: a large file's save that failed is tried again a minute later, then two", pacedLog.Count == 2 && !Saved(119) && Saved(1));
AddOne();
Check("store: what failed doesn't count as written", Saved(2));
AddOne();
Check("store: with a large file, no save waits longer than ten minutes", !Saved(540) && Saved(60));
Directory.CreateDirectory(paced.FilePath + ".tmp");
AddOne();
clock.Advance(TimeSpan.FromHours(5));
Directory.Delete(paced.FilePath + ".tmp");
Check("store: after hours of failed saves, the next is within ten minutes", Saved(600));
paced.Clear();
Directory.Delete(pacedFolder, true);
Check("store: clear works with its folder deleted while the server runs", paced.Clear() && OnDisk() == 0);
Directory.Delete(pacedFolder, true);
AddOne();
clock.Advance(TimeSpan.FromSeconds(2));
Check("store: its folder deleted while the server runs is made again", File.Exists(paced.FilePath) && OnDisk() == 1);
AddOne();
paced.Dispose();
Check("store: what waits is saved as the server stops", OnDisk() == 2 && pacedLog.Count == 3);

// A file that can't be read as the server starts (here a folder with its name) is never written over before it is read.
SampleStore Unread(List<string> log)
{
    var folder = TempFolder();
    Directory.CreateDirectory(Path.Combine(folder, "samples.json"));
    var s = new SampleStore(folder, new Lines<SampleStore>(log), clock);
    s.Add(new JsonObject { ["new"] = 1 }, 1000);
    clock.Advance(TimeSpan.FromMinutes(5));
    Directory.Delete(s.FilePath);
    File.WriteAllText(s.FilePath, "[{\"old\":1}]");
    return s;
}

var unreadLog = new List<string>();
var unread = Unread(unreadLog);
clock.Advance(TimeSpan.FromMinutes(10));
var readLate = File.ReadAllText(unread.FilePath);
Check("store: a file that can't be read at first is read before the first save", readLate == "[{\"old\":1},{\"new\":1}]" && unread.ToJson() == readLate
    && unreadLog.Count == 1 && unreadLog[0].Contains("could not read"), readLate + string.Join(" | ", unreadLog));
unread = Unread(new List<string>());
unread.Add(new JsonObject { ["new"] = 2 }, 2);
clock.Advance(TimeSpan.FromMinutes(10));
Check("store: what it held is kept whole: the number to keep may have changed since the last sample", unread.Count == 3, unread.ToJson());
unread = Unread(new List<string>());
Check("store: a look at the results reads it at once", unread.ToJson() is not null && unread.Count == 2);
unread = Unread(new List<string>());
unread.Clear();
Check("store: clear empties it too", File.ReadAllText(unread.FilePath) == "[]" && unread.Count == 0);
foreach (var (broken, read) in new[]
{
    ("{not json", "[]"), ("", "[]"), ("{}", "[]"), ("[[{\"old\":1}]]", "[]"), ("[{\"old\":1},[{\"old\":2}]]", "[{\"old\":1}]"), ("[{\"old\":1},{\"old\":", "[{\"old\":1}]"), ("[{\"old\":1}] x", "[{\"old\":1}]")
})
{
    var folder = TempFolder();
    var file = Path.Combine(folder, "samples.json");
    foreach (var text in new[] { broken, broken + " " })
    {
        clock.Advance(TimeSpan.FromMinutes(1));
        File.WriteAllText(file, text);
        _ = StoreIn(folder);
    }

    Check("store: that file stays until the save, for a server killed before it", File.Exists(file) && File.ReadAllText(file) == broken + " ");
    clock.Advance(TimeSpan.FromSeconds(2));
    var aside = Directory.GetFiles(folder, "*.broken").Order().Select(File.ReadAllText).ToList();
    Check("store: of a file that can't be read in full, what can be is saved, and each such file is kept", File.ReadAllText(file) == read && aside.SequenceEqual([broken, broken + " "]), broken);
    Check("store: clear deletes those", StoreIn(folder).Clear() && Directory.GetFiles(folder).SequenceEqual([file]), string.Join(" ", Directory.GetFiles(folder)));
}

// Samples, waits, a disk that refuses saves for a while, Clear, a stop and a kill, in orders of every kind (the seed is
// the run's number): what the store holds is what was sent since the last Clear that worked, and the file has it all in ten minutes.
string? RandomRun(int seed)
{
    var random = new Random(seed);
    var folder = TempFolder();
    var sent = new List<int>();
    var steps = new StringBuilder("run " + seed + ": ");
    ManualClock runClock;
    SampleStore s;
    void Start()
    {
        runClock = new ManualClock(); // a killed server's timers never run again
        s = new SampleStore(folder, NullLogger<SampleStore>.Instance, runClock);
    }

    Start();
    var tmp = s.FilePath + ".tmp";
    string Written() => File.Exists(s.FilePath) ? File.ReadAllText(s.FilePath) : "[]";
    string Sent() => "[" + string.Join(',', sent.Select(n => "{\"n\":" + n + "}")) + "]";
    for (var i = 0; i < 40; i++)
    {
        var step = random.Next(12);
        steps.Append(step).Append(' ');
        var refused = Directory.Exists(tmp);
        switch (step)
        {
            case < 5:
                sent.Add(i);
                s.Add(new JsonObject { ["n"] = i }, 1000);
                break;
            case < 8:
                runClock.Advance(TimeSpan.FromSeconds(random.Next(1, 900)));
                break;
            case 8 when refused:
                Directory.Delete(tmp);
                break;
            case 8:
                Directory.CreateDirectory(tmp);
                break;
            case 9:
                if (s.Clear() == refused)
                {
                    return steps + "clear said " + !refused;
                }

                if (!refused)
                {
                    sent.Clear();
                }

                break;
            case 10 when !refused:
                s.Dispose();
                Start();
                break;
            case 11 when !refused:
                runClock.Advance(TimeSpan.FromMinutes(10));
                if (Written() != Sent())
                {
                    return steps + "on disk " + Written() + ", sent " + Sent();
                }

                Start();
                break;
        }

        if (s.ToJson() != Sent())
        {
            return steps + "held " + s.ToJson() + ", sent " + Sent();
        }
    }

    return null;
}

var wrong = Enumerable.Range(0, 200).Select(RandomRun).FirstOrDefault(w => w is not null);
Check("store: nothing is lost or comes back, whatever the order", wrong is null, wrong);

// A store that can't be read or saved still answers, and says what was lost as the server stops.
var noFolder = Path.Combine(TempFolder(), "file");
File.WriteAllText(noFolder, string.Empty);
var lostLog = new List<string>();
var lost = new SampleStore(noFolder, new Lines<SampleStore>(lostLog), clock);
lost.Add(new JsonObject { ["x"] = 1 }, 10);
lost.Dispose();
Check("store: with a file where its folder should be, it starts, and logs what a stop loses", lost.Count == 1 && lostLog.Count == 2 && lostLog[0].Contains("could not read") && lostLog[1].Contains("is lost"), string.Join(" | ", lostLog));

var gone = new List<string>();
var goneFolder = TempFolder();
var goneStore = new SampleStore(goneFolder, new Lines<SampleStore>(gone), clock);
Directory.Delete(goneFolder);
File.WriteAllText(goneFolder, string.Empty);
goneStore.Dispose();
Check("store: nothing to save, nothing said to be lost", !gone.Any(l => l.Contains("is lost")) && !goneStore.Clear() && gone.Any(l => l.Contains("could not clear")), string.Join(" | ", gone));

// Once a file that couldn't be read is read, a save that fails is logged too.
var bothLog = new List<string>();
var both = Unread(bothLog);
Directory.CreateDirectory(both.FilePath + ".tmp");
clock.Advance(TimeSpan.FromHours(1));
Check("store: a save that fails after a read that failed is logged too", bothLog.Count == 2 && bothLog[1].Contains("could not save"), string.Join(" | ", bothLog));
both.Dispose();

// A file put aside is kept once, however many saves fail, and over no other.
var damagedFolder = TempFolder();
var damagedPath = Path.Combine(damagedFolder, "samples.json");
File.WriteAllText(damagedPath, "{not json");
File.WriteAllText(damagedPath + ".1.broken", "an older one");
Directory.CreateDirectory(damagedPath + ".tmp");
var damaged = StoreIn(damagedFolder);
clock.Advance(TimeSpan.FromHours(1));
Check("store: while the save fails, a damaged file stays where it is", File.ReadAllText(damagedPath) == "{not json" && Directory.GetFiles(damagedFolder).Length == 2);
Directory.Delete(damagedPath + ".tmp");
clock.Advance(TimeSpan.FromMinutes(10));
Check("store: then it is kept once, over no other", File.ReadAllText(damagedPath) == "[]" && Directory.GetFiles(damagedFolder).Length == 3
    && File.ReadAllText(damagedPath + ".1.broken") == "an older one" && File.Exists(damagedPath + ".2.broken") && File.ReadAllText(damagedPath + ".2.broken") == "{not json", string.Join(" ", Directory.GetFiles(damagedFolder)));
damaged.Dispose();

// A file that comes once the store has started (its disk mounted late) is read before the first save.
var late = StoreIn(TempFolder());
late.Add(new JsonObject { ["new"] = 1 }, 1000);
File.WriteAllText(late.FilePath, "[{\"old\":1}]");
clock.Advance(TimeSpan.FromSeconds(2));
Check("store: a file that comes before the first save is kept", File.ReadAllText(late.FilePath) == "[{\"old\":1},{\"new\":1}]", File.ReadAllText(late.FilePath));

// A file kept from other accounts stays so, and Clear leaves files of another name.
if (!OperatingSystem.IsWindows())
{
    var mode = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.GroupRead | UnixFileMode.GroupWrite;
    File.SetUnixFileMode(late.FilePath, mode);
    late.Add(new JsonObject { ["new"] = 2 }, 1000);
    clock.Advance(TimeSpan.FromSeconds(2));
    Check("store: a save keeps the file's permissions", File.ReadAllText(late.FilePath).Contains("2") && File.GetUnixFileMode(late.FilePath) == mode);
    File.SetUnixFileMode(late.FilePath, UnixFileMode.None);
    late.Clear();
    Check("store: but for its owner's own", File.GetUnixFileMode(late.FilePath) == (UnixFileMode.UserRead | UnixFileMode.UserWrite));
}

File.WriteAllText(late.FilePath + ".mine.broken", string.Empty);
Check("store: clear deletes only the files a save put aside", late.Clear() && File.Exists(late.FilePath + ".mine.broken"));
late.Dispose();

// Jellyfin tells it is stopping before it waits for the responses still open, and disposes the store after them.
var stopPaths = PathsIn(TempFolder());
var lifetime = new ApplicationLifetime(NullLogger<ApplicationLifetime>.Instance);
var stopping = new SampleStore(stopPaths, NullLogger<SampleStore>.Instance, lifetime);
stopping.Add(new JsonObject { ["x"] = 1 }, 1000);
lifetime.StopApplication();
Check("store: what waits is saved as soon as the server starts to stop", SpinWait.SpinUntil(() => File.Exists(stopping.FilePath), TimeSpan.FromSeconds(20)));
stopping.Dispose();

// The rest of the stop doesn't wait for that save, however long it takes: here, as long as its failure takes to log.
using (var held = new ManualResetEventSlim())
{
    var slowStop = new ApplicationLifetime(NullLogger<ApplicationLifetime>.Instance);
    var slow = new SampleStore(PathsIn(TempFolder()), Fake<ILogger<SampleStore>>.Of((m, _) =>
    {
        held.Wait();
        return m.ReturnType == typeof(bool) ? false : null;
    }), slowStop);
    Directory.CreateDirectory(slow.FilePath);
    slow.Add(new JsonObject { ["x"] = 1 }, 1000);
    Check("store: that save doesn't hold up the stop", Task.Run(slowStop.StopApplication).Wait(TimeSpan.FromSeconds(10)));
    held.Set();
    slow.Dispose();
}

// A file put in the saved one's place meanwhile (a disk mounted over the folder, a copy put back) is kept beside the new one.
var swappedFolder = TempFolder();
var swappedLog = new List<string>();
var swapped = new SampleStore(swappedFolder, new Lines<SampleStore>(swappedLog), clock);
swapped.Add(new JsonObject { ["mine"] = 1 }, 1000);
swapped.Flush();
File.WriteAllText(swapped.FilePath, "[{\"other\":1},{\"other\":2}]");
swapped.Add(new JsonObject { ["mine"] = 2 }, 1000);
swapped.Flush();
swapped.Add(new JsonObject { ["mine"] = 3 }, 1000);
swapped.Flush();
Check("store: a file that isn't the one it saved is kept, not written over", File.ReadAllText(swapped.FilePath) == "[{\"mine\":1},{\"mine\":2},{\"mine\":3}]"
    && Directory.GetFiles(swappedFolder, "*.broken").Select(File.ReadAllText).SequenceEqual(["[{\"other\":1},{\"other\":2}]"]));
Check("store: and the log says so, once", swappedLog.Count == 1 && swappedLog[0].Contains(".broken"), string.Join(" | ", swappedLog));
swapped.Dispose();

// A samples.json that is a link is left alone, whether or not its file is there, until it isn't a link any more.
var elsewhere = Path.Combine(TempFolder(), "elsewhere.json");
File.WriteAllText(elsewhere, "[{\"old\":1}]");
var linkFolder = TempFolder();
File.CreateSymbolicLink(Path.Combine(linkFolder, "samples.json"), elsewhere);
var linkLog = new List<string>();
var linked = new SampleStore(linkFolder, new Lines<SampleStore>(linkLog), clock);
linked.Add(new JsonObject { ["new"] = 1 }, 1000);
linked.Flush();
Check("store: a link is neither read nor written, and the log says so", linked.ToJson() is null && !linked.Clear() && File.ReadAllText(elsewhere) == "[{\"old\":1}]"
    && new FileInfo(linked.FilePath).LinkTarget == elsewhere && linkLog[0].Contains("could not read"), string.Join(" | ", linkLog));
linked.Dispose();
File.Delete(elsewhere);
linked = StoreIn(linkFolder);
linked.Add(new JsonObject { ["new"] = 1 }, 1000);
linked.Flush();
Check("store: nor is one whose file is away", linked.ToJson() is null && new FileInfo(linked.FilePath).LinkTarget == elsewhere);
File.Delete(linked.FilePath);
linked.Flush();
Check("store: what came meanwhile is saved once the link is gone", File.ReadAllText(linked.FilePath) == "[{\"new\":1}]");
linked.Dispose();

// A file that can't be opened: the results say so, and the log once, though nothing waits to be saved.
var shutLog = new List<string>();
var shut = new SampleStore(TempFolder(), new Lines<SampleStore>(shutLog), clock);
Directory.CreateDirectory(shut.FilePath);
Check("store: while the file can't be opened, there are no results to show", shut.ToJson() is null && shut.ToJson() is null
    && Controller(shut, null).GetSamples() is StatusCodeResult { StatusCode: 503 } && shutLog.Count(l => l.Contains("could not read")) == 1, string.Join(" | ", shutLog));
Directory.Delete(shut.FilePath);
Check("store: once it is gone, another that can't be is logged too", shut.ToJson() == "[]" && Directory.CreateDirectory(shut.FilePath).Exists && shut.ToJson() is null
    && shutLog.Count(l => l.Contains("could not read")) == 2, string.Join(" | ", shutLog));
Check("store: a clear that fails says why, each time", !shut.Clear() && !shut.Clear() && shutLog.Count(l => l.Contains("could not clear")) == 2 && shut.ToJson() is null, string.Join(" | ", shutLog));
File.WriteAllText(shut.FilePath + ".1.broken", string.Empty);
Check("store: but deletes what was put aside, which may make the room it needs", !shut.Clear() && !File.Exists(shut.FilePath + ".1.broken"));
shut.Dispose();

// A sample that can't be written (half of a surrogate pair parses, but throws as it is written) is refused as it is
// added: on the save's timer, that ended the whole server (seen live in 12.4). One already in the file does no harm.
var unwritable = new SampleStore(TempFolder(), NullLogger<SampleStore>.Instance);
unwritable.Add(new JsonObject { ["x"] = 1 }, 10);
Check("1.0.6: a sample that can't be written is refused as it is added", !unwritable.Add(JsonNode.Parse("{\"x\":\"\\ud800\"}")!.AsObject(), 10) && unwritable.Count == 1);
unwritable.Clear();
File.WriteAllText(unwritable.FilePath, "[{\"x\":\"\\ud800\"}]");
var hadOne = new SampleStore(Path.GetDirectoryName(unwritable.FilePath)!, NullLogger<SampleStore>.Instance);
hadOne.Add(new JsonObject { ["x"] = 2 }, 10);
hadOne.Flush();
Check("1.0.6: a file with such a sample is read, and saved again", File.ReadAllText(hadOne.FilePath) == "[{\"x\":\"\\ud800\"},{\"x\":2}]", File.ReadAllText(hadOne.FilePath));

// What the samples take is capped as a whole, whatever number is kept, and reading them back takes little more than the
// file: a document of every value in it took 12 bytes for each, so 64 KB of zeros took 400.
var full = new SampleStore(TempFolder(), NullLogger<SampleStore>.Instance, clock); // the clock stands still: saved only below
for (var i = 0; i < 1200; i++)
{
    full.Add(new JsonObject { ["n"] = i, ["x"] = new string('x', 60000) }, 10000);
}

Check("1.0.6: at most 64 MB are kept, the newest", full.Count * 60000L is > 60_000_000 and <= SampleStore.MaxTotalBytes
    && JsonNode.Parse(full.ToJson())!.AsArray()[^1]!["n"]!.GetValue<int>() == 1199, full.Count + " kept");
// The server stopping as a save writes: the store is done only once that save is on disk, or the server could end first.
Task saving;
bool underWay;
var tries = 0;
do
{
    full.Add(new JsonObject { ["try"] = tries }, 10000);
    saving = Task.Run(full.Flush);
    while (!(underWay = File.Exists(full.FilePath + ".tmp")) && !saving.IsCompleted)
    {
        Thread.Yield();
    }
}
while (!underWay && ++tries < 20); // a save that was done before this thread saw it

full.Dispose();
Check("store: a save under way as the server stops is on disk once the store is done", underWay && !File.Exists(full.FilePath + ".tmp") && File.Exists(full.FilePath) && new FileInfo(full.FilePath).Length > 60_000_000, "under way: " + underWay);
await saving;
full.Clear();
var zerosDir = TempFolder();
var zeros = "{\"t\":{},\"x\":[0" + string.Concat(Enumerable.Repeat(",0", 32000)) + "]}";
File.WriteAllText(Path.Combine(zerosDir, "samples.json"), "[" + string.Join(',', Enumerable.Repeat(zeros, 200)) + "]");
var allocated = GC.GetAllocatedBytesForCurrentThread();
var zerosRead = new SampleStore(zerosDir, NullLogger<SampleStore>.Instance).Count;
allocated = (GC.GetAllocatedBytesForCurrentThread() - allocated) / new FileInfo(Path.Combine(zerosDir, "samples.json")).Length;
Check("1.0.6: reading the samples back takes at most three times the file", zerosRead == 200 && allocated < 3, zerosRead + " read, " + allocated + " times");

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

var cs = new SampleStore(TempFolder(), NullLogger<SampleStore>.Instance);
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
// A report the store couldn't write gets a 400, wherever half of a surrogate pair is in it, and so does one too large as
// it is written. One 64 levels deep, all the parser takes, is kept, and is there after a restart with the others: at the
// parser's default limit samples.json, one level deeper, couldn't be read then, and every measurement was dropped (seen
// live in 12.4).
async Task<string> Answer(SampleStore s, string body)
{
    try
    {
        return (await Controller(s, body).AddSample() as IStatusCodeActionResult)?.StatusCode.ToString() ?? "none";
    }
    catch (Exception ex)
    {
        return ex.GetType().Name;
    }
}

var hostileDir = TempFolder();
var hostile = new SampleStore(hostileDir, NullLogger<SampleStore>.Instance);
await Answer(hostile, "{\"t\":{\"homeDone\":1}}");
foreach (var (name, body) in new[]
{
    ("half of a surrogate pair in a value", "{\"t\":{},\"x\":\"\\ud800\"}"),
    ("half of a surrogate pair in a value further in", "{\"t\":{\"homeDone\":[{\"y\":\"a\\udc00\"}]}}"),
    ("half of a surrogate pair in a name", "{\"t\":{},\"\\ud800\":1}"),
    ("half of a surrogate pair in a name further in", "{\"t\":{\"\\ud800\":1}}"),
    ("half of a surrogate pair in a request's path", "{\"t\":{},\"audiobooks\":{\"requests\":[{\"path\":\"\\ud800\"}]}}"),
    ("a name given twice", "{\"t\":{},\"t\":{}}"),
    ("60 KB that take 360 KB as they are kept (\\u003C for each <)", "{\"t\":{},\"x\":\"" + new string('<', 60000) + "\"}")
})
{
    var answer = await Answer(hostile, body);
    Check("1.0.6: " + name + " -> 400", answer == "400" && hostile.Count == 1, answer + ", kept " + hostile.Count);
}

await Answer(hostile, "{\"t\":{},\"x\":" + new string('[', 63) + new string(']', 63) + "}");
await Answer(hostile, "{\"t\":{},\"x\":\"\\ud83c\\udfa7\"}");
hostile.Flush();
var hostileAgain = new SampleStore(hostileDir, NullLogger<SampleStore>.Instance);
Check("1.0.6: what is kept is there after a restart, the deepest report the parser takes too", hostile.Count == 3 && hostileAgain.Count == 3 && hostileAgain.ToJson() == hostile.ToJson(), hostile.Count + " kept, " + hostileAgain.Count + " read back");
var big = await Controller(cs, "{}", ProbeController.MaxReportBytes + 1).AddSample();
Check("api: oversized -> 413", big is StatusCodeResult sc && sc.StatusCode == 413);
var countBefore = cs.Count;
Plugin.Config.MaxSamples = 2;
await Controller(cs, "{\"t\":{},\"a\":1}").AddSample();
Check("api: keeps the configured number", cs.Count == 2 && countBefore > 2, countBefore.ToString());
Plugin.Config.MaxSamples = 1000;
var list = (ContentResult)Controller(cs, null).GetSamples();
Check("api: results as a JSON array", list.ContentType!.StartsWith("application/json", StringComparison.Ordinal) && JsonNode.Parse(list.Content!) is JsonArray);
var cleared = Controller(cs, null).Clear();
Check("api: clear", cleared is NoContentResult && cs.Count == 0 && File.ReadAllText(cs.FilePath) == "[]");
cs.Flush();
Check("1.0.1: saving again after a clear writes nothing older", File.ReadAllText(cs.FilePath) == "[]");
Directory.CreateDirectory(cs.FilePath + ".tmp");
Check("api: a clear the disk refuses is a 500", Controller(cs, null).Clear() is StatusCodeResult { StatusCode: 500 });
Directory.Delete(cs.FilePath + ".tmp");
Check("api: and works once it doesn't", Controller(cs, null).Clear() is NoContentResult);

var scriptCtl = Controller(cs, null);
scriptCtl.HttpContext.Request.QueryString = new QueryString("?ver=" + typeof(Plugin).Assembly.GetName().Version + "&show=1");
var script = scriptCtl.GetScript() as FileStreamResult;
var scriptBytes = ReadAll(script?.FileStream);
var scriptText = Encoding.UTF8.GetString(scriptBytes);
Check("api: probe.js served", script is not null && script.ContentType.StartsWith("application/javascript", StringComparison.Ordinal) && scriptText.Contains("__homeLoadProbe", StringComparison.Ordinal));
Check("api: this version's probe.js is immutable", scriptCtl.Response.Headers.CacheControl.ToString().Contains("immutable", StringComparison.Ordinal));
var plainCtl = Controller(cs, null);
(plainCtl.GetScript() as FileStreamResult)?.FileStream.Dispose();
Check("api: unversioned probe.js revalidates", plainCtl.Response.Headers.CacheControl.ToString() == "no-cache");
// A page from just before an update (or from before going back to an older version) still loading as the server restarts.
foreach (var other in new[] { "?v=1.0.0.0&show=1", "?v=" + typeof(Plugin).Assembly.GetName().Version, "?ver=1.0.0.0&show=1", "?ver=" })
{
    var otherCtl = Controller(cs, null);
    otherCtl.HttpContext.Request.QueryString = new QueryString(other);
    var otherScript = otherCtl.GetScript() as FileStreamResult;
    otherScript?.FileStream.Dispose();
    Check("1.0.8: probe.js isn't kept as another version's: " + other, otherScript is not null && otherCtl.Response.Headers.CacheControl.ToString() == "no-cache", otherCtl.Response.Headers.CacheControl);
}

// 1.0.7 and older keep their script for a year under any address with a v: a page of this version must not ask them for one.
Check("1.0.8: the page's script address has no v", !System.Text.RegularExpressions.Regex.IsMatch(injected, "probe\\.js\\?[^\"]*\\bv="), injected);
// That the embedded script is tools/strip.js's output is tools/check-embedded.js's to check, in every build.
var embedded = ReadAll(typeof(Plugin).Assembly.GetManifestResourceStream("Jellyfin.Plugin.HomeLoadProbe.Web.probe.js"));
Check("api: probe.js is sent as it is embedded, byte for byte", scriptBytes.AsSpan().SequenceEqual(embedded), $"{scriptBytes.Length} bytes sent, {embedded.Length} embedded");

// ---------------- Two copies of the plugin in one server
// Jellyfin 12.4 loads plugins only as it starts. After an older version is installed over a newer one it loads both at
// the next start, each in a PluginLoadContext of its own: the newer one is marked superseded, its folder kept for that,
// then marked active again since nothing newer is enabled. Both copies' middleware and controllers are then in the one
// server. The copy Jellyfin's plugin manager gives for the id (the first loaded, which the settings API uses too) acts;
// the other stands aside. Here each copy is loaded in a context of its own the same way, sharing Jellyfin's and ASP.NET
// Core's assemblies, with Jellyfin's settings serializer as it is (which neither copy uses: the plugin keeps its
// settings file itself). Before the copy that stands aside did, every request the server answered was a 500 (seen live
// in 12.4) and the settings file was emptied.
var notRunning = Fake<IPlugin>.Of((_, _) => null);
var anotherRunning = Fake<IPlugin>.Of((_, _) => null);
IPluginManager Manager(Func<IPlugin?> running) => Fake<IPluginManager>.Of((m, _) => m.Name == nameof(IPluginManager.GetPlugin)
    ? new LocalPlugin("/plugins/Home Load Probe_1.0.3.0", true, new PluginManifest { Id = Plugin.PluginGuid, Name = Plugin.PluginName, Version = "1.0.3.0" }) { Instance = running() }
    : null);
var changing = Fake<IPluginManager>.Of((_, _) => throw new InvalidOperationException("Collection was modified"));
bool? IsCurrentIn(IPluginManager manager, IPlugin self) => Plugin.IsCurrentCopy(Plugin.RunningCopy(manager), self);
Check("copies: the copy Jellyfin runs is the one its plugin manager gives; can't tell with no plugin, no instance yet, or its list changing",
    IsCurrentIn(Manager(() => notRunning), notRunning) == true && IsCurrentIn(Manager(() => anotherRunning), notRunning) == false
    && IsCurrentIn(Fake<IPluginManager>.Of((_, _) => null), notRunning) is null && IsCurrentIn(Manager(() => null), notRunning) is null
    && Plugin.RunningCopy(changing) is null && IsCurrentIn(changing, notRunning) is null);

// Every controller answers only in the copy Jellyfin runs: one without [CurrentCopy] would have its routes twice with two
// copies loaded (an ambiguous match, a 500) and the API docs fail.
var unguarded = typeof(Plugin).Assembly.GetTypes().Where(t => typeof(ControllerBase).IsAssignableFrom(t) && !t.IsAbstract && t.GetCustomAttributes(typeof(CurrentCopyAttribute), true).Length == 0).Select(t => t.Name).ToList();
Check("copies: every controller of the plugin carries [CurrentCopy]", typeof(Plugin).Assembly.GetTypes().Any(t => typeof(ControllerBase).IsAssignableFrom(t)) && unguarded.Count == 0, string.Join(",", unguarded));

IApplicationPaths PathsIn(string root) => Fake<IApplicationPaths>.Of((m, _) => m.Name switch
{
    "get_PluginsPath" => Path.Combine(root, "plugins"),
    "get_PluginConfigurationsPath" => Path.Combine(root, "plugins", "configurations"),
    _ => null
});
// The settings file as Jellyfin keeps it, with the probe on (the defaults have it off).
string SettingsIn(string root)
{
    var file = Path.Combine(root, "plugins", "configurations", "Jellyfin.Plugin.HomeLoadProbe.xml");
    Directory.CreateDirectory(Path.GetDirectoryName(file)!);
    new JellyfinXmlSerializer().SerializeToFile(new PluginConfiguration { Enabled = true, MaxSamples = 50 }, file);
    return file;
}

var copiesDir = TempFolder();
var copyPaths = PathsIn(copiesDir);
var settingsFile = SettingsIn(copiesDir);
var settingsSaved = File.ReadAllText(settingsFile);
var samplesFile = Path.Combine(copiesDir, "plugins", "configurations", "HomeLoadProbe", "samples.json");
Directory.CreateDirectory(Path.GetDirectoryName(samplesFile)!);
File.WriteAllText(samplesFile, "[{\"t\":{\"homeDone\":1234},\"user\":\"earlier\"}]");
var jellyfinSerializer = new JellyfinXmlSerializer(); // one for the server, as Jellyfin has
Type In(Assembly copy, Type type) => copy.GetType(type.FullName!, true)!;
object LoggerFor(Type category, List<string> lines) => Activator.CreateInstance(typeof(Lines<>).MakeGenericType(category), lines)!;
IPlugin NewPlugin(Assembly copy, IApplicationPaths paths, IXmlSerializer serializer, IPluginManager manager, List<string> lines) =>
    (IPlugin)Activator.CreateInstance(In(copy, typeof(Plugin)), paths, serializer, manager, LoggerFor(In(copy, typeof(Plugin)), lines))!;
bool StandsAsideIn(Assembly copy) => (bool)In(copy, typeof(Plugin)).GetProperty(nameof(Plugin.StandsAside))!.GetValue(null)!;
// A copy's Plugin.Config, as "Enabled,MaxSamples".
string ConfigIn(Assembly copy)
{
    var config = In(copy, typeof(Plugin)).GetProperty(nameof(Plugin.Config))!.GetValue(null)!;
    return config.GetType().GetProperty(nameof(PluginConfiguration.Enabled))!.GetValue(config) + "," + config.GetType().GetProperty(nameof(PluginConfiguration.MaxSamples))!.GetValue(config);
}

var pluginDll = typeof(Plugin).Assembly.Location;
var copyA = new PluginCopy("Home Load Probe A").LoadPlugin(pluginDll);
var copyB = new PluginCopy("Home Load Probe B").LoadPlugin(pluginDll);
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
Check("copies: the copy Jellyfin runs acts, the other stands aside, and says so once, with both versions and its own folder", asideOnce && linesA.Count == 0 && linesB.Count == 1
    && linesB[0].StartsWith("Warning: Home Load Probe " + pluginB.Version + " stands aside: Jellyfin runs Home Load Probe 1.0.3.0 as well", StringComparison.Ordinal)
    && linesB[0].Contains("delete this copy's folder (" + Path.GetDirectoryName(pluginDll) + ")", StringComparison.Ordinal), string.Join(" | ", linesB));
Check("copies: the copy that acts reads the settings (the probe on)", ConfigIn(copyA) == "True,50", ConfigIn(copyA));
Check("copies: the copy that stands aside has the probe off", ConfigIn(copyB) == "False,1000", ConfigIn(copyB));
Check("copies: neither copy used Jellyfin's serializer; the file as it was", jellyfinSerializer.Uses == 0 && File.ReadAllText(settingsFile) == settingsSaved);
Check("copies: only the copy that acts offers its settings page (the dashboard lists every copy's)",
    ((IHasWebPages)pluginA).GetPages().Count() == 1 && !((IHasWebPages)pluginB).GetPages().Any());

// In one server, each copy's PluginServiceRegistrator run in turn. Jellyfin runs them in the order the plugins load,
// oldest first (PluginManager.cs:208 and :810), so the acting copy A registers first and its page edit is outermost;
// the other order too, with the copy standing aside outermost. Only the plugins' own controllers, not the tests' copy's.
// Every request is signed in as an administrator.
var copiesWeb = TempFolder();
File.WriteAllText(Path.Combine(copiesWeb, "index.html"), Page);
async Task<(WebApplication App, string Url)> CopiesHost(IApplicationPaths paths, params Assembly[] copies)
{
    var hostBuilder = WebApplication.CreateBuilder();
    hostBuilder.Logging.ClearProviders();
    hostBuilder.WebHost.UseUrls("http://127.0.0.1:0");
    var services = hostBuilder.Services;
    services.AddSingleton(paths);
    services.AddSingleton(typeof(ILogger<>), typeof(NullLogger<>));
    services.AddAuthentication(TestSignIn.Scheme).AddScheme<AuthenticationSchemeOptions, TestSignIn>(TestSignIn.Scheme, null);
    services.AddAuthorization(o => o.AddPolicy(MediaBrowser.Common.Api.Policies.RequiresElevation, p => p.RequireAuthenticatedUser()));
    foreach (var copy in copies)
    {
        ((MediaBrowser.Controller.Plugins.IPluginServiceRegistrator)Activator.CreateInstance(In(copy, typeof(PluginServiceRegistrator)))!).RegisterServices(services, null!);
    }

    services.AddControllers().ConfigureApplicationPartManager(parts =>
    {
        parts.ApplicationParts.Clear();
        foreach (var copy in copies)
        {
            parts.ApplicationParts.Add(new Microsoft.AspNetCore.Mvc.ApplicationParts.AssemblyPart(copy));
        }
    });
    var host = hostBuilder.Build();
    host.UseDefaultFiles(new DefaultFilesOptions { FileProvider = new PhysicalFileProvider(copiesWeb), RequestPath = "/web" });
    host.UseStaticFiles(new StaticFileOptions { FileProvider = new PhysicalFileProvider(copiesWeb), RequestPath = "/web" });
    host.UseAuthentication();
    host.UseAuthorization();
    host.MapControllers();
    await host.StartAsync();
    return (host, host.Urls.First());
}

using (var copiesHttp = new HttpClient())
{
    foreach (var (name, order) in new[] { ("(A outermost, as Jellyfin registers them)", new[] { copyA, copyB }), ("(B outermost)", new[] { copyB, copyA }) })
    {
        var homeDone = order[0] == copyA ? 5678 : 5679;
        var (bothApp, bothBase) = await CopiesHost(copyPaths, order);
        var bothPage = await copiesHttp.GetStringAsync(bothBase + "/web/index.html");
        // One tag either way (Inject adds none to a page that has one): which copy added it shows below, with B alone.
        Check("copies: the page has one probe script tag " + name, System.Text.RegularExpressions.Regex.Matches(bothPage, "HomeLoadProbe/probe\\.js").Count == 1, bothPage);
        var bothScript = await copiesHttp.GetAsync(bothBase + "/web/" + System.Text.RegularExpressions.Regex.Match(bothPage, "src=\"([^\"]*probe\\.js[^\"]*)\"").Groups[1].Value);
        Check("copies: probe.js answers (both copies' routes, the one standing aside left out: not ambiguous) " + name, bothScript.StatusCode == HttpStatusCode.OK && (await bothScript.Content.ReadAsStringAsync()).Contains("__homeLoadProbe", StringComparison.Ordinal), bothScript.StatusCode.ToString());
        Check("1.0.8: the address in the page is the one whose script devices keep " + name, bothScript.Headers.CacheControl?.ToString().Contains("immutable", StringComparison.Ordinal) == true, bothScript.RequestMessage?.RequestUri + " " + bothScript.Headers.CacheControl);
        var report = await copiesHttp.PostAsync(bothBase + "/HomeLoadProbe/Samples", new StringContent("{\"t\":{\"homeDone\":" + homeDone + "}}", Encoding.UTF8, "application/json"));
        var bothSamples = await copiesHttp.GetAsync(bothBase + "/HomeLoadProbe/Samples");
        var bothSamplesText = await bothSamples.Content.ReadAsStringAsync();
        Check("copies: a report is kept beside the earlier samples, and the results list both " + name,
            report.StatusCode == HttpStatusCode.NoContent && bothSamples.StatusCode == HttpStatusCode.OK
            && bothSamplesText.Contains("\"earlier\"", StringComparison.Ordinal) && bothSamplesText.Contains("\"homeDone\":" + homeDone + "}", StringComparison.Ordinal), report.StatusCode + " " + bothSamples.StatusCode + " " + bothSamplesText);
        // Jellyfin's API docs (Swashbuckle) refuse a method and path described twice: only the acting copy's are described.
        var described = bothApp.Services.GetRequiredService<Microsoft.AspNetCore.Mvc.ApiExplorer.IApiDescriptionGroupCollectionProvider>().ApiDescriptionGroups.Items
            .SelectMany(g => g.Items).Select(d => d.HttpMethod + " " + d.RelativePath).Where(d => d.Contains("HomeLoadProbe/", StringComparison.Ordinal)).ToList();
        Check("copies: the API description has each of the plugin's routes once (the copy standing aside left out) " + name,
            described.Count > 0 && described.Count == described.Distinct().Count() && described.Contains("GET HomeLoadProbe/probe.js"), string.Join(" | ", described));
        await bothApp.StopAsync();
        await bothApp.DisposeAsync();
        var keptSamples = File.ReadAllText(samplesFile);
        Check("copies: samples.json has both samples after the server ran with both (no copy wrote over the other's) " + name,
            keptSamples.Contains("\"earlier\"", StringComparison.Ordinal) && keptSamples.Contains("\"homeDone\":" + homeDone + "}", StringComparison.Ordinal), keptSamples);
        Check("copies: the settings file as it was after the server ran with both " + name, File.ReadAllText(settingsFile) == settingsSaved && ConfigIn(copyA) == "True,50" && jellyfinSerializer.Uses == 0);
    }

    // The copy that stands aside alone in a server (its own folders): nothing it does shows.
    var asideDir = TempFolder();
    var (asideApp, asideBase) = await CopiesHost(PathsIn(asideDir), copyB);
    var asidePage = await copiesHttp.GetStringAsync(asideBase + "/web/index.html");
    Check("copies: standing aside, the page goes out as Jellyfin's", asidePage == Page, asidePage);
    var asideScript = await copiesHttp.GetAsync(asideBase + "/HomeLoadProbe/probe.js?ver=1");
    var asideReport = await copiesHttp.PostAsync(asideBase + "/HomeLoadProbe/Samples", new StringContent("{\"t\":{}}", Encoding.UTF8, "application/json"));
    Check("copies: standing aside, its controller is left out", asideScript.StatusCode == HttpStatusCode.NotFound && asideReport.StatusCode == HttpStatusCode.NotFound, asideScript.StatusCode + " " + asideReport.StatusCode);
    await asideApp.StopAsync();
    await asideApp.DisposeAsync();
    Check("copies: standing aside, it writes nothing", Directory.GetFileSystemEntries(asideDir, "*", SearchOption.AllDirectories).Length == 0);
}

// What keeping the file itself avoids: Jellyfin's serializer keeps one XmlSerializer per type name, so with the acting copy's
// made first the other copy's read would fail, and the defaults it then saved would empty the file. Once the acting copy is
// uninstalled while the server runs, the other answers Jellyfin's settings API: it has the file's settings, and saves new
// ones with its own serializer.
var asideSettings = In(copyB, typeof(Plugin)).GetProperty(nameof(Plugin.Configuration))!.GetValue(pluginB)!;
var asideChanged = Activator.CreateInstance(asideSettings.GetType())!;
asideChanged.GetType().GetProperty(nameof(PluginConfiguration.ShowResultOnDevice))!.SetValue(asideChanged, false);
((IHasPluginConfiguration)pluginB).UpdateConfiguration((BasePluginConfiguration)asideChanged);
PluginConfiguration? asideSaved;
using (var saved = File.OpenRead(settingsFile))
{
    asideSaved = new XmlSerializer(typeof(PluginConfiguration)).Deserialize(saved) as PluginConfiguration;
}

Check("copies: the copy that stood aside has the file's settings, and saves new ones the file then has, without Jellyfin's serializer",
    (bool)asideSettings.GetType().GetProperty(nameof(PluginConfiguration.Enabled))!.GetValue(asideSettings)!
    && asideSaved is { Enabled: false, ShowResultOnDevice: false, MaxSamples: 1000 } && jellyfinSerializer.Uses == 0);

// A copy that acts, with a settings file it can't read (broken, or another program holding it): the defaults (the probe
// off), logged once, the file left as it is; no file yet: the defaults, nothing written. Neither uses Jellyfin's
// serializer.
var copyC = new PluginCopy("Home Load Probe C").LoadPlugin(pluginDll);
var linesC = new List<string>();
IPlugin? runningC = null;
var serializerC = new JellyfinXmlSerializer();
IPlugin NewC(string root) => runningC = NewPlugin(copyC, PathsIn(root), serializerC, Manager(() => runningC), linesC);
var readableDir = TempFolder();
SettingsIn(readableDir);
NewC(readableDir);
Check("copies: a copy alone acts; the file read with its own serializer, nothing logged",
    !StandsAsideIn(copyC) && ConfigIn(copyC) == "True,50" && linesC.Count == 0 && serializerC.Uses == 0, string.Join(" | ", linesC));

var unreadableDir = TempFolder();
var unreadableFile = SettingsIn(unreadableDir);
File.WriteAllText(unreadableFile, "<PluginConfiguration><Enabled>");
NewC(unreadableDir);
var configC = new[] { ConfigIn(copyC), ConfigIn(copyC) };
Check("copies: a settings file that can't be read: the defaults (the probe off), logged once, the file as it was",
    configC.All(c => c == "False,1000") && linesC.Count == 1 && linesC[0].StartsWith("Error: Home Load Probe couldn't read its settings file", StringComparison.Ordinal)
    && File.ReadAllText(unreadableFile) == "<PluginConfiguration><Enabled>", string.Join(",", configC) + " " + string.Join(" | ", linesC));

// Saves at the same moment (two admin tabs) take turns, as Jellyfin's own SaveConfiguration does
// (MediaBrowser.Common/Plugins/BasePluginOfT.cs:143-150, under _configurationSaveLock): the file ends as one of them,
// never one written over the other's longer tail.
var savesDir = TempFolder();
var savesFile = SettingsIn(savesDir);
var pluginSaves = (IHasPluginConfiguration)NewC(savesDir);
var savesType = In(copyC, typeof(PluginConfiguration));
BasePluginConfiguration SettingsWith(int max)
{
    var settings = (BasePluginConfiguration)Activator.CreateInstance(savesType)!;
    savesType.GetProperty(nameof(PluginConfiguration.MaxSamples))!.SetValue(settings, max);
    return settings;
}

var saveErrors = 0;
var savesReadable = true;
for (var round = 0; round < 20 && savesReadable; round++)
{
    var savers = Enumerable.Range(0, 8).Select(i => Task.Run(() =>
    {
        try
        {
            pluginSaves.UpdateConfiguration(SettingsWith(i % 2 == 0 ? 1000000000 : 5));
        }
        catch (IOException)
        {
            Interlocked.Increment(ref saveErrors);
        }
    })).ToArray();
    await Task.WhenAll(savers);
    try
    {
        using var read = File.OpenRead(savesFile);
        savesReadable = new XmlSerializer(typeof(PluginConfiguration)).Deserialize(read) is PluginConfiguration;
    }
    catch (InvalidOperationException)
    {
        savesReadable = false;
    }
}

Check("copies: saves at the same moment take turns: the settings file stays readable, no save fails", savesReadable && saveErrors == 0, File.ReadAllText(savesFile) + " errors " + saveErrors);

// What runs is what the file holds: each save sets the settings and writes them in one turn, so two saves at the same moment
// can't leave the server on one and the file on the other.
var matched = true;
for (var round = 0; round < 40 && matched; round++)
{
    await Task.WhenAll(Enumerable.Range(0, 8).Select(i => Task.Run(() => pluginSaves.UpdateConfiguration(SettingsWith(100 + i)))));
    using var read = File.OpenRead(savesFile);
    var inFile = (new XmlSerializer(typeof(PluginConfiguration)).Deserialize(read) as PluginConfiguration)?.MaxSamples;
    var running = savesType.GetProperty(nameof(PluginConfiguration.MaxSamples))!.GetValue(((IHasPluginConfiguration)pluginSaves).Configuration);
    matched = inFile is { } n && n.Equals(running);
}

Check("copies: after saves at the same moment, the settings running are the ones in the file", matched);

// The settings file is written in place, as Jellyfin writes it: a file kept elsewhere through a link (or mounted on its own
// into a container, where a rename over it fails) stays where it is, and nothing is left beside it.
var linkedDir = TempFolder();
var linkedFile = SettingsIn(linkedDir);
var linkTarget = Path.Combine(TempFolder(), "settings.xml");
File.Move(linkedFile, linkTarget);
File.CreateSymbolicLink(linkedFile, linkTarget);
var pluginLinked = (IHasPluginConfiguration)NewC(linkedDir);
pluginLinked.UpdateConfiguration(SettingsWith(42));
Check("copies: a save writes through a linked settings file, and leaves nothing beside it",
    new FileInfo(linkedFile).LinkTarget == linkTarget && File.ReadAllText(linkTarget).Contains("<MaxSamples>42</MaxSamples>", StringComparison.Ordinal)
    && Directory.GetFiles(Path.GetDirectoryName(linkedFile)!).Length == 1, new FileInfo(linkedFile).LinkTarget + " " + string.Join(",", Directory.GetFiles(Path.GetDirectoryName(linkedFile)!)));

var noFileDir = TempFolder();
linesC.Clear();
NewC(noFileDir);
Check("copies: no settings file yet: the defaults, nothing logged or written",
    ConfigIn(copyC) == "False,1000" && linesC.Count == 0 && Directory.GetFileSystemEntries(noFileDir, "*", SearchOption.AllDirectories).Length == 0 && serializerC.Uses == 0);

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
var webRoot = TempFolder();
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
        // Compressed as the device asks by whichever plugin is outermost (each answers the device's Accept-Encoding).
        var raw = await resp.Content.ReadAsByteArrayAsync();
        return (resp, Decode(raw, string.Join(",", resp.Content.Headers.ContentEncoding)), raw);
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
        var sentLength = on.Resp.Content.Headers.NonValidated.TryGetValues("Content-Length", out var sent) ? sent.ToString() : null;
        Check("live: length right where one is given (a compressed page goes out chunked) " + path,
            sentLength == on.Raw.Length.ToString(System.Globalization.CultureInfo.InvariantCulture) || (sentLength is null && on.Resp.Content.Headers.ContentEncoding.Count > 0), sentLength + " for " + on.Raw.Length);
        Check("live: rest of the page intact " + path, on.Body.Contains("<div id=\"reactRoot\"></div><script src=\"late.js\"></script>", StringComparison.Ordinal));
    }

    var broken = await Get("/broken/web/index.html");
    Check("live: an error further down the pipeline passes through (500, not an empty 200)", broken.Resp.StatusCode == HttpStatusCode.InternalServerError, broken.Resp.StatusCode.ToString());
}

await app.StopAsync();

// ---------------- Live: the edited page compressed as the device asks, with an ETag, and 304s
// Home Load Probe alone, outermost, with Jellyfin's response compression inside it and Jellyfin's Cache-Control on
// index.html (no-cache, so devices ask on every load). A request marked X-Outer goes through StripsLikeAnOuterPlugin
// first, standing for another plugin wrapping this one the same way: it takes Accept-Encoding and If-None-Match off
// before this one sees them, and then decides what the device gets.
var someTag = ProbeInjectionStartupFilter.EntityTag(Encoding.UTF8.GetBytes(Page));
var someStrong = someTag.Substring(2); // the same tag without W/, as a device or proxy may send it back
Check("page: the ETag is weak, \"hlp-\" and 16 hex digits of the page's SHA-256, and another page has another",
    System.Text.RegularExpressions.Regex.IsMatch(someTag, "^W/\"hlp-[0-9a-f]{16}\"$") && someTag == ProbeInjectionStartupFilter.EntityTag(Encoding.UTF8.GetBytes(Page)) && someTag != ProbeInjectionStartupFilter.EntityTag(Encoding.UTF8.GetBytes(Page + " ")), someTag);
Check("page: If-None-Match parsed with care: tabs, a comma inside a tag, a leading space, weak or strong; junk, an unclosed quote, a bare tag or nothing match nothing",
    ProbeInjectionStartupFilter.NoneMatchHas("\t\"a,b\" ,\t" + someTag, someTag) && !ProbeInjectionStartupFilter.NoneMatchHas("\"a," + someStrong.Trim('"') + "\"", someTag)
    && !ProbeInjectionStartupFilter.NoneMatchHas("junk, " + someTag, someTag) && !ProbeInjectionStartupFilter.NoneMatchHas("\"open", someTag) && !ProbeInjectionStartupFilter.NoneMatchHas(someStrong.Trim('"'), someTag)
    && !ProbeInjectionStartupFilter.NoneMatchHas(string.Empty, someTag) && ProbeInjectionStartupFilter.NoneMatchHas(" " + someTag, someTag) && ProbeInjectionStartupFilter.NoneMatchHas(someStrong, someTag)
    && ProbeInjectionStartupFilter.NoneMatchHas("*", someTag));
var bigPage = Page.Replace("</head>", string.Concat(Enumerable.Repeat("<link rel=\"preload\" href=\"chunk.js\" as=\"script\">", 60)) + "</head>", StringComparison.Ordinal);
var pageRoot = TempFolder();
File.WriteAllText(Path.Combine(pageRoot, "index.html"), bigPage);
var pageBuilder = WebApplication.CreateBuilder();
pageBuilder.Logging.ClearProviders();
pageBuilder.WebHost.UseUrls("http://127.0.0.1:0");
pageBuilder.Services.AddResponseCompression(); // as Jellyfin registers it: its defaults (over HTTPS only static files, index.html included)
pageBuilder.Services.AddTransient<IStartupFilter, MarksHttps>();
pageBuilder.Services.AddTransient<IStartupFilter, StripsLikeAnOuterPlugin>();
pageBuilder.Services.AddTransient<IStartupFilter, ProbeInjectionStartupFilter>();
pageBuilder.Services.AddSingleton(typeof(ILogger<>), typeof(NullLogger<>));
var pageApp = pageBuilder.Build();
pageApp.UseResponseCompression();
// The page from an inner part that compressed it already (Brotli, whatever the request said): not the probe's to edit.
var preEncoded = new MemoryStream();
using (var brotli = new System.IO.Compression.BrotliStream(preEncoded, System.IO.Compression.CompressionLevel.Fastest, true))
{
    brotli.Write(Encoding.UTF8.GetBytes(bigPage));
}

pageApp.Map("/encoded/web/index.html", b => b.Run(async c =>
{
    c.Response.ContentType = "text/html";
    c.Response.Headers.ContentEncoding = "br";
    await c.Response.Body.WriteAsync(preEncoded.ToArray());
}));
// The page with a Vary of another header whose name holds "Accept-Encoding".
pageApp.Map("/varied/web/index.html", b => b.Run(async c =>
{
    c.Response.ContentType = "text/html";
    c.Response.Headers.Vary = "X-Accept-Encoding-Hint";
    await c.Response.WriteAsync(bigPage);
}));
pageApp.UseDefaultFiles(new DefaultFilesOptions { FileProvider = new PhysicalFileProvider(pageRoot), RequestPath = "/web" });
pageApp.UseStaticFiles(new StaticFileOptions { FileProvider = new PhysicalFileProvider(pageRoot), RequestPath = "/web", OnPrepareResponse = c => c.Context.Response.Headers.CacheControl = "no-cache" });
await pageApp.StartAsync();
var pageBase = pageApp.Urls.First();
using (var pageHttp = new HttpClient(new HttpClientHandler { AutomaticDecompression = DecompressionMethods.None }))
{
    async Task<(HttpResponseMessage Resp, byte[] Raw)> Load(string acceptEncoding, string? ifNoneMatch = null, bool outer = false, string path = "/web/", string? range = null, bool https = false, (string Name, string Value)? extra = null)
    {
        var req = new HttpRequestMessage(HttpMethod.Get, pageBase + path);
        if (extra is { } header)
        {
            req.Headers.TryAddWithoutValidation(header.Name, header.Value);
        }

        if (https)
        {
            req.Headers.Add("X-Https", "1");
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
    Plugin.Config.Enabled = true;
    var edited = ProbeInjectionStartupFilter.Inject(bigPage, typeof(Plugin).Assembly.GetName().Version!.ToString(), Plugin.Config.ShowResultOnDevice);
    var brPage = await Load("gzip, deflate, br, zstd");
    var etag = TagOf(brPage.Resp);
    var hasTag = System.Text.RegularExpressions.Regex.IsMatch(etag, "^W/\"hlp-[0-9a-f]{16}\"$");
    Check("page: Brotli where the device takes br, compressed once, the edited page inside, a weak \"hlp-\" ETag, Vary",
        brPage.Resp.StatusCode == HttpStatusCode.OK && CodingOf(brPage.Resp) == "br" && Decode(brPage.Raw, "br") == edited && edited.Contains(ProbeInjectionStartupFilter.ScriptPath, StringComparison.Ordinal)
        && hasTag && Varies(brPage.Resp) && brPage.Raw.Length * 3 < Encoding.UTF8.GetByteCount(edited), $"{CodingOf(brPage.Resp)} {etag} {brPage.Raw.Length} of {Encoding.UTF8.GetByteCount(edited)} B");
    var gzPage = await Load("gzip, deflate");
    Check("page: gzipped where the device takes gzip and not br, the same page and ETag", gzPage.Resp.StatusCode == HttpStatusCode.OK && CodingOf(gzPage.Resp) == "gzip" && Decode(gzPage.Raw, "gzip") == edited && hasTag && TagOf(gzPage.Resp) == etag && Varies(gzPage.Resp), $"{CodingOf(gzPage.Resp)} {TagOf(gzPage.Resp)}");
    var plainPage = await Load("deflate");
    var nonePage = await Load(string.Empty);
    Check("page: plain where the device takes neither (or says nothing), the same page and ETag, its length, Vary",
        new[] { plainPage, nonePage }.All(p => p.Resp.StatusCode == HttpStatusCode.OK && CodingOf(p.Resp) == string.Empty && Encoding.UTF8.GetString(p.Raw) == edited && Sized(p.Resp, p.Raw) && Varies(p.Resp) && TagOf(p.Resp) == etag) && hasTag,
        $"{CodingOf(plainPage.Resp)} {TagOf(plainPage.Resp)} {TagOf(nonePage.Resp)}");
    var qCases = new[] { ("br;q=0, gzip", "gzip"), ("gzip;q=1.0, br;q=0.5", "gzip"), ("identity;q=1, gzip;q=0.5", string.Empty) };
    var qGot = new List<string>();
    foreach (var (accept, _) in qCases)
    {
        qGot.Add(CodingOf((await Load(accept)).Resp));
    }

    Check("page: the device's whole Accept-Encoding reaches Jellyfin's compression, q-values and all", qGot.SequenceEqual(qCases.Select(c => c.Item2)), string.Join(" | ", qGot));
    Check("page: the ETag stays while the page does", TagOf((await Load("br")).Resp) == etag && hasTag);
    Plugin.Config.ShowResultOnDevice = false;
    var changed = await Load("br");
    var stale = await Load("br", TagOf(changed.Resp));
    Plugin.Config.ShowResultOnDevice = true;
    var restored = await Load("br", TagOf(changed.Resp));
    Check("page: a setting changing the page changes its ETag, and back again the other no longer answers 304",
        hasTag && changed.Resp.Headers.ETag is not null && TagOf(changed.Resp) != etag && CodingOf(changed.Resp) == "br" && Decode(changed.Raw, "br").Contains("&show=0", StringComparison.Ordinal)
        && stale.Resp.StatusCode == HttpStatusCode.NotModified && restored.Resp.StatusCode == HttpStatusCode.OK && TagOf(restored.Resp) == etag && CodingOf(restored.Resp) == "br" && Decode(restored.Raw, "br") == edited,
        $"{TagOf(changed.Resp)} {stale.Resp.StatusCode} {restored.Resp.StatusCode}");
    var reload = await Load("gzip, deflate, br, zstd", etag);
    Check("page: a reload with the page's ETag gets a 304: no body, the ETag, Vary, Jellyfin's Cache-Control",
        reload.Resp.StatusCode == HttpStatusCode.NotModified && reload.Raw.Length == 0 && TagOf(reload.Resp) == etag && Varies(reload.Resp) && reload.Resp.Headers.CacheControl?.NoCache == true && hasTag,
        $"{reload.Resp.StatusCode} {reload.Raw.Length} B {reload.Resp.Headers.CacheControl}");
    var listed = await Load("br", "\t\"a,b\" ,\t" + etag);
    var strong = await Load("br", etag.Substring(2));
    var any = await Load(string.Empty, "*");
    Check("page: If-None-Match read as a list (tabs, a comma inside a tag), weakly (the tag without W/ matches too), and \"*\"",
        new[] { listed, strong, any }.All(p => p.Resp.StatusCode == HttpStatusCode.NotModified && p.Raw.Length == 0) && hasTag, $"{listed.Resp.StatusCode} {strong.Resp.StatusCode} {any.Resp.StatusCode}");
    var junk = await Load("br", "junk, " + etag);
    var other = await Load("br", "\"hlp-0000000000000000\", W/\"x\"");
    Check("page: another ETag, or an If-None-Match that isn't a valid list: the page in full",
        new[] { junk, other }.All(p => p.Resp.StatusCode == HttpStatusCode.OK && CodingOf(p.Resp) == "br" && Decode(p.Raw, "br") == edited && TagOf(p.Resp) == etag) && hasTag, $"{junk.Resp.StatusCode} {other.Resp.StatusCode}");
    var wrapped = await Load("gzip, deflate, br", etag, outer: true);
    Check("page: inside a plugin that took Accept-Encoding and If-None-Match off: plain, in full, with the ETag (the outermost one decides)",
        wrapped.Resp.StatusCode == HttpStatusCode.OK && CodingOf(wrapped.Resp) == string.Empty && Encoding.UTF8.GetString(wrapped.Raw) == edited && Sized(wrapped.Resp, wrapped.Raw) && TagOf(wrapped.Resp) == etag && hasTag,
        $"{wrapped.Resp.StatusCode} {CodingOf(wrapped.Resp)} {TagOf(wrapped.Resp)}");
    var overHttps = await Load("gzip, deflate, br", https: true);
    Check("page: over HTTPS too, Brotli with the ETag, as Jellyfin compresses its static files there",
        overHttps.Resp.StatusCode == HttpStatusCode.OK && CodingOf(overHttps.Resp) == "br" && Decode(overHttps.Raw, "br") == edited && TagOf(overHttps.Resp) == etag && hasTag,
        $"{CodingOf(overHttps.Resp)} {TagOf(overHttps.Resp)}");
    var encoded = await Load("br", path: "/encoded/web/index.html");
    Check("page: one an inner part compressed already passes through untouched (no edit of compressed bytes, no ETag of the probe's)",
        encoded.Resp.StatusCode == HttpStatusCode.OK && CodingOf(encoded.Resp) == "br" && encoded.Raw.SequenceEqual(preEncoded.ToArray()) && !TagOf(encoded.Resp).Contains("hlp-", StringComparison.Ordinal),
        $"{CodingOf(encoded.Resp)} {encoded.Raw.Length} of {preEncoded.Length} B {TagOf(encoded.Resp)}");
    var varied = await Load(string.Empty, path: "/varied/web/index.html");
    Check("page: Vary gets Accept-Encoding as a token of its own, beside another header's name that holds it",
        varied.Resp.StatusCode == HttpStatusCode.OK && varied.Resp.Headers.Vary.Contains("Accept-Encoding", StringComparer.OrdinalIgnoreCase) && varied.Resp.Headers.Vary.Contains("X-Accept-Encoding-Hint"),
        string.Join(",", varied.Resp.Headers.Vary));
    var rangedBr = await Load("br", range: "bytes=0-99");
    Check("page: a Range request that takes br gets the whole edited page compressed",
        rangedBr.Resp.StatusCode == HttpStatusCode.OK && CodingOf(rangedBr.Resp) == "br" && Decode(rangedBr.Raw, "br") == edited && TagOf(rangedBr.Resp) == etag,
        $"{rangedBr.Resp.StatusCode} {CodingOf(rangedBr.Resp)} {rangedBr.Raw.Length} B");
    var unmodified = await Load(string.Empty, extra: ("If-Unmodified-Since", "Mon, 01 Jan 1990 00:00:00 GMT"));
    var matching = await Load(string.Empty, extra: ("If-Match", "\"jellyfins-own-tag\""));
    Check("page: If-Unmodified-Since and If-Match aren't judged against the unedited file: the edited page (it has no Last-Modified, and its tag is its own)",
        new[] { unmodified, matching }.All(p => p.Resp.StatusCode == HttpStatusCode.OK && Encoding.UTF8.GetString(p.Raw) == edited && TagOf(p.Resp) == etag),
        $"{unmodified.Resp.StatusCode} {matching.Resp.StatusCode}");
    var ranged = await Load(string.Empty, range: "bytes=0-99");
    Check("page: a Range request gets the whole edited page (200), not part of the unedited file, and no Accept-Ranges",
        ranged.Resp.StatusCode == HttpStatusCode.OK && Encoding.UTF8.GetString(ranged.Raw) == edited && TagOf(ranged.Resp) == etag && !ranged.Resp.Headers.AcceptRanges.Any(),
        $"{ranged.Resp.StatusCode} {ranged.Raw.Length} B {string.Join(",", ranged.Resp.Headers.AcceptRanges)}");
    Plugin.Config.Enabled = false;
    var offPage = await Load("br", etag);
    Check("page: probe off, the page as Jellyfin serves it (compressed by Jellyfin, no ETag of the probe's)",
        offPage.Resp.StatusCode == HttpStatusCode.OK && CodingOf(offPage.Resp) == "br" && Decode(offPage.Raw, "br") == bigPage && !TagOf(offPage.Resp).Contains("hlp-", StringComparison.Ordinal),
        $"{offPage.Resp.StatusCode} {CodingOf(offPage.Resp)} {TagOf(offPage.Resp)}");
}

await pageApp.StopAsync();

try
{
    tempRoot.Delete(true);
}
catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
{
    Console.WriteLine($"Left behind: {tempRoot.FullName} ({ex.Message})"); // no failure of the plugin's
}

Console.WriteLine($"\n{pass} passed, {fail} failed");
return fail == 0 ? 0 : 1;

// ---------------- Helpers

// A stream's bytes; none when there is no stream.
static byte[] ReadAll(Stream? stream)
{
    using var read = stream;
    using var copy = new MemoryStream();
    read?.CopyTo(copy);
    return copy.ToArray();
}

// A fake of one of Jellyfin's interfaces: each call answered by a function of the method and its arguments.
class Fake<T> : DispatchProxy
    where T : class
{
    private Func<MethodInfo, object?[]?, object?> _answer = (_, _) => null;

    public static T Of(Func<MethodInfo, object?[]?, object?> answer)
    {
        var proxy = Create<T, Fake<T>>();
        ((Fake<T>)(object)proxy)._answer = answer;
        return proxy;
    }

    protected override object? Invoke(MethodInfo? targetMethod, object?[]? args) => _answer(targetMethod!, args);
}

// Two copies: every request signed in, as an administrator on one device, with the claims Jellyfin's sign-in gives.
sealed class TestSignIn : AuthenticationHandler<AuthenticationSchemeOptions>
{
    public const string Scheme = "Test";

    public TestSignIn(IOptionsMonitor<AuthenticationSchemeOptions> options, ILoggerFactory logger, UrlEncoder encoder)
        : base(options, logger, encoder)
    {
    }

    protected override Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        var identity = new ClaimsIdentity(new[] { new Claim(ClaimTypes.Name, "admin"), new Claim("Jellyfin-Device", "Test Browser") }, Scheme);
        return Task.FromResult(AuthenticateResult.Success(new AuthenticationTicket(new ClaimsPrincipal(identity), Scheme)));
    }
}

// Two copies: a copy of the plugin loaded in a context of its own, as Jellyfin's PluginLoadContext loads each plugin folder:
// the plugin's assembly its own, Jellyfin's and ASP.NET Core's shared with the server.
sealed class PluginCopy : System.Runtime.Loader.AssemblyLoadContext
{
    private Assembly? _own;

    public PluginCopy(string name)
        : base(name)
    {
    }

    public Assembly LoadPlugin(string path) => _own = LoadFromAssemblyPath(path);

    protected override Assembly? Load(AssemblyName name) => name.Name == _own?.GetName().Name ? _own : null;
}

// Two copies: Jellyfin's settings serializer as 12.4 has it (MyXmlSerializer): one for the server, an XmlSerializer per type
// name, made at its first use; a file opened with FileMode.Create, so emptied, before it is written. Uses: the reads and
// writes it was asked for.
sealed class JellyfinXmlSerializer : IXmlSerializer
{
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, XmlSerializer> _serializers = new();
    private int _uses;

    public int Uses => _uses;

    public object? DeserializeFromStream(Type type, Stream stream)
    {
        using var reader = XmlReader.Create(stream);
        return For(type).Deserialize(reader);
    }

    public void SerializeToStream(object obj, Stream stream)
    {
        using var writer = new StreamWriter(stream, null, -1, true);
        using var xml = new XmlTextWriter(writer) { Formatting = Formatting.Indented };
        For(obj.GetType()).Serialize(xml, obj);
    }

    public void SerializeToFile(object obj, string file)
    {
        using var stream = new FileStream(file, FileMode.Create, FileAccess.Write);
        SerializeToStream(obj, stream);
    }

    public object? DeserializeFromFile(Type type, string file)
    {
        using var stream = File.OpenRead(file);
        return DeserializeFromStream(type, stream);
    }

    public object? DeserializeFromBytes(Type type, byte[] buffer)
    {
        using var stream = new MemoryStream(buffer, false);
        return DeserializeFromStream(type, stream);
    }

    private XmlSerializer For(Type type)
    {
        Interlocked.Increment(ref _uses);
        return _serializers.GetOrAdd(type.FullName!, _ => new XmlSerializer(type));
    }
}

// A clock that moves only when told to, its timers with it, each run once each time it is set.
sealed class ManualClock : TimeProvider
{
    private readonly List<ManualTimer> _timers = new();
    private TimeSpan _now = TimeSpan.FromHours(1);

    public override long TimestampFrequency => TimeSpan.TicksPerSecond;

    public override long GetTimestamp() => _now.Ticks;

    public override DateTimeOffset GetUtcNow() => DateTimeOffset.UnixEpoch + _now;

    public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
    {
        var timer = new ManualTimer(this, () => callback(state));
        timer.Change(dueTime, period);
        _timers.Add(timer);
        return timer;
    }

    public void Advance(TimeSpan by)
    {
        var end = _now + by;
        while (_timers.Where(t => t.Due <= end).MinBy(t => t.Due) is { Due: { } due } timer)
        {
            _now = due;
            timer.Due = null;
            timer.Run();
        }

        _now = end;
    }

    private sealed class ManualTimer(ManualClock clock, Action run) : ITimer
    {
        private bool _gone;

        public TimeSpan? Due { get; set; }

        public Action Run => run;

        public bool Change(TimeSpan dueTime, TimeSpan period)
        {
            Due = _gone || dueTime == Timeout.InfiniteTimeSpan ? null : clock._now + dueTime;
            return !_gone;
        }

        // As the system's: once disposed, it never runs again.
        public void Dispose()
        {
            _gone = true;
            Due = null;
        }

        public ValueTask DisposeAsync()
        {
            Dispose();
            return ValueTask.CompletedTask;
        }
    }
}

// A logger for any category, another copy's types too: each line as "Level: message", into a list it shares.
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

// The page: another plugin wrapping this one the same way, for requests marked X-Outer: it takes the device's
// Accept-Encoding and If-None-Match off before this one sees them.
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

// The page: requests marked X-Https as if they came over HTTPS (Jellyfin behind TLS, or a proxy it trusts).
sealed class MarksHttps : IStartupFilter
{
    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
    {
        app.Use(async (context, inner) =>
        {
            if (context.Request.Headers.ContainsKey("X-Https"))
            {
                context.Request.Scheme = "https";
            }

            await inner();
        });
        next(app);
    };
}
