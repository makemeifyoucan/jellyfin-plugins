// What one test of this program works in: a folder, a listener and a combiner of its own, so tests can run at once.
using System.Runtime.InteropServices;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Api;
using Jellyfin.Plugin.DogEar.Combine;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Metadata;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Controller.Chapters;
using MediaBrowser.Controller.Drawing;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.MediaEncoding;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging.Abstractions;
using static Fakes;
using static Sound;
using Book = Jellyfin.Plugin.DogEar.Library.Book;

abstract class Shop : IDisposable
{
    protected static readonly string[] aac = { "-c:a", "aac" };
    protected static readonly string[] mp3Tone = { "-c:a", "libmp3lame", "-b:a", "64k" };
    protected static readonly string[] mp3Stereo = mp3Tone.Concat(new[] { "-af", "pan=stereo|c0=c0|c1=c0" }).ToArray();
    protected static readonly string[] mp3NoLength = { "-c:a", "libmp3lame", "-q:a", "6", "-write_xing", "0" }; // a variable bit rate, and no Xing header to say how long it plays
    protected static readonly string[] flac24 = { "-c:a", "flac", "-sample_fmt", "s32", "-bits_per_raw_sample", "24" };
    protected static readonly string[] opus24 = { "-c:a", "libopus", "-b:a", "24k" };
    protected static readonly string[] vorbis0 = { "-c:a", "libvorbis", "-q:a", "0" };
    protected static readonly string[] vorbis9 = { "-c:a", "libvorbis", "-q:a", "9" };
    protected static readonly (string Ext, string[] Args) aac32 = (".m4a", new[] { "-c:a", "aac", "-b:a", "32k" });
    protected static readonly string[] plainAac = { "-c:a", "aac", "-b:a", "64k" };
    protected static readonly string[] plainMp3 = mp3Tone.Concat(new[] { "-write_xing", "0" }).ToArray(); // states no length

    protected static readonly Guid Library = Guid.NewGuid();

    protected readonly string work = Directory.CreateTempSubdirectory("abp-combine-test").FullName;
    protected readonly User user = new("listener", "Default", "Default");
    protected readonly Dictionary<Guid, IReadOnlyList<ChapterInfo>> chapters = new(); // Jellyfin's, of each file
    protected readonly Dictionary<Guid, string[]?> narrators = new(); // Jellyfin's, of each file; null: they can't be read
    protected readonly ProgressStore store;
    protected readonly BookOverrides overrides;
    protected readonly M4bCombiner combiner;
    // Another combiner of this shop, whose own data files are apart from the first one's.
    protected readonly Func<IMediaEncoder, M4bCombiner> NewCombiner;
    private readonly List<IDisposable> _made = new();

    protected Shop()
    {
        var paths = Paths();
        var userData = new Dictionary<(Guid, Guid), UserItemData>();
        var library = Fake<ILibraryManager>.Create((m, a) => m.Name == "GetVirtualFolders" ? new List<VirtualFolderInfo>() : m.Name == "GetItemList" ? new List<BaseItem>()
            : m.Name == "GetPeople" ? PeopleOf((BaseItem)a![0]!) : Nothing(m, a));
        var userDataMgr = Fake<IUserDataManager>.Create((m, a) =>
        {
            if (m.Name == "GetUserData") { return userData.GetValueOrDefault((((User)a![0]!).Id, ((BaseItem)a[1]!).Id)) ?? new UserItemData { Key = "none" }; }
            if (m.Name == "SaveUserData" && a!.Length == 5) { userData[(((User)a[0]!).Id, ((BaseItem)a[1]!).Id)] = (UserItemData)a[2]!; }
            return Nothing(m, a);
        });
        var chapterMgr = Fake<IChapterManager>.Create((m, a) => m.Name == "GetChapters" ? chapters.GetValueOrDefault((Guid)a![0]!) ?? Array.Empty<ChapterInfo>() : Nothing(m, a));
        var sessions = Fake<ISessionManager>.Create((m, a) => m.Name == "get_Sessions" ? new List<SessionInfo>() : Nothing(m, a));
        var users = Fake<IUserManager>.Create((m, a) => m.Name == "GetUsers" ? new[] { user } : m.Name == "GetUserById" ? user : Nothing(m, a));
        overrides = new BookOverrides(paths, NullLogger<BookOverrides>.Instance);
        var index = new BookIndex(library, overrides, NullLogger<BookIndex>.Instance);
        store = new ProgressStore(paths, NullLogger<ProgressStore>.Instance);
        var watch = new WatchState(userDataMgr, library, store, index, NullLogger<WatchState>.Instance);
        var listening = new ListeningLog(paths, NullLogger<ListeningLog>.Instance);
        var covers = new CoverDownloader(Fake<IHttpClientFactory>.Create(Nothing), Fake<IProviderManager>.Create(Nothing), Fake<IImageProcessor>.Create(Nothing));
        var books = new BookService(index, store, userDataMgr, chapterMgr, sessions, library, Fake<IImageProcessor>.Create(Nothing), Fake<IProviderManager>.Create(Nothing), covers, overrides, watch, listening, NullLogger<BookService>.Instance);
        var listing = new FolderListing(library, Fake<ILibraryMonitor>.Create(Nothing), Fake<MediaBrowser.Model.IO.IFileSystem>.Create(Nothing), NullLogger<FolderListing>.Instance);
        NewCombiner = encoder =>
        {
            var made = new M4bCombiner(index, books, store, overrides, users, userDataMgr, encoder, listing, sessions, Paths(), NullLogger<M4bCombiner>.Instance);
            _made.Add(made);
            return made;
        };
        _made.AddRange([overrides, index, store, watch, listening]);
        combiner = NewCombiner(EncoderAt("ffmpeg"));
    }

    public void Dispose()
    {
        foreach (var made in Enumerable.Reverse(_made)) { made.Dispose(); }
        Directory.Delete(work, true);
    }

    private List<PersonInfo> PeopleOf(BaseItem item) =>
        (narrators.GetValueOrDefault(item.Id, []) ?? throw new InvalidOperationException("database is locked")).Select(n => new PersonInfo { Name = n, Type = Jellyfin.Data.Enums.PersonKind.Narrator }).ToList();

    protected static void Check(string name, bool ok, string? detail = null) => Results.Check(name, ok, detail);

    // The book's folder holds its files and nothing else.
    protected static bool Untouched(Book b, string[] files) => Directory.EnumerateFileSystemEntries(b.FolderPath!).Order().SequenceEqual(files);

    protected Task<CombineStatusDto> Done(Book book, M4bCombiner? by = null) => Ended(by ?? combiner, book);

    // A book of files made with the given extensions and codecs, each a tone of its own.
    protected async Task<(Book Book, string[] Files)> MixedBook(string title, (string Ext, string[] Args)[] files, int seconds = 3)
    {
        var dir = Path.Combine(work, "Author", title);
        Directory.CreateDirectory(dir);
        var names = new[] { "01 One", "02 Two", "03 Three", "04 Four" };
        var paths = files.Select((f, i) => Path.Combine(dir, names[i] + f.Ext)).ToArray();
        for (var i = 0; i < files.Length; i++) { await Make(paths[i], $"sine=frequency={ToneHz(i)}:duration={seconds}", files[i].Args); }
        var items = paths.Select(f => FileItem(f, seconds)).ToList();
        var rep = new Folder { Id = Guid.NewGuid(), Path = dir, Name = title };
        return (new Book { Key = dir, Id = rep.Id, LibraryIds = [Library], Representative = rep, Files = items, Title = title, FolderTitle = title, Author = "Author", FolderPath = dir, DateAdded = DateTime.UtcNow, Keys = items.Select(_ => (FileKey?)null).ToList() }, paths);
    }

    // One of a book's made-up files: each a tone of its own. Not from 400 Hz: ffmpeg before 8.0 can take a plain mp3 of
    // that tone for raw VVC video (FFmpeg ticket 11496), and the build in some cloud containers does.
    protected static int ToneHz(int file) => 440 + (300 * file);

    // Where each of MixedBook's tones is in one of a file's channels: its start, its length and its level (0.125 as made), in
    // steps of 20 ms.
    protected static async Task<List<(double Start, double Length, double Level)>> Tones(string file, int count, int channel = 0)
    {
        const int Rate = 16000, Step = 320;
        using var raw = new MemoryStream();
        await FfTools.RunAsync("ffmpeg", new[] { "-v", "error", "-i", file, "-map", "0:a:0", "-af", $"pan=mono|c0=c{channel}", "-ar", $"{Rate}", "-f", "f32le", "pipe:1" }, null, default, read: (from, token) => from.CopyToAsync(raw, token));
        var sound = MemoryMarshal.Cast<byte, float>(raw.ToArray()).ToArray();
        var levels = Enumerable.Range(0, count).Select(i => new List<double>()).ToList();
        for (var at = 0; at + Step <= sound.Length; at += Step)
        {
            for (var i = 0; i < count; i++)
            {
                var (re, im) = (0.0, 0.0);
                for (var n = 0; n < Step; n++) { var (sin, cos) = Math.SinCos(2 * Math.PI * ToneHz(i) * n / Rate); re += sound[at + n] * cos; im += sound[at + n] * sin; }
                levels[i].Add(2 * Math.Sqrt((re * re) + (im * im)) / Step);
            }
        }

        return levels.Select(level =>
        {
            const double Seconds = (double)Step / Rate;
            var (first, last) = (level.FindIndex(x => x > 0.04), level.FindLastIndex(x => x > 0.04));
            return first < 0 ? (0.0, 0.0, 0.0) : (first * Seconds, (last + 1 - first) * Seconds, level[first..(last + 1)].Order().ElementAt((last + 1 - first) / 2));
        }).ToList();
    }

    protected static Book OneFileBook(AudioBook item, string dir, string title) => Sound.OneFileBook(item, dir, title, Library);

    // A book whose first file is changed once made, then combined into AAC (or each file converted): what came of it.
    protected async Task<(string Said, string State, ProbeInfo? Made, string Out, bool Untouched)> Changed(string title, (string, string[])[] mixed, int seconds, Func<string, Task> change, bool oneFile = true)
    {
        var (book, files) = await MixedBook(title, mixed, seconds);
        await change(files[0]);
        var refused = await combiner.StartAsync(book, oneFile, AudioFormat.Aac, default);
        var status = await Done(book);
        var made = oneFile ? Path.Combine(book.FolderPath!, title + ".m4b") : Path.ChangeExtension(files[0], ".m4b");
        return (refused + status.Message, status.State, File.Exists(made) ? await FfTools.ProbeAsync("ffprobe", made, default) : null, made, Untouched(book, files));
    }

    // A change to a file's bytes.
    protected static Func<string, Task> Bytes(Func<byte[], byte[]> change) => async f => await File.WriteAllBytesAsync(f, change(await File.ReadAllBytesAsync(f)));

    // One of 3 s tones, whole and as loud as it was made.
    protected static bool AsLoud((double Start, double Length, double Level) tone) => tone.Length is > 2.8 and < 3.3 && tone.Level is > 0.11 and < 0.14;

    // Runs ffmpeg on a file, which then holds what it made.
    protected async Task Remade(string file, string[] before, params string[] after)
    {
        var made = Path.Combine(work, "remade" + Path.GetExtension(file));
        var (code, _, err) = await FfTools.RunAsync("ffmpeg", new[] { "-v", "error", "-y" }.Concat(before).Append("-i").Append(file).Concat(after).Append(made), null, default);
        if (code != 0) { Console.WriteLine(err); }
        File.Move(made, file, true);
    }

    // A program for a test to run in ffmpeg's place. A shell writes it: while this process held it open to write, a
    // test starting another program at that moment would pass that on, and Linux runs no program open for writing.
    protected static async Task WriteProgram(string path, string text)
    {
        var (code, _, err) = await FfTools.RunAsync("sh", new[] { "-c", "printf %s \"$1\" > \"$0\" && chmod +x \"$0\"", path, text }, null, default);
        if (code != 0) { throw new IOException(err); }
    }

    private IApplicationPaths Paths()
    {
        var data = Directory.CreateDirectory(Path.Combine(work, "data-" + Guid.NewGuid().ToString("N"))).FullName;
        return Fake<IApplicationPaths>.Create((m, a) => m.Name == "get_PluginConfigurationsPath" ? data : Nothing(m, a));
    }
}
