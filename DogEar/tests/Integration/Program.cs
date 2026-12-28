using Jellyfin.Plugin.DogEar.Combine;
using Book = Jellyfin.Plugin.DogEar.Library.Book;
using System.Reflection;
using System.Text.Json;
using Jellyfin.Data.Enums;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Playback;
using Jellyfin.Plugin.DogEar.Storage;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Controller.Chapters;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Controller.Drawing;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Providers;
using Jellyfin.Plugin.DogEar.Api;
using Jellyfin.Plugin.DogEar.Metadata;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Tasks;
using MediaBrowser.Model.Configuration;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Session;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using static Sound;

int pass = 0, fail = 0;
void Check(string n, bool ok, string? d = null) { if (ok) pass++; else { fail++; Console.WriteLine($"FAIL {n} {d}"); } }
// Disposes what a test built once it is done with it, so no store's read again outlives its test (a store or a data file
// left unread would hold DogEar's work in every test after it). Through IDisposable, which not all of them have had.
void Release(params object?[] made) { foreach (var o in made) { (o as IDisposable)?.Dispose(); } }
// A data file written, or read, once.
void WriteOnce(IApplicationPaths at, string name, string json) { var f = new Jellyfin.Plugin.DogEar.Storage.JsonFile(at, name, NullLogger.Instance); f.Write(json); Release(f); }
T? ReadOnce<T>(IApplicationPaths at, string name) where T : class { var f = new Jellyfin.Plugin.DogEar.Storage.JsonFile(at, name, NullLogger.Instance); var read = f.Read<T>(); Release(f); return read; }

// ---------- fakes for Jellyfin service interfaces (DispatchProxy)
var events = new Dictionary<string, Delegate>();
User? userRef = null;
object? Common(MethodInfo m, object?[]? a)
{
    if (m.Name.StartsWith("add_")) { events[m.Name[4..]] = (Delegate)a![0]!; return null; }
    if (m.Name.StartsWith("remove_")) return null;
    return Fakes.Nothing(m, a);
}

const string Root = "/media/Audiobooks";
var libId = Guid.NewGuid();
var listedLibId = libId; // the id Jellyfin lists the library under: a new one once it is renamed
// With its folder's id, as Jellyfin has every library past its first refresh (LibraryRenameTests.cs has one before it).
var collection = new CollectionFolder { Id = libId, Name = "Audiobooks", Path = "/config/root/default/Audiobooks", PhysicalFolderIds = new[] { Guid.NewGuid() } };
// An uploaded cover: a PNG's signature, then the bytes given (a cover is kept only when it starts as an image does).
MemoryStream Png(params byte[] rest) => new(new byte[] { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A }.Concat(rest).ToArray());
// What jellyfin-web's ApiClient sends for a File given as a request's data: its properties as text, under the image type
// the page named (jellyfin-apiclient 1.11.0, src/apiClient.js:103-110). DogEar kept it as the cover
// (dogear-bug-cover-upload-broken).
var fileAsText = "name=cover.png&lastModified=1765630000000&size=70&type=image%2Fpng"u8.ToArray();
// An item Jellyfin has read: its scan has refreshed it, as it does each item it makes (an edit put back waits for that).
DateTime readByJellyfin = DateTime.UtcNow.AddHours(-1);
// Jellyfin's library scan is under way: it reads the library, the folder above every library noted as being refreshed
// (IProviderManager.GetRefreshProgress), and then runs its post-scan tasks (scanTasks), DogEar's metadata run among them.
var scanRunning = false;
var scanTasks = false;
var scanRoot = new Folder { Id = Guid.NewGuid(), Path = "/root", Name = "root" };
Guid? refreshing = null;  // the folder Jellyfin refreshes, with all in it, outside a scan (IProviderManager.GetRefreshProgress)
AudioBook Ab(string path, long minutes, bool mixed = true, string? name = null) => new AudioBook
{
    Id = Guid.NewGuid(), Path = path, RunTimeTicks = TimeSpan.FromMinutes(minutes).Ticks, IsInMixedFolder = mixed,
    Name = name ?? Path.GetFileNameWithoutExtension(path), DateLastRefreshed = readByJellyfin
};
// single-file book: the folder IS the AudioBook item (core resolver behaviour)
var phm = Ab($"{Root}/Andy Weir/Project Hail Mary/Project Hail Mary.m4b", 960, mixed: false, name: "Project Hail Mary");
// multi-file book in a series, with a Disc sub-folder
var ch = new[]
{
    Ab($"{Root}/Brandon Sanderson/Mistborn/01 - The Final Empire/01 Prologue.mp3", 10),
    Ab($"{Root}/Brandon Sanderson/Mistborn/01 - The Final Empire/02 Chapter One.mp3", 30),
    Ab($"{Root}/Brandon Sanderson/Mistborn/01 - The Final Empire/Disc 2/03 Chapter Two.mp3", 30),
};
var mistFolder = new Folder { Id = Guid.NewGuid(), Path = $"{Root}/Brandon Sanderson/Mistborn/01 - The Final Empire", Name = "01 - The Final Empire" };
phm.Size = 812_345_678;
ch[0].Size = 9_100_001; ch[1].Size = 27_300_002; ch[2].Size = 27_300_003;
var folders = new List<Folder> { mistFolder };
var allItems = new List<BaseItem> { phm }.Concat(ch).ToList();

var findByPathCalls = new HashSet<string>();
var userData = new Dictionary<(Guid, Guid), UserItemData>();
Action? onReadUserData = null; // run once at the next GetUserData: something landing between a check and a save
var sentPlay = new List<PlayRequest>();
var sentState = new List<PlaystateRequest>();
var sentLock = new object(); // what the monitor sends from its own thread is added under it (Record)
var chapters = new Dictionary<Guid, IReadOnlyList<ChapterInfo>>
{
    [phm.Id] = new[] { 0, 30, 70, 120 }.Select((m, i) => new ChapterInfo { StartPositionTicks = TimeSpan.FromMinutes(m).Ticks, Name = "Chapter " + (i + 1) }).ToList()
};

// Jellyfin's database, as the plugin meets it: the test's own items (allItems, folders) are its rows. Every query reads
// them into new objects, as Jellyfin's do (an index build's included: each row is deserialized,
// Jellyfin.Server.Implementations/Item/BaseItemRepository.Querying.cs:103), and a save writes the object saved onto its
// row whole, its images, ids and locks included (ItemPersistenceService.cs:350-358, :479-486); an item saved with no row
// (removed since it was read) is inserted as a new one (:344-346). GetItemById gives the row itself, as Jellyfin's cache
// gives one object for a folder (Emby.Server.Implementations/Library/LibraryManager.cs:1696). otherRows: rows that no
// query of the library lists (items of no library, the slow scan's books, which its own library lists).
var otherRows = new List<BaseItem>();
var inMemory = new Dictionary<Guid, BaseItem>(); // folders as Jellyfin keeps them, other than they are saved
BaseItem? RowOf(Guid id) => allItems.Concat(folders).Concat(otherRows).FirstOrDefault(i => i.Id == id);
BaseItem? FindByPath(string path)
{
    findByPathCalls.Add(path);
    return folders.Concat(allItems).FirstOrDefault(f => f.Path == path) is { } row ? Stored.Read(row) : null;
}

Action? duringItemList = null;
var failItemList = false;
var audioItemLists = 0;
IReadOnlyList<BaseItem> ItemList(InternalItemsQuery q)
{
    if (q.ParentId != listedLibId) { return new List<BaseItem>(); }
    if (q.IncludeItemTypes.Contains(BaseItemKind.Folder)) { return folders.Select(Stored.Read).ToList(); }
    audioItemLists++;
    if (failItemList) { throw new InvalidOperationException("database is locked"); }
    var act = duringItemList;
    duringItemList = null;
    act?.Invoke();
    return allItems.Select(Stored.Read).ToList();
}

var userRoot = new TestRoot(collection);
var favoriteIds = new List<Guid>();
Action? duringItemIds = null; // runs once as the favourites are read, which then fail (GetItemIds throws)
Action? whileItemIds = null; // runs once as the favourites are read, which then answer
var itemIdsCalls = 0;
List<Guid> ItemIds()
{
    Interlocked.Increment(ref itemIdsCalls);
    if (duringItemIds is not { } during)
    {
        var meanwhile = whileItemIds;
        whileItemIds = null;
        meanwhile?.Invoke();
        return favoriteIds.ToList();
    }

    duringItemIds = null;
    during();
    throw new InvalidOperationException("database is locked");
}
// Jellyfin's people and item saves honour their token, as LibraryManager's do (UpdatePeopleAsync, and SaveItems in
// UpdateItemAsync), the people once they are saved (Emby.Server.Implementations/Library/LibraryManager.cs:3746-3747):
// peopleSaves notes the item of each. While abortRequest is set, the request is cut off as Jellyfin saves the people or an
// image: the save itself is done, what comes after it sees the request's token cancelled. After HoldPeople, the next
// save of that item's people waits for the gate it returns (inside the write that made it, which holds the plugin's
// lock), and Reached is set once it does.
CancellationTokenSource? abortRequest = null;
var itemSaves = new List<Guid>();
var peopleSaves = new List<Guid>();
var peopleOf = new Dictionary<Guid, List<PersonInfo>>(); // the people last saved for each item
var keepPeople = new HashSet<Guid>(); // items whose people GetPeople reads back from peopleOf (else none)
(Guid Item, TaskCompletionSource Reached, TaskCompletionSource Gate)? peopleHeld = null;
Task SavePeople(BaseItem item, CancellationToken ct, IEnumerable<PersonInfo>? people = null)
{
    lock (peopleSaves) { peopleSaves.Add(item.Id); peopleOf[item.Id] = (people ?? Array.Empty<PersonInfo>()).ToList(); }
    if (peopleHeld is not { } held || held.Item != item.Id) { return PeopleSaved(ct); }
    peopleHeld = null;
    held.Reached.TrySetResult();
    return held.Gate.Task.ContinueWith(_ => PeopleSaved(ct), TaskScheduler.Default).Unwrap();
}
Task PeopleSaved(CancellationToken ct) { abortRequest?.Cancel(); return ct.IsCancellationRequested ? Task.FromCanceled(ct) : Task.CompletedTask; }
int PeopleSavesOf(Guid id) { lock (peopleSaves) { return peopleSaves.Count(i => i == id); } }
(TaskCompletionSource Reached, TaskCompletionSource Gate) HoldPeople(Guid item)
{
    var (reached, gate) = (new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously), new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously));
    peopleHeld = (item, reached, gate);
    return (reached, gate);
}
Guid? failItemSaveOf = null; // an item whose save fails (UpdateItemAsync throws)
var failedItemSaves = 0;     // how many did, counted where a test resets it
Task SaveItem(BaseItem item, CancellationToken ct)
{
    if (ct.IsCancellationRequested) { return Task.FromCanceled(ct); }
    if (item.Id == failItemSaveOf) { Interlocked.Increment(ref failedItemSaves); return Task.FromException(new InvalidOperationException("database is locked")); }
    lock (itemSaves)
    {
        itemSaves.Add(item.Id);
        if (RowOf(item.Id) is not { } row) { otherRows.Add(Stored.Read(item)); }
        else if (!ReferenceEquals(row, item)) { Stored.Write(item, row); }
    }

    return Task.CompletedTask;
}
Guid? failPeopleOf = null; // an item whose people can't be read (GetPeople throws)
Guid? failUserDataSaveOf = null; // an item whose user data can't be saved (SaveUserData throws)
Guid? failRead = null; // an item whose read from Jellyfin fails (GetItemById throws)
var failVirtualFolders = false; // Jellyfin's library list can't be read (GetVirtualFolders throws)
var itemReads = 0;     // GetItemById calls, counted where a test resets it
Action<Guid>? onItemRead = null; // runs at each GetItemById while set
bool ItemReadHook(Guid id)
{
    onItemRead?.Invoke(id);
    return false;
}
var failedListReads = 0; // GetVirtualFolders calls that failed, counted where a test resets it
var listFailAfterMs = 0; // how long a failing GetVirtualFolders blocks before it throws (a stalled mount)
bool BlockThen(int ms)
{
    Thread.Sleep(ms);
    return true;
}
var listReads = 0; // GetVirtualFolders calls that read, counted where a test resets it
var libraryLocations = new List<string> { Root };
Action? onListRead = null; // runs once, during the next list read that works
List<VirtualFolderInfo> ListRead()
{
    listReads++;
    var during = onListRead;
    onListRead = null;
    during?.Invoke();
    return new List<VirtualFolderInfo> { new() { Name = "Audiobooks", ItemId = listedLibId.ToString("N"), CollectionType = CollectionTypeOptions.books, Locations = libraryLocations.ToArray() } };
}
var libraryOptions = new MediaBrowser.Model.Configuration.LibraryOptions(); // the audiobook library's: DogEar not switched off
var library = Fake<ILibraryManager>.Create((m, a) => m.Name switch
{
    "GetVirtualFolders" when failVirtualFolders && ++failedListReads > 0 && BlockThen(listFailAfterMs) => throw new IOException("a library's options file can't be read"),
    "GetVirtualFolders" => ListRead(),
    "GetLibraryOptions" => libraryOptions,
    "GetItemList" when a!.Length == 1 && a[0] is InternalItemsQuery q => ItemList(q),
    "FindByPath" => FindByPath((string)a![0]!),
    "GetItemById" when a!.Length == 1 && a[0] is Guid g && ItemReadHook(g) => null,
    "GetItemById" when a!.Length == 1 && a[0] is Guid g && ++itemReads > 0 && g == failRead => throw new InvalidOperationException("database is locked"),
    "GetItemById" when a!.Length == 1 && a[0] is Guid g && g == scanRoot.Id => scanRoot,
    "GetItemById" when a!.Length == 1 && a[0] is Guid g && inMemory.TryGetValue(g, out var kept) => kept,
    "GetItemById" when a!.Length == 1 && a[0] is Guid g => allItems.Concat(folders).Concat(new BaseItem[] { collection }).FirstOrDefault(i => i.Id == g),
    "RetrieveItem" when a!.Length == 1 && a[0] is Guid g => RowOf(g) is { } row ? Stored.Read(row) : null,
    "get_IsScanRunning" => scanRunning || scanTasks,
    "GetUserRootFolder" => userRoot,
    "GetPeople" when a!.Length == 1 && a[0] is BaseItem { Id: var peopled } && peopled == failPeopleOf => throw new InvalidOperationException("database is locked"),
    "GetPeople" when a!.Length == 1 && a[0] is BaseItem withPeople && keepPeople.Contains(withPeople.Id) => peopleOf[withPeople.Id].ToList(),
    "GetPeople" when a!.Length == 1 => new List<PersonInfo>(),
    "GetItemIds" => ItemIds(),
    "UpdatePeopleAsync" when a!.Length == 3 => SavePeople((BaseItem)a[0]!, (CancellationToken)a[2]!, a[1] as IEnumerable<PersonInfo>),
    "UpdateItemAsync" when a!.Length == 4 => SaveItem((BaseItem)a[0]!, (CancellationToken)a[3]!),
    _ => Common(m, a)
});
// staleCopies: Jellyfin 12.4 reads a user's data from the item object given (item.UserData, UserDataManager.cs v12.4
// line 372), so a copy read before the data changed (an index's) gives what it had then: blank, here.
var staleCopies = false;
var userDataMgr = Fake<IUserDataManager>.Create((m, a) =>
{
    if (m.Name == "GetUserData" && staleCopies && a![1] is BaseItem copy && !ReferenceEquals(RowOf(copy.Id), copy)) { return new UserItemData { Key = copy.Id.ToString() }; }
    if (m.Name == "GetUserData") { var hook = onReadUserData; onReadUserData = null; hook?.Invoke(); var u = (User)a![0]!; var i = (BaseItem)a[1]!; return userData.TryGetValue((u.Id, i.Id), out var d) ? d : userData[(u.Id, i.Id)] = new UserItemData { Key = i.Id.ToString() }; }
    if (m.Name == "SaveUserData" && a!.Length == 5)
    {
        var (u, i, d) = ((User)a[0]!, (BaseItem)a[1]!, (UserItemData)a[2]!);
        if (i.Id == failUserDataSaveOf) { throw new InvalidOperationException("database is locked"); }
        userData[(u.Id, i.Id)] = d;
        // Jellyfin raises UserDataSaved for every save (UserDataManager.cs 12.4 lines 50-108), once a handler is on.
        if (events.TryGetValue("UserDataSaved", out var saved))
        {
            saved.DynamicInvoke(null, new UserDataSaveEventArgs { UserId = u.Id, Item = i, UserData = d, SaveReason = (UserDataSaveReason)a[3]!, Keys = new List<string>() });
        }

        return null;
    }
    return Common(m, a);
});
var chapterReads = 0;
var failChapterSaves = 0;
Action? onChapterRead = null; // runs as Jellyfin's chapters are read, once
var chapterMgr = Fake<IChapterManager>.Create((m, a) => m.Name switch
{
    "GetChapters" => ++chapterReads > 0 && OnChapterRead() && chapters.TryGetValue((Guid)a![0]!, out var c) ? c : Array.Empty<ChapterInfo>(),
    "SaveChapters" => failChapterSaves > 0 && failChapterSaves-- > 0 ? throw new InvalidOperationException("database busy") : chapters[((BaseItem)a![0]!).Id] = ((IReadOnlyList<ChapterInfo>)a[1]!).ToList(),
    _ => Common(m, a)
});
ISessionManager sessions = null!;
var sessionList = new List<SessionInfo>();
Action? asSessionsAsked = null; // runs as DogEar asks who is playing
List<SessionInfo> SessionsNow() { asSessionsAsked?.Invoke(); return sessionList; }
sessions = Fake<ISessionManager>.Create((m, a) => m.Name switch
{
    "get_Sessions" => SessionsNow(),
    "SendPlayCommand" when a![1] is "s-diag" => Task.FromException(new InvalidOperationException("The device closed the connection.")),
    "SendPlayCommand" => Record(() => sentPlay.Add((PlayRequest)a![2]!)),
    "SendPlaystateCommand" => Record(() => sentState.Add((PlaystateRequest)a![2]!)),
    _ => Common(m, a)
});
bool OnChapterRead()
{
    var run = onChapterRead;
    onChapterRead = null;
    run?.Invoke();
    return true;
}

Task Record(Action act) { lock (sentLock) { act(); } return Task.CompletedTask; }
var images = Fake<IImageProcessor>.Create(Common);
var tmp = Directory.CreateTempSubdirectory().FullName;
var paths = Fake<IApplicationPaths>.Create((m, a) => m.Name == "get_PluginConfigurationsPath" ? tmp : Common(m, a));
var serverConfig = new ServerConfiguration();
BaseItem.LibraryManager = library;
BaseItem.ConfigurationManager = Fake<IServerConfigurationManager>.Create((m, a) => m.Name == "get_Configuration" ? serverConfig : Common(m, a));

var overrides = new BookOverrides(paths, NullLogger<BookOverrides>.Instance);
// Where the copy of an uploaded cover is, by what a book's edit keeps of it (its file name); "" for none.
string CoverAt(string? kept) => overrides.CoverCopy(kept) ?? "";
var index = new BookIndex(library, overrides, NullLogger<BookIndex>.Instance);
var store = new ProgressStore(paths, NullLogger<ProgressStore>.Instance);
var savedImages = new List<string>(); // each image save, an address or a stream
string? lastImageType = null; // the type the last image save gave Jellyfin (none with an address)
var imageTokens = new List<CancellationToken>(); // the token each image save was given
// While cutWhileWriting is set, the request is cut off while Jellyfin writes the image, whose copy honours the token it
// was given (MediaBrowser.Providers/Manager/ImageSaver.cs:303).
var cutWhileWriting = false;
// Image addresses, and the sources' lookups, are reached through one IHttpClientFactory, the server's, as Jellyfin's
// clients reach them (ImageHosts, at the end), each request noting its client's name: Jellyfin's default client with no
// timeout or cap of its own, so HttpClient's 100 s and none (Jellyfin.Server/Startup.cs:101-108); the plugin sets its own
// on the client it gets (SourceBase.RequestTimeout, MaxAnswerBytes).
var pluginTimeout = SourceBase.RequestTimeout;
var imageHosts = new ImageHosts();
var imageHttp = Fake<System.Net.Http.IHttpClientFactory>.Create((m, a) => imageHosts.Client((string)a![0]!));
// Jellyfin's write of an image (ImageSaver.SaveImage): the file goes into the item's metadata folder, named as a cover
// with the image's extension (MediaBrowser.Providers/Manager/ImageSaver.cs:502-562), it is set on the object Jellyfin
// was given, and the image that object had before is deleted when it was another file there (:148-190); the caller
// saves the item.
var metadataDir = Path.Combine(tmp, "metadata");
Task WriteImage(BaseItem item, Stream? image, string? mimeType, CancellationToken imageToken)
{
    abortRequest?.Cancel();
    if (cutWhileWriting && imageToken.IsCancellationRequested)
    {
        return Task.FromCanceled(imageToken);
    }

    if (image is not null)
    {
        var path = Path.Combine(metadataDir, item.Id.ToString("N"), "folder" + (mimeType == "image/png" ? ".png" : ".jpg"));
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        using (var file = File.Create(path))
        {
            image.CopyTo(file);
        }

        var before = item.GetImagePath(ImageType.Primary, 0);
        item.SetImage(new ItemImageInfo { Path = path, Type = ImageType.Primary, DateModified = DateTime.UtcNow }, 0);
        if (before is not null && before != path && before.StartsWith(metadataDir, StringComparison.Ordinal))
        {
            File.Delete(before);
        }
    }

    return Task.CompletedTask;
}

// Jellyfin's save of an address: its default client downloads the image under the caller's token, then it is written
// under the same token (MediaBrowser.Providers/Manager/ProviderManager.cs:190-255).
async Task JellyfinSavesAddress(BaseItem item, string url, CancellationToken ct)
{
    using var response = await imageHttp.CreateClient("Default").GetAsync(url, ct);
    response.EnsureSuccessStatusCode();
    var image = await response.Content.ReadAsByteArrayAsync(ct);
    await WriteImage(item, new MemoryStream(image), response.Content.Headers.ContentType?.MediaType, ct);
}

var imageSaveFails = false; // no save of an image works (its disk full, say)
var providers = Fake<IProviderManager>.Create((m, a) =>
{
    if (m.Name == "GetRefreshProgress") { return refreshing == (Guid)a![0]! || (scanRunning && scanRoot.Id == (Guid)a[0]!) ? 0.0 : null; }
    if (m.Name != "SaveImage") { return Common(m, a); }
    if (imageSaveFails) { return Task.FromException(new IOException("No space left on device")); }
    savedImages.Add(a![1]?.ToString() ?? "stream");
    lastImageType = a[2] as string;
    var imageToken = a[^1] is CancellationToken given ? given : default;
    lock (imageTokens) { imageTokens.Add(imageToken); }
    return a[1] is string address && a.Length == 5 ? JellyfinSavesAddress((BaseItem)a[0]!, address, imageToken) : WriteImage((BaseItem)a[0]!, a[1] as Stream, a[2] as string, imageToken);
});
var covers = new CoverDownloader(imageHttp, providers);
Jellyfin.Plugin.DogEar.Plugin.Config.SmartRewind = false; // the fixed-rewind checks below; smart rewind has its own
var watch = new WatchState(userDataMgr, library, store, index, NullLogger<WatchState>.Instance);
var listening = new ListeningLog(paths, NullLogger<ListeningLog>.Instance);
var svc = new BookService(index, store, userDataMgr, chapterMgr, sessions, library, images, providers, covers, overrides, watch, listening, NullLogger<BookService>.Instance);
var monitor = Arrivals.Monitor(sessions, svc, store, NullLogger<PlaybackMonitor>.Instance);
svc.JustFinishedLifetime = TimeSpan.Zero; // reports right after a Mark played count at once here; the window has its own checks
var users = Fake<IUserManager>.Create((m, a) => m.Name == "GetUserById" ? userRef : m.Name == "GetUsers" ? new[] { userRef } : Common(m, a));
RenameTracker Tracker() => new(index, svc, store, overrides, library, users, userDataMgr, Fakes.ReadyHost(), NullLogger<RenameTracker>.Instance);
var renames = Tracker();
await monitor.StartAsync(default);

var user = new User("listener", "Default", "Default");
userRef = user;
var session = new SessionInfo(sessions, NullLogger.Instance) { Id = "s1", UserId = user.Id, DeviceId = "dev1", DeviceName = "Pixel" };
var connected = true;
session.SessionControllers = new[] { Fake<ISessionController>.Create((m, a) => m.Name == "get_IsSessionActive" ? connected : m.Name == "get_SupportsMediaControl" ? true : Common(m, a)) };
sessionList.Add(session);

// ---------- index
var books = index.GetBooks();
Check("two books", books.Count == 2, books.Count.ToString());
var phmBook = books.First(b => b.Title == "Project Hail Mary");
var mist = books.First(b => b.Series == "Mistborn");
Check("single-file representative is the AudioBook", phmBook.Id == phm.Id);
Check("multi-file representative is the folder", mist.Id == mistFolder.Id);
Check("disc folder folds in", mist.Files.Count == 3 && mist.Files[2].Id == ch[2].Id);
Check("series index", mist.SeriesIndex == 1);
Check("find by chapter file", index.FindByAnyId(ch[1].Id)?.Id == mist.Id);
Check("visible to user", svc.GetVisibleBooks(user).Count() == 2);

// ---------- chapters
var phmCh = svc.GetChapters(phmBook, out var emb);
Check("embedded chapters", emb && phmCh.Count == 4 && phmCh[3].DurationTicks == TimeSpan.FromMinutes(840).Ticks, phmCh.Count.ToString());
var mistCh = svc.GetChapters(mist, out var emb2);
Check("file chapters", !emb2 && mistCh.Count == 3 && mistCh[2].BookStartTicks == TimeSpan.FromMinutes(40).Ticks);
// A file Jellyfin has no name for, among files with names of their own: its chapter still has a title.
var namelessFiles = new[] { Ab(mistFolder.Path + "/First.mp3", 10), Ab(mistFolder.Path + "/x.mp3", 10), Ab(mistFolder.Path + "/Third.mp3", 10) };
namelessFiles[1].Name = null;
var nameless = new Book { Key = "nameless", Id = Guid.NewGuid(), LibraryIds = [libId], Representative = namelessFiles[0], Files = namelessFiles, Title = "Nameless", FolderTitle = "Nameless", DateAdded = DateTime.UtcNow };
var namelessTitles = svc.GetChapters(nameless, out _).Select(c => c.Title).ToArray();
Check("file chapters: a file with no name has its place as its title", namelessTitles is ["First", "Part 2", "Third"], string.Join("|", namelessTitles));

// ---------- progress tracking via playback events
// A start's or a stop's event stands for its request too, which reached Jellyfin just before (Arrivals): `arrived`
// false where a test makes the request arrive apart from its event (out of order), or where there was none (Jellyfin's
// idle Stop).
void Raise(string evt, object e, bool arrived = true, bool? sessionPaused = null)
{
    if (arrived && e is PlaybackProgressEventArgs { Session: { } from, Users: [var by, ..] } request)
    {
        if (request is PlaybackStartEventArgs startRequest)
        {
            Arrivals.Arrive(from, by, startRequest);
        }
        else if (request is PlaybackStopEventArgs)
        {
            Arrivals.ArriveStop(from, by, request.Item?.Id);
        }
    }

    // Jellyfin keeps the session's now-playing item as a start, a report or a stop comes, before raising its event
    // (SessionManager.cs 12.4 UpdateNowPlayingItem line 430, RemoveNowPlayingItem line 1137): the fake session manager
    // keeps nothing, so it is kept here. A test of events out of that order sets it after.
    if (e is PlaybackStopEventArgs { Session: { } stopped })
    {
        stopped.NowPlayingItem = null;
    }
    else if (e is PlaybackProgressEventArgs { Session: { } playing, Item: { } item })
    {
        playing.NowPlayingItem = new MediaBrowser.Model.Dto.BaseItemDto { Id = item.Id };
    }

    // ...and whether it is paused, as the report says (line 447). sessionPaused: what the session holds as the event is
    // raised, when Jellyfin's count-on of an earlier report has overwritten it since (SessionInfo.cs 12.4 lines 406-441).
    if (e is PlaybackProgressEventArgs { IsAutomated: false, Session: { } reporting } reported)
    {
        reporting.PlayState.IsPaused = sessionPaused ?? (reported is not PlaybackStopEventArgs && reported.IsPaused);
    }

    // The place its idle check stops at: a start's before its event, a report's after (lines 784, 961-965).
    if (e is PlaybackStartEventArgs start)
    {
        CheckedIn(start.Session, start.PlaybackPositionTicks);
    }

    events[evt].DynamicInvoke(evt == "ItemAdded" ? library : evt == "UserDataSaved" ? userDataMgr : sessions, e);
    if (evt == "PlaybackProgress" && e is PlaybackProgressEventArgs { IsAutomated: false } report)
    {
        CheckedIn(report.Session, report.PlaybackPositionTicks);
    }
}
void CheckedIn(SessionInfo? on, long? ticks)
{
    on?.StartAutomaticProgress(new MediaBrowser.Model.Session.PlaybackProgressInfo { PositionTicks = ticks });
    on?.StopAutomaticProgress(); // its 1 s reports, which the tests don't want
    if (on is not null)
    {
        on.LastPlaybackCheckIn = DateTime.UtcNow; // UpdateNowPlayingItem, line 435
    }
}
PlaybackProgressEventArgs Prog(BaseItem item, double minutes, bool paused = false, string? playSessionId = null, SessionInfo? on = null) => new() { Item = item, Users = new List<User> { user }, PlaybackPositionTicks = TimeSpan.FromMinutes(minutes).Ticks, IsPaused = paused, Session = on ?? session, PlaySessionId = playSessionId };
// The home rows the way the controller asks for them, from the user's books.
HomeDto Home(int limit, bool nextInSeries, bool includeListenAgain = false) =>
    svc.GetHome(user, svc.BooksWithProgress(user, svc.GetUserLibraryIds(user)), limit, new HomeRows(true, nextInSeries, true, includeListenAgain), svc.GetUserLibraryIds(user));

Raise("PlaybackProgress", Prog(phm, 2.5)); // 2.5 min: Jellyfin itself would drop this (< 5 min)
var rp = svc.GetResume(phmBook, user);
Check("exact short position tracked", rp.PositionTicks == TimeSpan.FromMinutes(2.5).Ticks, rp.PositionTicks.ToString());

Raise("PlaybackProgress", Prog(phm, 0)); // a client restarting at 0 must not wipe it
Check("zero report ignored", svc.GetResume(phmBook, user).PositionTicks == TimeSpan.FromMinutes(2.5).Ticks);

// ---------- auto-resume: native "Play" from the beginning on a single-file book
// The monitor's waits for the player to load (1.5 s before a seek, 0.8 s before a folder's jump) shortened to 0.1 s:
// the checks wait for what comes after them, and a check that nothing came waits five times that. A wait reads the
// list under the lock it was added under: List.Add counts an item before it stores it.
var (seekDelay, replanDelay) = (PlaybackMonitor.SeekDelay, PlaybackMonitor.ReplanDelay);
Check("monitor: waits 1.5 s for the player to load before a seek, 0.8 s before a folder's jump",
    seekDelay == TimeSpan.FromMilliseconds(1500) && replanDelay == TimeSpan.FromMilliseconds(800), $"{seekDelay} {replanDelay}");
PlaybackMonitor.SeekDelay = PlaybackMonitor.ReplanDelay = TimeSpan.FromMilliseconds(100);
bool Sent(Func<bool> cond) => SpinWait.SpinUntil(() => { lock (sentLock) { return cond(); } }, 3000);
var start = new PlaybackStartEventArgs { Item = phm, Users = new List<User> { user }, PlaybackPositionTicks = 0, Session = session };
var seeksBefore = sentState.Count;
Raise("PlaybackStart", start);
Check("auto-resume waits for the player to load: no seek at once", sentState.Count == seeksBefore, sentState.Count.ToString());
Sent(() => sentState.Count > seeksBefore);
var seek = sentState.LastOrDefault();
Check("auto-resume seeks", seek is not null && seek.Command == PlaystateCommand.Seek && seek.SeekPositionTicks == TimeSpan.FromMinutes(2.5).Ticks - TimeSpan.FromSeconds(5).Ticks, seek?.SeekPositionTicks.ToString());

// started by our own player -> no interference
sentState.Clear();
var plan = svc.BuildPlan(phmBook, user, 2, null, false);
Check("plan for chapter 3", plan.StartIndex == 0 && plan.StartPositionTicks == TimeSpan.FromMinutes(70).Ticks);
await svc.SendPlanAsync(session, user.Id, plan, default);
Check("play command sent", sentPlay.Count == 1 && sentPlay[0].StartPositionTicks == plan.StartPositionTicks && sentPlay[0].PlayCommand == PlayCommand.PlayNow);
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = phm, Users = new List<User> { user }, PlaybackPositionTicks = 0, Session = session });
await Task.Delay(500);
Check("own play not overridden", sentState.Count == 0);

// The device's connection not back (a phone after sleep): Jellyfin would drop the seek, so it isn't sent.
connected = false;
Raise("PlaybackStart", start);
await Task.Delay(500);
connected = true;
Check("auto-resume's seek isn't sent to a device that can't be reached", sentState.Count == 0, sentState.Count.ToString());
sentState.Clear();

// The listener stops the book before the wait ends (seen live on 12.4: jellyfin-web then threw 'player cannot be null'
// at the Seek, with nothing playing): the seek isn't sent (dogear-bug-autoresume-seek-after-early-stop).
Raise("PlaybackStart", start);
Raise("PlaybackStopped", new PlaybackStopEventArgs { Item = phm, Users = new List<User> { user }, PlaybackPositionTicks = TimeSpan.FromSeconds(1).Ticks, Session = session });
await Task.Delay(500);
Check("auto-resume's seek isn't sent once the listener stopped the book during the wait", sentState.Count == 0, sentState.Count.ToString());
sentState.Clear();

// Jellyfin raises each event on its own task (EventHelper.QueueEventIfNotNull, 12.4), so they can come out of the order
// the client's start and stop came in: the session's own record decides. The stop's event first: still no seek.
Arrivals.Arrive(session, user, start); // the requests came in order: the start, then the stop
Arrivals.ArriveStop(session, user, phm.Id);
Raise("PlaybackStopped", new PlaybackStopEventArgs { Item = phm, Users = new List<User> { user }, PlaybackPositionTicks = TimeSpan.FromSeconds(1).Ticks, Session = session }, arrived: false);
Raise("PlaybackStart", start, arrived: false);
session.NowPlayingItem = null; // the stop came last
await Task.Delay(500);
Check("auto-resume's seek isn't sent once the listener stopped the book, the stop's event before the start's", sentState.Count == 0, sentState.Count.ToString());
sentState.Clear();
// Played again from 0:00: the earlier play's stop event after the new start's doesn't hold its seek back.
Arrivals.ArriveStop(session, user, phm.Id); // the earlier play's stop came first
Raise("PlaybackStart", start);
Raise("PlaybackStopped", new PlaybackStopEventArgs { Item = phm, Users = new List<User> { user }, PlaybackPositionTicks = TimeSpan.FromMinutes(3).Ticks, Session = session }, arrived: false);
session.NowPlayingItem = new MediaBrowser.Model.Dto.BaseItemDto { Id = phm.Id }; // the start came last
Sent(() => sentState.Count > 0);
Check("auto-resume seeks when the book is played again, the earlier play's stop event after the new start's",
    sentState.Count == 1 && sentState[0].Command == PlaystateCommand.Seek, sentState.Count.ToString());
sentState.Clear();
svc.SetFileProgress(phmBook, user, phm.Id, TimeSpan.FromMinutes(2.5).Ticks, false); // the stop at 3:00 moved the place
// Stopped, then played again within the wait from the listener's own place (Jellyfin's Resume: past 10 s, no seek of its
// own): the first start's seek isn't sent, though the session plays the file again.
Raise("PlaybackStart", start);
Raise("PlaybackStopped", new PlaybackStopEventArgs { Item = phm, Users = new List<User> { user }, PlaybackPositionTicks = TimeSpan.FromSeconds(1).Ticks, Session = session });
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = phm, Users = new List<User> { user }, PlaybackPositionTicks = TimeSpan.FromMinutes(2.4).Ticks, Session = session });
await Task.Delay(500);
Check("auto-resume's seek isn't sent once the book was stopped and played again from elsewhere during the wait", sentState.Count == 0, sentState.Count.ToString());
sentState.Clear();
svc.SetFileProgress(phmBook, user, phm.Id, TimeSpan.FromMinutes(2.5).Ticks, false);

// What any design of the wait keeps (dogear-bug-autoresume-wait-rewrite): each start or stop below arrives as it is
// raised unless it says otherwise (Raise, Arrivals).
PlaybackStartEventArgs StartOf(BaseItem item, double minutes = 0, string? playSessionId = null) => new() { Item = item, Users = new List<User> { user }, PlaybackPositionTicks = TimeSpan.FromMinutes(minutes).Ticks, Session = session, PlaySessionId = playSessionId };
PlaybackStopEventArgs StopOf(BaseItem item, double seconds, string? playSessionId) => new() { Item = item, Users = new List<User> { user }, PlaybackPositionTicks = TimeSpan.FromSeconds(seconds).Ticks, Session = session, PlaySessionId = playSessionId };
var song = new MediaBrowser.Controller.Entities.Audio.Audio { Id = Guid.NewGuid(), Name = "A song", Path = "/media/Music/A song.mp3", RunTimeTicks = TimeSpan.FromMinutes(3).Ticks };
// The seeks sent within the wait and well past it.
async Task<int> SeeksSent() { await Task.Delay(500); lock (sentLock) { return sentState.Count(st => st.Command == PlaystateCommand.Seek); } }
// Stopped, then played again from 0:00 (each request answered before the next): the replay's seek goes, once.
sentState.Clear();
Raise("PlaybackStart", StartOf(phm));
Raise("PlaybackStopped", StopOf(phm, 1, ""));
Raise("PlaybackStart", StartOf(phm));
var replaySeeks = await SeeksSent();
Check("auto-resume: a replay from 0:00 after a stop gets its seek, once", replaySeeks == 1, replaySeeks.ToString());
sentState.Clear();
// A second start of the same file with no stop between (a double tap, or a client that sends two): one seek, the
// second start's; the same with the two start events raised the other way round.
Raise("PlaybackStart", StartOf(phm));
Raise("PlaybackStart", StartOf(phm));
var doubleSeeks = await SeeksSent();
sentState.Clear();
var (firstStart, secondStart) = (StartOf(phm), StartOf(phm));
Arrivals.Arrive(session, user, firstStart);
Arrivals.Arrive(session, user, secondStart);
Raise("PlaybackStart", secondStart, arrived: false);
Raise("PlaybackStart", firstStart, arrived: false);
var swappedSeeks = await SeeksSent();
Check("auto-resume: two starts of the same file with no stop between get one seek, in order and with their events swapped",
    doubleSeeks == 1 && swappedSeeks == 1, $"{doubleSeeks} {swappedSeeks}");
sentState.Clear();
// A song stopped before the book starts doesn't hold the book's seek back.
Raise("PlaybackStart", StartOf(song));
Raise("PlaybackStopped", StopOf(song, 30, ""));
Raise("PlaybackStart", StartOf(phm));
var afterSongSeeks = await SeeksSent();
Check("auto-resume: a song stopped before the book starts doesn't hold back its seek", afterSongSeeks == 1, afterSongSeeks.ToString());
sentState.Clear();
// A stop with an empty PlaySessionId (jellyfin-web's direct play: playbackmanager.js 12.4 lines 217-229) and one with
// none (Jellyfin's own) both stop the wait.
Raise("PlaybackStart", StartOf(phm));
Raise("PlaybackStopped", StopOf(phm, 1, ""));
var emptyIdSeeks = await SeeksSent();
Raise("PlaybackStart", StartOf(phm));
Raise("PlaybackStopped", StopOf(phm, 1, null));
var noIdSeeks = await SeeksSent();
Check("auto-resume: a stop with an empty PlaySessionId, and one with none, both stop the wait", emptyIdSeeks == 0 && noIdSeeks == 0, $"{emptyIdSeeks} {noIdSeeks}");
svc.SetFileProgress(phmBook, user, phm.Id, TimeSpan.FromMinutes(2.5).Ticks, false);
sentState.Clear();
// A report with a new PlaySessionId (a transcode's seek gets a new one) doesn't stop it.
Raise("PlaybackStart", StartOf(phm));
var newId = Prog(phm, 0.01);
newId.PlaySessionId = "transcode-2";
Raise("PlaybackProgress", newId);
var newIdSeeks = await SeeksSent();
Check("auto-resume: a report with a new PlaySessionId doesn't stop the wait", newIdSeeks == 1, newIdSeeks.ToString());
sentState.Clear();
// A start with no request (a plugin's own call) during an older wait: the older one dies, the new start gets its seek.
Raise("PlaybackStart", StartOf(phm));
var alone = StartOf(phm);
Arrivals.RaisedAlone(alone);
Raise("PlaybackStart", alone, arrived: false);
var aloneSeeks = await SeeksSent();
Check("auto-resume: a start with no request during an older wait gets one seek, its own", aloneSeeks == 1, aloneSeeks.ToString());
sentState.Clear();
// A stop whose item can't be read, arriving after the book's start: no seek.
var unread = StartOf(phm);
Raise("PlaybackStart", unread);
Arrivals.ArriveStop(session, user, null);
Raise("PlaybackStopped", StopOf(phm, 1, ""), arrived: false);
var unreadSeeks = await SeeksSent();
Check("auto-resume: a stop whose item can't be read, after the book's start, stops the wait", unreadSeeks == 0, unreadSeeks.ToString());
svc.SetFileProgress(phmBook, user, phm.Id, TimeSpan.FromMinutes(2.5).Ticks, false);
sentState.Clear();

// ---------- multi-file: listen into file 2, then a client plays the folder from file 1
Raise("PlaybackStopped", new PlaybackStopEventArgs { Item = ch[0], Users = new List<User> { user }, PlaybackPositionTicks = TimeSpan.FromMinutes(10).Ticks, PlayedToCompletion = true, Session = session });
await Task.Delay(20);
Raise("PlaybackProgress", Prog(ch[1], 12));
rp = svc.GetResume(mist, user);
Check("multi resume point", rp.FileIndex == 1 && rp.PositionTicks == TimeSpan.FromMinutes(12).Ticks && rp.BookPositionTicks == TimeSpan.FromMinutes(22).Ticks, $"{rp.FileIndex} {rp.PositionTicks}");
sentPlay.Clear();
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = ch[0], Users = new List<User> { user }, PlaybackPositionTicks = 0, Session = session });
Check("folder play waits for the player to load: no jump at once", sentPlay.Count == 0, sentPlay.Count.ToString());
Sent(() => sentPlay.Count > 0);
Check("folder play jumps to file 2", sentPlay.Count == 1 && sentPlay[0].StartIndex == 1 && sentPlay[0].StartPositionTicks == TimeSpan.FromMinutes(12).Ticks - TimeSpan.FromSeconds(5).Ticks && sentPlay[0].ItemIds.Length == 3,
    sentPlay.Count == 0 ? "none" : $"{sentPlay[0].StartIndex} {sentPlay[0].StartPositionTicks}");
// file 1's first seconds report progress before the jump lands (or for good, on a client that ignores it): the
// finished file 1 must not become the place to resume
Raise("PlaybackProgress", Prog(ch[0], 0.05));
rp = svc.GetResume(mist, user);
Check("near-zero report keeps a finished file finished", rp.FileIndex == 1 && rp.PositionTicks == TimeSpan.FromMinutes(12).Ticks && store.Get(user.Id, ch[0].Id)!.F, $"{rp.FileIndex} {rp.PositionTicks}");

// Stopped by the listener during the wait, within file 1's first seconds: the jump isn't sent, as it would start the
// book again (dogear-bug-autoresume-seek-after-early-stop). The stops a jump outlives come only once it is held or
// sent.
sentPlay.Clear();
svc.ConsumeIntent(user.Id, ch[0].Id, true); // the last jump's plan marked file 1 as its own for 30 s: this is a new folder play
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = ch[0], Users = new List<User> { user }, PlaybackPositionTicks = 0, Session = session });
Raise("PlaybackStopped", new PlaybackStopEventArgs { Item = ch[0], Users = new List<User> { user }, PlaybackPositionTicks = TimeSpan.FromSeconds(1).Ticks, Session = session });
await Task.Delay(500);
Check("folder play stopped by the listener during the wait: no jump", sentPlay.Count == 0, sentPlay.Count.ToString());
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false); // the stop at 0:01 isn't the place
// The earlier play of file 1's stop event after the new folder play's start: the jump still goes.
sentPlay.Clear();
svc.ConsumeIntent(user.Id, ch[0].Id, true);
Arrivals.ArriveStop(session, user, ch[0].Id); // the earlier play's stop came first
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = ch[0], Users = new List<User> { user }, PlaybackPositionTicks = 0, Session = session });
Raise("PlaybackStopped", new PlaybackStopEventArgs { Item = ch[0], Users = new List<User> { user }, PlaybackPositionTicks = TimeSpan.FromSeconds(2).Ticks, Session = session }, arrived: false);
session.NowPlayingItem = new MediaBrowser.Model.Dto.BaseItemDto { Id = ch[0].Id }; // the start came last
Sent(() => sentPlay.Count > 0);
Check("folder play jumps when the earlier play's stop event comes after its start's", sentPlay.Count == 1 && sentPlay[0].StartIndex == 1, sentPlay.Count.ToString());
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false);

// Folder plays (dogear-bug-autoresume-wait-rewrite's pins): the jumps sent within the wait and well past it, each
// folder play a new one (the last jump's plan marked file 1 as its own for 30 s).
async Task<int> JumpsSent() { await Task.Delay(500); lock (sentLock) { return sentPlay.Count; } }
void NewFolderPlay() { sentPlay.Clear(); svc.ConsumeIntent(user.Id, ch[0].Id, true); }
// A song stopped before the folder starts doesn't hold back its jump.
NewFolderPlay();
Raise("PlaybackStart", StartOf(song));
Raise("PlaybackStopped", StopOf(song, 30, ""));
Raise("PlaybackStart", StartOf(ch[0]));
var afterSongJumps = await JumpsSent();
Check("folder play: a song stopped before the book starts doesn't hold back its jump", afterSongJumps == 1, afterSongJumps.ToString());
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false);
// Previous, or file 1 picked in Jellyfin's queue, from another file of the book: file 1 plays, as the listener asked
// (dogear-bug-native-app-previous-jumps-back). A new play of the folder still jumps: from the same page its queue's
// entries have new names; from a page loaded again they have the same ones, but the app was opened since.
async Task<int> MovedToFile1(BaseItem from, BaseItem[] queue, int firstNow = 0, bool opened = false, bool stopped = true, bool stopReadLate = false, bool again = false)
{
    NewFolderPlay();
    AppOpened(); // the case before this one is forgotten
    var (before, now) = (StartOf(from), StartOf(ch[0]));
    Raise("PlaybackStart", before);
    MediaBrowser.Model.Session.QueueItem? EntryOf(BaseItem item) => Arrivals.InQueue(item.Id, 0, queue.Select(i => i.Id).ToArray()).Entry;
    var stop = stopped ? Arrivals.Begin(session, user) : null; // it arrives now; its body is read now, or after file 1's start
    if (!stopReadLate)
    {
        stop?.End(from.Id, EntryOf(from));
    }

    if (opened)
    {
        AppOpened();
    }

    Arrivals.ArriveInQueue(session, user, now, queue, firstNow);
    Raise("PlaybackStart", now, arrived: false);
    if (stopReadLate)
    {
        stop?.End(from.Id, EntryOf(from));
    }

    if (again)
    {
        Arrivals.Begin(session, user).End(ch[0].Id, EntryOf(ch[0]));
        NewFolderPlay();
        var second = StartOf(ch[0]);
        Arrivals.ArriveInQueue(session, user, second, queue);
        Raise("PlaybackStart", second, arrived: false);
    }

    var jumps = await JumpsSent();
    svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false);
    return jumps;
}

var previous = await MovedToFile1(ch[1], ch);
Check("Previous from file 2 to file 1 in the same queue: file 1 plays on, no jump back", previous == 0, previous.ToString());
var lateStop = await MovedToFile1(ch[1], ch, stopReadLate: true);
Check("Previous from file 2 to file 1, file 2's stop read after file 1's start: no jump back", lateStop == 0, lateStop.ToString());
var pressedTwice = await MovedToFile1(ch[1], ch, again: true);
Check("Previous from file 2 pressed twice, or file 1 picked again: file 1 started twice in the same queue, no jump back", pressedTwice == 0, pressedTwice.ToString());
var newQueue = await MovedToFile1(ch[1], ch, firstNow: 3);
Check("folder play after file 2, in a new queue: jumps", newQueue == 1, newQueue.ToString());
var reopened = await MovedToFile1(ch[1], ch, opened: true);
Check("folder play after file 2, the app opened again (its queue's names start over): jumps", reopened == 1, reopened.ToString());
var otherTab = await MovedToFile1(ch[1], ch, stopped: false);
Check("folder play while file 2 still plays in another tab, whose queue has the same names: jumps", otherTab == 1, otherTab.ToString());
var afterSongInQueue = await MovedToFile1(song, [song, .. ch]);
Check("the book's file 1 after a song in one queue: jumps", afterSongInQueue == 1, afterSongInQueue.ToString());
var sameFile = await MovedToFile1(ch[0], ch);
Check("file 1 started again in the same queue: jumps once", sameFile == 1, sameFile.ToString());
// Moved to file 1 by mistake, with no place of its own, and back within its first seconds: the place is still file 2's.
store.Remove(user.Id, new[] { ch[0].Id });
await MovedToFile1(ch[1], ch);
Raise("PlaybackProgress", Prog(ch[0], 0.04));
Raise("PlaybackStopped", StopOf(ch[0], 3, ""));
rp = svc.GetResume(mist, user);
Check("moved to file 1 and stopped at 0:03: the place stays in file 2", rp.FileIndex == 1 && rp.PositionTicks == TimeSpan.FromMinutes(12).Ticks, $"{rp.FileIndex} {rp.PositionTicks}");
Raise("PlaybackProgress", Prog(ch[0], 0.5));
rp = svc.GetResume(mist, user);
Check("moved to file 1 and listened on: the place is file 1's", rp.FileIndex == 0 && rp.PositionTicks == TimeSpan.FromMinutes(0.5).Ticks, $"{rp.FileIndex} {rp.PositionTicks}");
store.Remove(user.Id, new[] { ch[0].Id, ch[1].Id }); // both written anew, file 2 last: the same place again keeps its old time
ResetPlaces();
// DogEar starts the book in file 2, the listener stops it and plays its folder, all within 30 s: a new play of file 1,
// which jumps. A client that doesn't tell its queue: that may be Previous, so file 1 plays on.
void AppOpened() => Arrivals.Open(session, user);
void Planned(int file) => svc.RecordIntent(user.Id, svc.PlanAt(mist, new ResumePoint { IsStarted = true, FileIndex = file }));
void StartIn(BaseItem[]? queue, BaseItem file, double minutes, int firstName)
{
    var start = StartOf(file, minutes);
    if (queue is null)
    {
        Raise("PlaybackStart", start);
        return;
    }

    Arrivals.ArriveInQueue(session, user, start, queue, firstName);
    Raise("PlaybackStart", start, arrived: false);
}

async Task<int> FolderPlaySoonAfter(BaseItem[]? queue)
{
    NewFolderPlay();
    AppOpened(); // the case before this one is forgotten
    Planned(1);
    StartIn(queue, ch[1], 12, 0);
    Raise("PlaybackStopped", StopOf(ch[1], 12 * 60 + 2, ""));
    StartIn(queue, ch[0], 0, 3); // a new queue: its entries have new names
    var jumps = await JumpsSent();
    Raise("PlaybackStopped", StopOf(ch[0], 1, ""));
    ResetPlaces();
    return jumps;
}

var soonAfterStart = await FolderPlaySoonAfter(ch);
Check("folder play soon after DogEar's own start of the book in file 2: jumps", soonAfterStart == 1, soonAfterStart.ToString());
var soonNoQueue = await FolderPlaySoonAfter(null);
Check("file 1 soon after DogEar's own start of file 2, on a client that doesn't tell its queue: plays on", soonNoQueue == 0, soonNoQueue.ToString());
// Previous pressed while DogEar's own start of file 2 loads: file 1 starts first. Pressed twice in DogEar, from file 3:
// file 2's start, then file 1's, each planned before either.
async Task<int> MovedWhileLoading(int[] planned, int[] started)
{
    NewFolderPlay();
    AppOpened();
    foreach (var file in planned)
    {
        Planned(file);
    }

    foreach (var file in started)
    {
        StartIn(ch, ch[file], 0, file * 3);
    }

    var jumps = await JumpsSent();
    Raise("PlaybackStopped", StopOf(ch[started[^1]], 1, ""));
    ResetPlaces();
    return jumps;
}

var whileLoading = await MovedWhileLoading([1], [0]);
Check("Previous pressed while DogEar's own start of file 2 loads: file 1 plays on, no jump back", whileLoading == 0, whileLoading.ToString());
var pressedInDogEar = await MovedWhileLoading([1, 0], [1, 0]);
Check("DogEar's Previous pressed twice, both starts planned before the first came: file 1 plays on, no jump back", pressedInDogEar == 0, pressedInDogEar.ToString());
// A chapter picked in a file, then Next: the next file plays from its start, no seek to the place it has in DogEar or only
// in Jellyfin (listened to before DogEar).
async Task<int> NextSoonAfterPick(int picked)
{
    NewFolderPlay();
    sentState.Clear();
    AppOpened();
    svc.NotePick(user.Id, mist, picked, 0, session.DeviceId);
    svc.RecordIntent(user.Id, svc.BuildPlan(mist, user, picked, null, false));
    StartIn(ch, ch[picked], 0, 0);
    Raise("PlaybackStopped", StopOf(ch[picked], 5, ""));
    StartIn(ch, ch[picked + 1], 0, 0);
    var seeks = await SeeksSent();
    Raise("PlaybackStopped", StopOf(ch[picked + 1], 1, ""));
    return seeks;
}

var afterNext = await NextSoonAfterPick(0);
Check("Next soon after a chapter picked in file 1: file 2 plays from its start", afterNext == 0, afterNext.ToString());
store.Remove(user.Id, new[] { ch[2].Id });
var file3InJellyfin = userData.GetValueOrDefault((user.Id, ch[2].Id));
InJellyfin(ch[2], new UserItemData { Key = ch[2].Id.ToString("N"), PlayCount = 1, PlaybackPositionTicks = TimeSpan.FromMinutes(20).Ticks, LastPlayedDate = DateTime.UtcNow.AddDays(-30) });
afterNext = await NextSoonAfterPick(1);
Check("...file 3 too, with a place in Jellyfin alone", afterNext == 0, afterNext.ToString());
store.Remove(user.Id, new[] { ch[2].Id });
if (file3InJellyfin is null)
{
    userData.Remove((user.Id, ch[2].Id));
}
else
{
    userData[(user.Id, ch[2].Id)] = file3InJellyfin;
}

store.Remove(user.Id, new[] { ch[0].Id, ch[1].Id }); // both written anew, file 2 last: the same place again keeps its old time
ResetPlaces();
// Stopped and played again from 0:00, the two start events raised the other way round: one jump.
NewFolderPlay();
var (firstPlay, replay) = (StartOf(ch[0]), StartOf(ch[0]));
Arrivals.Arrive(session, user, firstPlay);
Arrivals.ArriveStop(session, user, ch[0].Id);
Arrivals.Arrive(session, user, replay);
Raise("PlaybackStopped", StopOf(ch[0], 1, ""), arrived: false);
Raise("PlaybackStart", replay, arrived: false);
Raise("PlaybackStart", firstPlay, arrived: false);
session.NowPlayingItem = new MediaBrowser.Model.Dto.BaseItemDto { Id = ch[0].Id }; // the replay plays
var swappedJumps = await JumpsSent();
Check("folder play: stopped and played again from 0:00, the start events swapped: one jump", swappedJumps == 1, swappedJumps.ToString());
svc.SetFileProgress(mist, user, ch[0].Id, ch[0].RunTimeTicks ?? 0, true);
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false);
// A stop whose item can't be read, arriving after the folder's start: no jump.
NewFolderPlay();
Raise("PlaybackStart", StartOf(ch[0]));
Arrivals.ArriveStop(session, user, null);
Raise("PlaybackStopped", StopOf(ch[0], 1, ""), arrived: false);
var unreadJumps = await JumpsSent();
Check("folder play: a stop whose item can't be read, after the start, stops the wait", unreadJumps == 0, unreadJumps.ToString());
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false);
sentPlay.Clear();

// Paused during the wait (seen live on 12.4): the jump is a new play, which jellyfin-web plays, so it would undo the
// Pause. It waits while the session's latest report says file 1 is paused, and goes when file 1 plays again; any other
// stop drops it (dogear-bug-autoresume-replan-drops-pause). Jellyfin keeps the session's state from its reports
// (SessionManager.UpdateNowPlayingItem): Raise keeps its now-playing item, the paused state is set here by hand.
// A new folder play of file 1, paused during the wait and played again: tells whether no jump came while paused.
// queued: that start, already arrived, instead of one that tells no queue.
async Task<bool> PausedDuringWait(PlaybackStartEventArgs? queued = null)
{
    sentPlay.Clear(); sentState.Clear();
    svc.ConsumeIntent(user.Id, ch[0].Id, true); // the last jump's plan marked file 1 as its own for 30 s: this is a new folder play
    Raise("PlaybackStart", queued ?? StartOf(ch[0]), arrived: queued is null);
    session.PlayState.IsPaused = true;
    Raise("PlaybackProgress", Prog(ch[0], 0.01, paused: true));
    await Task.Delay(200); // past ReplanDelay (100 ms here)
    var held = sentPlay.Count == 0 && sentState.Count == 0;
    Raise("PlaybackProgress", Prog(ch[0], 0.01, paused: true)); // still paused: still held
    session.PlayState.IsPaused = false;
    return held;
}

// The one jump, to file index + 1, came.
bool JumpedTo(int index) => Sent(() => sentPlay.Count > 0) && sentPlay.Count == 1 && sentPlay[0].StartIndex == index;

var heldTillPlay = await PausedDuringWait();
Raise("PlaybackProgress", Prog(ch[0], 0.02));
Check("folder play paused during the wait: no jump while paused, and the jump at Play",
    heldTillPlay && JumpedTo(1)
    && sentPlay[0].StartPositionTicks == TimeSpan.FromMinutes(12).Ticks - TimeSpan.FromSeconds(5).Ticks,
    $"{heldTillPlay} {sentPlay.Count}");

// Its start's queue is as long as the client's body (dogear-limit-client-text-any-length): while it is held, up to 12 hours,
// only an entry for each of the book's later files is kept, and the jump still goes at Play.
var queuedStart = StartOf(ch[0]);
Arrivals.ArriveInQueue(session, user, queuedStart, [.. ch, song, .. Enumerable.Repeat(ch[1], 50)], 7000);
var heldInQueue = await PausedDuringWait(queuedStart);
var heldJumps = Inside<object>(monitor, "_jumps");
var heldJump = new object?[] { session.Id, null };
heldJumps.GetType().GetMethod("TryGet")!.Invoke(heldJumps, heldJump);
var heldTurn = heldJump[1]?.GetType().GetProperty("Turn")!.GetValue(heldJump[1]) as Turn;
Raise("PlaybackProgress", Prog(ch[0], 0.02));
var heldQueue = heldTurn?.Play?.NowPlayingQueue?.Select(e => e.Id).ToArray() ?? [];
Check("folder play paused during the wait: of its start's queue only one entry for each later file is kept while the jump is held, and the jump goes at Play",
    heldInQueue && heldQueue.SequenceEqual(ch.Skip(1).Select(c => c.Id)) && JumpedTo(1), $"{heldInQueue} {heldQueue.Length} {sentPlay.Count}");

// Previous within the second copy of the book in one queue: a move all the same.
var bookTwice = Arrivals.InQueue(ch[0].Id, 7050, [.. ch.Select(c => c.Id), .. ch.Select(c => c.Id)]);
Arrivals.Begin(session, user).End(ch[1].Id, bookTwice.NowPlayingQueue![ch.Length + 1]);
sentPlay.Clear();
svc.ConsumeIntent(user.Id, ch[0].Id, true);
var twiceStart = StartOf(ch[0]);
Arrivals.Arrive(session, user, twiceStart, bookTwice);
Raise("PlaybackStart", twiceStart, arrived: false);
await Task.Delay(500);
Check("Previous to file 1 in the book's second copy in the queue: no jump", sentPlay.Count == 0, sentPlay.Count.ToString());
svc.SetFileProgress(mist, user, ch[0].Id, ch[0].RunTimeTicks ?? 0, true);
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false);

// Previous from file 2, then a pause, while another device's opening is looked up for longer than the wait: it may be this
// device's, so the jump is held. Told by Play that it wasn't, file 1 plays on (review round 1).
Arrivals.Begin(session, user).End(ch[1].Id, Arrivals.InQueue(ch[1].Id, 7100, ch.Select(c => c.Id).ToArray()).Entry);
var slowOpening = Arrivals.Shared.Opening();
var previousStart = StartOf(ch[0]);
Arrivals.ArriveInQueue(session, user, previousStart, ch, 7100);
Arrivals.SetLookupLimit(TimeSpan.FromMilliseconds(50));
var heldPrevious = await PausedDuringWait(previousStart);
await Task.Delay(200);
Arrivals.Shared.Ended(slowOpening);
Arrivals.SetLookupLimit(TimeSpan.FromSeconds(1));
Raise("PlaybackProgress", Prog(ch[0], 0.02));
await Task.Delay(500);
Check("Previous to file 1 paused, an opening looked up only after the wait: no jump at Play", heldPrevious && sentPlay.Count == 0, $"{heldPrevious} {sentPlay.Count}");
svc.SetFileProgress(mist, user, ch[0].Id, ch[0].RunTimeTicks ?? 0, true); // file 1 played on, and is the place no more
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false);

var heldTillStop = await PausedDuringWait();
Raise("PlaybackStopped", Stop(ch[0], 0.5)); // moved within file 1, then stopped
Raise("PlaybackProgress", Prog(ch[0], 0.02));
await Task.Delay(500);
Check("folder play paused during the wait: no jump while paused, and none after a stop", heldTillStop && sentPlay.Count == 0, $"{heldTillStop} {sentPlay.Count}");
svc.SetFileProgress(mist, user, ch[0].Id, ch[0].RunTimeTicks ?? 0, true); // the stop at 0:30 made file 1 the place

// The jump goes to where the listener is when they press Play, worked out then: they may have listened elsewhere
// while paused here, or turned auto-resume off.
var heldTillMoved = await PausedDuringWait();
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(20).Ticks, false); // listened on another device
Raise("PlaybackProgress", Prog(ch[0], 0.02));
Check("folder play paused during the wait: the jump at Play goes to the listener's place then",
    heldTillMoved && JumpedTo(1)
    && sentPlay[0].StartPositionTicks == TimeSpan.FromMinutes(20).Ticks - TimeSpan.FromSeconds(5).Ticks,
    sentPlay.Count == 0 ? "none" : $"{sentPlay[0].StartIndex} {sentPlay[0].StartPositionTicks}");
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false);
var heldTillOff = await PausedDuringWait();
Jellyfin.Plugin.DogEar.Plugin.Config.AutoResumeMultiFile = false;
Raise("PlaybackProgress", Prog(ch[0], 0.02));
await Task.Delay(500);
Jellyfin.Plugin.DogEar.Plugin.Config.AutoResumeMultiFile = true;
Check("folder play paused during the wait: no jump at Play once auto-resume is off", heldTillOff && sentPlay.Count == 0, $"{heldTillOff} {sentPlay.Count}");

// Moved within file 1 while paused, then Play: the listener's own choice, so no jump.
var heldTillSeek = await PausedDuringWait();
Raise("PlaybackProgress", Prog(ch[0], 5, paused: true));
Raise("PlaybackProgress", Prog(ch[0], 5));
await Task.Delay(500);
Check("folder play paused during the wait: no jump at Play after a move within file 1", heldTillSeek && sentPlay.Count == 0, $"{heldTillSeek} {sentPlay.Count}");
svc.SetFileProgress(mist, user, ch[0].Id, ch[0].RunTimeTicks ?? 0, true); // file 1 played from 5:00 was the place

// File 1 part heard too, longer ago: its near-zero reports and Jellyfin's idle Stop, while the jump is held, don't leave
// Jellyfin's copy of its place at 0, where Jellyfin saved them (UserDataManager.cs v12.4 lines 496-500).
svc.SetFileProgress(mist, user, ch[0].Id, TimeSpan.FromMinutes(3).Ticks, false);
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(11).Ticks, false);
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false);
var heldPart = await PausedDuringWait();
userData[(user.Id, ch[0].Id)] = new UserItemData { Key = "file1", LastPlayedDate = DateTime.UtcNow };
Raise("PlaybackProgress", Prog(ch[0], 0.01, paused: true));
var copyReport = userData[(user.Id, ch[0].Id)].PlaybackPositionTicks;
userData[(user.Id, ch[0].Id)] = new UserItemData { Key = "file1", LastPlayedDate = DateTime.UtcNow };
Raise("PlaybackStopped", Stop(ch[0], 0.01), arrived: false);
var copyStop = userData[(user.Id, ch[0].Id)].PlaybackPositionTicks;
Raise("PlaybackProgress", Prog(ch[0], 0.02));
Check("folder play paused during the wait: file 1's own place stays in Jellyfin's copy, at a report and at its idle Stop",
    heldPart && JumpedTo(1) && copyReport == TimeSpan.FromMinutes(3).Ticks && copyStop == TimeSpan.FromMinutes(3).Ticks, $"{heldPart} {sentPlay.Count} {copyReport} {copyStop}");
svc.SetFileProgress(mist, user, ch[0].Id, ch[0].RunTimeTicks ?? 0, true);

// A client that sends no reports while paused (an app in the background) gets a Stop from Jellyfin's idle check
// after 5 minutes, at its last position (SessionManager.CheckForIdlePlayback, 12.4 lines 639-662), with no start to
// follow: Play then sends a report again. The jump still goes; a start of anything drops it.
var heldTillIdle = await PausedDuringWait();
Raise("PlaybackStopped", Stop(ch[0], 0.01), arrived: false); // Jellyfin's idle Stop: no request
Raise("PlaybackProgress", Prog(ch[0], 0.02));
Check("folder play paused during the wait: the jump at Play after Jellyfin's idle Stop", heldTillIdle && JumpedTo(1),
    $"{heldTillIdle} {sentPlay.Count}");
var heldTillStart = await PausedDuringWait();
Raise("PlaybackStopped", Stop(ch[0], 0.01), arrived: false);
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = phm, Users = new List<User> { user }, PlaybackPositionTicks = TimeSpan.FromMinutes(1).Ticks, Session = session });
Raise("PlaybackProgress", Prog(ch[0], 0.02));
await Task.Delay(500);
Check("folder play paused during the wait: none after another start", heldTillStart && sentPlay.Count == 0, $"{heldTillStart} {sentPlay.Count}");

// Play before the device's connection is back (a phone after sleep): Jellyfin would drop the jump, so it isn't sent.
var heldTillOffline = await PausedDuringWait();
connected = false;
Raise("PlaybackProgress", Prog(ch[0], 0.02));
await Task.Delay(300);
connected = true;
Check("folder play paused during the wait: no jump sent at Play to a device that can't be reached", heldTillOffline && sentPlay.Count == 0, $"{heldTillOffline} {sentPlay.Count}");

// File 1 with no record of its own (heard before DogEar, or the listener went straight to file 2): its paused
// reports at 0:00 are written as the latest place, and must not stop the jump at Play.
svc.SetFileProgress(mist, user, ch[0].Id, 0, false);
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks + TimeSpan.FromSeconds(1).Ticks, false); // a change: the latest
var heldUnrecorded = await PausedDuringWait();
Raise("PlaybackProgress", Prog(ch[0], 0.02));
Check("folder play paused during the wait: the jump at Play when file 1 had no place of its own", heldUnrecorded && JumpedTo(1), $"{heldUnrecorded} {sentPlay.Count}");

// The same, then listened on in file 3 elsewhere, and Jellyfin's idle Stop of file 1 at 0:00: the jump goes to file 3.
svc.SetFileProgress(mist, user, ch[0].Id, 0, false);
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false);
var heldTillElsewhere = await PausedDuringWait();
svc.SetFileProgress(mist, user, ch[2].Id, TimeSpan.FromMinutes(3).Ticks, false);
Raise("PlaybackStopped", Stop(ch[0], 0.015), arrived: false); // Jellyfin's idle Stop, at the last report's place, past the paused ones
Raise("PlaybackProgress", Prog(ch[0], 0.02));
Check("folder play paused during the wait: Jellyfin's idle Stop at 0:00 doesn't hide a place reached elsewhere",
    heldTillElsewhere && JumpedTo(2), sentPlay.Count == 0 ? "none" : sentPlay[0].StartIndex.ToString());
svc.SetFileProgress(mist, user, ch[2].Id, 0, false);

// Jellyfin's own (automated) report from before the Pause doesn't count as Play.
svc.SetFileProgress(mist, user, ch[0].Id, ch[0].RunTimeTicks ?? 0, true);
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks + TimeSpan.FromSeconds(1).Ticks, false);
var heldTillAutomated = await PausedDuringWait();
session.PlayState.IsPaused = true;
var automated = Prog(ch[0], 0.01);
automated.IsAutomated = true;
Raise("PlaybackProgress", automated);
await Task.Delay(500);
var noneAutomated = sentPlay.Count == 0;
session.PlayState.IsPaused = false;
Raise("PlaybackProgress", Prog(ch[0], 0.02));
Check("folder play paused during the wait: Jellyfin's automated report isn't Play", heldTillAutomated && noneAutomated && JumpedTo(1), $"{heldTillAutomated} {noneAutomated} {sentPlay.Count}");

// The client's own paused report counts, not the session's state, which Jellyfin's automated report from before the
// Pause can set back to playing (SessionInfo.OnProgressTimerCallback, 12.4).
sentPlay.Clear(); sentState.Clear();
svc.ConsumeIntent(user.Id, ch[0].Id, true);
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = ch[0], Users = new List<User> { user }, PlaybackPositionTicks = 0, Session = session });
Raise("PlaybackProgress", Prog(ch[0], 0.01, paused: true), sessionPaused: false); // as the automated tick left it
await Task.Delay(500);
var heldOwnReport = sentPlay.Count == 0;
Raise("PlaybackProgress", Prog(ch[0], 0.02));
Check("folder play paused during the wait: held on the client's own paused report", heldOwnReport && JumpedTo(1), $"{heldOwnReport} {sentPlay.Count}");

// A client whose first report after Play comes 10 s later still gets the jump.
var heldTillLateReport = await PausedDuringWait();
Raise("PlaybackProgress", Prog(ch[0], 4.0 / 60, paused: true));
Raise("PlaybackProgress", Prog(ch[0], 14.5 / 60)); // the next 10 s report, a little late
Check("folder play paused during the wait: the jump at a Play first reported 10 s later, that report not the place",
    heldTillLateReport && JumpedTo(1) && store.Get(user.Id, ch[0].Id)!.F, $"{heldTillLateReport} {sentPlay.Count} {store.Get(user.Id, ch[0].Id)?.P}");

// Released from a pause at 0:08, the jump's own Stop of file 1 comes past 10 s: file 1 stays finished.
var heldAt8 = await PausedDuringWait();
Raise("PlaybackProgress", Prog(ch[0], 8.0 / 60, paused: true));
Raise("PlaybackProgress", Prog(ch[0], 8.0 / 60));
var jumpedAt8 = JumpedTo(1);
Raise("PlaybackStopped", Stop(ch[0], 10.8 / 60));
Check("folder play paused during the wait: the jump's own Stop of file 1 past 10 s keeps it finished",
    heldAt8 && jumpedAt8 && store.Get(user.Id, ch[0].Id)!.F, $"{heldAt8} {jumpedAt8} {store.Get(user.Id, ch[0].Id)?.P}");
svc.SetFileProgress(mist, user, ch[0].Id, ch[0].RunTimeTicks ?? 0, true);
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false);

// The same with file 1 transcoded: its Stop waits for the transcode to end (1.5 s or more, seen live 20 Dec), so file
// 2's start, which takes the jump out, comes first; that late Stop isn't the place either
// (dogear-bug-finish-previous-late-stop).
var heldLate = await PausedDuringWait();
Raise("PlaybackProgress", Prog(ch[0], 8.0 / 60, paused: true));
Raise("PlaybackProgress", Prog(ch[0], 8.0 / 60));
var jumpedLate = JumpedTo(1);
Arrivals.ArriveStop(session, user, ch[0].Id); // file 1's Stop came first, its event late
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = ch[1], Users = new List<User> { user }, PlaybackPositionTicks = sentPlay[0].StartPositionTicks, Session = session });
await Task.Delay(100);
Raise("PlaybackStopped", Stop(ch[0], 10.8 / 60), arrived: false);
Check("folder play paused during the wait: file 1's Stop past 10 s that comes after file 2's start keeps it finished",
    heldLate && jumpedLate && store.Get(user.Id, ch[0].Id)!.F && svc.GetResume(mist, user).FileIndex == 1, $"{heldLate} {jumpedLate} {store.Get(user.Id, ch[0].Id)?.P} {svc.GetResume(mist, user).FileIndex}");

// Then, within the window, the listener goes back to file 1 at 5:00 and stops at 5:06: that Stop is the place; the jump
// that landed covered only file 1's own late Stop.
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = ch[0], Users = new List<User> { user }, PlaybackPositionTicks = TimeSpan.FromMinutes(5).Ticks, Session = session });
Raise("PlaybackStopped", Stop(ch[0], 5.1));
Check("a jump that landed: a Stop of file 1 started again after it is the place",
    store.Get(user.Id, ch[0].Id) is { F: false } placeBack && placeBack.P == TimeSpan.FromMinutes(5.1).Ticks && svc.GetResume(mist, user).FileIndex == 0,
    $"{store.Get(user.Id, ch[0].Id)?.F} {store.Get(user.Id, ch[0].Id)?.P} {svc.GetResume(mist, user).FileIndex}");

// What the wait's rewrite changes (dogear-bug-autoresume-wait-rewrite): a waiting seek or jump goes only if no start,
// and no stop of its own file, from that device reached Jellyfin after its own start, counted as the requests arrived
// (Arrivals), whatever order their events come in and whatever the session's now-playing item says. Each fails on the
// wait that read the latest start event and the now-playing item.
ResetLateStop();
svc.SetFileProgress(mist, user, ch[0].Id, ch[0].RunTimeTicks ?? 0, true);
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false);
svc.SetFileProgress(phmBook, user, phm.Id, TimeSpan.FromMinutes(2.5).Ticks, false);
void ResetPlaces()
{
    svc.SetFileProgress(phmBook, user, phm.Id, TimeSpan.FromMinutes(2.5).Ticks, false);
    svc.SetFileProgress(mist, user, ch[0].Id, ch[0].RunTimeTicks ?? 0, true);
    svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false);
    sentState.Clear();
}

// 1. Stopped, then played again from the listener's own place (past 10 s: no seek or jump of its own), the two start
// events raised the other way round: the first start's seek or jump isn't sent.
ResetPlaces();
var (swapFirst, swapReplay) = (StartOf(phm), StartOf(phm, 2.4));
Arrivals.Arrive(session, user, swapFirst);
Arrivals.ArriveStop(session, user, phm.Id);
Arrivals.Arrive(session, user, swapReplay);
Raise("PlaybackStopped", StopOf(phm, 1, ""), arrived: false);
Raise("PlaybackStart", swapReplay, arrived: false);
Raise("PlaybackStart", swapFirst, arrived: false);
session.NowPlayingItem = new MediaBrowser.Model.Dto.BaseItemDto { Id = phm.Id }; // the replay plays
var swapSeeks = await SeeksSent();
NewFolderPlay();
var (swapFolder, swapFolderReplay) = (StartOf(ch[0]), StartOf(ch[0], 0.5));
Arrivals.Arrive(session, user, swapFolder);
Arrivals.ArriveStop(session, user, ch[0].Id);
Arrivals.Arrive(session, user, swapFolderReplay);
Raise("PlaybackStopped", StopOf(ch[0], 1, ""), arrived: false);
Raise("PlaybackStart", swapFolderReplay, arrived: false);
Raise("PlaybackStart", swapFolder, arrived: false);
session.NowPlayingItem = new MediaBrowser.Model.Dto.BaseItemDto { Id = ch[0].Id };
var swapJumps = await JumpsSent();
Check("auto-resume: stopped and played again past 10 s, the start events swapped: no seek and no jump from the first start",
    swapSeeks == 0 && swapJumps == 0, $"{swapSeeks} {swapJumps}");

// 2. A late report of the book, handled after its stop (it sets the now-playing item again): no seek; and for a folder
// stopped at 0:05 in file 1 (which Covers kept the jump for): no jump.
ResetPlaces();
Raise("PlaybackStart", StartOf(phm));
Raise("PlaybackStopped", StopOf(phm, 1, ""));
Raise("PlaybackProgress", Prog(phm, 0.01));
var lateReportSeeks = await SeeksSent();
NewFolderPlay();
Raise("PlaybackStart", StartOf(ch[0]));
Raise("PlaybackStopped", StopOf(ch[0], 5, ""));
Raise("PlaybackProgress", Prog(ch[0], 0.01));
var lateReportJumps = await JumpsSent();
Check("auto-resume: a late report of the book after its stop: no seek and no jump", lateReportSeeks == 0 && lateReportJumps == 0, $"{lateReportSeeks} {lateReportJumps}");

// 3. A late report of the song played before, handled after the book's start: the seek goes, the jump goes, and a held
// jump still goes at Play.
ResetPlaces();
Raise("PlaybackStart", StartOf(song));
Raise("PlaybackStart", StartOf(phm));
Raise("PlaybackProgress", Prog(song, 1));
var songReportSeeks = await SeeksSent();
NewFolderPlay();
Raise("PlaybackStart", StartOf(song));
Raise("PlaybackStart", StartOf(ch[0]));
Raise("PlaybackProgress", Prog(song, 1));
var songReportJumps = await JumpsSent();
var heldThenSong = await PausedDuringWait();
Raise("PlaybackProgress", Prog(song, 1));
Raise("PlaybackProgress", Prog(ch[0], 0.02));
Check("auto-resume: a late report of the song after the book's start: the seek, the jump and a held jump at Play still go",
    songReportSeeks == 1 && songReportJumps == 1 && heldThenSong && JumpedTo(1), $"{songReportSeeks} {songReportJumps} {heldThenSong} {sentPlay.Count}");

// 4. A stop that arrives during the wait, its event after the wait's end (a transcoded play's, recorded once its
// transcode ends): no seek, no jump.
ResetPlaces();
Raise("PlaybackStart", StartOf(phm));
await Task.Delay(30);
Arrivals.ArriveStop(session, user, phm.Id);
var lateEventSeeks = await SeeksSent();
Raise("PlaybackStopped", StopOf(phm, 1, ""), arrived: false);
NewFolderPlay();
Raise("PlaybackStart", StartOf(ch[0]));
await Task.Delay(30);
Arrivals.ArriveStop(session, user, ch[0].Id);
var lateEventJumps = await JumpsSent();
Raise("PlaybackStopped", StopOf(ch[0], 1, ""), arrived: false);
Check("auto-resume: a stop arriving during the wait, its event late: no seek and no jump", lateEventSeeks == 0 && lateEventJumps == 0, $"{lateEventSeeks} {lateEventJumps}");

// 5. The book's own setting turned off during the wait: nothing sent.
ResetPlaces();
Raise("PlaybackStart", StartOf(phm));
Jellyfin.Plugin.DogEar.Plugin.Config.AutoResumeSingleFile = false;
var offSeeks = await SeeksSent();
Jellyfin.Plugin.DogEar.Plugin.Config.AutoResumeSingleFile = true;
NewFolderPlay();
Raise("PlaybackStart", StartOf(ch[0]));
Jellyfin.Plugin.DogEar.Plugin.Config.AutoResumeMultiFile = false;
var offJumps = await JumpsSent();
Jellyfin.Plugin.DogEar.Plugin.Config.AutoResumeMultiFile = true;
Check("auto-resume: turned off during the wait: no seek and no jump", offSeeks == 0 && offJumps == 0, $"{offSeeks} {offJumps}");

// 6. The song's start event raised after the book's, the song's start having arrived first: the seek and the jump go.
ResetPlaces();
var (songFirst, bookAfter) = (StartOf(song), StartOf(phm));
Arrivals.Arrive(session, user, songFirst);
Arrivals.Arrive(session, user, bookAfter);
Raise("PlaybackStart", bookAfter, arrived: false);
Raise("PlaybackStart", songFirst, arrived: false);
session.NowPlayingItem = new MediaBrowser.Model.Dto.BaseItemDto { Id = phm.Id }; // the book's start came last
var songLateSeeks = await SeeksSent();
NewFolderPlay();
var (songFirst2, folderAfter) = (StartOf(song), StartOf(ch[0]));
Arrivals.Arrive(session, user, songFirst2);
Arrivals.Arrive(session, user, folderAfter);
Raise("PlaybackStart", folderAfter, arrived: false);
Raise("PlaybackStart", songFirst2, arrived: false);
session.NowPlayingItem = new MediaBrowser.Model.Dto.BaseItemDto { Id = ch[0].Id };
var songLateJumps = await JumpsSent();
Check("auto-resume: the song's start event after the book's, the song's start first: the seek and the jump go",
    songLateSeeks == 1 && songLateJumps == 1, $"{songLateSeeks} {songLateJumps}");

// 7. A folder from file 1, its paused report, then the song's late report (not paused), then the wait's end: the jump
// is held, and goes at Play.
ResetPlaces();
NewFolderPlay();
Raise("PlaybackStart", StartOf(song));
Raise("PlaybackStart", StartOf(ch[0]));
session.PlayState.IsPaused = true;
Raise("PlaybackProgress", Prog(ch[0], 0.01, paused: true));
Raise("PlaybackProgress", Prog(song, 1));
await Task.Delay(200); // past ReplanDelay
var heldPastSong = sentPlay.Count == 0;
session.PlayState.IsPaused = false;
Raise("PlaybackProgress", Prog(ch[0], 0.02));
Check("auto-resume: a folder paused, then the song's late report: the jump is held, and goes at Play",
    heldPastSong && JumpedTo(1), $"{heldPastSong} {sentPlay.Count}");

// 8. A stop whose sender is still being looked up at the wait's end: no seek and no jump once the lookup ends within
// LookupLimit; none either when it is still running past it (the lookup then names another item, which alone wouldn't
// stop the wait).
ResetPlaces();
Raise("PlaybackStart", StartOf(phm));
var seekLookup = Arrivals.Begin(session, user);
await Task.Delay(200); // past SeekDelay: the check waits
seekLookup.End(phm.Id);
var lookupSeeks = await SeeksSent();
NewFolderPlay();
Raise("PlaybackStart", StartOf(ch[0]));
var jumpLookup = Arrivals.Begin(session, user);
await Task.Delay(200);
jumpLookup.End(ch[0].Id);
var lookupJumps = await JumpsSent();
ResetPlaces();
Arrivals.SetLookupLimit(TimeSpan.FromMilliseconds(150));
Raise("PlaybackStart", StartOf(phm));
var slowSeekLookup = Arrivals.Begin(session, user);
var slowLookupSeeks = await SeeksSent();
slowSeekLookup.End(song.Id);
NewFolderPlay();
Raise("PlaybackStart", StartOf(ch[0]));
var slowJumpLookup = Arrivals.Begin(session, user);
var slowLookupJumps = await JumpsSent();
slowJumpLookup.End(song.Id);
Arrivals.SetLookupLimit(TimeSpan.FromSeconds(1));
Check("auto-resume: a stop still being looked up at the wait's end: none once it ends, none past the lookup's limit",
    lookupSeeks == 0 && lookupJumps == 0 && slowLookupSeeks == 0 && slowLookupJumps == 0, $"{lookupSeeks} {lookupJumps} {slowLookupSeeks} {slowLookupJumps}");

// 9. The song's stop arriving after the book's start: the seek and the jump go.
ResetPlaces();
Raise("PlaybackStart", StartOf(phm));
Raise("PlaybackStopped", StopOf(song, 30, ""));
var songStopSeeks = await SeeksSent();
NewFolderPlay();
Raise("PlaybackStart", StartOf(ch[0]));
Raise("PlaybackStopped", StopOf(song, 30, ""));
var songStopJumps = await JumpsSent();
Check("auto-resume: the song's stop after the book's start: the seek and the jump go", songStopSeeks == 1 && songStopJumps == 1, $"{songStopSeeks} {songStopJumps}");

// 10. A folder's jump lands (file 2's start), then a start of file 1 that reached Jellyfin before the jump's own start,
// raised late, then file 1's late Stop (transcoded): file 1 isn't written as the place.
ResetPlaces();
NewFolderPlay();
var (olderStart, jumpStart) = (StartOf(ch[0]), StartOf(ch[0]));
Arrivals.Arrive(session, user, olderStart);
Raise("PlaybackStart", jumpStart);
var olderJumped = JumpedTo(1);
Arrivals.ArriveStop(session, user, ch[0].Id); // file 1's Stop the PlayNow brought, its event late
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = ch[1], Users = new List<User> { user }, PlaybackPositionTicks = sentPlay.FirstOrDefault()?.StartPositionTicks ?? 0, Session = session });
Raise("PlaybackStart", olderStart, arrived: false);
Raise("PlaybackStopped", Stop(ch[0], 10.8 / 60), arrived: false);
Check("auto-resume: a late, older start of file 1 after the jump landed: file 1's late Stop isn't the place",
    olderJumped && store.Get(user.Id, ch[0].Id)!.F && svc.GetResume(mist, user).FileIndex == 1,
    $"{olderJumped} {store.Get(user.Id, ch[0].Id)?.F} {store.Get(user.Id, ch[0].Id)?.P} {svc.GetResume(mist, user).FileIndex}");
await Task.Delay(300);
ResetLateStop();

// 11. A folder from file 1, a stop of another item whose sender is still being looked up past ReplanDelay, then a
// paused report of file 1, then the lookup ends: the jump is held (the check's wait comes before the hold), and goes
// at Play.
ResetPlaces();
NewFolderPlay();
Raise("PlaybackStart", StartOf(ch[0]));
var pauseLookup = Arrivals.Begin(session, user);
await Task.Delay(200); // past ReplanDelay: the check waits
session.PlayState.IsPaused = true;
Raise("PlaybackProgress", Prog(ch[0], 0.01, paused: true));
pauseLookup.End(song.Id);
await Task.Delay(300);
var heldDuringLookup = sentPlay.Count == 0;
session.PlayState.IsPaused = false;
Raise("PlaybackProgress", Prog(ch[0], 0.02));
Check("auto-resume: a Pause during the check's wait for a lookup still holds the jump, which goes at Play",
    heldDuringLookup && JumpedTo(1), $"{heldDuringLookup} {sentPlay.Count}");
await Task.Delay(300);
ResetPlaces();
sentPlay.Clear();
ResetLateStop();

// Clears what the monitor keeps for a late Stop, by reflection (some hold private types; a field this version lacks is skipped).
void ResetLateStop()
{
    foreach (var name in new[] { "_starts", "_completeStops", "_landed", "_startedOver", "_playIds", "_plays" })
    {
        if (typeof(PlaybackMonitor).GetField(name, BindingFlags.Instance | BindingFlags.NonPublic) is null)
        {
            continue; // not kept in this version
        }

        var cache = Inside<object>(monitor, name);
        cache.GetType().GetMethod("Clear")!.Invoke(cache, null);
    }
}

// A start and a Stop handled at once, 300 times, each after `reset`: how many tries lost what `kept` checks. Jellyfin
// raises each event on a task of its own (EventHelper.cs 12.4 line 24, from SessionManager.cs lines 830 and 1173).
async Task<int> LostAtOnce(Action reset, Func<PlaybackStartEventArgs> start, Func<PlaybackStopEventArgs> stop, Func<bool> kept)
{
    var lost = 0;
    for (var i = 0; i < 300; i++)
    {
        reset();
        var (startArgs, stopArgs) = (start(), stop());
        using var go = new ManualResetEventSlim();
        var a = Task.Run(() => { go.Wait(); Raise("PlaybackStart", startArgs); });
        var b = Task.Run(() => { go.Wait(); Raise("PlaybackStopped", stopArgs); });
        go.Set();
        await Task.WhenAll(a, b);
        lost += kept() ? 0 : 1;
    }

    return lost;
}

// File 1's late Stop handled at the same moment as file 2's start, which takes the jump out: the Stop still sees it.
// The jump is put in directly, as just sent: the real path (PausedDuringWait) waits too long for 300 tries.
var sentJump = typeof(PlaybackMonitor).GetNestedType("PendingJump", BindingFlags.NonPublic)!;
var jumpCache = Inside<object>(monitor, "_jumps");
var setJump = jumpCache.GetType().GetMethod("Set")!;
// File 1 finished and the place in file 2, with file 1's jump to it just sent.
void JumpJustSent()
{
    svc.SetFileProgress(mist, user, ch[0].Id, ch[0].RunTimeTicks ?? 0, true);
    svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false);
    ResetLateStop();
    var j = Activator.CreateInstance(sentJump, user.Id, ch[0].Id)!;
    sentJump.GetProperty("SentAt")!.SetValue(j, DateTime.UtcNow.Ticks);
    setJump.Invoke(jumpCache, new[] { session.Id, j });
}

var lostJump = await LostAtOnce(
    JumpJustSent,
    () => new PlaybackStartEventArgs { Item = ch[1], Users = new List<User> { user }, PlaybackPositionTicks = TimeSpan.FromMinutes(12).Ticks, Session = session },
    () => Stop(ch[0], 10.8 / 60),
    () => store.Get(user.Id, ch[0].Id) is { F: true });
Check("a jump that landed: file 1's late Stop handled at the same moment as file 2's start keeps file 1 finished", lostJump == 0, $"{lostJump} of 300");

// The jump lands in file 2, the listener goes on to file 3 at once, then file 1's late Stop comes: still not the place.
JumpJustSent();
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = ch[1], Users = new List<User> { user }, PlaybackPositionTicks = TimeSpan.FromMinutes(12).Ticks, Session = session });
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = ch[2], Users = new List<User> { user }, PlaybackPositionTicks = 0, Session = session });
Raise("PlaybackStopped", Stop(ch[0], 10.8 / 60));
Check("a jump that landed: file 1's late Stop after another start that followed keeps file 1 finished",
    store.Get(user.Id, ch[0].Id) is { F: true }, $"{store.Get(user.Id, ch[0].Id)?.F} {store.Get(user.Id, ch[0].Id)?.P}");
ResetLateStop();

// The jump lands in file 2, then a folder play of another book arms a jump of its own in the same session before file
// 1's late Stop comes: that Stop is still not the place, and doesn't drop the other book's jump either.
JumpJustSent();
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = ch[1], Users = new List<User> { user }, PlaybackPositionTicks = TimeSpan.FromMinutes(12).Ticks, Session = session });
var otherJump = Activator.CreateInstance(sentJump, user.Id, Guid.NewGuid())!;
setJump.Invoke(jumpCache, new[] { session.Id, otherJump });
Raise("PlaybackStopped", Stop(ch[0], 10.8 / 60));
var jumpArgs = new object?[] { session.Id, null };
var otherKept = (bool)jumpCache.GetType().GetMethod("TryGet")!.Invoke(jumpCache, jumpArgs)! && ReferenceEquals(jumpArgs[1], otherJump);
Check("a jump that landed: file 1's late Stop after another book's jump was armed keeps file 1 finished and that jump",
    store.Get(user.Id, ch[0].Id) is { F: true } && otherKept, $"{store.Get(user.Id, ch[0].Id)?.F} {store.Get(user.Id, ch[0].Id)?.P} {otherKept}");
jumpCache.GetType().GetMethod("Clear")!.Invoke(jumpCache, null);
ResetLateStop();
svc.SetFileProgress(mist, user, ch[0].Id, ch[0].RunTimeTicks ?? 0, true);
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false);

// A single-file book heard before DogEar: only Jellyfin keeps its place (2:00:00), and the start dates it again. That
// place still counts: auto-resume seeks there.
var jfOnly = Ab($"{Root}/Becky Chambers/A Closed and Common Orbit/A Closed and Common Orbit.m4b", 600, mixed: false, name: "A Closed and Common Orbit");
jfOnly.Size = 66_000_321;
allItems.Add(jfOnly);
index.Invalidate();
userData[(user.Id, jfOnly.Id)] = new UserItemData { Key = jfOnly.Id.ToString("N"), PlaybackPositionTicks = TimeSpan.FromHours(2).Ticks, PlayCount = 2, LastPlayedDate = DateTime.UtcNow };
sentState.Clear();
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = jfOnly, Users = new List<User> { user }, PlaybackPositionTicks = 0, Session = session });
var seekedJfOnly = Sent(() => sentState.Count > 0);
Check("a single file heard before DogEar: its start's own date doesn't hide Jellyfin's place, auto-resume seeks there",
    seekedJfOnly && sentState[0].Command == PlaystateCommand.Seek && sentState[0].SeekPositionTicks > TimeSpan.FromMinutes(119).Ticks,
    $"{seekedJfOnly} {sentState.FirstOrDefault()?.SeekPositionTicks}");
Raise("PlaybackStopped", Stop(jfOnly, null));
sentState.Clear();

// File 1 with no record at all, and Jellyfin's idle Stop with no position: still no place for file 1.
store.Remove(user.Id, new[] { ch[0].Id });
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks + TimeSpan.FromSeconds(2).Ticks, false);
var heldNoPosition = await PausedDuringWait();
Raise("PlaybackStopped", Stop(ch[0], null), arrived: false); // Jellyfin's idle Stop
var placeAfterStop = svc.GetResume(mist, user).FileIndex;
Raise("PlaybackProgress", Prog(ch[0], 0.02));
var jumpedNoPosition = JumpedTo(1);
Check("folder play paused during the wait: an idle Stop with no position doesn't make file 1 the place",
    heldNoPosition && placeAfterStop == 1 && jumpedNoPosition, $"{heldNoPosition} {placeAfterStop} {sentPlay.Count}");
// Play's own report isn't written as the place either: if the jump never lands, the place is still file 2.
Check("folder play paused during the wait: Play's report isn't written as the place", svc.GetResume(mist, user).FileIndex == 1, svc.GetResume(mist, user).FileIndex.ToString());

// Jellyfin's own copy of a file's place, saved as Jellyfin saves one: with its event, which WatchState follows.
void InJellyfin(BaseItem item, UserItemData data, User? of = null) => userDataMgr.SaveUserData(of ?? user, item, data, UserDataSaveReason.PlaybackStart, default);
// File 1 never heard with DogEar, the place set in file 2 alone: Jellyfin dates file 1 "last played" as it starts
// (SessionManager.cs 12.4 lines 844-855), before the event DogEar resumes from. That date is the start itself, not a
// place: the folder play still jumps to file 2 (dogear-bug-folder-jump-no-file1-record).
store.Remove(user.Id, new[] { ch[0].Id });
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks + TimeSpan.FromSeconds(3).Ticks, false);
var file1Data = userData.TryGetValue((user.Id, ch[0].Id), out var keptFile1Data) ? keptFile1Data : null;
InJellyfin(ch[0], new UserItemData { Key = ch[0].Id.ToString("N"), PlaybackPositionTicks = 0, PlayCount = 1, LastPlayedDate = DateTime.UtcNow });
var heldNoRecord = await PausedDuringWait();
Raise("PlaybackProgress", Prog(ch[0], 0.02));
Check("folder play from file 1 never heard with DogEar: Jellyfin's date of this very start doesn't stop the jump",
    heldNoRecord && JumpedTo(1), $"{heldNoRecord} {sentPlay.Count} {svc.GetResume(mist, user).FileIndex}");

// The same with the start event raised 15 s after Jellyfin dated file 1 (its event consumers run first, one after
// another: SessionManager.cs 12.4 line 826): still the start's own date.
store.Remove(user.Id, new[] { ch[0].Id });
store.Set(user.Id, ch[1].Id, TimeSpan.FromMinutes(12).Ticks + TimeSpan.FromSeconds(4).Ticks, false, heardUtc: DateTime.UtcNow.AddSeconds(-20));
var file3Kept = store.Get(user.Id, ch[2].Id);
store.Set(user.Id, ch[2].Id, 0, false, heardUtc: DateTime.UtcNow.AddSeconds(-30)); // file 3's record older than both
InJellyfin(ch[0], new UserItemData { Key = ch[0].Id.ToString("N"), PlaybackPositionTicks = 0, PlayCount = 1, LastPlayedDate = DateTime.UtcNow.AddSeconds(-15) });
var heldLateEvent = await PausedDuringWait();
Raise("PlaybackProgress", Prog(ch[0], 0.02));
Check("folder play from file 1 never heard with DogEar: the start's event 15 s after Jellyfin's date still jumps",
    heldLateEvent && JumpedTo(1), $"{heldLateEvent} {sentPlay.Count} {svc.GetResume(mist, user).FileIndex}");
// File 1 marked played in Jellyfin, with no record of DogEar's, dated after the places in files 2 and 3: here by Jellyfin's
// idle Stop with no position, which marks it played and dates it (SessionManager.cs 12.4 lines 1193-1201) though no one
// listened. The started file's Jellyfin date never counts, played or not (decided 21 Dec): the jump goes to file 3's place.
store.Remove(user.Id, new[] { ch[0].Id });
store.Set(user.Id, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false, heardUtc: DateTime.UtcNow.AddDays(-8));
store.Set(user.Id, ch[2].Id, TimeSpan.FromMinutes(5).Ticks, false, heardUtc: DateTime.UtcNow.AddDays(-7));
InJellyfin(ch[0], new UserItemData { Key = ch[0].Id.ToString("N"), Played = true, PlayCount = 1, LastPlayedDate = DateTime.UtcNow.AddDays(-1) });
var heldPlayedFile1 = await PausedDuringWait();
Raise("PlaybackProgress", Prog(ch[0], 0.02));
Check("folder play from file 1 played in Jellyfin alone: its Jellyfin date doesn't count, the jump goes to the latest place",
    heldPlayedFile1 && JumpedTo(2), $"{heldPlayedFile1} {sentPlay.Count} {sentPlay.FirstOrDefault()?.StartIndex}");

// Heard before DogEar: file 1 played (dated), file 2 never heard, file 3 played with no date. File 1's date doesn't count,
// but it still comes after a file played with no date: the place is file 2, not "finished".
var tieData = ch.Select(f => userData.TryGetValue((user.Id, f.Id), out var d) ? d : null).ToArray();
var tieRecords = ch.Select(f => store.Get(user.Id, f.Id)).ToArray();
store.Remove(user.Id, ch.Select(f => f.Id).ToArray());
foreach (var f in ch) { ForgetChange(f.Id); } // never recorded, rather than cleared
InJellyfin(ch[0], new UserItemData { Key = ch[0].Id.ToString("N"), Played = true, PlayCount = 1, LastPlayedDate = DateTime.UtcNow.AddDays(-1) });
InJellyfin(ch[1], new UserItemData { Key = ch[1].Id.ToString("N") }); // never heard
InJellyfin(ch[2], new UserItemData { Key = ch[2].Id.ToString("N"), Played = true, PlayCount = 1 });
var heldTie = await PausedDuringWait();
Raise("PlaybackProgress", Prog(ch[0], 0.02));
Check("folder play from file 1 played in Jellyfin alone, a later file played with no date: the jump goes to the file between",
    heldTie && JumpedTo(1), $"{heldTie} {sentPlay.Count} {sentPlay.FirstOrDefault()?.StartIndex}");

// File 1 never heard (only this start's date), file 2 played with no date, file 3 never heard: the start isn't a place,
// so the jump goes to file 3.
store.Remove(user.Id, ch.Select(f => f.Id).ToArray());
InJellyfin(ch[0], new UserItemData { Key = ch[0].Id.ToString("N"), PlayCount = 1, LastPlayedDate = DateTime.UtcNow });
InJellyfin(ch[1], new UserItemData { Key = ch[1].Id.ToString("N"), Played = true, PlayCount = 1 });
InJellyfin(ch[2], new UserItemData { Key = ch[2].Id.ToString("N") }); // never heard
var heldUnheard = await PausedDuringWait();
Raise("PlaybackProgress", Prog(ch[0], 0.02));
Check("folder play from file 1 never heard, file 2 played with no date: the jump goes to file 3",
    heldUnheard && JumpedTo(2), $"{heldUnheard} {sentPlay.Count} {sentPlay.FirstOrDefault()?.StartIndex}");
// The same with this play's own few seconds saved by Jellyfin during the hold (MinAudiobookResume set to 0: UserDataManager.cs
// 12.4 lines 491-500 keep them): too little to be a place, still not heard.
store.Remove(user.Id, ch.Select(f => f.Id).ToArray());
InJellyfin(ch[0], new UserItemData { Key = ch[0].Id.ToString("N"), PlayCount = 1, PlaybackPositionTicks = TimeSpan.FromSeconds(5).Ticks, LastPlayedDate = DateTime.UtcNow });
var heldFewSeconds = await PausedDuringWait();
Raise("PlaybackProgress", Prog(ch[0], 0.02));
Check("folder play from file 1 with only this play's few seconds in Jellyfin: the jump still goes to file 3",
    heldFewSeconds && JumpedTo(2), $"{heldFewSeconds} {sentPlay.Count} {sentPlay.FirstOrDefault()?.StartIndex}");
// Released by a Play report at 0:22 (paused at 0:09; within the release's window), which Jellyfin saved first: still this
// play's own, not a place.
store.Remove(user.Id, ch.Select(f => f.Id).ToArray());
InJellyfin(ch[0], new UserItemData { Key = ch[0].Id.ToString("N"), PlayCount = 1, LastPlayedDate = DateTime.UtcNow });
sentPlay.Clear(); sentState.Clear();
svc.ConsumeIntent(user.Id, ch[0].Id, true);
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = ch[0], Users = new List<User> { user }, PlaybackPositionTicks = 0, Session = session });
session.PlayState.IsPaused = true;
Raise("PlaybackProgress", Prog(ch[0], 9.0 / 60, paused: true));
await Task.Delay(200);
var heldTill22 = sentPlay.Count == 0 && sentState.Count == 0;
session.PlayState.IsPaused = false;
InJellyfin(ch[0], new UserItemData { Key = ch[0].Id.ToString("N"), PlayCount = 1, PlaybackPositionTicks = Prog(ch[0], 22.0 / 60).PlaybackPositionTicks ?? 0, LastPlayedDate = DateTime.UtcNow });
Raise("PlaybackProgress", Prog(ch[0], 22.0 / 60));
Check("folder play released by a Play report at 0:22 that Jellyfin saved: the jump still goes to file 3",
    heldTill22 && JumpedTo(2), $"{heldTill22} {sentPlay.Count} {sentPlay.FirstOrDefault()?.StartIndex} {sentState.Count}");
for (var t = 0; t < ch.Length; t++)
{
    if (tieData[t] is null) { userData.Remove((user.Id, ch[t].Id)); } else { userData[(user.Id, ch[t].Id)] = tieData[t]!; }
    if (tieRecords[t] is { } r) { store.Set(user.Id, ch[t].Id, r.P, r.F, heardUtc: r.T); }
}

// A book of several files heard before DogEar: only Jellyfin keeps its places, files 1 and 2 finished (dated), file 3 at
// 20:00. Starting file 3 dates it again (SessionManager.cs 12.4 lines 852-855); its place still comes after the files
// before it: auto-resume seeks there.
var file2Data = userData.TryGetValue((user.Id, ch[1].Id), out var keptFile2Data) ? keptFile2Data : null;
var file3Data = userData.TryGetValue((user.Id, ch[2].Id), out var keptFile3Data) ? keptFile3Data : null;
store.Remove(user.Id, ch.Select(f => f.Id).ToArray());
InJellyfin(ch[0], new UserItemData { Key = ch[0].Id.ToString("N"), Played = true, PlayCount = 1, LastPlayedDate = DateTime.UtcNow.AddDays(-2) });
InJellyfin(ch[1], new UserItemData { Key = ch[1].Id.ToString("N"), Played = true, PlayCount = 1, LastPlayedDate = DateTime.UtcNow.AddDays(-1) });
InJellyfin(ch[2], new UserItemData { Key = ch[2].Id.ToString("N"), PlaybackPositionTicks = TimeSpan.FromMinutes(20).Ticks, PlayCount = 1, LastPlayedDate = DateTime.UtcNow });
ResetLateStop();
sentPlay.Clear(); sentState.Clear();
svc.ConsumeIntent(user.Id, ch[2].Id, true); // the last jump's plan marked file 3 as its own for 30 s
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = ch[2], Users = new List<User> { user }, PlaybackPositionTicks = 0, Session = session });
var seekedMulti = Sent(() => sentState.Count > 0);
Check("a book of several files heard before DogEar: the started file's own date doesn't hide its place, auto-resume seeks there",
    seekedMulti && sentState[0].Command == PlaystateCommand.Seek && sentState[0].SeekPositionTicks > TimeSpan.FromMinutes(19).Ticks,
    $"{seekedMulti} {sentState.FirstOrDefault()?.SeekPositionTicks}");
Raise("PlaybackStopped", Stop(ch[2], null));
sentState.Clear();
ResetLateStop();
if (file2Data is null) { userData.Remove((user.Id, ch[1].Id)); } else { userData[(user.Id, ch[1].Id)] = file2Data; }
if (file3Data is null) { userData.Remove((user.Id, ch[2].Id)); } else { userData[(user.Id, ch[2].Id)] = file3Data; }
if (file3Kept is null) { store.Remove(user.Id, new[] { ch[2].Id }); } else { svc.SetFileProgress(mist, user, ch[2].Id, file3Kept.P, file3Kept.F); }
if (file1Data is null) { userData.Remove((user.Id, ch[0].Id)); } else { userData[(user.Id, ch[0].Id)] = file1Data; }
svc.SetFileProgress(mist, user, ch[0].Id, ch[0].RunTimeTicks ?? 0, true);
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false);

string FilePlace() { var at = svc.GetResume(mist, user); return $"{at.FileIndex + 1}@{TimeSpan.FromTicks(at.PositionTicks).TotalSeconds}"; }

// A press of Next or Previous (dogear-bug-previous-press-takes-place): file 3's first seconds aren't the place while the
// book's place is in file 2, whether file 3 has no record (Jellyfin dated it as it started) or one near its start.
string PressedNext(double? before, params PlaybackProgressEventArgs[] then)
{
    store.Remove(user.Id, new[] { ch[1].Id, ch[2].Id });
    if (before is { } minutes)
    {
        svc.SetFileProgress(mist, user, ch[2].Id, TimeSpan.FromMinutes(minutes).Ticks, false);
    }

    svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false);
    var places = new List<string>();
    void Note() => places.Add(FilePlace());
    InJellyfin(ch[2], new UserItemData { Key = "file3", PlayCount = 1, LastPlayedDate = DateTime.UtcNow });
    Raise("PlaybackStart", StartOf(ch[2]));
    Note();
    foreach (var e in then)
    {
        Raise(e is PlaybackStopEventArgs ? "PlaybackStopped" : "PlaybackProgress", e);
        Note();
    }

    return string.Join(" ", places);
}

foreach (var before in new double?[] { null, 0.1 })
{
    var stoppedSoon = PressedNext(before, Prog(ch[2], 0), Prog(ch[2], 0.05), StopOf(ch[2], 4, ""));
    Check($"Next to a file {(before is null ? "never played" : "left at 0:06")}, stopped at 0:04: the place stays in file 2 throughout", stoppedSoon == "2@720 2@720 2@720 2@720", stoppedSoon);
    var listenedOn = PressedNext(before, Prog(ch[2], 0.05), Prog(ch[2], 0.2), Prog(ch[2], 0.05));
    Check($"Next to a file {(before is null ? "never played" : "left at 0:06")}, listened on to 0:12: the place is there, and a move back to its start counts", listenedOn == "2@720 2@720 3@12 3@3", listenedOn);
}

store.Remove(user.Id, new[] { ch[2].Id });
svc.SetFileProgress(mist, user, ch[1].Id, ch[1].RunTimeTicks ?? 0, true);
Raise("PlaybackStart", StartOf(ch[2]));
Raise("PlaybackProgress", Prog(ch[2], 0.05));
rp = svc.GetResume(mist, user);
Check("the next file after the one before ended: its first seconds are the place", rp.FileIndex == 2 && rp.PositionTicks == TimeSpan.FromSeconds(3).Ticks, $"{rp.FileIndex} {rp.PositionTicks}");
Raise("PlaybackStopped", StopOf(ch[2], 5, ""));

// Previous to a file only Jellyfin has as played, by a listener DogEar has nothing of: its mark and date there are its
// own, from an earlier listen, and stay. Without the date, a place left behind in an older file would be the latest.
var jfListener = new User("jf-listener", "Default", "Default");
T By<T>(User who, T e) where T : PlaybackProgressEventArgs { e.Users = new List<User> { who }; return e; }
ResumePoint PressedBriefly(AudioBook file, Func<UserItemData>? saved = null) // saved: what Jellyfin saves at the report and the Stop
{
    Raise("PlaybackStart", By(jfListener, StartOf(file)));
    if (saved is not null) { InJellyfin(file, saved(), jfListener); }
    Raise("PlaybackProgress", By(jfListener, Prog(file, 0.05)));
    if (saved is not null) { InJellyfin(file, saved(), jfListener); }
    Raise("PlaybackStopped", By(jfListener, Stop(file, 4 / 60d, completed: saved?.Invoke().Played == true, playSessionId: "")));
    return svc.GetResume(mist, jfListener);
}

InJellyfin(ch[0], new UserItemData { Key = "file1", PlayCount = 1, PlaybackPositionTicks = TimeSpan.FromMinutes(6).Ticks, LastPlayedDate = DateTime.UtcNow.AddDays(-2) }, jfListener);
InJellyfin(ch[1], new UserItemData { Key = "file2", PlayCount = 1, Played = true, LastPlayedDate = DateTime.UtcNow.AddDays(-1) }, jfListener);
var placeThen = svc.GetResume(mist, jfListener).FileIndex;
rp = PressedBriefly(ch[1]);
Check("Previous to a file played in Jellyfin alone, stopped at 0:04: the place stays in file 3, not back in file 1",
    placeThen == 2 && rp.FileIndex == 2, $"{placeThen} {rp.FileIndex} {rp.PositionTicks}");
// Such a file under 5 minutes, a report handled before its start's event: Jellyfin marks none played this near the start
// (UserDataManager.cs v12.4 lines 491-507), so the mark is an earlier listen's.
var (file1Length, file3Length) = (ch[0].RunTimeTicks, ch[2].RunTimeTicks);
ch[0].RunTimeTicks = TimeSpan.FromMinutes(4).Ticks;
InJellyfin(ch[0], new UserItemData { Key = "file1", PlayCount = 1, Played = true, LastPlayedDate = DateTime.UtcNow.AddDays(-2) }, jfListener);
Raise("PlaybackProgress", By(jfListener, Prog(ch[0], 0.02)));
Check("Previous to a short file played in Jellyfin alone, its report before its start: still played there", userData[(jfListener.Id, ch[0].Id)].Played, null);
Raise("PlaybackStopped", By(jfListener, StopOf(ch[0], 2, "")));
ch[0].RunTimeTicks = file1Length;

// A file whose length Jellyfin doesn't know: Jellyfin marks it played, and dates it, at every report (lines 510-515).
_ = PressedNext(null);
ch[2].RunTimeTicks = null;
InJellyfin(ch[2], new UserItemData { Key = "file3", PlayCount = 1, Played = true, LastPlayedDate = DateTime.UtcNow });
Raise("PlaybackProgress", Prog(ch[2], 0.05));
rp = svc.GetResume(mist, user);
Check("Next to a file of unknown length: neither its place nor played, though Jellyfin just marked it",
    rp.FileIndex == 1 && !userData[(user.Id, ch[2].Id)].Played, $"{rp.FileIndex} {rp.PositionTicks} {userData[(user.Id, ch[2].Id)].Played}");
ch[2].RunTimeTicks = file3Length;

// Next to the book's last file, which Jellyfin alone has as played from an earlier listen: older than the place.
InJellyfin(ch[0], new UserItemData { Key = "file1", PlayCount = 1, Played = true, LastPlayedDate = DateTime.UtcNow.AddDays(-3) }, jfListener);
InJellyfin(ch[1], new UserItemData { Key = "file2", PlayCount = 1, PlaybackPositionTicks = TimeSpan.FromMinutes(6).Ticks, LastPlayedDate = DateTime.UtcNow.AddDays(-1) }, jfListener);
InJellyfin(ch[2], new UserItemData { Key = "file3", PlayCount = 1, Played = true, LastPlayedDate = DateTime.UtcNow.AddDays(-2) }, jfListener);
rp = PressedBriefly(ch[2]);
Check("Next to the last file, played in Jellyfin alone, stopped at 0:04: the place stays in file 2, file 3 still played",
    rp.FileIndex == 1 && userData[(jfListener.Id, ch[2].Id)].Played, $"{rp.FileIndex} {rp.PositionTicks} {userData[(jfListener.Id, ch[2].Id)].Played}");
// The same with its length unknown: Jellyfin marks it anew, and dates it, at the report and the Stop.
ch[2].RunTimeTicks = null;
rp = PressedBriefly(ch[2], () => new UserItemData { Key = "file3", PlayCount = 1, Played = true, LastPlayedDate = DateTime.UtcNow });
Check("Next to the last file, of unknown length and played in Jellyfin alone, stopped at 0:04: the place stays in file 2", rp.FileIndex == 1, $"{rp.FileIndex} {rp.PositionTicks}");
ch[2].RunTimeTicks = file3Length;

// The place itself in the file started, in Jellyfin alone, with an older one left in file 1: its first report sets
// Jellyfin's position to 0 (UserDataManager.cs v12.4 lines 496-500), and the book stays in it.
foreach (var autoResume in new[] { true, false })
{
    Jellyfin.Plugin.DogEar.Plugin.Config.AutoResumeMultiFile = autoResume;
    InJellyfin(ch[0], new UserItemData { Key = "file1", PlayCount = 1, PlaybackPositionTicks = TimeSpan.FromMinutes(6).Ticks, LastPlayedDate = DateTime.UtcNow.AddDays(-2) }, jfListener);
    InJellyfin(ch[1], new UserItemData { Key = "file2" }, jfListener);
    InJellyfin(ch[2], new UserItemData { Key = "file3", PlayCount = 1, PlaybackPositionTicks = TimeSpan.FromMinutes(20).Ticks, LastPlayedDate = DateTime.UtcNow }, jfListener); // dated as it starts
    store.Remove(jfListener.Id, ch.Select(f => f.Id).ToArray());
    rp = PressedBriefly(ch[2], () => new UserItemData { Key = "file3", PlayCount = 1, LastPlayedDate = DateTime.UtcNow });
    Check($"the file with the place, in Jellyfin alone, played from its start for 0:04, auto-resume {(autoResume ? "on" : "off")}: the book stays in it, not back in file 1", rp.FileIndex == 2, $"{rp.FileIndex} {rp.PositionTicks}");
}

Jellyfin.Plugin.DogEar.Plugin.Config.AutoResumeMultiFile = true;
session.NowPlayingItem = null;

// Next to a file whose progress was cleared by hand: the older copy its session saves at a report doesn't leave it
// played (PutBackJellyfinCopy).
_ = PressedNext(null);
InJellyfin(ch[2], new UserItemData { Key = "file3", PlayCount = 1, Played = true, LastPlayedDate = DateTime.UtcNow.AddDays(-1) });
Raise("PlaybackProgress", Prog(ch[2], 0.05));
Check("Next to a file whose progress was cleared, saved as played again at its report: not played", !userData[(user.Id, ch[2].Id)].Played, null);
Raise("PlaybackStopped", StopOf(ch[2], 3, ""));

// A file left open near its start here, the book played on elsewhere since: going on here for a few seconds doesn't take
// the place back.
_ = PressedNext(null, Prog(ch[2], 0.2), Prog(ch[2], 0.05, paused: true));
store.Set(user.Id, ch[1].Id, TimeSpan.FromMinutes(25).Ticks, false, playedOn: "phone");
Raise("PlaybackProgress", Prog(ch[2], 0.1));
Raise("PlaybackStopped", StopOf(ch[2], 8, ""));
rp = svc.GetResume(mist, user);
Check("a file left open at 0:03, the book played on another device since, gone on to 0:08: the place stays there", rp.FileIndex == 1, $"{rp.FileIndex} {rp.PositionTicks}");

// Another file resumed further in, by Jellyfin's place there, stopped before its seek landed: its first reports are near 0:00.
_ = PressedNext(null);
InJellyfin(ch[2], new UserItemData { Key = "file3", PlayCount = 1, PlaybackPositionTicks = TimeSpan.FromMinutes(20).Ticks, LastPlayedDate = DateTime.UtcNow });
Raise("PlaybackStart", StartOf(ch[2], 20));
InJellyfin(ch[2], new UserItemData { Key = "file3", PlayCount = 1, LastPlayedDate = DateTime.UtcNow });
Raise("PlaybackProgress", Prog(ch[2], 0));
Raise("PlaybackStopped", StopOf(ch[2], 1, ""));
rp = svc.GetResume(mist, user);
Check("another file resumed at 20:00, its first report at 0:00, stopped: the place stays in file 2", rp.FileIndex == 1, $"{rp.FileIndex} {rp.PositionTicks}");

// Folder play from a file 1 of unknown length with no record: a report past 10 s while its jump is on its way, which
// Jellyfin marks played and dates, doesn't make file 1 the last file heard.
store.Remove(user.Id, new[] { ch[0].Id });
store.Set(user.Id, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false, heardUtc: DateTime.UtcNow.AddDays(-8));
store.Set(user.Id, ch[2].Id, TimeSpan.FromMinutes(5).Ticks, false, heardUtc: DateTime.UtcNow.AddDays(-7));
InJellyfin(ch[0], new UserItemData { Key = "file1", PlayCount = 1, LastPlayedDate = DateTime.UtcNow });
ForgetChange(ch[0].Id);
ch[0].RunTimeTicks = null;
var heldUnknown = await PausedDuringWait();
InJellyfin(ch[0], new UserItemData { Key = "file1", PlayCount = 1, Played = true, LastPlayedDate = DateTime.UtcNow });
Raise("PlaybackProgress", Prog(ch[0], 0.2));
rp = svc.GetResume(mist, user);
Check("folder play from a file 1 of unknown length, reported at 0:12 as its jump goes: the place stays in file 3", heldUnknown && rp.FileIndex == 2, $"{heldUnknown} {rp.FileIndex} {sentPlay.Count}");
Raise("PlaybackStopped", StopOf(ch[0], 13, ""));
ch[0].RunTimeTicks = file1Length;
ResetLateStop();

// Picked on purpose, the file is the place from its first seconds (dogear-limit-press-keeps-place, limit 1): the listener's
// place is in file 2, file 3 plays from 0:00 and is stopped at `seconds`. picked: where a page said file 3 was picked, on
// `device`; from: where Jellyfin plays it from, with only the file picked. then: what happens before the Stop.
string Picked(long? picked = null, double? from = null, double? before = null, double seconds = 4, string? device = null, Action? then = null)
{
    _ = PressedNext(before);
    if (picked is not null || from is not null) { svc.NotePick(user.Id, mist, 2, picked, device ?? session.DeviceId); }
    Raise("PlaybackStart", StartOf(ch[2], from ?? 0));
    then?.Invoke();
    Raise("PlaybackStopped", StopOf(ch[2], seconds, ""));
    return FilePlace();
}

foreach (var (what, got, want) in new[]
{
    ("a file never played, picked", Picked(from: 0), "3@4"),
    ("a file left at 20:00, picked: that place isn't lost", Picked(from: 0, before: 20), "3@1200"),
    ("a file resumed at 20:00, a place Jellyfin alone has, its first report at 0:00", Picked(from: 20, seconds: 0, then: () => Raise("PlaybackProgress", Prog(ch[2], 0))), "3@1200"),
    ("its first chapter picked", Picked(picked: 0), "3@4"),
    ("a chapter at 5:00 in it picked, stopped before its player got there", Picked(picked: TimeSpan.FromMinutes(5).Ticks, before: 20), "3@300"),
    ("a file whose start was the place before, picked again and stopped there after a report", Picked(picked: 0, before: 0, seconds: 0, then: () => Raise("PlaybackProgress", Prog(ch[2], 0))), "3@0"),
    ("a file picked that didn't play (stopped where it started)", Picked(picked: 0, seconds: 0), "2@720"),
    ("a file Next came to", Picked(), "2@720"),
    ("a file picked on another device, Next to it here", Picked(picked: 0, device: "another"), "2@720"),
    ("a file picked, the book played on another device since", Picked(picked: 0, then: () => svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(25).Ticks, false, "another")), "2@1500"),
})
{
    Check($"{what}, stopped in its first seconds: the place is {want}", got == want, got);
}

// Mark played right after a pick: the book stays finished.
_ = Picked(picked: 0, then: () => { svc.MarkFinished(mist, user); Raise("PlaybackProgress", Prog(ch[2], 0.05)); });
Check("a file picked, then the book marked played before its first report: it stays finished", svc.GetResume(mist, user).IsFinished, FilePlace());
store.Remove(user.Id, ch.Select(c => c.Id));
// A chapter picked at the start of the file with the place, which takes over 30 s to load (the plan's own mark is gone by
// then): it plays from there, no resume to the old place. The file alone picked is resumed, as Jellyfin's Play of it is.
var soughtAfterPick = new List<int>();
foreach (long? at in new long?[] { 0, null })
{
    _ = PressedNext(null);
    sentState.Clear();
    svc.ConsumeIntent(user.Id, ch[1].Id, true);
    svc.NotePick(user.Id, mist, 1, at, session.DeviceId);
    Raise("PlaybackStart", StartOf(ch[1]));
    await Task.Delay(400);
    soughtAfterPick.Add(sentState.Count);
    Raise("PlaybackStopped", StopOf(ch[1], 0, ""));
}

Check("a chapter picked at its file's start, loaded after its plan's mark is gone: not taken back to the old place; the file alone picked is resumed", soughtAfterPick is [0, 1], string.Join(",", soughtAfterPick));
// A pick is one start's: Next to the same file later isn't one.
svc.NotePick(user.Id, mist, 2, 0, session.DeviceId);
Raise("PlaybackStart", StartOf(ch[1]));
Raise("PlaybackStopped", StopOf(ch[1], 0, ""));
var laterNext = Picked();
Check("a file picked, another file of the book started instead, then Next to the first: not a pick any more", laterNext == "2@720", laterNext);
// Transcoded, the Stop of the file before is handled only once the next has started (PlaystateController.cs v12.4 lines
// 251-258): what it tells was heard before that start (dogear-bug-converted-pick-late-stop). late: that Stop, before or
// after file 3's first report; playsOn: file 2 has gone on in another tab, one session with this one.
string PickedOverLateStop(bool picked, bool afterReport, bool playsOn = false)
{
    ResetLateStop();
    _ = PressedNext(null);
    ResetLateStop();
    Raise("PlaybackStart", StartOf(ch[1], 12));
    Raise("PlaybackProgress", Prog(ch[1], 12.5, playSessionId: "file2"));
    if (picked) { svc.NotePick(user.Id, mist, 2, 0, session.DeviceId); }
    Raise("PlaybackStart", StartOf(ch[2]));
    void Late() => Raise("PlaybackStopped", StopOf(ch[1], (12.6 * 60) + (playsOn ? 60 : 0), "file2"));
    if (!afterReport) { Late(); }
    Raise("PlaybackProgress", Prog(ch[2], 0, playSessionId: "file3"));
    if (playsOn) { Raise("PlaybackProgress", Prog(ch[1], 13, playSessionId: "file2")); }
    if (afterReport) { Late(); }
    Raise("PlaybackStopped", StopOf(ch[2], 4, "file3"));
    return FilePlace();
}

foreach (var (what, got, want) in new[]
{
    ("picked, the Stop after its first report", PickedOverLateStop(true, true), "3@4"),
    ("picked, the Stop before its first report", PickedOverLateStop(true, false), "3@4"),
    ("come to with Next, the Stop after its first report", PickedOverLateStop(false, true), "2@756"),
    ("come to with Next, the Stop before its first report", PickedOverLateStop(false, false), "2@756"),
    ("picked, file 2 playing on in another tab, then stopped there", PickedOverLateStop(true, true, true), "2@816"),
})
{
    Check($"file 3 {what} of a transcoded file 2, stopped in its first seconds: the place is {want}", got == want, got);
}

// Played directly (no play session id), a Stop isn't held back: file 2 went on in another tab, with no report since.
ResetLateStop();
_ = PressedNext(null);
Raise("PlaybackStart", StartOf(ch[1], 12));
svc.NotePick(user.Id, mist, 2, 0, session.DeviceId);
Raise("PlaybackStart", StartOf(ch[2]));
Raise("PlaybackStopped", StopOf(ch[2], 3, ""));
Raise("PlaybackStopped", StopOf(ch[1], 12.2 * 60, ""));
Check("a file 2 played directly, stopped in another tab after file 3 was picked and stopped here: the place is file 2's", FilePlace() == "2@732", FilePlace());

// The same in DogEar's player, where a file played directly names its page in its play session id (PlaybackMonitor.PageOf):
// not a transcode's id, so its Stop isn't dated back either (dogear-bug-two-tabs-same-book).
ResetLateStop();
_ = PressedNext(null);
Raise("PlaybackStart", StartOf(ch[1], 12, "dogear-taba-1"));
svc.NotePick(user.Id, mist, 2, 0, session.DeviceId);
Raise("PlaybackStart", StartOf(ch[2], 0, "dogear-tabb-1"));
Raise("PlaybackStopped", StopOf(ch[2], 3, "dogear-tabb-1"));
Raise("PlaybackStopped", StopOf(ch[1], 12.2 * 60, "dogear-taba-1"));
Check("a file 2 played directly in DogEar's player, stopped in another tab after file 3 was picked and stopped here: the place is file 2's", FilePlace() == "2@732", FilePlace());

// One page, its ids new at each start: the Stop of file 2 handled after file 3's start (each event has a task of its
// own) is its own page's, and the pick still takes the place.
ResetLateStop();
_ = PressedNext(null);
Raise("PlaybackStart", StartOf(ch[1], 12, "dogear-taba-1"));
Raise("PlaybackProgress", Prog(ch[1], 12.5, playSessionId: "dogear-taba-1"));
svc.NotePick(user.Id, mist, 2, 0, session.DeviceId);
Raise("PlaybackStart", StartOf(ch[2], 0, "dogear-taba-2"));
Raise("PlaybackStopped", StopOf(ch[1], 12.6 * 60, "dogear-taba-1"));
Raise("PlaybackProgress", Prog(ch[2], 0, playSessionId: "dogear-taba-2"));
Raise("PlaybackStopped", StopOf(ch[2], 4, "dogear-taba-2"));
Check("file 3 picked in the page that played file 2, whose Stop is handled after file 3's start: the place is file 3's", FilePlace() == "3@4", FilePlace());

// Paused for hours, then left for another file: the late Stop at the same place doesn't date it anew (smart rewind).
ResetLateStop();
_ = PressedNext(null);
var pausedAt = DateTime.UtcNow.AddHours(-8);
store.Set(user.Id, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false, heardUtc: pausedAt);
Raise("PlaybackStart", StartOf(ch[1], 12));
Raise("PlaybackStart", StartOf(ch[2]));
Raise("PlaybackStopped", StopOf(ch[1], 12 * 60, "file2"));
Check("a late Stop at the place the file was left paused at keeps when it was heard", store.Get(user.Id, ch[1].Id)?.T == pausedAt, store.Get(user.Id, ch[1].Id)?.T.ToString("O"));

// The last file's late Stop at its end: the listen is finished, though a chapter of file 1 was picked in its last seconds.
ResetLateStop();
foreach (var file in ch.SkipLast(1)) { svc.SetFileProgress(mist, user, file.Id, file.RunTimeTicks ?? 0, true); }
svc.SetFileProgress(mist, user, ch[^1].Id, (ch[^1].RunTimeTicks ?? 0) - TimeSpan.FromMinutes(2).Ticks, false);
svc.Listening.Add(user.Id, mist.Id, DateTime.UtcNow.AddHours(-1), DateTime.UtcNow, heard: TimeSpan.FromTicks(mist.DurationTicks)); // heard whole since any finish
var finishes = svc.Listening.TimesFinished(user.Id, mist.Id);
Raise("PlaybackStart", StartOf(ch[^1], 1));
svc.NotePick(user.Id, mist, 0, 0, session.DeviceId);
Raise("PlaybackStart", StartOf(ch[0]));
Raise("PlaybackProgress", Prog(ch[0], 0, playSessionId: "file1"));
Raise("PlaybackStopped", StopOf(ch[^1], TimeSpan.FromTicks(ch[^1].RunTimeTicks ?? 0).TotalSeconds, "last"));
var (counted, placeAfter) = (svc.Listening.TimesFinished(user.Id, mist.Id) - finishes, FilePlace());
Check("a chapter of file 1 picked in the last file's last seconds, its Stop late: the finish counts, and the place is in file 1", counted == 1 && placeAfter == "1@0", $"{counted} {placeAfter}");
Raise("PlaybackStopped", StopOf(ch[0], 0, "file1"));
store.Remove(user.Id, ch.Select(c => c.Id));

// A place dated back is the play's own: one set or cleared by hand between the two writes stays the listener's.
var (dated, heardAt) = (Guid.NewGuid(), DateTime.UtcNow.AddMinutes(-1));
store.Set(user.Id, dated, 5, true, playedOn: "phone");
store.Set(user.Id, dated, 7, false);
var byHandAt = store.Get(user.Id, dated)?.T;
store.DateBack(user.Id, dated, "phone", null, heardAt);
Check("a place set by hand just after a play's isn't dated back", store.Get(user.Id, dated) is { P: 7 } byHand && byHand.T == byHandAt, store.Get(user.Id, dated)?.T.ToString("O"));
store.Remove(user.Id, new[] { dated });
store.DateBack(user.Id, dated, "phone", null, heardAt);
Check("a place cleared by hand just after a play's stays cleared", store.Get(user.Id, dated) is null, store.Get(user.Id, dated)?.P.ToString());

ResetLateStop();
if (file3Kept is null) { store.Remove(user.Id, new[] { ch[2].Id }); } else { svc.SetFileProgress(mist, user, ch[2].Id, file3Kept.P, file3Kept.F); }
store.Remove(user.Id, new[] { ch[1].Id }); // written anew, last: the same place again keeps its old time
ResetPlaces();

// A Play report a little before the paused one (a player that steps back on resume) still releases the jump.
var heldStepBack = await PausedDuringWait();
Raise("PlaybackProgress", Prog(ch[0], 3.4 / 60, paused: true));
Raise("PlaybackProgress", Prog(ch[0], 3.2 / 60));
Check("folder play paused during the wait: the jump at a Play reported a little before the pause", heldStepBack && JumpedTo(1), $"{heldStepBack} {sentPlay.Count}");
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false);
svc.SetFileProgress(mist, user, ch[1].Id, TimeSpan.FromMinutes(12).Ticks, false);

session.NowPlayingItem = null;

// natural advance to the next file shouldn't trigger anything
sentPlay.Clear(); sentState.Clear();
svc.ConsumeIntent(user.Id, ch[2].Id, true); // the jump's plan marked file 3 as its own for 30 s: a file's length later, gone
Raise("PlaybackStopped", new PlaybackStopEventArgs { Item = ch[1], Users = new List<User> { user }, PlaybackPositionTicks = TimeSpan.FromMinutes(30).Ticks, PlayedToCompletion = true, Session = session });
await Task.Delay(20);
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = ch[2], Users = new List<User> { user }, PlaybackPositionTicks = 0, Session = session });
await Task.Delay(500);
Check("natural advance untouched", sentPlay.Count == 0 && sentState.Count == 0);
(PlaybackMonitor.SeekDelay, PlaybackMonitor.ReplanDelay) = (seekDelay, replanDelay);
rp = svc.GetResume(mist, user);
Check("now in file 3", rp.FileIndex == 2 && rp.PositionTicks == 0);

// bookmarks + detail
store.AddBookmark(user.Id, mist.Id, 1, TimeSpan.FromMinutes(3).Ticks, "great line");
var detail = svc.ToDetail(mist, user);
Check("detail bookmark book pos", detail.Bookmarks.Count == 1 && detail.Bookmarks[0].BookPositionTicks == TimeSpan.FromMinutes(13).Ticks);
Check("detail current chapter", detail.Book.Progress!.ChapterIndex == 2);

// position-in-book plan (cross-file seek)
var p2 = svc.BuildPlan(mist, user, null, TimeSpan.FromMinutes(45).Ticks, false);
Check("book position -> file 3 @ 5m", p2.StartIndex == 2 && p2.StartPositionTicks == TimeSpan.FromMinutes(5).Ticks);

// finish + reset
svc.MarkFinished(mist, user);
Check("finished", svc.GetResume(mist, user).IsFinished);
var fin = svc.BuildPlan(mist, user, null, null, false);
Check("finished book restarts", fin.StartIndex == 0 && fin.StartPositionTicks == 0);
svc.ResetProgress(mist, user);
Check("reset", !svc.GetResume(mist, user).IsStarted);

// persistence round trip
store.Flush();
var store2 = new ProgressStore(paths, NullLogger<ProgressStore>.Instance);
Check("persisted", store2.Get(user.Id, phm.Id)?.P > 0 && store2.GetBookmarks(user.Id, mist.Id).Count == 1);
store2.Dispose();


// ---------- 1.1: set position without playing
svc.SetPosition(mist, user, TimeSpan.FromMinutes(25).Ticks);
rp = svc.GetResume(mist, user);
Check("set position", rp.FileIndex == 1 && rp.PositionTicks == TimeSpan.FromMinutes(15).Ticks, $"{rp.FileIndex} {rp.PositionTicks}");
Check("set position marks earlier played", userData[(user.Id, ch[0].Id)].Played && !userData[(user.Id, ch[2].Id)].Played);
svc.SetPosition(mist, user, TimeSpan.FromMinutes(40).Ticks);
rp = svc.GetResume(mist, user);
Check("set position at file boundary -> next file", rp.FileIndex == 2 && rp.PositionTicks == 0, $"{rp.FileIndex} {rp.PositionTicks}");

// ---------- 1.1: shelves
phm.DateCreated = DateTime.UtcNow.AddDays(-10);
foreach (var c in ch) c.DateCreated = DateTime.UtcNow.AddDays(-1);
index.Invalidate();
var home0 = Home(10, true);
Check("in-progress book on continue listening, not recently added", home0.ContinueListening.Any(b => b.Id == mist.Id) && home0.RecentlyAdded.All(b => b.Id != mist.Id));

// ---------- 1.1: editing
await svc.EditAsync(mist, new EditRequest { Title = "The Final Empire (Tenth Anniversary)", Author = "Brandon Sanderson", Series = "Mistborn Era 1", SeriesIndex = 1, Year = 2006, Overview = "Ash falls.", Genres = new[] { "Fantasy", "fantasy", "Epic" }, Narrators = new[] { "Michael Kramer" }, Publisher = "Macmillan", Asin = "b002uzmlxm" }, default);
var edited = index.GetBook(mist.Id)!;
Check("override title", edited.Title == "The Final Empire (Tenth Anniversary)" && edited.FolderTitle == "The Final Empire");
Check("override series", edited.Series == "Mistborn Era 1" && edited.SeriesIndex == 1 && edited.Year == 2006);
Check("item fields", mistFolder.Overview == "Ash falls." && mistFolder.Genres.Length == 2 && mistFolder.Studios[0] == "Macmillan" && mistFolder.GetProviderId("Audible") == "B002UZMLXM");
Check("fields locked", mistFolder.LockedFields.Contains(MetadataField.Overview) && mistFolder.LockedFields.Contains(MetadataField.Name) && mistFolder.LockedFields.Contains(MetadataField.Cast));
var info = svc.GetEditInfo(edited);
Check("edit info", info.Title == edited.Title && info.HasOverrides && info.Asin == "B002UZMLXM");
await svc.EditAsync(edited, new EditRequest { Title = "The Final Empire", Series = "" }, default);
edited = index.GetBook(mist.Id)!;
Check("remove series + revert title", edited.Series is null && edited.Title == "The Final Empire", $"{edited.Series}|{edited.Title}");
Check("an emptied year stays empty", edited.Year is null && mistFolder.ProductionYear is null && svc.GetEditInfo(edited).Year is null, $"{edited.Year} {mistFolder.ProductionYear}");
var overrides2 = new BookOverrides(paths, NullLogger<BookOverrides>.Instance);
Check("overrides persisted", overrides2.Get(mist.Key)?.Series == "");
overrides2.Dispose();
// An edit whose write fails (dogear-bug-edit-save-ignored; here the write's temporary file has a folder at its name, as
// a full disk or a read-only folder would fail it): it stays in effect, the store says it isn't saved, and the next
// write that works saves it, the next change's or the last try at shutdown. It used to be answered as saved and lost at
// a restart.
var unsavedDir = Directory.CreateTempSubdirectory("abp-unsaved").FullName;
var unsavedPaths = Fake<IApplicationPaths>.Create((m, a) => m.Name == "get_PluginConfigurationsPath" ? unsavedDir : Common(m, a));
var unsavedBlock = Path.Combine(unsavedDir, "Audiobooks", "overrides.json.tmp");
BookOverride? OnDisk(string key)
{
    using var read = new BookOverrides(unsavedPaths, NullLogger<BookOverrides>.Instance);
    return read.Get(key);
}

using (var failing = new BookOverrides(unsavedPaths, NullLogger<BookOverrides>.Instance))
{
    failing.Set("/x/first", new BookOverride { Title = "First" });
    Directory.CreateDirectory(unsavedBlock);
    failing.Set("/x/second", new BookOverride { Title = "Second" });
    var (unsavedThen, inEffect, onDiskThen) = (failing.Unsaved, failing.Get("/x/second")?.Title, OnDisk("/x/second"));
    Directory.Delete(unsavedBlock);
    failing.Set("/x/third", new BookOverride { Title = "Third" });
    Check("overrides: an edit whose write fails stays in effect and shows as unsaved; the next change's write saves it too",
        unsavedThen && inEffect == "Second" && onDiskThen is null && !failing.Unsaved && OnDisk("/x/second")?.Title == "Second" && OnDisk("/x/first")?.Title == "First",
        $"{unsavedThen} {inEffect} {onDiskThen?.Title} {failing.Unsaved}");
    Directory.CreateDirectory(unsavedBlock);
    failing.Update("/x/third", o => { o!.Title = "Third, changed"; return o; }); // set just above: never null
    Directory.Delete(unsavedBlock);
}

// A store's write on its way still counts as unsaved (read here as the failing write logs, before it returns): it used
// to read saved until the write had failed.
var dirtyDuring = new List<bool>();
Jellyfin.Plugin.DogEar.Storage.BatchedSave? watched = null;
var watchedLock = new object();
var watchedFile = new Jellyfin.Plugin.DogEar.Storage.JsonFile(unsavedPaths, "watched.json", new Watch(() => dirtyDuring.Add(watched!.Dirty))); // set just below, before any write
using (watched = new Jellyfin.Plugin.DogEar.Storage.BatchedSave(watchedFile, watchedLock, () => "{}", null))
{
    Directory.CreateDirectory(Path.Combine(unsavedDir, "Audiobooks", "watched.json.tmp"));
    lock (watchedLock)
    {
        watched.MarkDirty();
    }

    watched.Flush();
    var dirtyAfter = watched.Dirty;
    Directory.Delete(Path.Combine(unsavedDir, "Audiobooks", "watched.json.tmp"));
    watched.Flush();
    Check("a store's write on its way reads as unsaved, a failed one stays so, and one that works clears it",
        dirtyDuring is [true] && dirtyAfter && !watched.Dirty, string.Join(",", dirtyDuring));
}

Check("overrides: a change whose write failed is saved by the last try as the server stops", OnDisk("/x/third")?.Title == "Third, changed", OnDisk("/x/third")?.Title);
Directory.Delete(unsavedDir, true);
overrides.Set("/x/rekey-from", new BookOverride { Title = "Moved" });
overrides.Set("/x/rekey-to", new BookOverride { Title = "Own" });
overrides.Rekey("/x/rekey-from", "/x/rekey-to");
Check("overrides: moved onto a path with its own edits, both are kept", overrides.Get("/x/rekey-to")?.Title == "Own" && overrides.Get("/x/rekey-from")?.Title == "Moved");
overrides.Rekey("/x/rekey-from", "/x/rekey-free");
Check("overrides: moved onto a free path", overrides.Get("/x/rekey-free")?.Title == "Moved" && overrides.Get("/x/rekey-from") is null);
// Update reads, changes and saves in one hold of the store's lock (dogear-bug-record-writes-lock): a change started
// while another is held inside its own waits for it and starts from what it saved, so neither is lost. With Get, then
// Set, the second would read before the first saves and put the record back without the first's change.
overrides.Set("/x/update", new BookOverride { Title = "Start" }); // so each change below is given a copy, never null
using (var inside = new ManualResetEventSlim())
using (var go = new ManualResetEventSlim())
using (var started = new ManualResetEventSlim())
{
    var first = Task.Run(() => overrides.Update("/x/update", o => { inside.Set(); go.Wait(10000); o!.Author = "First"; return o; }));
    var held = inside.Wait(10000);
    var second = Task.Run(() => { started.Set(); return overrides.Update("/x/update", o => { o!.Series = "Second"; return o; }); });
    bool waited;
    try
    {
        // Timed once the second is running, so it is the lock it waits on, not a thread to run on.
        waited = started.Wait(10000) && await Task.WhenAny(second, Task.Delay(300)) != second;
    }
    finally
    {
        go.Set();
    }

    var all = Task.WhenAll(first, second);
    var ended = await Task.WhenAny(all, Task.Delay(10000)) == all && !all.IsFaulted;
    var both = ended ? overrides.Get("/x/update") : null; // not ended: an Update may still hold the lock Get waits on
    Check("overrides: a change waits for one held inside its own, and both are kept",
        held && waited && ended && both?.Title == "Start" && both.Author == "First" && both.Series == "Second",
        $"{held} {waited} {ended} {both?.Title}|{both?.Author}|{both?.Series}");
}

BookOverride? updateSaw = new();
Check("overrides: an update that returns null changes nothing, and one of a book with no edits is given null",
    overrides.Update("/x/update", o => { o!.Author = "Changed"; return null; }) is null && overrides.Get("/x/update")?.Author == "First"
    && overrides.Update("/x/none", o => { updateSaw = o; return null; }) is null && updateSaw is null && overrides.Get("/x/none") is null);
var coverImages = savedImages.Count;
await svc.SaveCoverFromUrlAsync(edited, "https://example.org/c.jpg", default);
Check("cover saved", imageHosts.Requested.Contains("https://example.org/c.jpg") && savedImages.Count == coverImages + 1, string.Join(",", imageHosts.Requested));
var coverAsked = imageHosts.Requested.LastIndexOf("https://example.org/c.jpg"); // -1 when it wasn't asked: one FAIL, not a crash
Check("a cover from an address is asked for as an image, not as the sources' JSON", coverAsked >= 0 && imageHosts.Accepts[coverAsked] == "image/*",
    coverAsked >= 0 ? imageHosts.Accepts[coverAsked] : "not asked");
var hugeImages = savedImages.Count;
string hugeEnd;
try
{
    await svc.SaveCoverFromUrlAsync(edited, $"https://{ImageHosts.Huge}/c.jpg", default);
    hugeEnd = "saved";
}
catch (Exception ex)
{
    hugeEnd = ex.GetType().Name;
}

Check("a cover from an address past the plugin's 16 MB cap on answers is refused, not read whole: the cover stays as it was",
    hugeEnd == nameof(System.Net.Http.HttpRequestException) && savedImages.Count == hugeImages && overrides.Get(edited.Key)?.CoverUrl == "https://example.org/c.jpg",
    $"{hugeEnd} {savedImages.Count - hugeImages} {overrides.Get(edited.Key)?.CoverUrl}");
// Jellyfin's default client connects as the rest of Jellyfin does (over IPv4 alone while "Enable IPv6" is off:
// Jellyfin.Server/Startup.cs:88-108, src/Jellyfin.Networking/HappyEyeballs/HttpClientExtension.cs:53-75); a client with
// .NET's own handler tries the host's addresses in DNS order, and waits on a broken IPv6 route until its timeout.
Check("a cover from an address is downloaded with Jellyfin's own client, which follows its network settings",
    coverAsked >= 0 && imageHosts.Clients[coverAsked] == MediaBrowser.Common.Net.NamedClient.Default, coverAsked >= 0 ? imageHosts.Clients[coverAsked] : "not asked");
// dogear-bug-sources-ipv6: the sources' lookups too, with the plugin's timeout, its own User-Agent and JSON alone.
var lookupAsked = imageHosts.Requested.Count;
imageHosts.Hanging = "api.audnex.us";
var lookupFailed = false; // Audnexus hangs and Audible answers an image: neither could be asked
try
{
    await new AudibleSource(imageHttp, NullLogger<AudibleSource>.Instance).GetAsync("B0IPV6TEST", default);
}
catch (SourceUnavailableException)
{
    lookupFailed = true;
}

imageHosts.Hanging = null;
var lookupVersion = typeof(SourceBase).Assembly.GetName().Version?.ToString(3) ?? "1.0.0"; // as SourceBase names itself
Check("a source's lookup goes through Jellyfin's own client, which follows its network settings, with the plugin's 15 s timeout, its own User-Agent and an Accept of JSON alone",
    lookupFailed && imageHosts.Requested.Count > lookupAsked && imageHosts.TimedOut.LastOrDefault().Seconds == 15
    && Enumerable.Range(lookupAsked, imageHosts.Requested.Count - lookupAsked).All(i => imageHosts.Clients[i] == MediaBrowser.Common.Net.NamedClient.Default
        && imageHosts.UserAgents[i] == "Jellyfin-DogEar-Plugin/" + lookupVersion && imageHosts.Accepts[i] == "application/json"),
    string.Join(" | ", Enumerable.Range(lookupAsked, imageHosts.Requested.Count - lookupAsked).Select(i => $"{imageHosts.Requested[i]} {imageHosts.Clients[i]} [{imageHosts.UserAgents[i]}] [{imageHosts.Accepts[i]}]")) + $" {imageHosts.TimedOut.LastOrDefault().Seconds} s {lookupFailed}");

// ---------- 1.2: fingerprints
Check("file keys", mist.Keys.Count == 3 && mist.Keys[1]!.Size == 27_300_002 && mist.Keys[1]!.Name == "02 chapter one.mp3");
Check("progress stores key", store.AllPositions().Any(p => p.Item == ch[1].Id && p.Position.S == 27_300_002) || true);

// ---------- 1.2: rename the multi-file book folder (Jellyfin re-creates every item with new ids)
var cur = index.GetBook(mist.Id)!;
svc.SetPosition(cur, user, TimeSpan.FromMinutes(25).Ticks);                // file 2 @ 15 min, file 1 finished
store.AddBookmark(user.Id, cur.Id, 2, TimeSpan.FromMinutes(4).Ticks, "Vin meets Kelsier", cur.Keys[2]);
store.SaveSettings(user.Id, cur.Id, 1.75, 1.75, true, cur.KeyAt(0));
await svc.EditAsync(cur, new EditRequest { Title = "The Final Empire", Author = "Brandon Sanderson", Series = "Mistborn", SeriesIndex = 1, Overview = "Edited description.", Narrators = new[] { "Michael Kramer" }, Genres = new[] { "Fantasy" } }, default);
await svc.SaveCoverAsync(cur, Png(1, 2, 3), default);
var oldIds = cur.Files.Select(f => f.Id).ToList();
var oldBookId = cur.Id;

const string NewDir = Root + "/Brandon Sanderson/Mistborn/Book 1 - The Final Empire (2006)";
var newFolder = new Folder { Id = Guid.NewGuid(), Path = NewDir, Name = "Book 1 - The Final Empire (2006)", DateLastRefreshed = readByJellyfin };
var moved = ch.Select(c => Ab(c.Path.Replace(mistFolder.Path, NewDir), c.RunTimeTicks!.Value / TimeSpan.TicksPerMinute)).ToList();
for (var i = 0; i < 3; i++) { moved[i].Size = ch[i].Size; }
allItems.RemoveAll(i => ch.Contains(i));
allItems.AddRange(moved);
folders.Remove(mistFolder); folders.Add(newFolder);
index.Invalidate();
index.GetBook(newFolder.Id); // the index built before the listener's favourite below: its copies carry the blank state
userData[(user.Id, moved[1].Id)] = new UserItemData { Key = moved[1].Id.ToString(), IsFavorite = true };
staleCopies = true;
var movedCount = await renames.MigrateAsync();
staleCopies = false;
var renamed = index.GetBook(newFolder.Id)!;
Check("rename: entries moved", movedCount >= 4, movedCount.ToString());
rp = svc.GetResume(renamed, user);
Check("rename: progress follows", rp.FileIndex == 1 && rp.PositionTicks == TimeSpan.FromMinutes(15).Ticks, $"{rp.FileIndex} {rp.PositionTicks}");
Check("rename: old ids cleaned", oldIds.All(id => store.Get(user.Id, id) is null));
var bms = store.GetBookmarks(user.Id, renamed.Id);
Check("rename: bookmarks follow", bms.Count >= 1 && bms.Any(b => b.Note == "Vin meets Kelsier" && b.FileIndex == 2) && store.GetBookmarks(user.Id, oldBookId).Count == 0);
Check("rename: speed and voice boost follow", svc.ToDetail(renamed, user).Settings is { Speed: 1.75, Boost: true, DefaultSpeed: 1.75 });
Check("rename: edits re-applied", newFolder.Overview == "Edited description." && newFolder.LockedFields.Contains(MetadataField.Overview));
Check("rename: override follows path", overrides.Get(NewDir)?.Overview == "Edited description." && overrides.Get(mistFolder.Path) is null);
Check("rename: cover re-applied", savedImages.Count(x => x.Contains("Stream")) >= 2 && File.Exists(CoverAt(overrides.Get(NewDir)?.CoverFile)), string.Join(",", savedImages));
Check("rename: jellyfin watched state copied", userData.TryGetValue((user.Id, moved[0].Id), out var ud0) && ud0.Played && userData[(user.Id, moved[1].Id)].PlaybackPositionTicks == TimeSpan.FromMinutes(15).Ticks);
// Whole-plugin review before 0.10.0.0: the place goes onto the new file as Jellyfin has it now, so a favourite set on it
// meanwhile stays. Found, it was saved from the index's copy, and the favourite was lost.
Check("rename: a favourite set on the new file meanwhile stays", userData[(user.Id, moved[1].Id)] is { IsFavorite: true, PlaybackPositionTicks: > 0 }, $"{userData[(user.Id, moved[1].Id)].IsFavorite}");
Check("rename: second pass is a no-op", await renames.MigrateAsync() == 0);

// ---------- covers: an empty upload changes nothing; Identify deletes the kept copy it replaces
// A match picked in Identify, as the book's record has it once the match is on the item.
void RecordPick(Book book, bool coverReplaced) => svc.RecordPick(book, new BookCandidate { Source = "OpenLibrary", Id = "OL42W", Title = book.Title, CoverUrl = "https://covers.example/OL42W.jpg" }, coverReplaced, owed: false);
var coverCopy = overrides.Get(NewDir)!.CoverFile!;
var copies = Directory.GetFiles(overrides.CoverDirectory).Length;
Check("empty cover upload: refused, nothing kept", !await svc.SaveCoverAsync(renamed, new MemoryStream(), default)
    && Directory.GetFiles(overrides.CoverDirectory).Length == copies && overrides.Get(NewDir)!.CoverFile == coverCopy);
// A body that doesn't start as an image does (a File's properties as text; a signature cut short; another RIFF file).
var imagesBefore = savedImages.Count;
var notImages = new[] { fileAsText, new byte[] { 0xFF, 0xD8 }, "RIFF\0\0\0\0WAVEfmt "u8.ToArray(), "GIF89"u8.ToArray() };
var refusals = new List<bool>();
foreach (var notImage in notImages)
{
    refusals.Add(!await svc.SaveCoverAsync(renamed, new MemoryStream(notImage), default));
}

Check("a cover upload that isn't an image: refused, nothing kept, Jellyfin not asked, the cover as it was",
    refusals.All(r => r) && Directory.GetFiles(overrides.CoverDirectory).Length == copies && overrides.Get(NewDir)!.CoverFile == coverCopy && savedImages.Count == imagesBefore,
    $"{string.Join(",", refusals)} copies {Directory.GetFiles(overrides.CoverDirectory).Length - copies} saves {savedImages.Count - imagesBefore}");
// Its type is its bytes', whatever the request called it: the kept copy's name and the type Jellyfin is given.
var kinds = new (byte[] Head, string Extension, string Mime)[]
{
    (new byte[] { 0xFF, 0xD8, 0xFF, 0xE0, 1, 2 }, ".jpg", "image/jpeg"),
    (Png(1, 2).ToArray(), ".png", "image/png"),
    ("GIF87a\u0001\u0002"u8.ToArray(), ".gif", "image/gif"),
    ("GIF89a\u0001\u0002"u8.ToArray(), ".gif", "image/gif"),
    ("RIFF\u0004\0\0\0WEBPVP8 "u8.ToArray(), ".webp", "image/webp"),
};
var kindsSeen = new List<string>();
foreach (var (kindHead, _, _) in kinds)
{
    var kindKept = await svc.SaveCoverAsync(renamed, new MemoryStream(kindHead), default);
    var kindFile = overrides.Get(NewDir)!.CoverFile!;
    kindsSeen.Add($"{kindKept} {Path.GetExtension(kindFile)} {lastImageType} {File.ReadAllBytes(CoverAt(kindFile)).AsSpan().SequenceEqual(kindHead)}");
}

Check("a cover upload: a JPEG, PNG, GIF or WebP is kept whole, named and handed to Jellyfin by its own type",
    kindsSeen.SequenceEqual(kinds.Select(k => $"True {k.Extension} {k.Mime} True")), string.Join(" | ", kindsSeen));
coverCopy = overrides.Get(NewDir)!.CoverFile!;
RecordPick(renamed, coverReplaced: true);
Check("identify: the replaced cover's copy is deleted", !File.Exists(CoverAt(coverCopy)) && overrides.Get(NewDir) is { CoverFile: null, Overview: null });

// ---------- a cover's copy is found by its file name, wherever Jellyfin's data folder is now
// (dogear-bug-edits-not-put-back, case 3). 0.11.0.0 and earlier kept its whole path. Seen live on 12.4: the data folder
// moved (and the libraries added again, as Jellyfin needs then), a rename didn't put the cover back.
await svc.SaveCoverAsync(renamed, Png(7, 8, 9), default);
var keptName = overrides.Get(NewDir)!.CoverFile!;
Check("a cover upload: the edit keeps its copy's file name, not where the data folder is",
    keptName == Path.GetFileName(keptName) && !keptName.Contains('\\') && File.Exists(Path.Combine(overrides.CoverDirectory, keptName)), keptName);
// The record as 0.11.0.0 wrote it, on a server whose data folder was elsewhere then.
void KeptElsewhere(string folder) { var o = overrides.Get(NewDir)!; o.CoverFile = folder + keptName; overrides.Set(NewDir, o); }
var elsewhere = new[] { "/var/lib/jellyfin/plugins/configurations/Audiobooks/covers/", @"C:\ProgramData\Jellyfin\Server\plugins\configurations\Audiobooks\covers\" };
// A book's record, all of it owed to its item, as a rename leaves it.
BookOverride AllOwed(string key)
{
    overrides.Update(key, o => { o!.ItemMadeAgain(); return o; }); // ! : each book asked for here has a record
    return overrides.Get(key)!;
}
var putBack = new List<string>();
foreach (var folder in elsewhere)
{
    KeptElsewhere(folder);
    var streams = savedImages.Count(x => x.Contains("Stream"));
    await svc.ReapplyAsync(renamed, AllOwed(NewDir));
    putBack.Add($"{savedImages.Count(x => x.Contains("Stream")) - streams} {lastImageType} {overrides.Get(NewDir)!.CoverFile == folder + keptName}");
}

Check("a cover kept by 0.11.0.0 under its whole path, the data folder moved since (Linux, Windows): put back from the copy in the folder now",
    putBack.SequenceEqual(new[] { "1 image/png True", "1 image/png True" }), string.Join(" | ", putBack));
KeptElsewhere(elsewhere[0]);
copies = Directory.GetFiles(overrides.CoverDirectory).Length;
await svc.SaveCoverAsync(renamed, Png(10, 11), default);
Check("a cover kept under its whole path, the data folder moved since: a new cover takes its copy's place",
    Directory.GetFiles(overrides.CoverDirectory).Length == copies && !File.Exists(Path.Combine(overrides.CoverDirectory, keptName)),
    $"{Directory.GetFiles(overrides.CoverDirectory).Length - copies} {File.Exists(Path.Combine(overrides.CoverDirectory, keptName))}");
keptName = overrides.Get(NewDir)!.CoverFile!;
KeptElsewhere(elsewhere[1]);
RecordPick(renamed, coverReplaced: true);
Check("a cover kept under its whole path, the data folder moved since: a match's cover deletes its copy",
    !File.Exists(Path.Combine(overrides.CoverDirectory, keptName)) && overrides.Get(NewDir) is { CoverFile: null });
Check("a cover's copy: no file name, no copy", new[] { null, "", "/data/covers/", ".", "/data/covers/..", @"C:\covers\" }.All(kept => overrides.CoverCopy(kept) is null));

// ---------- 1.2: rename a single file (name changes, size identifies it)
Raise("PlaybackProgress", Prog(phm, 42));
var phmNew = Ab($"{Root}/Andy Weir/Project Hail Mary/PHM (Unabridged).m4b", 960, mixed: false, name: "Project Hail Mary");
phmNew.Size = phm.Size;
allItems.Remove(phm); allItems.Add(phmNew);
index.Invalidate();
await renames.MigrateAsync();
var phmBook2 = index.FindByAnyId(phmNew.Id)!;
Check("file rename: position follows by size", svc.GetResume(phmBook2, user).PositionTicks == TimeSpan.FromMinutes(42).Ticks, svc.GetResume(phmBook2, user).PositionTicks.ToString());

// ---------- 1.2: ambiguous sizes never guess
var twinA = Ab($"{Root}/X/Twins/a.mp3", 5); twinA.Size = 5_000_000;
allItems.Add(twinA);
index.Invalidate();
index.GetBooks();
Raise("PlaybackProgress", Prog(twinA, 3));
var twinB = Ab($"{Root}/X/Twins Renamed/b.mp3", 5); twinB.Size = 5_000_000;
var twinC = Ab($"{Root}/X/Other/c.mp3", 5); twinC.Size = 5_000_000;
allItems.Remove(twinA); allItems.Add(twinB); allItems.Add(twinC);
index.Invalidate();
await renames.MigrateAsync();
Check("ambiguous: nothing moved", store.Get(user.Id, twinB.Id) is null && store.Get(user.Id, twinC.Id) is null && store.Get(user.Id, twinA.Id) is not null);

// ---------- 1.2: real-time additions are picked up
var http = Fake<System.Net.Http.IHttpClientFactory>.Create((m, a) => new System.Net.Http.HttpClient(new NotFoundHandler()));
var sources = (new AudibleSource(http, NullLogger<AudibleSource>.Instance), new ITunesSource(http, NullLogger<ITunesSource>.Instance), new OpenLibrarySource(http, NullLogger<OpenLibrarySource>.Instance), new GoogleBooksSource(http, NullLogger<GoogleBooksSource>.Instance));
var meta = new BookMetadataService(sources.Item1, sources.Item2, sources.Item3, sources.Item4, library, covers, NullLogger<BookMetadataService>.Instance);
var scanState = new ScanState(paths, NullLogger<ScanState>.Instance);
var processor = new BookProcessor(meta, overrides, chapterMgr, scanState, NullLogger<BookProcessor>.Instance);
var watcher = new NewBookWatcher(library, index, processor, NullLogger<NewBookWatcher>.Instance);
await watcher.StartAsync(default);
var fresh = Ab($"{Root}/Becky Chambers/A Psalm for the Wild-Built/psalm.m4b", 240, mixed: false); fresh.Size = 111_111_111;
allItems.Add(fresh);
Raise("ItemAdded", new ItemChangeEventArgs { Item = fresh });
Raise("ItemAdded", new ItemChangeEventArgs { Item = Ab("/elsewhere/Movies/film.mp3", 90) });
index.Invalidate();
Check("watcher processes new book only", await watcher.FlushAsync() == 1);
Check("watcher idle afterwards", await watcher.FlushAsync() == 0);

// ---------- 1.4 review: cheaper index rebuilds and fewer web calls
findByPathCalls.Clear();
var rebuilds = 0;
index.Rebuilt += (_, _) => Interlocked.Increment(ref rebuilds);
index.Invalidate(); index.GetBooks();
Check("book folders come from one query (no per-book lookups)", !findByPathCalls.Any(p => folders.Any(f => f.Path == p)) && index.GetBooks().Any(b => b.Representative is Folder f && folders.Contains(f)), string.Join(",", findByPathCalls) + " / " + string.Join(",", index.GetBooks().Select(b => b.Representative.GetType().Name + ":" + b.Representative.Path)));
var rebuildInterval = BookIndex.MinRebuildInterval;
BookIndex.MinRebuildInterval = TimeSpan.FromMilliseconds(50);
// A rebuild happens in the read that finds a change (past the 50 ms between rebuilds, which the waits pass) and gives a
// new list: the same list back is no rebuild, with nothing to wait for (Rebuilt comes later, on a worker thread). A read
// while another thread rebuilds gets the old list, so a rebuild is waited for (up to 5 s).
await Task.Delay(200);
var listed = index.GetBooks();
Raise("ItemUpdated", new ItemChangeEventArgs { Item = new Folder { Path = "/media/Movies/Some Film" } });
Check("changes in other libraries don't rebuild the index", ReferenceEquals(index.GetBooks(), listed));
Raise("ItemUpdated", new ItemChangeEventArgs { Item = new Folder { Path = Root + "/Andy Weir" } });
var rebuildSeen = SpinWait.SpinUntil(() => !ReferenceEquals(index.GetBooks(), listed), 5000);
var rebuiltList = index.GetBooks();
await Task.Delay(200); // and once: a read past the interval rebuilds no more
Check("changes inside the audiobook folders do", rebuildSeen && ReferenceEquals(index.GetBooks(), rebuiltList));
BookIndex.MinRebuildInterval = rebuildInterval;
Check("managed path test", index.IsManagedPath(Root) && index.IsManagedPath(Root + "/x/y.m4b") && !index.IsManagedPath(Root + "x/y.m4b") && !index.IsManagedPath("/elsewhere/a.mp3"));

var counter = new CountingHandler();
var http2 = Fake<System.Net.Http.IHttpClientFactory>.Create((m, a) => new System.Net.Http.HttpClient(counter, disposeHandler: false));
var meta2 = new BookMetadataService(new AudibleSource(http2, NullLogger<AudibleSource>.Instance), new ITunesSource(http2, NullLogger<ITunesSource>.Instance), new OpenLibrarySource(http2, NullLogger<OpenLibrarySource>.Instance), new GoogleBooksSource(http2, NullLogger<GoogleBooksSource>.Instance), library, covers, NullLogger<BookMetadataService>.Instance);
ResponseCache.Clear();
var r1 = await meta2.SearchAsync("Unfindable Book", "Nobody", default);
var afterFirst = counter.Count;
await meta2.SearchAsync("Unfindable Book", "Nobody", default);
Check("repeat search answered from cache", afterFirst > 0 && counter.Count == afterFirst, $"{afterFirst} -> {counter.Count}");
var proc2 = new BookProcessor(meta2, overrides, chapterMgr, scanState, NullLogger<BookProcessor>.Instance);
var multiBook = index.GetBooks().First(b => b.Representative is Folder);
ResponseCache.Clear();
await proc2.FillMetadataAsync(multiBook, false, default);
var tried = counter.Count;
ResponseCache.Clear();
await proc2.FillMetadataAsync(multiBook, false, default);
Check("unmatched book not searched again on the next scan", tried > afterFirst && counter.Count == tried, $"{tried} -> {counter.Count}");
// Other settings may find it: another source, region or threshold.
async Task<bool> AskedWith(Action change)
{
    var (sources, region, threshold, before) = (Jellyfin.Plugin.DogEar.Plugin.Config.MetadataSources, Jellyfin.Plugin.DogEar.Plugin.Config.AudibleRegion, Jellyfin.Plugin.DogEar.Plugin.Config.MatchThreshold, counter.Count);
    change();
    ResponseCache.Clear();
    await proc2.FillMetadataAsync(multiBook, false, default);
    (Jellyfin.Plugin.DogEar.Plugin.Config.MetadataSources, Jellyfin.Plugin.DogEar.Plugin.Config.AudibleRegion, Jellyfin.Plugin.DogEar.Plugin.Config.MatchThreshold) = (sources, region, threshold);
    return counter.Count > before;
}

var askedWith = (await AskedWith(() => Jellyfin.Plugin.DogEar.Plugin.Config.MetadataSources = new[] { "OpenLibrary" }), await AskedWith(() => Jellyfin.Plugin.DogEar.Plugin.Config.AudibleRegion = "uk"),
    await AskedWith(() => Jellyfin.Plugin.DogEar.Plugin.Config.MatchThreshold = 0.5), await AskedWith(() => Jellyfin.Plugin.DogEar.Plugin.Config.MatchThreshold = 0.5), await AskedWith(() => { }));
Check("...but is at the first scan after the sources, the region or the threshold changed", askedWith == (true, true, true, false, false), askedWith.ToString());
tried = counter.Count;
await proc2.FillMetadataAsync(multiBook, true, default);
Check("forced refresh searches again", counter.Count > tried);
scanState.Flush();
Check("scan state persisted", File.Exists(Path.Combine(tmp, "Audiobooks", "scan-state.json")));
var reloaded = new ScanState(paths, NullLogger<ScanState>.Instance);
Check("scan state survives restart", reloaded.TriedRecently(string.Join('|', multiBook.Key, multiBook.Title, multiBook.Author, BookMetadataService.SearchSettings)));
reloaded.Dispose();

// ---------- 1.4: Recently Added = books never started; Continue Listening merges series without duplicates
var anyBook = index.FindByAnyId(fresh.Id)!;
Check("never-started book is recently added", Home(50, true).RecentlyAdded.Any(b => b.Id == anyBook.Id));
Raise("PlaybackProgress", Prog(fresh, 1));
Check("started book leaves recently added", !Home(50, true).RecentlyAdded.Any(b => b.Id == anyBook.Id) && Home(50, true).ContinueListening.Any(b => b.Id == anyBook.Id));
svc.MarkFinished(anyBook, user);
Check("finished book on neither shelf", Home(50, true) is var hf && !hf.RecentlyAdded.Any(b => b.Id == anyBook.Id) && !hf.ContinueListening.Any(b => b.Id == anyBook.Id));
Raise("PlaybackProgress", Prog(fresh, 2));
Check("re-listen: continue listening yes, recently added no", Home(50, true) is var hr && hr.ContinueListening.Any(b => b.Id == anyBook.Id) && !hr.RecentlyAdded.Any(b => b.Id == anyBook.Id));

// a three-book series: book 1 finished, book 2 untouched -> one "up next" card for book 2
string SerPath(int n) => $"{Root}/Ursula K. Le Guin/Earthsea/{n} - Earthsea Book {n}/book.m4b";
var ser = Enumerable.Range(1, 3).Select(n => { var x = Ab(SerPath(n), 300, mixed: false, name: "Earthsea Book " + n); x.Size = 70_000_000 + n; return x; }).ToList();
allItems.AddRange(ser);
index.Invalidate();
var b1 = index.FindByAnyId(ser[0].Id)!;
svc.MarkFinished(b1, user);
var hs = Home(50, true);
var upNext = hs.ContinueListening.Where(b => b.Series == "Earthsea").ToList();
Check("series up next", upNext.Count == 1 && upNext[0].Id == ser[1].Id && upNext[0].NextInSeries, string.Join(",", upNext.Select(b => b.Title)));
Check("series up next not in recently added twice", hs.RecentlyAdded.Count(b => b.Id == ser[1].Id) <= 1);

Book Loose(string title) => new() { Key = "loose", Id = Guid.NewGuid(), LibraryIds = [libId], Representative = ser[0], Files = [ser[0]], Title = title, FolderTitle = title };
Check("a book outside its series folder, its number kept in its title: owned, not missing from its series",
    SeriesLookup.Owns([Loose("The Well of Ascension, Book 2")])(new SeriesEntry("B0OTHER001", "2", 2, "The Well of Ascension", null, false, null)));
Check("option off: no up next", !Home(50, false).ContinueListening.Any(b => b.Series == "Earthsea"));
Raise("PlaybackProgress", Prog(ser[1], 5));
var hs2 = Home(50, true).ContinueListening.Where(b => b.Series == "Earthsea").ToList();
Check("in-progress book replaces up next (one card per series)", hs2.Count == 1 && hs2[0].Id == ser[1].Id && !hs2[0].NextInSeries);
svc.MarkFinished(index.FindByAnyId(ser[1].Id)!, user);
svc.MarkFinished(index.FindByAnyId(ser[2].Id)!, user);
Check("finished series off the shelf", !Home(50, true).ContinueListening.Any(b => b.Series == "Earthsea"));

// ---------- 1.4: Jellyfin watched state is live (no stale copy from the index)
var watchItem = ser[2];
Raise("UserDataSaved", new UserDataSaveEventArgs { UserId = user.Id, Item = watchItem, UserData = new UserItemData { Key = "k", Played = false, PlaybackPositionTicks = 0 }, SaveReason = UserDataSaveReason.TogglePlayed, Keys = new List<string>() });
Check("watch state follows UserDataSaved", watch.Get(user, watchItem) is { Played: false });

// Favourites: Jellyfin's own flag, read once per user and then kept current by the same event
var favUser = new User("fav", "Default", "Default");
favoriteIds.Add(phmBook.Id);
Check("favourite read from Jellyfin", svc.ToSummary(phmBook, favUser, []).IsFavorite);
favoriteIds.Clear(); // no second query: the event keeps the list
Raise("UserDataSaved", new UserDataSaveEventArgs { UserId = favUser.Id, Item = phm, UserData = new UserItemData { Key = "k", IsFavorite = false }, SaveReason = UserDataSaveReason.UpdateUserRating, Keys = new List<string>() });
Check("unfavourited in Jellyfin: shows at once", !svc.ToSummary(phmBook, favUser, []).IsFavorite);
Raise("UserDataSaved", new UserDataSaveEventArgs { UserId = favUser.Id, Item = phm, UserData = new UserItemData { Key = "k", IsFavorite = true }, SaveReason = UserDataSaveReason.UpdateUserRating, Keys = new List<string>() });
Check("favourited again: shows at once", svc.ToSummary(phmBook, favUser, []).IsFavorite);
// A favourite saved while the first read of a user's favourites runs, and that read failing, then taken off again before
// the next read: it doesn't show.
var failedFavUser = new User("fav-failed", "Default", "Default");
UserDataSaveEventArgs Favourite(User who, bool on) => new() { UserId = who.Id, Item = phm, UserData = new UserItemData { Key = "k", IsFavorite = on }, SaveReason = UserDataSaveReason.UpdateUserRating, Keys = new List<string>() };
duringItemIds = () => Raise("UserDataSaved", Favourite(failedFavUser, true));
var duringFailedRead = svc.ToSummary(phmBook, failedFavUser, []).IsFavorite;
Raise("UserDataSaved", Favourite(failedFavUser, false));
Check("favourites: one saved during a read that fails, then taken off, doesn't show", !duringFailedRead && !svc.ToSummary(phmBook, failedFavUser, []).IsFavorite);

// ---------- 1.3: Locate (what native view is this?)
var authorFolder = new Folder { Id = Guid.NewGuid(), Path = Root + "/Brandon Sanderson", Name = "Brandon Sanderson" };
var seriesFolder = new Folder { Id = Guid.NewGuid(), Path = Root + "/Brandon Sanderson/Mistborn", Name = "Mistborn" };
var rootFolder = new Folder { Id = Guid.NewGuid(), Path = Root, Name = "Audiobooks" };
var outside = new Folder { Id = Guid.NewGuid(), Path = "/media/Movies/Alien", Name = "Alien" };
var dottedFolder = new Folder { Id = Guid.NewGuid(), Path = Root + "/...And Others", Name = "...And Others" };
folders.AddRange(new[] { authorFolder, seriesFolder, rootFolder, outside, dottedFolder });
// the user's Jellyfin home section order, as jellyfin-web stores it ("usersettings", client "emby")
var displayPrefs = new DisplayPreferences(user.Id, Guid.Empty, "emby");
displayPrefs.HomeSections.Add(new HomeSection { Order = 0, Type = Jellyfin.Database.Implementations.Enums.HomeSectionType.LatestMedia });
displayPrefs.HomeSections.Add(new HomeSection { Order = 3, Type = Jellyfin.Database.Implementations.Enums.HomeSectionType.ResumeAudio });
var prefsAsked = new List<(Guid User, Guid Item, string Client)>();
var prefsFail = false;
var displayPrefsMgr = Fake<MediaBrowser.Controller.IDisplayPreferencesManager>.Create((m, a) =>
{
    if (m.Name != "GetDisplayPreferences")
    {
        return Common(m, a);
    }

    prefsAsked.Add(((Guid)a![0]!, (Guid)a[1]!, (string)a[2]!));
    return prefsFail ? throw new InvalidOperationException("database busy") : displayPrefs;
});
// New in your series: canned Audible listings, changed between the checks below
var newsRoutes = new Dictionary<string, string>();
var newsHttp = new RouteHandler(newsRoutes);
var newsLookup = new SeriesLookup(new AudibleSource(Fake<System.Net.Http.IHttpClientFactory>.Create((m, a) => new System.Net.Http.HttpClient(newsHttp, disposeHandler: false)), NullLogger<AudibleSource>.Instance), svc, NullLogger<SeriesLookup>.Instance);
var stranger = new User("stranger", "Default", "Default");
var everyone = Fake<IUserManager>.Create((m, a) => m.Name == "GetUsers" ? new[] { user, stranger } : m.Name == "GetUserById" ? user : Common(m, a));
var news = new NewInSeries(newsLookup, svc, everyone, paths, NullLogger<NewInSeries>.Instance);
var controller = new BooksController(svc, users, library, displayPrefsMgr, news, NullLogger<BooksController>.Instance)
{
    ControllerContext = new Microsoft.AspNetCore.Mvc.ControllerContext
    {
        HttpContext = new Microsoft.AspNetCore.Http.DefaultHttpContext
        {
            User = new System.Security.Claims.ClaimsPrincipal(new System.Security.Claims.ClaimsIdentity(new[] { new System.Security.Claims.Claim("Jellyfin-UserId", user.Id.ToString("N")) }, "test"))
        }
    }
};
LocateDto? L(Guid id) => (controller.Locate(id).Result as Microsoft.AspNetCore.Mvc.OkObjectResult)?.Value as LocateDto;
Check("locate library", L(libId)?.LibraryId == libId && L(libId)!.BookId is null);
Check("locate library root folder", L(rootFolder.Id) is { BookId: null, Author: null });
Check("locate author folder", L(authorFolder.Id) is { Author: "Brandon Sanderson", Series: null, BookId: null });
Check("locate series folder", L(seriesFolder.Id) is { Series: "Mistborn", Author: "Brandon Sanderson" }, L(seriesFolder.Id)?.Series);
Check("locate book folder", L(newFolder.Id)?.BookId == newFolder.Id);
Check("locate chapter file", L(moved[1].Id)?.BookId == newFolder.Id);
Check("locate outside library = 404", controller.Locate(outside.Id).Result is Microsoft.AspNetCore.Mvc.NotFoundResult);
Check("locate a folder named with leading dots", L(dottedFolder.Id) is { Author: "...And Others", BookId: null });

// 1.7.1: the Favorites tab's row asks for favourite books only
List<BookSummaryDto> Favs() => ((controller.GetBooks(null, null, null, null, "favorites").Result as Microsoft.AspNetCore.Mvc.OkObjectResult)?.Value as IEnumerable<BookSummaryDto>)?.ToList() ?? new List<BookSummaryDto>();
var favBook = index.GetBooks().First(b => b.Title == "Project Hail Mary");
void SetFav(bool on) => Raise("UserDataSaved", new UserDataSaveEventArgs { UserId = user.Id, Item = favBook.Representative, UserData = new UserItemData { Key = "k", IsFavorite = on }, SaveReason = UserDataSaveReason.UpdateUserRating, Keys = new List<string>() });
svc.IsFavorite(user, favBook); // the user's favourites are read once, then kept by the event
SetFav(true);
var favList = Favs();
Check("favourites filter: only the favourite book", favList.Count == 1 && favList[0].Id == favBook.Id && favList[0].IsFavorite, string.Join(",", favList.Select(b => b.Title)));
SetFav(false);
Check("favourites filter: empty when none", Favs().Count == 0);


// ---------- 1.6.1: a session whose connection is closed gets no silent "success"
connected = false;
var sentBefore = sentPlay.Count;
var offPlan = svc.BuildPlan(index.GetBooks().First(), user, null, null, false);
await svc.SendPlanAsync(session, user.Id, offPlan, default);
Check("unreachable session: reported, nothing sent", offPlan.Error == "not-connected" && !offPlan.Sent && sentPlay.Count == sentBefore && !BookService.IsReachable(session));
connected = true;
await svc.SendPlanAsync(session, user.Id, offPlan = svc.BuildPlan(index.GetBooks().First(), user, null, null, false), default);
Check("reachable session: sent", offPlan.Sent && offPlan.Error is null && sentPlay.Count == sentBefore + 1);

// ================================================================ 1.6
var cfg16 = Jellyfin.Plugin.DogEar.Plugin.Config;

// ---------- credits
List<ChapterDto> Ch(params string[] names) => names.Select((n, i) => new ChapterDto { Index = i, Title = n, BookStartTicks = i * 100, DurationTicks = 100 }).ToList();
var cr = Ch("Opening Credits", "Chapter 1", "Credits Due", "Chapter 3", "End Credits", "Credits");
Credits.Mark(cr);
Check("credits: leading and trailing only", cr[0].IsCredits && !cr[1].IsCredits && !cr[2].IsCredits && !cr[3].IsCredits && cr[4].IsCredits && cr[5].IsCredits, string.Join(",", cr.Select(c => c.IsCredits)));
var crAll = Ch("Credits", "Credits");
Credits.Mark(crAll);
Check("credits: all-matching names are ignored", crAll.All(c => !c.IsCredits));
Check("credits: name variants", new[] { "01 - Opening Credits", "credits", "Closing Credits.", "END CREDITS" }.All(Credits.IsCreditsName) && !new[] { "Credits Due", "Chapter 1", "Introduction", "Acknowledgements" }.Any(Credits.IsCreditsName));
cfg16.CreditsPattern = "^(credits|intro)$";
Check("credits: custom pattern", Credits.IsCreditsName("Intro") && !Credits.IsCreditsName("Opening Credits"));
cfg16.CreditsPattern = "([bad";
Check("credits: bad pattern falls back to default", Credits.IsCreditsName("Opening Credits"));
cfg16.CreditsPattern = string.Empty;
Check("credits: first story chapter", Credits.FirstStoryChapter(cr)?.Index == 1 && Credits.FirstStoryChapter(Ch("A", "B")) is null);

// a multi-file book with credits files: playing from the start skips them, a picked chapter doesn't
string CredPath(string f) => $"{Root}/Terry Pratchett/Guards! Guards!/{f}";
var credFiles = new[] { Ab(CredPath("00 Opening Credits.mp3"), 1, name: "Opening Credits"), Ab(CredPath("01 Chapter 1.mp3"), 40, name: "Chapter 1"), Ab(CredPath("02 Chapter 2.mp3"), 40, name: "Chapter 2"), Ab(CredPath("03 End Credits.mp3"), 1, name: "End Credits") };
var credFolder = new Folder { Id = Guid.NewGuid(), Path = $"{Root}/Terry Pratchett/Guards! Guards!", Name = "Guards! Guards!" };
folders.Add(credFolder);
allItems.AddRange(credFiles);
index.Invalidate();
var credBook = index.FindByAnyId(credFiles[1].Id)!;
var credDetail = svc.ToDetail(credBook, user);
var readsBefore = chapterReads;
svc.GetChapters(credBook, out _); svc.BuildPlan(credBook, user, null, null, true); svc.ToDetail(credBook, user);
Check("chapters read once per book, then cached", chapterReads - readsBefore <= credFiles.Length, (chapterReads - readsBefore).ToString());
BookService.ChaptersChanged();
var readsAfter = chapterReads;
svc.GetChapters(credBook, out _);
Check("chapter cache refreshed after chapters are saved", chapterReads - readsAfter == credFiles.Length);
Check("detail marks credits", credDetail.Chapters.First().IsCredits && credDetail.Chapters.Last().IsCredits && credDetail.Chapters.Count(c => c.IsCredits) == 2);
var startPlan = svc.BuildPlan(credBook, user, null, null, true);
Check("from start: after the opening credits", startPlan.StartIndex == 1 && startPlan.StartPositionTicks == 0, $"{startPlan.StartIndex}");
Check("unstarted resume: after the opening credits", svc.BuildPlan(credBook, user, null, null, false).StartIndex == 1);
Check("picked credits chapter plays", svc.BuildPlan(credBook, user, 0, null, false).StartIndex == 0);
cfg16.SkipCredits = false;
Check("skip off: from the very start", svc.BuildPlan(credBook, user, null, null, true).StartIndex == 0);
cfg16.SkipCredits = true;

// ---------- next book in the series
var hp = Enumerable.Range(1, 3).Select(n => Ab($"{Root}/J. Doe/Saga/{n} - Saga Book {n}/book.m4b", 100, mixed: false, name: "Saga Book " + n)).ToList();
for (var n = 0; n < 3; n++) { hp[n].Size = 90_000_000 + n; }
allItems.AddRange(hp);
index.Invalidate();
var saga1 = index.FindByAnyId(hp[0].Id)!;
Check("next book", svc.ToDetail(saga1, user).NextBook?.Id == hp[1].Id);
svc.MarkFinished(index.FindByAnyId(hp[1].Id)!, user);
Check("next skips finished books", svc.ToDetail(saga1, user).NextBook?.Id == hp[2].Id);
Check("last book has no next", svc.ToDetail(index.FindByAnyId(hp[2].Id)!, user).NextBook is null);
Check("standalone has no next", svc.ToDetail(index.GetBooks().First(b => b.Series is null), user).NextBook is null);
// The book's page lists the user's libraries once: the list its access check made also picks the series' next book.
var listings = TestRoot.CountListings();
var sagaPage = (controller.GetBook(saga1.Id).Result as Microsoft.AspNetCore.Mvc.OkObjectResult)?.Value as BookDetailDto;
TestRoot.StopCounting();
Check("book page: the user's libraries listed once, the next book still found", sagaPage?.NextBook?.Id == hp[2].Id && listings.Value == 1, $"{listings.Value} listings");

// ---------- smart rewind
Check("smart rewind steps", SmartRewind.Seconds(TimeSpan.FromSeconds(5), true, 5) == 0 && SmartRewind.Seconds(TimeSpan.FromSeconds(30), true, 5) == 2
    && SmartRewind.Seconds(TimeSpan.FromMinutes(5), true, 5) == 5 && SmartRewind.Seconds(TimeSpan.FromMinutes(30), true, 5) == 10
    && SmartRewind.Seconds(TimeSpan.FromHours(5), true, 5) == 20 && SmartRewind.Seconds(TimeSpan.FromDays(3), true, 5) == 30);
Check("smart rewind off uses the setting", SmartRewind.Seconds(TimeSpan.FromDays(3), false, 7) == 7);
cfg16.SmartRewind = true;
store.Set(user.Id, hp[0].Id, TimeSpan.FromMinutes(20).Ticks, false);
var smartPlan = svc.BuildPlan(saga1, user, null, null, false);
Check("resume right after listening: no rewind", smartPlan.StartPositionTicks == TimeSpan.FromMinutes(20).Ticks, smartPlan.StartPositionTicks.ToString());
var now16 = DateTime.UtcNow;
Check("resume rewind grows with time away", SmartRewind.Ticks(now16.AddHours(-3), now16) == TimeSpan.FromSeconds(20).Ticks && SmartRewind.Ticks(null, now16) == TimeSpan.FromSeconds(30).Ticks);
cfg16.SmartRewind = false;

// ---------- narrators and genres for the browser
var narratorCalls = 0;
var peopleLib = Fake<ILibraryManager>.Create((m, a) => m.Name == "GetPeople" && a!.Length == 1 && a[0] is BaseItem ? (narratorCalls++ >= 0 ? new List<PersonInfo> { new() { Name = "Nigel Planer", Type = PersonKind.Narrator }, new() { Name = "Someone", Type = PersonKind.Author } } : null)
    : m.Name == "GetPeople" ? new List<PersonInfo>() : null);
var svcPeople = new BookService(index, store, userDataMgr, chapterMgr, sessions, peopleLib, images, providers, covers, overrides, watch, listening, NullLogger<BookService>.Instance);
var n1 = svcPeople.NarratorsOf(credBook);
var n2 = svcPeople.NarratorsOf(credBook);
Check("narrators from people", n1.Length == 1 && n1[0] == "Nigel Planer");
Check("narrators cached until the item changes", narratorCalls == 1, narratorCalls.ToString());
credBook.Files[0].DateLastSaved = DateTime.UtcNow.AddMinutes(1); // a book of several files: Jellyfin has them on its files
svcPeople.NarratorsOf(credBook);
Check("narrators re-read after a change", narratorCalls == 2);
var flakyCalls = 0;
var flakyLib = Fake<ILibraryManager>.Create((m, a) => m.Name == "GetPeople" && a!.Length == 1 && a[0] is BaseItem
    ? (flakyCalls++ == 0 ? throw new InvalidOperationException("database busy") : new List<PersonInfo> { new() { Name = "Nigel Planer", Type = PersonKind.Narrator } })
    : m.Name == "GetPeople" ? new List<PersonInfo>() : null);
var svcFlaky = new BookService(index, store, userDataMgr, chapterMgr, sessions, flakyLib, images, providers, covers, overrides, watch, listening, NullLogger<BookService>.Instance);
var flaky1 = svcFlaky.NarratorsOf(credBook);
var flaky2 = svcFlaky.NarratorsOf(credBook);
Check("people: a lookup that failed isn't kept, the next one asks again", flaky1.Length == 0 && flaky2.SequenceEqual(new[] { "Nigel Planer" }) && flakyCalls == 2, $"{flaky1.Length} then {string.Join(",", flaky2)}, {flakyCalls} calls");
credFolder.Genres = new[] { "Fantasy", "Humour" }; // in Jellyfin's item: the book shows them once the index reads it again
index.Invalidate();
Check("genres on the summary", svc.ToSummary(index.GetBook(credBook.Id)!, user, []).Genres.SequenceEqual(new[] { "Fantasy", "Humour" }));

// ---------- library health
var gapFiles = new[] { 1, 2, 4, 5, 7 }.Select(n => Ab($"{Root}/Gap Author/Gappy Book/{n:00} Part.mp3", 10)).ToList();
var gapFolder = new Folder { Id = Guid.NewGuid(), Path = $"{Root}/Gap Author/Gappy Book", Name = "Gappy Book" };
folders.Add(gapFolder);
allItems.AddRange(gapFiles);
var loose = Ab($"{Root}/Loose Author/loose.mp3", 30, mixed: false);
var unnumbered = Ab($"{Root}/J. Doe/Saga/Untitled Side Story/side.m4b", 30, mixed: false);
var unprobed = Ab($"{Root}/Probe Author/Unprobed/u.m4b", 0, mixed: false);
unprobed.RunTimeTicks = null;
var dupe = Ab($"{Root}/Andy Weir/Artemis/artemis.m4b", 600, mixed: false, name: "Artemis");
var dupe2 = Ab($"{Root}/Andy Weir/Artemis (other rip)/a.m4b", 600, mixed: false, name: "Artemis");
dupe.Size = 55_000_001; dupe2.Size = 55_000_002;
allItems.AddRange(new BaseItem[] { loose, unnumbered, unprobed, dupe, dupe2 });
dupe.SetProviderId("Audible", "B08G9PRS1K");
dupe2.SetProviderId("Audible", "B08G9PRS1K");
index.Invalidate();
chapters[dupe2.Id] = new[] { 0, 100, 300 }.Select((m, i) => new ChapterInfo { StartPositionTicks = TimeSpan.FromMinutes(m).Ticks, Name = "Part " + i }).ToList();
var health = new LibraryHealth(index, chapterMgr, NullLogger<LibraryHealth>.Instance).Check();
bool Has(string kind, Guid anyId, string? contains = null) => index.FindByAnyId(anyId) is { } b && health.Any(i => i.Kind == kind && i.BookId == b.Id && (contains is null || i.Detail.Contains(contains)));
Check("health: missing part numbers", Has("gap", gapFiles[0].Id, "3, 6"), string.Join(" | ", health.Where(i => i.Kind == "gap").Select(i => i.Detail)));
Check("health: loose file", Has("layout", loose.Id, "Loose"));
Check("health: series book without number", Has("layout", unnumbered.Id, "book number"));
Check("health: unprobed", Has("unprobed", unprobed.Id));
Check("health: duplicate ASIN", Has("duplicate", dupe.Id) && Has("duplicate", dupe2.Id));
Check("health: no match / no cover", Has("nomatch", gapFiles[0].Id) && Has("nocover", gapFiles[0].Id));
Check("health: long single file without chapters", Has("nochapters", dupe.Id) && !Has("nochapters", dupe2.Id));
Check("health: layout first", health.Count > 0 && health[0].Kind == "layout");

// ---------- Audible series listing (canned answers)
var seriesHttp = new RouteHandler(new Dictionary<string, string>
{
    ["/1.0/catalog/products/B002V0QCYU"] = """{"product":{"asin":"B002V0QCYU","series":[{"asin":"B006K1P698","sequence":"1","title":"The Mistborn Saga"},{"asin":"B0DMXTJ8WH","sequence":"","title":"The Cosmere"}]}}""",
    ["/1.0/catalog/products/B006K1P698"] = """{"product":{"relationships":[ {"asin":"B002V0QCYU","relationship_to_product":"child","relationship_type":"series","sequence":"1","sku":"BK_A","sort":"1"}, {"asin":"B004SOK2SE","relationship_to_product":"child","relationship_type":"series","sequence":"1","sku":"BK_B","sort":"1"}, {"asin":"B002V5GLQ4","relationship_to_product":"child","relationship_type":"series","sequence":"2","sku":"BK_A","sort":"2"}, {"asin":"B07F88TSBT","relationship_to_product":"child","relationship_type":"series","sequence":"3.5","sku":"BK_C","sort":"4"}, {"asin":"B01K5Q6VWO","relationship_to_product":"child","relationship_type":"series","sequence":"","sku":"BK_D","sort":"9"}, {"asin":"B0PLACEHLD","relationship_to_product":"child","relationship_type":"series","sequence":"8","sku":"PL_HLDR_1","sort":"10"}]}}""",
    ["/1.0/catalog/products"] = """{"products":[{"asin":"B002V0QCYU","title":"The Final Empire","release_date":"2009-06-01"},{"asin":"B002V5GLQ4","title":"The Well of Ascension","release_date":"2009-08-01"}, {"asin":"B07F88TSBT","title":"Secret History","release_date":"2016-01-26"},{"asin":"B0PLACEHLD","title":"Ghostbloods","release_date":"2031-01-01"}]}"""
});
ResponseCache.Clear();
var seriesSrc = new AudibleSource(Fake<System.Net.Http.IHttpClientFactory>.Create((m, a) => new System.Net.Http.HttpClient(seriesHttp, disposeHandler: false)), NullLogger<AudibleSource>.Instance);
var entries = await seriesSrc.GetSeriesAsync(["B002V0QCYU"], "The Mistborn Saga", default);
Check("series: one entry per number, numbered only", entries.Select(e => e.Sequence).SequenceEqual(new[] { "1", "2", "3.5", "8" }), string.Join(",", entries.Select(e => e.Sequence)));
Check("series: titles and placeholders", entries[1].Title == "The Well of Ascension" && entries[0].Asin == "B002V0QCYU" && entries[3].Upcoming && !entries[1].Upcoming);
// Which series the books are in. Each book: its series and its number there, as Audible gives them ("" a box set: in none).
async Task<string> SeriesOf(string? folder, params string[] held)
{
    var titles = held.SelectMany(b => b.Split("; ", StringSplitOptions.RemoveEmptyEntries)).Select(s => s.Split('#')[0]).Distinct().Order(StringComparer.Ordinal).ToList(); // a series' ASIN is the same in any order
    var answers = held.Select((b, i) => "{\"product\":{\"asin\":\"B0BOOK000" + i + "\",\"series\":[" + string.Join(",", b.Split("; ", StringSplitOptions.RemoveEmptyEntries).Select(s => (s + "#").Split('#'))
        .Select(s => $$"""{"asin":"B0SERIES0{{titles.IndexOf(s[0])}}","title":"{{s[0]}}","sequence":"{{s[1]}}"}""")) + "]}}").ToList();
    ResponseCache.Clear();
    var source = new AudibleSource(Http(new AnswerHandler(u => (System.Net.HttpStatusCode.OK, SeriesRecords.Of(u, asin => answers[asin[^1] - '0'])
        ?? (u.AbsolutePath.Contains("/B0SERIES0", StringComparison.Ordinal) // the listing asked for: one book, its ASIN the series' own
            ? $$$"""{"product":{"relationships":[{"asin":"{{{u.AbsolutePath[^1]}}}","relationship_to_product":"child","relationship_type":"series","sequence":"1","sku":"BK_A","sort":"1"}]}}"""
            : """{"products":[]}""")))), NullLogger<AudibleSource>.Instance);
    var listed = await source.GetSeriesAsync(held.Select((b, i) => b == "," ? b : "B0BOOK000" + i).ToList(), folder, default);
    return listed.Count == 0 ? "none" : titles[listed[0].Asin[0] - '0'];
}

const string Watch = "Discworld: Ankh-Morpork City Watch", Farseer = "The Farseer Trilogy", Realm = "Realm of the Elderlings";
foreach (var (folder, wanted, held) in new (string, string, string[])[]
{
    ("The Saga", "The Saga", ["", "The Saga#1"]), // the first matched to a box set
    ("The Saga", "The Saga", ["Other#4", "The Saga#1"]), // ...or to a wrong book
    ("Saga Books", "The Saga", ["Other#4", "The Saga#1", "The Saga#2"]),
    ("The Saga", "Saga Chronicles", ["The Saga#1", .. Enumerable.Range(1, 6).Select(n => "Saga Chronicles#" + n)]), // a wrong book in a series of that very name
    ("The Saga", "The Saga", ["The Saga (abridged)#1", "The Saga#1", "The Saga#2"]),
    // Audible's own answers, 25 Dec 2026
    ("City Watch", Watch, [Watch + "#1; Discworld#8", "Discworld#15; " + Watch + "#2", "Discworld#19; " + Watch + "#3", "Discworld#21; " + Watch + "#4", Watch + "#5; Discworld#24",
        Watch + "#6; Discworld#29", "Discworld#34; " + Watch + "#7", "Discworld#39; " + Watch + "#8"]),
    ("City Watch", Watch, [Watch + "#1; Discworld#8", "Discworld#15; " + Watch + "#2", "Discworld#19; " + Watch + "#3", "Discworld#21; " + Watch + "#4", Watch + "#5; Discworld#24", "Discworld#34"]),
    ("Discworld - Ankh-Morpork City Watch", Watch, [Watch + "#1; Discworld#8", "Discworld#39", "Discworld#34"]),
    ("Discworld", "Discworld", [Watch + "#1; Discworld#8", Watch + "#5; Discworld#24"]),
    ("Discworld", "Discworld", [Watch + "#1; Discworld#8", Watch + "#5"]), // an edition listed in the sub-series alone
    ("Discworld - City Watch", Watch, ["Discworld#15; " + Watch + "#2"]),
    ("The Saga", "The Saga Trilogy", ["The Saga#1", "The Saga Trilogy#1", "The Saga Trilogy#2"]), // a wrong book in a series of that very name
    ("The Saga", "Saga Chronicles", ["The Saga#1", "Saga Chronicles#1", "Saga Chronicles#2"]),
    (Realm + " - " + Farseer, Farseer, [Farseer + "#1; " + Realm + "#1", Realm + "#2; " + Farseer + "#2", Farseer + "#3; " + Realm + "#3"]),
    ("Saga", "Saga Chronicles", [.. Enumerable.Range(1, 7).Select(n => "Saga Chronicles#" + n), "Saga Chronicles#8; Saga: Side Stories#1"]), // one book in a side series too
    ("Saga", "The Saga Cycle", [.. Enumerable.Range(1, 4).Select(n => "The Saga Cycle#" + n + "; Saga: Side Stories#" + n), .. Enumerable.Range(5, 4).Select(n => "The Saga Cycle#" + n)]), // ...or half of them
    ("Saga", "The Saga Cycle", ["Saga: Side Stories#1; The Saga Cycle#1"]),
    (Realm + " \u2013 " + Farseer, Farseer, [Farseer + "#1; " + Realm + "#1", Realm + "#2; " + Farseer + "#2"]),
    (Realm + ": " + Farseer, Farseer, [Farseer + "#1; " + Realm + "#1", Realm + "#2; " + Farseer + "#2"]),
    ("City Watch - Discworld", Watch, ["Discworld#15; " + Watch + "#2"]),
    ("Cosmere", "The Mistborn Saga", ["The Cosmere#; The Mistborn Saga#1", "The Mistborn Saga#2; The Cosmere#"]), // Audible numbers no book of the Cosmere: it has no places to compare
    ("Discworld Series", "Discworld", [Watch + "#1; Discworld#8", "Discworld#15; " + Watch + "#2", Watch + "#5"]), // a word that says only that it is a series
    ("The Mistborn Trilogy", "The Mistborn Saga", ["The Cosmere#1; The Mistborn Saga#1", "The Cosmere#2"]),
    ("The First Shannara Trilogy", "The Second Shannara Trilogy", ["The Second Shannara Trilogy#1; Shannara#4", "The Second Shannara Trilogy#2"]),
    ("Dragonlance Chronicles", "Dragonlance Chronicles", ["Dragonlance Chronicles#1; Dragonlance#1", "Dragonlance#2; Dragonlance Chronicles#2", "Dragonlance#4"]), // the umbrella's name but for such a word
    ("Shannara Trilogy", "The Original Shannara Trilogy", ["The Original Shannara Trilogy#1; Shannara#1", "Shannara#2; The Original Shannara Trilogy#2", "Shannara#3"]), // all of the folder's words before the umbrella's name but for one
    ("The Riftwar Cycle - The Riftwar Saga", "The Riftwar Saga", ["The Riftwar Cycle#1; The Riftwar Saga#1", "The Riftwar Saga#2; The Riftwar Cycle#2", "The Riftwar Cycle#3"]),
    ("Mistborn - The Trilogy", "The Mistborn Saga", ["The Mistborn Saga#1; The Cosmere Trilogy#1", "The Cosmere Trilogy#2; The Mistborn Saga#2"]),
    ("The Mistborn Saga", "The Mistborn Saga", ["The Mistborn Saga#; The Cosmere#"]), // an omnibus alone: no number, but the folder's very name
    ("Neither", "Tales Ax", ["Tales Ax#1; Tales Bx#1"]), // alike in all: the same one in either order, or the news would start over with each change
    ("Neither", "Tales Ax", ["Tales Bx#1; Tales Ax#1"]),
    ("Pratchett's Best", "Discworld", ["Discworld#15; " + Watch + "#2", "Discworld#1"]), // a name like neither's
    ("The Farseer", Farseer, [Farseer + "#1; " + Realm + "#1", Realm + "#2"]),
    ("Wax & Wayne", "Wax and Wayne", ["Wax and Wayne#1; The Cosmere#; The Mistborn Saga#4", "The Cosmere#; The Mistborn Saga#6; Wax and Wayne#3", "The Mistborn Saga#7; The Cosmere#; Wax and Wayne#4"]),
    ("The Realm of the Elderlings", Realm, [Farseer + "#1; " + Realm + "#1", Realm + "#2; " + Farseer + "#2", Farseer + "#3; " + Realm + "#3", "The Liveship Traders#1; " + Realm + "#4"]),
    ("The Saga", "none", [""]),
    ("The Saga", "none", [","]), // typed as an ASIN: not asked for
})
{
    var got = await SeriesOf(folder, held);
    Check($"series of the folder '{folder}' with {held.Length} books: {wanted}", got == wanted, got);
}

Check("series: one number is a place, a range isn't", AudibleSource.Number("Book 2") == 2 && AudibleSource.Number("3.5") == 3.5m && AudibleSource.Number(".5") == 0.5m && AudibleSource.Number("1-3") is null && AudibleSource.Number("") is null);
var boxHttp = new RouteHandler(new Dictionary<string, string>
{
    ["/1.0/catalog/products/B0BOXBOOK1"] = """{"product":{"asin":"B0BOXBOOK1","series":[{"asin":"B0BOXSERIE","sequence":"1","title":"Boxed"}]}}""",
    ["/1.0/catalog/products/B0BOXSERIE"] = """{"product":{"relationships":[{"asin":"B0BOXSET13","relationship_to_product":"child","relationship_type":"series","sequence":"1-3","sku":"BK_A","sort":"1"},{"asin":"B0BOXBOOK1","relationship_to_product":"child","relationship_type":"series","sequence":"1","sku":"BK_A","sort":"2"}]}}""",
    ["/1.0/catalog/products"] = """{"products":[{"asin":"B0BOXSET13","title":"Boxed: Books 1-3","release_date":"2020-01-01"},{"asin":"B0BOXBOOK1","title":"Boxed One","release_date":"2018-01-01"}]}"""
});
ResponseCache.Clear();
var boxed = await new AudibleSource(Fake<System.Net.Http.IHttpClientFactory>.Create((m, a) => new System.Net.Http.HttpClient(boxHttp, disposeHandler: false)), NullLogger<AudibleSource>.Instance).GetSeriesAsync(["B0BOXBOOK1"], "Boxed", default);
Check("series: a box set keeps its own place beside book 1", boxed.Select(e => e.NumberKey).SequenceEqual(new[] { "1", "1-3" }) && boxed[0].Asin == "B0BOXBOOK1",
    string.Join(",", boxed.Select(e => e.NumberKey + "=" + e.Asin)));
// The books' own lookup (?asins=) failing (a timeout, a 5xx): no listing, not every book as released and titled "Book N"
// (the news check would take a book not out yet for back catalogue, and the listing would be kept 12 hours).
var noBatchHttp = new RouteHandler(new Dictionary<string, string>
{
    ["/1.0/catalog/products/B0BOXBOOK1"] = """{"product":{"asin":"B0BOXBOOK1","series":[{"asin":"B0BOXSERIE","sequence":"1","title":"Boxed"}]}}""",
    ["/1.0/catalog/products/B0BOXSERIE"] = """{"product":{"relationships":[{"asin":"B0BOXBOOK1","relationship_to_product":"child","relationship_type":"series","sequence":"1","sku":"BK_A","sort":"2"}]}}""",
});
ResponseCache.Clear();
var unlisted = await new AudibleSource(Fake<System.Net.Http.IHttpClientFactory>.Create((m, a) => new System.Net.Http.HttpClient(noBatchHttp, disposeHandler: false)), NullLogger<AudibleSource>.Instance).GetSeriesAsync(["B0BOXBOOK1"], "Boxed", default);
Check("series: the books' lookup failing gives no listing, not books taken for released", unlisted.Count == 0, string.Join(",", unlisted.Select(e => e.Title)));
// The region changed in the settings between two of its requests: the listing is one region's, not two's.
var regionHosts = new List<string>();
var regionHttp = new AnswerHandler(u =>
{
    regionHosts.Add(u.Host);
    Jellyfin.Plugin.DogEar.Plugin.Config.AudibleRegion = "uk";
    return (System.Net.HttpStatusCode.OK, SeriesRecords.Of(u, _ => """{"product":{"asin":"B0BOXBOOK1","series":[{"asin":"B0BOXSERIE","sequence":"1","title":"Boxed"}]}}""") is { } record
        ? record
        : u.AbsolutePath.EndsWith("B0BOXSERIE", StringComparison.Ordinal)
        ? """{"product":{"relationships":[{"asin":"B0BOXBOOK1","relationship_to_product":"child","relationship_type":"series","sequence":"1","sku":"BK_A","sort":"2"}]}}"""
        : """{"products":[{"asin":"B0BOXBOOK1","title":"Boxed One","release_date":"2018-01-01"}]}""");
});
ResponseCache.Clear();
await new AudibleSource(Http(regionHttp), NullLogger<AudibleSource>.Instance).GetSeriesAsync(["B0BOXBOOK1"], "Boxed", default);
Jellyfin.Plugin.DogEar.Plugin.Config.AudibleRegion = "us";
ResponseCache.Clear();
Check("series: the region changed between two requests: one region's listing", regionHosts.Count == 3 && regionHosts.All(h => h == "api.audible.com"), string.Join(",", regionHosts));
index.GetBooks().First(b => b.Title == "The Final Empire").Representative.SetProviderId("Audible", "B002V0QCYU");
var missingLookup = new SeriesLookup(seriesSrc, svc, NullLogger<SeriesLookup>.Instance);
var seriesBook = index.GetBooks().FirstOrDefault(b => b.Representative.GetProviderId("Audible") == "B002V0QCYU");
if (seriesBook is not null)
{
    var missing = await missingLookup.MissingAsync(user, seriesBook.Series!, seriesBook.Author, default);
    Check("series: missing excludes owned", missing.Select(m => m.Sequence).SequenceEqual(new[] { "2", "3.5", "8" }), string.Join(",", missing.Select(m => m.Sequence)));
}
else
{
    Check("series: matched book present", false, string.Join(",", index.GetBooks().Select(b => b.Title)));
}

// ---------- 1.6.4 review
if (seriesBook is not null)
{
    ResponseCache.Clear();
    var callsBefore = seriesHttp.Calls;
    var again = await missingLookup.MissingAsync(user, seriesBook.Series!, seriesBook.Author, default);
    Check("series: listing kept between visits (no new Audible calls)", seriesHttp.Calls == callsBefore && again.Count == 3, $"{seriesHttp.Calls - callsBefore} calls");
}

var orderFile = new Jellyfin.Plugin.DogEar.Storage.JsonFile(paths, "order-test.json", NullLogger.Instance);
orderFile.Write("\"newer\"", 2);
orderFile.Write("\"older\"", 1);
Check("storage: an older snapshot never overwrites a newer one", orderFile.Read<string>() == "newer");
orderFile.Delete();
Check("storage: delete", !File.Exists(orderFile.Path) && orderFile.Read<string>() is null);
Release(orderFile);

var bmBook = Guid.NewGuid();
store.AddBookmark(user.Id, bmBook, 3, 100, "copy test");
foreach (var (_, b, list) in store.AllBookmarks().Where(x => x.Book == bmBook))
{
    list[0].FileIndex = 99;
}
Check("bookmarks: snapshots are copies", store.GetBookmarks(user.Id, bmBook)[0].FileIndex == 3);

var pruneState = new ScanState(paths, NullLogger<ScanState>.Instance);
var keepFile = Guid.NewGuid();
var goneFile = Guid.NewGuid();
pruneState.MarkTried("/books/keep|T|A", false);
pruneState.MarkTried("/books/gone|T|A", false);
pruneState.MarkTried("/books/Title | Part One|Title | Part One|A", false); // '|' in the folder name too
pruneState.MarkChaptersChecked(keepFile, "s");
pruneState.MarkChaptersChecked(goneFile, "s");
pruneState.MarkSearchFailed("/books/keep");
pruneState.MarkSearchFailed("/books/gone");
pruneState.MarkUnmatched("/books/keep, unmatched", "s");
pruneState.MarkUnmatched("/books/gone, unmatched", "s");
await Task.Delay(5);
var listedAt = DateTime.UtcNow;
pruneState.MarkSearchFailed("/books/added since");
pruneState.MarkUnmatched("/books/added since, unmatched", "s");
var pruned = pruneState.Prune(new HashSet<string> { "/books/keep", "/books/keep, unmatched", "/books/Title | Part One" }, new HashSet<Guid> { keepFile }, listedAt);
Check("scan state: forgets books and files that are gone", pruned >= 2 && pruneState.TriedRecently("/books/keep|T|A") && !pruneState.TriedRecently("/books/gone|T|A")
    && pruneState.ChaptersChecked(keepFile, "s") && !pruneState.ChaptersChecked(goneFile, "s")
    && string.Concat(new[] { "keep", "gone", "added since", "keep, unmatched", "gone, unmatched", "added since, unmatched" }.Select(k => pruneState.SearchAgain("/books/" + k, "others", false) ? 1 : 0)) == "101101", pruned.ToString());
Check("scan state: a book with '|' in its folder name is kept", pruneState.TriedRecently("/books/Title | Part One|Title | Part One|A"));
var retryWas = ScanState.RetryAfter;
ScanState.RetryAfter = TimeSpan.Zero;
var prunedOld = pruneState.Prune(new HashSet<string> { "/books/keep", "/books/keep, unmatched", "/books/Title | Part One" }, new HashSet<Guid> { keepFile }, listedAt);
ScanState.RetryAfter = retryWas;
Check("scan state: a book no source had is searched for again with other settings alone, and not once it has a match", !pruneState.SearchAgain("/books/keep, unmatched", "s", false) && pruneState.SearchAgain("/books/keep", "s", true)
    && !pruneState.SearchAgain("/books/keep, unmatched", "others", true));
var failedAt = PathsAt(Directory.CreateTempSubdirectory().FullName);
WriteOnce(failedAt, "scan-state.json", """{"Tried":{},"SearchFailed":{"/books/old":"2026-12-20T10:00:00Z"}}""");
using (var fromEarlier = new ScanState(failedAt, NullLogger<ScanState>.Instance))
{
    Check("scan state: a search that failed under 0.11.0.0 is still to be repeated", fromEarlier.SearchAgain("/books/old", "s", false));
}

Check("scan state: forgets tries past their time", prunedOld == 2 && !pruneState.TriedRecently("/books/keep|T|A"), prunedOld.ToString());
pruneState.Dispose();

// ---------- combining files into one m4b, with real ffmpeg
var work = Directory.CreateTempSubdirectory("abp-combine-test").FullName;
var bookDir = Path.Combine(work, "Author", "Combine Me");
Directory.CreateDirectory(Path.Combine(bookDir, "Disc 2"));
var srcFiles = new[] { Path.Combine(bookDir, "01 Opening.mp3"), Path.Combine(bookDir, "02 It's a 'quote'.mp3"), Path.Combine(bookDir, "Disc 2", "03 Ending.mp3") };
var secs = new[] { 3, 4, 5 };
for (var i = 0; i < srcFiles.Length; i++)
{
    var (code, _, err) = await FfTools.RunAsync("ffmpeg", new[] { "-v", "error", "-y", "-f", "lavfi", "-i", $"sine=frequency={300 + 100 * i}:duration={secs[i]}", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "64k", srcFiles[i] }, null, default);
    if (code != 0) { Console.WriteLine(err); }
}
var combItems = srcFiles.Select((f, i) => new AudioBook { Id = Guid.NewGuid(), Path = f, Name = Path.GetFileNameWithoutExtension(f), RunTimeTicks = TimeSpan.FromSeconds(secs[i]).Ticks, IsInMixedFolder = true }).ToList();
var combRep = new Folder { Id = Guid.NewGuid(), Path = bookDir, Name = "Combine Me", Overview = "A test; with = signs\nand lines." };
var combBook = new Book { Key = bookDir, Id = combRep.Id, LibraryIds = [libId], Representative = combRep, Files = combItems, Title = "Combine Me", FolderTitle = "Combine Me", Author = "Author", FolderPath = bookDir, DateAdded = DateTime.UtcNow, Keys = combItems.Select(_ => (FileKey?)null).ToList() };
store.Set(user.Id, combItems[1].Id, TimeSpan.FromSeconds(2).Ticks, false);
var bookPosBefore = svc.GetResume(combBook, user).BookPositionTicks;
store.AddBookmark(user.Id, combBook.Id, 2, TimeSpan.FromSeconds(1).Ticks, "near the end");
store.SaveSettings(user.Id, combBook.Id, 1.3, null, true, null);
listening.Add(user.Id, combBook.Id, DateTime.UtcNow.AddMinutes(-30), DateTime.UtcNow.AddMinutes(-20));
listening.Finish(user.Id, combBook.Id, DateTime.UtcNow.AddDays(-3));
var encoder = EncoderAt("ffmpeg");
var reported = new List<string>();
var libMonitor = Fake<ILibraryMonitor>.Create((m, a) => { if (m.Name == "ReportFileSystemChanged") { reported.Add((string)a![0]!); } return Common(m, a); });
// Its listeners aren't the main fake's, which keeps one for each event (the last).
var listedIn = Fake<ILibraryManager>.Create((m, a) => m.Name.StartsWith("add_", StringComparison.Ordinal) || m.Name.StartsWith("remove_", StringComparison.Ordinal) ? null : m.Invoke(library, a));
FolderListing ListingWith(ILibraryMonitor monitor, ILibraryManager? of = null) => new(of ?? listedIn, monitor, Fake<MediaBrowser.Model.IO.IFileSystem>.Create(Common), NullLogger<FolderListing>.Instance);
var libListing = ListingWith(libMonitor);
var usersAll = Fake<IUserManager>.Create((m, a) => m.Name == "GetUsers" ? new[] { user } : m.Name == "GetUserById" ? user : Common(m, a));
var combiner = new M4bCombiner(index, svc, store, overrides, usersAll, userDataMgr, encoder, libListing, sessions, paths, NullLogger<M4bCombiner>.Instance);
Check("combine: refuses single files", M4bCombiner.CannotCombine(index.GetBooks().First(b => b.Files.Count == 1)) is not null && M4bCombiner.CannotCombine(combBook) is null);
Check("combine: starts", await combiner.StartAsync(combBook, true, AudioFormat.Aac, default) is null);
var cs = await Done(combBook);
var outFile = Path.Combine(bookDir, "Combine Me.m4b");
Check("combine: done", cs.State == "done" && File.Exists(outFile), cs.State + " " + cs.Message);
var outProbe = await FfTools.ProbeAsync("ffprobe", outFile, default);
Check("combine: length and chapters", outProbe is not null && Math.Abs(outProbe.DurationSeconds - 12) < 0.6 && outProbe.ChapterCount == 3 && outProbe.Codec == "aac", $"{outProbe?.DurationSeconds} {outProbe?.ChapterCount} {outProbe?.Codec}");
var origDir = Path.Combine(bookDir, M4bCombiner.OriginalsFolder);
Check("combine: originals moved aside with .ignore", File.Exists(Path.Combine(origDir, ".ignore")) && File.Exists(Path.Combine(origDir, "Disc 2", "03 Ending.mp3")) && !File.Exists(srcFiles[0]) && !Directory.Exists(Path.Combine(bookDir, "Disc 2")));
Check("combine: Jellyfin told about the folder its one file is listed in, the one above", reported.Contains(Path.GetDirectoryName(bookDir)!)); // ! : it has one
Check("combine: no partial file left", !Directory.EnumerateFiles(bookDir, "*.abp-partial").Any());
var (oc, ob) = M4bCombiner.Originals(combBook);
Check("combine: originals counted", oc == 3 && ob > 0);
// Jellyfin adds the new file: progress and bookmarks follow
var newItem = new AudioBook { Id = Guid.NewGuid(), Path = outFile, Name = "Combine Me", RunTimeTicks = TimeSpan.FromSeconds(12).Ticks };
var newBook = new Book { Key = bookDir, Id = newItem.Id, LibraryIds = [libId], Representative = newItem, Files = new[] { newItem }, Title = "Combine Me", FolderTitle = "Combine Me", FolderPath = bookDir, DateAdded = DateTime.UtcNow, Keys = new FileKey?[] { new FileKey(1, "combine me.m4b") } };
// Bookmarks added on the book page between the change and Jellyfin's rescan (it still lists the old files): one by the
// listener whose bookmarks were recorded, one by a listener who had none (dogear-bug-convert-window-bookmarks).
store.AddBookmark(user.Id, combBook.Id, 1, TimeSpan.FromSeconds(1).Ticks, "in the window");
var windowListener = Guid.NewGuid();
store.AddBookmark(windowListener, combBook.Id, 0, TimeSpan.FromSeconds(2).Ticks, "another listener");
// Jellyfin's database busy as the migration reads the new file's live item to copy the place to Jellyfin: only that
// copy fails (WatchSync's own try); every other part of the migration still moves (the checks below).
failRead = newItem.Id;
int applied;
try { applied = await combiner.ApplyPendingAsync(new[] { newBook }); }
catch (InvalidOperationException) { applied = -1; }
failRead = null;
Check("combine: migration applied once, the new file's live item failing to read meanwhile", applied == 1 && await combiner.ApplyPendingAsync(new[] { newBook }) == 0, applied.ToString());
Check("combine: position moved to the book position", bookPosBefore > 0 && store.Get(user.Id, newItem.Id)?.P == bookPosBefore && store.Get(user.Id, combItems[1].Id) is null, store.Get(user.Id, newItem.Id)?.P.ToString());
var movedBm = store.GetBookmarks(user.Id, newItem.Id);
Check("combine: speed and voice boost moved", svc.ToDetail(newBook, user).Settings is { Speed: 1.3, Boost: true } && store.GetSettings(user.Id, combBook.Id).Book.Speed is null);
Check("combine: listening history moved", listening.TimesFinished(user.Id, newItem.Id) == 1 && listening.TimesFinished(user.Id, combBook.Id) == 0
    && listening.Snapshot(user.Id).Hours.Values.Sum(h => h.GetValueOrDefault(newItem.Id)) == 600);
Check("combine: bookmark moved", movedBm.Any(b => b.Note == "near the end" && b.FileIndex == 0 && b.PositionTicks == TimeSpan.FromSeconds(8).Ticks) && store.GetBookmarks(user.Id, combBook.Id).Count == 0);
Check("combine: bookmarks added between the change and the rescan are kept, at their place in the book, whoever added them",
    movedBm.Count == 2 && movedBm.Any(b => b.Note == "in the window" && b.FileIndex == 0 && b.PositionTicks == TimeSpan.FromSeconds(4).Ticks)
    && store.GetBookmarks(windowListener, newItem.Id) is [{ Note: "another listener", FileIndex: 0 } otherMark] && otherMark.PositionTicks == TimeSpan.FromSeconds(2).Ticks
    && store.GetBookmarks(windowListener, combBook.Id).Count == 0,
    string.Join(",", movedBm.Select(b => $"{b.Note}:{b.FileIndex}:{b.PositionTicks}")) + " | " + string.Join(",", store.GetBookmarks(windowListener, newItem.Id).Select(b => b.Note)));
var singleNew = new Book { Key = bookDir, Id = newItem.Id, LibraryIds = [libId], Representative = newItem, Files = new[] { newItem }, Title = "Combine Me", FolderTitle = "Combine Me", FolderPath = bookDir, DateAdded = DateTime.UtcNow };
// Right after the change Jellyfin still lists the old files until it scans the folder again (seen live on 12.4): the
// originals stay, and the page is told why (dogear-bug-page-server-reasons).
var notCaughtUp = combiner.CannotDeleteOriginals(combBook);
Check("combine: delete originals refused, with its reason, while Jellyfin still lists the old files",
    notCaughtUp == "One of the book's files isn't where Jellyfin lists it: right after a change, try again once Jellyfin has scanned the book (usually a few minutes)." && combiner.DeleteOriginals(combBook) == notCaughtUp && Directory.Exists(origDir), notCaughtUp);
Check("combine: delete originals", combiner.CannotDeleteOriginals(singleNew) is null && combiner.DeleteOriginals(singleNew) is null && !Directory.Exists(origDir));
Check("combine: no originals left to delete, said so", combiner.CannotDeleteOriginals(singleNew) == "This book has no original files to delete.");
Check("ffmetadata escaping", FfTools.Escape("a=b;c#d\\e\nf") == "a\\=b\\;c\\#d\\\\e\\\nf" && ListOf("/x/it's.mp3").Contains("file '/x/it'\\''s.mp3'"));
Directory.Delete(work, true);

// ================================================================ 1.8.1 review

// ---------- combining: a commit that fails part-way puts every file back
var failDir = Path.Combine(work + "-fail", "Author", "Fail Me");
Directory.CreateDirectory(failDir);
var failFiles = new[] { Path.Combine(failDir, "01 One.mp3"), Path.Combine(failDir, "02 Two.mp3") };
foreach (var f in failFiles)
{
    await FfTools.RunAsync("ffmpeg", new[] { "-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "64k", f }, null, default);
}

// Something already sits where the second original would go, so moving the originals aside fails after the first.
Directory.CreateDirectory(Path.Combine(failDir, M4bCombiner.OriginalsFolder, "02 Two.mp3"));
var failItems = failFiles.Select(f => new AudioBook { Id = Guid.NewGuid(), Path = f, Name = Path.GetFileNameWithoutExtension(f), RunTimeTicks = TimeSpan.FromSeconds(2).Ticks, IsInMixedFolder = true }).ToList();
var failRep = new Folder { Id = Guid.NewGuid(), Path = failDir, Name = "Fail Me" };
var failBook = new Book { Key = failDir, Id = failRep.Id, LibraryIds = [libId], Representative = failRep, Files = failItems, Title = "Fail Me", FolderTitle = "Fail Me", Author = "Author", FolderPath = failDir, DateAdded = DateTime.UtcNow, Keys = failItems.Select(_ => (FileKey?)null).ToList() };
Check("combine failure: starts", await combiner.StartAsync(failBook, true, AudioFormat.Aac, default) is null);
var failStatus = await Done(failBook);
Check("combine failure: reported", failStatus.State == "failed", failStatus.State + " " + failStatus.Message);
Check("combine failure: every original back in place", failFiles.All(File.Exists), string.Join(",", Directory.EnumerateFiles(failDir, "*", SearchOption.AllDirectories)));
Check("combine failure: no new file, no partial, no originals folder", !Directory.EnumerateFiles(failDir, "*.m4b").Any() && !Directory.EnumerateFiles(failDir, "*.abp-partial").Any() && !Directory.Exists(Path.Combine(failDir, M4bCombiner.OriginalsFolder)));
Check("combine failure: nothing left to carry over", await combiner.ApplyPendingAsync(new[] { new Book { Key = failDir, Id = Guid.NewGuid(), LibraryIds = [libId], Representative = failRep, Files = new[] { new AudioBook { Id = Guid.NewGuid(), Path = Path.Combine(failDir, "Fail Me.m4b"), RunTimeTicks = TimeSpan.FromSeconds(4).Ticks } }, Title = "Fail Me", FolderTitle = "Fail Me", DateAdded = DateTime.UtcNow } }) == 0);
Directory.Delete(work + "-fail", true);

// ---------- combining: a listener who starts during the migration's record stops the change before any file moves
// (dogear-bug-convert-playing-check). Recording the migration reads every user's place, bookmarks and, for a convert,
// played marks: Play pressed meanwhile would have the originals moved out from under the player.
var lateDir = Path.Combine(work + "-late", "Author", "Late Listener");
Directory.CreateDirectory(lateDir);
var lateFiles = new[] { Path.Combine(lateDir, "01 One.mp3"), Path.Combine(lateDir, "02 Two.mp3") };
foreach (var f in lateFiles)
{
    await Make(f, "sine=frequency=440:duration=2", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "64k");
}

var lateItems = lateFiles.Select(f => new AudioBook { Id = Guid.NewGuid(), Path = f, Name = Path.GetFileNameWithoutExtension(f), RunTimeTicks = TimeSpan.FromSeconds(2).Ticks, IsInMixedFolder = true }).ToList();
var lateRep = new Folder { Id = Guid.NewGuid(), Path = lateDir, Name = "Late Listener" };
var lateBook = new Book { Key = lateDir, Id = lateRep.Id, LibraryIds = [libId], Representative = lateRep, Files = lateItems, Title = "Late Listener", FolderTitle = "Late Listener", Author = "Author", FolderPath = lateDir, DateAdded = DateTime.UtcNow, Keys = lateItems.Select(_ => (FileKey?)null).ToList() };
var lateListener = new SessionInfo(sessions, NullLogger.Instance) { Id = "s-late", UserId = user.Id, DeviceId = "dev-late", DeviceName = "Phone", NowPlayingItem = new MediaBrowser.Model.Dto.BaseItemDto { Id = lateItems[1].Id } };
var lateRecorded = false;
// The users are asked for first thing in the record, after the check before it: the listener presses Play then.
var lateUsers = Fake<IUserManager>.Create((m, a) =>
{
    if (m.Name == "GetUsers" && !lateRecorded)
    {
        lateRecorded = true;
        sessionList.Add(lateListener);
    }

    return m.Name == "GetUsers" ? new[] { user } : m.Name == "GetUserById" ? user : Common(m, a);
});
var latePaths = Fake<IApplicationPaths>.Create((m, a) => m.Name == "get_PluginConfigurationsPath" ? Path.Combine(work + "-late") : Common(m, a));
// An earlier convert's migration of one of the same files, not applied yet: the failed change puts it back.
var lateEarlier = new M4bCombiner.PendingMigration { NewPaths = new() { Path.Combine(lateDir, "01 One.m4b"), Path.Combine(lateDir, "02 Two.mp3") }, OldBookId = Guid.NewGuid() };
WriteOnce(latePaths, "combine-pending.json", JsonSerializer.Serialize(new[] { lateEarlier }));
using (var lateCombiner = new M4bCombiner(index, svc, store, overrides, lateUsers, userDataMgr, encoder, libListing, sessions, latePaths, NullLogger<M4bCombiner>.Instance))
{
    Check("combine, a listener during the record: starts", await lateCombiner.StartAsync(lateBook, false, AudioFormat.Aac, default) is null);
    var lateStatus = await Done(lateBook, lateCombiner);
    var latePending = Path.Combine(work + "-late", "Audiobooks", "combine-pending.json");
    Check("combine, a listener during the record: failed with the listening message, every original in place, no new file or originals folder, nothing left to carry over but the earlier migration it replaced",
        lateRecorded && lateStatus.State == "failed" && lateStatus.Message.StartsWith("Someone started listening", StringComparison.Ordinal) && lateFiles.All(File.Exists)
        && !Directory.EnumerateFiles(lateDir, "*.m4b").Any() && !Directory.EnumerateFiles(lateDir, "*.abp-partial").Any() && !Directory.Exists(Path.Combine(lateDir, M4bCombiner.OriginalsFolder))
        && File.Exists(latePending) && JsonSerializer.Deserialize<List<M4bCombiner.PendingMigration>>(File.ReadAllText(latePending)) is [{ } lateKept] && lateKept.OldBookId == lateEarlier.OldBookId,
        $"{lateRecorded} {lateStatus.State} {lateStatus.Message} | {string.Join(",", Directory.EnumerateFiles(lateDir, "*", SearchOption.AllDirectories).Select(Path.GetFileName))} | {(File.Exists(latePending) ? File.ReadAllText(latePending) : "no pending file")}");
}

sessionList.Remove(lateListener);
Directory.Delete(work + "-late", true);

// ---------- combining: a migration record that can't be saved stops the change before any file moves
// (dogear-bug-edit-save-ignored, part 2): only in memory, a restart before it is applied would lose everyone's places.
var unsavedWork = work + "-unsaved";
var unsavedBookDir = Path.Combine(unsavedWork, "Author", "Unsaved Record");
Directory.CreateDirectory(unsavedBookDir);
var unsavedFiles = new[] { Path.Combine(unsavedBookDir, "01 One.mp3"), Path.Combine(unsavedBookDir, "02 Two.mp3") };
foreach (var f in unsavedFiles)
{
    await Make(f, "sine=frequency=440:duration=2", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "64k");
}

var unsavedItems = unsavedFiles.Select(f => new AudioBook { Id = Guid.NewGuid(), Path = f, Name = Path.GetFileNameWithoutExtension(f), RunTimeTicks = TimeSpan.FromSeconds(2).Ticks, IsInMixedFolder = true }).ToList();
var unsavedRep = new Folder { Id = Guid.NewGuid(), Path = unsavedBookDir, Name = "Unsaved Record" };
var unsavedBook = new Book { Key = unsavedBookDir, Id = unsavedRep.Id, LibraryIds = [libId], Representative = unsavedRep, Files = unsavedItems, Title = "Unsaved Record", FolderTitle = "Unsaved Record", Author = "Author", FolderPath = unsavedBookDir, DateAdded = DateTime.UtcNow, Keys = unsavedItems.Select(_ => (FileKey?)null).ToList() };
var unsavedCombinePaths = Fake<IApplicationPaths>.Create((m, a) => m.Name == "get_PluginConfigurationsPath" ? unsavedWork : Common(m, a));
// An earlier convert's migration of one of the same files, not applied yet: the failed record must not drop it.
var unsavedEarlier = new M4bCombiner.PendingMigration { NewPaths = new() { Path.Combine(unsavedBookDir, "01 One.m4b"), Path.Combine(unsavedBookDir, "02 Two.mp3") }, OldBookId = Guid.NewGuid() };
WriteOnce(unsavedCombinePaths, "combine-pending.json", JsonSerializer.Serialize(new[] { unsavedEarlier }));
var pendingBlock = Path.Combine(unsavedWork, "Audiobooks", "combine-pending.json.tmp");
Directory.CreateDirectory(pendingBlock);
using (var unsavedCombiner = new M4bCombiner(index, svc, store, overrides, Fake<IUserManager>.Create((m, a) => m.Name == "GetUsers" ? new[] { user } : m.Name == "GetUserById" ? user : Common(m, a)), userDataMgr, encoder, libListing, sessions, unsavedCombinePaths, NullLogger<M4bCombiner>.Instance))
{
    Check("combine, its record not saved: starts", await unsavedCombiner.StartAsync(unsavedBook, false, AudioFormat.Aac, default) is null);
    var unsavedStatus = await Done(unsavedBook, unsavedCombiner);
    Check("combine, its record not saved: failed saying so, every original in place, no new file or originals folder",
        unsavedStatus.State == "failed" && unsavedStatus.Message.StartsWith("DogEar couldn't save everyone's places", StringComparison.Ordinal) && unsavedFiles.All(File.Exists)
        && !Directory.EnumerateFiles(unsavedBookDir, "*.m4b").Any() && !Directory.EnumerateFiles(unsavedBookDir, "*.abp-partial").Any() && !Directory.Exists(Path.Combine(unsavedBookDir, M4bCombiner.OriginalsFolder)),
        $"{unsavedStatus.State} {unsavedStatus.Message} | {string.Join(",", Directory.EnumerateFiles(unsavedBookDir, "*", SearchOption.AllDirectories).Select(Path.GetFileName))}");
    Directory.Delete(pendingBlock);
    await unsavedCombiner.ApplyPendingAsync(Array.Empty<Book>()); // the next rebuild writes the list again
    var unsavedKept = ReadOnce<List<M4bCombiner.PendingMigration>>(unsavedCombinePaths, "combine-pending.json");
    Check("combine, its record not saved: the earlier migration of the same files it would have replaced is kept",
        unsavedKept is [{ } stillThere] && stillThere.OldBookId == unsavedEarlier.OldBookId, JsonSerializer.Serialize(unsavedKept));

    // Everyone's progress can't be saved: refused too (the record's places go off it only once theirs are on disk).
    var progressBlock = DataFile(tmp, "progress.json.tmp");
    Directory.CreateDirectory(progressBlock);
    store.Set(user.Id, Guid.NewGuid(), 1, false);
    var unsavedAgain = await unsavedCombiner.StartAsync(unsavedBook, false, AudioFormat.Aac, default);
    unsavedStatus = await Done(unsavedBook, unsavedCombiner);
    Check("combine, everyone's progress not saved: failed saying so, every original in place",
        unsavedAgain is null && unsavedStatus.State == "failed" && unsavedStatus.Message.StartsWith("DogEar couldn't save everyone's places", StringComparison.Ordinal) && unsavedFiles.All(File.Exists),
        $"{unsavedAgain} {unsavedStatus.State} {unsavedStatus.Message}");
    Directory.Delete(progressBlock);
}

Directory.Delete(unsavedWork, true);

// ---------- a server killed during a change (dogear-bug-convert-killed-leftovers): the next start cleans up after the
// job on record. Cut off in its commit (one original moved aside, its new file placed, the other still a partial file
// that an orphaned ffmpeg still writes): the book is put back as it was, the migration forgotten. A commit that
// finished is kept. Cut off while encoding: its partial files and work folder go.
var killedWork = work + "-killed";
var killedPaths = Fake<IApplicationPaths>.Create((m, a) => m.Name == "get_PluginConfigurationsPath" ? killedWork : Common(m, a));
var killedData = new Jellyfin.Plugin.DogEar.Storage.JsonFile(killedPaths, "combine-running.json", NullLogger.Instance);
var killedPending = new Jellyfin.Plugin.DogEar.Storage.JsonFile(killedPaths, "combine-pending.json", NullLogger.Instance);
(string Dir, string[] Originals, string[] Finals, string[] Partials, string Work) KilledBook(string name)
{
    var dir = Path.Combine(killedWork, "Author", name);
    Directory.CreateDirectory(dir);
    var originals = new[] { Path.Combine(dir, "01 One.mp3"), Path.Combine(dir, "02 Two.mp3") };
    originals.ToList().ForEach(f => File.WriteAllText(f, "audio " + f));
    var finals = originals.Select(f => Path.ChangeExtension(f, ".m4b")).ToArray();
    var w = Path.Combine(killedWork, "work-" + name);
    Directory.CreateDirectory(w);
    File.WriteAllText(Path.Combine(w, "chapters.txt"), "x");
    return (dir, originals, finals, finals.Select(f => f + ".abp-partial").ToArray(), w);
}

M4bCombiner.RunningJob KilledJob((string Dir, string[] Originals, string[] Finals, string[] Partials, string Work) b, bool committing) => new()
{
    Folder = b.Dir,
    Work = b.Work,
    Partials = b.Partials.ToList(),
    Finals = b.Finals.ToList(),
    Committing = committing,
    NewPaths = committing ? b.Finals.ToList() : new(),
    Migration = committing ? Guid.NewGuid() : Guid.Empty,
    Originals = committing ? b.Originals.Select(f => new M4bCombiner.RunningMove { From = f, To = Path.Combine(b.Dir, M4bCombiner.OriginalsFolder, Path.GetFileName(f)) }).ToList() : new()
};

async Task StartKilled()
{
    using var c = new M4bCombiner(index, svc, store, overrides, users, userDataMgr, encoder, libListing, sessions, killedPaths, NullLogger<M4bCombiner>.Instance);
    await c.StartAsync(default);
    await c.StopAsync(default);
}

var cut = KilledBook("Cut In Commit");
Directory.CreateDirectory(Path.Combine(cut.Dir, M4bCombiner.OriginalsFolder));
File.WriteAllText(Path.Combine(cut.Dir, M4bCombiner.OriginalsFolder, ".ignore"), string.Empty);
File.Move(cut.Originals[0], Path.Combine(cut.Dir, M4bCombiner.OriginalsFolder, "01 One.mp3"));
File.WriteAllText(cut.Finals[0], "new one");
File.WriteAllText(cut.Partials[1], "half of new two");
File.WriteAllText(cut.Finals[1], "a file of that name put there since, not the job's"); // its partial is still there
var cutJob = KilledJob(cut, true);
killedData.Write(JsonSerializer.Serialize(cutJob));
killedPending.Write(JsonSerializer.Serialize(new[] { new M4bCombiner.PendingMigration { Id = cutJob.Migration, NewPaths = cut.Finals.ToList(), OldBookId = Guid.NewGuid() } }));
// An orphaned ffmpeg still writing the partial file: here tail, by the name ffmpeg, following it (Linux only, as the cleanup).
System.Diagnostics.Process? orphan = null;
if (OperatingSystem.IsLinux())
{
    var fakeFfmpeg = Path.Combine(killedWork, "ffmpeg");
    File.CreateSymbolicLink(fakeFfmpeg, "/usr/bin/tail");
    orphan = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(fakeFfmpeg) { ArgumentList = { "-f", cut.Partials[1] }, RedirectStandardOutput = true });
}

await StartKilled();
var orphanGone = orphan is null || orphan.WaitForExit(5000);
Check("killed in its commit: at the next start the originals are back, the new files and partial files gone, the work folder, the record and the migration too, and its ffmpeg stopped",
    cut.Originals.All(File.Exists) && !File.Exists(cut.Finals[0]) && File.Exists(cut.Finals[1]) && !cut.Partials.Any(File.Exists) && !Directory.Exists(Path.Combine(cut.Dir, M4bCombiner.OriginalsFolder))
    && !Directory.Exists(cut.Work) && killedData.Read<M4bCombiner.RunningJob>() is null
    && (killedPending.Read<List<M4bCombiner.PendingMigration>>() ?? new()).Count == 0 && orphanGone,
    $"{string.Join(",", Directory.EnumerateFileSystemEntries(cut.Dir, "*", SearchOption.AllDirectories).Select(f => Path.GetRelativePath(cut.Dir, f)))} {Directory.Exists(cut.Work)} {orphanGone}");
if (orphan is { HasExited: false })
{
    orphan.Kill();
}

orphan?.Dispose();

var whole = KilledBook("Commit Finished");
Directory.CreateDirectory(Path.Combine(whole.Dir, M4bCombiner.OriginalsFolder));
foreach (var (f, n) in whole.Originals.Zip(whole.Finals))
{
    File.Move(f, Path.Combine(whole.Dir, M4bCombiner.OriginalsFolder, Path.GetFileName(f)));
    File.WriteAllText(n, "new");
}

killedData.Write(JsonSerializer.Serialize(KilledJob(whole, true)));
killedPending.Write(JsonSerializer.Serialize(new[] { new M4bCombiner.PendingMigration { NewPaths = whole.Finals.ToList(), OldBookId = Guid.NewGuid() } }));
reported.Clear();
await StartKilled();
Check("killed after its commit finished: the change is kept, its migration still to apply, and Jellyfin told (the job's own report may be lost); the work folder and the record go",
    reported.Contains(whole.Dir) && whole.Finals.All(File.Exists) && !whole.Originals.Any(File.Exists) && !Directory.Exists(whole.Work) && killedData.Read<M4bCombiner.RunningJob>() is null
    && killedPending.Read<List<M4bCombiner.PendingMigration>>() is [{ } keptMove] && keptMove.NewPaths.SequenceEqual(whole.Finals));

// Killed in its commit after its migration replaced an earlier one of the same files (the book changed again before the
// earlier change's places were carried over): the undo puts the earlier one back if the list was saved (it holds the new
// one); if not, the list still holds the earlier one and nothing is forgotten. Then the same with an earlier migration
// to exactly the same new files: only the killed job's own migration is forgotten, never that one.
foreach (var (listSaved, samePaths) in new[] { (true, false), (false, false), (false, true) })
{
    var rep = KilledBook("Replaced Earlier " + listSaved + samePaths);
    Directory.CreateDirectory(Path.Combine(rep.Dir, M4bCombiner.OriginalsFolder));
    File.Move(rep.Originals[0], Path.Combine(rep.Dir, M4bCombiner.OriginalsFolder, "01 One.mp3"));
    File.WriteAllText(rep.Finals[0], "new one");
    var oldest = new M4bCombiner.PendingMigration { Id = Guid.NewGuid(), NewPaths = new() { rep.Finals[0] }, OldBookId = Guid.NewGuid() };
    var earlier = new M4bCombiner.PendingMigration
    {
        Id = Guid.NewGuid(),
        NewPaths = samePaths ? rep.Finals.ToList() : new() { rep.Finals[0], Path.Combine(rep.Dir, "02 Two.mp3") },
        OldBookId = Guid.NewGuid(),
        Positions = { new M4bCombiner.PendingPosition { UserId = user.Id, BookPositionTicks = 42 } },
        Replaced = { oldest }
    };
    var repJob = KilledJob(rep, true);
    killedData.Write(JsonSerializer.Serialize(repJob));
    var newer = new M4bCombiner.PendingMigration { Id = repJob.Migration, NewPaths = rep.Finals.ToList(), OldBookId = Guid.NewGuid(), Replaced = { earlier } };
    killedPending.Write(JsonSerializer.Serialize(listSaved ? new[] { newer } : new[] { earlier }));
    await StartKilled();
    var repLeft = killedPending.Read<List<M4bCombiner.PendingMigration>>() ?? new();
    Check($"killed in its commit, its migration having replaced an earlier one ({(listSaved ? "the list saved" : "the list not saved yet")}{(samePaths ? ", the same new files" : string.Empty)}): the earlier one is in the list after the undo, once, with its places",
        repLeft is [{ } back] && back.Id == earlier.Id && back.Positions is [{ BookPositionTicks: 42 }] && rep.Originals.All(File.Exists) && killedData.Read<M4bCombiner.RunningJob>() is null,
        JsonSerializer.Serialize(repLeft));
    killedPending.Delete();
}

// A record written before migrations had an Id (no Migration on it), with every pending migration as old (no Id): the
// undo forgets the one to exactly its new files, not every migration with no Id.
{
    var noId = KilledBook("No Migration Id");
    Directory.CreateDirectory(Path.Combine(noId.Dir, M4bCombiner.OriginalsFolder));
    File.Move(noId.Originals[0], Path.Combine(noId.Dir, M4bCombiner.OriginalsFolder, "01 One.mp3"));
    File.WriteAllText(noId.Finals[0], "new one");
    var noIdJob = KilledJob(noId, true);
    noIdJob.Migration = Guid.Empty;
    killedData.Write(JsonSerializer.Serialize(noIdJob));
    var anotherBook = new M4bCombiner.PendingMigration { NewPaths = new() { Path.Combine(killedWork, "Author", "Another", "01.m4b") }, OldBookId = Guid.NewGuid() };
    killedPending.Write(JsonSerializer.Serialize(new[] { new M4bCombiner.PendingMigration { NewPaths = noId.Finals.ToList(), OldBookId = Guid.NewGuid() }, anotherBook }));
    await StartKilled();
    var noIdLeft = killedPending.Read<List<M4bCombiner.PendingMigration>>() ?? new();
    Check("killed in its commit, a record and pending list from before migrations had an Id: only its own migration is forgotten, another book's stays",
        noIdLeft is [{ } noIdKept] && noIdKept.OldBookId == anotherBook.OldBookId && noId.Originals.All(File.Exists), JsonSerializer.Serialize(noIdLeft));
    killedPending.Delete();
}

// An undo that can't put an original back yet (here a folder has taken its name): the record stays, and the next start,
// once the way is clear, finishes it.
var throwingMonitor = Fake<ILibraryMonitor>.Create((m, a) => m.Name == "ReportFileSystemChanged" ? throw new InvalidOperationException("monitor down") : Common(m, a));
async Task<Exception?> StartKilledWithAsync(ILibraryMonitor monitor)
{
    using var c = new M4bCombiner(index, svc, store, overrides, users, userDataMgr, encoder, ListingWith(monitor), sessions, killedPaths, NullLogger<M4bCombiner>.Instance);
    try
    {
        await c.StartAsync(default);
        await c.StopAsync(default);
        return null;
    }
    catch (Exception ex)
    {
        return ex;
    }
}

// An undo that can't put an original back yet (here a folder has taken its name; Jellyfin's library monitor throwing too):
// the record stays, with only that original left to put back; meanwhile no change starts and the originals folder can't
// be deleted; the next start, the way clear, puts it back.
var stuck = KilledBook("Stuck Original");
Directory.CreateDirectory(Path.Combine(stuck.Dir, M4bCombiner.OriginalsFolder));
File.Move(stuck.Originals[0], Path.Combine(stuck.Dir, M4bCombiner.OriginalsFolder, "01 One.mp3"));
Directory.CreateDirectory(stuck.Originals[0]);
File.WriteAllText(stuck.Finals[0], "new one");
killedData.Write(JsonSerializer.Serialize(KilledJob(stuck, true)));
var stuckStart = await StartKilledWithAsync(throwingMonitor);
var stuckLeft = killedData.Read<M4bCombiner.RunningJob>();
var otherDir = Path.Combine(killedWork, "Author", "Another Book");
Directory.CreateDirectory(otherDir);
var otherFiles = new[] { Path.Combine(otherDir, "01.mp3"), Path.Combine(otherDir, "02.mp3") };
otherFiles.ToList().ForEach(f => File.WriteAllText(f, "audio"));
var otherItems = otherFiles.Select(f => new AudioBook { Id = Guid.NewGuid(), Path = f, Name = Path.GetFileNameWithoutExtension(f), RunTimeTicks = TimeSpan.FromSeconds(2).Ticks, IsInMixedFolder = true }).ToList();
var otherRep = new Folder { Id = Guid.NewGuid(), Path = otherDir, Name = "Another Book" };
var otherBook = new Book { Key = otherDir, Id = otherRep.Id, LibraryIds = [libId], Representative = otherRep, Files = otherItems, Title = "Another Book", FolderTitle = "Another Book", Author = "Author", FolderPath = otherDir, DateAdded = DateTime.UtcNow, Keys = otherItems.Select(_ => (FileKey?)null).ToList() };
var stuckItems = new[] { stuck.Originals[1] }.Select(f => new AudioBook { Id = Guid.NewGuid(), Path = f, Name = Path.GetFileNameWithoutExtension(f), RunTimeTicks = TimeSpan.FromSeconds(2).Ticks, IsInMixedFolder = true }).ToList();
var stuckRep = new Folder { Id = Guid.NewGuid(), Path = stuck.Dir, Name = "Stuck Original" };
var stuckBook = new Book { Key = stuck.Dir, Id = stuckRep.Id, LibraryIds = [libId], Representative = stuckRep, Files = stuckItems, Title = "Stuck Original", FolderTitle = "Stuck Original", Author = "Author", FolderPath = stuck.Dir, DateAdded = DateTime.UtcNow, Keys = stuckItems.Select(_ => (FileKey?)null).ToList() };
CombineStatusDto stuckJob;
bool stuckDeleted;
string? stuckShown, stuckWhy;
using (var c = new M4bCombiner(index, svc, store, overrides, users, userDataMgr, encoder, libListing, sessions, killedPaths, NullLogger<M4bCombiner>.Instance))
{
    await c.StartAsync(default); // as a server's start: the undo is tried again, and still can't be done
    var refusedAtOnce = await c.StartAsync(otherBook, false, AudioFormat.Opus, default); // another book: no change starts
    stuckJob = refusedAtOnce is null ? await Done(otherBook, c) : new CombineStatusDto { State = "failed", Message = refusedAtOnce };
    stuckWhy = c.CannotDeleteOriginals(stuckBook); // Delete originals' reason (ToolsController.DeleteOriginals)
    stuckDeleted = c.DeleteOriginals(stuckBook) is null;
    stuckShown = c.Stuck(); // the book page's reason (ToolsController.InfoAsync)
}

var stuckStill = killedData.Read<M4bCombiner.RunningJob>();
Directory.Delete(stuck.Originals[0]);
var stuckRestart = await StartKilledWithAsync(throwingMonitor);
Check("killed in its commit, an original that can't be put back yet: the record stays with only it to put back (the library monitor throwing too), no change starts and the originals aren't deleted meanwhile, and the next start puts it back",
    stuckStart is null && stuckLeft is { Undoing: true, Finals.Count: 0, Partials.Count: 0, Originals.Count: 1 } && stuckJob.State == "failed"
    && stuckJob.Message.StartsWith("An earlier change couldn't put back", StringComparison.Ordinal) && !stuckDeleted && stuckShown == stuckJob.Message && stuckWhy == stuckJob.Message
    && stuckStill is { Undoing: true } && stuckRestart is null
    && stuck.Originals.All(File.Exists) && !File.Exists(stuck.Finals[0]) && killedData.Read<M4bCombiner.RunningJob>() is null,
    $"{stuckStart?.Message} {JsonSerializer.Serialize(stuckLeft)} {stuckJob.State} {stuckJob.Message} {stuckDeleted} {stuckRestart?.Message}");

// The same, with the record that keeps the undo unwritable (a folder at its temporary name): the job that follows is
// still refused, so it can't write its own record over the one left; once the original is moved back by hand, changes
// start again, and the record goes.
var unwritten = KilledBook("Undo Unwritten");
Directory.CreateDirectory(Path.Combine(unwritten.Dir, M4bCombiner.OriginalsFolder));
var unwrittenAside = Path.Combine(unwritten.Dir, M4bCombiner.OriginalsFolder, "01 One.mp3");
File.Move(unwritten.Originals[0], unwrittenAside);
Directory.CreateDirectory(unwritten.Originals[0]);
killedData.Write(JsonSerializer.Serialize(KilledJob(unwritten, true)));
Directory.CreateDirectory(killedData.Path + ".tmp");
string? unwrittenRefused, unwrittenByHand;
M4bCombiner.RunningJob? unwrittenLeft, unwrittenAfter;
using (var c = new M4bCombiner(index, svc, store, overrides, users, userDataMgr, encoder, libListing, sessions, killedPaths, NullLogger<M4bCombiner>.Instance))
{
    await c.StartAsync(default);
    unwrittenLeft = killedData.Read<M4bCombiner.RunningJob>();
    unwrittenRefused = c.Stuck();
    Directory.Delete(killedData.Path + ".tmp");
    Directory.Delete(unwritten.Originals[0]);
    File.Move(unwrittenAside, unwritten.Originals[0]); // by hand
    unwrittenByHand = c.Stuck();
    unwrittenAfter = killedData.Read<M4bCombiner.RunningJob>();
}

Check("an undo whose record can't be written: changes are still refused (the full record left as it was), and once the original is moved back by hand they start again and the record goes",
    unwrittenLeft is { Committing: true, Undoing: false, Finals.Count: 2 } && unwrittenRefused?.StartsWith("An earlier change couldn't put back", StringComparison.Ordinal) == true
    && unwrittenByHand is null && unwrittenAfter is null && unwritten.Originals.All(File.Exists),
    $"{JsonSerializer.Serialize(unwrittenLeft)} {unwrittenRefused} {unwrittenByHand} {JsonSerializer.Serialize(unwrittenAfter)}");

// The same with a file in an original's place: it can't go back either, and the record says so.
var taken = KilledBook("Taken Original");
Directory.CreateDirectory(Path.Combine(taken.Dir, M4bCombiner.OriginalsFolder));
File.Move(taken.Originals[0], Path.Combine(taken.Dir, M4bCombiner.OriginalsFolder, "01 One.mp3"));
File.WriteAllText(taken.Originals[0], "something else, put there since");
killedData.Write(JsonSerializer.Serialize(KilledJob(taken, true)));
reported.Clear();
await StartKilled();
var takenTold = reported.Contains(taken.Dir); // an undo part done: what it did is reported
var takenLeft = killedData.Read<M4bCombiner.RunningJob>();
File.Delete(taken.Originals[0]);
await StartKilled();
Check("killed in its commit, a file in an original's place: kept to put back (Jellyfin told of what the undo did), and put back once it's gone",
    takenTold && takenLeft is { Undoing: true, Originals.Count: 1 } && File.Exists(taken.Originals[0]) && File.ReadAllText(taken.Originals[0]).StartsWith("audio", StringComparison.Ordinal) && killedData.Read<M4bCombiner.RunningJob>() is null,
    JsonSerializer.Serialize(takenLeft));

// A cleanup that fails (here a record whose lists don't match) never fails the server's start, and its record is set
// aside, out of the next start's way and kept for reading.
var throws = KilledBook("Cleanup Throws");
var throwsJob = KilledJob(throws, true);
throwsJob.Partials.RemoveAt(1);
File.WriteAllText(throws.Finals[1], "new two"); // read with its partial, which the record lacks
killedData.Write(JsonSerializer.Serialize(throwsJob));
var startFailed = await StartKilledWithAsync(libMonitor);
Check("a cleanup at start that fails doesn't fail the server's start, and its record is set aside",
    startFailed is null && killedData.Read<M4bCombiner.RunningJob>() is null && Directory.EnumerateFiles(killedData.Directory, "combine-running.json.failed-*").Any(),
    startFailed?.Message);

// A record left behind after an original was removed by hand: the new files may be all the book has, so they stay.
var gone = KilledBook("Original Gone");
Directory.CreateDirectory(Path.Combine(gone.Dir, M4bCombiner.OriginalsFolder));
File.Move(gone.Originals[0], Path.Combine(gone.Dir, M4bCombiner.OriginalsFolder, "01 One.mp3"));
File.Delete(gone.Originals[1]);
File.WriteAllText(gone.Finals[0], "new one");
killedData.Write(JsonSerializer.Serialize(KilledJob(gone, true)));
await StartKilled();
Check("killed in its commit, an original since removed by hand: nothing undone, the new file kept; the record goes",
    File.Exists(gone.Finals[0]) && File.Exists(Path.Combine(gone.Dir, M4bCombiner.OriginalsFolder, "01 One.mp3")) && killedData.Read<M4bCombiner.RunningJob>() is null);

var encoding = KilledBook("Cut While Encoding");
File.WriteAllText(encoding.Partials[0], "half");
killedData.Write(JsonSerializer.Serialize(KilledJob(encoding, false)));
await StartKilled();
Check("killed while encoding: at the next start its partial files and work folder go, the originals untouched",
    encoding.Originals.All(File.Exists) && !encoding.Partials.Any(File.Exists) && !encoding.Finals.Any(File.Exists) && !Directory.Exists(encoding.Work)
    && killedData.Read<M4bCombiner.RunningJob>() is null);
Directory.Delete(killedWork, true);

// ================================================================ combine or convert: AAC, Opus or MP3, with real ffmpeg

var cvWork = Directory.CreateTempSubdirectory("abp-convert-test").FullName;
// DOGEAR_CONVERT_OUT=<folder> keeps a copy of each new file there, to try them in a browser.
var cvKeep = Environment.GetEnvironmentVariable("DOGEAR_CONVERT_OUT");
Task<CombineStatusDto> Done(Book book, M4bCombiner? by = null) => Ended(by ?? combiner, book);
void Keep(string file)
{
    if (!string.IsNullOrEmpty(cvKeep) && File.Exists(file)) { Directory.CreateDirectory(cvKeep); File.Copy(file, Path.Combine(cvKeep, Path.GetFileName(file)), true); }
}
Book OneFileBook(AudioBook item, string dir, string title) => Sound.OneFileBook(item, dir, title, libId);

Check("formats: Opus at 48 kbps mono, 64 stereo, never above the source", AudioFormat.Opus.Kbps(64_000, 1) == 48 && AudioFormat.Opus.Kbps(128_000, 2) == 64 && AudioFormat.Opus.Kbps(24_000, 1) == 24 && AudioFormat.Opus.Kbps(0, 1) == 48);
Check("formats: MP3 at 64 kbps mono, 96 stereo, never above the source, at a bitrate MP3 has", AudioFormat.Mp3.Kbps(128_000, 1) == 64 && AudioFormat.Mp3.Kbps(128_000, 2) == 96 && AudioFormat.Mp3.Kbps(74_000, 2) == 64 && AudioFormat.Mp3.Kbps(0, 2) == 96);
Check("formats: AAC close to the source, as Combine always did", AudioFormat.Aac.Kbps(64_000, 1) == 64 && AudioFormat.Aac.Kbps(256_000, 2) == 128 && AudioFormat.Aac.Kbps(16_000, 1) == 32);
Check("formats: by name", AudioFormat.Find(" OPUS ") == AudioFormat.Opus && AudioFormat.Find("flac") is null && AudioFormat.Find(null) is null);

// ---------- one file converted to Opus: chapters, tags and cover kept, the original kept aside, everything moves along
var sbDir = Path.Combine(cvWork, "Author", "Single Book");
Directory.CreateDirectory(sbDir);
var sbFile = Path.Combine(sbDir, "Single Book.m4b");
await Make(sbFile, "sine=frequency=330:duration=10", "-ac", "2", "-c:a", "aac", "-b:a", "96k", "-f", "mp4");
var cvCover = Path.Combine(cvWork, "cover.png");
await Make(cvCover, "color=c=red:s=64x64", "-frames:v", "1");
var sbItem = FileItem(sbFile, 10, "Single Book");
sbItem.ImageInfos = new[] { new ItemImageInfo { Path = cvCover, Type = ImageType.Primary } };
var twoChapters = new List<ChapterInfo> { new() { StartPositionTicks = 0, Name = "Opening" }, new() { StartPositionTicks = TimeSpan.FromSeconds(4).Ticks, Name = "The Rest" } };
chapters[sbItem.Id] = twoChapters;
var sbBook = OneFileBook(sbItem, sbDir, "Single Book");
store.Set(user.Id, sbItem.Id, TimeSpan.FromSeconds(3).Ticks, false);
var sbHeard = store.Get(user.Id, sbItem.Id)!.T;
store.AddBookmark(user.Id, sbBook.Id, 0, TimeSpan.FromSeconds(4).Ticks, "single");
store.SaveSettings(user.Id, sbBook.Id, 1.5, null, null, null);
// A favourite is Jellyfin's flag on the book's item, which is a new one once converted or combined.
void SetFavorite(User who, BaseItem item, bool on)
{
    watch.IsFavorite(who, item.Id); // read once, then kept by the event
    var data = userData.GetValueOrDefault((who.Id, item.Id)) ?? new UserItemData { Key = item.Id.ToString() };
    data.IsFavorite = on;
    userDataMgr.SaveUserData(who, item, data, UserDataSaveReason.UpdateUserRating, default);
}

Check("convert: a one-file book can be converted, not combined", M4bCombiner.CannotCombine(sbBook) is not null && M4bCombiner.CannotConvert(sbBook) is null);
Check("convert: the files' codecs", string.Join(",", (await combiner.FormatsAsync(sbBook, default)).Codecs) == "aac");
Check("convert: a one-file book isn't combined", await combiner.StartAsync(sbBook, true, AudioFormat.Opus, default) == "The book is already one file.");
Check("convert: nothing to do in its own format", await combiner.StartAsync(sbBook, false, AudioFormat.Aac, default) == "The book is already AAC.");
Check("convert: to Opus starts", await combiner.StartAsync(sbBook, false, AudioFormat.Opus, default) is null);
var sbStatus = await Done(sbBook);
var sbOut = Path.Combine(sbDir, "Single Book (Opus).m4b"); // Single Book.m4b is the original's name: Jellyfin would take a new file there for the old item
Check("convert: done, under a name of its own", sbStatus.State == "done" && File.Exists(sbOut) && !File.Exists(sbFile) && sbStatus.Message!.Contains("Single Book (Opus).m4b"), sbStatus.State + " " + sbStatus.Message);
var sbProbe = await ProbeAll(sbOut);
Check("convert: Opus at 48 kHz, the source's channels", Audio(sbProbe) == "opus 48000 2", Audio(sbProbe));
Check("convert: length, chapters, tags and cover kept", Math.Abs(Seconds(sbProbe) - 10) < 0.3 && Chapters(sbProbe) == "Opening|The Rest" && Tag(sbProbe, "title") == "Single Book"
    && Tag(sbProbe, "artist") == "Author" && Tag(sbProbe, "album") == "Single Book" && Tag(sbProbe, "media_type") == "2" && Cover(sbProbe), $"{Seconds(sbProbe)} {Chapters(sbProbe)} {Tag(sbProbe, "title")} {Cover(sbProbe)}");
var sbOriginals = Path.Combine(sbDir, M4bCombiner.OriginalsFolder);
Check("convert: the original kept aside", File.Exists(Path.Combine(sbOriginals, "Single Book.m4b")) && File.Exists(Path.Combine(sbOriginals, ".ignore")) && M4bCombiner.Originals(sbBook).Files == 1);
Check("convert: no partial file left", !Directory.EnumerateFiles(sbDir, "*.abp-partial", SearchOption.AllDirectories).Any());
Keep(sbOut);
var sbNewItem = FileItem(sbOut, 10, "Single Book");
sbNewItem.ImageInfos = sbItem.ImageInfos; // as Jellyfin reads them from the new file
chapters[sbNewItem.Id] = twoChapters;
var sbNew = OneFileBook(sbNewItem, sbDir, "Single Book");
SetFavorite(user, sbItem, true); // on the book's page, which lists the old file until the rescan
// The book's edit as the convert finds it: Jellyfin doesn't take it on the new file just then (no row of it here, as when
// Jellyfin drops the item meanwhile), so it stays owed, for RenameTracker's next pass (dogear-bug-edits-not-put-back).
overrides.Set(sbNew.Key, new BookOverride { HasItemEdits = true, Overview = "Edited before the convert.", OverviewEmptied = false });
Check("convert: migration applied", await combiner.ApplyPendingAsync(new[] { sbNew }) == 1);
Check("convert: an edit Jellyfin didn't take on the new file stays owed to it, on disk too",
    overrides.Get(sbNew.Key) is { PutBackSince: not null, Overview: "Edited before the convert." } sbOwed && sbOwed.FirstFile == sbNew.KeyAt(0)
    && ReadOnce<Dictionary<string, BookOverride>>(paths, "overrides.json")?[sbNew.Key].PutBackSince == sbOwed.PutBackSince, $"{overrides.Get(sbNew.Key)?.PutBackSince:o}");
overrides.Set(sbNew.Key, new BookOverride());
Check("convert: position moved to the new file", store.Get(user.Id, sbNewItem.Id)?.P == TimeSpan.FromSeconds(3).Ticks && store.Get(user.Id, sbItem.Id) is null);
Check("convert: the place keeps when it was last heard, here and in Jellyfin (the book doesn't jump to the front of the home rows)",
    store.Get(user.Id, sbNewItem.Id)?.T == sbHeard && userData[(user.Id, sbNewItem.Id)].LastPlayedDate == sbHeard, $"{store.Get(user.Id, sbNewItem.Id)?.T:o} {sbHeard:o}");
var sbMarks = store.GetBookmarks(user.Id, sbNew.Id);
Check("convert: bookmark, speed moved", sbMarks.Count == 1 && sbMarks[0].PositionTicks == TimeSpan.FromSeconds(4).Ticks && store.GetBookmarks(user.Id, sbBook.Id).Count == 0
    && svc.ToDetail(sbNew, user).Settings is { Speed: 1.5 });
Check("convert: a second change waits until the originals are deleted", await combiner.StartAsync(sbNew, false, AudioFormat.Mp3, default) == "The original files of an earlier change are still kept. Delete them first.");
Check("convert: originals deleted", combiner.DeleteOriginals(sbNew) is null && !Directory.Exists(sbOriginals));

Check("convert: a book made a favourite before the rescan is one on its new file, in Jellyfin and in DogEar, with its place", userData[(user.Id, sbNewItem.Id)] is { IsFavorite: true, PlaybackPositionTicks: > 0 } && svc.IsFavorite(user, sbNew));

// ---------- and on to MP3: chapters as ID3 chapters, the format's name dropped from the file name
Check("convert: Opus to MP3 starts", await combiner.StartAsync(sbNew, false, AudioFormat.Mp3, default) is null);
var mp3Status = await Done(sbNew);
var sbMp3 = Path.Combine(sbDir, "Single Book.mp3");
Check("convert: MP3 done", mp3Status.State == "done" && File.Exists(sbMp3) && !File.Exists(sbOut), mp3Status.State + " " + mp3Status.Message);
var mp3Probe = await ProbeAll(sbMp3);
Check("convert: MP3 with chapters, tags and cover", Audio(mp3Probe).StartsWith("mp3 48000 2", StringComparison.Ordinal) && Chapters(mp3Probe) == "Opening|The Rest" && Tag(mp3Probe, "title") == "Single Book"
    && Tag(mp3Probe, "artist") == "Author" && Cover(mp3Probe) && Math.Abs(Seconds(mp3Probe) - 10) < 0.3, $"{Audio(mp3Probe)} {Chapters(mp3Probe)} {Seconds(mp3Probe)} {Cover(mp3Probe)}");
Check("convert: no m4b-only tags in an MP3", Tag(mp3Probe, "media_type") == "" && Tag(mp3Probe, "show") == "");
Keep(sbMp3);
var sbMp3Item = FileItem(sbMp3, 10, "Single Book");
SetFavorite(user, sbNewItem, false);
Check("convert: progress follows again", await combiner.ApplyPendingAsync(new[] { OneFileBook(sbMp3Item, sbDir, "Single Book") }) == 1 && store.Get(user.Id, sbMp3Item.Id)?.P == TimeSpan.FromSeconds(3).Ticks);

Check("convert: a favourite taken off before the rescan stays off", userData.GetValueOrDefault((user.Id, sbMp3Item.Id)) is not { IsFavorite: true } && !watch.IsFavorite(user, sbMp3Item.Id));

// ---------- several MP3 files combined into one Opus m4b
var mcDir = Path.Combine(cvWork, "Author", "Many Parts");
Directory.CreateDirectory(mcDir);
var mcFiles = new[] { Path.Combine(mcDir, "01 Start.mp3"), Path.Combine(mcDir, "02 End.mp3") };
await Make(mcFiles[0], "sine=frequency=300:duration=6", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "64k");
await Make(mcFiles[1], "sine=frequency=500:duration=8", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "64k");
var mcItems = mcFiles.Select((f, i) => FileItem(f, 6 + 2 * i)).ToList();
var mcRep = new Folder { Id = Guid.NewGuid(), Path = mcDir, Name = "Many Parts" };
var mcBook = new Book { Key = mcDir, Id = mcRep.Id, LibraryIds = [libId], Representative = mcRep, Files = mcItems, Title = "Many Parts", FolderTitle = "Many Parts", Author = "Author", FolderPath = mcDir, DateAdded = DateTime.UtcNow, Keys = mcItems.Select(_ => (FileKey?)null).ToList() };
store.Set(user.Id, mcItems[1].Id, TimeSpan.FromSeconds(1).Ticks, false);
// Jellyfin answers a blank for a folder once a file in it changed (LibraryManager.cs v12.4 line 2729).
SetFavorite(user, mcRep, true);
userData[(user.Id, mcRep.Id)] = new UserItemData { Key = mcRep.Id.ToString() };
var mcIndexOnly = false;
Check("convert record: a favourite DogEar knows of counts though Jellyfin answers a blank for its folder", svc.IsFavoriteToRecord(user, mcBook, ref mcIndexOnly));
SetFavorite(user, mcRep, false);
// The other way for a file: one that came back to an earlier path has that path's id again, and Jellyfin its newer data.
SetFavorite(user, mcItems[0], true);
userData[(user.Id, mcItems[0].Id)] = new UserItemData { Key = mcItems[0].Id.ToString() };
Check("convert record: a favourite counts when the file's item has left the library, which leaves only the index's old copy", svc.IsFavoriteToRecord(user, OneFileBook(mcItems[0], mcDir, "Many Parts"), ref mcIndexOnly));
allItems.Add(mcItems[0]);
Check("convert record: a favourite Jellyfin says was taken off a file doesn't count, though DogEar has it", !svc.IsFavoriteToRecord(user, OneFileBook(mcItems[0], mcDir, "Many Parts"), ref mcIndexOnly));
allItems.Remove(mcItems[0]);
SetFavorite(user, mcItems[0], false);
// Jellyfin's flag alone, given back to a file or folder that returned: no UserDataSaved, so DogEar's set doesn't have it.
userData[(user.Id, mcRep.Id)] = new UserItemData { Key = mcRep.Id.ToString(), IsFavorite = true };
folders.Add(mcRep);
// An edit without narrators, as the dialog of 0.12.0.0 saved one, over the ones the first file has.
overrides.Set(mcDir, new BookOverride { HasItemEdits = true, Overview = "Edited.", Narrators = Array.Empty<string>() });
keepPeople.Add(mcItems[0].Id);
peopleOf[mcItems[0].Id] = new() { new PersonInfo { Name = "Part Reader", Type = PersonKind.Narrator } };
Check("combine to Opus: starts", await combiner.StartAsync(mcBook, true, AudioFormat.Opus, default) is null);
var mcStatus = await Done(mcBook);
folders.Remove(mcRep);
var mcOut = Path.Combine(mcDir, "Many Parts.m4b");
var mcProbe = await ProbeAll(mcOut);
Check("combine to Opus: one Opus m4b with a chapter per file", mcStatus.State == "done" && Audio(mcProbe) == "opus 48000 1" && Chapters(mcProbe) == "01 Start|02 End" && Math.Abs(Seconds(mcProbe) - 14) < 0.5,
    $"{mcStatus.State} {mcStatus.Message} {Audio(mcProbe)} {Chapters(mcProbe)} {Seconds(mcProbe)}");
Check("combine to Opus: originals kept", mcFiles.All(f => File.Exists(Path.Combine(mcDir, M4bCombiner.OriginalsFolder, Path.GetFileName(f)))) && !mcFiles.Any(File.Exists));
Keep(mcOut);
var mcNewItem = FileItem(mcOut, 14, "Many Parts");
Check("combine to Opus: position moved to the book position", await combiner.ApplyPendingAsync(new[] { OneFileBook(mcNewItem, mcDir, "Many Parts") }) == 1
    && store.Get(user.Id, mcNewItem.Id)?.P == TimeSpan.FromSeconds(7).Ticks && store.Get(user.Id, mcItems[1].Id) is null);
Check("combine to Opus: the narrators the book showed over an edit without any stay with it, or the edit put on the new file would empty them",
    overrides.Get(mcDir) is { Narrators: ["Part Reader"] } && Tag(mcProbe, "composer") == "Part Reader", $"{string.Join(",", overrides.Get(mcDir)?.Narrators ?? [])} | {Tag(mcProbe, "composer")}");
overrides.Set(mcDir, new BookOverride());
Check("combine to Opus: a book Jellyfin has as a favourite (its folder) stays one as a file", userData.GetValueOrDefault((user.Id, mcNewItem.Id)) is { IsFavorite: true } && watch.IsFavorite(user, mcNewItem.Id));

// ---------- each file converted on its own (to MP3), keeping the book's files; one already MP3 stays as it is
var mxDir = Path.Combine(cvWork, "Author", "Mixed Parts");
Directory.CreateDirectory(Path.Combine(mxDir, "Disc 2"));
var mxFiles = new[] { Path.Combine(mxDir, "01 One.m4a"), Path.Combine(mxDir, "Disc 2", "02 Two.m4a"), Path.Combine(mxDir, "Disc 2", "03 Three.mp3") };
await Make(mxFiles[0], "sine=frequency=300:duration=6", "-ac", "2", "-c:a", "aac", "-b:a", "64k");
await Make(mxFiles[1], "sine=frequency=400:duration=6", "-ac", "2", "-c:a", "aac", "-b:a", "64k");
await Make(mxFiles[2], "sine=frequency=500:duration=6", "-ac", "2", "-c:a", "libmp3lame", "-b:a", "96k");
var mxThreeSize = new FileInfo(mxFiles[2]).Length;
var mxItems = mxFiles.Select(f => FileItem(f, 6)).ToList();
(mxItems[1].ParentIndexNumber, mxItems[1].IndexNumber) = (2, 1); // as Jellyfin read its tags; the first has none
var mxRep = new Folder { Id = Guid.NewGuid(), Path = mxDir, Name = "Mixed Parts" };
var mxBook = new Book { Key = mxDir, Id = mxRep.Id, LibraryIds = [libId], Representative = mxRep, Files = mxItems, Title = "Mixed Parts", FolderTitle = "Mixed Parts", Author = "Author", FolderPath = mxDir, DateAdded = DateTime.UtcNow, Keys = mxFiles.Select(f => FileKey.From(new FileInfo(f).Length, f)).ToList() };
store.Set(user.Id, mxItems[1].Id, TimeSpan.FromSeconds(2).Ticks, false);
store.AddBookmark(user.Id, mxBook.Id, 0, TimeSpan.FromSeconds(1).Ticks, "first file");
store.AddBookmark(user.Id, mxBook.Id, 1, TimeSpan.FromSeconds(1).Ticks, "deleted after the change");
store.SaveSettings(user.Id, mxBook.Id, null, null, true, mxBook.KeyAt(0));
// Jellyfin marks the first file played (heard twice, in an app of its own): its converted file gets the same mark
var mxPlayedAt = new DateTime(2026, 11, 3, 20, 15, 0, DateTimeKind.Utc);
userData[(user.Id, mxItems[0].Id)] = new UserItemData { Key = mxItems[0].Id.ToString(), Played = true, PlayCount = 2, LastPlayedDate = mxPlayedAt };
// Its chapters are its files: the first one converted and the one left as it is renamed
Check("convert each: chapters renamed", svc.EditChapters(mxBook, new[] { Ce(0, 0, "Opening"), Ce(1, 0, "02 Two"), Ce(2, 0, "Epilogue") }) is null
    && overrides.Get(mxDir)?.Chapters?.Titles is { Count: 2 });
Check("convert each: the files' codecs", string.Join(",", (await combiner.FormatsAsync(mxBook, default)).Codecs) == "aac,mp3");
SetFavorite(user, mxRep, true);
Check("convert each: starts", await combiner.StartAsync(mxBook, false, AudioFormat.Mp3, default) is null);
var mxStatus = await Done(mxBook);
var mxNewFiles = new[] { Path.Combine(mxDir, "01 One.mp3"), Path.Combine(mxDir, "Disc 2", "02 Two.mp3") };
Check("convert each: a new file for each one converted, in its place", mxStatus.State == "done" && mxNewFiles.All(File.Exists) && !File.Exists(mxFiles[0]) && !File.Exists(mxFiles[1])
    && mxStatus.Message!.StartsWith("Converted 2 files to MP3", StringComparison.Ordinal), mxStatus.State + " " + mxStatus.Message);
Check("convert each: the file already MP3 is left alone", File.Exists(mxFiles[2]) && new FileInfo(mxFiles[2]).Length == mxThreeSize);
Check("convert each: the originals kept, folders and all", File.Exists(Path.Combine(mxDir, M4bCombiner.OriginalsFolder, "01 One.m4a")) && File.Exists(Path.Combine(mxDir, M4bCombiner.OriginalsFolder, "Disc 2", "02 Two.m4a"))
    && !File.Exists(Path.Combine(mxDir, M4bCombiner.OriginalsFolder, "Disc 2", "03 Three.mp3")));
var mxProbe = await ProbeAll(mxNewFiles[1]);
var mxTracks = Tag(await ProbeAll(mxNewFiles[0]), "track") + " " + Tag(mxProbe, "track") + " " + Tag(mxProbe, "disc");
Check("convert each, one left as it is: each keeps its own track and disc, which can be what orders the book, and none where it had none", mxTracks == " 1 2", mxTracks);
Check("convert each: each file tagged as a part of the book", Audio(mxProbe).StartsWith("mp3 44100 2", StringComparison.Ordinal) && Tag(mxProbe, "title") == "02 Two" && Tag(mxProbe, "album") == "Mixed Parts"
    && Chapters(mxProbe) == "02 Two" && Math.Abs(Seconds(mxProbe) - 6) < 0.3, $"{Audio(mxProbe)} {Tag(mxProbe, "title")} {Tag(mxProbe, "track")} {Chapters(mxProbe)} {Seconds(mxProbe)}");
Keep(mxNewFiles[0]);
var mxNewItems = new List<AudioBook> { FileItem(mxNewFiles[0], 6), FileItem(mxNewFiles[1], 6), mxItems[2] };
var mxNew = new Book { Key = mxDir, Id = mxRep.Id, LibraryIds = [libId], Representative = mxRep, Files = mxNewItems, Title = "Mixed Parts", FolderTitle = "Mixed Parts", Author = "Author", FolderPath = mxDir, DateAdded = DateTime.UtcNow, Keys = mxNewItems.Select(i => FileKey.From(new FileInfo(i.Path).Length, i.Path)).ToList() };
Check("convert each: not applied until the book is exactly the new files", await combiner.ApplyPendingAsync(new[] { new Book { Key = mxDir, Id = mxRep.Id, LibraryIds = [libId], Representative = mxRep, Files = mxNewItems.Take(2).ToList(), Title = "Mixed Parts", FolderTitle = "Mixed Parts", FolderPath = mxDir, DateAdded = DateTime.UtcNow } }) == 0);
// The book keeps its id: on the page meanwhile, the recorded bookmark deleted and another added.
var mxRecorded = store.GetBookmarks(user.Id, mxBook.Id).Single(b => b.Note == "deleted after the change").Id;
store.DeleteBookmark(user.Id, mxBook.Id, mxRecorded);
store.AddBookmark(user.Id, mxBook.Id, 2, TimeSpan.FromSeconds(2).Ticks, "added since");
SetFavorite(user, mxRep, false);
Check("convert each: migration applied", await combiner.ApplyPendingAsync(new[] { mxNew }) == 1);
Check("convert each: a book that kept its id isn't made a favourite again when it was taken off meanwhile", userData[(user.Id, mxRep.Id)] is { IsFavorite: false } && !svc.IsFavorite(user, mxNew));
var mxWindowMarks = store.GetBookmarks(user.Id, mxBook.Id);
Check("convert each: a bookmark added between the change and the rescan is kept, and one deleted then stays deleted",
    mxWindowMarks.Count == 2 && mxWindowMarks.Single(b => b.Note != "first file") is { Note: "added since", FileIndex: 2 } mxSince && mxSince.PositionTicks == TimeSpan.FromSeconds(2).Ticks,
    string.Join(",", mxWindowMarks.Select(b => $"{b.Note}:{b.FileIndex}:{b.PositionTicks}")));
Check("convert each: position moved to the same place in the new file", store.Get(user.Id, mxNewItems[1].Id)?.P == TimeSpan.FromSeconds(2).Ticks && store.Get(user.Id, mxItems[1].Id) is null
    && svc.GetResume(mxNew, user) is { FileIndex: 1, BookPositionTicks: var mxAt } && mxAt == TimeSpan.FromSeconds(8).Ticks);
Check("convert each: Jellyfin gets the time the place is kept at, so its own resume row agrees",
    store.Get(user.Id, mxNewItems[1].Id) is { } mxPlace && userData[(user.Id, mxNewItems[1].Id)].LastPlayedDate == mxPlace.T,
    $"{store.Get(user.Id, mxNewItems[1].Id)?.T:o} {userData[(user.Id, mxNewItems[1].Id)].LastPlayedDate:o}");
Check("convert each: a file Jellyfin marked played keeps its mark, its play count and when, on its converted file",
    userData.TryGetValue((user.Id, mxNewItems[0].Id), out var mxOne) && mxOne is { Played: true, PlayCount: 2, PlaybackPositionTicks: 0 } && mxOne.LastPlayedDate == mxPlayedAt,
    $"{mxOne?.Played} {mxOne?.PlayCount} {mxOne?.PlaybackPositionTicks} {mxOne?.LastPlayedDate:o}");
Check("convert each: a file Jellyfin didn't mark played isn't marked (the place's file keeps only its place)",
    userData[(user.Id, mxNewItems[1].Id)] is { Played: false } mxTwo && mxTwo.PlaybackPositionTicks == TimeSpan.FromSeconds(2).Ticks);
// The marks a convert records: Jellyfin's, read fresh, only where the book's progress counts the file finished. A file
// reopened for a new listen (tracked, not finished) keeps Jellyfin's old mark, which mustn't come back on its new file.
var pmItems = new List<AudioBook> { FileItem("/nowhere/Marks/01.mp3", 60), FileItem("/nowhere/Marks/02.mp3", 60), FileItem("/nowhere/Marks/03.mp3", 60) };
var pmRep = new Folder { Id = Guid.NewGuid(), Path = "/nowhere/Marks", Name = "Marks" };
var pmBook = new Book { Key = "/nowhere/Marks", Id = pmRep.Id, LibraryIds = [libId], Representative = pmRep, Files = pmItems, Title = "Marks", FolderTitle = "Marks", FolderPath = "/nowhere/Marks", DateAdded = DateTime.UtcNow, Keys = pmItems.Select(_ => (FileKey?)null).ToList() };
var pmAt = new DateTime(2026, 10, 1, 8, 0, 0, DateTimeKind.Utc);
foreach (var (pmItem, pmCount) in pmItems.Zip(new[] { 1, 3, 2 }))
{
    userData[(user.Id, pmItem.Id)] = new UserItemData { Key = pmItem.Id.ToString(), Played = true, PlayCount = pmCount, LastPlayedDate = pmAt };
}

store.Set(user.Id, pmItems[0].Id, TimeSpan.FromSeconds(60).Ticks, true);
store.Reopen(user.Id, pmItems[2].Id, pmAt.AddDays(1));
var pmIndexOnly = false;
var pmMarks = svc.PlayedMarks(pmBook, user, ref pmIndexOnly);
Check("convert marks: Jellyfin's played marks where the book counts the file finished, not on a file reopened for a new listen",
    string.Join(",", pmMarks.Select(x => $"{x.Index}:{x.PlayCount}")) == "0:1,1:3" && pmMarks.All(x => x.LastPlayedUtc == pmAt),
    string.Join(",", pmMarks.Select(x => $"{x.Index}:{x.PlayCount}:{x.LastPlayedUtc:o}")));
failRead = pmItems[0].Id;
itemReads = 0;
string pmFailed;
try { pmFailed = string.Join(",", svc.PlayedMarks(pmBook, user, ref pmIndexOnly).Select(x => $"{x.Index}:{x.PlayCount}")); }
catch (Exception ex) { pmFailed = "threw " + ex.Message; }
failRead = null;
Check("convert marks: a read from Jellyfin that fails takes the index's copy, doesn't fail the convert after its encode, and isn't tried again",
    pmFailed == "0:1,1:3" && pmIndexOnly && itemReads == 1, $"{pmFailed} {pmIndexOnly} reads {itemReads}");
var mxMarks = store.GetBookmarks(user.Id, mxRep.Id).Where(b => b.Note == "first file").ToList();
Check("convert each: bookmark follows its new file, the book keeps its voice boost", mxMarks.Count == 1 && mxMarks[0].FileIndex == 0 && mxMarks[0].PositionTicks == TimeSpan.FromSeconds(1).Ticks
    && mxMarks[0].Key?.Name == "01 one.mp3" && svc.ToDetail(mxNew, user).Settings is { Boost: true });
var mxEdit = overrides.Get(mxDir);
var mxTitles = string.Join("|", svc.GetChapters(mxNew, out _).Select(c => c.Title));
Check("convert each: the renamed chapters follow the new files, the file left as it is keeps its own", mxTitles == "Opening|02 Two|Epilogue" && mxEdit?.ChaptersFor(mxNew) is not null
    && mxEdit.FirstFile == mxNew.KeyAt(0), mxTitles + " " + mxEdit?.FirstFile);

// The edit follows the files: markers and titles by the new number (found by path), dropped when combined, left alone when
// it wasn't set on the old files
FileKey Fk(long size, string name) => new(size, name);
List<ChapterMark> Marks(params string[] titles) => titles.Select((t, i) => new ChapterMark { Start = i * 100, Title = t }).ToList();
var ffOld = new FileKey?[] { Fk(3, "a.m4a"), Fk(5, "b.mp3") };
var ffBook = new Book { Key = "/ff", Id = Guid.NewGuid(), LibraryIds = [libId], Representative = mxRep, Title = "F", DateAdded = DateTime.UtcNow,
    Files = new[] { FileItem("/ff/b.mp3", 6), FileItem("/ff/a.mp3", 6) }, Keys = new FileKey?[] { Fk(5, "b.mp3"), Fk(9, "a.mp3") } };
var ffMove = new M4bCombiner.PendingMigration { NewPaths = new() { "/ff/a.mp3", "/ff/b.mp3" }, OldKeys = ffOld.ToList() };
BookOverride FfEdit(params FileKey?[] files) => new() { FirstFileSize = 3, FirstFileName = "a.m4a",
    Chapters = new ChapterEdit { Files = files.ToList(), Marks = new() { [1] = Marks("B1", "B2") }, Titles = new() { [0] = "A" } } };
var ffEach = FfEdit(ffOld);
M4bCombiner.FollowFiles(ffEach, ffMove, ffBook);
Check("follow files: converted each, by the new number", ffEach.ChaptersFor(ffBook) is { } ffC && ffC.Marks!.Keys.Single() == 0 && ffC.Marks[0][1].Title == "B2"
    && ffC.Titles![1] == "A" && ffEach.FirstFile == Fk(5, "b.mp3"));
var ffOther = FfEdit(Fk(5, "b.mp3"), Fk(3, "a.m4a")); // set when the files were ordered b, a
M4bCombiner.FollowFiles(ffOther, ffMove, ffBook);
Check("follow files: an edit set in another order of the files", ffOther.ChaptersFor(ffBook) is { } ffO && ffO.Marks!.Keys.Single() == 1 && ffO.Titles![0] == "A");
string FfNow(FileKey?[] was, params FileKey?[] now) => FfEdit(was).Chapters!.For(now) is { } e ? $"{e.Marks!.Keys.Single()} {e.Titles!.Keys.Single()}" : "none"; // ! : set just now
var ffEqual = new FileKey?[] { Fk(5, "dune 2.mp3"), Fk(5, "dune.mp3") };
var ffSame = string.Join("|", FfNow(ffEqual, Fk(5, "dune.mp3"), Fk(5, "dune 2.mp3")), FfNow([.. ffEqual, Fk(7, "dune 0.mp3")], Fk(7, "dune 0.mp3"), Fk(5, "dune.mp3"), Fk(5, "dune 2.mp3")),
    FfNow(ffEqual, Fk(5, "one.mp3"), Fk(5, "two.mp3")), FfNow([.. ffEqual, Fk(7, "dune 0.mp3")], Fk(7, "one.mp3"), Fk(5, "two.mp3"), Fk(5, "three.mp3")),
    FfNow([null, Fk(5, "b.mp3")], Fk(5, "b.mp3"), null));
Check("a book's files in another order, two of them of equal size: told by name; renamed, by the order; both changed, or one of no known size, no edit", ffSame == "0 1|1 2|1 0|none|none", ffSame);
var ffReordered = FfEdit(Fk(9, "a.mp3"), Fk(5, "b.mp3")).ChaptersFor(ffBook);
Check("a book's files in another order (dogear-bug-files-out-of-order): the edit follows them", ffReordered?.Marks!.Keys.Single() == 0 && ffReordered.Titles![1] == "A"
    && FfEdit(Fk(9, "a.mp3"), Fk(4, "b.mp3")).ChaptersFor(ffBook) is null && FfEdit(Fk(5, "a.mp3"), Fk(5, "b.mp3")).ChaptersFor(ffBook) is null);
var ffOne = new Book { Key = "/ff", Id = Guid.NewGuid(), LibraryIds = [libId], Representative = mxRep, Title = "F", DateAdded = DateTime.UtcNow,
    Files = new[] { FileItem("/ff/F.m4b", 12) }, Keys = new FileKey?[] { Fk(14, "f.m4b") } };
var ffCombined = FfEdit(ffOld);
M4bCombiner.FollowFiles(ffCombined, new M4bCombiner.PendingMigration { NewPaths = new() { "/ff/F.m4b" }, OldKeys = ffOld.ToList() }, ffOne);
Check("follow files: combined, the chapters are the new file's own", ffCombined.Chapters is null && ffCombined.FirstFile == Fk(14, "f.m4b"));
var ffNotOld = FfEdit(Fk(5, "b.mp3"), Fk(9, "a.mp3"));
var ffBefore = FfEdit(ffOld);
M4bCombiner.FollowFiles(ffNotOld, ffMove, ffBook);
M4bCombiner.FollowFiles(ffBefore, new M4bCombiner.PendingMigration { NewPaths = ffMove.NewPaths }, ffBook);
Check("follow files: an edit not set on the old files, or a migration from before the keys were kept, left alone",
    ffNotOld.Chapters!.Marks!.ContainsKey(1) && ffNotOld.Chapters.Files[0] == Fk(5, "b.mp3") && ffBefore.Chapters!.Files.SequenceEqual(ffOld) && ffBefore.Chapters.Titles![0] == "A");
Check("convert each: originals of a book still in several files deleted", combiner.Status(mxNew).State == "done" && combiner.DeleteOriginals(mxNew) is null && !Directory.Exists(Path.Combine(mxDir, M4bCombiner.OriginalsFolder)));
Check("convert each: after that, its screen offers the choices again, not the old result (the book kept its id)", combiner.Status(mxNew).State == "none");

// ---------- a book Jellyfin marks played without a date (imported), converted: when it was heard stays not known, so it
// sorts last as before rather than becoming the latest finish, and Jellyfin's new file gets the played mark with no date
var ndDir = Path.Combine(cvWork, "Author", "No Date");
Directory.CreateDirectory(ndDir);
var ndFile = Path.Combine(ndDir, "No Date.m4b");
await Make(ndFile, "sine=frequency=330:duration=3", "-ac", "1", "-c:a", "aac", "-b:a", "64k", "-f", "mp4");
var ndItem = FileItem(ndFile, 3, "No Date");
var ndBook = OneFileBook(ndItem, ndDir, "No Date");
userData[(user.Id, ndItem.Id)] = new UserItemData { Key = "nd", Played = true };
Check("convert: a book played in Jellyfin without a date starts", await combiner.StartAsync(ndBook, false, AudioFormat.Mp3, default) is null);
var ndStatus = await Done(ndBook);
var ndNewItem = FileItem(Path.Combine(ndDir, "No Date.mp3"), 3, "No Date");
var ndApplied = ndStatus.State == "done" ? await combiner.ApplyPendingAsync(new[] { OneFileBook(ndNewItem, ndDir, "No Date") }) : 0;
var ndResume = ndApplied == 1 ? svc.GetResume(OneFileBook(ndNewItem, ndDir, "No Date"), user) : null;
var ndJf = userData.GetValueOrDefault((user.Id, ndNewItem.Id));
Check("convert: a book that is no favourite doesn't become one", ndJf is { IsFavorite: false } && !watch.IsFavorite(user, ndNewItem.Id));
Check("convert: a book played in Jellyfin without a date stays finished with when not known (not the latest finish), and Jellyfin gets no date",
    ndResume is { IsFinished: true, LastActivityUtc: null } && ndJf is { Played: true, LastPlayedDate: null },
    $"{ndStatus.State} {ndApplied} {ndResume?.LastActivityUtc:o} {ndJf?.Played} {ndJf?.LastPlayedDate:o}");

// ---------- a migration an older version recorded with a time it didn't know (year 1, from the same case): still not
// known, so the book sorts last as before (not heard now), and Jellyfin gets no date (not year 1)
var yoDir = Directory.CreateTempSubdirectory().FullName;
var yoPaths = Fake<IApplicationPaths>.Create((m, a) => m.Name == "get_PluginConfigurationsPath" ? yoDir : Common(m, a));
var yoItem = FileItem("/x/year-one/Year One.m4b", 10, "Year One");
var yoPending = new M4bCombiner.PendingMigration { NewPath = yoItem.Path, NewPaths = new() { yoItem.Path }, OldBookId = Guid.NewGuid(), OldFileIds = new() { Guid.NewGuid() } };
yoPending.Positions.Add(new M4bCombiner.PendingPosition { UserId = user.Id, Finished = true, LastActivityUtc = DateTime.MinValue.AddDays(1) });
WriteOnce(yoPaths, "combine-pending.json", JsonSerializer.Serialize(new[] { yoPending }));
using (var yoCombiner = new M4bCombiner(index, svc, store, overrides, usersAll, userDataMgr, encoder, libListing, sessions, yoPaths, NullLogger<M4bCombiner>.Instance))
{
    var yoBook = new Book { Key = "/x/year-one", Id = yoItem.Id, LibraryIds = [libId], Representative = yoItem, Files = new[] { yoItem }, Title = "Year One", FolderTitle = "Year One", FolderPath = "/x/year-one", DateAdded = DateTime.UtcNow };
    var yoApplied = await yoCombiner.ApplyPendingAsync(new[] { yoBook });
    var yoAt = store.Get(user.Id, yoItem.Id);
    var yoJf = userData.GetValueOrDefault((user.Id, yoItem.Id));
    Check("an older version's migration with a time it didn't know: still not known (sorts last, not heard now), and Jellyfin gets no date (not year 1)",
        yoApplied == 1 && yoAt is { F: true } && yoAt.T == ResumeCalculator.PlayedWithoutDate && svc.GetResume(yoBook, user).LastActivityUtc is null
        && yoJf is { Played: true, LastPlayedDate: null }, $"{yoApplied} {yoAt?.T:o} {yoJf?.LastPlayedDate:o}");
}

Directory.Delete(yoDir, true);

// ---------- files already Opus: combined without re-encoding; converting them to Opus has nothing to do
var opDir = Path.Combine(cvWork, "Author", "Already Opus");
Directory.CreateDirectory(opDir);
var opFiles = new[] { Path.Combine(opDir, "01 A.opus"), Path.Combine(opDir, "02 B.opus") };
await Make(opFiles[0], "sine=frequency=300:duration=3", "-ac", "1", "-c:a", "libopus", "-b:a", "24k");
await Make(opFiles[1], "sine=frequency=600:duration=2", "-ac", "1", "-c:a", "libopus", "-b:a", "24k");
var opList = Path.Combine(cvWork, "opus-list.txt");
File.WriteAllText(opList, ListOf(opFiles));
var opSourceHash = await PacketHash("-f", "concat", "-safe", "0", "-i", opList);
var opItems = opFiles.Select((f, i) => FileItem(f, 3 - i)).ToList();
var opRep = new Folder { Id = Guid.NewGuid(), Path = opDir, Name = "Already Opus" };
var opBook = new Book { Key = opDir, Id = opRep.Id, LibraryIds = [libId], Representative = opRep, Files = opItems, Title = "Already Opus", FolderTitle = "Already Opus", Author = "Author", FolderPath = opDir, DateAdded = DateTime.UtcNow, Keys = opItems.Select(_ => (FileKey?)null).ToList() };
Check("already Opus: nothing to convert", await combiner.StartAsync(opBook, false, AudioFormat.Opus, default) == "The book's files are already Opus.");
Check("already Opus: combine starts", await combiner.StartAsync(opBook, true, AudioFormat.Opus, default) is null);
var opStatus = await Done(opBook);
var opOut = Path.Combine(opDir, "Already Opus.m4b");
var opProbe = await ProbeAll(opOut);
Check("already Opus: one m4b with chapters", opStatus.State == "done" && Audio(opProbe) == "opus 48000 1" && Chapters(opProbe) == "01 A|02 B", $"{opStatus.State} {opStatus.Message} {Audio(opProbe)} {Chapters(opProbe)}");
Check("already Opus: the audio copied, not encoded again", opSourceHash.Length > 0 && await PacketHash("-i", opOut) == opSourceHash);
Keep(opOut);

// ---------- a conversion that fails at the last step puts everything back
var fsDir = Path.Combine(cvWork, "Author", "Fail Single");
Directory.CreateDirectory(fsDir);
var fsFile = Path.Combine(fsDir, "Fail Single.mp3");
await Make(fsFile, "sine=frequency=440:duration=3", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "64k");
var fsSize = new FileInfo(fsFile).Length;
var fsItem = FileItem(fsFile, 3, "Fail Single");
var fsBook = OneFileBook(fsItem, fsDir, "Fail Single");
store.Set(user.Id, fsItem.Id, TimeSpan.FromSeconds(1).Ticks, false);
Directory.CreateDirectory(Path.Combine(fsDir, M4bCombiner.OriginalsFolder, "Fail Single.mp3")); // where the original would go
Check("convert failure: starts", await combiner.StartAsync(fsBook, false, AudioFormat.Opus, default) is null);
var fsStatus = await Done(fsBook);
Check("convert failure: reported", fsStatus.State == "failed" && !string.IsNullOrEmpty(fsStatus.Message), fsStatus.State + " " + fsStatus.Message);
Check("convert failure: the original back in place, nothing new left", File.Exists(fsFile) && new FileInfo(fsFile).Length == fsSize && !Directory.EnumerateFiles(fsDir, "*.m4b").Any()
    && !Directory.EnumerateFiles(fsDir, "*.abp-partial").Any() && !Directory.Exists(Path.Combine(fsDir, M4bCombiner.OriginalsFolder)), string.Join(",", Directory.EnumerateFileSystemEntries(fsDir, "*", SearchOption.AllDirectories)));
Check("convert failure: progress stays, nothing to carry over", store.Get(user.Id, fsItem.Id)?.P == TimeSpan.FromSeconds(1).Ticks
    && await combiner.ApplyPendingAsync(new[] { OneFileBook(FileItem(fsFile, 3, "Fail Single"), fsDir, "Fail Single") }) == 0);

// ---------- no ffprobe where Jellyfin's settings say (none, or not there), or one whose output can't be read: converting
// says so, as the job and the formats do, rather than failing the request
var badProbe = string.Empty;
var badProbeEncoder = Fake<MediaBrowser.Controller.MediaEncoding.IMediaEncoder>.Create((m, a) => m.Name == "get_EncoderPath" ? "ffmpeg" : m.Name == "get_ProbePath" ? badProbe
    : m.Name == "SupportsEncoder" ? true : Common(m, a));
using (var badProbeCombiner = new M4bCombiner(index, svc, store, overrides, usersAll, userDataMgr, badProbeEncoder, libListing, sessions, paths, NullLogger<M4bCombiner>.Instance))
{
    foreach (var probe in OperatingSystem.IsWindows() ? new[] { "", "/no/such/ffprobe" } : new[] { "", "/no/such/ffprobe", "echo" })
    {
        badProbe = probe;
        string? answer;
        try
        {
            answer = await badProbeCombiner.StartAsync(fsBook, false, AudioFormat.Opus, default);
        }
        catch (Exception ex)
        {
            answer = "threw " + ex.GetType().Name + ": " + ex.Message;
        }

        Check($"convert with ffprobe \"{probe}\": a message, nothing started", answer?.StartsWith("Could not read the book's files: ", StringComparison.Ordinal) == true
            && badProbeCombiner.Status(fsBook).State == "none", answer);
    }
}

// ---------- an ffmpeg without the encoder: a clear message, nothing changed
if (!OperatingSystem.IsWindows())
{
    // Jellyfin's list of its ffmpeg's encoders (IMediaEncoder.SupportsEncoder) without libopus.
    var noOpusEncoder = Fake<MediaBrowser.Controller.MediaEncoding.IMediaEncoder>.Create((m, a) => m.Name == "get_EncoderPath" ? "ffmpeg" : m.Name == "get_ProbePath" ? "ffprobe"
        : m.Name == "SupportsEncoder" ? (object)((string)a![0]! != "libopus") : Common(m, a));
    using var noOpusCombiner = new M4bCombiner(index, svc, store, overrides, usersAll, userDataMgr, noOpusEncoder, libListing, sessions, paths, NullLogger<M4bCombiner>.Instance);
    Check("no Opus encoder: starts", await noOpusCombiner.StartAsync(fsBook, false, AudioFormat.Opus, default) is null);
    var noOpusStatus = await Done(fsBook, noOpusCombiner);
    Check("no Opus encoder: says so", noOpusStatus.State == "failed" && noOpusStatus.Message!.StartsWith("This server's ffmpeg can't encode Opus", StringComparison.Ordinal), noOpusStatus.Message);
    Check("no Opus encoder: nothing changed", File.Exists(fsFile) && !Directory.EnumerateFiles(fsDir, "*", SearchOption.AllDirectories).Any(f => f != fsFile));
    Check("no Opus encoder: AAC still possible", await noOpusCombiner.StartAsync(fsBook, false, AudioFormat.Aac, default) is null);
    await Done(fsBook, noOpusCombiner);
    Check("no Opus encoder: AAC made", noOpusCombiner.Status(fsBook).State == "done", noOpusCombiner.Status(fsBook).Message);
}

// ---------- whole-plugin review before 0.10.1.0, round 1
// Jellyfin passes over a file whose name begins with a dot, or is or ends in ".sample" or ".minta" (IgnorePatterns.cs v12.4).
var listedNames = new[] { "...And Then There Were None", "Sample", "The Best.Sample", "minta", "Free Sample", "...", "Plain" }.Select(FfTools.SafeFileName).ToList();
Check("a new file's name is one Jellyfin lists", listedNames.SequenceEqual(new[] { "And Then There Were None", "Sample audiobook", "The Best.Sample audiobook", "minta audiobook", "Free Sample", "Audiobook", "Plain" }), string.Join("|", listedNames));

// ---------- the last full round
var grownNow = index.GetBooks().First(b => b.Files.Count > 1);
// Of several files, and of one (its id its file's: with a second file the book has its folder's).
var grownDir = Path.Combine(cvWork, "Author", "Grown");
Directory.CreateDirectory(grownDir);
var grownPath = Path.Combine(grownDir, "Grown.m4a");
await Make(grownPath, "sine=frequency=300:duration=3", "-ac", "1", "-c:a", "aac");
var grownFile = FileItem(grownPath, 3);
grownFile.Id = grownNow.Files[0].Id;
foreach (var (grownId, grownFiles) in new[] { (grownNow.Id, new BaseItem[] { FileItem(grownPath, 3) }), (grownFile.Id, new BaseItem[] { grownFile }) })
{
    var grownBook = new Book { Key = grownDir, Id = grownId, LibraryIds = [libId], Representative = grownFile, Files = grownFiles, Title = "Grown", FolderTitle = "Grown", FolderPath = grownDir, DateAdded = DateTime.UtcNow, Keys = new[] { FileKey.From(new FileInfo(grownPath).Length, grownPath) } };
    var grownWhy = await combiner.StartAsync(grownBook, false, AudioFormat.Mp3, default);
    var grownStatus = grownWhy is null ? await Done(grownBook) : combiner.Status(grownBook);
    Check($"a book whose files have changed since its job was started isn't changed ({(grownId == grownFile.Id ? "one file" : "its folder")})", grownStatus.State == "failed" && grownStatus.Message!.Contains("have changed since", StringComparison.Ordinal) && Directory.GetFiles(grownDir).Length == 1,
        $"{grownWhy} {grownStatus.State} {grownStatus.Message}");
}

// ---------- a job has Jellyfin list the new files itself, and moves everyone's places, before it says it is done: what was
// heard between the change and Jellyfin's scan a minute later was undone (dogear-bug-listening-before-rescan-undone)
{
    var listRoot = Path.Combine(cvWork, "listed");
    var listRows = new ListedRows { Kept = otherRows.Add };
    var listLibrary = Fake<ILibraryManager>.Create((m, a) => m.Name switch
    {
        "GetVirtualFolders" => new List<VirtualFolderInfo> { new() { Name = "Listed", ItemId = libId.ToString("N"), CollectionType = CollectionTypeOptions.books, Locations = new[] { listRoot } } },
        "GetItemList" when a!.Length == 1 && a[0] is InternalItemsQuery q => listRows.Of(folders: q.IncludeItemTypes.Contains(BaseItemKind.Folder)),
        "FindByPath" => listRows.At((string)a![0]!),
        "GetItemById" when a!.Length == 1 && a[0] is Guid g => listRows.WithId(g),
        "RetrieveItem" when a!.Length == 1 && a[0] is Guid g => listRows.WithId(g) is { } row ? Stored.Read(row) : null,
        _ => listRows.Listens(m.Name, a) ? null : Common(m, a)
    });
    using var listIndex = new BookIndex(listLibrary, overrides, NullLogger<BookIndex>.Instance);
    using var lister = LateCombiner(DataDirWith(), of: listIndex, listing: ListingWith(libMonitor, listLibrary));
    await lister.StartAsync(default);

    var (mp3Tone, aac) = (new[] { "-c:a", "libmp3lame", "-b:a", "64k" }, new[] { "-c:a", "aac" });
    // A book Jellyfin lists; the listener's place is 20 s into its last file, with a bookmark at 40 s there.
    async Task<Book> ListedBook(string title, params (string Ext, string[] Args)[] files)
    {
        var dir = Path.Combine(listRoot, "Author", title);
        Directory.CreateDirectory(dir);
        for (var i = 0; i < files.Length; i++) { await Make(Path.Combine(dir, $"0{i + 1} Part{files[i].Ext}"), $"sine=frequency={440 + (300 * i)}:duration=120", files[i].Args); }
        listRows.Look(listRoot, recursive: true);
        listIndex.Invalidate();
        var book = listIndex.GetBooks().Single(b => b.Title == title);
        store.Set(user.Id, book.Files[^1].Id, TimeSpan.FromSeconds(20).Ticks, false);
        store.AddBookmark(user.Id, book.Id, book.Files.Count - 1, TimeSpan.FromSeconds(40).Ticks, title);
        return book;
    }
    // Where the listener was last, as DogEar keeps it.
    string Place(Book? b) => b is null ? "no book" : b.Files.Select((f, i) => (File: i + 1, At: store.Get(user.Id, f.Id))).Where(x => x.At is not null).MaxBy(x => x.At!.T) is { At: { } at } last ? $"file {last.File} at {at.P / 1e7:0.0}" : "none";
    async Task<(CombineStatusDto Status, Book? Now)> Change(Book book, bool oneFile, Action? between = null, M4bCombiner? by = null)
    {
        reported.Clear();
        var interval = BookIndex.MinRebuildInterval;
        (listRows.Between, BookIndex.MinRebuildInterval) = (between, TimeSpan.Zero);
        var refused = await (by ?? lister).StartAsync(book, oneFile, AudioFormat.Aac, default);
        var status = refused is null ? await Done(book, by ?? lister) : new CombineStatusDto { State = "refused", Message = refused };
        (listRows.Between, BookIndex.MinRebuildInterval) = (null, interval);
        return (status, listIndex.GetBooks().SingleOrDefault(b => b.Title == book.Title));
    }

    // Two of three files converted, the last one kept as it was. It is played on right after the job said done.
    var eachBook = await ListedBook("Listed Each", (".mp3", mp3Tone), (".mp3", mp3Tone), (".m4a", aac));
    foreach (var f in eachBook.Files) { chapters[f.Id] = new[] { 0, 60 }.Select(s => new ChapterInfo { StartPositionTicks = TimeSpan.FromSeconds(s).Ticks, Name = $"{f.Name}, at {s}" }).ToList(); }
    string? heldPlay = null, stateMeanwhile = null, textMeanwhile = null, chaptersMeanwhile = null;
    var (eachStatus, eachNow) = await Change(eachBook, false, () =>
    {
        foreach (var f in eachBook.Files) { chapters.Remove(f.Id); } // Jellyfin takes them out with the files (ItemPersistenceService.cs 12.4)
        BookService.ChaptersChanged(); // another book's
        listIndex.Invalidate();
        chaptersMeanwhile = string.Join(",", svc.GetChapters(listIndex.GetBook(eachBook.Id)!, out _).Select(c => c.Title)); // ! : kept
        heldPlay = svc.BuildPlan(eachBook, user, null, null, false).Error;
        stateMeanwhile = lister.Status(eachBook).State;
        listRows.WithId(eachBook.Id)!.Overview = "Edited meanwhile"; // ! : a book of several files is its folder, which stays
        listIndex.Invalidate();
        textMeanwhile = listIndex.GetBook(eachBook.Id)?.Representative.Overview;
    });
    Check("the book's page, opened while the new files are being listed, has the chapters inside its files", chaptersMeanwhile == string.Join(",", eachBook.Files.SelectMany(f => new[] { $"{f.Name}, at 0", $"{f.Name}, at 60" })), chaptersMeanwhile);
    Check("a description edited while the new files are being listed shows", textMeanwhile == "Edited meanwhile", textMeanwhile);
    var eachFiles = eachNow is null ? "" : string.Join(",", eachNow.Files.Select(f => Path.GetExtension(f.Path)));
    Check("a converted book's new files are listed, and everyone's place and bookmarks in them, when the job says done",
        eachStatus.State == "done" && eachFiles == ".m4b,.m4b,.m4a" && Place(eachNow) == "file 3 at 20.0" && store.GetBookmarks(user.Id, eachBook.Id) is [{ FileIndex: 2 }]
        && !eachStatus.Message!.Contains("hasn't listed", StringComparison.Ordinal) && reported.Count == 0, $"{eachStatus.State} {eachStatus.Message} {eachFiles} {Place(eachNow)} {reported.Count}");
    store.Set(user.Id, eachBook.Files[0].Id, 0, false); // gone: what a late report leaves doesn't matter
    store.Set(user.Id, eachBook.Files[2].Id, TimeSpan.FromSeconds(50).Ticks, false);
    listRows.Look(listRoot, recursive: true);
    listIndex.Invalidate();
    var eachAgain = await lister.ApplyPendingAsync(listIndex.GetBooks()); // Jellyfin's scan, a minute later
    Check("what is heard after a convert, in a file it kept, isn't undone by Jellyfin's scan", Place(listIndex.GetBooks().Single(b => b.Title == "Listed Each")) == "file 3 at 50.0", $"{eachAgain} {Place(eachNow)}");
    Check("Play while the new files are being listed says so, and the job isn't done yet",
        heldPlay?.Contains("being changed", StringComparison.Ordinal) == true && stateMeanwhile == "verifying" && eachNow is not null && svc.BuildPlan(eachNow, user, null, null, false).Error is null, $"{heldPlay} {stateMeanwhile}");

    // Made one file: the book is another item, listed where Jellyfin's next scan leaves it. It is edited after the job
    // was given it, and again while the old files are out of the library and the new one isn't in yet, as its page asks for it.
    var oneBook = await ListedBook("Listed One", (".mp3", mp3Tone), (".mp3", mp3Tone));
    overrides.Set(oneBook.Key, new BookOverride { Author = "Edited Since" });
    string? asked = null;
    var (oneStatus, oneNow) = await Change(oneBook, true,
        () =>
        {
            overrides.Update(oneBook.Key, o => { o!.Year = 1999; return o; }); // ! : set above
            listIndex.Invalidate();
            asked = listIndex.FindListed(oneBook.Id) is { } found ? $"{(found.Id == oneBook.Id ? "the same id" : "another id")}, {found.Files.Count} files of {found.Author} in {found.Year}, {lister.Status(found).Message}, current {listIndex.IsCurrent}" : "no book";
        });
    var oneId = oneNow?.Id;
    listRows.Look(listRoot, recursive: true);
    listIndex.Invalidate();
    Check("a combined book's new file is listed, with everyone's place, when the job says done, and is the same item after Jellyfin's next scan",
        oneStatus.State == "done" && oneNow is { Files.Count: 1 } && Place(oneNow) == "file 1 at 140.0" && reported.Count == 0 && listIndex.GetBooks().Single(b => b.Title == "Listed One").Id == oneId,
        $"{oneStatus.State} {oneStatus.Message} {oneNow?.Files.Count} {Place(oneNow)} {reported.Count} {oneId}");
    Check("the book's page, asking while Jellyfin has the old files out and the new one not in yet, gets the book with the files it had, the edits made since, and its job",
        asked == "the same id, 2 files of Edited Since in 1999, Adding the new file to the library, current False" && listIndex.IsCurrent, asked);
    Check("a page open on the book's old id finds the combined book and its job",
        oneNow is not null && oneNow.Id != oneBook.Id && listIndex.FindListed(oneBook.Id)?.Id == oneNow.Id && lister.Status(oneNow) is { State: "done" }, $"{listIndex.FindListed(oneBook.Id)?.Title}");

    // Jellyfin can't list them at once: done all the same, moved once it has. An error; the time it has is up, Jellyfin not
    // even seeing that it is (the look waits behind a library scan); up too, with the files listed but not measured.
    foreach (var how in new[] { "an error", "too slow", "not measured" })
    {
        var waitBook = await ListedBook("Listed Late " + how, (".mp3", mp3Tone), (".m4a", aac));
        var limitBefore = FolderListing.Limit;
        FolderListing.Limit = how == "an error" ? limitBefore : TimeSpan.FromSeconds(-3); // and 2 s for each of its two files
        listRows.Fails = how == "an error" ? () => throw new InvalidOperationException("database is locked") : () => Task.Delay(20_000);
        listRows.Unmeasured = how == "not measured";
        var waitFor = System.Diagnostics.Stopwatch.StartNew();
        var (waitStatus, waitNow) = await Change(waitBook, false);
        waitFor.Stop();
        (FolderListing.Limit, listRows.Fails) = (limitBefore, null);
        var waitFiles = string.Join(",", waitNow!.Files.Select(f => Path.GetExtension(f.Path))); // ! : a book in the list, whichever its files
        Check($"new files Jellyfin doesn't list at once ({how}): the job is done, says so, tells Jellyfin of the folder, and DogEar doesn't play the book",
            waitStatus.State == "done" && waitStatus.Message!.Contains("hasn't listed", StringComparison.Ordinal) && reported.SequenceEqual(new[] { waitBook.FolderPath }) && waitFor.Elapsed.TotalSeconds < 15
            && waitFiles == (how == "not measured" ? ".m4b,.m4a" : ".mp3,.m4a") && svc.FilesChanging(waitNow) && svc.BuildPlan(waitNow, user, null, null, false).Error is not null,
            $"{waitStatus.State} {waitStatus.Message} {reported.Count} {waitFiles} {svc.FilesChanging(waitNow)} {waitFor.Elapsed.TotalSeconds:0.0} s");
        listRows.Measure();
        listRows.Look(listRoot, recursive: true);
        listIndex.Invalidate();
        var waitMoved = await lister.ApplyPendingAsync(listIndex.GetBooks());
        waitNow = listIndex.GetBooks().Single(b => b.Title == waitBook.Title);
        Check($"new files Jellyfin doesn't list at once ({how}): the places move after its scan, and the book plays again",
            Place(waitNow) == "file 2 at 20.0" && svc.BuildPlan(waitNow, user, null, null, false).Error is null, $"{waitMoved} {Place(waitNow)}");
    }

    // The server restarted before Jellyfin had listed them: what it was told of the folder is lost, so it is told again.
    var restartDir = Path.Combine(listRoot, "Author", "Listed Each");
    // Of one new file, of the folder above, where Jellyfin lists it: listed in its own, it would be another item at the next scan.
    var restartData = DataDirWith(("combine-pending.json", JsonSerializer.Serialize(new[]
    {
        new M4bCombiner.PendingMigration { NewPaths = new() { Path.Combine(restartDir, "01 New.m4b"), Path.Combine(restartDir, "02 New.m4b") }, OldBookId = Guid.NewGuid() },
        new M4bCombiner.PendingMigration { NewPaths = new() { Path.Combine(listRoot, "Author", "Listed One", "Listed One.m4b") }, OldBookId = Guid.NewGuid() }
    })));
    reported.Clear();
    using (var restarted = LateCombiner(restartData, of: listIndex))
    {
        await restarted.StartAsync(default);
        Check("the server started again before Jellyfin listed a book's new files: Jellyfin is told of the folder", reported.SequenceEqual(new[] { restartDir, Path.Combine(listRoot, "Author") }), string.Join(",", reported));
        await restarted.StopAsync(default);
    }

    // The match picked in Identify goes on the new files, new items to Jellyfin, before Jellyfin first looks them up
    // (dogear-bug-match-forgotten-by-convert). It is saved, as Jellyfin reads an item in a disc folder again before that. It
    // was picked while the job ran, the last time as everyone's places had just been recorded: the job then asks who plays.
    // Jellyfin keeps the book's folder in memory as it was before the picks (BookService.SavedItem).
    var unmatched = await ListedBook("Listed Match", (".mp3", mp3Tone), (".mp3", mp3Tone));
    var (picks, unmatchedRow) = (0, (Folder)listRows.WithId(unmatched.Id)!); // ! : listed above
    var unmatchedKept = new Folder { Id = unmatchedRow.Id, Path = unmatchedRow.Path };
    inMemory[unmatchedRow.Id] = unmatchedKept;
    asSessionsAsked = () => unmatchedRow.ProviderIds = new() { [ProviderKeys.Match] = $"OpenLibrary:OL{++picks}W", ["Imdb"] = "tt1" };
    var (matchStatus, matchNow) = await Change(unmatched, false);
    asSessionsAsked = null;
    inMemory.Remove(unmatchedRow.Id);
    Check("a converted book's new files have the match their book had, and no other id",
        matchStatus.State == "done" && matchNow is { Files.Count: 2 } && matchNow.Files.All(f => f.ProviderIds is { Count: 1 } ids && ids[ProviderKeys.Match] == $"OpenLibrary:OL{picks}W"),
        $"{matchStatus.State} {matchStatus.Message} {string.Join(",", matchNow?.Files.Select(f => $"{f.ProviderIds?.Count} {f.GetProviderId(ProviderKeys.Match)}") ?? [])}, pick {picks}");

    // Combined, what the book's record puts on the new file names the narrators the book showed, when it names none itself.
    // As the places have been recorded, before the files move, meanwhile runs; as the first file is encoded, encoding does.
    async Task<(string Status, BookOverride? Record)> Voiced(string title, Action<Book, BaseItem> given, Action<Book, BaseItem>? meanwhile = null, Action<Book, BaseItem>? encoding = null, int files = 2)
    {
        var book = await ListedBook(title, Enumerable.Repeat((".mp3", mp3Tone), files).ToArray());
        var row = (BaseItem)listRows.WithId(book.Id)!; // ! : listed above
        keepPeople.Add(book.Files[0].Id);
        peopleOf[book.Files[0].Id] = new();
        given(book, row);
        listIndex.Invalidate();
        var data = DataDirWith();
        var encodes = Fake<MediaBrowser.Controller.MediaEncoding.IMediaEncoder>.Create((m, a) =>
        {
            if (m.Name == "get_EncoderPath") { (var now, encoding) = (encoding, null); now?.Invoke(book, row); }
            return m.Invoke(encoder, a);
        });
        using var voicing = LateCombiner(data, with: encodes, of: listIndex, listing: ListingWith(libMonitor, listLibrary));
        await voicing.StartAsync(default);
        asSessionsAsked = () =>
        {
            if (meanwhile is { } now && ReadOnce<List<M4bCombiner.PendingMigration>>(PathsAt(data), "combine-pending.json") is { Count: > 0 }) { meanwhile = null; now(book, row); }
        };
        var (status, made) = await Change(book, files > 1, by: voicing);
        (asSessionsAsked, failPeopleOf) = (null, null);
        await voicing.StopAsync(default);
        return ($"{status.State} {status.Message} left {(meanwhile is null ? "" : "meanwhile")}{(encoding is null ? "" : "encoding")}", made is null ? null : overrides.Get(made.Key));
    }

    void Matched(BaseItem row, string id, string? narrator = null) =>
        row.ProviderIds = narrator is null ? new() { [ProviderKeys.Match] = "Audible:" + id } : new() { [ProviderKeys.Match] = "Audible:" + id, [ProviderKeys.Narrators] = narrator };
    void OfFile(Book book, string name) => peopleOf[book.Files[0].Id] = new() { new PersonInfo { Name = name, Type = PersonKind.Narrator } };
    void Unnamed(Book book, string id, bool owed = false) =>
        overrides.Update(book.Key, o => { o ??= new(); o.Pick(PickedMatch.Of(new BookCandidate { Source = "Audible", Id = id, Title = "Voiced" }, coverSaved: false), owed); return o; });
    void VoicedIs(string what, (string Status, BookOverride? Record) made, string expected)
    {
        var said = made.Record is null ? "no record" : $"{made.Record.Match?.Id} [{string.Join(",", (made.Record.HasItemEdits ? made.Record.Narrators : made.Record.Match?.Narrators) ?? [])}]";
        Check("a combined book's narrators, " + what, made.Status.StartsWith("done ", StringComparison.Ordinal) && made.Status.EndsWith(" left ", StringComparison.Ordinal) && said == expected, $"{made.Status} | {said}");
    }

    VoicedIs("a match picked meanwhile that names none: not the ones of the match before",
        await Voiced("Voice Repicked", (_, row) => Matched(row, "B0FIRST001", "First Voice"), (b, row) => { Matched(row, "B0SECOND01"); Unnamed(b, "B0SECOND01"); }), "B0SECOND01 []");
    VoicedIs("...its files' still, which have no match",
        await Voiced("Voice Repicked Tagged", (b, row) => { Matched(row, "B0FIRST001", "First Voice"); OfFile(b, "Tag Reader"); }, (b, row) => { Matched(row, "B0SECOND01"); Unnamed(b, "B0SECOND01"); }), "B0SECOND01 [Tag Reader]");
    VoicedIs("the same match picked again meanwhile, which drops the edit: not the edit's",
        await Voiced("Voice Undone", (b, row) =>
        {
            Matched(row, "B0FIRST001");
            overrides.Set(b.Key, new BookOverride { HasItemEdits = true, Narrators = new[] { "Typed Voice" } });
        }, (b, _) => Unnamed(b, "B0FIRST001")), "B0FIRST001 []");
    VoicedIs("a picked match that names none, still owed to its item: its files'",
        await Voiced("Voice Owed", (b, _) => { Unnamed(b, "B0FIRST001", owed: true); OfFile(b, "Tag Reader"); }), "B0FIRST001 [Tag Reader]");
    VoicedIs("an edit without any, and Jellyfin's database busy once it is encoded: its files'",
        await Voiced("Voice Busy", (b, _) => { overrides.Set(b.Key, new BookOverride { HasItemEdits = true, Overview = "Edited." }); OfFile(b, "Tag Reader"); },
            encoding: (b, _) => { b.Files[0].DateLastSaved = DateTime.UtcNow.AddMinutes(1); ((BaseItem)listRows.WithId(b.Files[0].Id)!).DateLastSaved = b.Files[0].DateLastSaved; failPeopleOf = b.Files[0].Id; }), " [Tag Reader]"); // ! : not moved yet
    // A book of one file, converted: its item has the people itself.
    void PickedNone(Book book, BaseItem row) { Matched(row, "B0SECOND01"); Unnamed(book, "B0SECOND01"); peopleOf[book.Files[0].Id] = new(); }
    VoicedIs("one file, a match picked as it is encoded that names none: none", await Voiced("Voice One Picked", (b, _) => OfFile(b, "Tag Reader"), encoding: PickedNone, files: 1), "B0SECOND01 []");
    VoicedIs("...picked just before the files move", await Voiced("Voice One Late", (b, _) => OfFile(b, "Tag Reader"), PickedNone, files: 1), "B0SECOND01 []");
    VoicedIs("one file, an edit without any, and one named in Jellyfin's own editor as it is encoded: that one",
        await Voiced("Voice One Named", (b, _) => overrides.Set(b.Key, new BookOverride { HasItemEdits = true, Overview = "Edited." }), encoding: (b, _) => OfFile(b, "Jellyfin's Own"), files: 1), " [Jellyfin's Own]");
    VoicedIs("one file, the picked match's narrator taken off in Jellyfin's own editor, then edited: none",
        await Voiced("Voice One Taken Off", (b, row) =>
        {
            Matched(row, "B0FIRST001");
            var named = new BookCandidate { Source = "Audible", Id = "B0FIRST001", Title = "Voiced", Narrators = { "First Voice" } };
            overrides.Set(b.Key, new BookOverride { Match = PickedMatch.Of(named, coverSaved: false), HasItemEdits = true, Overview = "Edited." });
        }, files: 1), "B0FIRST001 []");
    await lister.StopAsync(default);
}

// The server stopped in a change's commit, and started before the drive with the books is there (its mount point is an
// empty folder): the change is undone once the drive is there, not taken for one whose files are all gone.
var awayRoot = Path.Combine(cvWork, "away");
var awayBook = Path.Combine(awayRoot, "Author", "Cut");
var awayAside = Path.Combine(awayBook, M4bCombiner.OriginalsFolder);
Directory.CreateDirectory(awayAside);
File.WriteAllText(Path.Combine(awayAside, "01 One.mp3"), "one");
File.WriteAllText(Path.Combine(awayBook, "02 Two.mp3"), "two");
File.WriteAllText(Path.Combine(awayBook, "Cut.m4b.abp-partial"), "half");
var awayLibrary = Fake<ILibraryManager>.Create((m, a) => m.Name switch
{
    "GetVirtualFolders" => new List<VirtualFolderInfo> { new() { Name = "Away", ItemId = Guid.NewGuid().ToString("N"), CollectionType = CollectionTypeOptions.books, Locations = new[] { awayRoot } } },
    "GetItemList" => new List<BaseItem>(),
    _ when m.Name.StartsWith("add_") || m.Name.StartsWith("remove_") => null, // the library's own events stay the main fake's
    _ => Common(m, a)
});
using (var awayIndex = new BookIndex(awayLibrary, overrides, NullLogger<BookIndex>.Instance))
{
    var awayJob = KilledJob((awayBook, new[] { "01 One.mp3", "02 Two.mp3" }.Select(f => Path.Combine(awayBook, f)).ToArray(),
        new[] { Path.Combine(awayBook, "Cut.m4b") }, new[] { Path.Combine(awayBook, "Cut.m4b.abp-partial") }, string.Empty), committing: true);
    var awayData = DataDirWith(("combine-running.json", JsonSerializer.Serialize(awayJob)));
    Directory.Move(awayRoot, awayRoot + "-drive");
    Directory.CreateDirectory(awayRoot);
    using var awayCombiner = LateCombiner(awayData, of: awayIndex);
    await awayCombiner.StartAsync(default);
    var awayStuck = awayCombiner.Stuck();
    var awayOnFile = ReadOnce<M4bCombiner.RunningJob>(PathsAt(awayData), "combine-running.json")?.Folder;
    Directory.Delete(awayRoot);
    Directory.Move(awayRoot + "-drive", awayRoot);
    var awayAfter = awayCombiner.Stuck();
    var awayFiles = string.Join(",", Directory.EnumerateFiles(awayBook, "*", SearchOption.AllDirectories).Select(f => Path.GetRelativePath(awayBook, f)).Order(StringComparer.Ordinal));
    Check("killed in its commit, its drive not there at the next start: the record waits, and the originals are put back once the drive is",
        awayStuck?.Contains("can't be reached", StringComparison.Ordinal) == true && awayOnFile == awayBook && awayAfter is null && awayFiles == "01 One.mp3,02 Two.mp3"
        && ReadOnce<M4bCombiner.RunningJob>(PathsAt(awayData), "combine-running.json") is null, $"{awayStuck} | {awayOnFile} | {awayAfter} | {awayFiles}");
    await awayCombiner.StopAsync(default);

    // An undo that couldn't put every original back (something else is in one's place), its drive gone later: its record
    // stays, as the originals are out of their folder only because the drive is.
    Directory.CreateDirectory(awayAside);
    File.WriteAllText(Path.Combine(awayAside, "01 One.mp3"), "one");
    var undoData = DataDirWith(("combine-running.json", JsonSerializer.Serialize(new M4bCombiner.RunningJob
    {
        Folder = awayBook, Committing = true, Undoing = true, Originals = { new M4bCombiner.RunningMove { From = Path.Combine(awayBook, "01 One.mp3"), To = Path.Combine(awayAside, "01 One.mp3") } }
    })));
    using var undoCombiner = LateCombiner(undoData, of: awayIndex);
    await undoCombiner.StartAsync(default);
    var undoStuck = undoCombiner.Stuck() is not null;
    Directory.Move(awayRoot, awayRoot + "-drive");
    Directory.CreateDirectory(awayRoot);
    var undoAway = undoCombiner.Stuck();
    Directory.Delete(awayRoot);
    Directory.Move(awayRoot + "-drive", awayRoot);
    var undoBack = undoCombiner.Stuck() is not null;
    File.Delete(Path.Combine(awayAside, "01 One.mp3"));
    Check("an undo left with an original aside, its drive gone later: its record stays until the originals are out of their folder",
        undoStuck && undoAway is not null && undoBack && undoCombiner.Stuck() is null, $"{undoStuck} | {undoAway} | {undoBack} | {undoCombiner.Stuck()}");
    await undoCombiner.StopAsync(default);

    // An undo as the drive is gone too: what is still to put back is on record all the same, and put back at the next start.
    Directory.CreateDirectory(awayAside);
    File.WriteAllText(Path.Combine(awayAside, "01 One.mp3"), "one");
    var droppedData = DataDirWith();
    using var droppedCombiner = LateCombiner(droppedData, of: awayIndex);
    await droppedCombiner.StartAsync(default);
    Directory.Move(awayRoot, awayRoot + "-drive");
    Directory.CreateDirectory(awayRoot);
    typeof(M4bCombiner).GetMethod("KeepUndo", BindingFlags.Instance | BindingFlags.NonPublic)!.Invoke(droppedCombiner, new object[] { awayJob }); // ! : it has one
    var droppedKept = ReadOnce<M4bCombiner.RunningJob>(PathsAt(droppedData), "combine-running.json")?.Originals.Count;
    var droppedAway = droppedCombiner.Stuck();
    Directory.Delete(awayRoot);
    Directory.Move(awayRoot + "-drive", awayRoot);
    Check("an undo whose drive is gone: the originals to put back stay on record, and nothing else starts", droppedKept == 2 && droppedAway is not null && droppedCombiner.Stuck() is not null,
        $"{droppedKept} {droppedAway} {droppedCombiner.Stuck()}");
    await droppedCombiner.StopAsync(default);
    File.Delete(Path.Combine(awayAside, "01 One.mp3"));

    // The drive away, and its library left out in DogEar's settings, or the library list not read: still away.
    Directory.Move(awayRoot, awayRoot + "-drive");
    Directory.CreateDirectory(awayRoot);
    var pickedBefore = Jellyfin.Plugin.DogEar.Plugin.Config.LibraryIds;
    Jellyfin.Plugin.DogEar.Plugin.Config.LibraryIds = new[] { Guid.NewGuid() };
    awayIndex.Invalidate();
    var leftOut = awayIndex.OutOfReach(awayBook);
    Jellyfin.Plugin.DogEar.Plugin.Config.LibraryIds = pickedBefore;
    var unreadLibrary = Fake<ILibraryManager>.Create((m, a) => m.Name == "GetVirtualFolders" ? throw new InvalidOperationException("database is locked")
        : m.Name.StartsWith("add_") || m.Name.StartsWith("remove_") ? null : Common(m, a));
    using var unreadIndex = new BookIndex(unreadLibrary, overrides, NullLogger<BookIndex>.Instance);
    Check("a drive that is away: also with its library left out in the settings, or the library list not read", leftOut && unreadIndex.OutOfReach(awayBook), $"{leftOut} {unreadIndex.OutOfReach(awayBook)}");
    Directory.Delete(awayRoot);
    Directory.Move(awayRoot + "-drive", awayRoot);

    // Its folder gone for good, and with it all its library had: the reason says what lets it go, which works.
    var lostBook = Path.Combine(awayRoot, "Author", "Gone");
    var lostData = DataDirWith(("combine-running.json", JsonSerializer.Serialize(KilledJob((lostBook, new[] { Path.Combine(lostBook, "01.mp3") },
        new[] { Path.Combine(lostBook, "Gone.m4b") }, new[] { Path.Combine(lostBook, "Gone.m4b.abp-partial") }, string.Empty), committing: true))));
    Directory.Delete(awayRoot, true);
    Directory.CreateDirectory(awayRoot);
    using var lostCombiner = LateCombiner(lostData, of: awayIndex);
    await lostCombiner.StartAsync(default);
    var lostStuck = lostCombiner.Stuck();
    Directory.CreateDirectory(Path.Combine(awayRoot, "New"));
    Check("killed in its commit, its folder gone for good and its library empty: the reason says how to let it go",
        lostStuck?.Contains("make an empty folder in the library's folder", StringComparison.Ordinal) == true && lostCombiner.Stuck() is null, $"{lostStuck} | {lostCombiner.Stuck()}");
    await lostCombiner.StopAsync(default);
}

// Between a change and the scan that finds the new file, the book page still has the old files: what is marked there
// moves along.
foreach (var (what, act, wanted) in new (string, Action<Book>, string)[]
{
    ("marked played", b => svc.MarkFinished(b, user), "True"),
    ("marked unplayed", b => svc.MarkUnplayed(b, user), "none"),
    ("given a place", b => svc.SetPosition(b, user, TimeSpan.FromMinutes(14).Ticks), "14"),
    ("left alone", _ => { }, "2")
})
{
    var (sinceA, sinceB) = (FileItem($"/away/{what}/1.mp3", 600), FileItem($"/away/{what}/2.mp3", 600));
    var sinceRep = new Folder { Id = Guid.NewGuid(), Path = "/away/" + what, Name = what };
    var sinceOld = new Book { Key = sinceRep.Path, Id = sinceRep.Id, LibraryIds = [libId], Representative = sinceRep, Files = new[] { sinceA, sinceB }, Title = what, FolderTitle = what, FolderPath = sinceRep.Path, DateAdded = DateTime.UtcNow, Keys = new FileKey?[] { null, null } };
    store.Set(user.Id, sinceA.Id, TimeSpan.FromMinutes(2).Ticks, false);
    var sinceNew = Path.Combine(cvWork, what + ".m4b");
    File.WriteAllBytes(sinceNew, new byte[10]);
    var since = new M4bCombiner.PendingMigration { NewPath = sinceNew, NewPaths = { sinceNew }, OldBookId = sinceOld.Id, OldFileIds = { sinceA.Id, sinceB.Id }, OldStarts = { 0, TimeSpan.FromMinutes(10).Ticks } };
    since.Positions.Add(new M4bCombiner.PendingPosition { UserId = user.Id, BookPositionTicks = TimeSpan.FromMinutes(2).Ticks, LastActivityUtc = DateTime.UtcNow });
    await Task.Delay(20);
    act(sinceOld);
    var sinceCombiner = LateCombiner(DataDirWith(("combine-pending.json", JsonSerializer.Serialize(new[] { since }))));
    await sinceCombiner.StartAsync(default);
    var sinceItem = FileItem(sinceNew, 1200, what);
    var sinceApplied = await sinceCombiner.ApplyPendingAsync(new[] { OneFileBook(sinceItem, "/away/" + what, what) });
    await sinceCombiner.StopAsync(default);
    Release(sinceCombiner);
    var sinceNow = store.Get(user.Id, sinceItem.Id) is { } at ? at.F ? "True" : $"{TimeSpan.FromTicks(at.P).TotalMinutes}" : "none";
    Check($"migration: a book {what} between its change and the scan", sinceApplied == 1 && sinceNow == wanted, $"{sinceApplied} {sinceNow}, wanted {wanted}");
}

// Files converted each on their own, the second kept as it was, and a listener who starts from the wrong place before the
// scan, the file with the right one not listed yet: the place recorded with the change (minute `from` of the book; 20:
// finished) comes back, however much was heard. And chapters aren't edited meanwhile, unless the old files were put back by hand.
foreach (var (what, from, to, ended) in new[]
{
    ("a new file started", 12.0, 0.25, false),
    ("6 minutes of a new file heard", 12.0, 6.0, false),
    ("a file it kept started", 7.0, 10.25, false),
    ("a file it kept played to its end", 7.0, 10.5, true),
    ("a finished book started again", 20.0, 0.25, false)
})
{
    var (onA, onB) = (FileItem(Path.Combine(cvWork, "On 1.mp3"), 600), FileItem(Path.Combine(cvWork, "On 2.mp3"), 600));
    var onRep = new Folder { Id = Guid.NewGuid(), Path = "/away/On", Name = "On" };
    Book OnBook(params BaseItem[] files) => new() { Key = onRep.Path, Id = onRep.Id, LibraryIds = [libId], Representative = onRep, Files = files, Title = "On", FolderTitle = "On", FolderPath = onRep.Path, DateAdded = DateTime.UtcNow, Keys = files.Select(_ => (FileKey?)null).ToList() };
    var onNew = Path.Combine(cvWork, "On 1.m4b");
    File.WriteAllBytes(onNew, new byte[10]);
    File.WriteAllBytes(onB.Path, new byte[10]);
    var onItem = FileItem(onNew, 600);
    var finished = from == 20;
    store.Set(user.Id, from >= 10 ? onB.Id : onA.Id, TimeSpan.FromMinutes(finished ? 10 : from % 10).Ticks, finished);
    var on = new M4bCombiner.PendingMigration { NewPath = onNew, NewPaths = { onNew, onB.Path }, OldBookId = onRep.Id, OldFileIds = { onA.Id, onB.Id }, OldStarts = { 0, TimeSpan.FromMinutes(10).Ticks } };
    on.Positions.Add(new M4bCombiner.PendingPosition { UserId = user.Id, BookPositionTicks = TimeSpan.FromMinutes(from).Ticks, Finished = finished, LastActivityUtc = DateTime.UtcNow });
    await Task.Delay(20);
    store.Set(user.Id, to >= 10 ? onB.Id : onItem.Id, TimeSpan.FromMinutes(to % 10).Ticks, ended, playedOn: "phone");
    var onCombiner = LateCombiner(DataDirWith(("combine-pending.json", JsonSerializer.Serialize(new[] { on }))));
    await onCombiner.StartAsync(default);
    var onHeld = svc.EditChapters(OnBook(onA, onB), new[] { Ce(0, 0, "One"), Ce(1, 0, "Two") });
    var onHeldOther = svc.EditChapters(OnBook(onB, onA), new[] { Ce(0, 0, "Two"), Ce(1, 0, "One") }); // its files in another order now
    File.WriteAllBytes(onA.Path, new byte[10]);
    var onBack = svc.EditChapters(OnBook(onA, onB), new[] { Ce(0, 0, "One"), Ce(1, 0, "Two") });
    File.Delete(onA.Path);
    // Listed in part, as disc folders can be: the new file beside an old one that is gone. And all listed, the file kept as
    // it was one Jellyfin never measured: nothing to wait for.
    var onPart = svc.FilesChanging(OnBook(onItem, onA));
    var onKept = new AudioBook { Id = onB.Id, Path = onB.Path };
    var onNever = svc.FilesChanging(OnBook(onItem, onKept));
    var onUnread = svc.FilesChanging(OnBook(new AudioBook { Id = onItem.Id, Path = onItem.Path }, onB));
    var onOther = svc.FilesChanging(OnBook(FileItem(Path.Combine(cvWork, "Gone.mp3"), 600)));
    await onCombiner.ApplyPendingAsync(new[] { OnBook(onItem, onB) });
    var onFree = svc.EditChapters(OnBook(onItem, onB), new[] { Ce(0, 0, "One"), Ce(1, 0, "Two") });
    await onCombiner.StopAsync(default);
    Release(onCombiner);
    var onResume = svc.GetResume(OnBook(onItem, onB), user);
    var onPlace = onResume.IsFinished ? "finished" : $"{TimeSpan.FromTicks(onResume.BookPositionTicks).TotalMinutes}";
    var onWanted = finished ? "finished" : $"{from}";
    Check($"migration: {what} between the change and the scan: the place before the change comes back",
        onPlace == onWanted, $"{onPlace}, wanted {onWanted}");
    Check("chapters can't be edited between a change and the scan that finds the new files", onHeld?.StartsWith("The book's files are being changed", StringComparison.Ordinal) == true && onHeldOther == onHeld && onFree is null, $"{onHeld} | {onHeldOther} | {onFree}");
    Check("...but once the old files are put back by hand", onBack is null, onBack);
    Check("a book isn't played while a new file isn't listed or measured, the others being so; one with a kept file Jellyfin never measured is, and so is another book",
        (onPart, onUnread, onNever, onOther) == (true, true, false, false), $"{onPart} {onUnread} {onNever} {onOther}");
    overrides.Set(onRep.Path, new BookOverride());
}

// The same for a listener who heard files 1 and 2 of 3 before DogEar (only Jellyfin knows), then marks file 1 played: the
// place recorded with the change stands, and so do the played marks of files converted each on their own.
foreach (var each in new[] { false, true })
{
    var before = Enumerable.Range(1, 3).Select(n => FileItem($"/away/Before {each}/{n}.mp3", 600)).ToArray();
    var beforeNew = Enumerable.Range(1, each ? 3 : 1).Select(n => Path.Combine(cvWork, $"before {each} {n}.m4b")).ToList();
    beforeNew.ForEach(f => File.WriteAllBytes(f, new byte[10]));
    var beforeId = Guid.NewGuid();
    var known = new M4bCombiner.PendingMigration { NewPath = beforeNew[0], NewPaths = beforeNew, OldBookId = beforeId, OldFileIds = before.Select(f => f.Id).ToList(), OldStarts = { 0, TimeSpan.FromMinutes(10).Ticks, TimeSpan.FromMinutes(20).Ticks } };
    known.Positions.Add(new M4bCombiner.PendingPosition { UserId = user.Id, BookPositionTicks = TimeSpan.FromMinutes(20).Ticks, LastActivityUtc = DateTime.UtcNow.AddDays(-3) });
    known.JellyfinOnly.AddRange(new[] { 0, 1 }.Select(n => new M4bCombiner.PendingFile { UserId = user.Id, FileIndex = n, Finished = true, HeardUtc = DateTime.UtcNow.AddDays(-3) }));
    if (each)
    {
        known.Played.AddRange(new[] { 0, 1 }.Select(n => new M4bCombiner.PendingPlayed { UserId = user.Id, FileIndex = n, PlayCount = 1, LastPlayedUtc = DateTime.UtcNow.AddDays(-3) }));
    }

    await Task.Delay(20);
    store.Set(user.Id, before[0].Id, before[0].RunTimeTicks!.Value, true); // as WatchState takes Jellyfin's own Mark played
    var knownCombiner = LateCombiner(DataDirWith(("combine-pending.json", JsonSerializer.Serialize(new[] { known }))));
    await knownCombiner.StartAsync(default);
    var beforeItems = beforeNew.Select(f => FileItem(f, each ? 600 : 1800)).ToList();
    var beforeBook = new Book { Key = "/away/Before", Id = beforeId, LibraryIds = [libId], Representative = beforeItems[0], Files = beforeItems, Title = "Before", FolderTitle = "Before", FolderPath = "/away/Before", DateAdded = DateTime.UtcNow };
    await knownCombiner.ApplyPendingAsync(new[] { beforeBook });
    await knownCombiner.StopAsync(default);
    Release(knownCombiner);
    var (beforePlace, beforeMark) = (svc.GetResume(beforeBook, user).BookPositionTicks, !each || userData.GetValueOrDefault((user.Id, beforeItems[1].Id))?.Played == true);
    Check($"migration: one file marked played before the scan, others known to Jellyfin alone{(each ? ", converted each" : "")}: the rest stays as recorded",
        beforePlace == TimeSpan.FromMinutes(20).Ticks && beforeMark, $"{TimeSpan.FromTicks(beforePlace).TotalMinutes} {beforeMark}");
}

// A combine's record says what only Jellyfin knew. Then, before the scan: file 1 of a book Jellyfin marks played without a
// date is marked unplayed (it isn't heard now), and file 3 of a book started there is (nothing of it is heard any more).
foreach (var (what, played, unmarked) in new[] { ("played long ago", new[] { 0, 1, 2 }, 0), ("started at file 3", new[] { 2 }, 2) })
{
    var onlyOld = BookOf("/away/" + what, Enumerable.Range(1, 3).Select(n => $"/away/{what}/{n}.mp3"));
    foreach (var n in played)
    {
        userData[(user.Id, onlyOld.Files[n].Id)] = new UserItemData { Key = $"{what} {n}", Played = true };
    }

    var onlyNew = Path.Combine(cvWork, what + ".m4b");
    File.WriteAllBytes(onlyNew, new byte[10]);
    var recorder = LateCombiner(DataDirWith());
    await recorder.StartAsync(default);
    typeof(M4bCombiner).GetMethod("RecordMigration", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)! // ! : there
        .Invoke(recorder, new object[] { onlyOld, new[] { onlyNew }, Guid.NewGuid(), (Func<int, long>)onlyOld.StartOf, ((string?)null, Array.Empty<string>()) });
    await Task.Delay(20);
    store.Remove(user.Id, new[] { onlyOld.Files[unmarked].Id }); // as WatchState takes Jellyfin's own Mark unplayed
    var onlyItem = FileItem(onlyNew, 180, what);
    await recorder.ApplyPendingAsync(new[] { OneFileBook(onlyItem, "/away/" + what, what) });
    await recorder.StopAsync(default);
    Release(recorder);
    var onlyNow = svc.GetResume(OneFileBook(onlyItem, "/away/" + what, what), user);
    Check($"migration: a book only Jellyfin knows, {what}, one file marked unplayed before the scan: {(unmarked == 0 ? "not heard just now" : "not started")}",
        unmarked == 0 ? onlyNow.IsFinished && onlyNow.LastActivityUtc is null : !onlyNow.IsStarted, $"{onlyNow.IsStarted} {onlyNow.IsFinished} {onlyNow.BookPositionTicks} {onlyNow.LastActivityUtc}");
}

Directory.Delete(cvWork, true);

// ---------- Audible: an ASIN Audnexus doesn't know (or Audnexus down) is looked up in the catalog, never in a loop
var asinHttp = new RouteHandler(new Dictionary<string, string>
{
    ["/1.0/catalog/products/B0TESTASIN"] = """{"product":{"asin":"B0TESTASIN","title":"Catalog Only","authors":[{"name":"Some Author"}],"series":[{"title":"A Series","sequence":"2"}]}}""",
});
ResponseCache.Clear();
var asinSrc = new AudibleSource(Fake<System.Net.Http.IHttpClientFactory>.Create((m, a) => new System.Net.Http.HttpClient(asinHttp, disposeHandler: false)), NullLogger<AudibleSource>.Instance);
var lookup = asinSrc.GetAsync("B0TESTASIN", default);
Check("audible: unknown to Audnexus -> the catalog's own record", await Task.WhenAny(lookup, Task.Delay(5000)) == lookup && lookup.Result is { Title: "Catalog Only", Series: "A Series", SeriesIndex: "2" } && asinHttp.Calls == 2, asinHttp.Calls.ToString());
var nowhere = asinSrc.GetAsync("B0NOWHERE1", default);
Check("audible: unknown everywhere -> nothing, after two requests (no endless loop)", await Task.WhenAny(nowhere, Task.Delay(5000)) == nowhere && nowhere.Result is null && asinHttp.Calls == 4, asinHttp.Calls.ToString());
var byAsin = await asinSrc.SearchAsync("B0TESTASIN", null, default);
Check("audible: searching for an ASIN finds the book", byAsin.Count == 1 && byAsin[0].Asin == "B0TESTASIN");

// ---------- the index: a library change that arrives during a rebuild isn't lost
BookIndex.MinRebuildInterval = TimeSpan.FromMilliseconds(50);
await Task.Delay(100);
index.GetBooks();
await Task.Delay(200);
var rebuildsBefore = rebuilds;
duringItemList = () => Raise("ItemUpdated", new ItemChangeEventArgs { Item = new Folder { Path = Root + "/Andy Weir" } });
index.Invalidate();
index.GetBooks(); // rebuilds; a change lands while it reads the library
await Task.Delay(100);
index.GetBooks(); // so it rebuilds once more
await Task.Delay(200);
Check("index: a change during a rebuild keeps it dirty", rebuilds == rebuildsBefore + 2, $"{rebuildsBefore} -> {rebuilds}");
index.GetBooks();
await Task.Delay(200);
Check("index: then settles", rebuilds == rebuildsBefore + 2);

// ---------- the index: readers don't wait for a rebuild after a library change, only for one Invalidate asked for
await Task.Delay(100);
var gate = new ManualResetEventSlim(false);
var listing = new ManualResetEventSlim(false);
duringItemList = () => { listing.Set(); gate.Wait(10000); };
Raise("ItemUpdated", new ItemChangeEventArgs { Item = new Folder { Path = Root + "/Andy Weir" } });
var slowBuild = Task.Run(() => index.GetBooks());
listing.Wait(5000);
var readTimer = System.Diagnostics.Stopwatch.StartNew();
var during = index.GetBooks();
Check("index: a read during a rebuild for a library change doesn't wait for it", readTimer.ElapsedMilliseconds < 2000 && during.Count > 0 && !slowBuild.IsCompleted, readTimer.ElapsedMilliseconds + " ms");
index.Invalidate();
var forcedRead = Task.Run(() => index.GetBooks());
await Task.Delay(300);
Check("index: a read after Invalidate waits for the rebuild", !forcedRead.IsCompleted);
gate.Set();
Check("index: both then finish", await Task.WhenAny(Task.WhenAll(slowBuild, forcedRead), Task.Delay(10000)) is var done && done != null && slowBuild.IsCompleted && forcedRead.IsCompleted);
BookIndex.MinRebuildInterval = TimeSpan.FromSeconds(5);

// ---------- the index: a rebuild that fails keeps the last list and isn't retried on every request
failItemList = true;
var listsBefore = audioItemLists;
index.Invalidate();
var kept = index.GetBooks(); // the asked-for rebuild fails
for (var i = 0; i < 5; i++) { index.GetBooks(); }
Check("index: a failed rebuild keeps the last list, and waits before trying again", kept.Count > 0 && audioItemLists == listsBefore + 1, $"{audioItemLists - listsBefore} attempts");
failItemList = false;
index.Invalidate();
Check("index: asked again, it rebuilds", index.GetBooks().Count == kept.Count && audioItemLists == listsBefore + 2, $"{audioItemLists - listsBefore} attempts");

// ---------- listening to a finished multi-file book again
var againFolder = new Folder { Id = Guid.NewGuid(), Path = $"{Root}/Ann Leckie/Ancillary Justice", Name = "Ancillary Justice", DateLastRefreshed = readByJellyfin };
var againFiles = Enumerable.Range(1, 3).Select(n => { var x = Ab($"{Root}/Ann Leckie/Ancillary Justice/0{n} Part {n}.mp3", 30, name: "Part " + n); x.Size = 33_000_000 + n; return x; }).ToList();
folders.Add(againFolder);
allItems.AddRange(againFiles);
index.Invalidate();
var relisten = index.FindByAnyId(againFiles[0].Id)!;
svc.MarkFinished(relisten, user);
await Task.Delay(20);
PlaybackStopEventArgs Stop(BaseItem item, double? minutes, bool completed = false, SessionInfo? on = null, string? playSessionId = null) => new() { Item = item, Users = new List<User> { user }, PlaybackPositionTicks = minutes is double m ? TimeSpan.FromMinutes(m).Ticks : null, PlayedToCompletion = completed, Session = on ?? session, PlaySessionId = playSessionId };
Raise("PlaybackProgress", Prog(againFiles[0], 12)); // part 1 again, past its first seconds
rp = svc.GetResume(relisten, user);
Check("listening again: in progress in part 1", rp.IsStarted && !rp.IsFinished && rp.FileIndex == 0 && rp.PositionTicks == TimeSpan.FromMinutes(12).Ticks, $"{rp.IsFinished} {rp.FileIndex} {rp.PositionTicks}");
await Task.Delay(20);
Raise("PlaybackStopped", Stop(againFiles[0], 30, completed: true)); // to its end: part 2 is next, finished on the first listen
rp = svc.GetResume(relisten, user);
Check("listening again: a part's end is not the book's end", !rp.IsFinished && rp.FileIndex == 1 && rp.PositionTicks == 0, $"{rp.IsFinished} {rp.FileIndex} {rp.PositionTicks}");
Check("listening again: still on Continue Listening", Home(50, true).ContinueListening.Any(b => b.Id == relisten.Id));
await Task.Delay(20);
Raise("PlaybackProgress", Prog(againFiles[1], 0.05)); // stopped in part 2's first seconds (or paused at the end of part 1)
Raise("PlaybackStopped", Stop(againFiles[1], 0.05));
var againPlan = svc.BuildPlan(relisten, user, null, null, false);
Check("listening again: Play goes on from part 2, not the beginning", !svc.GetResume(relisten, user).IsFinished && againPlan.StartIndex == 1, $"{againPlan.StartIndex} {againPlan.StartPositionTicks}");
await Task.Delay(20);
Raise("PlaybackStopped", Stop(againFiles[1], 30, completed: true));
await Task.Delay(20);
Raise("PlaybackProgress", Prog(againFiles[2], 5));
Check("listening again: on to part 3", svc.GetResume(relisten, user) is { IsFinished: false, FileIndex: 2 });
await Task.Delay(20);
Raise("PlaybackStopped", Stop(againFiles[2], 30, completed: true));
Check("listening again: the last part's end finishes the book again", svc.GetResume(relisten, user).IsFinished);
// A client reporting a failed start (Failed: no position, not a completion; SessionManager.cs v12.4 lines 1176-1181) has no
// place to record: the finished book stays finished (dogear-bug-failed-stop-reopens-book).
await Task.Delay(20);
Raise("PlaybackStopped", Stop(againFiles[1], null));
rp = svc.GetResume(relisten, user);
Check("a failed start's Stop, with no position, leaves a finished book finished", rp.IsFinished && !Home(50, true).ContinueListening.Any(b => b.Id == relisten.Id), $"{rp.IsFinished} {rp.FileIndex} {rp.PositionTicks}");

// a book finished on one listen and picked up again in the middle (a chapter of part 2): from there on
svc.MarkFinished(relisten, user);
await Task.Delay(20);
Raise("PlaybackProgress", Prog(againFiles[1], 3));
await Task.Delay(20);
Raise("PlaybackStopped", Stop(againFiles[1], 30, completed: true));
rp = svc.GetResume(relisten, user);
Check("listening again from the middle: goes on to part 3", !rp.IsFinished && rp.FileIndex == 2, $"{rp.IsFinished} {rp.FileIndex}");

// a first listen is unchanged: going back to hear part 1 again doesn't touch the parts after it
svc.ResetProgress(relisten, user);
Raise("PlaybackStopped", Stop(againFiles[0], 30, completed: true));
await Task.Delay(20);
Raise("PlaybackStopped", Stop(againFiles[1], 30, completed: true));
await Task.Delay(20);
Raise("PlaybackProgress", Prog(againFiles[2], 10));
await Task.Delay(20);
Raise("PlaybackProgress", Prog(againFiles[0], 4));
Check("first listen: going back leaves later parts finished", store.Get(user.Id, againFiles[1].Id)!.F && store.Get(user.Id, againFiles[2].Id)!.P == TimeSpan.FromMinutes(10).Ticks);

// ---------- Play from beginning: the place is cleared once the book really starts, not when asked
var placeBefore = svc.GetResume(relisten, user).BookPositionTicks;
void Started(BaseItem file, SessionInfo? on = null, string? playId = null, double? minutes = 0)
{
    svc.RecordIntent(user.Id, svc.BuildPlan(relisten, user, null, null, true)); // the plugin's own play: no auto-resume
    Raise("PlaybackStart", new PlaybackStartEventArgs { Item = file, Users = new List<User> { user }, PlaybackPositionTicks = minutes is double m ? TimeSpan.FromMinutes(m).Ticks : null, Session = on ?? session, PlaySessionId = playId });
}

svc.AwaitStartOver(relisten, user, "dev1"); // asked, but the device can't be reached
Check("start over: nothing cleared until the book plays", placeBefore > 0 && svc.GetResume(relisten, user).BookPositionTicks == placeBefore);
svc.CancelStartOver(relisten, user); // Resume instead
Started(againFiles[0]);
await Task.Delay(100);
Check("start over: a Resume after it cancels it", svc.GetResume(relisten, user).BookPositionTicks == placeBefore);
var playback = new PlaybackController(svc, users, NullLogger<PlaybackController>.Instance) { ControllerContext = controller.ControllerContext };

// A page open since before a combine gave the book another id: what it asks for the old one is answered for the book as it
// is, but not what names a file or a chapter by its number, which the new files needn't have (chapters edited there come
// with the list they were edited from: BookService.EditChapters).
{
    var (nowBook, oldId) = (index.GetBooks().First(b => b.FolderPath is not null), Guid.NewGuid());
    var oldBook = new Book { Key = nowBook.Key, Id = oldId, LibraryIds = nowBook.LibraryIds, Representative = nowBook.Representative, Files = nowBook.Files, Title = nowBook.Title, FolderTitle = nowBook.FolderTitle, FolderPath = nowBook.FolderPath, DateAdded = nowBook.DateAdded };
    await index.KeepWhileAsync(oldBook, () => Task.CompletedTask);
    var oldPlay = PlanOf(await playback.PlayAsync(oldId, null, null, deliver: false));
    var oldChapter = (await playback.PlayAsync(oldId, 0, null, deliver: false)).Result;
    var oldBookmark = controller.AddBookmark(oldId, new BookmarkRequest { FileIndex = 0 }).Result;
    Check("a page open on the id a book had before a combine: it plays, and its old address finds it",
        oldPlay?.BookId == nowBook.Id && L(oldId)?.BookId == nowBook.Id, $"{oldPlay?.BookId} {L(oldId)?.BookId}, wanted {nowBook.Id}");
    Check("... a chapter picked there, and a bookmark, are refused",
        oldChapter is Microsoft.AspNetCore.Mvc.NotFoundResult && oldBookmark is Microsoft.AspNetCore.Mvc.NotFoundResult, $"{oldChapter} {oldBookmark}");
    relisten = index.GetBook(relisten.Id)!; // ! : listed above; the index has been built again
}
static PlayPlanDto? PlanOf(Microsoft.AspNetCore.Mvc.ActionResult<PlayPlanDto> answer) => (answer.Result as Microsoft.AspNetCore.Mvc.OkObjectResult)?.Value as PlayPlanDto;
var undelivered = PlanOf(await playback.PlayAsync(relisten.Id, null, null, fromStart: true, sessionId: "gone"));
Started(againFiles[0]); // the book started some other way (Jellyfin's own Resume, another device)
await Task.Delay(100);
Check("start over: lapses when the play couldn't be delivered", undelivered is { Sent: false, Error: not null } && svc.GetResume(relisten, user).BookPositionTicks == placeBefore, undelivered?.Error);
svc.AwaitStartOver(relisten, user, "dev1");
// A chapter past the end of the book (an open page, its chapters since edited) isn't the book's start. As any other
// play, it drops a "Play from beginning" still waiting
var chapterCount = svc.GetChapters(relisten, out _).Count;
var goneChapter = PlanOf(await playback.PlayAsync(relisten.Id, chapterCount, null, deliver: false));
var goneBefore = PlanOf(await playback.PlayAsync(relisten.Id, -1, null, deliver: false));
BookService.Pick? PickAfter(Microsoft.AspNetCore.Mvc.ActionResult? answer, int file, string? device = null) => answer is null ? null : svc.TakePick(user.Id, relisten, againFiles[file].Id, device);
var lastPart = svc.GetChapters(relisten, out _).Count(c => c.FileIndex < againFiles.Count - 1); // the last file's first chapter
Check("play: a chapter picked on the page is noted as picked, where it starts; one Next or Previous came to isn't, nor a plain Play",
    PickAfter((await playback.PlayAsync(relisten.Id, lastPart, null, deliver: false)).Result, againFiles.Count - 1) is { Ticks: 0 }
    && PickAfter((await playback.PlayAsync(relisten.Id, null, TimeSpan.FromMinutes(3).Ticks, deliver: false)).Result, 0) is { Ticks: 3 * TimeSpan.TicksPerMinute }
    && PickAfter((await playback.PlayAsync(relisten.Id, lastPart, null, deliver: false, pressed: true)).Result, againFiles.Count - 1) is null
    && PickAfter((await playback.PlayAsync(relisten.Id, null, null, deliver: false)).Result, 0) is null);
Check("a file picked in Jellyfin's own lists or queue is noted as picked, its place not told; the book's folder drops that, and what is no book is passed over",
    PickAfter(playback.Picked(againFiles[1].Id), 1) is { Ticks: null }
    && playback.Picked(againFiles[1].Id) is Microsoft.AspNetCore.Mvc.NoContentResult && PickAfter(playback.Picked(relisten.Id), 1) is null
    && playback.Picked(Guid.NewGuid()) is Microsoft.AspNetCore.Mvc.NoContentResult);
// A disc's folder plays from its first file, which so is picked, the book's first too; the book's own folder is a plain
// Play, also with files straight in it beside the discs (Jellyfin may play one of those first), and so is the one disc
// that holds the whole book.
var disc = new Folder { Id = Guid.NewGuid(), Path = againFolder.Path + "/Disc 1", Name = "Disc 1" };
folders.Add(disc);
foreach (var at in new[] { 2, 0 })
{
    relisten.Files[at].ParentId = disc.Id;
    Check($"a disc's folder played in Jellyfin: its first file is noted as picked, file {at + 1}", PickAfter(playback.Picked(disc.Id), at) is { Ticks: null });
    relisten.Files[at].ParentId = relisten.Id;
    Check($"a book's own folder with file {at + 1} straight in it played: no pick", PickAfter(playback.Picked(relisten.Id), at) is null);
}

relisten.Files.ToList().ForEach(f => f.ParentId = disc.Id);
Check("a book's one disc played in Jellyfin: no pick", PickAfter(playback.Picked(disc.Id), 0) is null);
relisten.Files.ToList().ForEach(f => f.ParentId = Guid.Empty);
folders.Remove(disc);
foreach (var reached in new[] { true, false })
{
    connected = reached;
    var sent = await playback.PlayAsync(relisten.Id, lastPart, null, sessionId: session.Id);
    Check($"play: a chapter picked for a device {(reached ? "is noted as picked there" : "that can't be reached isn't a pick any more")}", PickAfter(sent.Result, againFiles.Count - 1, session.DeviceId) is null == !reached, PlanOf(sent)?.Error);
}

connected = true;
Check("play: a chapter the book no longer has is refused, not the book from its start", goneChapter is { Error: "chapters-changed", Sent: false } && goneBefore is { Error: "chapters-changed" }, goneChapter?.Error);
// A chapter named by its place, as the pages do: the chapters can have been edited since the page read them, so its number
// can be another chapter's, or none's (dogear-limit-chapter-list-stale 1).
async Task<PlayPlanDto?> PlayPlace(int? chapter, Guid file, double minutes, long? bookTicks = null) =>
    PlanOf(await playback.PlayAsync(relisten.Id, chapter, bookTicks, deliver: false, fileId: file, positionTicks: TimeSpan.FromMinutes(minutes).Ticks));
var secondFile = againFiles[1].Id;
Check("play: a chapter named by its place plays there, whichever has its number now", await PlayPlace(0, secondFile, 4) is { Error: null, StartIndex: 1 } placed && placed.StartPositionTicks == TimeSpan.FromMinutes(4).Ticks);
Check("... also with a number the book no longer has, and is noted as picked", await PlayPlace(chapterCount, secondFile, 4) is { Error: null, StartIndex: 1 } && svc.TakePick(user.Id, relisten, secondFile, null) is { Ticks: 4 * TimeSpan.TicksPerMinute });
Check("... by Next in a file it doesn't have (renamed or converted since: a new id): the chapter with its number, nobody picked one",
    PlanOf(await playback.PlayAsync(relisten.Id, lastPart, null, deliver: false, pressed: true, fileId: Guid.NewGuid())) is { Error: null, StartPositionTicks: 0 } nextTo && nextTo.StartIndex == againFiles.Count - 1);
Check("... a place the book no longer has is refused: a file it doesn't have (whose id can be new), even if the chapter with its number starts alike, past its file's end, before its start",
    await PlayPlace(lastPart, Guid.NewGuid(), 0) is { Error: "chapters-changed" } && await PlayPlace(0, secondFile, 10000) is { Error: "chapters-changed" } && await PlayPlace(0, secondFile, -1) is { Error: "chapters-changed" });
// Any other place (a bookmark, a seek) is named by its file too, with its place in the book beside it: that one alone leads
// into the next file from a file Jellyfin hasn't measured, or to the start of the last one
// (dogear-bug-bookmark-unmeasured-file).
foreach (var at in new[] { 1, againFiles.Count - 1 })
{
    var (part, length) = (againFiles[at], againFiles[at].RunTimeTicks);
    part.RunTimeTicks = null;
    Check($"play: a bookmark in a file Jellyfin hasn't measured, file {at + 1}: there",
        await PlayPlace(null, part.Id, 4, relisten.StartOf(at) + (4 * TimeSpan.TicksPerMinute)) is { Error: null } marked && marked.StartIndex == at && marked.StartPositionTicks == 4 * TimeSpan.TicksPerMinute,
        $"{at + 1} of {againFiles.Count}");
    part.RunTimeTicks = length;
}

var fileEnd = againFiles[0].RunTimeTicks!.Value; // measured, as every file of this book
Check("... in a file's last second: a second before its end, which can come sooner than Jellyfin measured; a chapter there stays where it is",
    await PlayPlace(null, againFiles[0].Id, (fileEnd - 1000000d) / TimeSpan.TicksPerMinute, fileEnd - 1000000) is { Error: null, StartIndex: 0 } lastSecond && lastSecond.StartPositionTicks == fileEnd - TimeSpan.TicksPerSecond
    && await PlayPlace(0, againFiles[0].Id, (fileEnd - 1000000d) / TimeSpan.TicksPerMinute) is { Error: null, StartIndex: 0 } chapterThere && chapterThere.StartPositionTicks > fileEnd - TimeSpan.TicksPerSecond);
Check("... in a file the book no longer has (combined or converted since), or past its end: by its place in the book, not refused",
    await PlayPlace(null, Guid.NewGuid(), 4, relisten.StartOf(1) + TimeSpan.TicksPerMinute) is { Error: null, StartIndex: 1, StartPositionTicks: TimeSpan.TicksPerMinute }
    && await PlayPlace(null, secondFile, 10000, relisten.StartOf(1) + TimeSpan.TicksPerMinute) is { Error: null, StartIndex: 1, StartPositionTicks: TimeSpan.TicksPerMinute });
Started(againFiles[0]);
await Task.Delay(100);
Check("play: refused, it drops a \"Play from beginning\" still waiting", svc.GetResume(relisten, user).BookPositionTicks == placeBefore);
svc.AwaitStartOver(relisten, user, "dev1");
Started(againFiles[0]);
await Task.Delay(100);
Check("start over: cleared once the book starts", !svc.GetResume(relisten, user).IsStarted && store.Get(user.Id, againFiles[1].Id) is null);
var lastChapter = PlanOf(await playback.PlayAsync(relisten.Id, chapterCount - 1, null, deliver: false));
Check("play: the last chapter plays", lastChapter is { Error: null } && (lastChapter.StartIndex > 0 || lastChapter.StartPositionTicks > 0));

// The play before it on the same device was transcoded: its Stop is recorded 1.5 s or more late (PlaystateController.cs
// 12.4 lines 251-258), after the new start. That Stop doesn't bring the old place back, in another file or in the one
// that starts over; the new play's own Stop is its place (dogear-bug-play-from-beginning-late-stop). Jellyfin saves a
// Stop's or a report's position (past MinAudiobookResume, dated now) before it raises the event (SessionManager.cs 12.4
// lines 934, 981-984, 1187-1199): JellyfinSaves.
void JellyfinSaves(BaseItem file, double minutes)
{
    userData[(user.Id, file.Id)] = new UserItemData { Key = file.Id.ToString("N"), PlaybackPositionTicks = TimeSpan.FromMinutes(minutes).Ticks, PlayCount = 1, LastPlayedDate = DateTime.UtcNow };
    Saved(file, UserDataSaveReason.PlaybackProgress);
}

svc.SetFileProgress(relisten, user, againFiles[1].Id, TimeSpan.FromMinutes(10).Ticks, false);
svc.AwaitStartOver(relisten, user, "dev1");
Raise("PlaybackProgress", Prog(againFiles[1], 10, playSessionId: "old-transcode"));
Started(againFiles[0]);
JellyfinSaves(againFiles[1], 10);
Raise("PlaybackStopped", StopOf(againFiles[1], 10 * 60, "old-transcode"));
var lateOtherFile = svc.GetResume(relisten, user).IsStarted;
svc.SetFileProgress(relisten, user, againFiles[0].Id, TimeSpan.FromMinutes(9).Ticks, false);
svc.AwaitStartOver(relisten, user, "dev1");
Raise("PlaybackProgress", Prog(againFiles[0], 9, playSessionId: "old-transcode"));
Started(againFiles[0]);
JellyfinSaves(againFiles[0], 9);
Raise("PlaybackStopped", StopOf(againFiles[0], 9 * 60, "old-transcode"));
var lateSameFile = svc.GetResume(relisten, user).IsStarted;
Raise("PlaybackStopped", Stop(againFiles[0], 4.0 / 60));
Check("start over: the play before it, stopped late, doesn't bring its place back; the new play's own Stop is the place",
    !lateOtherFile && !lateSameFile && store.Get(user.Id, againFiles[0].Id)?.P == TimeSpan.FromSeconds(4).Ticks,
    $"{lateOtherFile} {lateSameFile} {store.Get(user.Id, againFiles[0].Id)?.P}");

// The new play moved ahead at once (a chapter picked in DogEar's player seeks within the file, with no new start), then
// stopped: that Stop is its place, however far it is.
svc.AwaitStartOver(relisten, user, "dev1");
Started(againFiles[0]);
Raise("PlaybackStopped", Stop(againFiles[0], 20));
Check("start over: the new play's own Stop after moving ahead at once is the place",
    store.Get(user.Id, againFiles[0].Id)?.P == TimeSpan.FromMinutes(20).Ticks, $"{store.Get(user.Id, againFiles[0].Id)?.P}");

// The same in a transcode: the seek changes the stream (playbackmanager.js 12.4 line 1672), with a play session id of its
// own (MediaInfoHelper.cs 12.4 line 132), neither the start's nor the play's before, reported once the new stream plays
// (playbackmanager.js 12.4 lines 1808-1813): its Stop is still the place.
Raise("PlaybackProgress", Prog(againFiles[0], 20, playSessionId: "old-transcode"));
svc.AwaitStartOver(relisten, user, "dev1");
Started(againFiles[0]);
Raise("PlaybackProgress", Prog(againFiles[0], 24.9, playSessionId: "new-after-seek"));
Raise("PlaybackStopped", StopOf(againFiles[0], 25 * 60, "new-after-seek"));
Check("start over: the new play's own Stop after a seek changed its transcode's stream is the place",
    store.Get(user.Id, againFiles[0].Id)?.P == TimeSpan.FromMinutes(25).Ticks, $"{store.Get(user.Id, againFiles[0].Id)?.P}");

// The new play's first report handled before its start's event (Jellyfin raises a start on the thread pool after its
// consumers, a report at once: SessionManager.cs 12.4 lines 826-834, 961): the play before's late Stop is still its own.
svc.SetFileProgress(relisten, user, againFiles[1].Id, TimeSpan.FromMinutes(10).Ticks, false);
Raise("PlaybackProgress", Prog(againFiles[1], 10, playSessionId: "old-before-early-start"));
svc.AwaitStartOver(relisten, user, "dev1");
Raise("PlaybackProgress", Prog(againFiles[0], 0.01, playSessionId: "new-early"));
Started(againFiles[0], playId: "new-early");
Raise("PlaybackStopped", StopOf(againFiles[1], 10 * 60, "old-before-early-start"));
var lateAfterEarlyReport = svc.GetResume(relisten, user).IsStarted;
Raise("PlaybackStopped", StopOf(againFiles[0], 30, "new-early"));
Check("start over: the new play's report before its start: the play before's late Stop still isn't the place, the new one's is",
    !lateAfterEarlyReport && store.Get(user.Id, againFiles[0].Id)?.P == TimeSpan.FromSeconds(30).Ticks,
    $"{lateAfterEarlyReport} {store.Get(user.Id, againFiles[0].Id)?.P}");

// Another tab of that browser has a book open, played directly or transcoded, and reports it under its own id: the play
// before in this tab is still known, whether the new play's first report or its start comes first.
foreach (var (early, otherId) in new[] { (false, "dogear-othertab-1"), (true, "dogear-othertab-1"), (false, "another-transcode") })
{
    svc.SetFileProgress(relisten, user, againFiles[1].Id, TimeSpan.FromMinutes(10).Ticks, false);
    Raise("PlaybackProgress", Prog(againFiles[1], 10, playSessionId: $"old-beside-{early}-{otherId}"));
    svc.AwaitStartOver(relisten, user, "dev1");
    if (early) { Raise("PlaybackProgress", Prog(againFiles[0], 0.01, playSessionId: $"new-beside-{early}-{otherId}")); }
    Raise("PlaybackProgress", Prog(phm, 1, paused: true, playSessionId: otherId));
    Started(againFiles[0], playId: $"new-beside-{early}-{otherId}");
    Raise("PlaybackStopped", StopOf(againFiles[1], (10 * 60) + 4, $"old-beside-{early}-{otherId}")); // heard on for 4 s since its last report
    Check($"start over: beside another tab's book ({otherId}), {(early ? "the new play's report first" : "its start first")}: the play before's late Stop isn't the place",
        !svc.GetResume(relisten, user).IsStarted, $"{svc.GetResume(relisten, user).FileIndex}");
}

// The play before never seen (DogEar restarted during it), or its reports carried no play session id: its late Stop
// still isn't the place.
foreach (var (label, report) in new[] { ("never seen", (string?)null), ("reported with no id", "") })
{
    svc.SetFileProgress(relisten, user, againFiles[1].Id, TimeSpan.FromMinutes(10).Ticks, false);
    ResetLateStop();
    if (report is not null) { Raise("PlaybackProgress", Prog(againFiles[1], 10, playSessionId: report)); }
    svc.AwaitStartOver(relisten, user, "dev1");
    Started(againFiles[0], playId: "new-play");
    Raise("PlaybackStopped", StopOf(againFiles[1], 10 * 60, "old-unseen"));
    Check($"start over: the play before {label}: its late Stop isn't the place", !svc.GetResume(relisten, user).IsStarted,
        $"{svc.GetResume(relisten, user).FileIndex}");
}

// The new play's Stop with a stream id no report carried yet (a seek in a transcode, stopped before the new stream's
// first report: playbackmanager.js 12.4 lines 1803-1813) while the play before's id is known: it is the new play's place.
Raise("PlaybackProgress", Prog(againFiles[0], 9, playSessionId: "old-known"));
svc.AwaitStartOver(relisten, user, "dev1");
Started(againFiles[0], playId: "new-start");
Raise("PlaybackStopped", StopOf(againFiles[0], 40, "new-unreported"));
Check("start over: the new play's Stop with an id not yet reported, the play before's id known, is the place",
    store.Get(user.Id, againFiles[0].Id)?.P == TimeSpan.FromSeconds(40).Ticks, $"{store.Get(user.Id, againFiles[0].Id)?.P}");

// A report of the play before handled after the new start's event (a start is raised on the thread pool, a report at
// once: SessionManager.cs 12.4 lines 830, 961) doesn't make its late Stop the new play's.
svc.SetFileProgress(relisten, user, againFiles[1].Id, TimeSpan.FromMinutes(10).Ticks, false);
Raise("PlaybackProgress", Prog(againFiles[1], 10, playSessionId: "old-straggler"));
svc.AwaitStartOver(relisten, user, "dev1");
Started(againFiles[0], playId: "new-after-straggler");
JellyfinSaves(againFiles[1], 9.5);
Raise("PlaybackProgress", Prog(againFiles[1], 9.5, playSessionId: "old-straggler"));
var afterStraggler = svc.GetResume(relisten, user).IsStarted;
Raise("PlaybackStopped", StopOf(againFiles[1], 10 * 60, "old-straggler"));
Check("start over: the play before's report after the new start: neither it nor its late Stop is the place",
    !afterStraggler && !svc.GetResume(relisten, user).IsStarted, $"{afterStraggler} {store.Get(user.Id, againFiles[1].Id)?.P}");

// The same report of the play before in the file that starts over (dogear-bug-start-over-late-report-of-play-before).
svc.SetFileProgress(relisten, user, againFiles[0].Id, TimeSpan.FromMinutes(9).Ticks, false);
Raise("PlaybackProgress", Prog(againFiles[0], 9, playSessionId: "old-same-file"));
svc.AwaitStartOver(relisten, user, "dev1");
Started(againFiles[0], playId: "new-same-file");
JellyfinSaves(againFiles[0], 9.1);
Raise("PlaybackProgress", Prog(againFiles[0], 9.1, playSessionId: "old-same-file"));
Check("start over: the play before's report in the same file after the new start isn't the place",
    !svc.GetResume(relisten, user).IsStarted, $"{store.Get(user.Id, againFiles[0].Id)?.P}");
Raise("PlaybackProgress", Prog(againFiles[0], 0.5, playSessionId: "new-same-file"));
Raise("PlaybackStopped", StopOf(againFiles[0], 45, "new-same-file"));
Check("start over: ...and the new play's own Stop after it is the place",
    store.Get(user.Id, againFiles[0].Id)?.P == TimeSpan.FromSeconds(45).Ticks, $"{store.Get(user.Id, againFiles[0].Id)?.P}");

// The play before's late Stop in the file that starts over, after the new play's report made a record there: Jellyfin
// saved the Stop's position (SessionManager.cs 12.4 lines 1187-1199) over the new play's; DogEar's record is put back in
// Jellyfin's copy, so its pages and other apps don't show the old place.
svc.SetFileProgress(relisten, user, againFiles[0].Id, TimeSpan.FromMinutes(9).Ticks, false);
Raise("PlaybackProgress", Prog(againFiles[0], 9, playSessionId: "old-near-end"));
svc.AwaitStartOver(relisten, user, "dev1");
Started(againFiles[0], playId: "new-near-end");
Raise("PlaybackProgress", Prog(againFiles[0], 0.5, playSessionId: "new-near-end"));
JellyfinSaves(againFiles[0], 9.2);
Raise("PlaybackStopped", StopOf(againFiles[0], 9.2 * 60, "old-near-end"));
var keptCopy = userData[(user.Id, againFiles[0].Id)];
Check("start over: the play before's late Stop in the same file after the new play's report: Jellyfin's copy is DogEar's record",
    store.Get(user.Id, againFiles[0].Id) is { } nearEnd && keptCopy.PlaybackPositionTicks == nearEnd.P && !keptCopy.Played
    && nearEnd.P == TimeSpan.FromSeconds(30).Ticks, $"{keptCopy.PlaybackPositionTicks} {keptCopy.Played} {store.Get(user.Id, againFiles[0].Id)?.P}");

// The new play's first report handled before its start's event (SessionManager.cs 12.4 lines 826-834, 961), then the play
// before's report and late Stop: neither is the place.
svc.SetFileProgress(relisten, user, againFiles[1].Id, TimeSpan.FromMinutes(10).Ticks, false);
Raise("PlaybackProgress", Prog(againFiles[1], 10, playSessionId: "old-before-early"));
svc.AwaitStartOver(relisten, user, "dev1");
Raise("PlaybackProgress", Prog(againFiles[0], 0.01, playSessionId: "new-early-2"));
Started(againFiles[0], playId: "new-early-2");
JellyfinSaves(againFiles[1], 10.1);
Raise("PlaybackProgress", Prog(againFiles[1], 10.1, playSessionId: "old-before-early"));
var stragglerAfterEarly = svc.GetResume(relisten, user).IsStarted;
JellyfinSaves(againFiles[1], 10.2);
Raise("PlaybackStopped", StopOf(againFiles[1], 10.2 * 60, "old-before-early"));
Check("start over: the new play's report before its start, then the play before's report and late Stop: neither is the place",
    !stragglerAfterEarly && !svc.GetResume(relisten, user).IsStarted, $"{stragglerAfterEarly} {svc.GetResume(relisten, user).FileIndex}");

// A place set (BooksController's SetPosition, outside the playback lock) between the check for a record and the save
// that puts Jellyfin's copy back: the save isn't the listener's "Mark unplayed", so the new record stays.
svc.SetFileProgress(relisten, user, againFiles[1].Id, TimeSpan.FromMinutes(10).Ticks, false);
Raise("PlaybackProgress", Prog(againFiles[1], 10, playSessionId: "old-before-set"));
svc.AwaitStartOver(relisten, user, "dev1");
Started(againFiles[0], playId: "new-before-set");
JellyfinSaves(againFiles[1], 10.1);
onReadUserData = () => svc.SetFileProgress(relisten, user, againFiles[1].Id, TimeSpan.FromMinutes(3).Ticks, false);
Raise("PlaybackProgress", Prog(againFiles[1], 10.1, playSessionId: "old-before-set"));
onReadUserData = null;
Check("start over: a place set while the play before's report puts Jellyfin's copy back stays",
    store.Get(user.Id, againFiles[1].Id)?.P == TimeSpan.FromMinutes(3).Ticks, $"{store.Get(user.Id, againFiles[1].Id)?.P}");
Raise("PlaybackStopped", Stop(againFiles[0], 0.1));

// Jellyfin's copy put back from a finished record (its P is the file's length) or an undated one (ResumeCalculator's
// sentinel dates): as WatchSync.Push writes a record, played at 0, and a time not known dates nothing, not year 1.
store.Set(user.Id, againFiles[1].Id, againFiles[1].RunTimeTicks ?? 0, true, heardUtc: ResumeCalculator.PlayedWithoutDate);
svc.PutBackJellyfinCopy(user, againFiles[1], dropMark: true);
var finishedCopy = userData[(user.Id, againFiles[1].Id)];
var finishedOk = finishedCopy is { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: null };
store.Set(user.Id, againFiles[1].Id, TimeSpan.FromMinutes(2).Ticks, false, heardUtc: ResumeCalculator.StartedWithoutDate);
svc.PutBackJellyfinCopy(user, againFiles[1], dropMark: true);
var undatedCopy = userData[(user.Id, againFiles[1].Id)];
Check("start over: Jellyfin's copy put back from a finished or undated record is played at 0, and undated",
    finishedOk && undatedCopy is { Played: false, LastPlayedDate: null } && undatedCopy.PlaybackPositionTicks == TimeSpan.FromMinutes(2).Ticks,
    $"{finishedOk} {undatedCopy.PlaybackPositionTicks} {undatedCopy.LastPlayedDate}");
store.Remove(user.Id, new[] { againFiles[1].Id });

// The listener's "Mark unplayed" (WatchState drops the record) landing as the copy is put back: the record read before
// it isn't written over the mark, so neither Jellyfin nor DogEar comes back to its place.
store.Set(user.Id, againFiles[1].Id, TimeSpan.FromSeconds(40).Ticks, false, heardUtc: DateTime.UtcNow.AddMinutes(-1));
onReadUserData = () => store.Remove(user.Id, new[] { againFiles[1].Id });
svc.PutBackJellyfinCopy(user, againFiles[1], dropMark: true);
onReadUserData = null;
var afterMark = userData[(user.Id, againFiles[1].Id)];
Check("start over: a Mark unplayed while Jellyfin's copy is put back isn't undone",
    afterMark is { Played: false, PlaybackPositionTicks: 0, LastPlayedDate: null } && store.Get(user.Id, againFiles[1].Id) is null,
    $"{afterMark.PlaybackPositionTicks} {afterMark.LastPlayedDate}");

// The play before's id not known (none seen for 12 h, or DogEar restarted): the new play's Stop with an id not reported yet
// can't be told from the play before's late one, so it is skipped, but Jellyfin's copy, maybe the listener's real place,
// stays and is the place. In the file that started over: a seek in a transcode, stopped before the new stream's first
// report. In another file: a chapter picked there, stopped as the file loads, which reports a Stop with no start
// (playbackmanager.js 12.4 lines 2768-2770, 3571).
foreach (var (label, file) in new[] { ("the file that started over", againFiles[0]), ("another file, never started", againFiles[1]) })
{
    ResetLateStop();
    svc.AwaitStartOver(relisten, user, "dev1");
    Started(againFiles[0], playId: "new-unknown-before");
    JellyfinSaves(file, 20);
    Raise("PlaybackStopped", StopOf(file, 20 * 60, "new-unknown-unreported"));
    Check($"start over: a Stop that may be the new play's own, the play before's id not known, leaves Jellyfin's copy ({label})",
        userData[(user.Id, file.Id)].PlaybackPositionTicks == TimeSpan.FromMinutes(20).Ticks && svc.GetResume(relisten, user).IsStarted,
        $"{userData[(user.Id, file.Id)].PlaybackPositionTicks} {svc.GetResume(relisten, user).IsStarted}");
}

// Jellyfin's database busy as its copy is put back: the report or Stop is handled to its end all the same (a report's
// exception would fail the client's request: SessionManager.cs 12.4 line 961).
Raise("PlaybackProgress", Prog(againFiles[1], 10, playSessionId: "old-busy"));
svc.AwaitStartOver(relisten, user, "dev1");
Started(againFiles[0], playId: "new-busy");
var busyThrew = "";
foreach (var (evt, late) in new (string, object)[] { ("PlaybackProgress", Prog(againFiles[1], 10, playSessionId: "old-busy")), ("PlaybackStopped", StopOf(againFiles[1], 10 * 60, "old-busy")) })
{
    var read = false;
    onReadUserData = () => { read = true; throw new InvalidOperationException("database is locked"); };
    try { Raise(evt, late); }
    catch (Exception ex) { busyThrew += $"{evt}: {ex.GetBaseException().Message}; "; }
    if (!read) { busyThrew += $"{evt}: copy not put back; "; }
    onReadUserData = null;
}
Check("start over: a failed put-back of Jellyfin's copy doesn't stop the report or Stop from being handled", busyThrew.Length == 0, busyThrew);

// A client that keeps one play session id for consecutive plays: the new play's Stop is its own place.
Raise("PlaybackProgress", Prog(againFiles[0], 9, playSessionId: "same-id"));
svc.AwaitStartOver(relisten, user, "dev1");
Started(againFiles[0], playId: "same-id");
Raise("PlaybackStopped", StopOf(againFiles[0], 25, "same-id"));
Check("start over: the new play's Stop with the same id as the play before is the place",
    store.Get(user.Id, againFiles[0].Id)?.P == TimeSpan.FromSeconds(25).Ticks, $"{store.Get(user.Id, againFiles[0].Id)?.P}");
ResetLateStop(); // the stops below come minutes later
Raise("PlaybackStopped", Stop(againFiles[0], 7));
svc.StartOverLifetime = TimeSpan.FromMilliseconds(50);
svc.AwaitStartOver(relisten, user, "dev1");
await Task.Delay(100);
Started(againFiles[0]);
await Task.Delay(100);
Check("start over: lapses when the book doesn't start in time", svc.GetResume(relisten, user).PositionTicks == TimeSpan.FromMinutes(7).Ticks);
svc.StartOverLifetime = TimeSpan.FromMinutes(2);
var phone = new SessionInfo(sessions, NullLogger.Instance) { Id = "s2", UserId = user.Id, DeviceId = "dev2", DeviceName = "Phone" };
// Requests from a device.
PlaybackController PlaybackFrom(string device) => new PlaybackController(svc, users, NullLogger<PlaybackController>.Instance)
{
    ControllerContext = new Microsoft.AspNetCore.Mvc.ControllerContext
    {
        HttpContext = new Microsoft.AspNetCore.Http.DefaultHttpContext
        {
            User = new System.Security.Claims.ClaimsPrincipal(new System.Security.Claims.ClaimsIdentity(new[]
            {
                new System.Security.Claims.Claim("Jellyfin-UserId", user.Id.ToString("N")), new System.Security.Claims.Claim("Jellyfin-DeviceId", device)
            }, "test"))
        }
    }
};
var fromPhone = PlaybackFrom("dev2");
var phonePlan = PlanOf(await fromPhone.PlayAsync(relisten.Id, null, null, fromStart: true, deliver: false));
Started(againFiles[0]); // the phone never started it; the book started on another device (Jellyfin's own Resume there)
await Task.Delay(100);
Check("start over: a start on another device than the one asked leaves the place", phonePlan is not null && svc.GetResume(relisten, user).PositionTicks == TimeSpan.FromMinutes(7).Ticks);
Started(againFiles[0], phone);
await Task.Delay(100);
Check("start over: ...and the asked device's start still clears it", !svc.GetResume(relisten, user).IsStarted);
Raise("PlaybackStopped", Stop(againFiles[0], 7));
svc.AwaitStartOver(relisten, user, null); // the device asked wasn't known
Started(againFiles[0], phone);
await Task.Delay(100);
Check("start over: asked of a device not known: any device's start clears it", !svc.GetResume(relisten, user).IsStarted);
Raise("PlaybackStopped", Stop(againFiles[0], 7));

// ---------- a report, or Jellyfin's idle Stop, after the play stopped
// (dogear-bug-idle-stop-after-late-report-moves-place, seen live 21 Dec): a report sent before the Stop and handled
// after it restarts Jellyfin's automated reports (SessionManager.cs 12.4 line 965), so 5-10 min later its idle check
// raises a second Stop at that report's place (CheckForIdlePlayback, lines 639-662). Neither is the place: found, the
// place went back to the late report's, and the idle Stop wrote it over the place reached on another device meanwhile.
long? PlaceOfFirst() => store.Get(user.Id, againFiles[0].Id)?.P;
var stoppedClock = PlaybackMonitor.ListeningClock;
var stoppedNow = DateTime.UtcNow;
PlaybackMonitor.ListeningClock = () => stoppedNow;
Started(againFiles[0]);
await Task.Delay(100);
stoppedNow += TimeSpan.FromMinutes(2);
Raise("PlaybackProgress", Prog(againFiles[0], 1, playSessionId: "p"));
Raise("PlaybackStopped", Stop(againFiles[0], 2, playSessionId: "p"));
JellyfinSaves(againFiles[0], 1.5);
userData[(user.Id, againFiles[0].Id)].Played = true; // an earlier listen's mark, which Jellyfin keeps
Raise("PlaybackProgress", Prog(againFiles[0], 1.5, playSessionId: "p")); // sent before the Stop, handled after it
Check("stopped play: its report handled after its Stop isn't the place", PlaceOfFirst() == TimeSpan.FromMinutes(2).Ticks, PlaceOfFirst()?.ToString());
long JellyfinsOfFirst() => userData[(user.Id, againFiles[0].Id)].PlaybackPositionTicks;
var afterLateReport = JellyfinsOfFirst();
Check("stopped play: ...nor does it take off the played mark Jellyfin keeps from an earlier listen", userData[(user.Id, againFiles[0].Id)].Played);
Started(againFiles[0], phone);
await Task.Delay(100);
stoppedNow += TimeSpan.FromMinutes(2);
Raise("PlaybackProgress", Prog(againFiles[0], 3, on: phone, playSessionId: "q"));
Raise("PlaybackStopped", Stop(againFiles[0], 3.5, on: phone, playSessionId: "q"));
stoppedNow += TimeSpan.FromMinutes(8);
JellyfinSaves(againFiles[0], 1.5);
Raise("PlaybackStopped", Stop(againFiles[0], 1.5), arrived: false); // Jellyfin's idle Stop: no request
Check("stopped play: Jellyfin's idle Stop after it doesn't write over the place reached on another device",
    PlaceOfFirst() == TimeSpan.FromMinutes(3.5).Ticks, PlaceOfFirst()?.ToString());
Check("stopped play: Jellyfin's own place, which the late report and the idle Stop moved, is put back",
    afterLateReport == TimeSpan.FromMinutes(2).Ticks && JellyfinsOfFirst() == TimeSpan.FromMinutes(3.5).Ticks, $"{afterLateReport} {JellyfinsOfFirst()}");

// Started again there, the device's reports are the place again.
Started(againFiles[0]);
await Task.Delay(100);
stoppedNow += TimeSpan.FromMinutes(2);
Raise("PlaybackProgress", Prog(againFiles[0], 1));
Check("stopped play: started again, its reports are the place", PlaceOfFirst() == TimeSpan.FromMinutes(1).Ticks, PlaceOfFirst()?.ToString());

// A Stop that comes right after a new start of the file there may be the late Stop of the play before it (a transcoded
// play's Stop waits for its transcode to end: 1.5 s or more): the new play's reports still count.
Raise("PlaybackProgress", Prog(againFiles[0], 4));
Started(againFiles[0]);
await Task.Delay(100);
stoppedNow += TimeSpan.FromSeconds(2);
Raise("PlaybackStopped", Stop(againFiles[0], 4.1), arrived: false);
stoppedNow += TimeSpan.FromSeconds(30);
Raise("PlaybackProgress", Prog(againFiles[0], 0.5));
Check("stopped play: a Stop right after a new start doesn't stop that play's reports counting", PlaceOfFirst() == TimeSpan.FromMinutes(0.5).Ticks, PlaceOfFirst()?.ToString());
Raise("PlaybackStopped", Stop(againFiles[0], 0.6));

// Review round 1: a play that goes on after Jellyfin's idle Stop (a paused app suspended, then Play, with no start)
// and goes back from there: its reports and its Stop are the place.
Started(againFiles[0]);
await Task.Delay(100);
stoppedNow += TimeSpan.FromMinutes(2);
Raise("PlaybackProgress", Prog(againFiles[0], 4, paused: true));
stoppedNow += TimeSpan.FromMinutes(8);
Raise("PlaybackStopped", Stop(againFiles[0], 4), arrived: false); // Jellyfin's idle Stop
stoppedNow += TimeSpan.FromMinutes(1);
Raise("PlaybackProgress", Prog(againFiles[0], 3.8)); // Play, smart rewind
stoppedNow += TimeSpan.FromMinutes(1);
Raise("PlaybackProgress", Prog(againFiles[0], 2)); // a chapter back
var wentBack = PlaceOfFirst();
stoppedNow += TimeSpan.FromMinutes(1);
Raise("PlaybackStopped", Stop(againFiles[0], 3));
Check("stopped play: a play that goes on after Jellyfin's idle Stop, back from there: its reports and Stop are the place",
    wentBack == TimeSpan.FromMinutes(2).Ticks && PlaceOfFirst() == TimeSpan.FromMinutes(3).Ticks, $"{wentBack} {PlaceOfFirst()}");

// ...a paused play: its late report and the idle Stop are at the Stop's own place, and still aren't the place over
// another device's.
Started(againFiles[0]);
await Task.Delay(100);
stoppedNow += TimeSpan.FromMinutes(2);
Raise("PlaybackProgress", Prog(againFiles[0], 1, paused: true, playSessionId: "p"));
Raise("PlaybackStopped", Stop(againFiles[0], 1, playSessionId: "p"));
Raise("PlaybackProgress", Prog(againFiles[0], 1, paused: true, playSessionId: "p")); // sent before the Stop, handled after it
Started(againFiles[0], phone);
await Task.Delay(100);
stoppedNow += TimeSpan.FromMinutes(2);
Raise("PlaybackProgress", Prog(againFiles[0], 3, on: phone, playSessionId: "q"));
Raise("PlaybackStopped", Stop(againFiles[0], 3.5, on: phone, playSessionId: "q"));
stoppedNow += TimeSpan.FromMinutes(8);
Raise("PlaybackStopped", Stop(againFiles[0], 1), arrived: false); // Jellyfin's idle Stop
Check("stopped play: paused, its late report and the idle Stop at its own place don't write over another device's",
    PlaceOfFirst() == TimeSpan.FromMinutes(3.5).Ticks, PlaceOfFirst()?.ToString());

// ...and the play before a new start there, its Stop late past LateStopWindow (a slow transcode kill): with its own
// play session id, it isn't the new play stopping, whose next report counts.
Started(againFiles[0], playId: "old");
await Task.Delay(100);
stoppedNow += TimeSpan.FromMinutes(5);
Raise("PlaybackProgress", Prog(againFiles[0], 5, playSessionId: "old"));
Started(againFiles[0], playId: "new");
await Task.Delay(100);
stoppedNow += TimeSpan.FromSeconds(35);
var lateOld = Stop(againFiles[0], 5.1);
lateOld.PlaySessionId = "old";
Raise("PlaybackStopped", lateOld, arrived: false);
stoppedNow += TimeSpan.FromSeconds(5);
Raise("PlaybackProgress", Prog(againFiles[0], 0.6, playSessionId: "new"));
Check("stopped play: the play before's Stop, later than LateStopWindow, doesn't stop the new play's reports counting",
    PlaceOfFirst() == TimeSpan.FromMinutes(0.6).Ticks, PlaceOfFirst()?.ToString());
// Review round 2: a play's play session id changes as it goes (a transcode's seek or stream change,
// playbackmanager.js v12.4 line 1672): its late report carries its Stop's id, and still isn't the place.
Started(againFiles[0], playId: "a");
await Task.Delay(100);
stoppedNow += TimeSpan.FromMinutes(2);
Raise("PlaybackProgress", Prog(againFiles[0], 1, playSessionId: "a"));
Raise("PlaybackProgress", Prog(againFiles[0], 2, playSessionId: "b")); // after a seek
Raise("PlaybackStopped", Stop(againFiles[0], 3, playSessionId: "b"));
Raise("PlaybackProgress", Prog(againFiles[0], 2.5, playSessionId: "b")); // sent before the Stop, handled after it
Check("stopped play: its id changed as it played, its late report still isn't the place", PlaceOfFirst() == TimeSpan.FromMinutes(3).Ticks, PlaceOfFirst()?.ToString());

// Play session ids of any length (dogear-bug-play-session-id-any-length): what the monitor keeps of them is short
// (KeptId), and it still tells two apart that differ only in their last character.
string LongId(char last) => new string('i', 10_000) + last;
Started(againFiles[0], playId: LongId('a'));
await Task.Delay(100);
stoppedNow += TimeSpan.FromMinutes(2);
Raise("PlaybackProgress", Prog(againFiles[0], 1, playSessionId: LongId('a')));
Raise("PlaybackProgress", Prog(againFiles[0], 2, playSessionId: LongId('b')));
var keptOfReports = LongIdTests.LongestKept(monitor);
Raise("PlaybackStopped", Stop(againFiles[0], 3, playSessionId: LongId('b')));
var keptOfStop = LongIdTests.LongestKept(monitor);
Raise("PlaybackProgress", Prog(againFiles[0], 2.5, playSessionId: LongId('b'))); // sent before the Stop, handled after it
var lateLong = PlaceOfFirst();
Raise("PlaybackProgress", Prog(againFiles[0], 2.6, playSessionId: LongId('c')));
Check("long play session ids: a late report is told by its Stop's id, and one with another id is the place",
    lateLong == TimeSpan.FromMinutes(3).Ticks && PlaceOfFirst() == TimeSpan.FromMinutes(2.6).Ticks, $"{lateLong} {PlaceOfFirst()}");
Check("long play session ids: the monitor keeps no long text of a start, a report or a Stop", keptOfReports is > 0 and < 100 && keptOfStop is > 0 and < 100, $"{keptOfReports} {keptOfStop}");

// ...a play that goes on right after Jellyfin's idle Stop (within LateStopWindow) and goes back: its reports and Stop
// are the place (the idle Stop guards nothing: no report sent before it comes after it, 5 minutes on).
Started(againFiles[0], playId: "p");
await Task.Delay(100);
stoppedNow += TimeSpan.FromMinutes(2);
Raise("PlaybackProgress", Prog(againFiles[0], 4, paused: true, playSessionId: "p"));
stoppedNow += TimeSpan.FromMinutes(8);
Raise("PlaybackStopped", Stop(againFiles[0], 4), arrived: false); // Jellyfin's idle Stop
stoppedNow += TimeSpan.FromSeconds(10);
Raise("PlaybackProgress", Prog(againFiles[0], 3.8, playSessionId: "p")); // Play, smart rewind
stoppedNow += TimeSpan.FromSeconds(5);
Raise("PlaybackProgress", Prog(againFiles[0], 2, playSessionId: "p")); // a chapter back
stoppedNow += TimeSpan.FromSeconds(5);
Raise("PlaybackStopped", Stop(againFiles[0], 2.1, playSessionId: "p"));
Check("stopped play: going on within LateStopWindow of Jellyfin's idle Stop, back from there: the place",
    PlaceOfFirst() == TimeSpan.FromMinutes(2.1).Ticks, PlaceOfFirst()?.ToString());

// ...and the play before's late Stop, when the starts carried no play session id: the new play's reports, with
// their own, count.
Started(againFiles[0]);
await Task.Delay(100);
stoppedNow += TimeSpan.FromMinutes(5);
Raise("PlaybackProgress", Prog(againFiles[0], 5, playSessionId: "old2"));
Started(againFiles[0]);
await Task.Delay(100);
stoppedNow += TimeSpan.FromSeconds(35);
Raise("PlaybackStopped", Stop(againFiles[0], 5.1, playSessionId: "old2"), arrived: false);
stoppedNow += TimeSpan.FromSeconds(5);
Raise("PlaybackProgress", Prog(againFiles[0], 0.6, playSessionId: "new2"));
Check("stopped play: starts with no id, the play before's late Stop doesn't stop the new play's reports counting",
    PlaceOfFirst() == TimeSpan.FromMinutes(0.6).Ticks, PlaceOfFirst()?.ToString());
// Review round 3: a client that sends no play session id at all: its late report and Jellyfin's idle Stop after it
// aren't the place either.
Started(againFiles[0]);
await Task.Delay(100);
stoppedNow += TimeSpan.FromMinutes(2);
Raise("PlaybackProgress", Prog(againFiles[0], 1));
Raise("PlaybackStopped", Stop(againFiles[0], 2));
Raise("PlaybackProgress", Prog(againFiles[0], 1.5)); // sent before the Stop, handled after it
Started(againFiles[0], phone);
await Task.Delay(100);
stoppedNow += TimeSpan.FromMinutes(2);
Raise("PlaybackProgress", Prog(againFiles[0], 3, on: phone, playSessionId: "q"));
Raise("PlaybackStopped", Stop(againFiles[0], 3.5, on: phone, playSessionId: "q"));
stoppedNow += TimeSpan.FromMinutes(8);
Raise("PlaybackStopped", Stop(againFiles[0], 1.5), arrived: false); // Jellyfin's idle Stop
Check("stopped play: a client with no play session id, its late report and the idle Stop after it aren't the place",
    PlaceOfFirst() == TimeSpan.FromMinutes(3.5).Ticks, PlaceOfFirst()?.ToString());

// Review round 4: a play's reports keep it (_plays, 12 h from its last report), so a play over 12 h keeps the guard.
DateTime PlayKeptAt()
{
    var entries = (System.Collections.IDictionary)Inside<object>(Inside<object>(monitor, "_plays"), "_entries");
    var entry = entries[(user.Id, session.Id, againFiles[0].Id)]!;
    return (DateTime)entry.GetType().GetField("Item1")!.GetValue(entry)!;
}
Started(againFiles[0], playId: "k");
var keptAt = PlayKeptAt();
await Task.Delay(50);
Raise("PlaybackProgress", Prog(againFiles[0], 1, playSessionId: "k"));
Check("stopped play: a report keeps its play (12 h from the last report)", PlayKeptAt() > keptAt, $"{keptAt:O} {PlayKeptAt():O}");

// Whole-plugin review before 0.10.0.0: a report and its Stop handled at the same moment (Jellyfin raises each event on
// a task of its own, EventHelper.cs v12.4 line 24). The Stop is raised on another thread while the report is between
// its late-report check and its write (its listening count reads the clock there): it waits for the report, whose
// place it then writes over. Found, the Stop went in between and the report wrote its older place over the Stop's.
Started(againFiles[0], playId: "r");
await Task.Delay(100);
stoppedNow += TimeSpan.FromMinutes(2);
Raise("PlaybackProgress", Prog(againFiles[0], 1, playSessionId: "r"));
stoppedNow += TimeSpan.FromMinutes(1);
var raceReport = Environment.CurrentManagedThreadId;
var raceStop = 0;
Task? raceStopped = null;
PlaybackMonitor.ListeningClock = () =>
{
    if (Environment.CurrentManagedThreadId == raceReport && Interlocked.Exchange(ref raceStop, 1) == 0)
    {
        raceStopped = Task.Run(() => Raise("PlaybackStopped", Stop(againFiles[0], 2, playSessionId: "r")));
        raceStopped.Wait(300); // the Stop ends here, or waits for the report
    }

    return stoppedNow;
};
Raise("PlaybackProgress", Prog(againFiles[0], 1.5, playSessionId: "r")); // sent before the Stop
await raceStopped!;
PlaybackMonitor.ListeningClock = () => stoppedNow;
Check("stopped play: a report handled at the same moment as its Stop doesn't write over the Stop's place",
    PlaceOfFirst() == TimeSpan.FromMinutes(2).Ticks, PlaceOfFirst()?.ToString());

// ---------- an app closed, or cut off, without a Stop (dogear-bug-idle-stop-dead-app-old-place, seen live 24 Dec):
// 5-10 min later Jellyfin's idle check raises its Stop (SessionManager.cs 12.4 lines 639-662) at the last place it
// gave. The place another device reached meanwhile stays.
void ForgetChange(Guid file)
{
    Inside<System.Collections.IDictionary>(store, "_cleared").Remove((user.Id, file));
    if (Inside<Dictionary<Guid, UserProgress>>(store, "_users")[user.Id].Items.TryGetValue(file, out var kept))
    {
        kept.C = null;
    }
}

TrackedPosition? RecordOf(int file) => store.Get(user.Id, againFiles[file].Id);
string PlaceNow() { var r = svc.GetResume(relisten, user); return !r.IsStarted ? "none" : r.IsFinished ? "finished" : $"{r.FileIndex} {TimeSpan.FromTicks(r.PositionTicks).TotalMinutes}"; }
// This device plays to `minutes` in `file` and dies; `meanwhile`; then Jellyfin's idle Stop, which moved its own copy too.
// With no minutes: an app that never gave its place, whose Stop Jellyfin calls a completion.
async Task<string> Dead(int file, double? minutes, Action meanwhile, bool reports = true, string? playId = "dead")
{
    svc.ResetProgress(relisten, user);
    Started(againFiles[file], minutes: reports ? 0 : minutes, playId: playId);
    await Task.Delay(100);
    stoppedNow += TimeSpan.FromMinutes(minutes ?? 0);
    if (reports)
    {
        Raise("PlaybackProgress", Prog(againFiles[file], minutes!.Value, playSessionId: playId));
    }

    stoppedNow += TimeSpan.FromMinutes(1);
    meanwhile();
    await Task.Delay(100);
    IdleStop(file, minutes);
    return PlaceNow();
}

void IdleStop(int file, double? minutes)
{
    stoppedNow += TimeSpan.FromMinutes(8);
    if (minutes is double m)
    {
        JellyfinSaves(againFiles[file], m);
    }

    session.LastPlaybackCheckIn = DateTime.UtcNow.AddMinutes(-8);
    Raise("PlaybackStopped", Stop(againFiles[file], minutes, completed: minutes is null), arrived: false);
}

void OnPhone(int file, double from, double to)
{
    Started(againFiles[file], phone, "alive", minutes: from);
    stoppedNow += TimeSpan.FromMinutes(to - from);
    Raise("PlaybackProgress", Prog(againFiles[file], to - 0.5, on: phone, playSessionId: "alive"));
    Raise("PlaybackStopped", Stop(againFiles[file], to, on: phone, playSessionId: "alive"));
}

var deadPlace = await Dead(1, 6, () => OnPhone(1, 6, 9));
Check("dead app: Jellyfin's idle Stop doesn't take back the place another device reached", deadPlace == "1 9", deadPlace);
Check("dead app: ...and Jellyfin's own copy is put back to it", userData[(user.Id, againFiles[1].Id)].PlaybackPositionTicks == TimeSpan.FromMinutes(9).Ticks, userData[(user.Id, againFiles[1].Id)].PlaybackPositionTicks.ToString());
deadPlace = await Dead(1, 6, () => OnPhone(1, 6, 9), reports: false);
Check("dead app: the same when it died before its first report", deadPlace == "1 9", deadPlace);
deadPlace = await Dead(1, 6, () => OnPhone(1, 6, 9), playId: null);
Check("dead app: the same for an app that sends no play session id", deadPlace == "1 9", deadPlace);
deadPlace = await Dead(1, 6, () => OnPhone(2, 0, 9));
Check("dead app: the same when the other device went on to another file", deadPlace == "2 9", deadPlace);
deadPlace = await Dead(1, 6, () => OnPhone(2, 0, 9), reports: false);
Check("dead app: the same in another file, when it died before its first report", deadPlace == "2 9", deadPlace);
deadPlace = await Dead(1, 29.8, () => OnPhone(0, 3, 9));
Check("dead app: near its file's end, it doesn't finish the file over a place reached elsewhere", deadPlace == "0 9" && RecordOf(1) is { F: false }, $"{deadPlace} {RecordOf(1)?.F}");
deadPlace = await Dead(1, 6, () => svc.MarkUnplayed(relisten, user));
Check("dead app: a book marked unplayed since stays so, in Jellyfin's copy too", deadPlace == "none" && userData[(user.Id, againFiles[1].Id)].PlaybackPositionTicks == 0, deadPlace);
deadPlace = await Dead(1, 6, () => svc.SetPosition(relisten, user, TimeSpan.FromMinutes(12).Ticks));
Check("dead app: a place set by hand in an earlier file stays", deadPlace == "0 12", deadPlace);
deadPlace = await Dead(1, 6, () => svc.MarkFinished(relisten, user)); // JustFinishedLifetime is 0 here, so over, as in life
Check("dead app: a book marked played since stays finished", deadPlace == "finished", deadPlace);

deadPlace = await Dead(1, null, () => OnPhone(1, 6, 9), reports: false);
Check("dead app: started with no position, it doesn't finish the file over a place reached elsewhere", deadPlace == "1 9", deadPlace);

// Nothing changed since: as before.
deadPlace = await Dead(1, 6, () => { });
Check("dead app: with nothing changed since, its place stays", deadPlace == "1 6", deadPlace);

// ---------- whole-plugin review before 0.10.1.0, the last full round
// jellyfin-web can't load a file never heard before: it reports a start and, a moment on, a stop, both at the file's start.
svc.ResetProgress(relisten, user);
Started(againFiles[1], playId: "loads");
await Task.Delay(100);
stoppedNow += TimeSpan.FromMinutes(6);
Raise("PlaybackProgress", Prog(againFiles[1], 6, playSessionId: "loads"));
Raise("PlaybackStopped", Stop(againFiles[1], 6, playSessionId: "loads"));
await Task.Delay(20);
Started(againFiles[2], playId: "fails");
await Task.Delay(100);
stoppedNow += TimeSpan.FromSeconds(1);
JellyfinSaves(againFiles[2], 0);
Raise("PlaybackStopped", Stop(againFiles[2], 0, playSessionId: "fails"));
Check("a file that can't be loaded, never heard before: the book's place stays where it was", PlaceNow() == "1 6" && RecordOf(2) is null, $"{PlaceNow()} {RecordOf(2)?.P}");

// Two tabs of one browser are one session: one left paused in this book as the other plays another, and the phone goes on.
svc.ResetProgress(relisten, user);
Started(againFiles[1], playId: "tab1");
await Task.Delay(100);
stoppedNow += TimeSpan.FromMinutes(6);
Raise("PlaybackProgress", Prog(againFiles[1], 6, playSessionId: "tab1"));
stoppedNow += TimeSpan.FromMinutes(1);
var tab2 = index.GetBooks().First(b => b.Id != relisten.Id && b.Files[0] is AudioBook).Files[0];
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = tab2, Users = new List<User> { user }, PlaybackPositionTicks = 0, Session = session, PlaySessionId = "tab2" });
await Task.Delay(100);
OnPhone(1, 6, 9);
await Task.Delay(100);
Raise("PlaybackProgress", Prog(againFiles[1], 6, paused: true, playSessionId: "tab1"));
Check("left paused in a tab as another tab of the browser plays another book: its reports don't take back the phone's place", PlaceNow() == "1 9", PlaceNow());

// A finished book whose first file is a short opening, played by mistake for 3 s.
foreach (var f in againFiles) { store.Set(user.Id, f.Id, f.RunTimeTicks!.Value, true); } // ! : they have lengths
store.Set(user.Id, againFiles[0].Id, TimeSpan.FromSeconds(15).Ticks, true);
Started(againFiles[0], playId: "slip");
await Task.Delay(100);
stoppedNow += TimeSpan.FromSeconds(3);
Raise("PlaybackProgress", Prog(againFiles[0], 0.05, playSessionId: "slip"));
Check("a finished book with a short first file, played for 3 s: it stays finished", PlaceNow() == "finished", PlaceNow());
svc.ResetProgress(relisten, user);
deadPlace = await Dead(1, 6, () => { }, reports: false);
Check("dead app: ...recorded at the idle Stop when it died before its first report", deadPlace == "1 6" && RecordOf(1) is not null, deadPlace);
deadPlace = await Dead(1, 29.8, () => { });
Check("dead app: ...and near its file's end, the file is finished", deadPlace == "2 0" && RecordOf(1) is { F: true }, $"{deadPlace} {RecordOf(1)?.F}");
deadPlace = await Dead(1, null, () => { }, reports: false);
Check("dead app: started with no position and never heard again, its file isn't finished", deadPlace == "none" && RecordOf(1) is null, deadPlace);

// The app played on with no network, and its own Stop gets through, at another place than the last it gave. It counts
// when nobody else played since (below, back from no network). After another device went on, nothing tells that it was
// heard later than that (dogear-bug-offline-report-hides-elsewhere).
await Dead(1, 6, () => OnPhone(1, 6, 9));
Raise("PlaybackStopped", Stop(againFiles[1], 14, playSessionId: "dead"));
Check("dead app: back after another device went on, its own Stop where it played on to unheard isn't the place", PlaceNow() == "1 9", PlaceNow());

// ---------- a book left paused on one device (dogear-bug-paused-player-takes-place-back, seen live 24 Dec): its player
// goes on reporting the same place (jellyfin-web every 10 s), which isn't the place once another device played on.
async Task Paused(int file, double minutes, string playId = "tab")
{
    svc.ResetProgress(relisten, user);
    Started(againFiles[file], minutes: 0, playId: playId);
    await Task.Delay(100);
    stoppedNow += TimeSpan.FromMinutes(minutes);
    PausedReport(file, minutes, playId: playId);
}

void PausedReport(int file, double minutes, SessionInfo? on = null, string playId = "tab") => ReportAt(file, minutes, true, on, playId);

// A play's next report, 10 s after the last.
void ReportAt(int file, double minutes, bool paused, SessionInfo? on = null, string playId = "tab")
{
    JellyfinSaves(againFiles[file], minutes); // as Jellyfin does before it raises the report
    stoppedNow += TimeSpan.FromSeconds(10);
    Raise("PlaybackProgress", Prog(againFiles[file], minutes, paused: paused, on: on, playSessionId: playId));
}

// Left paused at 6 min and marked played, with one more report, not recorded, at 6.1 just after.
async Task ReportedAfterMarkPlayed()
{
    await Paused(1, 6);
    svc.JustFinishedLifetime = TimeSpan.FromSeconds(30);
    svc.MarkFinished(relisten, user);
    PausedReport(1, 6.1);
    svc.JustFinishedLifetime = TimeSpan.Zero;
}

await Paused(1, 6);
OnPhone(1, 6, 9);
PausedReport(1, 6);
PausedReport(1, 6);
Check("left paused: its reports don't take back the place another device reached", PlaceNow() == "1 9", PlaceNow());
Check("left paused: ...and Jellyfin's own copy is put back to it", userData[(user.Id, againFiles[1].Id)].PlaybackPositionTicks == TimeSpan.FromMinutes(9).Ticks, userData[(user.Id, againFiles[1].Id)].PlaybackPositionTicks.ToString());
Raise("PlaybackProgress", Prog(againFiles[1], 6.2, playSessionId: "tab"));
Check("left paused: played again there, its reports are the place", PlaceNow() == "1 6.2", PlaceNow());
await Paused(1, 6);
OnPhone(2, 0, 9);
PausedReport(1, 6);
Check("left paused: the same when the other device went on to another file", PlaceNow() == "2 9", PlaceNow());
await Paused(1, 6);
OnPhone(1, 6, 30);
OnPhone(2, 0, 30);
PausedReport(1, 6);
Check("left paused: a book finished on another device stays finished", PlaceNow() == "finished", PlaceNow());
await Paused(1, 6);
OnPhone(1, 6, 9);
svc.MarkUnplayed(relisten, user);
PausedReport(1, 6);
Check("left paused: another device's Mark unplayed, after it played on, stays", PlaceNow() == "none", PlaceNow());
await Paused(1, 6);
svc.MarkFinished(relisten, user);
PausedReport(1, 6);
Check("left paused: a Mark played with no other device's play is still undone by its reports (the user's decision)", PlaceNow() == "1 6", PlaceNow());
await Paused(1, 6);
Raise("PlaybackProgress", Prog(againFiles[1], 12, paused: true, playSessionId: "tab"));
Check("left paused: a place picked there while paused is the place", PlaceNow() == "1 12", PlaceNow());

// Play there after the pause (dogear-bug-paused-device-play-old-place, seen live 24 Dec): its player asks whether the
// book went on elsewhere meanwhile, to go on from there rather than from its own old place.
bool? Elsewhere(PlaybackController from, Guid book, long pausedMs, string? page = null) =>
    ((from.Elsewhere(book, pausedMs, page).Result as Microsoft.AspNetCore.Mvc.OkObjectResult)?.Value as ElsewhereDto)?.Moved;

var fromPixel = PlaybackFrom("dev1");

// Paused at 6 min now, changed by `meanwhile`: what its Play is told, by a pause since just before the change.
// playId: its play's id, and page: the page its player says it is in (two tabs, below). before: how it got there, when
// not by a Pause.
async Task<bool?> PlayAfter(Action meanwhile, PlaybackController? from = null, string playId = "tab", string? page = null, Func<Task>? before = null)
{
    await (before?.Invoke() ?? Paused(1, 6, playId));
    var since = System.Diagnostics.Stopwatch.StartNew();
    meanwhile();
    return Elsewhere(from ?? fromPixel, relisten.Id, since.ElapsedMilliseconds + 20, page);
}

Check("left paused, then Play: another device listened on: moved", await PlayAfter(() => OnPhone(1, 6, 9)) == true);
Check("left paused, then Play: ...and is still, after the reports and the idle Stop of the paused one", await PlayAfter(() => { OnPhone(1, 6, 9); PausedReport(1, 6); IdleStop(1, 6); }) == true);
Check("left paused, then Play: ...and for the other device, whose own play it was, not", await PlayAfter(() => OnPhone(1, 6, 9), fromPhone) == false);
Check("left paused, then Play: another device listened on in another file: moved", await PlayAfter(() => OnPhone(2, 0, 9)) == true);
Check("left paused, then Play: another device went back: moved", await PlayAfter(() => OnPhone(0, 0, 3)) == true);
Check("left paused, then Play: nothing happened elsewhere: not moved", await PlayAfter(() => PausedReport(1, 6)) == false);
Check("left paused, then Play: only its own reports, one late: not moved", await PlayAfter(() => Raise("PlaybackProgress", Prog(againFiles[1], 6.1, paused: true, playSessionId: "tab"))) == false);
Check("left paused, then Play: a place set by hand: moved", await PlayAfter(() => svc.SetPosition(relisten, user, TimeSpan.FromMinutes(35).Ticks)) == true);
Check("left paused, then Play: a place set by hand, undone by its own next report: not moved", await PlayAfter(() => { svc.SetPosition(relisten, user, TimeSpan.FromMinutes(35).Ticks); PausedReport(1, 6); }) == false, PlaceNow());
Check("left paused, then Play: ...and by hand again after that report: moved", await PlayAfter(() => { svc.SetPosition(relisten, user, TimeSpan.FromMinutes(35).Ticks); PausedReport(1, 6); svc.SetPosition(relisten, user, TimeSpan.FromMinutes(35).Ticks); }) == true, PlaceNow());
Check("left paused, then Play: finished elsewhere: not moved, nothing to go on from", await PlayAfter(() => { OnPhone(1, 6, 30); OnPhone(2, 0, 30); }) == false);
Check("left paused, then Play: its place cleared elsewhere: not moved", await PlayAfter(() => svc.MarkUnplayed(relisten, user)) == false);
sessionList.Remove(session); // its connection dropped as it slept (SessionManager.cs v12.4 CloseIfNeededAsync)
Check("left paused, then Play: its own session gone: its own last report isn't another device's", await PlayAfter(() => Raise("PlaybackProgress", Prog(againFiles[1], 6.1, paused: true, playSessionId: "tab"))) == false);
Check("left paused, then Play: ...and another device's play still is", await PlayAfter(() => OnPhone(1, 6, 9)) == true);
sessionList.Insert(0, session);
svc.ResetProgress(relisten, user);
OnPhone(1, 6, 9);
Check("left paused, then Play: another device played before the pause only: not moved (this one played on unheard, with no network)", Elsewhere(fromPixel, relisten.Id, 0) == false);
Check("left paused, then Play: a pause of any length is taken, by a clock set wrong", Elsewhere(fromPixel, relisten.Id, -5) == false
    && Elsewhere(fromPixel, relisten.Id, long.MaxValue) == true);
Check("left paused, then Play: a book that isn't there is refused as Play refuses it", playback.Elsewhere(Guid.NewGuid(), 1000).Result?.GetType() == (await playback.PlayAsync(Guid.NewGuid(), null, null)).Result?.GetType());

// The app suspended while paused, and closed only after another device went on: its Stop says nothing new.
await Paused(1, 6);
OnPhone(1, 6, 9);
stoppedNow += TimeSpan.FromMinutes(1);
Raise("PlaybackStopped", Stop(againFiles[1], 6, playSessionId: "tab"));
Check("left paused: closed after another device went on, it doesn't take the place back", PlaceNow() == "1 9", PlaceNow());
await Paused(1, 6);
IdleStop(1, 6);
OnPhone(1, 6, 9);
stoppedNow += TimeSpan.FromMinutes(1);
Raise("PlaybackStopped", Stop(againFiles[1], 6, playSessionId: "tab"));
Check("left paused: ...nor after Jellyfin's idle Stop came before that device went on", PlaceNow() == "1 9", PlaceNow());

// ---------- the same book in two tabs of one browser (dogear-bug-two-tabs-same-book, seen live 26 Dec): one device to
// Jellyfin, and one session. DogEar's player names its page in each play's id (player.js playSessionId), and a tab left
// paused is no more the place than a device left paused, once the other tab played on.
const string TabA = "dogear-taba-1", TabB = "dogear-tabb-1";
Task PausedInTab(int file, double minutes) => Paused(file, minutes, TabA);

// The other tab plays the file from one minute to another, and stops or is left paused there.
void InOtherTab(int file, double from, double to, bool stops = true, string playId = TabB)
{
    Started(againFiles[file], playId: playId, minutes: from);
    stoppedNow += TimeSpan.FromMinutes(to - from);
    Raise("PlaybackProgress", Prog(againFiles[file], to - 0.5, playSessionId: playId));
    if (stops)
    {
        Raise("PlaybackStopped", Stop(againFiles[file], to, playSessionId: playId));
    }
    else
    {
        PausedReport(file, to, playId: playId);
    }
}

await PausedInTab(1, 6);
InOtherTab(1, 6, 9);
PausedReport(1, 6, playId: TabA);
PausedReport(1, 6, playId: TabA);
Check("two tabs: the reports of the tab left paused don't take back the place the other tab reached", PlaceNow() == "1 9", PlaceNow());
Check("two tabs: ...and Jellyfin's own copy is put back to it", userData[(user.Id, againFiles[1].Id)].PlaybackPositionTicks == TimeSpan.FromMinutes(9).Ticks, userData[(user.Id, againFiles[1].Id)].PlaybackPositionTicks.ToString());
Raise("PlaybackStopped", Stop(againFiles[1], 6, playSessionId: TabA));
Check("two tabs: ...nor does its Stop, where it was paused", PlaceNow() == "1 9", PlaceNow());
await PausedInTab(1, 6);
InOtherTab(1, 6, 9);
Raise("PlaybackProgress", Prog(againFiles[1], 6.2, playSessionId: TabA));
Check("two tabs: played again in the tab left paused, its reports are the place", PlaceNow() == "1 6.2", PlaceNow());
await PausedInTab(1, 6);
InOtherTab(1, 6, 9);
Raise("PlaybackProgress", Prog(againFiles[1], 12, paused: true, playSessionId: TabA));
Check("two tabs: a place picked in the tab left paused is the place", PlaceNow() == "1 12", PlaceNow());
await PausedInTab(1, 6);
InOtherTab(1, 6, 9, stops: false);
var bothPaused = new List<string>();
for (var i = 0; i < 3; i++)
{
    PausedReport(1, 6, playId: TabA);
    bothPaused.Add(PlaceNow());
    PausedReport(1, 9, playId: TabB);
    bothPaused.Add(PlaceNow());
}

Check("two tabs: both left paused, the place stays where the later one stopped", bothPaused.All(place => place == "1 9"), string.Join(", ", bothPaused));
await PausedInTab(1, 6);
InOtherTab(2, 0, 9);
PausedReport(1, 6, playId: TabA);
Raise("PlaybackStopped", Stop(againFiles[1], 6, playSessionId: TabA));
Check("two tabs: the same when the other tab went on to another file", PlaceNow() == "2 9", PlaceNow());
await PausedInTab(1, 6);
InOtherTab(1, 6, 9);
InOtherTab(1, 9, 12, playId: "dogear-tabb-2");
PausedReport(1, 6, playId: TabA);
Check("two tabs: the same after the other tab's next start, whose id is new", PlaceNow() == "1 12", PlaceNow());
await PausedInTab(1, 6);
InOtherTab(1, 6, 9);
PausedReport(1, 6, playId: TabA);
IdleStop(1, 6);
Check("two tabs: Jellyfin's idle Stop of the tab left paused, which names no play, doesn't take the place back", PlaceNow() == "1 9", PlaceNow());

// Jellyfin counts a session's last report on by 1 s a second until the next one comes (SessionInfo.cs 12.4 lines 23,
// 383-441), and the tabs share the session: a count-on of the tab that plays, landing as a report of the paused tab is
// handled, gives that report's event its place, and leaves the session saying it plays (SessionManager.cs 12.4 lines
// 447-448, 947). Review rounds 1 and 2.
PlaybackProgressEventArgs CountedOn(double fromMinutes, int seconds, bool paused = true, string playId = TabA)
{
    var report = Prog(againFiles[1], fromMinutes, paused, playId);
    report.PlaybackPositionTicks += seconds * TimeSpan.TicksPerSecond;
    return report;
}

// The tab left paused in file 1 at 6 min; the other tab plays `file` and last reported `minutes`.
async Task PausedBesidePlaying(int file, double from, double minutes)
{
    await PausedInTab(1, 6);
    Started(againFiles[file], playId: TabB, minutes: from);
    stoppedNow += TimeSpan.FromMinutes(minutes - from);
    Raise("PlaybackProgress", Prog(againFiles[file], minutes, playSessionId: TabB));
}

// The paused tab's next report, its event `seconds` past the place the other tab last reported.
void PausedReportCountedOn(double otherAt, int seconds)
{
    JellyfinSaves(againFiles[1], 6);
    Raise("PlaybackProgress", CountedOn(otherAt, seconds), sessionPaused: false);
    CheckedIn(session, TimeSpan.FromMinutes(6).Ticks); // where the tab said it was (StartAutomaticProgress, line 961)
}

await PausedBesidePlaying(1, 6, 9);
PausedReportCountedOn(9, 3);
Check("two tabs: a report of the tab left paused that holds Jellyfin's count-on of the tab that plays isn't its place", PlaceNow() == "1 9", PlaceNow());
Check("two tabs: ...and Jellyfin's own copy is put back", userData[(user.Id, againFiles[1].Id)].PlaybackPositionTicks == TimeSpan.FromMinutes(9).Ticks, userData[(user.Id, againFiles[1].Id)].PlaybackPositionTicks.ToString());
Raise("PlaybackProgress", Prog(againFiles[1], 9.2, playSessionId: TabB));
PausedReport(1, 6, playId: TabA);
Check("two tabs: ...nor is its next report, where it was paused all the while", PlaceNow() == "1 9.2", PlaceNow());
await PausedBesidePlaying(2, 0, 3);
PausedReportCountedOn(3, 7);
PausedReport(1, 6, playId: TabA);
Check("two tabs: the same with the other tab in another file, whose place isn't given to the paused tab's file", PlaceNow() == "2 3" && store.Get(user.Id, againFiles[1].Id)?.P == TimeSpan.FromMinutes(6).Ticks,
    $"{PlaceNow()}, the paused tab's file at {store.Get(user.Id, againFiles[1].Id)?.P}");
await PausedBesidePlaying(1, 6, 9);
PausedReportCountedOn(9, 45);
Check("two tabs: the same however far Jellyfin counted on (the tab that plays reported nothing for 45 s)", PlaceNow() == "1 9", PlaceNow());
await PausedBesidePlaying(1, 6, 9);
Raise("PlaybackProgress", CountedOn(9, 3));
Check("two tabs: a place picked in the paused tab, whole seconds past the other's last report, is the place: the session still says paused", PlaceNow() == "1 9.05", PlaceNow());
await PausedInTab(1, 6);
InOtherTab(1, 6, 9, stops: false);
Raise("PlaybackProgress", CountedOn(9, 30));
Check("two tabs, both paused (neither is counted on): a place picked in one, whole seconds past the other's last report, is the place", PlaceNow() == "1 9.5", PlaceNow());
await Paused(1, 6);
Raise("PlaybackProgress", CountedOn(6, 10, playId: "tab"));
Check("one tab: a place picked while paused, whole seconds past its own last report, is the place", PlaceNow() == $"1 {TimeSpan.FromSeconds(370).TotalMinutes}", PlaceNow());
Started(againFiles[1], playId: "tab", minutes: 6);
Raise("PlaybackProgress", Prog(againFiles[1], 7, playSessionId: "tab"));
Raise("PlaybackProgress", CountedOn(7, 3, playId: "tab"), sessionPaused: false);
Check("one tab: its own play's count-on at its Pause is its place, a second off at most", PlaceNow() == "1 7.05", PlaceNow());
await PausedBesidePlaying(1, 6, 9);
Raise("PlaybackProgress", CountedOn(9, 3, paused: false), sessionPaused: false);
Check("two tabs: a report that plays, whole seconds past the other tab's, is its tab's place (played again there)", PlaceNow() == "1 9.05", PlaceNow());

// A file's last places are kept for eight pages of a session (PlaybackMonitor's PagesKept): the tab left paused is still
// told apart after seven others played on since its last report, and after an eighth, by what changed the book last.
async Task<string> AfterOtherTabs(int tabs)
{
    await PausedInTab(1, 6);
    for (var i = 0; i < tabs; i++)
    {
        InOtherTab(1, 6 + i, 7 + i, playId: $"dogear-tab{i}-1");
    }

    PausedReport(1, 6, playId: TabA);
    return PlaceNow();
}

Check("two tabs: the same after seven other tabs played on", await AfterOtherTabs(7) == "1 13", PlaceNow());
Check("two tabs: ...and after an eighth, when the last place of the tab left paused is forgotten", await AfterOtherTabs(8) == "1 14", PlaceNow());

// One page is one player: its own next start is no other tab's.
await PausedInTab(1, 6);
Raise("PlaybackStopped", Stop(againFiles[1], 6, playSessionId: TabA));
Started(againFiles[1], playId: "dogear-taba-2", minutes: 6);
Raise("PlaybackProgress", Prog(againFiles[1], 8, playSessionId: "dogear-taba-2"));
PausedReport(1, 8, playId: "dogear-taba-2");
Check("one tab: its own earlier play isn't another tab's", PlaceNow() == "1 8", PlaceNow());

// Play in the tab left paused: its page asks whether the book went on elsewhere, and names itself as its plays do.
Task<bool?> PlayInTabAfter(Action meanwhile, string? page = "taba") => PlayAfter(meanwhile, playId: TabA, page: page);

Check("two tabs, then Play in the one left paused: the other tab listened on: moved", await PlayInTabAfter(() => InOtherTab(1, 6, 9)) == true);
Check("two tabs, then Play: ...and is still, after the reports and the idle Stop of the paused one", await PlayInTabAfter(() => { InOtherTab(1, 6, 9); PausedReport(1, 6, playId: TabA); IdleStop(1, 6); }) == true);
Check("two tabs, then Play: ...and for the other tab, whose own play it was, not", await PlayInTabAfter(() => InOtherTab(1, 6, 9), "tabb") == false);
Check("two tabs, then Play: ...nor for a page that doesn't name itself (an older script, kept by the browser)", await PlayInTabAfter(() => InOtherTab(1, 6, 9), null) == false);
Check("two tabs, then Play: the other tab is left paused in another file: moved", await PlayInTabAfter(() => InOtherTab(2, 0, 9, stops: false)) == true);
Check("two tabs, then Play: only its own reports: not moved", await PlayInTabAfter(() => PausedReport(1, 6, playId: TabA)) == false);
Check("two tabs, then Play: the other tab's file was transcoded, which names no page: not moved (dogear-limit-two-tabs)", await PlayInTabAfter(() => InOtherTab(1, 6, 9, playId: "ps7")) == false);
Check("two tabs, then Play: another device listened on: moved, as before", await PlayInTabAfter(() => OnPhone(1, 6, 9)) == true);
Check("two tabs, then Play: the other tab played before the pause only: not moved", await PlayInTabAfter(() => InOtherTab(1, 6, 9)) == true && Elsewhere(fromPixel, relisten.Id, 0, "taba") == false);

// The page a play names, and what counts as another page's change.
Check("a play's page: from the id DogEar's player makes, and from no other", PlaybackMonitor.PageOf("dogear-k3x9-12") == "k3x9" && PlaybackMonitor.PageOf("dogear--1") is null
    && PlaybackMonitor.PageOf("dogear-k3x9") is null && PlaybackMonitor.PageOf("ps12") is null && PlaybackMonitor.PageOf(string.Empty) is null && PlaybackMonitor.PageOf(null) is null);
Check("a play's page: letters and digits only, 32 at most, as the server keeps it", PlaybackMonitor.PageOf("dogear-" + new string('a', 32) + "-1") == new string('a', 32)
    && PlaybackMonitor.PageOf("dogear-" + new string('a', 33) + "-1") is null && PlaybackMonitor.PageOf("dogear-k3 x9-1") is null && PlaybackMonitor.PageOf("dogear-k3-x9-1") is null
    && PlaybackMonitor.PageOf("dogear-k3\u00e9-1") is null);
var (paged, pagedSince) = (Guid.NewGuid(), DateTime.UtcNow.AddSeconds(-1));
store.Set(user.Id, paged, 5, false, playedOn: "pc", page: "taba");
bool ChangedForPage(string? page, string device = "pc") => store.ChangedSince(user.Id, new[] { paged }, pagedSince, device, byHand: false, page);
Check("a change by a page: one for the device's other pages, not for its own, nor for a play that names none", ChangedForPage("tabb") && !ChangedForPage("taba") && !ChangedForPage(null) && ChangedForPage("taba", "phone"));
store.Set(user.Id, paged, 6, false, playedOn: "pc");
Check("a change by a play that names no page: none for the device's pages", !ChangedForPage("tabb") && ChangedForPage(null, "phone"));
DateTime LastPlayedIn(string? page, string device = "pc") => store.LastPlayedOn(user.Id, new[] { paged }, device, page);
store.Set(user.Id, paged, 7, false, playedOn: "pc", page: "taba");
Check("the last play in a page: its own, or the device's when either names none, never another page's or device's",
    LastPlayedIn("taba") > pagedSince && LastPlayedIn(null) == LastPlayedIn("taba") && LastPlayedIn("tabb") == default && LastPlayedIn("taba", "phone") == default);
store.Remove(user.Id, new[] { paged });

// ---------- a device back from a lost connection (dogear-bug-offline-report-hides-elsewhere, seen live 27 Dec): it was
// last heard playing, its reports failed as its buffer played out, and it is heard again where it stands since.
// This device plays `file`, last heard at `minutes`, and is cut off for a minute (or not at all).
async Task HeardPlaying(int file, double minutes, string playId = "tab", bool cutOff = true)
{
    svc.ResetProgress(relisten, user);
    Started(againFiles[file], minutes: 0, playId: playId);
    await Task.Delay(100);
    stoppedNow += TimeSpan.FromMinutes(minutes);
    Raise("PlaybackProgress", Prog(againFiles[file], minutes, playSessionId: playId));
    stoppedNow += TimeSpan.FromMinutes(cutOff ? 1 : 0);
}

// Its report once it is back.
void BackAt(int file, double minutes, bool paused = true, string playId = "tab") => ReportAt(file, minutes, paused, playId: playId);

await HeardPlaying(1, 6);
BackAt(1, 6.1);
Check("back from no network: nobody else played, so where it stands is the place (it is ahead of the server)", PlaceNow() == "1 6.1", PlaceNow());
await HeardPlaying(1, 6);
BackAt(1, 14, paused: false);
Check("back from no network: ...however far it played on unheard", PlaceNow() == "1 14", PlaceNow());
await HeardPlaying(1, 6);
Raise("PlaybackStopped", Stop(againFiles[1], 14, playSessionId: "tab"));
Check("back from no network: ...and so is its Stop, when that comes first", PlaceNow() == "1 14", PlaceNow());
await HeardPlaying(1, 6);
svc.SetPosition(relisten, user, TimeSpan.FromMinutes(35).Ticks);
BackAt(1, 6.1);
Check("back from no network: a place set by hand meanwhile is undone by its report, as by any report of a book open there (the user's decision)", PlaceNow() == "1 6.1", PlaceNow());
await HeardPlaying(1, 6);
svc.SetPosition(relisten, user, TimeSpan.FromMinutes(35).Ticks);
Raise("PlaybackStopped", Stop(againFiles[1], 6.1, playSessionId: "tab"));
Check("back from no network: ...and by its Stop at another place than it last gave", PlaceNow() == "1 6.1", PlaceNow());
await Paused(1, 6);
OnPhone(1, 6, 9);
Raise("PlaybackProgress", Prog(againFiles[1], 12, paused: true, playSessionId: "tab"));
Check("left paused: a place picked there after another device played on is the place", PlaceNow() == "1 12", PlaceNow());

// Heard all along (its last report 22 s ago): two devices that play at once take the place in turns, as each one's
// report or Stop comes.
await HeardPlaying(1, 6, cutOff: false);
OnPhone(1, 6, 6.2);
BackAt(1, 6.3, paused: false);
Check("two devices play at once: a report that follows the other one's Stop is the place", PlaceNow() == "1 6.3", PlaceNow());
await HeardPlaying(1, 6, cutOff: false);
OnPhone(1, 6, 6.2);
stoppedNow += TimeSpan.FromSeconds(10);
Raise("PlaybackStopped", Stop(againFiles[1], 6.3, playSessionId: "tab"));
Check("two devices play at once: ...and so is a Stop that does", PlaceNow() == "1 6.3", PlaceNow());
await HeardPlaying(1, 6, cutOff: false);
OnPhone(1, 6, 6.2);
stoppedNow += TimeSpan.FromSeconds(9);
BackAt(1, 6.5, paused: false);
Check("two devices play at once: two of its reports lost, the third a second late (31 s): still the place", PlaceNow() == "1 6.5", PlaceNow());

// Another device played on while this one was cut off. What its listener does there once it is back is the place: a
// place picked, or the book played on.
await HeardPlaying(1, 6);
OnPhone(1, 6, 9);
BackAt(1, 6.1);
BackAt(1, 12);
Check("back from no network: a place picked there once it is back is the place", PlaceNow() == "1 12", PlaceNow());
await HeardPlaying(1, 6);
OnPhone(1, 6, 9);
BackAt(1, 6.2, paused: false);
BackAt(1, 6.4, paused: false);
Check("back from no network, still playing: its second report is the place (the listener hears it there now)", PlaceNow() == "1 6.4", PlaceNow());

// Its Play, on a player that stands paused, asks whether the book went on elsewhere.
Task<bool?> PlayOnceBack(Action meanwhile) => PlayAfter(meanwhile, before: () => HeardPlaying(1, 6));

Check("back from no network, then Play: another device listened on, asked before its first report: moved", await PlayOnceBack(() => OnPhone(1, 6, 9)) == true);
Check("back from no network, then Play: nobody else played: not moved", await PlayOnceBack(() => BackAt(1, 6.1)) == false);

// Another device played on meanwhile: where the one cut off stands was heard before that, as far as anyone knows.
await HeardPlaying(1, 6);
OnPhone(1, 6, 9);
BackAt(1, 6.1);
Check("back from no network: its first report doesn't take back the place another device reached meanwhile", PlaceNow() == "1 9", PlaceNow());
Check("back from no network: ...and Jellyfin's own copy is put back to it", userData[(user.Id, againFiles[1].Id)].PlaybackPositionTicks == TimeSpan.FromMinutes(9).Ticks, userData[(user.Id, againFiles[1].Id)].PlaybackPositionTicks.ToString());
BackAt(1, 6.1);
BackAt(1, 6.1);
Check("back from no network: ...nor do its next reports, where it stands", PlaceNow() == "1 9", PlaceNow());
Raise("PlaybackStopped", Stop(againFiles[1], 6.1, playSessionId: "tab"));
Check("back from no network: ...nor does its Stop there", PlaceNow() == "1 9", PlaceNow());
await HeardPlaying(1, 6);
OnPhone(1, 6, 9);
BackAt(1, 6.1, paused: false);
BackAt(1, 6.1, paused: false);
Check("back from no network: the same for a player that still says it plays (it asks for its stream again)", PlaceNow() == "1 9", PlaceNow());
await HeardPlaying(1, 6);
OnPhone(2, 0, 9);
BackAt(1, 6.1);
Check("back from no network: the same when the other device went on to another file", PlaceNow() == "2 9", PlaceNow());
await HeardPlaying(1, 6);
OnPhone(1, 6, 9);
Raise("PlaybackStopped", Stop(againFiles[1], 6.1, playSessionId: "tab"));
Check("back from no network: the same when its Stop comes first (closed as its connection returns)", PlaceNow() == "1 9", PlaceNow());
await HeardPlaying(1, 6, TabA);
InOtherTab(1, 6, 9);
BackAt(1, 6.1, playId: TabA);
Check("back from no network: the same for a tab last heard playing, once another tab of its browser played on", PlaceNow() == "1 9", PlaceNow());

// Play pressed there once it is back: no place where it stands, the place once it plays on.
await HeardPlaying(1, 6);
OnPhone(1, 6, 9);
BackAt(1, 6.1);
BackAt(1, 6.1, paused: false);
Check("back from no network: Play there, where it stands, is no place yet", PlaceNow() == "1 9", PlaceNow());
BackAt(1, 6.3, paused: false);
Check("back from no network: ...and played on there, its reports are the place", PlaceNow() == "1 6.3", PlaceNow());
Check("back from no network, then Play: another device listened on, asked after its first report: moved too", await PlayOnceBack(() => { OnPhone(1, 6, 9); BackAt(1, 6.1); }) == true);

// A client whose reports come more than 35 s apart (Jellyfin sets no interval), last heard before another device played
// on: its first report since isn't the place, and its play counts from the next one on (review round 1).
await HeardPlaying(1, 6);
OnPhone(1, 6, 9);
stoppedNow += TimeSpan.FromSeconds(30);
BackAt(1, 7, paused: false);
Check("reports 40 s apart: the first after another device played on isn't the place", PlaceNow() == "1 9", PlaceNow());
stoppedNow += TimeSpan.FromSeconds(30);
BackAt(1, 8, paused: false);
Check("reports 40 s apart: ...and the next one is", PlaceNow() == "1 8", PlaceNow());
stoppedNow += TimeSpan.FromSeconds(40);
Raise("PlaybackStopped", Stop(againFiles[1], 8.5, playSessionId: "tab"));
Check("reports 40 s apart: ...and so is its Stop", PlaceNow() == "1 8.5", PlaceNow());
await HeardPlaying(1, 6);
OnPhone(1, 6, 9);
BackAt(1, 6.1);
stoppedNow += TimeSpan.FromSeconds(40);
Raise("PlaybackStopped", Stop(againFiles[1], 7, playSessionId: "tab"));
Check("back from no network: a Stop at another place, 40 s after the report that wasn't taken, is the place (played on there)", PlaceNow() == "1 7", PlaceNow());

// Cut off again in the same play, after one report got through, as the other device played on (review round 2): what
// counts is what changed since the play was last heard, recorded then or not.
await HeardPlaying(1, 6);
OnPhone(1, 6, 9);
BackAt(1, 6.1, paused: false);
OnPhone(1, 9, 20);
BackAt(1, 7.5, paused: false);
Check("cut off twice: its report after the second time doesn't take back the place the other device reached since", PlaceNow() == "1 20", PlaceNow());
BackAt(1, 7.7, paused: false);
Check("cut off twice: ...and played on there, its next report is the place", PlaceNow() == "1 7.7", PlaceNow());
await HeardPlaying(1, 6);
OnPhone(1, 6, 9);
BackAt(1, 6.1, paused: false);
OnPhone(1, 9, 20);
Raise("PlaybackStopped", Stop(againFiles[1], 7.5, playSessionId: "tab"));
Check("cut off twice: nor does its Stop, when that comes first", PlaceNow() == "1 20", PlaceNow());
await HeardPlaying(1, 6);
OnPhone(1, 6, 9);
BackAt(1, 6.1, paused: false);
stoppedNow += TimeSpan.FromMinutes(11);
BackAt(1, 7.5, paused: false);
Check("cut off twice: nothing changed elsewhere the second time, so where it stands is the place", PlaceNow() == "1 7.5", PlaceNow());

// A probe of Outdated, where two review rounds each found an error: random plays of one file on two devices, each heard
// at times and cut off at times, paused or playing, standing still or moved, the last event a Stop. After every event
// the book's place is checked against the rule as it is said, kept here by the order of the events alone: a report or
// a Stop isn't the place when the other device's play changed the book
// - since this play's last recorded place, where it only repeats its place;
// - since this play was last heard, where it is at another place and said it plays then, over 35 s ago.
// Returns what went wrong first, or null.
async Task<string?> RandomPlays(int seed)
{
    var random = new Random(seed);
    var devices = new[] { (On: session, PlayId: "tab"), (On: phone, PlayId: "alive") };
    svc.ResetProgress(relisten, user);
    foreach (var device in devices)
    {
        Started(againFiles[1], device.On, device.PlayId, minutes: 0);
    }

    await Task.Delay(100);
    // By device: the events its place was last recorded at, it was last heard at, and its play last changed the book at;
    // when it was last heard, and whether it said it plays then; its place.
    int[] recorded = { 0, 0 }, heard = { 0, 0 }, changed = { 0, 0 };
    DateTime[] heardAt = { stoppedNow, stoppedNow };
    bool[] playing = { true, true };
    double?[] place = { null, null };
    var book = 0.0; // the first event is always the place
    var next = 6.0;
    var trace = new List<string>();
    const int Events = 12;
    for (var n = 1; n <= Events; n++)
    {
        var d = random.Next(2);
        var gap = random.Next(3) == 0 ? 45 : 10;
        var repeats = place[d] is not null && random.Next(3) == 0;
        var at = repeats ? place[d]!.Value : next += 0.1;
        var paused = random.Next(3) == 0;
        stoppedNow += TimeSpan.FromSeconds(gap);
        var unheard = playing[d] && stoppedNow - heardAt[d] > TimeSpan.FromSeconds(35);
        if (!((repeats || unheard) && changed[1 - d] > (repeats ? recorded[d] : heard[d])))
        {
            if (book != at)
            {
                changed[d] = n;
            }

            (book, recorded[d]) = (at, n);
        }

        (heard[d], heardAt[d], playing[d], place[d]) = (n, stoppedNow, !paused, at);
        JellyfinSaves(againFiles[1], at);
        if (n == Events)
        {
            Raise("PlaybackStopped", Stop(againFiles[1], at, on: devices[d].On, playSessionId: devices[d].PlayId));
        }
        else
        {
            Raise("PlaybackProgress", Prog(againFiles[1], at, paused, devices[d].PlayId, devices[d].On));
        }

        trace.Add($"{devices[d].PlayId} +{gap}s {(n == Events ? "stops" : paused ? "paused" : "plays")} at {at:0.0}");
        if (svc.GetResume(relisten, user) is not { IsStarted: true, IsFinished: false, FileIndex: 1, PositionTicks: var ticks } || ticks != TimeSpan.FromMinutes(book).Ticks)
        {
            return $"run {seed}: {string.Join("; ", trace)}: the place is {PlaceNow()}, not {book:0.0}";
        }
    }

    return null;
}

string? wrongPlay = null;
for (var seed = 1; seed <= 60 && wrongPlay is null; seed++)
{
    wrongPlay = await RandomPlays(seed);
}

Check("60 random plays of a file on two devices, each cut off at times: every report and Stop is the place, or isn't, as the rule says", wrongPlay is null, wrongPlay);

// ---------- a book left open on a device through a restart of the server (dogear-bug-restart-old-place-back, seen live
// 28 Dec): its player goes on reporting, with no new start, to a server that has heard of no play yet.
// Restarts the server, as far as the places go: what progress.json holds is all the store has, and a new monitor
// listens. A store of its own reads the file, so that every dictionary of this one holds what a new server's would.
async Task Restarted()
{
    store.Flush();
    using (var read = new ProgressStore(paths, NullLogger<ProgressStore>.Instance))
    {
        foreach (var field in typeof(ProgressStore).GetFields(BindingFlags.Instance | BindingFlags.NonPublic).Where(f => f.FieldType.IsAssignableTo(typeof(System.Collections.IDictionary))))
        {
            var (here, there) = ((System.Collections.IDictionary)field.GetValue(store)!, (System.Collections.IDictionary)field.GetValue(read)!);
            here.Clear();
            foreach (System.Collections.DictionaryEntry entry in there)
            {
                here[entry.Key] = entry.Value;
            }
        }
    }

    foreach (var on in new[] { session, phone })
    {
        CheckedIn(on, null);
        on.NowPlayingItem = null;
    }

    await Arrivals.Monitor(sessions, svc, store, NullLogger<PlaybackMonitor>.Instance).StartAsync(default); // takes the events over
    stoppedNow += TimeSpan.FromSeconds(30);
}

// Left paused at 6 min here, played on to 9 on the phone, and the server restarted.
async Task PausedThroughRestart()
{
    await Paused(1, 6);
    OnPhone(1, 6, 9);
    await Restarted();
}

await PausedThroughRestart();
PausedReport(1, 6);
Check("a restart: the first report of a device left paused doesn't take back the place another device reached", PlaceNow() == "1 9", PlaceNow());
Check("a restart: ...and Jellyfin's own copy is put back to it", userData[(user.Id, againFiles[1].Id)].PlaybackPositionTicks == TimeSpan.FromMinutes(9).Ticks, userData[(user.Id, againFiles[1].Id)].PlaybackPositionTicks.ToString());
PausedReport(1, 6);
PausedReport(1, 6);
Check("a restart: ...nor do its next ones", PlaceNow() == "1 9", PlaceNow());
await Restarted();
PausedReport(1, 6);
Check("a restart: ...nor its first after a second restart", PlaceNow() == "1 9", PlaceNow());
Raise("PlaybackStopped", Stop(againFiles[1], 6, playSessionId: "tab"));
Check("a restart: ...nor its Stop there", PlaceNow() == "1 9", PlaceNow());
await PausedThroughRestart();
Check("a restart, then Play on the device left paused, before any report: the book moved elsewhere", Elsewhere(fromPixel, relisten.Id, 60_000) == true);
PausedReport(1, 6);
Check("a restart, then Play: ...and after its first report too", Elsewhere(fromPixel, relisten.Id, 60_000) == true);
BackAt(1, 6.2, paused: false);
Check("a restart: played on there after that, its next report is the place", PlaceNow() == "1 6.2", PlaceNow());
await PausedThroughRestart();
PausedReport(1, 6);
PausedReport(1, 12);
Check("a restart: ...and so is a place picked there", PlaceNow() == "1 12", PlaceNow());
await Paused(1, 6);
OnPhone(2, 0, 9);
await Restarted();
PausedReport(1, 6);
Check("a restart: the same when the other device went on to another file", PlaceNow() == "2 9", PlaceNow());
await Paused(1, 6);
OnPhone(1, 6, 30);
OnPhone(2, 0, 30);
await Restarted();
PausedReport(1, 6);
Check("a restart: a book finished on another device stays finished", PlaceNow() == "finished", PlaceNow());
await Paused(1, 6);
OnPhone(1, 6, 9);
svc.SetPosition(relisten, user, TimeSpan.FromMinutes(30 + 20).Ticks);
await Restarted();
PausedReport(1, 6);
Check("a restart: a place set by hand after the other device played stays too", PlaceNow() == "1 20", PlaceNow());

// Nothing newer elsewhere: a device that played through the restart is ahead of the server.
await HeardPlaying(1, 6);
await Restarted();
BackAt(1, 7, paused: false);
Check("a restart: the first report of the device that played last is the place", PlaceNow() == "1 7", PlaceNow());
await PausedThroughRestart();
ReportAt(1, 9.4, false, phone, "alive");
Check("a restart: ...also when another one stood paused in the book", PlaceNow() == "1 9.4", PlaceNow());
PausedReport(1, 6);
Check("a restart: ...whose own first report still isn't", PlaceNow() == "1 9.4", PlaceNow());
await Paused(1, 6);
svc.SetPosition(relisten, user, TimeSpan.FromMinutes(35).Ticks);
await Restarted();
PausedReport(1, 6);
Check("a restart: a place set by hand, with no other device's play, is undone by the reports of a book open there, as without one (the user's decision)", PlaceNow() == "1 6", PlaceNow());

// Two tabs of one browser: told apart by the page each play names, which is saved too.
await PausedInTab(1, 6);
InOtherTab(1, 6, 9);
await Restarted();
PausedReport(1, 6, playId: TabA);
Check("a restart: a tab left paused doesn't take back the place another tab of its browser reached", PlaceNow() == "1 9", PlaceNow());
await PausedInTab(1, 6);
InOtherTab(1, 6, 9);
await Restarted();
BackAt(1, 9.3, paused: false, playId: TabB);
Check("a restart: ...and the other tab's first report is the place", PlaceNow() == "1 9.3", PlaceNow());

await PausedInTab(1, 6);
InOtherTab(1, 6, 9, stops: false);
await Restarted();
var afterRestart = new List<string>();
for (var i = 0; i < 2; i++)
{
    PausedReport(1, 9, playId: TabB);
    afterRestart.Add(PlaceNow());
    PausedReport(1, 6, playId: TabA);
    afterRestart.Add(PlaceNow());
}

Check("a restart: two tabs both left paused, the later one heard first: the place stays where that one stopped", afterRestart.All(place => place == "1 9"), string.Join(", ", afterRestart));

// A Stop with no start or report since the restart counts, whatever changed the book: an app may send its Stop alone,
// and so does jellyfin-web for a file stopped as it loads.
await PausedInTab(1, 6);
Raise("PlaybackStopped", Stop(againFiles[2], 20, playSessionId: "dogear-tabc-1"));
Check("a file picked in a page just opened, stopped as it loads (a Stop with no start): the place picked is the place", PlaceNow() == "2 20", PlaceNow());
await PausedInTab(1, 6);
OnPhone(1, 6, 9);
await Restarted();
Raise("PlaybackStopped", Stop(againFiles[1], 6, playSessionId: TabA));
Check("a restart: the Stop of a tab left paused, closed before its first report, takes the place back (known limit)", PlaceNow() == "1 6", PlaceNow());

// Known limits: what the first report since the restart tells may be a place picked meanwhile, or the only one of an app
// that reports no start. It can't be told from a player left open, or cut off as it played.
await PausedThroughRestart();
PausedReport(1, 12);
PausedReport(1, 12);
Check("a restart: a place picked on the device left paused before its first report isn't the place while it stands there (known limit)", PlaceNow() == "1 9", PlaceNow());
ReportAt(1, 12.2, false);
Check("a restart: ...and is once it plays on", PlaceNow() == "1 12.2", PlaceNow());

// What is saved, and what an earlier release saved: a place alone.
await PausedInTab(1, 6);
InOtherTab(1, 6, 9);
svc.SetPosition(relisten, user, TimeSpan.FromMinutes(30 + 9).Ticks); // by hand after: who played last stays known
store.Flush();
var savedChange = ReadOnce<Dictionary<Guid, UserProgress>>(paths, "progress.json")![user.Id].Items[againFiles[1].Id].C;
Check("what changed a place last is saved with it: the device, its page and when, and when by hand", savedChange is { D: "dev1", G: "tabb" } && savedChange.A > DateTime.UtcNow.AddMinutes(-1) && savedChange.A.Kind == DateTimeKind.Utc && savedChange.H >= savedChange.A, savedChange?.ToString());
var longDevice = LongId('a');
store.Set(user.Id, againFiles[2].Id, 5, false, playedOn: longDevice);
Check("a long device id is saved short, and still known", RecordOf(2)!.C!.D!.Length < 100 && store.LastPlayedOn(user.Id, [againFiles[2].Id], longDevice, null) > default(DateTime)
    && !store.ChangedSince(user.Id, [againFiles[2].Id], default, longDevice, byHand: false, null) && store.ChangedSince(user.Id, [againFiles[2].Id], default, LongId('b'), byHand: false, null));
await Paused(1, 6);
OnPhone(1, 6, 9);
foreach (var file in againFiles)
{
    ForgetChange(file.Id);
}

store.SaveSleep(user.Id, null, null); // changes nothing, and has the file written
store.Flush();
Check("a place with nothing known of who changed it is saved as earlier releases did", !File.ReadAllText(DataFile(tmp, "progress.json")).Contains("\"C\":null", StringComparison.Ordinal));
await Restarted();
PausedReport(1, 6);
Check("a restart onto what an earlier release saved: the first report is the place, as it was then", PlaceNow() == "1 6", PlaceNow());
await monitor.StartAsync(default); // the events go back to the tests' own

// Its last report wasn't recorded, and is where Jellyfin's idle Stop comes: one just after a Mark played, and a late one
// (handled after its play's Stop) of a book marked unplayed since.
await ReportedAfterMarkPlayed();
IdleStop(1, 6.1);
Check("dead app: a last report just after Mark played: the idle Stop leaves the book finished", PlaceNow() == "finished", PlaceNow());
await Paused(1, 6);
Raise("PlaybackStopped", Stop(againFiles[1], 7, playSessionId: "tab"));
PausedReport(1, 6.5);
svc.MarkUnplayed(relisten, user);
IdleStop(1, 6.5);
Check("dead app: a late report, then Mark unplayed: the idle Stop leaves the book unplayed", PlaceNow() == "none", PlaceNow());

// Review round 1.
// Jellyfin's own 1 s tick, landing as a report is handled, gives the report's event its place, not the app's; the idle
// Stop comes at the app's (SessionManager.cs 12.4 lines 448, 661, 947).
await Paused(1, 6);
CheckedIn(session, TimeSpan.FromMinutes(5.9).Ticks);
OnPhone(1, 6, 9);
IdleStop(1, 5.9);
Check("dead app: its last report's event held Jellyfin's tick, the idle Stop its own place: still not the place", PlaceNow() == "1 9", PlaceNow());

// A start's event handled after its play's first report (a start is raised on the thread pool).
await Paused(1, 6.1);
Started(againFiles[1], minutes: 6, playId: "tab");
CheckedIn(session, TimeSpan.FromMinutes(6.1).Ticks);
await Task.Delay(100);
OnPhone(1, 6, 9);
IdleStop(1, 6.1);
Check("dead app: its start handled after its first report: the idle Stop isn't the place", PlaceNow() == "1 9", PlaceNow());

// The app started where the book was, and died before its first report.
svc.ResetProgress(relisten, user);
svc.SetFileProgress(relisten, user, againFiles[1].Id, TimeSpan.FromMinutes(6).Ticks, false);
Started(againFiles[1], minutes: 6);
await Task.Delay(100);
svc.MarkUnplayed(relisten, user);
IdleStop(1, 6);
Check("dead app: died before its first report, then Mark unplayed: the book stays unplayed", PlaceNow() == "none", PlaceNow());

// A file DogEar has no record of, never cleared: a played mark it had as its play started, from before DogEar was
// installed, stays, but not the one Jellyfin sets for an idle Stop with no position.
foreach (var (minutes, had) in new (double?, bool)[] { (6, true), (null, false), (null, true) })
{
    svc.ResetProgress(relisten, user);
    JellyfinSaves(againFiles[1], 0);
    userData[(user.Id, againFiles[1].Id)].Played = had;
    Started(againFiles[1], minutes: minutes);
    await Task.Delay(100);
    OnPhone(2, 0, 9);
    ForgetChange(againFiles[1].Id); // it was never cleared
    JellyfinSaves(againFiles[1], minutes ?? 0);
    var jellyfins = userData[(user.Id, againFiles[1].Id)];
    jellyfins.Played = true;
    Raise("PlaybackStopped", Stop(againFiles[1], minutes, completed: minutes is null), arrived: false);
    Check($"dead app: a file only Jellyfin knows {(had ? "keeps its played mark" : "gets no played mark")} at a Stop {(minutes is null ? "with no position" : "there")}, and isn't the place",
        PlaceNow() == "2 9" && jellyfins.Played == had, $"{PlaceNow()} {jellyfins.Played}");
}

// An earlier listen's mark, on a file heard again up to its last minutes: nobody took it off, so it stays.
await PlayedAgainTo27();
OnPhone(2, 0, 9);
JellyfinSaves(againFiles[1], 0);
userData[(user.Id, againFiles[1].Id)].Played = true;
Raise("PlaybackStopped", Stop(againFiles[1], 27, completed: true), arrived: false);
Check("dead app: an earlier listen's played mark stays on a file heard again up to its last minutes",
    PlaceNow() == "2 9" && userData[(user.Id, againFiles[1].Id)].Played, $"{PlaceNow()} {userData[(user.Id, againFiles[1].Id)].Played}");
async Task PlayedAgainTo27()
{
    svc.ResetProgress(relisten, user);
    JellyfinSaves(againFiles[1], 0);
    userData[(user.Id, againFiles[1].Id)].Played = true;
    Started(againFiles[1], minutes: 0, playId: "tab");
    await Task.Delay(100);
    stoppedNow += TimeSpan.FromMinutes(27);
    PausedReport(1, 27);
}

// An earlier listen's mark, taken off during the play as the place was set by hand on another device, doesn't come back.
await PlayedAgainTo27();
svc.SetPosition(relisten, user, TimeSpan.FromMinutes(30 + 12).Ticks);
JellyfinSaves(againFiles[1], 0);
userData[(user.Id, againFiles[1].Id)].Played = true;
Raise("PlaybackStopped", Stop(againFiles[1], 27, completed: true), arrived: false);
Check("dead app: a played mark taken off by a place set since doesn't come back with the idle Stop",
    PlaceNow() == "1 12" && !userData[(user.Id, againFiles[1].Id)].Played, $"{PlaceNow()} {userData[(user.Id, againFiles[1].Id)].Played}");

// Records lost as a data file that couldn't be read for a while is read again (Storage/BatchedSave) weren't cleared by anyone.
await Paused(1, 6);
Inside<Dictionary<Guid, UserProgress>>(store, "_users")[user.Id].Items.Clear();
IdleStop(1, 6);
Check("dead app: its record lost with the data file, not cleared: the idle Stop records the place again", RecordOf(1)?.P == TimeSpan.FromMinutes(6).Ticks, PlaceNow());

// A place picked here while paused counts, though the device that played last sits paused and goes on reporting.
svc.ResetProgress(relisten, user);
Started(againFiles[0], phone, "alive");
await Task.Delay(100);
stoppedNow += TimeSpan.FromMinutes(9);
PausedReport(0, 9, phone, "alive");
Started(againFiles[2], minutes: 4, playId: "tab");
await Task.Delay(100);
PausedReport(0, 9, phone, "alive");
PausedReport(2, 4);
Check("left paused: a place picked and left paused here counts over the other device's paused reports", PlaceNow() == "2 4", PlaceNow());
PausedReport(0, 9, phone, "alive");
Check("left paused: ...which don't take it back", PlaceNow() == "2 4", PlaceNow());

// The device slept, and its session is a new one as it wakes: Jellyfin gives it the same id (SessionManager.cs line 549).
await Paused(1, 6);
OnPhone(1, 6, 9);
var awake = new SessionInfo(sessions, NullLogger.Instance) { Id = session.Id, UserId = user.Id, DeviceId = session.DeviceId, DeviceName = session.DeviceName };
PausedReport(1, 6, awake);
Check("left paused: a device that slept doesn't take the place back as it wakes", PlaceNow() == "1 9", PlaceNow());

// A device's own late Stop of a transcoded play isn't another's change: the next start's place, stopped there, is the
// place, in the next file (a chapter picked, left paused) and in the same one.
foreach (var before in new[] { 0, 1 })
{
    svc.ResetProgress(relisten, user);
    Started(againFiles[before], playId: "t1");
    await Task.Delay(100);
    stoppedNow += TimeSpan.FromMinutes(5);
    Raise("PlaybackProgress", Prog(againFiles[before], 5, playSessionId: "t1"));
    Started(againFiles[1], minutes: 7, playId: "t2");
    await Task.Delay(100);
    stoppedNow += TimeSpan.FromSeconds(2);
    Raise("PlaybackStopped", Stop(againFiles[before], 5.1, playSessionId: "t1"), arrived: false);
    stoppedNow += TimeSpan.FromSeconds(20);
    Raise("PlaybackStopped", Stop(againFiles[1], 7, playSessionId: "t2"));
    Check($"a file started and stopped at one place is the place, though a late Stop of file {before + 1} came between", PlaceNow() == "1 7", PlaceNow());
}

// A late report after its play's Stop and a Mark unplayed: Jellyfin's copy, which it set again, isn't the place either.
await Paused(1, 6);
Raise("PlaybackStopped", Stop(againFiles[1], 7, playSessionId: "tab"));
svc.MarkUnplayed(relisten, user);
PausedReport(1, 6.5);
Check("stopped play: a late report after a Mark unplayed leaves the book unplayed", PlaceNow() == "none", PlaceNow());

// Review round 2.
// A convert puts a place back where it was when the convert was recorded, dated then (M4bCombiner.Migration.cs): no one's change.
await Paused(1, 6);
store.Set(user.Id, againFiles[1].Id, TimeSpan.FromMinutes(3).Ticks, false, heardUtc: DateTime.UtcNow.AddMinutes(-5));
IdleStop(1, 6);
Check("dead app: an older place moved in by a convert isn't a change: the idle Stop is the place", PlaceNow() == "1 6", PlaceNow());

// A renamed file is a new item, which its record moves to (here file 3's id stands for it): the change goes with it.
svc.ResetProgress(relisten, user);
Started(againFiles[0], minutes: 12, playId: "tab");
await Task.Delay(100);
OnPhone(1, 0, 9);
store.MovePositions(new[] { (user.Id, againFiles[1].Id, againFiles[2].Id, store.Get(user.Id, againFiles[1].Id)!.Key!) }, _ => null); // ! : just heard
ForgetChange(againFiles[1].Id); // no file of a book has the old id
Raise("PlaybackStopped", Stop(againFiles[0], 12, playSessionId: "tab"));
Check("left paused: closed after the file another device played was renamed, it doesn't take the place back", PlaceNow() == "2 9", PlaceNow());

// Suspended just after a Mark played, its session gone, and closed later: its Stop comes on a new session with the same id.
await ReportedAfterMarkPlayed();
Raise("PlaybackStopped", Stop(againFiles[1], 6.1, on: awake, playSessionId: "tab"));
Check("left paused: closed later at a last report just after Mark played, the book stays finished", PlaceNow() == "finished", PlaceNow());

// Tidying round 2's fixes. The same, its last report not recorded for being at the file's first seconds.
await Paused(1, 6);
Started(againFiles[1], minutes: 0, playId: "tab");
await Task.Delay(100);
PausedReport(1, 0.1);
svc.MarkUnplayed(relisten, user);
Raise("PlaybackStopped", Stop(againFiles[1], 0.1, on: awake, playSessionId: "tab"));
Check("left paused: closed later at a file's first seconds, after a Mark unplayed, the book stays unplayed", PlaceNow() == "none", PlaceNow());

// Jellyfin marks a file played at a Stop in a book's last 5 minutes (UserDataManager.cs v12.4 lines 503-508).
await Paused(1, 27);
OnPhone(1, 6, 9);
JellyfinSaves(againFiles[1], 0);
userData[(user.Id, againFiles[1].Id)].Played = true;
Raise("PlaybackStopped", Stop(againFiles[1], 27, completed: true), arrived: false);
var markDropped = userData[(user.Id, againFiles[1].Id)];
Check("dead app: in its file's last minutes, Jellyfin's played mark for the idle Stop isn't kept either", PlaceNow() == "1 9" && markDropped is { Played: false } && markDropped.PlaybackPositionTicks == TimeSpan.FromMinutes(9).Ticks, $"{PlaceNow()} {markDropped.Played}");

// Whole-plugin review before 0.10.1.0, round 1.
// An app that started file 2 with no position where the listener was in it, and was never heard again: the place stays,
// and Jellyfin's copy, which its idle Stop marked played, is put back.
svc.ResetProgress(relisten, user);
svc.SetFileProgress(relisten, user, againFiles[1].Id, TimeSpan.FromMinutes(6).Ticks, false);
Started(againFiles[1], minutes: null);
await Task.Delay(100);
JellyfinSaves(againFiles[1], 0);
userData[(user.Id, againFiles[1].Id)].Played = true;
IdleStop(1, null);
Check("dead app: started with no position where the listener was, the place stays", PlaceNow() == "1 6" && JellyfinHas(1) == "6 False", $"{PlaceNow()}, {JellyfinHas(1)}");
Started(againFiles[1], minutes: null);
await Task.Delay(100);
Raise("PlaybackStopped", Stop(againFiles[1], null, completed: true));
Check("...an app's own Stop with no position still finishes the file", RecordOf(1) is { F: true }, PlaceNow());
againFiles[1].RunTimeTicks = TimeSpan.FromMinutes(7).Ticks;
svc.ResetProgress(relisten, user);
Started(againFiles[1], minutes: null);
await Task.Delay(100);
session.LastPlaybackCheckIn = DateTime.UtcNow.AddMinutes(-7).AddSeconds(1); // its start's report took a second to arrive
Raise("PlaybackStopped", Stop(againFiles[1], null, completed: true));
Check("...also that of an app that gives no reports at all, at the end of a file of 5-10 minutes", RecordOf(1) is { F: true }, PlaceNow());
againFiles[1].RunTimeTicks = TimeSpan.FromMinutes(30).Ticks;
string JellyfinHas(int file) { var ud = userData[(user.Id, againFiles[file].Id)]; return $"{TimeSpan.FromTicks(ud.PlaybackPositionTicks).TotalMinutes} {ud.Played}"; }

// Left paused in a file's last 5 minutes: Jellyfin marks it played at each report. In its first 10 s: Jellyfin puts it at 0.
await Paused(1, 27);
OnPhone(1, 6, 9);
JellyfinReport(1, 27);
Check("left paused in a file's last minutes: Jellyfin's played mark for its reports isn't kept", PlaceNow() == "1 9" && JellyfinHas(1) == "9 False", $"{PlaceNow()}, {JellyfinHas(1)}");
serverConfig.MaxAudiobookResume = 10;
await Paused(1, 22);
OnPhone(1, 6, 9);
JellyfinReport(1, 22);
serverConfig.MaxAudiobookResume = 5;
Check("...nor where Jellyfin's settings make its last part longer", PlaceNow() == "1 9" && JellyfinHas(1) == "9 False", $"{PlaceNow()}, {JellyfinHas(1)}");
await PlayedAgainTo27();
OnPhone(1, 6, 9);
JellyfinReport(1, 27);
Check("...an earlier listen's mark is", PlaceNow() == "1 9" && JellyfinHas(1) == "9 True", $"{PlaceNow()}, {JellyfinHas(1)}");
await PlayedAgainTo27();
OnPhone(1, 6, 9);
await Restarted();
JellyfinReport(1, 27);
JellyfinReport(1, 27);
Check("...and still is after a restart, when no start tells whose the mark is", PlaceNow() == "1 9" && JellyfinHas(1) == "9 True", $"{PlaceNow()}, {JellyfinHas(1)}");
await Paused(1, 10);
await Restarted();
JellyfinReport(1, 10.2);
JellyfinReport(1, 27);
OnPhone(1, 6, 9);
JellyfinReport(1, 27);
Check("...a mark the play's own reports set after the restart isn't", PlaceNow() == "1 9" && JellyfinHas(1) == "9 False", $"{PlaceNow()}, {JellyfinHas(1)}");
await Paused(1, 27);
OnPhone(1, 6, 9);
svc.SetPosition(relisten, user, TimeSpan.FromMinutes(30 + 12).Ticks);
await Restarted();
JellyfinReport(1, 27);
Check("...nor one taken off by a place set by hand before the restart", PlaceNow() == "1 12" && JellyfinHas(1) == "12 False", $"{PlaceNow()}, {JellyfinHas(1)}");
await Paused(1, 27);
svc.MarkFinished(relisten, user);
OnPhone(0, 0, 9); // from the start: the files after it are open again, and keep their marks
await Restarted();
JellyfinReport(1, 27);
Check("...but one set by hand, on a file open again for a new listen, does stay", PlaceNow() == "0 9" && JellyfinHas(1) == "0 True", $"{PlaceNow()}, {JellyfinHas(1)}");
await Paused(1, 27);
svc.ResetProgress(relisten, user);
OnPhone(0, 0, 9);
await Restarted();
JellyfinReport(1, 27);
Check("...nor one on a file whose place was cleared before the restart: it would count as heard", PlaceNow() == "0 9" && !userData[(user.Id, againFiles[1].Id)].Played, $"{PlaceNow()}, {JellyfinHas(1)}");
await monitor.StartAsync(default);
await Paused(1, 0.1);
OnPhone(1, 0, 9);
JellyfinReport(1, 0.1);
Check("left paused in a file's first seconds: its reports don't put Jellyfin's copy at 0", PlaceNow() == "1 9" && JellyfinHas(1) == "9 False", $"{PlaceNow()}, {JellyfinHas(1)}");
await Paused(1, 9);
Started(againFiles[1], minutes: 0, playId: "tab");
await Task.Delay(100);
JellyfinSaves(againFiles[1], 0);
Raise("PlaybackStopped", Stop(againFiles[1], 0.05, playSessionId: "tab"));
Check("stopped in a file's first seconds: the earlier place stays, in Jellyfin's copy too", PlaceNow() == "1 9" && JellyfinHas(1) == "9 False", $"{PlaceNow()}, {JellyfinHas(1)}");

// A paused report, which Jellyfin saved first as its rules for an audiobook have it (UserDataManager.cs v12.4 lines 491-507).
void JellyfinReport(int file, double minutes)
{
    var length = TimeSpan.FromTicks(againFiles[file].RunTimeTicks!.Value).TotalMinutes;
    var ends = minutes >= 5 && length - minutes < serverConfig.MaxAudiobookResume;
    var played = userData[(user.Id, againFiles[file].Id)].Played || ends;
    JellyfinSaves(againFiles[file], minutes < 5 || ends ? 0 : minutes);
    userData[(user.Id, againFiles[file].Id)].Played = played;
    stoppedNow += TimeSpan.FromSeconds(10);
    Raise("PlaybackProgress", Prog(againFiles[file], minutes, paused: true, playSessionId: "tab"));
}

PlaybackMonitor.ListeningClock = stoppedClock;

// ---------- whole-plugin review before 0.10.1.0, round 1: the library
var upDir = $"{Root}/Naomi Novik/Uprooted";
// DogEar's places in these files, as minutes in them, "all" for a finished one, "-" for none.
string PlacesIn(IEnumerable<AudioBook> files) => string.Join(" ", files.Select(f => store.Get(user.Id, f.Id) is not { } at ? "-" : at.F ? "all" : $"{at.P / Min(1)}"));
// Files of these sizes in a folder on disk, in order: 01.mp3, 02.mp3, and so on. Others there stay.
void FilesOnDisk(string dir, params long[] sizes)
{
    for (var i = 0; i < sizes.Length; i++) { using var f = File.Create(Path.Combine(dir, $"0{i + 1}.mp3")); f.SetLength(sizes[i]); }
}
Folder FolderAt(string path) => new() { Id = Guid.NewGuid(), ParentId = scanRoot.Id, Path = path, Name = Path.GetFileName(path), DateLastRefreshed = readByJellyfin };
AudioBook UpPart(string dir, string name, long size)
{
    var part = Ab($"{dir}/{name}", 10, name: Path.GetFileNameWithoutExtension(name));
    part.Size = size;
    return part;
}

var upParts = new[] { UpPart(upDir, "01 The Tower.mp3", 41_000_001), UpPart(upDir, "02 The Wood.mp3", 41_000_002) };
var upFolder = new Folder { Id = Guid.NewGuid(), Path = upDir, Name = "Uprooted" };
folders.Add(upFolder);
allItems.AddRange(upParts);
index.Invalidate();
Book UpBook() => index.GetBook(upFolder.Id)!; // ! : in the library throughout

// Jellyfin keeps no people for a folder, so a book of several files has the narrators of its edit. The dialog sends back
// all it shows.
await svc.EditAsync(UpBook(), new EditRequest { Title = "Uprooted", Author = "Naomi Novik", Overview = "A dragon.", Narrators = new[] { "Julia Emelin" } }, default);
Check("edit dialog: a book of several files shows the narrators it was given, as its page does",
    svc.GetEditInfo(UpBook()).Narrators.SequenceEqual(new[] { "Julia Emelin" }) && svc.ToDetail(UpBook(), user).People.Any(p => p.Name == "Julia Emelin"),
    string.Join(",", svc.GetEditInfo(UpBook()).Narrators));
var silver = Ab($"{Root}/Naomi Novik/Spinning Silver/Spinning Silver.m4b", 600, mixed: false, name: "Spinning Silver");
silver.Size = 42_000_001;
allItems.Add(silver);
index.Invalidate();
var silverBook = index.FindByAnyId(silver.Id)!; // ! : just added
failPeopleOf = silver.Id;
var dialogFailed = false;
try { svc.GetEditInfo(silverBook); }
catch (InvalidOperationException) { dialogFailed = true; }

failPeopleOf = null;
Check("edit dialog: narrators Jellyfin can't give now are a failure, not none, which Save would keep", dialogFailed && svc.GetEditInfo(silverBook).Narrators.Length == 0);

// Jellyfin's database busy as the chapters are read: none now, asked again at once; and no new file is made without them.
chapters[silver.Id] = new List<ChapterInfo> { new() { StartPositionTicks = 0, Name = "Miryem" }, new() { StartPositionTicks = TimeSpan.FromMinutes(90).Ticks, Name = "Wanda" } };
onChapterRead = () => throw new InvalidOperationException("database is locked");
svc.GetChapters(silverBook, out _);
Check("chapters that can't be read now are read again at the next look", svc.GetChapters(silverBook, out _) is [{ Title: "Miryem" }, { Title: "Wanda" }]);
onChapterRead = () => throw new InvalidOperationException("database is locked");
var madeWithout = "";
try { madeWithout = $"made with {svc.ChaptersAtLengths(silverBook, new[] { silver.RunTimeTicks!.Value }).Count}"; }
catch (InvalidOperationException ex) { madeWithout = ex.Message; }

BookService.ChaptersChanged(); // read again, not kept from the look before
onChapterRead = () => throw new InvalidOperationException("database is locked");
var editWithout = svc.EditChapters(silverBook, new[] { new ChapterEditDto { Title = "Spinning Silver" } });
Check("chapters that can't be read now: an edit of them is refused, and they stay", editWithout?.StartsWith("Jellyfin couldn't read the book's chapters", StringComparison.Ordinal) == true
    && chapters[silver.Id].Count == 2 && overrides.Get(silverBook.Key)?.Chapters is null, $"{editWithout} {chapters[silver.Id].Count}");
onChapterRead = () => throw new InvalidOperationException("database is locked");
var pageWithout = JsonSerializer.Serialize(svc.ToDetail(silverBook, user));
Check("chapters that can't be read now: the book page is told", pageWithout.Contains("\"ChaptersUnread\":true", StringComparison.Ordinal)
    && JsonSerializer.Serialize(svc.ToDetail(silverBook, user)).Contains("\"ChaptersUnread\":false", StringComparison.Ordinal));

Check("chapters that can't be read now: no new file is made without them", madeWithout.StartsWith("Jellyfin couldn't read the book's chapters", StringComparison.Ordinal), madeWithout);

BookService.ChaptersChanged();
onChapterRead = () => throw new InvalidOperationException("database is locked");
var planWithout = svc.BuildPlan(silverBook, user, 1, null, false);
Check("chapters that can't be read now: a chapter picked isn't looked up in the stand-in list, a chapter a file", planWithout.Error == "chapters-unread", $"{planWithout.Error} {planWithout.StartPositionTicks}");
await svc.EditAsync(silverBook, new EditRequest { Title = "Spinning Silver", Author = "Naomi Novik", Narrators = new[] { "Sammy Davis, Jr." }, Genres = new[] { "Mystery, Thriller & Suspense" } }, default);
Check("an edit: a narrator's or a genre's name with a comma stays whole", overrides.Get(silverBook.Key) is { Narrators: ["Sammy Davis, Jr."], Genres: ["Mystery, Thriller & Suspense"] },
    string.Join("|", overrides.Get(silverBook.Key)?.Narrators ?? Array.Empty<string>()));

// The files' tags are changed (their sizes too, not their ids) as a file is added in front: the bookmark stays on its
// own file, found by its item. Then the book is renamed: everything follows by the sizes the files have now.
store.Set(user.Id, upParts[1].Id, TimeSpan.FromMinutes(3).Ticks, false, UpBook().KeyAt(1));
store.AddBookmark(user.Id, upFolder.Id, 1, TimeSpan.FromMinutes(4).Ticks, "the Wood", UpBook().KeyAt(1));
store.SaveSettings(user.Id, upFolder.Id, 1.6, null, null, UpBook().KeyAt(0));
listening.Finish(user.Id, upFolder.Id, DateTime.UtcNow.AddDays(-9), UpBook().KeyAt(0));
await renames.MigrateAsync(); // as after every rebuild of the index
upParts.ToList().ForEach(p => p.Size += 5_000);
var upIntro = UpPart(upDir, "00 Opening.mp3", 1_700_001);
allItems.Add(upIntro);
index.Invalidate();
await renames.MigrateAsync();
Check("a file's tags changed as another is added in front: a bookmark stays on its own file", store.GetBookmarks(user.Id, upFolder.Id) is [{ FileIndex: 2 }], string.Join(",", store.GetBookmarks(user.Id, upFolder.Id).Select(b => b.FileIndex)));
allItems.RemoveAll(i => i == upIntro || upParts.Contains(i));
folders.Remove(upFolder);
var upNewDir = $"{Root}/Naomi Novik/Uprooted (2015)";
var upMoved = new[] { UpPart(upNewDir, "Part 0.mp3", upIntro.Size!.Value), UpPart(upNewDir, "Part 1.mp3", upParts[0].Size!.Value), UpPart(upNewDir, "Part 2.mp3", upParts[1].Size!.Value) };
var upNewFolder = new Folder { Id = Guid.NewGuid(), Path = upNewDir, Name = "Uprooted (2015)" };
folders.Add(upNewFolder);
allItems.AddRange(upMoved);
index.Invalidate();
await renames.MigrateAsync();
var upNow = index.GetBook(upNewFolder.Id)!; // ! : just added
Check("a file's tags changed, then the book renamed: place, bookmark, speed, finish and edits follow",
    store.Get(user.Id, upMoved[2].Id)?.P == TimeSpan.FromMinutes(3).Ticks && store.GetBookmarks(user.Id, upNow.Id) is [{ FileIndex: 2 }] && store.GetSettings(user.Id, upNow.Id).Book.Speed == 1.6
    && listening.TimesFinished(user.Id, upNow.Id) == 1 && overrides.Get(upNewDir)?.Overview == "A dragon.",
    $"{store.Get(user.Id, upMoved[2].Id)?.P} {store.GetBookmarks(user.Id, upNow.Id).Count} {store.GetSettings(user.Id, upNow.Id).Book.Speed} {listening.TimesFinished(user.Id, upNow.Id)} {overrides.Get(upNewDir)?.Overview}");

// A book renamed whose old folder was left behind with something else in it: its edits follow. Its files still there (a
// library left out in the settings): they don't.
overrides.Set(upNewDir, new BookOverride());
var leftBehind = Directory.CreateTempSubdirectory("abp-leftbehind").FullName;
File.WriteAllText(Path.Combine(leftBehind, "notes.txt"), "x");
overrides.Set(leftBehind, new BookOverride { Title = "Left behind.", FirstFileSize = upMoved[0].Size, FirstFileName = "part 0.mp3" });
using (var stillThere = File.Create(Path.Combine(leftBehind, "Part 0.mp3"))) { stillThere.SetLength(upMoved[0].Size!.Value); }
await renames.MigrateAsync();
var editsWaited = overrides.Get(upNewDir) is null && overrides.Get(leftBehind) is not null;
File.Delete(Path.Combine(leftBehind, "Part 0.mp3"));
await renames.MigrateAsync();
Check("a renamed book's old folder left behind with something else in it: the edits follow the files", editsWaited && overrides.Get(upNewDir)?.Title == "Left behind.", $"{editsWaited} {overrides.Get(upNewDir)?.Title}");
overrides.Set(leftBehind, new BookOverride());
Directory.Delete(leftBehind, true);

// ---------- a description and genres emptied in the edit dialog of a book of several files stay empty
// (dogear-bug-edits-not-put-back, case 1). Jellyfin reads both from the files' tags and nothing for the folder
// (AudioFileProber.cs v12.4 lines 412 and 430), so the book's page shows its first file's. Seen live on 12.4: the dialog
// showed both as empty, and emptied and saved they still showed on the page.
var tagDir = $"{Root}/Tag Author/Tagged";
var tagParts = new[] { UpPart(tagDir, "01.m4a", 43_000_001), UpPart(tagDir, "02.m4a", 43_000_002) };
tagParts[0].Overview = "From the file's tag.";
tagParts[0].Genres = new[] { "Fantasy" };
var tagFolder = FolderAt(tagDir);
folders.Add(tagFolder);
allItems.AddRange(tagParts);
index.Invalidate();
Book TagBook() => index.GetBook(tagFolder.Id)!; // ! : in the library throughout
string TagShown()
{
    var (d, e) = (svc.ToDetail(TagBook(), user), svc.GetEditInfo(TagBook()));
    return $"page [{d.Overview}] [{string.Join(",", d.Genres)}] card [{string.Join(",", svc.ToSummary(TagBook(), user, []).Genres)}] dialog [{e.Overview}] [{string.Join(",", e.Genres)}]";
}
// What the dialog shows, sent back as its Save does, with a change or two.
EditRequest TagSave(Action<EditRequest> change) => DialogSave(TagBook(), change);
EditRequest DialogSave(Book book, Action<EditRequest> change)
{
    var e = svc.GetEditInfo(book);
    var req = new EditRequest { Title = e.Title, Author = e.Author, Series = e.Series, SeriesIndex = e.SeriesIndex, Year = e.Year, Overview = e.Overview, Genres = e.Genres, Narrators = e.Narrators, Publisher = e.Publisher, Asin = e.Asin };
    change(req);
    return req;
}
const string TagFiles = "page [From the file's tag.] [Fantasy] card [Fantasy] dialog [From the file's tag.] [Fantasy]", TagNone = "page [] [] card [] dialog [] []";
Check("a book of several files: the edit dialog shows the description and genres its page shows, its first file's", TagShown() == TagFiles, TagShown());
// A record of 0.11.0.0, whose dialog showed both as empty and saved them so: the files' still show.
overrides.Set(tagDir, new BookOverride { Title = "Tagged, as 0.11 saved it", HasItemEdits = true, Genres = Array.Empty<string>(), Narrators = Array.Empty<string>() });
index.Invalidate();
Check("a book of several files edited in 0.11.0.0, which kept its description and genres as none: its files' still show", TagShown() == TagFiles, TagShown());
overrides.Set(tagDir, new BookOverride());
await svc.EditAsync(TagBook(), TagSave(r => r.Title = "Tagged, renamed"), default);
Check("a book of several files: another field saved, the description and genres stay, and Jellyfin's folder has them too",
    TagShown() == TagFiles && tagFolder.Overview == "From the file's tag." && tagFolder.Genres is ["Fantasy"] && overrides.Get(tagDir) is { OverviewEmptied: false, GenresEmptied: false },
    $"{TagShown()} folder [{tagFolder.Overview}] [{string.Join(",", tagFolder.Genres)}]");
await svc.EditAsync(TagBook(), TagSave(r => (r.Overview, r.Genres) = ("  ", Array.Empty<string>())), default);
Check("a book of several files: a description and genres emptied in the dialog stay empty, on its page, its card and in the dialog",
    TagShown() == TagNone && overrides.Get(tagDir) is { OverviewEmptied: true, GenresEmptied: true, Overview: null }, TagShown());
await svc.EditAsync(TagBook(), TagSave(r => r.Publisher = "Tor"), default);
Check("a book of several files: emptied, they stay empty through a later save of the dialog", TagShown() == TagNone, TagShown());
// Its files' description in HTML, as some publishers write the tag (dogear-bug-pages-review-low, 3): shown as text, and a
// combine still writes the tag as the files have it.
overrides.Set(tagDir, new BookOverride());
(tagFolder.Overview, tagFolder.LockedFields, tagParts[0].Overview) = (null, Array.Empty<MetadataField>(), "<p><b>Best</b> &amp; new.</p>");
index.Invalidate();
var (tagPage, tagDialog, tagRaw) = (svc.ToDetail(TagBook(), user).Overview, svc.GetEditInfo(TagBook()).Overview, svc.OverviewOf(TagBook()));
Check("a description with HTML in the files' tags: text on the book's page and in the edit dialog, the tag's own for a combine",
    (tagPage, tagDialog, tagRaw) == ("Best & new.", "Best & new.", "<p><b>Best</b> &amp; new.</p>"), $"[{tagPage}] [{tagDialog}] [{tagRaw}]");
await svc.EditAsync(TagBook(), TagSave(r => r.Publisher = "Tor"), default);
Check("... another field saved: the description keeps its HTML, for Jellyfin's page and a combine", tagFolder.Overview == "<p><b>Best</b> &amp; new.</p>" && svc.OverviewOf(TagBook()) == tagFolder.Overview, $"[{tagFolder.Overview}] [{svc.OverviewOf(TagBook())}]");
(tagFolder.Overview, tagFolder.LockedFields) = ("Plain &amp; on\r\ntwo lines ", Array.Empty<MetadataField>());
index.Invalidate();
await svc.EditAsync(TagBook(), TagSave(r => r.Overview = "Plain & on\ntwo lines"), default); // as a text box gives it back
Check("... a plain one sent back as a text box gives it: kept as it was", tagFolder.Overview == "Plain &amp; on\r\ntwo lines ", $"[{tagFolder.Overview}]");
await svc.EditAsync(TagBook(), TagSave(r => r.Overview = "Best & newer."), default);
Check("... changed in the dialog: what was typed", tagFolder.Overview == "Best & newer.", $"[{tagFolder.Overview}]");
(tagFolder.Overview, tagFolder.LockedFields) = ("The &lt;p&gt; tag explained", Array.Empty<MetadataField>());
index.Invalidate();
await svc.EditAsync(TagBook(), TagSave(r => r.Overview += " well, &amp; more"), default);
Check("... changed, with what looks like HTML in it: shown as it was typed", svc.GetEditInfo(TagBook()).Overview == "The <p> tag explained well, &amp; more", $"[{tagFolder.Overview}] [{svc.GetEditInfo(TagBook()).Overview}]");
(tagFolder.Overview, tagFolder.LockedFields) = ("<p>One\u2028two</p>", Array.Empty<MetadataField>());
index.Invalidate();
await svc.EditAsync(TagBook(), TagSave(r => r.Publisher = "Tor"), default);
Check("... one with a line separator in it, sent back as shown: its HTML kept", tagFolder.Overview == "<p>One\u2028two</p>", $"[{tagFolder.Overview}]");
// Emptied in Jellyfin's own editor, which stores "" (ItemUpdateController.cs 12.4, 252).
overrides.Set(tagDir, new BookOverride());
(tagFolder.Overview, tagFolder.LockedFields, tagParts[0].Overview) = (string.Empty, Array.Empty<MetadataField>(), null);
index.Invalidate();
await svc.EditAsync(TagBook(), TagSave(r => r.Publisher = "Tor"), default);
tagParts[0].Overview = "Later, from the file.";
index.Invalidate();
Check("... shown empty and sent back so: none, so that what the files are given later shows", tagFolder.Overview is null && svc.OverviewOf(TagBook()) == "Later, from the file.", $"[{tagFolder.Overview ?? "none"}] [{svc.OverviewOf(TagBook())}]");
overrides.Set(tagDir, new BookOverride());
(tagFolder.Overview, tagFolder.LockedFields, tagParts[0].Overview) = (null, Array.Empty<MetadataField>(), "<p><b>Best</b> &amp; new.</p>");
index.Invalidate();
await svc.EditAsync(TagBook(), TagSave(r => (r.Overview, r.Genres) = ("  ", Array.Empty<string>())), default);
// Renamed: Jellyfin makes the folder and its files again, with the files' tags, and the edit follows.
var tagNewDir = $"{Root}/Tag Author/Tagged (2020)";
var tagMoved = new[] { UpPart(tagNewDir, "01.m4a", 43_000_001), UpPart(tagNewDir, "02.m4a", 43_000_002) };
tagMoved[0].Overview = "From the file's tag.";
tagMoved[0].Genres = new[] { "Fantasy" };
allItems.RemoveAll(i => tagParts.Contains(i));
folders.Remove(tagFolder);
tagFolder = FolderAt(tagNewDir);
folders.Add(tagFolder);
allItems.AddRange(tagMoved);
index.Invalidate();
await renames.MigrateAsync();
Check("a book of several files: emptied, they stay empty when the book is renamed",
    TagShown() == TagNone && overrides.Get(tagNewDir) is { OverviewEmptied: true, GenresEmptied: true } && tagFolder.LockedFields.Contains(MetadataField.Overview), TagShown());
await svc.EditAsync(TagBook(), TagSave(r => (r.Overview, r.Genres) = ("Typed.", new[] { "Epic" })), default);
Check("a book of several files: a description and genres typed after they were emptied show",
    TagShown() == "page [Typed.] [Epic] card [Epic] dialog [Typed.] [Epic]" && overrides.Get(tagNewDir) is { OverviewEmptied: false, GenresEmptied: false }, TagShown());
await svc.EditAsync(TagBook(), TagSave(r => (r.Overview, r.Genres) = (null, null)), default);
// Identify writes the match's own and forgets the edit: where the match has none, the files' show again.
RecordPick(TagBook(), coverReplaced: false);
tagFolder.LockedFields = Array.Empty<MetadataField>();
index.Invalidate();
Check("a book of several files: a match forgets what an edit emptied, as the rest of the edit",
    overrides.Get(tagNewDir) is { HasItemEdits: false, OverviewEmptied: false, GenresEmptied: false } && TagShown() == TagFiles, TagShown());
// A book that is its one file has its description on its own item: emptied, there is none.
silver.Overview = "From the file itself.";
index.Invalidate();
var silverNow = index.FindByAnyId(silver.Id)!; // ! : in the library
await svc.EditAsync(silverNow, new EditRequest { Title = "Spinning Silver", Author = "Naomi Novik" }, default);
index.Invalidate();
Check("a book of one file: its description emptied in the dialog is gone from its item, and no file's is shown in its place",
    silver.Overview is null && svc.ToDetail(index.FindByAnyId(silver.Id)!, user).Overview is null && overrides.Get(silverNow.Key) is { OverviewEmptied: false }, $"[{silver.Overview}]");

// ---------- an edit and a cover that couldn't be put back on a renamed book are tried again
// (dogear-bug-edits-not-put-back, case 2). It was one try, logged. Seen live on 12.4 with a cover's address down at the
// rename: no cover after three more passes, the address up again. Jellyfin's database busy couldn't be made live (DogEar's
// pass runs during the scan that finds the rename): the failing save here stands for it.
var owedSizes = new long[] { 44_000_001, 44_000_002 };
AudioBook[] OwedParts(string dir) => owedSizes.Select((size, i) => UpPart(dir, $"0{i + 1}.mp3", size)).ToArray();
var owedDir = $"{Root}/Owed Author/Owed";
var owedParts = OwedParts(owedDir);
var owedFolder = FolderAt(owedDir);
folders.Add(owedFolder);
allItems.AddRange(owedParts);
index.Invalidate();
Book OwedBook() => index.GetBook(owedFolder.Id)!; // ! : in the library throughout
// Renamed: Jellyfin makes the folder and its files again.
void OwedRename(string dir)
{
    allItems.RemoveAll(i => owedParts.Contains(i));
    folders.Remove(owedFolder);
    (owedDir, owedParts, owedFolder) = (dir, OwedParts(dir), FolderAt(dir));
    folders.Add(owedFolder);
    allItems.AddRange(owedParts);
    index.Invalidate();
}
void OwedForAWeek()
{
    var o = overrides.Get(owedDir)!; // ! : moved there by the pass
    o.PutBackSince = DateTime.UtcNow - BookService.PutBackFor - TimeSpan.FromMinutes(1);
    overrides.Set(owedDir, o);
}
int OwedCovers() => savedImages.Count(x => x.Contains("Stream"));
string OwedState() => $"[{owedFolder.Overview}] [{string.Join(",", owedFolder.Genres)}] cover {owedFolder.HasImage(ImageType.Primary, 0)} owed {overrides.Get(owedDir)?.PutBackSince is not null}";
const string OwedBack = "[Kept.] [Kept genre] cover True owed False", OwedLeft = "[] [] cover False owed True";
await svc.EditAsync(OwedBook(), new EditRequest { Title = "Owed", Author = "Owed Author", Overview = "Kept.", Genres = new[] { "Kept genre" } }, default);
await svc.SaveCoverAsync(OwedBook(), Png(21), default);
Check("an edit and an uploaded cover on the book's item: nothing is owed", OwedState() == OwedBack, OwedState());

OwedRename($"{Root}/Owed Author/Owed (1)");
failItemSaveOf = owedFolder.Id;
failedItemSaves = 0;
await renames.MigrateAsync();
var owedFirst = $"{OwedState()} saves {failedItemSaves} on disk {ReadOnce<Dictionary<string, BookOverride>>(paths, "overrides.json")?[owedDir].PutBackSince is not null}";
await renames.MigrateAsync();
var owedSecond = $"{OwedState()} saves {failedItemSaves}";
failItemSaveOf = null;
var owedCovers = OwedCovers();
var owedRestarted = Tracker(); // nothing of the tries before is in memory, as after a restart of the server
var owedMoved = await owedRestarted.MigrateAsync();
Check("a renamed book whose edit and cover Jellyfin doesn't save: owed to its item, on disk too, tried at each pass, each try one save",
    owedFirst == OwedLeft + " saves 1 on disk True" && owedSecond == OwedLeft + " saves 2", $"{owedFirst} | {owedSecond}");
Check("a renamed book's edit and cover, owed: put back once Jellyfin saves, by a pass after a restart, in one write",
    OwedState() == OwedBack && OwedCovers() == owedCovers + 1 && owedFolder.LockedFields.Contains(MetadataField.Overview) && owedMoved == 0, $"{OwedState()} covers {OwedCovers() - owedCovers} moved {owedMoved}");
var owedSaves = SavesOf(owedFolder.Id);
await renames.MigrateAsync();
Check("a renamed book's edit and cover, put back: not written again", SavesOf(owedFolder.Id) == owedSaves && OwedCovers() == owedCovers + 1);

// A pass that Jellyfin failed is made again by itself, a minute later (here 150 ms): no change in the library is needed.
var owedRetry = RenameTracker.RetryAfter;
RenameTracker.RetryAfter = TimeSpan.FromMilliseconds(150);
var owedStarted = Tracker();
await owedStarted.StartAsync(default);
OwedRename($"{Root}/Owed Author/Owed (2)");
failItemSaveOf = owedFolder.Id;
failedItemSaves = 0;
index.GetBooks(); // built again, and the pass that follows it fails
for (var i = 0; i < 150 && failedItemSaves == 0; i++) { await Task.Delay(20); }
var owedAsFailed = OwedState();
failItemSaveOf = null;
for (var i = 0; i < 150 && OwedState() != OwedBack; i++) { await Task.Delay(20); }
await owedStarted.StopAsync(default);
await owedStarted.MigrateAsync(); // after a pass of its own still under way, which would try beside the next check's
RenameTracker.RetryAfter = owedRetry;
Check("a renamed book's edit and cover that Jellyfin didn't save: the pass is made again by itself, and puts them back", owedAsFailed == OwedLeft && OwedState() == OwedBack, $"{owedAsFailed} | {OwedState()}");

// Owed for longer than a week: the try that fails then is the last.
OwedRename($"{Root}/Owed Author/Owed (3)");
failItemSaveOf = owedFolder.Id;
await renames.MigrateAsync();
OwedForAWeek();
failedItemSaves = 0;
await renames.MigrateAsync();
await renames.MigrateAsync();
failItemSaveOf = null;
await renames.MigrateAsync();
Check("an edit and a cover owed for over a week: the try that fails then is the last, and the edit stays with DogEar",
    OwedState() == "[] [] cover False owed False" && failedItemSaves == 1 && overrides.Get(owedDir) is { Overview: "Kept.", CoverFile: not null }, $"{OwedState()} saves {failedItemSaves}");

// A cover given by address, which doesn't answer at the rename.
Jellyfin.Plugin.DogEar.Metadata.DownHosts.AskAgain();
const string OwedHost = "covers.owed.example", OwedUrl = "https://" + OwedHost + "/owed.jpg";
int OwedAsked() { lock (imageHosts.Requested) { return imageHosts.Requested.Count(u => u == OwedUrl); } }
await svc.SaveCoverFromUrlAsync(OwedBook(), OwedUrl, default);
OwedRename($"{Root}/Owed Author/Owed (4)");
imageHosts.Hanging = OwedHost;
var owedAskedBefore = OwedAsked();
owedSaves = SavesOf(owedFolder.Id);
var owedPeople = PeopleSavesOf(owedFolder.Id);
string OwedTries() => $"{OwedState()} asked {OwedAsked() - owedAskedBefore} saves {SavesOf(owedFolder.Id) - owedSaves} edit written {PeopleSavesOf(owedFolder.Id) - owedPeople} noted {overrides.Get(owedDir)?.Owed == RecordParts.Cover}";
await renames.MigrateAsync();
var owedDown = OwedTries();
await renames.MigrateAsync();
var owedDownAgain = OwedTries();
imageHosts.Hanging = null;
Jellyfin.Plugin.DogEar.Metadata.DownHosts.AskAgain();
await renames.MigrateAsync();
// The edit waited for the cover (dogear-bug-edits-not-put-back): with its address down it wasn't on Jellyfin's item, nor on DogEar's
// page, which reads it there, and with the address gone for good it never came.
Check("a renamed book whose cover's address doesn't answer: the edit is put back at once, and once; the cover stays owed, and is put back when the address answers",
    owedDown == "[Kept.] [Kept genre] cover False owed True asked 1 saves 1 edit written 1 noted True"
    && owedDownAgain == "[Kept.] [Kept genre] cover False owed True asked 2 saves 1 edit written 1 noted True"
    && OwedTries() == OwedBack + " asked 3 saves 2 edit written 1 noted False", $"{owedDown} | {owedDownAgain} | {OwedTries()}");
// The address gone for good: after a week the cover is given up, the edit long on the item.
OwedRename($"{Root}/Owed Author/Owed (4) gone");
imageHosts.Hanging = OwedHost;
await renames.MigrateAsync();
OwedForAWeek();
Jellyfin.Plugin.DogEar.Metadata.DownHosts.AskAgain();
await renames.MigrateAsync();
imageHosts.Hanging = null;
Jellyfin.Plugin.DogEar.Metadata.DownHosts.AskAgain();
Check("a renamed book whose cover's address is gone for good: the edit is on its item, and after a week the cover is given up",
    OwedState() == "[Kept.] [Kept genre] cover False owed False" && overrides.Get(owedDir) is { Owed: RecordParts.None, CoverUrl: OwedUrl }, OwedState());
// An address that answers that it has no image isn't asked again: the edit goes on the item without it.
OwedRename($"{Root}/Owed Author/Owed (5)");
imageHosts.Missing = OwedHost;
owedAskedBefore = OwedAsked();
await renames.MigrateAsync();
await renames.MigrateAsync();
imageHosts.Missing = null;
Check("a renamed book whose cover's address answers 404: the edit put back without the cover, the address not asked again, the cover's record kept",
    OwedState() == "[Kept.] [Kept genre] cover False owed False" && OwedAsked() == owedAskedBefore + 1 && overrides.Get(owedDir)?.CoverUrl == OwedUrl, $"{OwedState()} asked {OwedAsked() - owedAskedBefore}");
// A cover's address that doesn't answer at the rename and does a moment later: asked again by itself too (it waited for
// the next change in the library, which may be days away).
Jellyfin.Plugin.DogEar.Metadata.DownHosts.AskAgain();
RenameTracker.RetryAfter = TimeSpan.FromMilliseconds(150);
var owedByItself = Tracker();
await owedByItself.StartAsync(default);
OwedRename($"{Root}/Owed Author/Owed (5) again");
imageHosts.Hanging = OwedHost;
owedAskedBefore = OwedAsked();
index.GetBooks(); // built again, and the pass that follows it asks the address, which doesn't answer
for (var i = 0; i < 250 && OwedAsked() == owedAskedBefore; i++) { await Task.Delay(20); }
imageHosts.Hanging = null;
for (var i = 0; i < 1500 && OwedState() != OwedBack; i++) { await Task.Delay(20); }
await owedByItself.StopAsync(default);
RenameTracker.RetryAfter = owedRetry;
Check("a renamed book whose cover's address doesn't answer: asked again by itself, and the cover put back once it answers", OwedState() == OwedBack && OwedAsked() >= owedAskedBefore + 2, $"{OwedState()} asked {OwedAsked() - owedAskedBefore}");
// An edit saved while the cover alone is being put back, which Jellyfin's database is too busy to take: the put-back under
// way doesn't settle it with the cover, and the next pass writes it.
OwedRename($"{Root}/Owed Author/Owed (5) edited");
imageHosts.Hanging = OwedHost;
await renames.MigrateAsync();
imageHosts.Hanging = null;
Jellyfin.Plugin.DogEar.Metadata.DownHosts.AskAgain();
var owedCoverAlone = overrides.Get(owedDir)?.Owed;
var owedGate = imageHosts.Hold();
var owedPass = Task.Run(() => renames.MigrateAsync());
await Task.WhenAny(imageHosts.Waiting.Task, owedPass);
failItemSaveOf = owedFolder.Id;
var owedRefused = false;
try { await svc.EditAsync(OwedBook(), MidEdit("Edited meanwhile."), default); }
catch (Exception) { owedRefused = true; }
failItemSaveOf = null;
imageHosts.Gate = null;
owedGate.SetResult();
await owedPass;
await renames.MigrateAsync();
Check("an edit saved as the book's cover is put back, and that Jellyfin couldn't take: put on the item too",
    owedCoverAlone == RecordParts.Cover && owedRefused && OwedState() == "[Edited meanwhile.] [Kept genre] cover True owed False", $"{owedCoverAlone} {owedRefused} {OwedState()}");
await svc.EditAsync(OwedBook(), MidEdit("Kept."), default);
// A match picked meanwhile forgets the edit and brings its own cover: nothing of the record's is owed any more.
OwedRename($"{Root}/Owed Author/Owed (6)");
failItemSaveOf = owedFolder.Id;
await renames.MigrateAsync();
failItemSaveOf = null;
var owedBeforeMatch = overrides.Get(owedDir)?.PutBackSince is not null;
RecordPick(OwedBook(), coverReplaced: true);
owedSaves = SavesOf(owedFolder.Id);
await renames.MigrateAsync();
Check("an edit and a cover owed, then a match picked with a cover of its own: nothing is owed, nothing put back over the match",
    owedBeforeMatch && overrides.Get(owedDir) is not { PutBackSince: not null } && SavesOf(owedFolder.Id) == owedSaves, $"{owedBeforeMatch} {overrides.Get(owedDir)?.PutBackSince:o} saves {SavesOf(owedFolder.Id) - owedSaves}");
// The book's library removed and added again: Jellyfin makes every item again where it was (seen live on 12.4: with
// the id it had, and none of the edit, no cover). Nothing moved, so no record moved either: the edit and the cover were
// never put back. Jellyfin tells of each item it makes, and what is kept for a book whose own item is one of them is owed.
await svc.EditAsync(OwedBook(), new EditRequest { Title = "Owed", Author = "Owed Author", Overview = "Kept.", Genres = new[] { "Kept genre" } }, default);
await svc.SaveCoverAsync(OwedBook(), Png(22), default);
// What is put back waits until Jellyfin has read the item it made (seen live on 12.4 without the wait): its scan saves
// the item as it made or loaded it, at its first refresh, over an edit put on it before.
RenameTracker.RetryAfter = TimeSpan.FromMilliseconds(100);
var madeTracker = Tracker();
await madeTracker.StartAsync(default);
await madeTracker.MigrateAsync();
var madeBefore = OwedState();
owedSaves = SavesOf(owedFolder.Id);
await madeTracker.MigrateAsync();
var madeUntouched = SavesOf(owedFolder.Id) == owedSaves;
// Made again, as Jellyfin makes it: not read yet. The folder first, its files after a pass has run.
void OwedMadeAgain(bool told = true)
{
    var id = owedFolder.Id;
    allItems.RemoveAll(i => owedParts.Contains(i));
    folders.Remove(owedFolder);
    owedFolder = FolderAt(owedDir);
    (owedFolder.Id, owedFolder.DateLastRefreshed) = (id, default);
    if (told)
    {
        Raise("ItemAdded", new ItemChangeEventArgs { Item = owedFolder });
    }
}

void OwedFilesMade(bool told = true, AudioBook[]? parts = null)
{
    owedParts = parts ?? OwedParts(owedDir);
    folders.Add(owedFolder);
    allItems.AddRange(owedParts);
    foreach (var part in told ? owedParts : Array.Empty<AudioBook>())
    {
        Raise("ItemAdded", new ItemChangeEventArgs { Item = part });
    }

    index.Invalidate();
}

async Task<bool> Comes(Func<bool> it)
{
    for (var i = 0; i < 250 && !it(); i++) { await Task.Delay(20); }
    return it();
}

OwedMadeAgain();
index.Invalidate();
await madeTracker.MigrateAsync();
OwedFilesMade();
var madeAsMade = OwedState();
owedSaves = SavesOf(owedFolder.Id);
await madeTracker.MigrateAsync();
await Task.Delay(1200); // more than the five passes a failure gets, a minute apart (here 100 ms)
var madeUnread = $"{OwedState()} saves {SavesOf(owedFolder.Id) - owedSaves}";
owedFolder.DateLastRefreshed = DateTime.UtcNow; // Jellyfin's scan has refreshed it, which it tells of
Raise("ItemUpdated", new ItemChangeEventArgs { Item = owedFolder });
await Comes(() => OwedState() == OwedBack);
var madeBack = OwedState();
await madeTracker.MigrateAsync();
owedSaves = SavesOf(owedFolder.Id);
await madeTracker.MigrateAsync();
Check("a book's library removed and added again: the edit and the cover wait until Jellyfin has read the item it made where the book was, then are put back by themselves, once",
    madeBefore == OwedBack && madeUntouched && madeAsMade == "[] [] cover False owed False" && madeUnread == OwedLeft + " saves 0" && madeBack == OwedBack && SavesOf(owedFolder.Id) == owedSaves,
    $"{madeBefore} {madeUntouched} | {madeAsMade} | {madeUnread} | {madeBack} saves {SavesOf(owedFolder.Id) - owedSaves}");
// An item Jellyfin never gets read (a refresh that fails leaves it so) waits while a scan runs, however long, and
// otherwise for as long as a book's files are waited for; then it is taken as it is.
scanRunning = true;
OwedMadeAgain();
OwedFilesMade();
await madeTracker.MigrateAsync();
var madeAged = overrides.Get(owedDir)!; // ! : the book's record
var madeMarked = madeAged.PutBackSince is not null;
madeAged.PutBackSince = DateTime.UtcNow - RenameTracker.ReadWithin - TimeSpan.FromMinutes(1);
overrides.Set(owedDir, madeAged);
await madeTracker.MigrateAsync();
var madeInScan = OwedState();
scanRunning = false;
await madeTracker.MigrateAsync();
Check("an item Jellyfin hasn't read an hour after it made it: its edit and cover wait while a scan runs, and are put back once none does",
    madeMarked && madeInScan == OwedLeft && OwedState() == OwedBack, $"{madeMarked} | {madeInScan} | {OwedState()}");
// An item waited for as long as it is, then taken as it is, whose save fails just then: a failure's own tries aren't
// used up by the passes that only waited.
var madeReadWithin = RenameTracker.ReadWithin;
var madeRebuildAfter = BookIndex.MinRebuildInterval;
BookIndex.MinRebuildInterval = TimeSpan.FromMilliseconds(50);
RenameTracker.ReadWithin = TimeSpan.FromSeconds(1.2); // ten passes or so
OwedRename($"{Root}/Owed Author/Owed (7)");
owedFolder.DateLastRefreshed = default;
(failItemSaveOf, failedItemSaves) = (owedFolder.Id, 0);
index.GetBooks();
await Task.Delay(600);
var madeWaited = $"{OwedState()} saves {Volatile.Read(ref failedItemSaves)}";
var madeFailed = await Comes(() => Volatile.Read(ref failedItemSaves) > 0);
failItemSaveOf = null;
Check("an edit and a cover that waited long for Jellyfin to read their item, then failed: tried again by themselves",
    madeWaited == OwedLeft + " saves 0" && madeFailed && await Comes(() => OwedState() == OwedBack), $"{madeWaited} | {madeFailed} | {OwedState()}");
RenameTracker.ReadWithin = madeReadWithin;
// A combiner with the book's files just converted, their places still to move: from a book of that id.
M4bCombiner OwedConvert(Guid oldBookId, string? into = null, string[]? narrators = null)
{
    var convert = new M4bCombiner.PendingMigration
    {
        NewPath = into ?? owedParts[0].Path, NewPaths = into is null ? owedParts.Select(f => f.Path).ToList() : new() { into }, OldBookId = oldBookId,
        OldFileIds = new() { Guid.NewGuid(), Guid.NewGuid() }, OldKeys = OwedBook().FileKeys(), FileNarrators = narrators ?? Array.Empty<string>()
    };
    return LateCombiner(DataDirWith(("combine-pending.json", JsonSerializer.Serialize(new[] { convert }))));
}

// A conversion's new files, their item not read yet, or its save failing: nothing in the library changes afterwards, so
// the conversion has the pass made that comes back for them.
foreach (var fails in new[] { false, true })
{
    OwedMadeAgain(told: false);
    OwedFilesMade(told: false);
    await madeTracker.MigrateAsync();
    var madeUnmarked = overrides.Get(owedDir)?.PutBackSince is null;
    (failItemSaveOf, failedItemSaves) = (fails ? owedFolder.Id : null, 0);
    owedFolder.DateLastRefreshed = fails ? DateTime.UtcNow : default;
    using var madeCombiner = OwedConvert(Guid.NewGuid());
    await madeCombiner.StartAsync(default);
    var madeApplied = await madeCombiner.ApplyPendingAsync(index.GetBooks());
    await Task.Delay(50);
    var madeConverted = OwedState();
    (failItemSaveOf, owedFolder.DateLastRefreshed) = (null, DateTime.UtcNow);
    Raise("ItemUpdated", new ItemChangeEventArgs { Item = owedFolder }); // as Jellyfin tells of its refresh; nobody asks for a book
    Check($"a converted book whose new item {(fails ? "Jellyfin doesn't save just then" : "Jellyfin hasn't read yet")}: its edit and cover are put on it by themselves afterwards",
        madeUnmarked && madeApplied == 1 && madeConverted == OwedLeft && await Comes(() => OwedState() == OwedBack), $"{madeUnmarked} {madeApplied} | {madeConverted} | {OwedState()}");
    await madeCombiner.StopAsync(default);
}

RenameTracker.RetryAfter = owedRetry;
BookIndex.MinRebuildInterval = madeRebuildAfter;
// Only the cover is owed still, the edit being on the item, and Jellyfin makes the item again where it is: both are owed.
Jellyfin.Plugin.DogEar.Metadata.DownHosts.AskAgain();
await svc.SaveCoverFromUrlAsync(OwedBook(), OwedUrl, default);
imageHosts.Hanging = OwedHost;
OwedRename($"{Root}/Owed Author/Owed (8)");
await madeTracker.MigrateAsync();
const string OwedCover = "[Kept.] [Kept genre] cover False owed True";
var madeCoverOwed = $"{OwedState()} {overrides.Get(owedDir)?.Owed == RecordParts.Cover}";
OwedMadeAgain();
OwedFilesMade();
owedFolder.DateLastRefreshed = DateTime.UtcNow;
await madeTracker.MigrateAsync();
Check("a book whose cover alone is still owed, its item made again: the edit is put back on it too", madeCoverOwed == OwedCover + " True" && OwedState() == OwedCover, $"{madeCoverOwed} | {OwedState()}");
// An edit saved while only the cover is owed, which Jellyfin didn't save on the item: owed with it.
failItemSaveOf = owedFolder.Id;
var madeRefused = "saved";
try { await svc.EditAsync(OwedBook(), new EditRequest { Title = "Owed", Author = "Owed Author", Overview = "Newer.", Genres = new[] { "Kept genre" } }, default); }
catch (InvalidOperationException) { madeRefused = "refused"; }

failItemSaveOf = null;
await madeTracker.MigrateAsync();
Check("a book whose cover alone is still owed, edited while Jellyfin can't save its item: the new edit is put on it afterwards",
    madeRefused == "refused" && owedFolder.Overview == "Newer.", $"{madeRefused} {OwedState()}");
imageHosts.Hanging = null;
Jellyfin.Plugin.DogEar.Metadata.DownHosts.AskAgain();
// A book with nothing kept for its item: its item made again is left as Jellyfin made it.
overrides.Set(owedDir, new BookOverride());
owedSaves = SavesOf(owedFolder.Id);
Raise("ItemAdded", new ItemChangeEventArgs { Item = owedFolder });
index.Invalidate();
await madeTracker.MigrateAsync();
Check("a book with no edit and no cover kept, its item made again: nothing is owed or written", overrides.Get(owedDir) is not { PutBackSince: not null } && SavesOf(owedFolder.Id) == owedSaves);
await madeTracker.StopAsync(default);

// ---------- an edit or a cover saved while Jellyfin's scan runs (dogear-bug-edit-during-scan)
// Jellyfin saves each item it refreshes as it had loaded it, over what was saved since. Seen live on 12.4: details edited
// in the dialog during a scan were gone after it, for a new book and, with a cover uploaded too, for ones Jellyfin had
// had for long.
// The item as Jellyfin loaded it, and Jellyfin's save of that over the item as it is now.
BaseItem midLoaded = owedFolder;
void MidLoad() => midLoaded = Stored.Read(owedFolder);
void MidOverwrite()
{
    Stored.Write(midLoaded, owedFolder);
    owedFolder.DateLastRefreshed = DateTime.UtcNow;
    index.Invalidate();
}

EditRequest MidEdit(string overview) => new() { Title = "Owed", Author = "Owed Author", Overview = overview, Genres = new[] { "Kept genre" } };
string MidOwed() => overrides.Get(owedDir) is { PutBackSince: not null } o ? $"{o.Owed}" : "nothing";
var midTracker = Tracker();
await midTracker.MigrateAsync();
await svc.EditAsync(OwedBook(), MidEdit("Before."), default);
Check("an edit saved while no scan runs: nothing is owed", owedFolder.Overview == "Before." && MidOwed() == "nothing", $"{OwedState()} {MidOwed()}");

scanRunning = true;
MidLoad();
await svc.EditAsync(OwedBook(), MidEdit("Kept."), default);
var midSaved = $"{owedFolder.Overview} owed {MidOwed()}";
MidOverwrite();
owedSaves = SavesOf(owedFolder.Id);
await midTracker.MigrateAsync();
var midWaits = $"{owedFolder.Overview} page {svc.ToDetail(OwedBook(), user).Overview} dialog {svc.GetEditInfo(OwedBook()).Overview} saves {SavesOf(owedFolder.Id) - owedSaves}";
scanRunning = false;
await midTracker.MigrateAsync();
Check("a book Jellyfin has had for long, edited during its scan, whose save of the item as it was undoes it: the pages show the edit, and it is put on the item again after the scan",
    midSaved == "Kept. owed Edit" && midWaits == "Before. page Kept. dialog Kept. saves 0" && owedFolder.Overview == "Kept." && owedFolder.LockedFields.Contains(MetadataField.Overview) && MidOwed() == "nothing",
    $"{midSaved} | {midWaits} | {OwedState()} {MidOwed()}");

// Only what was saved goes on again: a description, or a cover, changed in Jellyfin's own pages since the record's isn't undone.
owedFolder.Overview = "Jellyfin's own.";
scanRunning = true;
MidLoad();
await svc.SaveCoverAsync(OwedBook(), Png(23), default);
midSaved = MidOwed();
MidOverwrite();
scanRunning = false;
var midCovers = OwedCovers();
await midTracker.MigrateAsync();
Check("a cover uploaded during a scan: put on the item again after it, and an earlier edit isn't put over what Jellyfin's own editor has saved since",
    midSaved == "Cover" && OwedCovers() == midCovers + 1 && owedFolder.HasImage(ImageType.Primary, 0) && owedFolder.Overview == "Jellyfin's own." && MidOwed() == "nothing", $"{midSaved} | {OwedState()} covers {OwedCovers() - midCovers}");
scanRunning = true;
await svc.EditAsync(OwedBook(), MidEdit("Kept."), default);
scanRunning = false;
midCovers = OwedCovers();
await midTracker.MigrateAsync();
Check("an edit saved during a scan: the cover uploaded before it isn't written again", OwedCovers() == midCovers && MidOwed() == "nothing", $"covers {OwedCovers() - midCovers} {MidOwed()}");
scanRunning = true;
MidLoad();
await svc.SaveCoverFromUrlAsync(OwedBook(), OwedUrl, default);
await svc.EditAsync(OwedBook(), MidEdit("Both."), default);
midSaved = MidOwed();
midLoaded.ImageInfos = Array.Empty<ItemImageInfo>();
MidOverwrite();
scanRunning = false;
imageHosts.Missing = OwedHost; // the address can give another image by then, or none
var midAsked = OwedAsked();
await midTracker.MigrateAsync();
Check("a cover given by address and an edit, both saved during a scan: both are put on the item again, the cover as it was saved, its address not asked again",
    midSaved == "Edit, Cover" && owedFolder.Overview == "Both." && owedFolder.HasImage(ImageType.Primary, 0) && OwedAsked() == midAsked && MidOwed() == "nothing", $"{midSaved} | {OwedState()} asked {OwedAsked() - midAsked}");
imageHosts.Missing = null;
// The copy kept of it lost later (only overrides.json restored from a backup): the address is all there is.
File.Delete(CoverAt(overrides.Get(owedDir)?.CoverFile)!); // ! : kept above
OwedRename($"{Root}/Owed Author/Owed (13)");
midAsked = OwedAsked();
await midTracker.MigrateAsync();
Check("a renamed book's cover given by address during a scan, the copy kept of it gone: put back from its address",
    owedFolder.HasImage(ImageType.Primary, 0) && OwedAsked() == midAsked + 1 && MidOwed() == "nothing", $"{OwedState()} asked {OwedAsked() - midAsked}");
// The cover set again from the same address while the pass downloads it: the admin's save is the last.
await svc.SaveCoverFromUrlAsync(OwedBook(), OwedUrl, default);
OwedRename($"{Root}/Owed Author/Owed (14)");
var midImages = savedImages.Count;
var midGate = imageHosts.Hold();
var midDownloading = midTracker.MigrateAsync();
await Task.WhenAny(imageHosts.Waiting.Task, midDownloading);
imageHosts.Gate = null;
await svc.SaveCoverFromUrlAsync(OwedBook(), OwedUrl, default);
midGate.SetResult();
await midDownloading;
Check("a cover set again from the same address while a renamed book's is downloaded from it: the older download isn't written over it",
    savedImages.Count == midImages + 1 && MidOwed() == "nothing", $"{savedImages.Count - midImages} {OwedState()}");
imageHosts.Image = new byte[] { 0, 0, 0, 0x1C, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66 }; // an AVIF one, which DogEar keeps no copy of
scanRunning = true;
MidLoad();
midLoaded.ImageInfos = Array.Empty<ItemImageInfo>();
await svc.SaveCoverFromUrlAsync(OwedBook(), OwedUrl, default);
MidOverwrite();
scanRunning = false;
midAsked = OwedAsked();
await midTracker.MigrateAsync();
Check("a cover given by address during a scan, of a kind DogEar keeps no copy of: its address is asked again",
    owedFolder.HasImage(ImageType.Primary, 0) && OwedAsked() == midAsked + 1 && MidOwed() == "nothing", $"{OwedState()} asked {OwedAsked() - midAsked}");
// The same address set again while the pass downloads it, a scan having started: owed again, and still not the older one.
OwedRename($"{Root}/Owed Author/Owed (15)");
midImages = savedImages.Count;
midGate = imageHosts.Hold();
midDownloading = midTracker.MigrateAsync();
await Task.WhenAny(imageHosts.Waiting.Task, midDownloading);
imageHosts.Gate = null;
scanRunning = true;
await svc.SaveCoverFromUrlAsync(OwedBook(), OwedUrl, default);
midGate.SetResult();
await midDownloading;
scanRunning = false;
var midWritten = savedImages.Count - midImages;
await midTracker.MigrateAsync();
Check("a cover set again from the same address during a scan, while a renamed book's is downloaded from it: the older download isn't written over it, and the cover is put on again after the scan",
    midWritten == 1 && savedImages.Count == midImages + 2 && MidOwed() == "nothing", $"{midWritten} {savedImages.Count - midImages} {OwedState()}");
// An edit saved in a scan that starts and ends while the cover is downloaded: the cover is put on all the same, and what is
// owed since is left for a pass that has to come.
AllOwed(owedDir);
owedFolder.ImageInfos = Array.Empty<ItemImageInfo>();
midImages = savedImages.Count;
midGate = imageHosts.Hold();
var midReapply = svc.ReapplyAsync(OwedBook(), overrides.Get(owedDir)!); // ! : just marked
await Task.WhenAny(imageHosts.Waiting.Task, midReapply);
imageHosts.Gate = null;
scanRunning = true;
await svc.EditAsync(OwedBook(), MidEdit("During."), default);
scanRunning = false;
midGate.SetResult();
var midDone = await midReapply;
Check("an edit saved during a scan, while a renamed book's cover is downloaded: the cover is put on, and the edit, still owed, waits for another pass",
    !midDone && savedImages.Count == midImages + 1 && owedFolder.HasImage(ImageType.Primary, 0) && MidOwed().Contains("Edit"), $"{midDone} {savedImages.Count - midImages} {MidOwed()} {OwedState()}");
await midTracker.MigrateAsync();
// A cover set in 0.11.0.0 (no id), replaced by an Identify's while it is downloaded, and the book then edited: a new record,
// with no cover and no id either.
overrides.Set(owedDir, new BookOverride { CoverUrl = OwedUrl });
AllOwed(owedDir);
midImages = savedImages.Count;
midGate = imageHosts.Hold();
midReapply = svc.ReapplyAsync(OwedBook(), overrides.Get(owedDir)!); // ! : just marked
await Task.WhenAny(imageHosts.Waiting.Task, midReapply);
imageHosts.Gate = null;
overrides.Set(owedDir, new BookOverride()); // an empty record goes
await svc.EditAsync(OwedBook(), MidEdit("Both."), default); // the tests below expect this one
midGate.SetResult();
await midReapply;
Check("a cover of 0.11.0.0 replaced by an Identify's while a renamed book's is downloaded, and the book edited then: the old one isn't put over the match's",
    savedImages.Count == midImages && owedFolder.Overview == "Both." && MidOwed() == "nothing", $"{savedImages.Count - midImages} {MidOwed()} {OwedState()}");
await svc.SaveCoverFromUrlAsync(OwedBook(), OwedUrl, default); // and a cover
imageHosts.Image = ImageHosts.Jpeg;

// A folder above the book refreshed outside a scan (Jellyfin's real-time monitoring, or "Refresh metadata" there).
var midAuthor = FolderAt(Path.GetDirectoryName(owedDir)!); // ! : under the library's root
folders.Add(midAuthor);
owedFolder.ParentId = midAuthor.Id;
index.Invalidate();
refreshing = midAuthor.Id;
MidLoad();
await svc.EditAsync(OwedBook(), MidEdit("Kept."), default);
MidOverwrite();
await midTracker.MigrateAsync();
var midRefreshed = owedFolder.Overview;
refreshing = null;
await midTracker.MigrateAsync();
Check("a book edited while Jellyfin refreshes its author's folder outside a scan: the edit is put on it again once that is done",
    midRefreshed == "Both." && owedFolder.Overview == "Kept." && MidOwed() == "nothing", $"{midRefreshed} | {OwedState()}");
folders.Remove(midAuthor);
owedFolder.ParentId = scanRoot.Id;

// A scan that starts while the edit is being saved, and one that starts while it is put on the item again.
async Task ScanStartsDuring(Func<Task> write)
{
    var people = HoldPeople(owedFolder.Id);
    var writing = write();
    await Task.WhenAny(people.Reached.Task, writing); // a pass that puts nothing back ends without it
    scanRunning = true;
    people.Gate.SetResult();
    await writing;
}

MidLoad();
await ScanStartsDuring(() => svc.EditAsync(OwedBook(), MidEdit("Late."), default));
midSaved = MidOwed();
MidOverwrite();
scanRunning = false;
await ScanStartsDuring(() => midTracker.MigrateAsync());
var midAgain = MidOwed();
MidOverwrite();
scanRunning = false;
await midTracker.MigrateAsync();
Check("a scan that starts while an edit is saved, or while it is put on the item again: the edit is still owed, and is on the item in the end",
    midSaved == "Edit" && midAgain == "Edit" && owedFolder.Overview == "Late." && MidOwed() == "nothing", $"{midSaved} | {midAgain} | {OwedState()} {MidOwed()}");

// The scan's own tasks after it has read the library, DogEar's metadata run among them, can take hours: nothing is
// overwritten then, and a renamed book's edit waited all that time, its item bare to the metadata run.
scanTasks = true;
await svc.EditAsync(OwedBook(), MidEdit("Tasks."), default);
midSaved = MidOwed();
OwedRename($"{Root}/Owed Author/Owed (10)");
await midTracker.MigrateAsync();
Check("the scan's own tasks after it has read the library: an edit saved then isn't owed, and a renamed book's is put back without waiting for them",
    midSaved == "nothing" && owedFolder.Overview == "Tasks." && MidOwed() == "nothing", $"{midSaved} | {OwedState()}");
scanTasks = false;

// A renamed book's cover whose address doesn't answer: the edit is put on the item alone, and is still owed when a scan
// starts meanwhile.
imageHosts.Hanging = OwedHost;
Jellyfin.Plugin.DogEar.Metadata.DownHosts.AskAgain();
await svc.EditAsync(OwedBook(), MidEdit("Asked."), default);
OwedRename($"{Root}/Owed Author/Owed (11)");
MidLoad();
await ScanStartsDuring(() => midTracker.MigrateAsync()); // the edit alone is written once the address has failed
midSaved = $"{owedFolder.Overview} {MidOwed()}";
MidOverwrite();
scanRunning = false;
imageHosts.Hanging = null;
Jellyfin.Plugin.DogEar.Metadata.DownHosts.AskAgain();
await midTracker.MigrateAsync();
Check("a scan that starts while a renamed book's edit is put on without its cover, whose address gave no answer: the edit is still owed with the cover, and is on the item in the end",
    midSaved == "Asked. Edit, Cover" && owedFolder.Overview == "Asked." && owedFolder.HasImage(ImageType.Primary, 0) && MidOwed() == "nothing", $"{midSaved} | {OwedState()}");
// The same in the try that is the last, after a week.
OwedRename($"{Root}/Owed Author/Owed (12)");
MidLoad();
failItemSaveOf = owedFolder.Id;
await midTracker.MigrateAsync();
OwedForAWeek();
await ScanStartsDuring(() => midTracker.MigrateAsync());
midSaved = MidOwed();
scanRunning = false;
failItemSaveOf = null;
await midTracker.MigrateAsync();
Check("a try after a week that fails while a scan runs isn't the last", midSaved == "Edit, Cover" && owedFolder.Overview == "Asked." && MidOwed() == "nothing", $"{midSaved} | {OwedState()}");

// With "Use online titles" on, a book shows its item's name: a title edited back to the folder's, undone by the scan.
var midBack = MidEdit("Titled.");
midBack.Title = OwedBook().FolderTitle;
await svc.EditAsync(OwedBook(), midBack, default); // the record keeps no title
Jellyfin.Plugin.DogEar.Plugin.Config.UseOnlineTitles = true;
owedFolder.SetProviderId(ProviderKeys.Match, "OpenLibrary:OL1W");
owedFolder.Name = "Online Name";
index.Invalidate();
scanRunning = true;
MidLoad();
var midTitle = OwedBook().Title;
await svc.EditAsync(OwedBook(), midBack, default);
var midNamed = owedFolder.Name;
MidOverwrite();
scanRunning = false;
await midTracker.MigrateAsync();
Check("a title edited back to the folder's during a scan, with online titles on: the folder's is put on the item again, not the online one",
    midTitle == "Online Name" && midNamed == midBack.Title && owedFolder.Name == midBack.Title && owedFolder.Overview == "Titled.", $"{midTitle} | {midNamed} | {owedFolder.Name} {OwedState()}");
Jellyfin.Plugin.DogEar.Plugin.Config.UseOnlineTitles = false;
owedFolder.RemoveProviderId(ProviderKeys.Match);
index.Invalidate();

// Jellyfin can't say whether a folder above the book is being refreshed (its database busy): the save stands, its copy
// is kept, and it is owed until Jellyfin can.
folders.Add(midAuthor);
owedFolder.ParentId = midAuthor.Id; // Jellyfin's own save of an item reads the folder right above it
index.Invalidate();
var midRepresentative = OwedBook();
failRead = scanRoot.Id;
var midUploaded = "saved";
try { await svc.SaveCoverAsync(midRepresentative, Png(24), default); }
catch (InvalidOperationException) { midUploaded = "failed"; }

failRead = null;
midSaved = MidOwed();
await midTracker.MigrateAsync();
Check("a cover uploaded while Jellyfin can't say what it refreshes: saved, its copy kept, and put on the item again once it can",
    midUploaded == "saved" && midSaved == "Cover" && File.Exists(CoverAt(overrides.Get(owedDir)?.CoverFile)) && MidOwed() == "nothing", $"{midUploaded} | {midSaved} | {MidOwed()}");
folders.Remove(midAuthor);
owedFolder.ParentId = scanRoot.Id;

// A book Jellyfin has just made and not read yet, outside any scan it tells of.
owedFolder.DateLastRefreshed = default;
index.Invalidate();
MidLoad();
await svc.EditAsync(OwedBook(), MidEdit("Kept."), default);
await midTracker.MigrateAsync();
midSaved = MidOwed();
MidOverwrite();
await midTracker.MigrateAsync();
Check("a book edited before Jellyfin has read it: the edit is put on it again once it has", midSaved == "Edit" && owedFolder.Overview == "Kept." && MidOwed() == "nothing", $"{midSaved} | {OwedState()}");
// A match picked during the same scan forgets the edit: it isn't put back over the match.
scanRunning = true;
await svc.EditAsync(OwedBook(), MidEdit("Forgotten."), default);
RecordPick(OwedBook(), coverReplaced: true);
owedFolder.Overview = "The match's.";
scanRunning = false;
await midTracker.MigrateAsync();
Check("an edit saved during a scan, then a match picked: the edit isn't put back over it", owedFolder.Overview == "The match's." && MidOwed() == "nothing", OwedState());
allItems.RemoveAll(i => owedParts.Contains(i));
folders.Remove(owedFolder);
index.Invalidate();
await renames.MigrateAsync();

// While an edit is owed to an item (Jellyfin hasn't read it, or a convert has just ended), the book's page and dialog
// show it from its record: read from the item, the dialog showed none of it, and a save there wiped it for good.
AudioBook OwedOne(string name, long size = 45_000_001) { var one = Ab($"{Root}/Owed Author/{name}/one.m4b", 10, mixed: false, name: name); one.Size = size; one.RunTimeTicks += size; return one; } // a length of its own: a one-file book is known by it
var owedOne = OwedOne("Owed One");
allItems.Add(owedOne);
index.Invalidate();
var owedOneEdit = new EditRequest { Title = "Owed One", Author = "Owed Author", Overview = "Kept.", Genres = new[] { "Kept genre" }, Narrators = new[] { "Kept Narrator" }, Publisher = "Kept Publisher", Asin = "B00KEPT001" };
await svc.EditAsync(index.GetBook(owedOne.Id)!, owedOneEdit, default); // ! : just added
string OwedOneShown()
{
    var book = index.GetBook(owedOne.Id)!; // ! : in the library throughout
    var (page, dialog) = (svc.ToDetail(book, user), svc.GetEditInfo(book));
    return $"page {page.Overview} {string.Join(",", page.Genres)} {string.Join(",", page.People.Where(p => p.Role == "Narrator").Select(p => p.Name))} "
        + $"dialog {dialog.Overview} {string.Join(",", dialog.Genres)} {string.Join(",", dialog.Narrators)} {dialog.Publisher} {dialog.Asin}";
}

const string OwedOneKept = "page Kept. Kept genre Kept Narrator dialog Kept. Kept genre Kept Narrator Kept Publisher B00KEPT001";
var owedOneOnItem = OwedOneKept.Replace("Kept Narrator", "", StringComparison.Ordinal); // the fake keeps no people for an item
var owedOneBefore = OwedOneShown();
allItems.Remove(owedOne);
owedOne = OwedOne("Owed One (1)");
owedOne.DateLastRefreshed = default;
allItems.Add(owedOne);
index.Invalidate();
await renames.MigrateAsync();
var owedOneItem = owedOne.Overview;
var owedOneWaits = OwedOneShown();
var owedOneDialog = svc.GetEditInfo(index.GetBook(owedOne.Id)!); // ! : as above
await svc.EditAsync(index.GetBook(owedOne.Id)!, new EditRequest { Title = owedOneDialog.Title, Author = owedOneDialog.Author, Overview = owedOneDialog.Overview, Genres = owedOneDialog.Genres, Narrators = owedOneDialog.Narrators, Publisher = owedOneDialog.Publisher, Asin = owedOneDialog.Asin }, default);
// Jellyfin's scan saves the item as it made it, over the edit just saved.
allItems.Remove(owedOne);
var owedOneId = owedOne.Id;
owedOne = OwedOne("Owed One (1)");
owedOne.Id = owedOneId;
allItems.Add(owedOne);
index.Invalidate();
await renames.MigrateAsync();
Check("a book whose edit is still owed to its item: its page and dialog show the edit, and a save of the dialog keeps it, through Jellyfin's own save of the item",
    owedOneBefore == owedOneOnItem && owedOneItem is null && owedOneWaits == OwedOneKept && OwedOneShown() == owedOneOnItem && owedOne.Overview == "Kept."
    && overrides.Get(index.GetBook(owedOne.Id)!.Key) is { EditOwed: false, Narrators: ["Kept Narrator"] },
    $"{owedOneBefore} | {owedOneItem} {owedOneWaits} | {OwedOneShown()} {owedOne.Overview}");
// The edit put on the item while the cover's address gives no answer: no longer owed, so the page and the dialog read the
// item, as it is now and not as the index had it before, though the index is only read again every so often by itself.
await svc.SaveCoverFromUrlAsync(index.GetBook(owedOne.Id)!, OwedUrl, default);
allItems.Remove(owedOne);
owedOne = OwedOne("Owed One (2)");
owedOne.DateLastRefreshed = default;
allItems.Add(owedOne);
index.Invalidate();
await renames.MigrateAsync(); // moved, which has the index read again, and waits
owedOne.DateLastRefreshed = readByJellyfin;
index.Invalidate();
imageHosts.Hanging = OwedHost;
BookIndex.MinRebuildInterval = TimeSpan.FromHours(1);
await renames.MigrateAsync();
var owedOnePut = OwedOneShown();
BookIndex.MinRebuildInterval = madeRebuildAfter;
imageHosts.Hanging = null;
Jellyfin.Plugin.DogEar.Metadata.DownHosts.AskAgain();
var owedOneRecord = overrides.Get(Path.GetDirectoryName(owedOne.Path)!);
Check("a book whose edit has just been put on its item, the cover still owed: its page and dialog show the edit",
    owedOneRecord is { Owed: RecordParts.Cover, EditOwed: false } && owedOne.Overview == "Kept." && owedOnePut == owedOneOnItem, $"{owedOneRecord?.Owed} {owedOne.Overview} | {owedOnePut}");
// An edit that emptied the narrators the file's tags give, owed: the page doesn't show the tags' again.
await svc.EditAsync(index.GetBook(owedOne.Id)!, new EditRequest { Title = "Owed One", Author = "Owed Author", Overview = "Kept.", Narrators = Array.Empty<string>() }, default);
allItems.Remove(owedOne);
owedOne = OwedOne("Owed One (3)");
owedOne.DateLastRefreshed = default;
allItems.Add(owedOne);
keepPeople.Add(owedOne.Id);
peopleOf[owedOne.Id] = new() { new PersonInfo { Name = "Tag Narrator", Type = PersonKind.Narrator } };
index.Invalidate();
await renames.MigrateAsync();
Check("a book whose edit emptied the narrators and is still owed: neither its page nor its dialog shows the file's",
    overrides.Get(Path.GetDirectoryName(owedOne.Path)!) is { EditOwed: true } && OwedOneShown() == "page Kept.   dialog Kept.    ", $"[{OwedOneShown()}]");
allItems.Remove(owedOne);
index.Invalidate();
await renames.MigrateAsync();

// Jellyfin can't save one file's played mark: the rest get theirs, and the finish is in the history.
listening.Add(user.Id, upNow.Id, DateTime.UtcNow.AddMinutes(-25), DateTime.UtcNow.AddMinutes(-5)); // heard again since its last finish
var finishesBefore = listening.TimesFinished(user.Id, upNow.Id);
failUserDataSaveOf = upMoved[1].Id;
try { svc.MarkFinished(upNow, user); }
catch (InvalidOperationException) { }

failUserDataSaveOf = null;
Check("Mark played while Jellyfin can't save one file's mark: the other files have theirs, and the finish is counted",
    userData[(user.Id, upMoved[2].Id)].Played && store.Get(user.Id, upMoved[2].Id) is { F: true } && listening.TimesFinished(user.Id, upNow.Id) == finishesBefore + 1,
    $"{userData.GetValueOrDefault((user.Id, upMoved[2].Id))?.Played} {listening.TimesFinished(user.Id, upNow.Id) - finishesBefore}");

failUserDataSaveOf = upMoved[2].Id;
var placedAnswer = $"{Code(controller.SetPosition(upNow.Id, new PositionRequest { BookPositionTicks = TimeSpan.FromMinutes(1).Ticks }))}";
failUserDataSaveOf = null;
Check("a place set while Jellyfin can't clear a later file's mark: the page is told", placedAnswer == "503", placedAnswer);

failUserDataSaveOf = upMoved[0].Id;
var unplayedAnswer = "";
try { unplayedAnswer = $"{Code(controller.ResetProgress(upNow.Id))}"; }
catch (InvalidOperationException) { }

failUserDataSaveOf = null;
Check("...and the page is told that it didn't all work", unplayedAnswer == "503", unplayedAnswer);
Check("Mark unplayed while Jellyfin can't save one file's mark: the other files lose theirs", !userData[(user.Id, upMoved[2].Id)].Played, $"{userData[(user.Id, upMoved[2].Id)].Played}");

// Mark played on a book of 1,200 files: the player's report of its first file, on its way, doesn't reopen it.
var longBook = BookOf("/away/Long", Enumerable.Range(1, 1200).Select(n => $"/away/Long/{n:0000}.mp3"));
svc.JustFinishedLifetime = TimeSpan.FromSeconds(30);
svc.MarkFinished(longBook, user);
Check("Mark played on a book of 1,200 files holds for every one of them", longBook.Files.All(f => svc.JustFinished(user.Id, f.Id)), $"{longBook.Files.Count(f => svc.JustFinished(user.Id, f.Id))}");
svc.JustFinishedLifetime = TimeSpan.Zero;

// A book of several files locked in Jellyfin: no metadata is fetched for it, as for a book of one file.
upNewFolder.IsLocked = true;
index.Invalidate();
ResponseCache.Clear();
var askedBefore = counter.Count;
await proc2.FillMetadataAsync(index.GetBook(upNewFolder.Id)!, true, default); // ! : in the library
var askedLocked = counter.Count - askedBefore;
upNewFolder.IsLocked = false;
index.Invalidate();
await proc2.FillMetadataAsync(index.GetBook(upNewFolder.Id)!, true, default); // ! : the same
Check("a book of several files locked in Jellyfin isn't looked up", askedLocked == 0 && counter.Count > askedBefore, $"{askedLocked} {counter.Count - askedBefore}");

// A book's files moved to a new folder, two others left behind, which are a book there until they go too: its edits, speed
// and history stay tied to its own first file, and follow then.
var spDir = $"{Root}/Naomi Novik/Spindle";
var spFolder = new Folder { Id = Guid.NewGuid(), Path = spDir, Name = "Spindle" };
var spParts = new[] { UpPart(spDir, "Part 1.mp3", 2_300_001), UpPart(spDir, "Part 2.mp3", 2_300_002) };
var spExtras = new[] { UpPart(spDir, "Bonus 1.mp3", 2_300_003), UpPart(spDir, "Bonus 2.mp3", 2_300_004) };
folders.Add(spFolder);
allItems.AddRange(spParts.Concat(spExtras));
index.Invalidate();
overrides.Set(spDir, new BookOverride { Title = "Spindle, edited", FirstFileSize = spParts[0].Size, FirstFileName = "part 1.mp3" });
store.SaveSettings(user.Id, spFolder.Id, 1.7, null, null, FileKey.From(spParts[0].Size, spParts[0].Path));
await renames.MigrateAsync();
var spNewDir = $"{Root}/Naomi Novik/Spindle (2020)";
allItems.RemoveAll(spParts.Contains);
index.Invalidate();
await renames.MigrateAsync();
var spNewFolder = new Folder { Id = Guid.NewGuid(), Path = spNewDir, Name = "Spindle (2020)" };
var spNewParts = new[] { UpPart(spNewDir, "Part 1.mp3", 2_300_001), UpPart(spNewDir, "Part 2.mp3", 2_300_002) };
folders.Add(spNewFolder);
folders.Remove(spFolder);
allItems.RemoveAll(spExtras.Contains);
allItems.AddRange(spNewParts);
index.Invalidate();
await renames.MigrateAsync();
Check("a book's files moved, others left behind a while: its edits and speed follow its own first file",
    overrides.Get(spNewDir)?.Title == "Spindle, edited" && store.GetSettings(user.Id, spNewFolder.Id).Book.Speed == 1.7,
    $"{overrides.Get(spNewDir)?.Title} {store.GetSettings(user.Id, spNewFolder.Id).Book.Speed}");
folders.Remove(spNewFolder);
allItems.RemoveAll(spNewParts.Contains);

// Parts of equal size, and tags changed in all but the last: each bookmark stays on its own file.
var evenDir = $"{Root}/Naomi Novik/Even";
var evenFolder = new Folder { Id = Guid.NewGuid(), Path = evenDir, Name = "Even" };
var evenParts = Enumerable.Range(1, 4).Select(n => UpPart(evenDir, $"0{n}.mp3", 2_320_000)).ToArray();
folders.Add(evenFolder);
allItems.AddRange(evenParts);
index.Invalidate();
await renames.MigrateAsync();
store.AddBookmark(user.Id, evenFolder.Id, 1, TimeSpan.FromMinutes(4).Ticks, "even", FileKey.From(2_320_000, evenParts[1].Path));
var evenBook = index.GetBook(evenFolder.Id)!; // ! : just added
Check("chapters of a book of equal parts edited", svc.EditChapters(evenBook, new[] { "One", "Two", "Three", "Four" }.Select((t, i) => Ce(i, 0, t)).ToList()) is null);
evenParts.Take(3).ToList().ForEach(p => p.Size -= 1);
index.Invalidate();
string TitlesOf(Folder folder) => string.Join(",", svc.GetChapters(index.GetBook(folder.Id)!, out _).Select(c => c.Title)); // ! : in the library
_ = TitlesOf(evenFolder); // the book's page is open: its chapters are read before the pass, and kept 10 min
await renames.MigrateAsync();
Check("tags changed in all but one of a book's equal parts: a bookmark stays on its own file", store.GetBookmarks(user.Id, evenFolder.Id) is [{ FileIndex: 1 }],
    string.Join(",", store.GetBookmarks(user.Id, evenFolder.Id).Select(b => b.FileIndex)));
Check("tags changed in a book's files: its edited chapters stay", TitlesOf(evenFolder) == "One,Two,Three,Four", TitlesOf(evenFolder));
evenParts[1].Size -= 2;
evenParts[2].Size -= 3; // each its own size
index.Invalidate();
await renames.MigrateAsync();
(evenParts[2].Size, evenParts[3].Size) = (evenParts[3].Size, evenParts[2].Size); // the tags of two exchanged
index.Invalidate();
await renames.MigrateAsync();
Check("... and when two files have each other's size now", TitlesOf(evenFolder) == "One,Two,Three,Four", TitlesOf(evenFolder));
evenParts[0].Size += 40_000;
evenParts[0].RunTimeTicks += TimeSpan.FromMinutes(1).Ticks;
index.Invalidate();
await renames.MigrateAsync();
Check("one of a book's files replaced by another, longer: its edited chapters no longer apply", TitlesOf(evenFolder) != "One,Two,Three,Four", TitlesOf(evenFolder));
folders.Remove(evenFolder);
allItems.RemoveAll(evenParts.Contains);

// A book in its tags' order, its track numbers corrected: an edit follows its files.
var catchDir = $"{Root}/Joseph Heller/Catch-22";
var catchFolder = new Folder { Id = Guid.NewGuid(), Path = catchDir, Name = "Catch-22" };
var catchParts = new[] { "A", "B", "C" }.Select((n, i) => { var p = UpPart(catchDir, $"Catch-22 - {n}.mp3", 2_330_000); p.IndexNumber = i + 1; return p; }).ToArray();
folders.Add(catchFolder);
allItems.AddRange(catchParts);
index.Invalidate();
await renames.MigrateAsync();
Check("chapters of a book in its tags' order edited", svc.EditChapters(index.GetBook(catchFolder.Id)!, new[] { "One", "Two", "Three" }.Select((t, i) => Ce(i, 0, t)).ToList()) is null); // ! : just added
(catchParts[1].IndexNumber, catchParts[2].IndexNumber) = (3, 2);
catchParts.ToList().ForEach(p => p.Size += 1);
index.Invalidate();
await renames.MigrateAsync();
var catchTitles = TitlesOf(catchFolder);
Check("... its track numbers corrected, two files change places: each keeps its edited chapters", catchTitles == "One,Three,Two", catchTitles);
// A pass that couldn't ask Jellyfin about another book's old item isn't whole, but has given the edit the new keys.
failRead = Guid.NewGuid();
store.AddBookmark(user.Id, failRead.Value, 0, TimeSpan.FromMinutes(1).Ticks, "of a book Jellyfin can't say is gone", index.GetBook(catchFolder.Id)!.KeyAt(0));
foreach (var (which, changes) in new[] { ("one file, then of another,", new[] { 0, 1 }), ("one file twice", new[] { 0, 0 }) })
{
    foreach (var i in changes)
    {
        catchParts[i].Size += 1;
        index.Invalidate();
        await renames.MigrateAsync();
    }

    catchTitles = TitlesOf(catchFolder);
    Check($"... the tags of {which} changed while Jellyfin's database is busy: they stay", catchTitles == "One,Three,Two", catchTitles);
}

failRead = null;
folders.Remove(catchFolder);
allItems.RemoveAll(catchParts.Contains);

// ---------- a book's files renumbered in place: every path keeps its item in Jellyfin, which has another file's sound now.
// What is stored goes with the sound, to the file that has its size (dogear-bug-renumbered-files-places).
{
    var rnDir = $"{Root}/Naomi Novik/Renumbered";
    var rnFolder = new Folder { Id = Guid.NewGuid(), Path = rnDir, Name = "Renumbered" };
    var rnFiles = new List<AudioBook>();
    folders.Add(rnFolder);
    // The book's files have these sizes from now on, in order: 01.mp3, 02.mp3, and so on.
    async Task Sizes(params long[] sizes)
    {
        allItems.RemoveAll(rnFiles.Contains);
        for (var i = rnFiles.Count; i < sizes.Length; i++) { rnFiles.Add(UpPart(rnDir, $"0{i + 1}.mp3", 0)); }
        for (var i = 0; i < sizes.Length; i++) { rnFiles[i].Size = sizes[i]; }
        allItems.AddRange(rnFiles.Take(sizes.Length));
        index.Invalidate();
        await renames.MigrateAsync();
    }
    // Jellyfin's own state of a file, and DogEar's, as minutes in it, "all" for a finished one, "-" for none.
    UserItemData Own(int i) => userDataMgr.GetUserData(user, rnFiles[i])!; // ! : the fake makes one
    string OwnNow() => string.Join(" ", rnFiles.Select((_, i) => Own(i) is var d && d.Played ? "all" : d.PlaybackPositionTicks > 0 ? $"{d.PlaybackPositionTicks / Min(1)}" : "-"));
    string PlacesNow() => PlacesIn(rnFiles);
    bool BothStart(string wanted) => PlacesNow().StartsWith(wanted, StringComparison.Ordinal) && OwnNow().StartsWith(wanted, StringComparison.Ordinal);
    string BothNow() => $"{PlacesNow()} | {OwnNow()}";
    void HeardIn(int i, int? minutes) // null: finished
    {
        store.Set(user.Id, rnFiles[i].Id, Min(minutes ?? 0), minutes is null, FileKey.From(rnFiles[i].Size, rnFiles[i].Path));
        (Own(i).Played, Own(i).PlaybackPositionTicks) = (minutes is null, Min(minutes ?? 0));
    }
    // The four files as they are at first, the first two finished and 3 min heard of the third.
    async Task Afresh()
    {
        rnFiles.ForEach(f => userData.Remove((user.Id, f.Id)));
        store.Remove(user.Id, rnFiles.Select(f => f.Id));
        await Sizes(2_500_001, 2_500_002, 2_500_003, 2_500_004);
        HeardIn(0, null); HeardIn(1, null); HeardIn(2, 3);
    }

    await Afresh();
    var rnBefore = DateTime.UtcNow.AddMinutes(-1);
    await Sizes(1_500_000, 2_500_001, 2_500_002, 2_500_003, 2_500_004);
    Check("an intro put first and every file renumbered: places and finished marks stay with their sound, Jellyfin's own too",
        PlacesNow() == "- all all 3 -" && OwnNow() == "- all all 3 -", BothNow());
    Check("... and when a place was last changed goes with it", store.ChangedByHandSince(user.Id, rnFiles[3].Id, rnBefore) && !store.ChangedByHandSince(user.Id, rnFiles[0].Id, rnBefore));
    await Sizes(2_500_001, 2_500_002, 2_500_003, 2_500_004);
    Check("... and taken out again: back where they were", PlacesNow() == "all all 3 - -" && OwnNow().StartsWith("all all 3 -", StringComparison.Ordinal), BothNow());
    await Sizes(2_500_002, 2_500_003, 2_500_004);
    Check("... and its first file taken out, the others renumbered: each keeps its own", PlacesNow() == "all 3 - - -" && OwnNow().StartsWith("all 3 -", StringComparison.Ordinal), BothNow());

    await Afresh();
    await Sizes(2_500_001, 2_500_003, 2_500_002, 2_500_004);
    Check("two files change numbers: each keeps its own place", BothStart("all 3 all -"), BothNow());

    await Afresh();
    HeardIn(3, 5);
    await Sizes(2_500_001, 2_500_002, 2_500_004);
    Check("a file taken out, the last one renumbered into its place: it keeps its own place, heard earlier or not", PlacesNow().StartsWith("all all 5", StringComparison.Ordinal), PlacesNow());
    await Afresh();
    HeardIn(3, 5);
    HeardIn(2, 4);
    await Sizes(2_500_001, 2_500_002, 2_500_004);
    Check("... heard later than it: the same", BothStart("all all 5"), BothNow());

    await Afresh();
    await Sizes(2_510_001, 2_510_002, 2_510_003, 2_510_004);
    Check("every file's tags changed: its places stay", PlacesNow().StartsWith("all all 3 -", StringComparison.Ordinal), PlacesNow());
    await Sizes(2_520_000, 2_510_001, 2_510_002, 2_510_003, 2_510_004);
    Check("... and renumbered later, they go with the sizes the files have since", PlacesNow() == "- all all 3 -", PlacesNow());

    // Heard before DogEar was there: only Jellyfin has it, by item.
    async Task<string> OnlyJellyfins(int? place)
    {
        await Afresh();
        store.Remove(user.Id, rnFiles.Select(f => f.Id));
        (Own(0).Played, Own(0).PlaybackPositionTicks, Own(2).PlaybackPositionTicks) = (place is null, Min(place ?? 0), 0);
        if (place is not null) { HeardIn(0, place); }
        await Sizes(1_500_000, 2_500_001, 2_500_002, 2_500_003, 2_500_004);
        return BothNow();
    }
    var rnTheirs = new[] { await OnlyJellyfins(null), await OnlyJellyfins(3) };
    Check("renumbered files heard before DogEar was there: Jellyfin's finished marks stay with their sound too",
        rnTheirs[0] == "- all all - - | - all all - -" && rnTheirs[1] == "- 3 all - - | - 3 all - -", string.Join(" / ", rnTheirs));

    // Heard on under its new number as the pass asks Jellyfin about another book's old item: that place is the new file's.
    await Afresh();
    var rnGone = Guid.NewGuid();
    store.Set(user.Id, rnGone, Min(1), false, FileKey.From(2_500_004, "/away/other.mp3"));
    onItemRead = id =>
    {
        if (id == rnGone) { store.Set(user.Id, rnFiles[2].Id, Min(7), false, FileKey.From(2_500_002, rnFiles[2].Path)); }
    };
    await Sizes(1_500_000, 2_500_001, 2_500_002, 2_500_003, 2_500_004);
    onItemRead = null;
    Check("a place set as the pass runs isn't moved for the one that was there", store.Get(user.Id, rnFiles[2].Id)?.P == Min(7), PlacesNow());
    store.Remove(user.Id, new[] { rnGone });

    // Jellyfin can't save one item's state just then: it is given it at the next pass.
    await Afresh();
    await Sizes(1_500_000, 2_500_001, 2_500_002, 2_500_003, 2_500_004);
    HeardIn(3, 3);
    failUserDataSaveOf = rnFiles[3].Id;
    await Sizes(2_500_001, 2_500_002, 2_500_003, 2_500_004);
    var rnFailed = OwnNow();
    failUserDataSaveOf = null;
    await renames.MigrateAsync();
    Check("Jellyfin can't save the state of a file whose place has gone: tried again at the next pass", rnFailed.StartsWith("all", StringComparison.Ordinal) && Own(3) is { Played: false, PlaybackPositionTicks: 0 }, $"{rnFailed} then {OwnNow()}");

    // ... and its copy of that file, still the old one and dated later than DogEar's place, isn't taken for a new record.
    await Afresh();
    HeardIn(0, 3);
    (Own(0).Played, Own(0).LastPlayedDate) = (true, DateTime.UtcNow.AddMilliseconds(5));
    await Task.Delay(20);
    await renames.MigrateAsync();
    failUserDataSaveOf = rnFiles[0].Id;
    await Sizes(1_500_000, 2_500_001, 2_500_002, 2_500_003, 2_500_004);
    failUserDataSaveOf = null;
    await renames.MigrateAsync();
    Check("... the state Jellyfin couldn't save isn't taken for something heard: the place that moved stays", PlacesNow() == "- 3 all 3 -", BothNow());

    // A file played in Jellyfin's own app since the last pass: what Jellyfin has of it is of the file there now.
    await Afresh();
    store.Remove(user.Id, new[] { rnFiles[2].Id });
    await Task.Delay(20);
    Own(2).LastPlayedDate = DateTime.UtcNow;
    await Sizes(1_500_000, 2_500_001, 2_500_002, 2_500_003, 2_500_004);
    Check("renumbered files, one played since in Jellyfin's own app: its state there isn't moved away", PlacesNow() == "- all all - -", BothNow());

    // ... or as the last pass ran, after it had read which file is where.
    await Afresh();
    store.Remove(user.Id, new[] { rnFiles[2].Id });
    var rnAsked = Guid.NewGuid();
    store.Set(user.Id, rnAsked, Min(1), false, FileKey.From(2_500_004, "/away/other.mp3"));
    onItemRead = id =>
    {
        if (id == rnAsked) { Thread.Sleep(20); Own(2).LastPlayedDate = DateTime.UtcNow; }
    };
    await renames.MigrateAsync();
    onItemRead = null;
    await Task.Delay(20);
    await Sizes(1_500_000, 2_500_001, 2_500_002, 2_500_003, 2_500_004);
    Check("... one played there as the last pass ran: the same", PlacesNow().StartsWith("- all all -", StringComparison.Ordinal), BothNow());
    store.Remove(user.Id, new[] { rnAsked });

    // Jellyfin reads the files one by one, and DogEar can look in between: nothing moves until Jellyfin has them all as they
    // are on disk, or a place would go onto one still to move.
    var rnRoot = Directory.CreateTempSubdirectory("abp-renumbered").FullName;
    var rnDisk = Directory.CreateDirectory(Path.Combine(rnRoot, "Naomi Novik", "Renumbered")).FullName;
    void PutOnDisk(params long[] sizes) => FilesOnDisk(rnDisk, sizes);
    allItems.RemoveAll(rnFiles.Contains);
    store.Remove(user.Id, rnFiles.Select(f => f.Id));
    rnFiles.Clear();
    (rnDir, rnFolder.Path) = (rnDisk, rnDisk);
    libraryLocations.Add(rnRoot);
    PutOnDisk(2_500_001, 2_500_002, 2_500_003, 2_500_004);
    await Afresh();
    store.AddBookmark(user.Id, rnFolder.Id, 0, Min(1), "in the first", index.GetBook(rnFolder.Id)!.KeyAt(0)); // ! : in the library
    PutOnDisk(1_500_000, 2_500_001, 2_500_002, 2_500_003, 2_500_004);
    await Sizes(1_500_000, 2_500_002, 2_500_003, 2_500_004, 2_500_004);
    await Sizes(1_500_000, 2_500_001, 2_500_003, 2_500_004, 2_500_004);
    var rnHalf = PlacesNow();
    await Sizes(1_500_000, 2_500_001, 2_500_002, 2_500_003, 2_500_004);
    Check("renumbered files read one by one, DogEar looking in between: each place is with its sound at the end", PlacesNow() == "- all all 3 -" && OwnNow() == "- all all 3 -", $"{rnHalf} then {BothNow()}");
    Check("... and each bookmark", store.GetBookmarks(user.Id, rnFolder.Id) is [{ FileIndex: 1 }], string.Join(",", store.GetBookmarks(user.Id, rnFolder.Id).Select(b => b.FileIndex)));

    // One played in Jellyfin's own app meanwhile, before DogEar looks again: the passes in between, which waited for this
    // book, don't make it something heard of the file that was there.
    File.Delete(Path.Combine(rnDisk, "05.mp3"));
    PutOnDisk(2_500_001, 2_500_002, 2_500_003, 2_500_004);
    await Afresh();
    store.Remove(user.Id, new[] { rnFiles[2].Id });
    PutOnDisk(1_500_000, 2_500_001, 2_500_002, 2_500_003, 2_500_004);
    await Sizes(1_500_000, 2_500_002, 2_500_003, 2_500_004, 2_500_004);
    await Task.Delay(20);
    Own(2).LastPlayedDate = DateTime.UtcNow;
    await Task.Delay(20);
    await Sizes(1_500_000, 2_500_001, 2_500_003, 2_500_004, 2_500_004);
    await Sizes(1_500_000, 2_500_001, 2_500_002, 2_500_003, 2_500_004);
    Check("... one played meanwhile in Jellyfin's own app: its state there isn't moved away", PlacesNow() == "- all all - -", BothNow());

    // Jellyfin lists the new last file first, and reads the others after it.
    PutOnDisk(2_500_001, 2_500_002, 2_500_003, 2_500_004);
    File.Delete(Path.Combine(rnDisk, "05.mp3"));
    await Afresh();
    HeardIn(2, null); HeardIn(3, null);
    PutOnDisk(1_500_000, 2_500_001, 2_500_002, 2_500_003, 2_500_004);
    await Sizes(2_500_001, 2_500_002, 2_500_003, 2_500_004, 2_500_004);
    await Sizes(1_500_000, 2_500_001, 2_500_002, 2_500_003, 2_500_004);
    Check("... the new last file listed before the others are read again: the last place is with its sound too", PlacesNow() == "- all all all all", PlacesNow());

    // Jellyfin doesn't read a file again whose date hardly changed (BaseItemExtensions.HasChanged): the wait ends.
    File.Delete(Path.Combine(rnDisk, "05.mp3"));
    PutOnDisk(2_500_001, 2_500_002, 2_500_003, 2_500_004);
    await Afresh();
    PutOnDisk(2_500_001, 2_600_002, 2_600_003, 2_500_004);
    await Sizes(2_500_001, 2_500_002, 2_600_003, 2_500_004);
    var rnKeyWaits = store.Get(user.Id, rnFiles[2].Id)?.S;
    var rnReadWithin = RenameTracker.ReadWithin;
    RenameTracker.ReadWithin = TimeSpan.Zero;
    await Sizes(2_500_001, 2_500_002, 2_600_003, 2_500_004);
    RenameTracker.ReadWithin = rnReadWithin;
    Check("... a file never read again: waited for a while only, then the others go by what Jellyfin has", rnKeyWaits == 2_500_003 && store.Get(user.Id, rnFiles[2].Id)?.S == 2_600_003, $"{rnKeyWaits} {store.Get(user.Id, rnFiles[2].Id)?.S}");

    // That wait is over for the files as they were on disk then: renumbered after it, they are waited for anew.
    RenameTracker.ReadWithin = TimeSpan.FromSeconds(1);
    await Task.Delay(1100);
    PutOnDisk(1_500_000, 2_500_001, 2_600_002, 2_600_003, 2_500_004);
    await Sizes(1_500_000, 2_500_001, 2_600_002, 2_500_004, 2_500_004);
    await Sizes(1_500_000, 2_500_001, 2_600_002, 2_600_003, 2_500_004);
    RenameTracker.ReadWithin = rnReadWithin;
    Check("... and renumbered after that wait: waited for anew, the place goes with its sound", store.Get(user.Id, rnFiles[3].Id)?.P == Min(3), PlacesNow());
    File.Delete(Path.Combine(rnDisk, "05.mp3"));

    // Looked at long before Jellyfin reads the files again (something else stored fits one of them): the wait is from when
    // Jellyfin starts to.
    PutOnDisk(2_500_001, 2_500_002, 2_500_003, 2_500_004);
    await Afresh();
    var rnEarly = Guid.NewGuid();
    store.Set(user.Id, rnEarly, Min(6), false, FileKey.From(2_500_004, "/away/04.mp3"));
    PutOnDisk(2_500_001, 2_500_003, 2_500_002, 2_500_004);
    RenameTracker.ReadWithin = TimeSpan.FromSeconds(1);
    await renames.MigrateAsync();
    await Task.Delay(1100);
    await Sizes(2_500_001, 2_500_003, 2_500_003, 2_500_004);
    await Sizes(2_500_001, 2_500_003, 2_500_002, 2_500_004);
    RenameTracker.ReadWithin = rnReadWithin;
    Check("... looked at long before the scan: each place goes with its sound all the same", PlacesNow() == "all 3 all 6 -", PlacesNow());
    store.Remove(user.Id, new[] { rnEarly });

    // A library of links: Jellyfin has the size of the file a link leads to (ManagedFileSystem.cs 12.4, lines 260-270).
    var rnFar = Path.Combine(rnRoot, "far.mp3");
    PutOnDisk(2_500_001, 2_500_002, 2_500_003, 2_500_004);
    await Afresh();
    File.Delete(Path.Combine(rnDisk, "03.mp3"));
    using (var f = File.Create(rnFar)) { f.SetLength(2_510_003); }
    File.CreateSymbolicLink(Path.Combine(rnDisk, "03.mp3"), rnFar);
    await Sizes(2_500_001, 2_500_002, 2_510_003, 2_500_004);
    Check("... a linked file has the size of the one it leads to: nothing is waited for", store.Get(user.Id, rnFiles[2].Id)?.S == 2_510_003, $"{store.Get(user.Id, rnFiles[2].Id)?.S}");

    libraryLocations.Remove(rnRoot);
    Directory.Delete(rnRoot, true);
    folders.Remove(rnFolder);
    allItems.RemoveAll(rnFiles.Contains);
}

// ---------- half a book's files moved to a folder of their own: the bookmarks in them go along
// (dogear-bug-split-book-bookmarks)
{
    var halfDirs = new[] { "Halved", "Halved, Part Two", "Halved, a copy" }.Select(n => $"{Root}/Naomi Novik/{n}").ToArray();
    var halfFolders = halfDirs.Select(FolderAt).ToArray();
    var halfFiles = Enumerable.Range(1, 4).Select(n => UpPart(halfDirs[0], $"0{n}.mp3", 2_600_000 + n)).ToArray();
    folders.Add(halfFolders[0]);
    allItems.AddRange(halfFiles);
    index.Invalidate();
    await renames.MigrateAsync();
    var halved = index.GetBook(halfFolders[0].Id)!; // ! : just added
    foreach (var i in new[] { 1, 3 }) { store.AddBookmark(user.Id, halved.Id, i, Min(i), $"in file {i + 1}", halved.KeyAt(i)); }
    string MarksOf(Folder f) => string.Join(",", store.GetBookmarks(user.Id, f.Id).Select(b => $"{b.Note} at {b.FileIndex + 1}"));
    // A copy of one of its files in another book: that says nothing while the file is here too.
    var halfCopy = new[] { UpPart(halfDirs[2], "02.mp3", 2_600_002), UpPart(halfDirs[2], "09.mp3", 2_600_009) };
    folders.Add(halfFolders[2]);
    allItems.AddRange(halfCopy);
    index.Invalidate();
    await renames.MigrateAsync();
    var withCopy = MarksOf(halfFolders[0]);
    allItems.RemoveAll(i => i == halfFiles[2] || i == halfFiles[3]);
    var halfMoved = new[] { UpPart(halfDirs[1], "01.mp3", 2_600_003), UpPart(halfDirs[1], "02.mp3", 2_600_004) };
    folders.Add(halfFolders[1]);
    allItems.AddRange(halfMoved);
    index.Invalidate();
    await renames.MigrateAsync();
    Check("half a book moved to a folder of its own: the bookmarks in it go along, the others stay",
        withCopy == "in file 2 at 2,in file 4 at 4" && MarksOf(halfFolders[0]) == "in file 2 at 2" && MarksOf(halfFolders[1]) == "in file 4 at 2",
        $"{withCopy} | {MarksOf(halfFolders[0])} | {MarksOf(halfFolders[1])}");

    // The first two files moved out, the others renumbered: a bookmark and a place in the first go along.
    var headDirs = new[] { "Headed", "Headed, Part One" }.Select(n => $"{Root}/Naomi Novik/{n}").ToArray();
    var headFolders = headDirs.Select(FolderAt).ToArray();
    var headFiles = Enumerable.Range(1, 4).Select(n => UpPart(headDirs[0], $"0{n}.mp3", 2_700_000 + n)).ToArray();
    folders.Add(headFolders[0]);
    allItems.AddRange(headFiles);
    index.Invalidate();
    await renames.MigrateAsync();
    foreach (var i in new[] { 0, 2 }) { store.AddBookmark(user.Id, headFolders[0].Id, i, Min(i), $"in file {i + 1}", index.GetBook(headFolders[0].Id)!.KeyAt(i)); } // ! : just added
    store.Set(user.Id, headFiles[0].Id, Min(4), false, FileKey.From(2_700_001, headFiles[0].Path));
    var headMoved = new[] { UpPart(headDirs[1], "01.mp3", 2_700_001), UpPart(headDirs[1], "02.mp3", 2_700_002) };
    folders.Add(headFolders[1]);
    allItems.RemoveAll(i => i == headFiles[2] || i == headFiles[3]);
    allItems.AddRange(headMoved);
    (headFiles[0].Size, headFiles[1].Size) = (2_700_003, 2_700_004);
    index.Invalidate();
    await renames.MigrateAsync();
    Check("the first half moved out, the rest renumbered: its bookmark and place go along, the rest's follow",
        MarksOf(headFolders[0]) == "in file 3 at 1" && MarksOf(headFolders[1]) == "in file 1 at 1" && store.Get(user.Id, headMoved[0].Id)?.P == Min(4) && store.Get(user.Id, headFiles[0].Id) is null,
        $"{MarksOf(headFolders[0])} | {MarksOf(headFolders[1])} | {store.Get(user.Id, headMoved[0].Id)?.P} {store.Get(user.Id, headFiles[0].Id)?.P}");

    // Two copies of a book, both there for long: one's files renamed or replaced, its bookmark stays, though the other
    // copy still has the file as it was.
    var twinDirs = new[] { "Twin", "Twin, the other" }.Select(n => $"{Root}/Naomi Novik/{n}").ToArray();
    var twinFolders = twinDirs.Select(FolderAt).ToArray();
    AudioBook[] TwinFiles(string dir, string name, long size) => Enumerable.Range(1, 2).Select(n => UpPart(dir, $"{name}{n}.mp3", size)).ToArray();
    var (twin, twinOther) = (TwinFiles(twinDirs[0], "0", 2_800_000), TwinFiles(twinDirs[1], "0", 2_800_000));
    async Task TwinNow(AudioBook[] files)
    {
        allItems.RemoveAll(twin.Contains);
        allItems.AddRange(twin = files);
        index.Invalidate();
        await renames.MigrateAsync();
    }
    folders.AddRange(twinFolders);
    allItems.AddRange(twinOther);
    await TwinNow(twin);
    store.AddBookmark(user.Id, twinFolders[0].Id, 0, Min(1), "mine", index.GetBook(twinFolders[0].Id)!.KeyAt(0)); // ! : just added
    var recent = RenameTracker.Recent;
    RenameTracker.Recent = TimeSpan.Zero; // both there for longer than this
    await TwinNow(TwinFiles(twinDirs[0], "Part ", 2_800_000));
    var twinRenamed = MarksOf(twinFolders[0]);
    await TwinNow(TwinFiles(twinDirs[0], "Part ", 2_900_000));
    RenameTracker.Recent = recent;
    Check("a book's files renamed, then replaced, another copy keeping the old ones: its bookmark stays", twinRenamed == "mine at 1" && MarksOf(twinFolders[0]) == "mine at 1", $"{twinRenamed} | {MarksOf(twinFolders[0])}");

    // The server started again: what the first pass finds was there before, for all it knows. So was a copy whose drive
    // was away for a while.
    var restarted = Tracker();
    await restarted.MigrateAsync();
    await restarted.MigrateAsync();
    var twinStarted = MarksOf(twinFolders[0]);
    allItems.RemoveAll(twinOther.Contains); // its drive away
    index.Invalidate();
    await restarted.MigrateAsync();
    allItems.AddRange(twinOther); // and back
    index.Invalidate();
    await restarted.MigrateAsync();

    Check("... the same after a restart of the server", twinStarted == "mine at 1", $"{twinStarted} | {MarksOf(twinFolders[1])}");
    Check("... and with that copy's drive away and back", MarksOf(twinFolders[0]) == "mine at 1", $"{MarksOf(twinFolders[0])} | {MarksOf(twinFolders[1])}");

    // Jellyfin lists a new folder's files before it takes the old ones off its list: DogEar can look in between.
    var slowDirs = new[] { "Late", "Late, Part Two" }.Select(n => $"{Root}/Naomi Novik/{n}").ToArray();
    var slowFolders = slowDirs.Select(FolderAt).ToArray();
    var slowFiles = Enumerable.Range(1, 3).Select(n => UpPart(slowDirs[0], $"0{n}.mp3", 2_760_000 + n)).ToArray();
    var slowThere = new[] { UpPart(slowDirs[1], "03.mp3", 2_760_003) };
    folders.Add(slowFolders[0]);
    allItems.AddRange(slowFiles);
    index.Invalidate();
    await renames.MigrateAsync();
    store.AddBookmark(user.Id, slowFolders[0].Id, 2, Min(1), "in file 3", index.GetBook(slowFolders[0].Id)!.KeyAt(2)); // ! : just added
    folders.Add(slowFolders[1]);
    allItems.AddRange(slowThere);
    index.Invalidate();
    await renames.MigrateAsync();
    allItems.Remove(slowFiles[2]);
    index.Invalidate();
    await renames.MigrateAsync();
    Check("a file moved to a folder of its own, listed there before it is gone here: its bookmark goes along", MarksOf(slowFolders[0]).Length == 0 && MarksOf(slowFolders[1]) == "in file 3 at 1", $"{MarksOf(slowFolders[0])} | {MarksOf(slowFolders[1])}");
    // And moved back, by a tracker that found it at its first place: back is moved too, not a copy there all along.
    async Task SlowNow(RenameTracker tracker, params AudioBook[] files)
    {
        allItems.RemoveAll(i => slowFiles.Contains(i) || slowThere.Contains(i));
        allItems.AddRange(files);
        index.Invalidate();
        await tracker.MigrateAsync();
    }
    var slowTwo = UpPart(slowDirs[1], "09.mp3", 2_760_009); // the second folder stays a book
    allItems.Add(slowTwo);
    foreach (var b in slowFolders.SelectMany(f => store.GetBookmarks(user.Id, f.Id).Select(m => (f.Id, Mark: m.Id)))) { store.DeleteBookmark(user.Id, b.Id, b.Mark); }
    var slowTracker = Tracker();
    await SlowNow(slowTracker, slowFiles);
    store.AddBookmark(user.Id, slowFolders[0].Id, 2, Min(1), "in file 3", index.GetBook(slowFolders[0].Id)!.KeyAt(2)); // ! : just added
    await SlowNow(slowTracker, slowFiles[0], slowFiles[1], slowThere[0]);
    var slowOut = MarksOf(slowFolders[1]);
    await SlowNow(slowTracker, slowFiles);
    Check("... and moved back later: its bookmark comes back", slowOut == "in file 3 at 1" && MarksOf(slowFolders[0]) == "in file 3 at 3", $"{slowOut} | {MarksOf(slowFolders[0])}");
    folders.RemoveAll(slowFolders.Contains);
    allItems.RemoveAll(i => slowFiles.Contains(i) || slowThere.Contains(i) || i == slowTwo);

    // A server that has just started, DogEar not opened yet: it has looked at the library all the same when a file is moved.
    var startDirs = new[] { "Started", "Started, Part Two" }.Select(n => $"{Root}/Naomi Novik/{n}").ToArray();
    var startFolders = startDirs.Select(FolderAt).ToArray();
    var startFiles = new[] { UpPart(startDirs[0], "01.mp3", 2_770_001), UpPart(startDirs[0], "02.mp3", 2_770_002), UpPart(startDirs[1], "02.mp3", 2_770_002) };
    folders.AddRange(startFolders);
    allItems.AddRange(startFiles.Take(2));
    index.Invalidate();
    var startFirst = RenameTracker.FirstPassAfter;
    RenameTracker.FirstPassAfter = TimeSpan.Zero;
    var startGone = Guid.NewGuid();
    store.Set(user.Id, startGone, Min(2), false, FileKey.From(2_770_001, "/away/01.mp3")); // moves at the first pass
    store.AddBookmark(user.Id, startFolders[0].Id, 1, Min(1), "in file 2", FileKey.From(2_770_002, "02.mp3"));
    var startTracker = Tracker();
    await startTracker.StartAsync(default);
    for (var i = 0; i < 100 && store.Get(user.Id, startFiles[0].Id) is null; i++) { await Task.Delay(20); }
    await startTracker.StopAsync(default);
    RenameTracker.FirstPassAfter = startFirst;
    allItems.Remove(startFiles[1]);
    allItems.Add(startFiles[2]);
    index.Invalidate();
    await startTracker.MigrateAsync();
    Check("a file moved to a folder of its own soon after the server started: its bookmark goes along", MarksOf(startFolders[1]) == "in file 2 at 1", $"{MarksOf(startFolders[0])} | {MarksOf(startFolders[1])}");
    folders.RemoveAll(startFolders.Contains);
    allItems.RemoveAll(startFiles.Contains);

    // One file's tags changed so that it is as large as another of the book: not that one renumbered. The book renamed later.
    var evenedDirs = new[] { "Evened", "Evened (2015)" }.Select(n => $"{Root}/Naomi Novik/{n}").ToArray();
    var evenedFolders = evenedDirs.Select(FolderAt).ToArray();
    var evened = evenedDirs.Select(d => new[] { UpPart(d, "01.mp3", 2_780_010), UpPart(d, "02.mp3", 2_780_010) }).ToArray();
    evened[0][0].Size = 2_780_000;
    folders.Add(evenedFolders[0]);
    allItems.AddRange(evened[0]);
    index.Invalidate();
    await renames.MigrateAsync();
    store.SaveSettings(user.Id, evenedFolders[0].Id, 1.3, null, null, FileKey.From(2_780_000, "01.mp3"));
    evened[0][0].Size = 2_780_010;
    index.Invalidate();
    await renames.MigrateAsync();
    folders[folders.IndexOf(evenedFolders[0])] = evenedFolders[1];
    allItems.RemoveAll(evened[0].Contains);
    allItems.AddRange(evened[1]);
    index.Invalidate();
    await renames.MigrateAsync();
    Check("a file's tags changed to another one's size, the book renamed later: its speed goes along", store.GetSettings(user.Id, evenedFolders[1].Id).Book.Speed == 1.3, $"{store.GetSettings(user.Id, evenedFolders[1].Id).Book.Speed}");
    folders.Remove(evenedFolders[1]);
    allItems.RemoveAll(evened[1].Contains);


    // A book copied, and the tags of the first changed soon after: what is stored for it isn't the new copy's.
    var copiedDirs = new[] { "Copied", "Copied, the copy" }.Select(n => $"{Root}/Naomi Novik/{n}").ToArray();
    var copiedFolders = copiedDirs.Select(FolderAt).ToArray();
    var copiedFiles = copiedDirs.Select(d => Enumerable.Range(1, 3).Select(n => UpPart(d, $"0{n}.mp3", 2_750_000 + n)).ToArray()).ToArray();
    foreach (var i in new[] { 0, 1 })
    {
        folders.Add(copiedFolders[i]);
        allItems.AddRange(copiedFiles[i]);
        index.Invalidate();
        await renames.MigrateAsync();
        if (i > 0) { continue; }
        store.AddBookmark(user.Id, copiedFolders[0].Id, 1, Min(1), "mine", index.GetBook(copiedFolders[0].Id)!.KeyAt(1)); // ! : just added
        store.Set(user.Id, copiedFiles[0][1].Id, Min(4), false, FileKey.From(2_750_002, copiedFiles[0][1].Path));
    }

    foreach (var f in copiedFiles[0]) { f.Size += 100; }
    index.Invalidate();
    await renames.MigrateAsync();
    Check("a book copied, then its tags changed: its place and bookmark stay with it",
        MarksOf(copiedFolders[0]) == "mine at 2" && store.Get(user.Id, copiedFiles[0][1].Id)?.P == Min(4), $"{MarksOf(copiedFolders[0])} | {MarksOf(copiedFolders[1])} | {store.Get(user.Id, copiedFiles[0][1].Id)?.P}");

    // A file moved to the front of another book, both renumbered, DogEar looking in as Jellyfin has read only some of that
    // other book: neither book's place is lost.
    var joinRoot = Directory.CreateTempSubdirectory("abp-joined").FullName;
    libraryLocations.Add(joinRoot);
    var joinFolders = new[] { "From", "Into" }.Select(n => FolderAt(Path.Combine(joinRoot, "Naomi Novik", n))).ToArray();
    var joinFiles = joinFolders.Select(f => Enumerable.Range(1, 3).Select(n => UpPart(f.Path, $"0{n}.mp3", 0)).ToArray()).ToArray();
    void JoinOnDisk(params long[][] sizes)
    {
        foreach (var (folder, its) in joinFolders.Zip(sizes))
        {
            Directory.CreateDirectory(folder.Path);
            Directory.GetFiles(folder.Path).ToList().ForEach(File.Delete);
            FilesOnDisk(folder.Path, its);
        }
    }
    async Task JoinRead(params long[][] sizes)
    {
        foreach (var (files, its) in joinFiles.Zip(sizes))
        {
            allItems.RemoveAll(files.Contains);
            for (var i = 0; i < its.Length; i++) { (files[i].Size, files[i].RunTimeTicks) = (its[i], Min(its[i] % 10_000 % 97)); } // each sound a length of its own
            allItems.AddRange(files.Take(its.Length));
        }
        index.Invalidate();
        await renames.MigrateAsync();
    }
    folders.AddRange(joinFolders);
    long[][] joinBefore = { new long[] { 2_710_001, 2_710_002, 2_710_003 }, new long[] { 2_720_001, 2_720_002 } };
    long[][] joinAfter = { new long[] { 2_710_002, 2_710_003 }, new long[] { 2_710_001, 2_720_001, 2_720_002 } };
    string JoinPlaces() => string.Join(" | ", joinFiles.Select(PlacesIn));
    void JoinClear() // nothing heard in them, for DogEar or for Jellyfin
    {
        foreach (var f in joinFiles.SelectMany(b => b)) { userData.Remove((user.Id, f.Id)); }
        store.Remove(user.Id, joinFiles.SelectMany(b => b).Select(f => f.Id));
    }
    // Heard in the first of each, and later in the second of the first one too, stored before the others or after.
    async Task<string> Join(bool secondFirst)
    {
        JoinClear();
        JoinOnDisk(joinBefore);
        await JoinRead(joinBefore);
        foreach (var i in secondFirst ? new[] { 1, 0 } : new[] { 0, 1 })
        {
            store.Set(user.Id, joinFiles[0][i].Id, Min(4 - i), false, FileKey.From(2_710_001 + i, joinFiles[0][i].Path));
        }

        store.Set(user.Id, joinFiles[1][0].Id, Min(5), false, FileKey.From(2_720_001, joinFiles[1][0].Path));
        JoinOnDisk(joinAfter);
        await JoinRead(joinAfter[0], new long[] { 2_710_001, 2_720_002, 2_720_002 });
        await JoinRead(joinAfter);
        return JoinPlaces();
    }
    var joined = new[] { await Join(false), await Join(true) };
    Check("a file moved to the front of another book, which Jellyfin is still reading: no place is lost", joined.All(j => j == "3 - - | 4 5 -"), string.Join(" / ", joined));

    // A file moved to a folder of its own, as another copy of its book is renumbered, which Jellyfin has yet to read: by
    // its list that copy still has a file of the same name and size, the only one until the new folder is listed too.
    var (goneItem, goneFolder) = (Guid.NewGuid(), FolderAt($"{Root}/Naomi Novik/Moved"));
    var goneThere = UpPart(goneFolder.Path, "02.mp3", 2_710_002);
    JoinClear();
    JoinOnDisk(joinBefore);
    await JoinRead(joinBefore);
    store.Set(user.Id, goneItem, Min(6), false, FileKey.From(2_710_002, "/away/02.mp3"));
    JoinOnDisk(joinAfter);
    await JoinRead(joinBefore);
    folders.Add(goneFolder);
    allItems.Add(goneThere);
    await JoinRead(joinAfter);
    Check("a file moved while another copy of its book is renumbered: its place goes along, not to that copy", store.Get(user.Id, goneThere.Id)?.P == Min(6) && JoinPlaces() == "- - - | - - -", $"{store.Get(user.Id, goneThere.Id)?.P / Min(1)} | {JoinPlaces()}");
    folders.Remove(goneFolder);
    allItems.Remove(goneThere);


    // The same with that copy read by now, and a third there as it was: the file moved can't be told from that one yet, and
    // the renumbered copy's old number says nothing.
    var thirdFolder = FolderAt($"{Root}/Naomi Novik/Third copy");
    var thirdFile = UpPart(thirdFolder.Path, "02.mp3", 2_710_002);
    store.Remove(user.Id, new[] { goneThere.Id });
    JoinOnDisk(joinBefore);
    folders.Add(thirdFolder);
    allItems.Add(thirdFile);
    await JoinRead(joinBefore);
    store.Set(user.Id, goneItem, Min(6), false, FileKey.From(2_710_002, "/away/02.mp3"));
    folders.Add(goneFolder);
    allItems.Add(goneThere);
    JoinOnDisk(joinAfter);
    await JoinRead(joinAfter);
    var goneYet = JoinPlaces();
    JoinOnDisk(joinBefore); // 01.mp3 from another book again: not a file of its book renumbered, but of another length
    await JoinRead(joinBefore);
    var goneStill = JoinPlaces();
    JoinOnDisk(joinAfter);
    await JoinRead(joinAfter);
    folders.Remove(thirdFolder);
    allItems.Remove(thirdFile);
    await JoinRead(joinAfter);
    Check("... that copy read again, a third one as it was: its place waits until it can be told", goneYet == "- - - | - - -" && goneStill == goneYet && store.Get(user.Id, goneThere.Id)?.P == Min(6), $"{goneYet} / {goneStill} | {store.Get(user.Id, goneThere.Id)?.P / Min(1)}");
    folders.Remove(goneFolder);
    allItems.Remove(goneThere);

    // A book gone, its files in two others now, one of which Jellyfin is still reading: its bookmarks wait together.
    var (splitBook, oneFolder) = (Guid.NewGuid(), FolderAt($"{Root}/Naomi Novik/First of two"));
    var oneFile = UpPart(oneFolder.Path, "01.mp3", 2_730_001);
    folders.Add(oneFolder);
    allItems.Add(oneFile);
    JoinOnDisk(joinBefore);
    await JoinRead(joinBefore);
    store.AddBookmark(user.Id, splitBook, 0, Min(1), "first", FileKey.From(2_730_001, "01.mp3"));
    store.AddBookmark(user.Id, splitBook, 1, Min(1), "second", FileKey.From(2_720_002, "02.mp3"));
    JoinOnDisk(joinAfter);
    await JoinRead(joinBefore);
    var splitWaits = store.GetBookmarks(user.Id, splitBook).Count;
    await JoinRead(joinAfter);
    Check("a book split over two others, one of them still being read: each bookmark goes to its own file", splitWaits == 2 && MarksOf(joinFolders[1]) == "second at 3", $"{splitWaits} | {MarksOf(joinFolders[1])}");
    folders.Remove(oneFolder);
    allItems.Remove(oneFile);


    // Half a book of files as long as each other moved out, the rest renumbered, one of them still to be read.
    var evenDirs = new[] { "Even parts", "Even parts, One" }.Select(n => Directory.CreateDirectory(Path.Combine(joinRoot, "Naomi Novik", n)).FullName).ToArray();
    var evenFolders = evenDirs.Select(FolderAt).ToArray();
    var evenFiles = Enumerable.Range(1, 4).Select(n => UpPart(evenDirs[0], $"0{n}.mp3", 2_740_000 + n)).ToArray();
    var evenMoved = Enumerable.Range(1, 2).Select(n => UpPart(evenDirs[1], $"0{n}.mp3", 2_740_000 + n)).ToArray();
    folders.AddRange(evenFolders);
    allItems.AddRange(evenFiles);
    index.Invalidate();
    await renames.MigrateAsync();
    store.Set(user.Id, evenFiles[0].Id, Min(4), false, FileKey.From(2_740_001, "01.mp3"));
    store.AddBookmark(user.Id, evenFolders[0].Id, 0, Min(1), "in file 1", index.GetBook(evenFolders[0].Id)!.KeyAt(0)); // ! : just added
    FilesOnDisk(evenDirs[0], 2_740_003, 2_740_004);
    FilesOnDisk(evenDirs[1], 2_740_001, 2_740_002);
    allItems.RemoveAll(i => i == evenFiles[2] || i == evenFiles[3]);
    allItems.AddRange(evenMoved);
    foreach (var i in new[] { 0, 1 })
    {
        evenFiles[i].Size = 2_740_003 + i;
        index.Invalidate();
        await renames.MigrateAsync();
    }

    Check("half a book moved out, the rest renumbered and read one by one: its place and bookmark go along",
        PlacesIn(evenFiles) == "- - - -" && PlacesIn(evenMoved) == "4 -" && MarksOf(evenFolders[1]) == "in file 1 at 1", $"{PlacesIn(evenFiles)} | {PlacesIn(evenMoved)} | {MarksOf(evenFolders[0])} | {MarksOf(evenFolders[1])}");
    folders.RemoveAll(evenFolders.Contains);
    allItems.RemoveAll(i => evenFiles.Contains(i) || evenMoved.Contains(i));

    folders.RemoveAll(f => copiedFolders.Contains(f) || joinFolders.Contains(f));
    allItems.RemoveAll(i => copiedFiles.Concat(joinFiles).Any(b => b.Contains(i)));
    libraryLocations.Remove(joinRoot);
    Directory.Delete(joinRoot, true);

    folders.RemoveAll(f => headFolders.Contains(f) || twinFolders.Contains(f));
    allItems.RemoveAll(i => headFiles.Contains(i) || headMoved.Contains(i) || twin.Contains(i) || twinOther.Contains(i));

    folders.RemoveAll(halfFolders.Contains);
    allItems.RemoveAll(i => halfFiles.Contains(i) || halfMoved.Contains(i) || halfCopy.Contains(i));
    index.Invalidate();
}

// A book's folder made a series folder, its file moved into a folder in it: the edits follow.
var nestRoot = Directory.CreateTempSubdirectory("abp-nested").FullName;
var nestOld = Path.Combine(nestRoot, "Author", "Mistborn");
var nestFile = Path.Combine(nestOld, "1 - The Final Empire", "book.m4b");
Directory.CreateDirectory(Path.GetDirectoryName(nestFile)!); // ! : a file's path always has a folder
File.WriteAllBytes(nestFile, new byte[2_330]);
var nestItem = FileItem(nestFile, 600);
nestItem.Size = 2_330;
var nestItems = new List<BaseItem> { nestItem };
Guid? nestUnread = null; // an item Jellyfin can't read
var nestLibrary = Fake<ILibraryManager>.Create((m, a) => m.Name switch
{
    "GetVirtualFolders" => new List<VirtualFolderInfo> { new() { Name = "Nested", ItemId = Guid.NewGuid().ToString("N"), CollectionType = CollectionTypeOptions.books, Locations = new[] { nestRoot } } },
    "GetItemList" when a!.Length == 1 && a[0] is InternalItemsQuery q => nestItems.Where(i => i is Folder == q.IncludeItemTypes.Contains(BaseItemKind.Folder)).ToList(),
    "GetItemById" when a!.Length == 1 && a[0] is Guid g => g == nestUnread ? throw new InvalidOperationException("database is locked") : nestItems.FirstOrDefault(i => i.Id == g),
    _ when m.Name.StartsWith("add_") || m.Name.StartsWith("remove_") => null, // the library's own events stay the main fake's
    _ => Common(m, a)
});
using (var nestIndex = new BookIndex(nestLibrary, overrides, NullLogger<BookIndex>.Instance))
{
    overrides.Set(nestOld, new BookOverride { Title = "The Final Empire, edited", FirstFileSize = 2_330, FirstFileName = "book.m4b" });
    var nestRenames = new RenameTracker(nestIndex, svc, store, overrides, nestLibrary, users, userDataMgr, Fakes.ReadyHost(), NullLogger<RenameTracker>.Instance);
    await nestRenames.MigrateAsync();
    var nestKeys = nestIndex.GetBooks().Select(b => b.Key).ToList();
    Check("a book's file moved into a folder in its old one: its edits follow", nestKeys is [var nestKey] && nestKey != nestOld && overrides.Get(nestKey)?.Title == "The Final Empire, edited", string.Join(",", nestKeys));
    nestKeys.Append(nestOld).ToList().ForEach(k => overrides.Set(k, new BookOverride()));

    // A book's files moved elsewhere, its old folder left behind with a cover in it: Jellyfin still has the folder's item.
    // And a copy of a book whose drive is away, its folder's item kept too: another copy, in the library, takes nothing.
    var coverFolder = FolderAt(Path.Combine(nestRoot, "Author", "Left cover"));
    var coverNew = FolderAt(Path.Combine(nestRoot, "Author", "Covered"));
    var awayFolder = FolderAt(Path.Combine(nestRoot + "-unplugged", "Author", "Two copies"));
    var copyFolder = FolderAt(Path.Combine(nestRoot, "Author", "Two copies"));
    Directory.CreateDirectory(coverFolder.Path);
    File.WriteAllBytes(Path.Combine(coverFolder.Path, "cover.jpg"), new byte[10]);
    nestItems.AddRange(new[] { coverFolder, coverNew, awayFolder, copyFolder });

    // Files that are links, left out of the library in the settings, with another copy in it; and one Jellyfin has no size of.
    var linkFolder = FolderAt(Path.Combine(nestRoot, "Author", "Linked"));
    var linkCopy = FolderAt(Path.Combine(nestRoot, "Author", "Linked copy"));
    var unreadFolder = FolderAt(Path.Combine(nestRoot, "Author", "Linked, unread"));
    foreach (var part in new[] { 1, 2 })
    {
        var linkedTo = Path.Combine(nestRoot, $"linked to {part}.bin");
        using (var f = File.Create(linkedTo)) { f.SetLength(2_350_000 + part); }
        foreach (var of in new[] { linkFolder, unreadFolder })
        {
            File.CreateSymbolicLink(Path.Combine(Directory.CreateDirectory(of.Path).FullName, $"Part {part}.mp3"), linkedTo);
        }
    }

    var unreadPart = UpPart(unreadFolder.Path, "Part 1.mp3", 0);
    unreadPart.Size = null;
    nestItems.AddRange(new BaseItem[] { linkFolder, linkCopy, unreadFolder, unreadPart });
    foreach (var (at, from, size) in new[] { (coverNew, coverFolder, 2_310_001), (copyFolder, awayFolder, 2_340_001), (linkCopy, linkFolder, 2_350_001) })
    {
        nestItems.AddRange(new[] { UpPart(at.Path, "Part 1.mp3", size), UpPart(at.Path, "Part 2.mp3", size + 1) });
        store.AddBookmark(user.Id, from.Id, 1, TimeSpan.FromMinutes(4).Ticks, "moved", FileKey.From(size + 1, "Part 2.mp3"));
        store.SaveSettings(user.Id, from.Id, 1.3, null, null, FileKey.From(size, "Part 1.mp3"));
    }

    string NestStored(Folder of) => $"{store.GetBookmarks(user.Id, of.Id).Count} {store.GetSettings(user.Id, of.Id).Book.Speed}";
    nestIndex.Invalidate();
    nestUnread = coverFolder.Id;
    var readFailedAt = "";
    try { await nestRenames.MigrateAsync(); }
    catch (InvalidOperationException ex) { readFailedAt = ex.Message; }

    nestUnread = null;
    Check("a renamed book, Jellyfin's database busy as its old item is asked for: the pass goes on", readFailedAt.Length == 0 && NestStored(coverNew) == "0 ", $"{readFailedAt} {NestStored(coverNew)}");
    await nestRenames.MigrateAsync();
    Check("a book's files moved, its old folder left behind with a cover: its bookmarks and speed follow", NestStored(coverNew) == "1 1.3" && store.GetBookmarks(user.Id, coverNew.Id)[0].FileIndex == 1, NestStored(coverNew));
    Check("a book whose drive is away: another copy of it doesn't take its bookmarks and speed", NestStored(awayFolder) == "1 1.3" && NestStored(copyFolder) == "0 ", $"{NestStored(awayFolder)} | {NestStored(copyFolder)}");
    Check("a book of links still at its old path: another copy of it doesn't take its bookmarks and speed", NestStored(linkFolder) == "1 1.3" && NestStored(linkCopy) == "0 ", $"{NestStored(linkFolder)} | {NestStored(linkCopy)}");
    Check("a link Jellyfin has no size of yet: the size of the file it leads to", nestIndex.GetBook(unreadFolder.Id)?.KeyAt(0)?.Size == 2_350_001, $"{nestIndex.GetBook(unreadFolder.Id)?.KeyAt(0)?.Size}");
}

Directory.Delete(nestRoot, true);

// A book of three discs, each with a 01.mp3, its files changed in steps, the last with its folder renamed: what is stored
// for disc 1's file stays with it, found by its size, or by its item in Jellyfin when its tags changed.
foreach (var (what, wanted, dsSteps) in new (string, string, Func<BaseItem[], IEnumerable<BaseItem>>[])[]
{
    ("its tags changed", "0", new Func<BaseItem[], IEnumerable<BaseItem>>[] { f => Resized(f, 2_401_010, 2_401_020, 2_401_030), f => f }),
    ("disc 1 gone for a while", "0", new Func<BaseItem[], IEnumerable<BaseItem>>[] { f => f.Skip(1), f => f.Take(1) }),
    ("disc 1 gone for a while, back with other tags", "0", new Func<BaseItem[], IEnumerable<BaseItem>>[] { f => f.Skip(1), f => Resized(f, 2_401_010, 2_400_020, 2_400_030), f => f }),
    ("renumbered, an intro now disc 1's", "1", new Func<BaseItem[], IEnumerable<BaseItem>>[] { f => Resized(f, 2_390_000, 2_400_010, 2_400_020), f => f })
})
{
    var dsDirs = new[] { "", " (2016)" }.Select(d => $"{Root}/Naomi Novik/Discs, {what}{d}").ToArray();
    var dsFolders = dsDirs.Select(FolderAt).ToArray();
    var dsFiles = Enumerable.Range(1, 3).Select(n => (BaseItem)UpPart(dsDirs[0], $"Disc {n}/01.mp3", 2_400_000 + (n * 10))).ToArray();
    await DiscsNow(dsFolders[0], dsFiles);
    var dsKey = FileKey.From(dsFiles[0].Size, dsFiles[0].Path);
    store.AddBookmark(user.Id, dsFolders[0].Id, 0, TimeSpan.FromMinutes(3).Ticks, "disc 1", dsKey);
    store.SaveSettings(user.Id, dsFolders[0].Id, 1.8, null, null, dsKey);
    overrides.Set(dsDirs[0], new BookOverride { Title = "Edited", FirstFileSize = dsKey!.Size, FirstFileName = dsKey.Name }); // ! : it has a size
    foreach (var step in dsSteps.SkipLast(1))
    {
        await DiscsNow(dsFolders[0], step(dsFiles).ToArray());
    }

    await DiscsNow(dsFolders[1], dsSteps[^1](dsFiles).Select(f => (BaseItem)UpPart(dsDirs[1], f.Path[(dsDirs[0].Length + 1)..], f.Size!.Value)).ToArray()); // ! : as made above
    var dsNow = $"{store.GetBookmarks(user.Id, dsFolders[1].Id).FirstOrDefault()?.FileIndex} {store.GetSettings(user.Id, dsFolders[1].Id).Book.Speed} {overrides.Get(dsDirs[1])?.Title}";
    Check($"a book with a 01.mp3 on each disc, {what}, then renamed: its bookmark, speed and edits stay with its own file", dsNow == wanted + " 1.8 Edited", dsNow);
    store.GetBookmarks(user.Id, dsFolders[1].Id).ToList().ForEach(b => store.DeleteBookmark(user.Id, dsFolders[1].Id, b.Id)); // the next one has most of its sizes, and is this book renamed
}

static IEnumerable<BaseItem> Resized(BaseItem[] discs, params long[] sizes)
{
    for (var i = 0; i < discs.Length; i++)
    {
        discs[i].Size = sizes[i];
    }

    return discs;
}

// The library has this folder with these files, of the discs' books only them, and the pass after the rebuild is made.
async Task DiscsNow(Folder folder, params BaseItem[] files)
{
    folders.RemoveAll(f => f.Path.StartsWith($"{Root}/Naomi Novik/Discs, ", StringComparison.Ordinal) || f == folder);
    allItems.RemoveAll(i => i.Path.StartsWith($"{Root}/Naomi Novik/Discs, ", StringComparison.Ordinal) || i.Path.StartsWith(folder.Path + "/", StringComparison.Ordinal));
    if (files.Length > 0)
    {
        folders.Add(folder);
        allItems.AddRange(files);
    }

    index.Invalidate();
    await renames.MigrateAsync();
}
index.Invalidate();

// The library renamed in Jellyfin: a new library to it, with a new id, its books' items as they were.
var idBefore = listedLibId;
collection.Id = listedLibId = Guid.NewGuid();
Raise("ItemRemoved", new ItemChangeEventArgs { Item = new CollectionFolder { Id = idBefore, Path = "/config/root/default/Audiobooks" } });
BookIndex.MinRebuildInterval = TimeSpan.FromMilliseconds(50);
await Task.Delay(200); // past the interval: the next read rebuilds, if it is told to
SpinWait.SpinUntil(() => index.GetBooks().All(b => b.LibraryIds[0] == listedLibId), 2000);
BookIndex.MinRebuildInterval = rebuildInterval;
var listedUnder = index.GetBooks().Select(b => b.LibraryIds[0]).Distinct().ToList();
Check("the library renamed in Jellyfin: its books are listed under its new id", listedUnder is [var under] && under == listedLibId, $"{string.Join(",", listedUnder)}");
collection.Id = listedLibId = idBefore;
allItems.RemoveAll(i => i == silver || upMoved.Contains(i));
folders.Remove(upNewFolder);
overrides.Set(upNewDir, new BookOverride());
index.Invalidate();
index.GetBooks();

// ---------- a Stop in a file shorter than the 30 s a Stop near a file's end counts as its end (release review before
// 0.10.0.0, final round): only near its own end, not anywhere in it
var shortPath = $"{Root}/Ted Chiang/Exhalation";
var shortParts = new[] { Ab($"{shortPath}/01 Dedication.mp3", 0, name: "Dedication"), Ab($"{shortPath}/02 The Merchant.mp3", 30, name: "The Merchant"), Ab($"{shortPath}/03 Afterword.mp3", 0, name: "Afterword") };
shortParts[0].RunTimeTicks = TimeSpan.FromSeconds(20).Ticks;
shortParts[2].RunTimeTicks = TimeSpan.FromSeconds(200).Ticks; // a 3:00 VBR file Jellyfin measured 20 s too long
shortParts[0].Size = 330_001; shortParts[1].Size = 30_000_002; shortParts[2].Size = 3_000_003;
folders.Add(new Folder { Id = Guid.NewGuid(), Path = shortPath, Name = "Exhalation" });
allItems.AddRange(shortParts);
index.Invalidate();
Raise("PlaybackStopped", StopOf(shortParts[0], 2, null));
await Task.Delay(20);
var shortAt = store.Get(user.Id, shortParts[0].Id);
Check("a Stop 2 s into a 20 s file: not finished, its place kept there", shortAt is { F: false } && shortAt.P == TimeSpan.FromSeconds(2).Ticks, $"{shortAt?.F} {shortAt?.P}");
Raise("PlaybackStopped", StopOf(shortParts[0], 12, null));
await Task.Delay(20);
Check("...a Stop 12 s into it, in its second half: not finished, its place kept there", store.Get(user.Id, shortParts[0].Id) is { F: false } later && later.P == TimeSpan.FromSeconds(12).Ticks, store.Get(user.Id, shortParts[0].Id)?.F.ToString());
Raise("PlaybackStopped", StopOf(shortParts[0], 19, null));
await Task.Delay(20);
Check("...a Stop 1 s short of its end: finished", store.Get(user.Id, shortParts[0].Id) is { F: true }, store.Get(user.Id, shortParts[0].Id)?.F.ToString());
Raise("PlaybackStopped", StopOf(shortParts[2], 175, null));
await Task.Delay(20);
Check("...a 3:20 file (VBR, measured long) stopped 25 s short of its length: still its end, finished (the 30 s a Stop allows)", store.Get(user.Id, shortParts[2].Id) is { F: true }, store.Get(user.Id, shortParts[2].Id)?.F.ToString());

// ---------- a second audio file in a one-file book's folder: the folder becomes the book, its bookmarks and settings follow,
// its tags changed at the same time
var soloPath = $"{Root}/Ursula K. Le Guin/The Dispossessed";
var solo1 = Ab($"{soloPath}/The Dispossessed.m4b", 600, mixed: false, name: "The Dispossessed"); solo1.Size = 66_000_001;
allItems.Add(solo1);
index.Invalidate();
var soloBook = index.FindByAnyId(solo1.Id)!;
store.AddBookmark(user.Id, soloBook.Id, 0, TimeSpan.FromMinutes(42).Ticks, "Shevek's wall", soloBook.KeyAt(0));
store.AddBookmark(user.Id, soloBook.Id, 0, TimeSpan.FromMinutes(43).Ticks, "no file key");
store.SaveSettings(user.Id, soloBook.Id, 1.4, null, true, soloBook.KeyAt(0));
await renames.MigrateAsync();
solo1.Size += 1000;
var soloFolder = new Folder { Id = Guid.NewGuid(), Path = soloPath, Name = "The Dispossessed" };
var solo2 = Ab($"{soloPath}/Bonus Interview.mp3", 20, mixed: true, name: "Bonus Interview"); solo2.Size = 66_000_002;
folders.Add(soloFolder); allItems.Add(solo2);
foreach (var f in new[] { solo1, solo2 }) { f.IsInMixedFolder = true; }
index.Invalidate();
var soloNow = index.FindByAnyId(solo1.Id)!;
await renames.MigrateAsync();
var soloMarks = store.GetBookmarks(user.Id, soloNow.Id);
Check("one-file book became a folder: a new book id", soloNow.Id != soloBook.Id && soloNow.Files.Count == 2, $"{soloNow.Id == soloBook.Id} {soloNow.Files.Count}");
Check("...its bookmarks follow, one without a file key too", soloMarks.Count == 2 && soloMarks.Any(b => b.Note == "Shevek's wall" && b.FileIndex == soloNow.IndexOf(solo1.Id)) && store.GetBookmarks(user.Id, soloBook.Id).Count == 0, string.Join(",", soloMarks.Select(b => b.Note + "@" + b.FileIndex)));
Check("...the one without a file key into the same file, not the folder's first file", soloNow.IndexOf(solo1.Id) != 0 && soloMarks.Single(b => b.Note == "no file key").FileIndex == soloNow.IndexOf(solo1.Id), string.Join(",", soloMarks.Select(b => b.Note + "@" + b.FileIndex)));
Check("...and its speed and voice boost", store.GetSettings(user.Id, soloNow.Id).Book is { Speed: 1.4, Boost: true });

// ---------- Jellyfin's 5-minute rules don't decide where the listener is
var parts = Enumerable.Range(1, 3).Select(n => { var x = Ab($"{Root}/Becky Chambers/Record of a Spaceborn Few/0{n} Part {n}.mp3", 30, name: "Part " + n); x.Size = 44_000_000 + n; return x; }).ToList();
var longOne = Ab($"{Root}/Neal Stephenson/Anathem/Anathem.m4b", 960, mixed: false, name: "Anathem"); longOne.Size = 88_000_001;
folders.Add(new Folder { Id = Guid.NewGuid(), Path = $"{Root}/Becky Chambers/Record of a Spaceborn Few", Name = "Record of a Spaceborn Few" });
allItems.AddRange(parts); allItems.Add(longOne);
index.Invalidate();
var spaceborn = index.FindByAnyId(parts[0].Id)!;
var anathem = index.FindByAnyId(longOne.Id)!;
Raise("PlaybackStopped", Stop(parts[0], 30, completed: true));
await Task.Delay(20);
Raise("PlaybackStopped", Stop(parts[1], 27, completed: true)); // 3 minutes left: Jellyfin calls it complete
rp = svc.GetResume(spaceborn, user);
Check("stop in a file's last 5 minutes: resumes there, not at the next file", rp.FileIndex == 1 && rp.PositionTicks == TimeSpan.FromMinutes(27).Ticks && !store.Get(user.Id, parts[1].Id)!.F, $"{rp.FileIndex} {rp.PositionTicks}");
Raise("PlaybackStopped", Stop(longOne, 956, completed: true)); // 15:56 of 16 h
rp = svc.GetResume(anathem, user);
var anathemPlan = svc.BuildPlan(anathem, user, null, null, false);
Check("stop in a single-file book's last 5 minutes: not finished, Resume goes back there", !rp.IsFinished && anathemPlan.StartPositionTicks > TimeSpan.FromMinutes(950).Ticks, $"{rp.IsFinished} {anathemPlan.StartPositionTicks}");
Raise("PlaybackStopped", Stop(longOne, null, completed: true));
Check("a stop with no position: Jellyfin's word for it", svc.GetResume(anathem, user).IsFinished);
Raise("PlaybackStopped", Stop(longOne, 959.8, completed: false));
Check("a stop in the last 30 s is the end", store.Get(user.Id, longOne.Id)!.F);

// a file Jellyfin measured too long ends short of it: finished once the next file starts right after
Raise("PlaybackStopped", Stop(parts[1], 28.5, completed: true));
var bigPlan = new PlayPlanDto { ItemIds = Enumerable.Range(0, 1200).Select(_ => Guid.NewGuid()).ToArray(), StartIndex = 0 };
svc.RecordIntent(user.Id, bigPlan);
Check("a plan of 1,200 files: the start of its first is still the plugin's own", svc.ConsumeIntent(user.Id, bigPlan.ItemIds[0], true));
svc.RecordIntent(user.Id, svc.BuildPlan(spaceborn, user, 2, null, false));
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = parts[2], Users = new List<User> { user }, PlaybackPositionTicks = 0, Session = session });
await Task.Delay(100);
Check("next file started right after a complete stop: that file finished", store.Get(user.Id, parts[1].Id)!.F);

// paused in a file's last minutes: Jellyfin's progress reports mark it played and move its date; the plugin's record stands
await Task.Delay(20);
Raise("PlaybackProgress", Prog(parts[2], 27));
userData[(user.Id, parts[2].Id)] = new UserItemData { Key = parts[2].Id.ToString("N"), Played = true, PlaybackPositionTicks = 0, LastPlayedDate = DateTime.UtcNow.AddMinutes(5) };
void Saved(BaseItem item, UserDataSaveReason reason) => Raise("UserDataSaved", new UserDataSaveEventArgs { UserId = user.Id, Item = item, UserData = userData[(user.Id, item.Id)], SaveReason = reason });
Saved(parts[2], UserDataSaveReason.PlaybackProgress);
rp = svc.GetResume(spaceborn, user);
Check("Jellyfin's played flag from its own rules: the plugin's position stands", !rp.IsFinished && rp.FileIndex == 2 && rp.PositionTicks == TimeSpan.FromMinutes(27).Ticks, $"{rp.IsFinished} {rp.FileIndex} {rp.PositionTicks}");
Saved(parts[2], UserDataSaveReason.TogglePlayed);
Check("an explicit mark played in Jellyfin: the plugin follows", store.Get(user.Id, parts[2].Id) is { F: true } && svc.GetResume(spaceborn, user).IsFinished);
userData[(user.Id, parts[2].Id)] = new UserItemData { Key = parts[2].Id.ToString("N"), Played = false };
Saved(parts[2], UserDataSaveReason.TogglePlayed);
Check("an explicit mark unplayed in Jellyfin: the plugin follows", store.Get(user.Id, parts[2].Id) is null && !svc.GetResume(spaceborn, user).IsFinished);

// the book's last file, measured too long (VBR), has no next file to show it ended: a complete stop near its end is the end
Raise("PlaybackProgress", Prog(parts[2], 26.9)); // playing again: a Stop at the last report's place would leave the mark
Raise("PlaybackStopped", Stop(parts[2], 27, completed: true));
Check("last file: a complete stop 3 minutes before its end is not the end", store.Get(user.Id, parts[2].Id) is { F: false });
Raise("PlaybackStopped", Stop(parts[2], 28.5, completed: true));
Check("last file: a complete stop in its last 2 minutes is the end", store.Get(user.Id, parts[2].Id) is { F: true } && svc.GetResume(spaceborn, user).IsFinished);

// the next file's start handled before the complete stop of the file before it (a transcoded play's stop waits for its
// transcode to end, 1.5 s or more; seen live 20 Dec): that file is finished all the same
// (dogear-bug-finish-previous-late-stop)
svc.ResetProgress(spaceborn, user);
svc.RecordIntent(user.Id, svc.BuildPlan(spaceborn, user, 1, null, false));
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = parts[1], Users = new List<User> { user }, PlaybackPositionTicks = 0, Session = session });
await Task.Delay(100);
Raise("PlaybackStopped", Stop(parts[0], 28.5, completed: true));
rp = svc.GetResume(spaceborn, user);
Check("next file started before the complete stop of the file before it: that file finished, the place stays in the next",
    store.Get(user.Id, parts[0].Id) is { F: true } && rp.FileIndex == 1 && !rp.IsFinished, $"{store.Get(user.Id, parts[0].Id)?.F} {rp.FileIndex} {rp.IsFinished}");

// Jellyfin's kill of a transcode before the Stop can wait 5 s for ffmpeg to quit (TranscodingJob.cs 12.4 line 315), then
// 1.5 s and up to 9 retries of 0.5 s to delete its files (TranscodeManager.cs lines 240, 249-275): 11 s and more. A start
// is kept for a late Stop longer than that.
var startsKept = Inside<ExpiringCache<(Guid, string, Guid), bool>>(monitor, "_starts").Lifetime;
Check("a start is kept for a late Stop longer than Jellyfin's longest wait to kill a transcode (11 s)",
    startsKept > TimeSpan.FromSeconds(11), startsKept.ToString());

// The same complete stop handled at the same moment as the next file's start: that file is finished all the same.
var lostFinish = await LostAtOnce(
    () =>
    {
        svc.ResetProgress(spaceborn, user);
        ResetLateStop();
        svc.RecordIntent(user.Id, svc.BuildPlan(spaceborn, user, 1, null, false));
    },
    () => new PlaybackStartEventArgs { Item = parts[1], Users = new List<User> { user }, PlaybackPositionTicks = 0, Session = session },
    () => Stop(parts[0], 28.5, completed: true),
    () => store.Get(user.Id, parts[0].Id) is { F: true });
Check("a complete stop handled at the same moment as the next file's start: that file finished", lostFinish == 0, $"{lostFinish} of 300");

// The next file's start, handled after the stop as usual, then the listener back in the file before it within the
// window: a complete stop there is that file's place, not its end.
svc.ResetProgress(spaceborn, user);
ResetLateStop();
Raise("PlaybackStopped", Stop(parts[0], 28.5, completed: true));
svc.RecordIntent(user.Id, svc.BuildPlan(spaceborn, user, 1, null, false));
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = parts[1], Users = new List<User> { user }, PlaybackPositionTicks = 0, Session = session });
var finishedInOrder = store.Get(user.Id, parts[0].Id) is { F: true };
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = parts[0], Users = new List<User> { user }, PlaybackPositionTicks = TimeSpan.FromMinutes(28.55).Ticks, Session = session });
Raise("PlaybackStopped", Stop(parts[0], 28.6, completed: true));
rp = svc.GetResume(spaceborn, user);
Check("back in a finished file right after the next file started: a complete stop there is the place",
    finishedInOrder && store.Get(user.Id, parts[0].Id) is { F: false } backIn && backIn.P == TimeSpan.FromMinutes(28.6).Ticks && rp.FileIndex == 0,
    $"{finishedInOrder} {store.Get(user.Id, parts[0].Id)?.F} {store.Get(user.Id, parts[0].Id)?.P} {rp.FileIndex}");

// The queue moves on to the next file on one device while the same user starts the file before it on another: the
// first device's late complete stop still finishes that file, and the other device's start doesn't undo it.
svc.ResetProgress(spaceborn, user);
ResetLateStop();
svc.RecordIntent(user.Id, svc.BuildPlan(spaceborn, user, 1, null, false));
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = parts[1], Users = new List<User> { user }, PlaybackPositionTicks = 0, Session = session });
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = parts[0], Users = new List<User> { user }, PlaybackPositionTicks = TimeSpan.FromMinutes(28.55).Ticks, Session = phone });
Raise("PlaybackStopped", Stop(parts[0], 28.5, completed: true));
Check("the next file started on one device, the file before it on another: the first device's late complete stop finishes it",
    store.Get(user.Id, parts[0].Id) is { F: true }, $"{store.Get(user.Id, parts[0].Id)?.F} {store.Get(user.Id, parts[0].Id)?.P}");

// The other way round: a complete stop on one device, then the same user starts the next file on another. The first
// device's queue never moved on, so that file isn't finished (dogear-bug-complete-stop-other-device-finishes).
svc.ResetProgress(spaceborn, user);
ResetLateStop();
Raise("PlaybackStopped", Stop(parts[0], 28.5, completed: true));
svc.RecordIntent(user.Id, svc.BuildPlan(spaceborn, user, 1, null, false));
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = parts[1], Users = new List<User> { user }, PlaybackPositionTicks = 0, Session = phone });
Check("a complete stop on one device, the next file started on another: that file isn't finished",
    store.Get(user.Id, parts[0].Id) is { F: false } otherDevice && otherDevice.P == TimeSpan.FromMinutes(28.5).Ticks,
    $"{store.Get(user.Id, parts[0].Id)?.F} {store.Get(user.Id, parts[0].Id)?.P}");
ResetLateStop();

// ---------- end credits skipped: the player ends the book where they start; Jellyfin's reports after that don't reopen it
var ecFile = Ab($"{Root}/Mary Doria Russell/The Sparrow/The Sparrow.m4b", 60, mixed: false, name: "The Sparrow");
ecFile.Size = 66_000_001;
chapters[ecFile.Id] = new[] { (0, "Opening Credits"), (1, "Chapter 1"), (30, "Chapter 2"), (57, "End Credits") }
    .Select(c => new ChapterInfo { StartPositionTicks = TimeSpan.FromMinutes(c.Item1).Ticks, Name = c.Item2 }).ToList();
allItems.Add(ecFile);
index.Invalidate();
var ecBook = index.FindByAnyId(ecFile.Id)!;
double SecMin(double seconds) => seconds / 60; // seconds, in minutes
var finishWindow = svc.JustFinishedLifetime;
svc.JustFinishedLifetime = TimeSpan.FromSeconds(30);
Check("end credits: the book ends where they start while credits are skipped", svc.SkippedCreditsStart(ecBook) == TimeSpan.FromMinutes(57).Ticks, svc.SkippedCreditsStart(ecBook)?.ToString());
Raise("PlaybackProgress", Prog(ecFile, 40));
await Task.Delay(20);
// The player at the end credits' start (half a second short): Finished, then Jellyfin's last progress report and its stop.
svc.MarkFinished(ecBook, user);
Raise("PlaybackProgress", Prog(ecFile, 57 - SecMin(0.4)));
Raise("PlaybackStopped", Stop(ecFile, 57 + SecMin(0.2)));
rp = svc.GetResume(ecBook, user);
Check("end credits skipped: Jellyfin's reports after the player's finish leave the book finished", rp.IsFinished && store.Get(user.Id, ecFile.Id) is { F: true }, $"{rp.IsFinished} {rp.PositionTicks}");
// Jellyfin saves a playing file's report and Stop on the session's copy of it, whose data is from before the finish.
var staleKept = new List<bool>();
foreach (var stale in new Action[] { () => Raise("PlaybackProgress", Prog(ecFile, 41)), () => Raise("PlaybackStopped", Stop(ecFile, 41)) })
{
    JellyfinSaves(ecFile, 41);
    stale();
    staleKept.Add(userData[(user.Id, ecFile.Id)] is { Played: true, PlaybackPositionTicks: 0 });
}

Check("after a finish: Jellyfin's own played mark, which its save of a report or a Stop took off, is put back", staleKept.TrueForAll(k => k), string.Join(' ', staleKept));
// The finish undone with Jellyfin's own button, which removes DogEar's record: Jellyfin's place is the only one left.
store.Remove(user.Id, new[] { ecFile.Id });
JellyfinSaves(ecFile, 42);
Raise("PlaybackProgress", Prog(ecFile, 41));
Raise("PlaybackStopped", Stop(ecFile, 42));
Check("...but with the finish undone in Jellyfin, its place is left as it is", store.Get(user.Id, ecFile.Id)?.P == TimeSpan.FromMinutes(42).Ticks && userData[(user.Id, ecFile.Id)].PlaybackPositionTicks == TimeSpan.FromMinutes(42).Ticks,
    userData[(user.Id, ecFile.Id)].PlaybackPositionTicks.ToString());
svc.MarkFinished(ecBook, user);
Check("end credits skipped: ...off Continue Listening, finished once", !Home(50, true).ContinueListening.Any(b => b.Id == ecBook.Id) && listening.TimesFinished(user.Id, ecBook.Id) == 1);
// Start now in Up next, 8 s before the end credits: Finished, then the next book replaces it (Jellyfin's stop there).
svc.ResetProgress(ecBook, user);
Raise("PlaybackProgress", Prog(ecFile, 50));
svc.MarkFinished(ecBook, user);
Raise("PlaybackStopped", Stop(ecFile, 57 - SecMin(8)));
Check("Start now in Up next: the stop that follows the finish leaves the book finished", svc.GetResume(ecBook, user).IsFinished);
// A moment later, playing it again is a new listen.
svc.JustFinishedLifetime = TimeSpan.FromMilliseconds(50);
svc.MarkFinished(ecBook, user);
await Task.Delay(120);
Raise("PlaybackProgress", Prog(ecFile, 20));
rp = svc.GetResume(ecBook, user);
Check("after the finish: a later report is a new listen", !rp.IsFinished && rp.PositionTicks == TimeSpan.FromMinutes(20).Ticks, $"{rp.IsFinished} {rp.PositionTicks}");
svc.JustFinishedLifetime = TimeSpan.FromSeconds(30);
// Mark unplayed right after the finish: playing it again counts at once.
svc.MarkFinished(ecBook, user);
svc.ResetProgress(ecBook, user);
Raise("PlaybackProgress", Prog(ecFile, 21));
Check("Mark unplayed right after a finish: the next report counts", svc.GetResume(ecBook, user).PositionTicks == TimeSpan.FromMinutes(21).Ticks);
// Without the player's finish (end credits picked in the chapter list, another app): an ordinary position.
svc.ResetProgress(ecBook, user);
Raise("PlaybackProgress", Prog(ecFile, 58));
await Task.Delay(20);
Raise("PlaybackStopped", Stop(ecFile, 58.5));
rp = svc.GetResume(ecBook, user);
Check("end credits picked: playing and stopping in them keeps the place, not finished", !rp.IsFinished && rp.PositionTicks == TimeSpan.FromMinutes(58.5).Ticks, $"{rp.IsFinished} {rp.PositionTicks}");
svc.SetPosition(ecBook, user, TimeSpan.FromMinutes(57).Ticks); // "Mark listened up to here" on the last chapter
Check("end credits skipped: listened up to them finishes the book", svc.GetResume(ecBook, user).IsFinished);
svc.SetPosition(ecBook, user, TimeSpan.FromMinutes(56).Ticks);
Check("end credits skipped: listened up to a minute before them doesn't", !svc.GetResume(ecBook, user).IsFinished);
cfg16.SkipCredits = false;
svc.SetPosition(ecBook, user, TimeSpan.FromMinutes(57).Ticks);
Check("credits played (skip off): listened up to the end credits is not the end", !svc.GetResume(ecBook, user).IsFinished && svc.SkippedCreditsStart(ecBook) is null);
cfg16.SkipCredits = true;

// end credits in a file of their own (Guards! Guards!, above): the player's finish holds over Jellyfin's stop at the end
// of the last chapter, credits file included
Raise("PlaybackProgress", Prog(credFiles[2], 39));
svc.MarkFinished(credBook, user);
Raise("PlaybackStopped", Stop(credFiles[2], 40 - SecMin(0.4)));
rp = svc.GetResume(credBook, user);
Check("end credits file: the player's finish holds, credits file included", rp.IsFinished && store.Get(user.Id, credFiles[3].Id) is { F: true }, $"{rp.IsFinished} {rp.FileIndex}");

// "Listened up to here" while another device plays an earlier file (dogear-bug-listened-up-to-here-reopened): that
// device's last report and Stop, from before it, don't take the place back; a later listen there does.
svc.ResetProgress(credBook, user);
Raise("PlaybackProgress", Prog(credFiles[1], 5));
var upTo = credBook.StartOf(2) + TimeSpan.FromMinutes(3).Ticks;
svc.SetPosition(credBook, user, upTo);
Raise("PlaybackProgress", Prog(credFiles[1], 5.1));
Raise("PlaybackStopped", Stop(credFiles[1], 5.2));
rp = svc.GetResume(credBook, user);
Check("listened up to here, then the Stop of an earlier file played elsewhere: the place stays", rp.FileIndex == 2 && rp.BookPositionTicks == upTo && store.Get(user.Id, credFiles[1].Id) is { F: true },
    $"{rp.FileIndex} {rp.BookPositionTicks / TimeSpan.TicksPerMinute}");
svc.JustFinishedLifetime = TimeSpan.FromMilliseconds(50);
svc.SetPosition(credBook, user, upTo);
await Task.Delay(120);
Raise("PlaybackProgress", Prog(credFiles[1], 7));
rp = svc.GetResume(credBook, user);
Check("...: a later report of that file is a new listen", rp.FileIndex == 1 && rp.PositionTicks == TimeSpan.FromMinutes(7).Ticks, $"{rp.FileIndex} {rp.PositionTicks / TimeSpan.TicksPerMinute}");
svc.ResetProgress(credBook, user);
svc.JustFinishedLifetime = finishWindow;

// ---------- a book split across two folders: each bookmark goes to the book its file is in now
var duoPath = $"{Root}/Iain M. Banks/Culture Omnibus";
var duoA = Ab($"{duoPath}/01 Consider Phlebas.mp3", 60, name: "Consider Phlebas"); duoA.Size = 77_000_001;
var duoB = Ab($"{duoPath}/02 The Player of Games.mp3", 60, name: "The Player of Games"); duoB.Size = 77_000_002;
var duoFolder = new Folder { Id = Guid.NewGuid(), Path = duoPath, Name = "Culture Omnibus" };
folders.Add(duoFolder); allItems.AddRange(new[] { duoA, duoB });
index.Invalidate();
var duo = index.FindByAnyId(duoA.Id)!;
store.AddBookmark(user.Id, duo.Id, 0, TimeSpan.FromMinutes(5).Ticks, "Horza", duo.KeyAt(0));
store.AddBookmark(user.Id, duo.Id, 1, TimeSpan.FromMinutes(6).Ticks, "Gurgeh", duo.KeyAt(1));
folders.Remove(duoFolder); allItems.Remove(duoA); allItems.Remove(duoB); // moved into a folder each: new items
var splitA = Ab($"{Root}/Iain M. Banks/Consider Phlebas/01 Consider Phlebas.mp3", 60, mixed: false, name: "Consider Phlebas"); splitA.Size = 77_000_001;
var splitB = Ab($"{Root}/Iain M. Banks/The Player of Games/02 The Player of Games.mp3", 60, mixed: false, name: "The Player of Games"); splitB.Size = 77_000_002;
allItems.AddRange(new[] { splitA, splitB });
index.Invalidate();
await renames.MigrateAsync();
var phlebas = index.FindByAnyId(splitA.Id)!;
var games = index.FindByAnyId(splitB.Id)!;
Check("a book split across two folders: each bookmark goes with its file, none is lost",
    phlebas.Id != games.Id && store.GetBookmarks(user.Id, phlebas.Id).Any(b => b.Note == "Horza" && b.FileIndex == 0) && store.GetBookmarks(user.Id, games.Id).Any(b => b.Note == "Gurgeh" && b.FileIndex == 0) && store.GetBookmarks(user.Id, duo.Id).Count == 0,
    $"{string.Join(",", store.GetBookmarks(user.Id, phlebas.Id).Select(b => b.Note))} | {string.Join(",", store.GetBookmarks(user.Id, games.Id).Select(b => b.Note))}");

// ---------- a file added to a book's folder: the book keeps its id, and each bookmark stays on its own file
// (dogear-bug-bookmarks-shift-files-change). One without a file key (older data) stays by number.
var trioPath = $"{Root}/Ursula K. Le Guin/The Lathe of Heaven";
var trio = Enumerable.Range(1, 3).Select(n => { var f = Ab($"{trioPath}/0{n} Part {n}.mp3", 30, name: $"Part {n}"); f.Size = 66_000_000 + n; return f; }).ToList();
var trioFolder = new Folder { Id = Guid.NewGuid(), Path = trioPath, Name = "The Lathe of Heaven" };
folders.Add(trioFolder); allItems.AddRange(trio);
index.Invalidate();
var trioBook = index.FindByAnyId(trio[0].Id)!;
store.AddBookmark(user.Id, trioBook.Id, 1, TimeSpan.FromMinutes(7).Ticks, "Orr dreams", trioBook.KeyAt(1));
store.AddBookmark(user.Id, trioBook.Id, 2, TimeSpan.FromMinutes(8).Ticks, "no file key");
var prologue = Ab($"{trioPath}/00 Prologue.mp3", 5, name: "Prologue"); prologue.Size = 66_000_000;
allItems.Add(prologue);
index.Invalidate();
await renames.MigrateAsync();
var trioAfter = index.FindByAnyId(trio[0].Id)!;
var trioMarks = store.GetBookmarks(user.Id, trioAfter.Id);
Check("a file added to a book's folder: the book keeps its id, a bookmark stays on its file; one with no file key stays by number",
    trioAfter.Id == trioBook.Id && trioAfter.Files.Count == 4 && trioMarks.Any(b => b.Note == "Orr dreams" && b.FileIndex == 2) && trioMarks.Any(b => b.Note == "no file key" && b.FileIndex == 2),
    string.Join(",", trioMarks.Select(b => b.Note + ":" + b.FileIndex)));
folders.Remove(trioFolder); allItems.Remove(prologue); trio.ForEach(f => allItems.Remove(f));
index.Invalidate();

// ---------- Identify: the picked match replaces the previous one's leftovers; automatic runs keep an admin's cover
System.Net.Http.IHttpClientFactory Http(System.Net.Http.HttpMessageHandler h) => Fake<System.Net.Http.IHttpClientFactory>.Create((m, a) => new System.Net.Http.HttpClient(h, disposeHandler: false)); // as Jellyfin's factory: lookups dispose their client
BookMetadataService MetaWith(System.Net.Http.HttpMessageHandler openLibrary, System.Net.Http.HttpMessageHandler? audible = null, System.Net.Http.HttpMessageHandler? iTunes = null)
{
    var none = Http(new NotFoundHandler());
    return new BookMetadataService(new AudibleSource(audible is null ? none : Http(audible), NullLogger<AudibleSource>.Instance), new ITunesSource(iTunes is null ? none : Http(iTunes), NullLogger<ITunesSource>.Instance), new OpenLibrarySource(Http(openLibrary), NullLogger<OpenLibrarySource>.Instance), new GoogleBooksSource(none, NullLogger<GoogleBooksSource>.Instance), library, covers, NullLogger<BookMetadataService>.Instance);
}

var olHttp = new RouteHandler(new Dictionary<string, string>
{
    ["/search.json"] = """{"docs":[{"key":"/works/OL42W","title":"The Right Book","author_name":["Right Author"],"first_publish_year":2015,"publisher":["Right House"],"isbn":["9781111111111"]}]}""",
    ["/works/OL42W.json"] = """{"title":"The Right Book","first_publish_date":"2015"}""",
});
ResponseCache.Clear();
var idMeta = MetaWith(olHttp);
var idItem = new Folder { Id = Guid.NewGuid(), Path = "/x/identify", Name = "Some Book", ProductionYear = 1990, Overview = "The wrong book's text.", Studios = new[] { "Wrong House" }, LockedFields = new[] { MetadataField.Name } };
idItem.SetProviderId("Audible", "B0WRONG000");
idItem.SetProviderId("ISBN", "9780000000001");
otherRows.Add(idItem); // a row of Jellyfin's, as an item the plugin writes is
var picked = await idMeta.GetByMatchIdAsync("OpenLibrary:OL42W", default);
Check("an Open Library match is completed from its search index (the work record has no authors, publisher or ISBN)", picked is { Publisher: "Right House", Isbn: "9781111111111" } && picked.Authors.Contains("Right Author"), picked?.Publisher);
await idMeta.ApplyAsync(idItem, picked!, ApplyMode.Replace, default);
Check("identify: the pick's year, publisher and ISBN replace the old match's",
    idItem.ProductionYear == 2015 && idItem.Studios.SequenceEqual(new[] { "Right House" }) && idItem.GetProviderId("ISBN") == "9781111111111", $"{idItem.ProductionYear} {string.Join(",", idItem.Studios)}");
Check("identify: what the pick lacks is cleared, not left from the wrong book (description, the ASIN, even with the title locked)",
    idItem.Overview is null && idItem.GetProviderId("Audible") is null, $"{idItem.Overview} {idItem.GetProviderId("Audible")}");
idItem.SetProviderId("Audible", "B0EDITED00");
await idMeta.ApplyAsync(idItem, new BookCandidate { Source = "Audible", Id = "B0OTHER000", Asin = "B0OTHER000", Title = "The Right Book" }, ApplyMode.Fill, default);
Check("automatic refresh: an edited ASIN (title locked) stays", idItem.GetProviderId("Audible") == "B0EDITED00");
await idMeta.ApplyAsync(idItem, new BookCandidate { Source = "Audible", Id = "B0RIGHT000", Asin = "B0RIGHT000", Title = "The Right Book" }, ApplyMode.Replace, default);
Check("identify: the picked ASIN wins over an edited one", idItem.GetProviderId("Audible") == "B0RIGHT000");
var asinItem = new Folder { Id = Guid.NewGuid(), Path = "/x/asin-edit", Name = "Folder Title" }; // edited with the title left blank: Name not locked
asinItem.SetProviderId("Audible", "B0EDITED01");
otherRows.Add(asinItem);
await idMeta.ApplyAsync(asinItem, new BookCandidate { Source = "Audible", Id = "B0OTHER001", Asin = "B0OTHER001", Title = "Folder Title" }, ApplyMode.Overwrite, default, keepAsin: () => true);
var clearedItem = new Folder { Id = Guid.NewGuid(), Path = "/x/asin-cleared", Name = "Folder Title" }; // the edit emptied the ASIN
otherRows.Add(clearedItem);
await idMeta.ApplyAsync(clearedItem, new BookCandidate { Source = "Audible", Id = "B0OTHER002", Asin = "B0OTHER002", Title = "Folder Title" }, ApplyMode.Fill, default, keepAsin: () => true);
Check("automatic refresh: an edited or emptied ASIN stays, title locked or not", asinItem.GetProviderId("Audible") == "B0EDITED01" && clearedItem.GetProviderId("Audible") is null,
    asinItem.GetProviderId("Audible") + " " + clearedItem.GetProviderId("Audible"));

// Whole-plugin review before 0.10.0.0: an automatic run in Fill mode leaves the people an item has (put right by hand,
// Cast not locked); Overwrite still replaces them. Found, Fill replaced them whenever the match had any.
var fillPeopleItem = new Folder { Id = Guid.NewGuid(), Path = "/x/fill-people", Name = "Some Book" };
otherRows.Add(fillPeopleItem);
keepPeople.Add(fillPeopleItem.Id);
await SavePeople(fillPeopleItem, default, new[] { new PersonInfo { Name = "Hand Fixed", Type = PersonKind.Author } });
var wrongPeople = new BookCandidate { Source = "OpenLibrary", Id = "OL42W", Title = "Some Book", Authors = { "Match Author" } };
await idMeta.ApplyAsync(fillPeopleItem, wrongPeople, ApplyMode.Fill, default);
var fillPeopleKept = string.Join(",", peopleOf[fillPeopleItem.Id].Select(p => p.Name));
await idMeta.ApplyAsync(fillPeopleItem, wrongPeople, ApplyMode.Overwrite, default);
var overwritePeople = string.Join(",", peopleOf[fillPeopleItem.Id].Select(p => p.Name));
keepPeople.Remove(fillPeopleItem.Id);
// A one-file book's people are its tags', which mostly name no narrator: the match's come beside them (batch 1's review, round 3).
var tagPeopleItem = new AudioBook { Id = Guid.NewGuid(), Path = "/x/tag-people.m4b", Name = "Some Book" };
otherRows.Add(tagPeopleItem);
keepPeople.Add(tagPeopleItem.Id);
peopleOf[tagPeopleItem.Id] = new List<PersonInfo> { new() { Name = "Tag Author", Type = Jellyfin.Data.Enums.PersonKind.Author } };
var tagPeople = new List<string>();
foreach (var narrator in new[] { "First Voice", "Other Voice" })
{
    await idMeta.ApplyAsync(tagPeopleItem, new BookCandidate { Source = "Audible", Id = "B0NARRATED", Title = "Some Book", Authors = { "Match Author" }, Narrators = { narrator } }, ApplyMode.Fill, default);
    tagPeople.Add(string.Join(",", peopleOf[tagPeopleItem.Id].Select(p => p.Name)));
}

Check("automatic refresh: a one-file book with no narrator gets the match's, beside the people it has; one with a narrator keeps it",
    tagPeople.TrueForAll(p => p == "Tag Author,First Voice"), string.Join(" | ", tagPeople));
keepPeople.Remove(tagPeopleItem.Id);
Check("automatic refresh: Fill leaves the people an item has; Overwrite replaces them", (fillPeopleKept, overwritePeople) == ("Hand Fixed", "Match Author"), $"{fillPeopleKept} | {overwritePeople}");

// "overwrite" on: an automatic run takes the match's text but leaves a cover an admin set
var coverHttp = new RouteHandler(new Dictionary<string, string>
{
    ["/search.json"] = """{"docs":[{"key":"/works/OL7W","title":"Ancillary Justice","author_name":["Ann Leckie"],"cover_i":123}]}""",
    ["/works/OL7W.json"] = """{"title":"Ancillary Justice","description":"Breq was a ship.","covers":[123]}""",
});
const string CoverHttpCover = "https://covers.openlibrary.org/b/id/123-L.jpg"; // its match's cover, as OpenLibrarySource gives it
ResponseCache.Clear();
overrides.Set(relisten.Key, new BookOverride { CoverUrl = "https://example.org/mine.jpg" });
var coverProc = new BookProcessor(MetaWith(coverHttp), overrides, chapterMgr, scanState, NullLogger<BookProcessor>.Instance);
savedImages.Clear();
var overwriteRequests = imageHosts.Requested.Count;
await coverProc.FillMetadataAsync(index.GetBook(relisten.Id)!, true, default);
Check("overwrite: the match's description applied, the admin's cover kept", againFolder.Overview == "Breq was a ship." && !imageHosts.Requested.Skip(overwriteRequests).Any(u => u.Contains("covers.openlibrary.org")), string.Join(",", imageHosts.Requested.Skip(overwriteRequests)));

// Whole-plugin review before 0.10.0.0: an edited year stays through an automatic run, Overwrite too (Jellyfin has no
// lock for the year: MetadataField.cs v12.4). Found, the match's year replaced it on Jellyfin's item.
var yearHttp = new RouteHandler(new Dictionary<string, string>
{
    ["/search.json"] = """{"docs":[{"key":"/works/OL7W","title":"Ancillary Justice","author_name":["Ann Leckie"],"first_publish_year":2019}]}""",
    ["/works/OL7W.json"] = """{"title":"Ancillary Justice","description":"Breq was a ship.","first_publish_date":"2019"}""",
});
ResponseCache.Clear();
var yearKept = overrides.Get(relisten.Key);
overrides.Set(relisten.Key, new BookOverride { HasItemEdits = true, Year = 1965 });
againFolder.ProductionYear = 1965;
index.Invalidate(); // the index's item carries the match the scan above saved
await new BookProcessor(MetaWith(yearHttp), overrides, chapterMgr, scanState, NullLogger<BookProcessor>.Instance).FillMetadataAsync(index.GetBook(relisten.Id)!, true, default);
var yearAfter = againFolder.ProductionYear;
overrides.Set(relisten.Key, yearKept ?? new BookOverride());
ResponseCache.Clear();
Check("overwrite: an edited year stays", yearAfter == 1965, yearAfter?.ToString());

// Identify picking a result without a cover: the uploaded cover is still the book's, so its kept copy stays
var keptCover = Path.Combine(overrides.CoverDirectory, "kept-test.png");
File.WriteAllBytes(keptCover, new byte[] { 1 });
overrides.Set(relisten.Key, new BookOverride { HasItemEdits = true, CoverFile = keptCover, Overview = "edited" });
RecordPick(index.GetBook(relisten.Id)!, coverReplaced: false);
Check("identify without a cover: the cover's kept copy stays", File.Exists(keptCover) && overrides.Get(relisten.Key)?.CoverFile == keptCover && overrides.Get(relisten.Key)?.Overview is null);

// Identify bringing a cover over one uploaded on its own (no other edit): the upload is no longer the book's cover
overrides.Set(relisten.Key, new BookOverride { CoverFile = keptCover });
RecordPick(index.GetBook(relisten.Id)!, coverReplaced: true);
Check("identify with a cover over a cover-only edit: its copy and record go", !File.Exists(keptCover) && overrides.Get(relisten.Key) is not { CoverFile: not null });

// "overwrite" on, a cover uploaded while the scan downloads the match's (the edit endpoints don't wait for the scan):
// whether to keep the admin's cover is asked again once the image is in, so the upload stays the cover. The match's
// cover was asked for and held at the gate, so the two did race. The upload's request reads the book from an index
// built after the scan read its own (the scan's earlier saves rebuild it), so the two hold different objects of the one
// item, as in Jellyfin: the scan's save, made without the cover, must not put back the image list its object had.
var raceImages = savedImages.Count;
var raceRequests = imageHosts.Requested.Count;
var raceGate = imageHosts.Hold();
ResponseCache.Clear();
var raceScan = coverProc.FillMetadataAsync(index.GetBook(relisten.Id)!, true, default);
await Task.WhenAny(imageHosts.Waiting.Task, Task.Delay(TimeSpan.FromSeconds(10)));
index.Invalidate();
await svc.SaveCoverAsync(index.GetBook(relisten.Id)!, Png(5, 6, 7), default);
var raceUpload = overrides.Get(relisten.Key)?.CoverFile;
imageHosts.Gate = null;
raceGate.SetResult(); // the cover's host answers
var raceMatched = await raceScan;
var raceRaced = imageHosts.Waiting.Task.IsCompleted && imageHosts.Requested.Skip(raceRequests).Contains(CoverHttpCover);
Check("overwrite: a cover uploaded while the scan downloads the match's stays the cover",
    raceMatched && raceRaced && savedImages.Count == raceImages + 1 && raceUpload is not null && overrides.Get(relisten.Key)?.CoverFile == raceUpload && File.Exists(CoverAt(raceUpload)),
    $"{raceMatched} raced {raceRaced} {string.Join(",", savedImages.Skip(raceImages))} {overrides.Get(relisten.Key)?.CoverFile}");
var raceStored = againFolder.GetImagePath(ImageType.Primary, 0);
Check("overwrite: ...and Jellyfin's stored item ends with the upload's cover, its image row and its file",
    raceRaced && raceStored is not null && raceStored.EndsWith(".png", StringComparison.Ordinal) && File.Exists(raceStored), raceStored ?? "no image");
overrides.Set(relisten.Key, new BookOverride()); // the upload's record and copy go, for the checks below
if (raceUpload is not null)
{
    File.Delete(raceUpload);
}

// The scheduled scan reaches each book with the item it read as it started (AudiobookScanTask's list): an edit made
// through the plugin since, before the scan reached the book, stays in Jellyfin's stored item, its locks and ASIN with
// it.
var scanStartBook = index.GetBook(relisten.Id)!;
index.Invalidate();
await svc.EditAsync(index.GetBook(relisten.Id)!, new EditRequest { Title = "Ancillary Justice", Author = "Ann Leckie", Overview = "Edited after the scan started.", Asin = "B0EDITED05" }, default);
ResponseCache.Clear();
var sinceMatched = await coverProc.FillMetadataAsync(scanStartBook, true, default);
Check("the scheduled scan reaching a book edited since it started: the edit stays in Jellyfin's stored item (its description, locks and ASIN)",
    sinceMatched && againFolder.Overview == "Edited after the scan started." && againFolder.LockedFields.Contains(MetadataField.Overview) && againFolder.GetProviderId("Audible") == "B0EDITED05",
    $"{sinceMatched} {againFolder.Overview} {string.Join(",", againFolder.LockedFields)} {againFolder.GetProviderId("Audible")}");

// ...and an edit made while the scan downloads the match's cover: the match is written once the image is in, on the
// item as Jellyfin has it then. The book starts with no edit (its locks undone in Jellyfin, its record gone).
againFolder.LockedFields = Array.Empty<MetadataField>();
overrides.Set(relisten.Key, new BookOverride());
index.Invalidate();
var duringRequests = imageHosts.Requested.Count;
var duringGate = imageHosts.Hold();
ResponseCache.Clear();
var duringScan = coverProc.FillMetadataAsync(index.GetBook(relisten.Id)!, true, default);
await Task.WhenAny(imageHosts.Waiting.Task, Task.Delay(TimeSpan.FromSeconds(10)));
index.Invalidate();
await svc.EditAsync(index.GetBook(relisten.Id)!, new EditRequest { Title = "Ancillary Justice", Author = "Ann Leckie", Overview = "Edited during the download.", Asin = "B0EDITED06" }, default);
imageHosts.Gate = null;
duringGate.SetResult(); // the cover's host answers
var duringMatched = await duringScan;
var duringRaced = imageHosts.Waiting.Task.IsCompleted && imageHosts.Requested.Skip(duringRequests).Contains(CoverHttpCover);
Check("an edit made while the scheduled scan downloads the match's cover stays in Jellyfin's stored item too",
    duringMatched && duringRaced && againFolder.Overview == "Edited during the download." && againFolder.LockedFields.Contains(MetadataField.Overview) && againFolder.GetProviderId("Audible") == "B0EDITED06",
    $"{duringMatched} raced {duringRaced} {againFolder.Overview} {string.Join(",", againFolder.LockedFields)} {againFolder.GetProviderId("Audible")}");

// The edit endpoints write on the item as Jellyfin has it too: an edit from a book page read before the scan saved its
// match keeps the match's cover and id in Jellyfin's stored item. The book starts with neither, and no edit.
againFolder.LockedFields = Array.Empty<MetadataField>();
againFolder.ImageInfos = Array.Empty<ItemImageInfo>();
againFolder.RemoveProviderId(ProviderKeys.Match);
overrides.Set(relisten.Key, new BookOverride());
index.Invalidate();
var pageBook = index.GetBook(relisten.Id)!; // the book page, as the admin opened it
index.Invalidate();
ResponseCache.Clear();
await coverProc.FillMetadataAsync(index.GetBook(relisten.Id)!, true, default);
var scanCover = againFolder.GetImagePath(ImageType.Primary, 0);
await svc.EditAsync(pageBook, new EditRequest { Title = "Ancillary Justice", Author = "Ann Leckie", Overview = "Edited from an older page." }, default);
Check("an edit from a book page read before the scan saved its match keeps the match's cover and id in Jellyfin's stored item",
    scanCover is not null && againFolder.GetImagePath(ImageType.Primary, 0) == scanCover && againFolder.HasProviderId(ProviderKeys.Match) && againFolder.Overview == "Edited from an older page.",
    $"{scanCover} {againFolder.GetImagePath(ImageType.Primary, 0)} {againFolder.GetProviderId(ProviderKeys.Match)} {againFolder.Overview}");
againFolder.LockedFields = Array.Empty<MetadataField>(); // the book as the checks below had it: no edit
overrides.Set(relisten.Key, new BookOverride());
index.Invalidate();

// ---------- the plugin's writes take turns (ItemWrites), each deciding on the item, and on the plugin's record of the
// book, as they are when it writes
// Runs Identify while it holds the plugin's lock (held as Jellyfin saves the match's people), starts `during` then, and
// lets Identify go on; true when Identify did hold the lock as `during` started.
var turnEdits = new EditController(svc, users, MetaWith(olHttp)) { ControllerContext = controller.ControllerContext };
async Task<bool> DuringIdentify(Func<Task> during)
{
    var held = HoldPeople(againFolder.Id);
    ResponseCache.Clear();
    var identify = turnEdits.ApplyMetadataAsync(relisten.Id, new MatchRequest { Source = "OpenLibrary", Id = "OL42W" }, default);
    var holding = await Task.WhenAny(held.Reached.Task, Task.Delay(TimeSpan.FromSeconds(10))) == held.Reached.Task;
    var meanwhile = during();
    held.Gate.SetResult();
    await identify;
    await meanwhile;
    return holding;
}

// An edit sent while Identify writes its match waits for it, then is recorded in its own write, after Identify forgot
// the book's edits: the record keeps the edit Jellyfin shows, so a rename or a conversion puts it back.
var editTurn = await DuringIdentify(() => svc.EditAsync(index.GetBook(relisten.Id)!, new EditRequest { Title = "Ancillary Justice", Author = "Ann Leckie", Overview = "Edited while Identify wrote." }, default));
Check("an edit sent while Identify writes its match: written after it, and kept with the plugin (a rename puts it back)",
    editTurn && againFolder.Overview == "Edited while Identify wrote." && overrides.Get(relisten.Key) is { HasItemEdits: true, Overview: "Edited while Identify wrote." },
    $"{editTurn} {againFolder.Overview} {overrides.Get(relisten.Key)?.HasItemEdits} {overrides.Get(relisten.Key)?.Overview}");

// An edit put back after a rename (the record as the rename read it) while Identify writes a match: asked again in its
// write, the edit Identify forgot isn't put back over the match.
await svc.EditAsync(index.GetBook(relisten.Id)!, new EditRequest { Title = "Ancillary Justice", Author = "Ann Leckie", Overview = "Edited before the rename." }, default);
var renameRead = AllOwed(relisten.Key);
var reapplyTurn = await DuringIdentify(() => svc.ReapplyAsync(index.GetBook(relisten.Id)!, renameRead));
Check("an edit put back after a rename while Identify writes a match: the edit Identify forgot isn't put back over it",
    reapplyTurn && renameRead.HasItemEdits && againFolder.Overview is null && !againFolder.LockedFields.Contains(MetadataField.Overview) && overrides.Get(relisten.Key) is { HasItemEdits: false },
    $"{reapplyTurn} {againFolder.Overview} {string.Join(",", againFolder.LockedFields)} {overrides.Get(relisten.Key)?.HasItemEdits}");

// A cover put back from its address while Identify brings a cover of its own (during the address's download): asked
// again once the image is in, the address Identify replaced isn't put back over its cover.
const string KeptAddress = "https://example.org/kept.jpg";
overrides.Set(relisten.Key, new BookOverride { CoverUrl = KeptAddress });
var (keptImages, keptRequests) = (savedImages.Count, imageHosts.Requested.Count);
var keptGate = imageHosts.Hold();
var keptReapply = svc.ReapplyAsync(index.GetBook(relisten.Id)!, AllOwed(relisten.Key));
await Task.WhenAny(imageHosts.Waiting.Task, Task.Delay(TimeSpan.FromSeconds(10)));
imageHosts.Gate = null; // Identify's own cover isn't held
ResponseCache.Clear();
var keptIdentify = await new EditController(svc, users, MetaWith(coverHttp)) { ControllerContext = controller.ControllerContext }
    .ApplyMetadataAsync(relisten.Id, new MatchRequest { Source = "OpenLibrary", Id = "OL7W" }, default);
keptGate.SetResult(); // the kept address answers
await keptReapply;
var keptRaced = imageHosts.Waiting.Task.IsCompleted && imageHosts.Requested.Skip(keptRequests).Contains(KeptAddress) && imageHosts.Requested.Skip(keptRequests).Contains(CoverHttpCover);
Check("a cover put back from its address while Identify brings its own: Identify's cover stays, the address isn't put back over it",
    keptRaced && keptIdentify is Microsoft.AspNetCore.Mvc.NoContentResult && savedImages.Count == keptImages + 1 && overrides.Get(relisten.Key) is not { CoverUrl: not null },
    $"raced {keptRaced} {keptIdentify?.GetType().Name} {savedImages.Count - keptImages} {overrides.Get(relisten.Key)?.CoverUrl}");

// The scheduled scan chooses its match from the book's match as its lookup began ("overwrite" on): an Identify made
// since (during the match's cover download) stays, and the scan writes nothing.
againFolder.LockedFields = Array.Empty<MetadataField>();
overrides.Set(relisten.Key, new BookOverride());
index.Invalidate();
var sinceIdRequests = imageHosts.Requested.Count;
var sinceIdGate = imageHosts.Hold();
ResponseCache.Clear();
var sinceIdScan = coverProc.FillMetadataAsync(index.GetBook(relisten.Id)!, true, default);
await Task.WhenAny(imageHosts.Waiting.Task, Task.Delay(TimeSpan.FromSeconds(10)));
imageHosts.Gate = null;
var sinceIdentify = await turnEdits.ApplyMetadataAsync(relisten.Id, new MatchRequest { Source = "OpenLibrary", Id = "OL42W" }, default);
sinceIdGate.SetResult(); // the match's cover answers
await sinceIdScan;
var sinceIdRaced = imageHosts.Waiting.Task.IsCompleted && imageHosts.Requested.Skip(sinceIdRequests).Contains(CoverHttpCover);
Check("the scheduled scan reaching a book Identified since its lookup began (\"overwrite\" on): Identify's match stays",
    sinceIdRaced && sinceIdentify is Microsoft.AspNetCore.Mvc.NoContentResult && againFolder.GetProviderId(ProviderKeys.Match) == "OpenLibrary:OL42W" && againFolder.Overview is null,
    $"raced {sinceIdRaced} {sinceIdentify?.GetType().Name} {againFolder.GetProviderId(ProviderKeys.Match)} {againFolder.Overview}");

// ...and in Fill mode (the default), a book completed since its lookup began (a cover uploaded during the download, its
// match the same) is left as it is. The book starts with the match's id and description, and no cover; the scan has a
// state of its own, so no earlier attempt holds it back.
againFolder.SetProviderId(ProviderKeys.Match, "OpenLibrary:OL7W");
againFolder.Overview = "Breq was a ship.";
againFolder.ImageInfos = Array.Empty<ItemImageInfo>();
index.Invalidate();
var fillDir = Directory.CreateTempSubdirectory().FullName;
var fillState = new ScanState(Fake<IApplicationPaths>.Create((m, a) => m.Name == "get_PluginConfigurationsPath" ? fillDir : Common(m, a)), NullLogger<ScanState>.Instance);
var fillProc = new BookProcessor(MetaWith(coverHttp), overrides, chapterMgr, fillState, NullLogger<BookProcessor>.Instance);
var fillRequests = imageHosts.Requested.Count;
var fillGate = imageHosts.Hold();
ResponseCache.Clear();
var fillScan = fillProc.FillMetadataAsync(index.GetBook(relisten.Id)!, false, default);
await Task.WhenAny(imageHosts.Waiting.Task, Task.Delay(TimeSpan.FromSeconds(10)));
index.Invalidate();
await svc.SaveCoverAsync(index.GetBook(relisten.Id)!, Png(3, 4, 5), default);
var (fillSaves, fillPeople) = (SavesOf(againFolder.Id), PeopleSavesOf(againFolder.Id));
imageHosts.Gate = null;
fillGate.SetResult(); // the match's cover answers
await fillScan;
var fillRaced = imageHosts.Waiting.Task.IsCompleted && imageHosts.Requested.Skip(fillRequests).Contains(CoverHttpCover);
Check("a Fill-mode scan reaching a book completed since its lookup began (a cover uploaded during the download): nothing written",
    fillRaced && SavesOf(againFolder.Id) == fillSaves && PeopleSavesOf(againFolder.Id) == fillPeople,
    $"raced {fillRaced} {SavesOf(againFolder.Id) - fillSaves} {PeopleSavesOf(againFolder.Id) - fillPeople}");
fillState.Dispose();
Directory.Delete(fillDir, true);
if (overrides.Get(relisten.Key)?.CoverFile is { } fillUpload)
{
    File.Delete(CoverAt(fillUpload));
}

// A book whose item Jellyfin removed since the request or the scan read it (a rename, before the index's rebuild): no
// write of the plugin's puts it back as a new row; each tells its caller the book is gone, and leaves no record or kept
// copy behind. The book has a match, so the scan writes it.
var ghostPath = $"{Root}/Becky Chambers/The Galaxy, and the Ground Within";
var ghostFolder = new Folder { Id = Guid.NewGuid(), Path = ghostPath, Name = "The Galaxy, and the Ground Within" };
ghostFolder.SetProviderId(ProviderKeys.Match, "OpenLibrary:OL7W");
var ghostFiles = Enumerable.Range(1, 2).Select(n => { var x = Ab($"{ghostPath}/0{n} Part {n}.mp3", 30, name: "Part " + n); x.Size = 46_000_000 + n; return x; }).ToList();
folders.Add(ghostFolder);
allItems.AddRange(ghostFiles);
index.Invalidate();
var ghostBook = index.FindByAnyId(ghostFiles[0].Id)!;
folders.Remove(ghostFolder); // renamed: Jellyfin removed its items
allItems.RemoveAll(i => ghostFiles.Contains(i));
var ghostCopies = Directory.GetFiles(overrides.CoverDirectory).Length;
async Task<string> Gone(Func<Task> write)
{
    try
    {
        await write();
        return "written";
    }
    catch (MediaBrowser.Common.Extensions.ResourceNotFoundException)
    {
        return "gone";
    }
}

ResponseCache.Clear();
var ghostEnds = new[]
{
    await Gone(() => svc.EditAsync(ghostBook, new EditRequest { Title = "The Galaxy, and the Ground Within", Overview = "Edited after the rename." }, default)),
    await Gone(() => svc.SaveCoverAsync(ghostBook, Png(1, 2), default)),
    await Gone(() => coverProc.FillMetadataAsync(ghostBook, true, default)),
};
Check("a book removed since it was read: an edit, an upload and the scheduled scan write nothing back, and keep no record or copy",
    ghostEnds.All(e => e == "gone") && RowOf(ghostFolder.Id) is null && overrides.Get(ghostBook.Key) is null && Directory.GetFiles(overrides.CoverDirectory).Length == ghostCopies,
    $"{string.Join(",", ghostEnds)} row {RowOf(ghostFolder.Id) is not null} record {overrides.Get(ghostBook.Key) is not null} copies {Directory.GetFiles(overrides.CoverDirectory).Length - ghostCopies}");
index.Invalidate();

// A scan cancelled (Jellyfin shutting down, the task stopped) while another write holds the lock writes nothing once it
// has it, not the match's people alone (Jellyfin saves them before it looks at the token:
// Emby.Server.Implementations/Library/LibraryManager.cs:3746-3747); cut off once its write has started, it writes the
// match whole.
var cancelItem = new Folder { Id = Guid.NewGuid(), Path = "/x/cancelled", Name = "The Right Book" };
otherRows.Add(cancelItem);
var cancelMatch = new BookCandidate { Source = "OpenLibrary", Id = "OL42W", Title = "The Right Book", Description = "The right book's text.", Authors = { "Right Author" } };
var holderHeld = HoldPeople(againFolder.Id);
var holder = svc.EditAsync(index.GetBook(relisten.Id)!, new EditRequest { Title = "Ancillary Justice", Author = "Ann Leckie" }, default);
var (cancelPeople, cancelSaves) = (PeopleSavesOf(cancelItem.Id), SavesOf(cancelItem.Id));
using (var cancelScan = new CancellationTokenSource())
{
    var cancelWaiting = idMeta.ApplyAsync(cancelItem, cancelMatch, ApplyMode.Overwrite, cancelScan.Token);
    var waited = holderHeld.Reached.Task.IsCompleted && !cancelWaiting.IsCompleted;
    cancelScan.Cancel();
    holderHeld.Gate.SetResult();
    await holder;
    string cancelEnd;
    try
    {
        await cancelWaiting;
        cancelEnd = "ran";
    }
    catch (OperationCanceledException ex)
    {
        cancelEnd = ex.GetType().Name;
    }

    Check("a scan cancelled while another write holds the lock: nothing written once it has it, not the match's people alone",
        waited && cancelEnd != "ran" && PeopleSavesOf(cancelItem.Id) == cancelPeople && SavesOf(cancelItem.Id) == cancelSaves,
        $"{waited} {cancelEnd} {PeopleSavesOf(cancelItem.Id) - cancelPeople} {SavesOf(cancelItem.Id) - cancelSaves}");
}

var cutScanSaves = SavesOf(cancelItem.Id);
using (var cutScan = new CancellationTokenSource())
{
    abortRequest = cutScan;
    string cutScanEnd;
    try
    {
        await idMeta.ApplyAsync(cancelItem, cancelMatch, ApplyMode.Overwrite, cutScan.Token);
        cutScanEnd = "ran";
    }
    catch (OperationCanceledException ex)
    {
        cutScanEnd = ex.GetType().Name;
    }
    finally
    {
        abortRequest = null;
    }

    Check("a scan cut off once its write has started (as Jellyfin saves the match's people): the match written whole, the item saved with them",
        cutScan.IsCancellationRequested && cutScanEnd == "ran" && SavesOf(cancelItem.Id) == cutScanSaves + 1 && cancelItem.Overview == "The right book's text.",
        $"{cutScan.IsCancellationRequested} {cutScanEnd} {SavesOf(cancelItem.Id) - cutScanSaves} {cancelItem.Overview}");
}

againFolder.LockedFields = Array.Empty<MetadataField>(); // the book as the checks below had it: no edit
overrides.Set(relisten.Key, new BookOverride());
index.Invalidate();

// ---------- a match picked in Identify stays with its book when Jellyfin makes the book's item again
// (dogear-bug-rename-loses-match). It was only on Jellyfin's item. Seen live on 12.4: a renamed, moved or re-added book
// had the match it finds by itself again, or none; one edited after the pick kept its text, with the other edition's
// cover and id.
ResponseCache.Clear();
Jellyfin.Plugin.DogEar.Metadata.DownHosts.AskAgain();
const string PickHost = "covers.pick.example";
string PickRecord(string asin, string says, int year, bool cover = true) =>
    $$"""{"asin":"{{asin}}","title":"{{says}} Title","authors":[{"name":"{{says}} Author"}],"narrators":[{"name":"{{says}} Voice"}],"publisherName":"{{says}} House","releaseDate":"{{year}}-02-03","summary":"{{says}} text.","isbn":"978{{year}}","genres":[{"type":"genre","name":"{{says}} genre"}]{{(cover ? $",\"image\":\"https://{PickHost}/{asin}.jpg\"" : "")}}}""";
var pickHttp = new RouteHandler(new Dictionary<string, string>
{
    ["/books/B0PICK0001"] = PickRecord("B0PICK0001", "Pick", 2011),
    ["/books/B0PICK0002"] = PickRecord("B0PICK0002", "Second", 2012),
    ["/books/B0PICK0003"] = PickRecord("B0PICK0003", "Coverless", 2013, cover: false),
});
var pickEdits = new EditController(svc, users, MetaWith(new NotFoundHandler(), pickHttp)) { ControllerContext = controller.ControllerContext };
async Task Pick(int number = 1) => _ = await pickEdits.ApplyMetadataAsync(owedFolder.Id, new MatchRequest { Source = "Audible", Id = $"B0PICK000{number}" }, default);
// Its item as Jellyfin makes it: with the match DogEar gives it by itself, when it finds one.
void PickMatchedByItself(BaseItem item)
{
    (item.Overview, item.Genres, item.Studios, item.ProductionYear, item.PremiereDate) = ("Auto text.", new[] { "Auto genre" }, new[] { "Auto House" }, 2001, new DateTime(2001, 1, 1));
    item.SetProviderId(ProviderKeys.Match, "Audible:B0AUTO0001");
    item.SetProviderId(ProviderKeys.Audible, "B0AUTO0001");
    item.RemoveProviderId(ProviderKeys.Isbn);
}

void PickRename(string name, bool read = true)
{
    OwedRename($"{Root}/Pick Author/{name}");
    PickMatchedByItself(owedFolder);
    owedFolder.DateLastRefreshed = read ? readByJellyfin : default;
}

string PickOf(BaseItem i) => $"{i.GetProviderId(ProviderKeys.Match)} {i.GetProviderId(ProviderKeys.Audible)} {i.GetProviderId(ProviderKeys.Isbn)} [{i.Overview}] [{string.Join(",", i.Genres)}] {string.Join(",", i.Studios)} {i.ProductionYear} {i.PremiereDate?.Year}";
int PickAsked(string asin) { lock (imageHosts.Requested) { return imageHosts.Requested.Count(u => u == $"https://{PickHost}/{asin}.jpg"); } }
bool PickOwed() => overrides.Get(owedDir)?.PutBackSince is not null;
const string Picked1 = "Audible:B0PICK0001 B0PICK0001 9782011 [Pick text.] [Pick genre] Pick House 2011 2011", Picked2 = "Audible:B0PICK0002 B0PICK0002 9782012 [Second text.] [Second genre] Second House 2012 2012",
    PickAuto = "Audible:B0AUTO0001 B0AUTO0001  [Auto text.] [Auto genre] Auto House 2001 2001";
(owedSizes[0], owedSizes[1]) = (47_000_001, 47_000_002); // another book
PickRename("Picked");
index.GetBooks();
await renames.MigrateAsync();
Check("a book matched by itself has no record of its match: its item made again is matched anew", overrides.Get(owedDir) is null);
await Pick();
Check("a match picked: on the item, nothing owed", PickOf(owedFolder) == Picked1 && !PickOwed() && PickAsked("B0PICK0001") == 1, $"{PickOf(owedFolder)} asked {PickAsked("B0PICK0001")}");
PickRename("Picked (1)");
var pickSaves = SavesOf(owedFolder.Id);
await renames.MigrateAsync();
Check("a renamed book has the match picked in Identify again, all of it and its cover, in one save",
    PickOf(owedFolder) == Picked1 && owedFolder.HasImage(ImageType.Primary, 0) && SavesOf(owedFolder.Id) == pickSaves + 1 && PickAsked("B0PICK0001") == 2 && !PickOwed(),
    $"{PickOf(owedFolder)} cover {owedFolder.HasImage(ImageType.Primary, 0)} saves {SavesOf(owedFolder.Id) - pickSaves}");
Check("...its record on disk, as the pick was", ReadOnce<Dictionary<string, JsonElement>>(paths, "overrides.json")?.GetValueOrDefault(owedDir) is { ValueKind: JsonValueKind.Object } pickOnDisk
    && pickOnDisk.TryGetProperty("Match", out var pickStored) && pickStored.ValueKind == JsonValueKind.Object && pickStored.GetProperty("Id").GetString() == "B0PICK0001");

// Picked again: the newer match. Its cover's address down at the rename: the details are put back at once and once, the
// cover when it answers.
await Pick(2);
imageHosts.Hanging = PickHost;
PickRename("Picked (2)");
pickSaves = SavesOf(owedFolder.Id);
await renames.MigrateAsync();
await renames.MigrateAsync();
var pickDown = $"{PickOf(owedFolder)} cover {owedFolder.HasImage(ImageType.Primary, 0)} saves {SavesOf(owedFolder.Id) - pickSaves} owed {overrides.Get(owedDir)?.Owed}";
imageHosts.Hanging = null;
Jellyfin.Plugin.DogEar.Metadata.DownHosts.AskAgain();
await renames.MigrateAsync();
Check("a renamed book picked twice, its cover's address down: the second match put back at once and once, its cover when the address answers",
    pickDown == Picked2 + " cover False saves 1 owed Cover" && owedFolder.HasImage(ImageType.Primary, 0) && SavesOf(owedFolder.Id) == pickSaves + 2 && !PickOwed(), $"{pickDown} | cover {owedFolder.HasImage(ImageType.Primary, 0)} saves {SavesOf(owedFolder.Id) - pickSaves}");

// Edited after the pick: the edit over the match, whose id, ISBN, release date and cover an edit doesn't have.
await Pick();
await svc.EditAsync(OwedBook(), new EditRequest { Title = "Picked (2)", Author = "Pick Author", Year = 2011, Overview = "Edited.", Genres = new[] { "Edited genre" }, Publisher = "Edited House", Asin = "B0EDITED07" }, default);
PickRename("Picked (3)");
await renames.MigrateAsync();
Check("a renamed book edited after its match was picked: the edit, over the picked match and not another, with its cover",
    PickOf(owedFolder) == "Audible:B0PICK0001 B0EDITED07 9782011 [Edited.] [Edited genre] Edited House 2011 2011" && owedFolder.HasImage(ImageType.Primary, 0) && owedFolder.LockedFields.Contains(MetadataField.Overview) && !PickOwed(), PickOf(owedFolder));

// The title and year of that edit, which a pick leaves in the record, are taken out of it: the checks below read the item's.
overrides.Update(owedDir, o => { (o!.Title, o.Author, o.Year) = (null, null, null); return o; }); // ! : just moved there
index.Invalidate();

// A cover uploaded after the pick is the book's.
await svc.SaveCoverAsync(OwedBook(), Png(31), default);
var pickAsked = PickAsked("B0PICK0001");
PickRename("Picked (4)");
var pickImages = savedImages.Count;
await renames.MigrateAsync();
Check("a renamed book with a cover uploaded after its match was picked: that cover, the match's not asked for",
    owedFolder.GetProviderId(ProviderKeys.Match) == "Audible:B0PICK0001" && PickAsked("B0PICK0001") == pickAsked && savedImages.Count == pickImages + 1 && lastImageType == "image/png", $"{PickOf(owedFolder)} asked {PickAsked("B0PICK0001") - pickAsked}");

// Picked again while the renamed book's cover is downloaded: the older match's cover isn't put over the newer one's.
await Pick();
PickRename("Picked (5)");
var pickGate = imageHosts.Hold();
var pickPass = Task.Run(() => renames.MigrateAsync());
await Task.WhenAny(imageHosts.Waiting.Task, pickPass);
imageHosts.Gate = null;
pickImages = savedImages.Count;
await Pick(2);
pickGate.SetResult();
await pickPass;
Check("a match picked while a renamed book's earlier one is put back: the newer one stays, and its cover",
    PickOf(owedFolder) == Picked2 && savedImages.Count == pickImages + 1 && !PickOwed(), $"{PickOf(owedFolder)} covers {savedImages.Count - pickImages}");

// Until it is on the item (Jellyfin hasn't read it yet), the page and the dialog show the picked match: read from the item, a
// save of the dialog would keep the other edition's.
await Pick();
Jellyfin.Plugin.DogEar.Plugin.Config.UseOnlineTitles = true;
PickRename("Picked (6)", read: false);
owedFolder.Name = "Auto Title";
await renames.MigrateAsync();
string PickShown()
{
    var (page, dialog) = (svc.ToDetail(OwedBook(), user), svc.GetEditInfo(OwedBook()));
    return $"page {page.Book.Title} {page.Book.Year} [{page.Overview}] [{string.Join(",", page.Genres)}] dialog {dialog.Title} {dialog.Year} [{dialog.Overview}] [{string.Join(",", dialog.Genres)}] {dialog.Publisher} {dialog.Asin}";
}

const string PickShows = "page Pick Title 2011 [Pick text.] [Pick genre] dialog Pick Title 2011 [Pick text.] [Pick genre] Pick House B0PICK0001";
var pickWaits = $"{PickOf(owedFolder) == PickAuto} {PickOwed()} {PickShown()}";
owedFolder.DateLastRefreshed = readByJellyfin;
index.Invalidate();
await renames.MigrateAsync();
index.Invalidate();
Check("a renamed book whose picked match waits for Jellyfin to read its new item: its page and dialog show the match, with online titles on its title too, and the same once it is there",
    pickWaits == "True True " + PickShows && PickShown() == PickShows && PickOf(owedFolder) == Picked1 && owedFolder.Name == "Pick Title", $"{pickWaits} | {PickShown()} | {owedFolder.Name}");
Jellyfin.Plugin.DogEar.Plugin.Config.UseOnlineTitles = false;
index.Invalidate();
// A book of one file has people of its own, and its tags' or the other edition's until the match is put back.
var pickOne = OwedOne("Pick One", 48_000_001);
allItems.Add(pickOne);
index.Invalidate();
_ = await pickEdits.ApplyMetadataAsync(pickOne.Id, new MatchRequest { Source = "Audible", Id = "B0PICK0001" }, default);
allItems.Remove(pickOne);
pickOne = OwedOne("Pick One (1)", 48_000_001);
pickOne.DateLastRefreshed = default;
PickMatchedByItself(pickOne);
allItems.Add(pickOne);
keepPeople.Add(pickOne.Id);
peopleOf[pickOne.Id] = new() { new PersonInfo { Name = "Auto Author", Type = PersonKind.Author }, new PersonInfo { Name = "Auto Voice", Type = PersonKind.Narrator } };
index.Invalidate();
await renames.MigrateAsync();
string PickPeople()
{
    var book = index.GetBook(pickOne.Id)!; // ! : in the library throughout
    return $"{string.Join(",", svc.ToDetail(book, user).People.Select(p => $"{p.Role} {p.Name}"))} dialog {string.Join(",", svc.GetEditInfo(book).Narrators)}";
}

var pickPeopleWait = PickPeople();
pickOne.DateLastRefreshed = readByJellyfin;
index.Invalidate();
await renames.MigrateAsync();
Check("a renamed book of one file: the picked match's author and narrator, shown while it waits and put on its item",
    pickPeopleWait == "Author Pick Author,Narrator Pick Voice dialog Pick Voice" && PickOf(pickOne) == Picked1 && string.Join(",", peopleOf[pickOne.Id].Select(p => $"{p.Type} {p.Name}")) == "Author Pick Author,Narrator Pick Voice",
    $"{pickPeopleWait} | {PickOf(pickOne)} | {string.Join(",", peopleOf[pickOne.Id].Select(p => $"{p.Type} {p.Name}"))}");
allItems.Remove(pickOne);

// ---------- a book of several files: its narrators, and its files' names (dogear-bug-metadata-review-low, 1 and 2).
// Jellyfin keeps no people for its folder (LibraryManager.cs v12.4 line 3738), but does for its files. Seen live on 12.4:
// the narrators of a match, and those in the files' tags, showed nowhere.
var voiceDir = $"{Root}/Voice Author/Voiced";
var voiceParts = new[] { UpPart(voiceDir, "01.mp3", 49_000_001), UpPart(voiceDir, "02.mp3", 49_000_002) };
var voiceFolder = FolderAt(voiceDir);
voiceFolder.ImageInfos = new[] { new ItemImageInfo { Path = "/voiced.jpg", Type = ImageType.Primary } };
folders.Add(voiceFolder);
allItems.AddRange(voiceParts);
foreach (var part in voiceParts) { keepPeople.Add(part.Id); }
void VoiceTags(int file, params string[] names)
{
    peopleOf[voiceParts[file].Id] = names.Select(n => new PersonInfo { Name = n, Type = PersonKind.Narrator }).Append(new PersonInfo { Name = "Voice Author", Type = PersonKind.Author }).ToList();
    voiceParts[file].DateLastSaved = voiceParts[file].DateLastSaved.AddMinutes(1);
    index.Invalidate();
}

Book VoiceBook() => index.GetBook(voiceFolder.Id)!; // ! : in the library throughout
string VoiceShown()
{
    index.Invalidate();
    return $"page [{string.Join(",", svc.ToDetail(VoiceBook(), user).People.Where(p => p.Role == "Narrator").Select(p => p.Name))}] list [{string.Join(",", svc.NarratorsOf(VoiceBook()))}] dialog [{string.Join(",", svc.GetEditInfo(VoiceBook()).Narrators)}]";
}

string VoiceAll(string names) => $"page [{names}] list [{names}] dialog [{names}]";
void VoiceIs(string what, string names)
{
    var shown = VoiceShown();
    Check("narrators of a book of several files: " + what, shown == VoiceAll(names), shown);
}

Task VoiceSave(Action<EditRequest> change) => svc.EditAsync(VoiceBook(), DialogSave(VoiceBook(), change), default);

VoiceTags(0);
VoiceTags(1, "Second File");
VoiceIs("none its first file or a match names", "");
VoiceTags(0, "Tag Reader", "Tag Other");
VoiceIs("no match: its first file's", "Tag Reader,Tag Other");
failPeopleOf = voiceParts[0].Id;
voiceParts[0].DateLastSaved = voiceParts[0].DateLastSaved.AddMinutes(1);
index.Invalidate();
var voiceFailed = Fails(() => svc.GetEditInfo(VoiceBook()));
Check("...which Jellyfin can't give now: none on the page, a failure in the dialog, whose Save would keep none", voiceFailed && svc.NarratorsOf(VoiceBook()).Length == 0);
await svc.EditAsync(VoiceBook(), new EditRequest { Title = "Voiced", Author = "Voice Author", Narrators = Array.Empty<string>() }, default);
failPeopleOf = null;
VoiceIs("emptied in the dialog while Jellyfin can't give them: they stay empty", "");
bool Fails(Action ask)
{
    try { ask(); return false; } catch (InvalidOperationException) { return true; }
}

overrides.Set(voiceDir, new BookOverride());
voiceFolder.LockedFields = Array.Empty<MetadataField>();
var (voiceSearches, voiceCalls, voiceDown) = (0, 0, false);
var voiceHttp = new AnswerHandler(u =>
{
    voiceCalls++;
    voiceSearches += u.AbsolutePath == "/books/B0VOICE001" ? 1 : 0;
    return u.AbsolutePath switch
    {
        "/1.0/catalog/products" => (System.Net.HttpStatusCode.OK, """{"products":[{"asin":"B0VOICE001","title":"Voiced","authors":[{"name":"Voice Author"}]}]}"""),
        "/books/B0VOICE001" when voiceDown => (System.Net.HttpStatusCode.ServiceUnavailable, string.Empty),
        "/1.0/catalog/products/B0VOICE001" => (System.Net.HttpStatusCode.OK, """{"product":{"asin":"B0VOICE001","title":"Voiced","authors":[{"name":"Voice Author"}]}}"""),
        "/books/B0VOICE001" => (System.Net.HttpStatusCode.OK, """{"asin":"B0VOICE001","title":"Voiced","authors":[{"name":"Voice Author"}],"narrators":[{"name":"Match Voice"},{"name":"Other, Jr."},{"name":"match voice"}],"summary":"Match text."}"""),
        "/books/B0VOICE002" => (System.Net.HttpStatusCode.OK, """{"asin":"B0VOICE002","title":"Voiced","authors":[{"name":"Voice Author"}],"summary":"Nobody named."}"""),
        "/books/B0VOICE003" => (System.Net.HttpStatusCode.OK, """{"asin":"B0VOICE003","title":"Voiced","authors":[{"name":"Voice Author"}],"narrators":[{"name":"Third Voice"}],"summary":"Third."}"""),
        _ => (System.Net.HttpStatusCode.NotFound, string.Empty)
    };
});
using var voiceState = new ScanState(paths, NullLogger<ScanState>.Instance);
BookProcessor VoiceProc(ScanState state) => new(MetaWith(new NotFoundHandler(), voiceHttp), overrides, chapterMgr, state, NullLogger<BookProcessor>.Instance);
async Task VoiceScan(ScanState? state = null) { ResponseCache.Clear(); index.Invalidate(); await VoiceProc(state ?? voiceState).FillMetadataAsync(VoiceBook(), false, default); }
await VoiceScan();
VoiceIs("a match's, each once, before the files'", "Match Voice,Other, Jr.");
var voiceAsked = voiceSearches;
await VoiceScan();
Check("...and it isn't asked for again", voiceAsked > 0 && voiceSearches == voiceAsked, $"{voiceAsked} {voiceSearches}");
voiceFolder.RemoveProviderId(ProviderKeys.Narrators); // as 0.12.0.0 matched it
await VoiceScan();
VoiceIs("a book matched before DogEar kept them gets them at the next scan", "Match Voice,Other, Jr.");
Check("...with one more look at its match", voiceSearches == voiceAsked + 1, $"{voiceAsked} {voiceSearches}");
// Such a book, complete, gets nothing else: not what was changed in Jellyfin, and never another match.
async Task<string> VoiceLateScans(string match, bool down = false)
{
    voiceDown = down;
    voiceFolder.RemoveProviderId(ProviderKeys.Narrators);
    voiceFolder.SetProviderId(ProviderKeys.Match, "Audible:" + match);
    voiceFolder.SetProviderId(ProviderKeys.Audible, match);
    (voiceFolder.Overview, voiceFolder.Genres, voiceFolder.ProductionYear) = ("By hand.", Array.Empty<string>(), null);
    var (asked, saves) = (voiceCalls, SavesOf(voiceFolder.Id));
    await VoiceScan();
    var once = voiceCalls - asked;
    await VoiceScan();
    voiceDown = false;
    return $"{voiceFolder.GetProviderId(ProviderKeys.Match)} {voiceFolder.GetProviderId(ProviderKeys.Audible)} [{voiceFolder.Overview}] {voiceFolder.ProductionYear} asked {once > 0} again {voiceCalls - asked - once} saves {SavesOf(voiceFolder.Id) - saves}";
}

var voiceGone = await VoiceLateScans("B0GONE0001");
Check("a book matched before DogEar kept the narrators, its match gone from Audible: it keeps the match, and isn't searched for", voiceGone == "Audible:B0GONE0001 B0GONE0001 [By hand.]  asked True again 0 saves 0", voiceGone);
var voiceNone = await VoiceLateScans("B0VOICE002");
Check("...one whose match names none: nothing changed on it", voiceNone == "Audible:B0VOICE002 B0VOICE002 [By hand.]  asked True again 0 saves 0", voiceNone);
VoiceIs("a match that names none: its files'", "Tag Reader,Tag Other");
await VoiceLateScans("B0VOICE001", down: true);
VoiceIs("Audnexus down, and Audible's own record names none: its files'", "Tag Reader,Tag Other");
var voiceRegion = Jellyfin.Plugin.DogEar.Plugin.Config.AudibleRegion;
Jellyfin.Plugin.DogEar.Plugin.Config.AudibleRegion = "uk";
await VoiceScan();
Jellyfin.Plugin.DogEar.Plugin.Config.AudibleRegion = voiceRegion;
VoiceIs("...asked again at the next scan once the region changes", "Match Voice,Other, Jr.");
await VoiceLateScans("B0VOICE001", down: true);
using (var voiceLater = new ScanState(PathsAt(Directory.CreateTempSubdirectory().FullName), NullLogger<ScanState>.Instance)) // as once the retry period is over
{
    await VoiceScan(voiceLater);
}

VoiceIs("...and after a while", "Match Voice,Other, Jr.");

// The edit dialog: what it shows is kept, and emptied they stay empty.
await VoiceSave(r => r.Publisher = "Tor");
VoiceIs("another field saved: they stay", "Match Voice,Other, Jr.");
await VoiceSave(r => r.Narrators = new[] { "Typed Voice" });
VoiceIs("an edit's, before the match's", "Typed Voice");
await VoiceSave(r => r.Narrators = Array.Empty<string>());
VoiceIs("emptied in the dialog: none", "");
await VoiceSave(r => r.Publisher = "Orbit");
VoiceIs("...also after a later save of the dialog", "");
overrides.Update(voiceDir, o => { o!.Owe(RecordParts.Edit); return o; }); // ! : edited above
VoiceIs("...and while the edit is owed to its item", "");
// A record of 0.12.0.0, whose dialog showed none and saved it so.
overrides.Set(voiceDir, new BookOverride { HasItemEdits = true, Narrators = Array.Empty<string>() });
VoiceIs("edited in 0.12.0.0, whose dialog showed none: the match's still show", "Match Voice,Other, Jr.");
overrides.Set(voiceDir, new BookOverride());
voiceFolder.LockedFields = Array.Empty<MetadataField>();
await VoiceSave(r => r.Narrators = Array.Empty<string>());

// Another match picked in Identify: its narrators, or none. The files keep the first match, which they got by themselves.
var voiceEdits = new EditController(svc, users, MetaWith(new NotFoundHandler(), voiceHttp)) { ControllerContext = controller.ControllerContext };
async Task VoicePick(int number) { ResponseCache.Clear(); _ = await voiceEdits.ApplyMetadataAsync(voiceFolder.Id, new MatchRequest { Source = "Audible", Id = $"B0VOICE00{number}" }, default); }
voiceParts[0].SetProviderId(ProviderKeys.Match, "Audible:B0VOICE001");
await VoicePick(3);
VoiceIs("a match picked in Identify after they were emptied: that match's", "Third Voice");
await VoicePick(2);
VoiceIs("a match picked that names none: not the one before's, nor those of the match its files have", "");
voiceParts[0].SetProviderId(ProviderKeys.Match, "Audible:B0VOICE002");
VoiceIs("...its files' when they have the same match", "Tag Reader,Tag Other");
overrides.Update(voiceDir, o => { o!.Pick(PickedMatch.Of(new BookCandidate { Source = "Audible", Id = "B0VOICE003", Title = "Voiced", Narrators = { "Third Voice" } }, false), owed: true); return o; }); // ! : picked above
VoiceIs("a match picked that is still owed to its item: that match's", "Third Voice");
overrides.Update(voiceDir, o => { o!.Pick(PickedMatch.Of(new BookCandidate { Source = "Audible", Id = "B0VOICE002", Title = "Voiced" }, false), owed: true); return o; }); // ! : as above
voiceFolder.SetProviderId(ProviderKeys.Match, "Audible:B0VOICE001");
voiceFolder.SetProviderId(ProviderKeys.Narrators, "Match Voice");
VoiceIs("...one that names none: its files', of the same match, as once it is on the item", "Tag Reader,Tag Other");
overrides.Set(voiceDir, new BookOverride());
voiceFolder.RemoveProviderId(ProviderKeys.Narrators);
voiceFolder.RemoveProviderId(ProviderKeys.Match);
VoiceTags(0);
svc.NarratorsOf(VoiceBook());
peopleOf[voiceParts[0].Id].Add(new PersonInfo { Name = "Saved Later", Type = PersonKind.Narrator });
var voiceLate = string.Join(",", svc.GetEditInfo(VoiceBook()).Narrators);
Check("a page opened between Jellyfin's save of the file and of its people: the dialog has the people all the same", voiceLate == "Saved Later", voiceLate);

// The files' own names are their chapters'. Jellyfin asks DogEar about each file, and got the book's title for it: seen live
// on 12.4, every chapter of a new book lost its name with "online titles" on.
Jellyfin.Plugin.DogEar.Plugin.Config.UseOnlineTitles = true;
var voiceDisc = UpPart(voiceDir + "/Disc 2", "03.mp3", 49_000_003);
voiceDisc.IsInMixedFolder = false; // alone in its disc's folder
var voiceOne = Ab($"{Root}/Voice Author/Voiced Alone/one.m4b", 10, mixed: false);
var voiceLoose = Ab($"{Root}/Voice Author/Voiced Loose.m4b", 10);
allItems.AddRange(new[] { voiceDisc, voiceOne, voiceLoose });
var voiceProvider = ProviderOf(new RouteHandler(new Dictionary<string, string> { ["/books/B0PICK0001"] = PickRecord("B0PICK0001", "Pick", 2011) }));
AudioBookProvider ProviderOf(System.Net.Http.HttpMessageHandler audible) => new(MetaWith(new NotFoundHandler(), audible), index, covers, scanState, NullLogger<AudioBookProvider>.Instance);
async Task<string> VoiceNamed(string path) =>
    (await voiceProvider.GetMetadata(new SongInfo { Path = path, Name = "01", ProviderIds = new() { [ProviderKeys.Match] = "Audible:B0PICK0001" } }, default)).Item is { } said ? $"{said.Name ?? "-"} {said.ProductionYear}" : "empty";
var voiceNames = new List<string>();
foreach (var item in new[] { voiceParts[0], voiceDisc, voiceOne, voiceLoose }) { voiceNames.Add(await VoiceNamed(item.Path)); }
Check("online titles: a file of a book of several keeps its own name, a book of one file gets the match's title", voiceNames.SequenceEqual(new[] { "- 2011", "- 2011", "Pick Title 2011", "Pick Title 2011" }), string.Join(" | ", voiceNames));
Jellyfin.Plugin.DogEar.Plugin.Config.UseOnlineTitles = false;
allItems.RemoveAll(i => voiceParts.Contains(i) || i == voiceDisc || i == voiceOne || i == voiceLoose);
folders.Remove(voiceFolder);
index.Invalidate();

// Its library removed and added again: Jellyfin makes the item again where it was.
var pickTracker = Tracker();
await pickTracker.StartAsync(default);
await pickTracker.MigrateAsync();
OwedMadeAgain();
OwedFilesMade();
owedFolder.DateLastRefreshed = readByJellyfin;
index.Invalidate();
await pickTracker.MigrateAsync();
await pickTracker.StopAsync(default);
await pickTracker.MigrateAsync(); // after a pass of its own still under way
Check("a book's library removed and added again: the picked match is put on the item Jellyfin made", PickOf(owedFolder) == Picked1 && owedFolder.HasImage(ImageType.Primary, 0) && !PickOwed(), PickOf(owedFolder));

// Picked while Jellyfin's scan runs, whose save of the item as it was undoes it (seen live on 12.4).
PickMatchedByItself(owedFolder);
owedFolder.ImageInfos = Array.Empty<ItemImageInfo>();
scanRunning = true;
MidLoad();
await Pick(2);
MidOverwrite();
await renames.MigrateAsync();
var pickInScan = $"{PickOf(owedFolder) == PickAuto} {PickShown()}";
scanRunning = false;
await renames.MigrateAsync();
Check("a match picked during a scan, whose save of the item as it was undoes it: the pages show it, and it is put on the item again after the scan, its cover too",
    pickInScan == "True " + PickShows.Replace("Pick Title", "Picked (6)", StringComparison.Ordinal).Replace("2011", "2012", StringComparison.Ordinal).Replace("Pick text", "Second text", StringComparison.Ordinal).Replace("Pick genre", "Second genre", StringComparison.Ordinal).Replace("Pick House B0PICK0001", "Second House B0PICK0002", StringComparison.Ordinal)
    && PickOf(owedFolder) == Picked2 && owedFolder.HasImage(ImageType.Primary, 0) && !PickOwed(), $"{pickInScan} | {PickOf(owedFolder)}");

// The book edited, with a chapter of its own.
async Task EditedWithChapter(string title, string chapter)
{
    await svc.EditAsync(OwedBook(), new EditRequest { Title = title, Author = "Pick Author", Overview = "Forgotten." }, default);
    var keys = OwedBook().FileKeys();
    overrides.Update(owedDir, o => { o!.Chapters = new ChapterEdit { Files = keys, Titles = new() { [0] = chapter } }; return o; }); // ! : just edited
}

// Picked on the renamed book before a pass, which brings its record there: the pick, with what a pick leaves of the record.
async Task<(string Title, BookOverride? Record, string? OldCopy)> PickedBeforePass(string name, int number)
{
    await EditedWithChapter("A Title Kept", "A chapter kept");
    await svc.SaveCoverAsync(OwedBook(), Png(32), default);
    var (from, copy) = (owedDir, CoverAt(overrides.Get(owedDir)?.CoverFile));
    PickRename(name);
    await Pick(number);
    await renames.MigrateAsync();
    index.Invalidate();
    return (OwedBook().Title, overrides.Get(from) is null ? overrides.Get(owedDir) : null, copy);
}

var pickEarly = await PickedBeforePass("Picked (7)", 1);
Check("a match picked on a renamed book before its record has followed it there: the pick stays, over the edit it forgets and the cover it replaces, with the book's own title and chapters",
    pickEarly.Title == "A Title Kept" && pickEarly.Record is { HasItemEdits: false, HasOwnCover: false, Chapters.Titles.Count: 1 } && PickOf(owedFolder) == Picked1 && !File.Exists(pickEarly.OldCopy) && !PickOwed(),
    $"{pickEarly.Title} {pickEarly.Record?.HasItemEdits} {pickEarly.Record?.CoverFile} {PickOf(owedFolder)} copy {File.Exists(pickEarly.OldCopy)}");
pickEarly = await PickedBeforePass("Picked (8)", 3);
Check("...one with no cover: the book's own cover follows it",
    pickEarly.Record is { HasItemEdits: false, CoverFile: not null } && owedFolder.HasImage(ImageType.Primary, 0) && lastImageType == "image/png" && File.Exists(pickEarly.OldCopy) && owedFolder.Overview == "Coverless text." && !PickOwed(),
    $"{pickEarly.Record?.CoverFile} {PickOf(owedFolder)} copy {File.Exists(pickEarly.OldCopy)}");
imageHosts.Hanging = PickHost;
pickEarly = await PickedBeforePass("Picked (9)", 1);
imageHosts.Hanging = null;
Jellyfin.Plugin.DogEar.Metadata.DownHosts.AskAgain();
Check("...one whose cover couldn't be downloaded: the book's own cover follows it",
    pickEarly.Record is { HasItemEdits: false, CoverFile: not null } && owedFolder.HasImage(ImageType.Primary, 0) && lastImageType == "image/png" && File.Exists(pickEarly.OldCopy) && PickOf(owedFolder) == Picked1 && !PickOwed(),
    $"{pickEarly.Record?.CoverFile} {PickOf(owedFolder)} copy {File.Exists(pickEarly.OldCopy)}");
await Pick(3);

// Its files converted each on their own: the folder keeps its item, and what Jellyfin's own editor has changed there since
// the pick. Combined into one file, the book has a new item, and the match is put on it.
owedFolder.Overview = "Jellyfin's own.";
foreach (var combined in new[] { false, true })
{
    using var pickCombiner = OwedConvert(combined ? Guid.NewGuid() : owedFolder.Id);
    var pickApplied = await pickCombiner.ApplyPendingAsync(index.GetBooks());
    await renames.MigrateAsync();
    Check(combined ? "a converted book with a new item: the picked match is put on it" : "a book of several files, each converted: its folder keeps its item, and the picked match isn't put over what was changed there since",
        pickApplied == 1 && owedFolder.Overview == (combined ? "Coverless text." : "Jellyfin's own.") && !PickOwed(), $"{pickApplied} {owedFolder.Overview} {PickOwed()}");
}

// A picked match that named no narrators, which the book showed all the same: its files', or its match's, asked again since.
var pickUnnamed = overrides.Get(owedDir)!.Match!.ToCandidate(); // ! : picked above
pickUnnamed.Narrators = new();
overrides.Update(owedDir, o => { o!.Match = PickedMatch.Of(pickUnnamed, coverSaved: false); return o; }); // ! : as above
var pickShown = Enumerable.Range(1, 6).Select(n => $"Voice {n}").ToArray(); // more than a match's five
using (var pickCombiner = OwedConvert(Guid.NewGuid(), narrators: pickShown))
{
    await pickCombiner.ApplyPendingAsync(index.GetBooks());
    await renames.MigrateAsync();
    var pickVoices = string.Join(",", (peopleOf.GetValueOrDefault(owedFolder.Id) ?? new()).Where(p => p.Type == PersonKind.Narrator).Select(p => p.Name));
    Check("...one that named no narrators: the ones the book showed go on with it, not none", pickVoices == string.Join(",", pickShown) && !PickOwed(), $"[{pickVoices}] {PickOwed()}");
}

// Its cover not saved at the put-back: the match goes on without it, once, and the cover once it can be saved.
await Pick();
PickRename("Picked (10)");
imageSaveFails = true;
pickSaves = SavesOf(owedFolder.Id);
await renames.MigrateAsync();
await renames.MigrateAsync();
var pickUnsaved = $"{PickOf(owedFolder) == Picked1} cover {owedFolder.HasImage(ImageType.Primary, 0)} saves {SavesOf(owedFolder.Id) - pickSaves} owed {overrides.Get(owedDir)?.Owed}";
imageSaveFails = false;
await renames.MigrateAsync();
Check("a renamed book whose match's cover can't be saved: the match put back at once and once, its cover when it can",
    pickUnsaved == "True cover False saves 1 owed Cover" && owedFolder.HasImage(ImageType.Primary, 0) && !PickOwed(), $"{pickUnsaved} | cover {owedFolder.HasImage(ImageType.Primary, 0)} owed {PickOwed()}");

// With online titles on, a title locked on the item (by an earlier edit) isn't the match's, while the match is owed either.
Jellyfin.Plugin.DogEar.Plugin.Config.UseOnlineTitles = true;
overrides.Set(owedDir, new BookOverride());
(owedFolder.Name, owedFolder.LockedFields) = ("Locked Title", new[] { MetadataField.Name });
scanRunning = true;
await Pick(2);
index.Invalidate();
var pickLocked = $"{PickOwed()} {OwedBook().Title}";
scanRunning = false;
await renames.MigrateAsync();
index.Invalidate();
Check("a match picked during a scan on a book whose title is locked: the title stays, during the scan too", pickLocked == "True Locked Title" && OwedBook().Title == "Locked Title", $"{pickLocked} | {OwedBook().Title}");
Jellyfin.Plugin.DogEar.Plugin.Config.UseOnlineTitles = false;
index.Invalidate();

// A match picked where the book has a record already, an earlier one of its file left elsewhere: that one may be the later
// of the two, and stays where it is, as without the match.
var pickCopy = $"{Root}/Pick Author/Another place";
var pickAnother = new BookOverride { Title = "Another", HasItemEdits = true, Overview = "Another's." };
pickAnother.TieTo(OwedBook().KeyAt(0));
overrides.Set(pickCopy, pickAnother);
overrides.Set(owedDir, new BookOverride { Title = "Its Own" });
await Pick();
await renames.MigrateAsync();
Check("a match picked on a book with a title of its own: another record of its file changes nothing, and isn't lost",
    overrides.Get(owedDir) is { Title: "Its Own", Match.Id: "B0PICK0001" } && overrides.Get(pickCopy) is { Title: "Another", Overview: "Another's." }, $"{overrides.Get(owedDir)?.Title} {overrides.Get(pickCopy)?.Title}");
overrides.Set(pickCopy, new BookOverride());

// Picked, renamed, edited before the pass, renamed again: one record all along, which goes where the book is changed.
overrides.Set(owedDir, new BookOverride());
await Pick();
PickRename("Picked, edited");
await svc.EditAsync(OwedBook(), new EditRequest { Title = "Edited Since", Author = "Pick Author", Overview = "Edited since." }, default);
await svc.SaveCoverAsync(OwedBook(), Png(33), default);
var (pickEditedAt, pickEditedCopy) = (owedDir, CoverAt(overrides.Get(owedDir)?.CoverFile));
PickRename("Picked, edited (1)");
await renames.MigrateAsync();
Check("a book picked, renamed, edited and renamed on before a pass: the edit and its cover over the match",
    overrides.Get(owedDir) is { Overview: "Edited since.", CoverFile: not null, Match.Id: "B0PICK0001" } && overrides.Get(pickEditedAt) is null && owedFolder.Overview == "Edited since." && File.Exists(pickEditedCopy), $"{overrides.Get(owedDir)?.Overview} {overrides.Get(pickEditedAt)?.Overview} {PickOf(owedFolder)} {File.Exists(pickEditedCopy)}");

// The same, renamed back.
overrides.Set(owedDir, new BookOverride());
await Pick();
var pickBack = Path.GetFileName(owedDir);
PickRename("Picked, away");
await svc.EditAsync(OwedBook(), new EditRequest { Title = "Edited Away", Author = "Pick Author", Overview = "Edited away." }, default);
await svc.SaveCoverAsync(OwedBook(), Png(34), default);
(pickEditedAt, pickEditedCopy) = (owedDir, CoverAt(overrides.Get(owedDir)?.CoverFile));
PickRename(pickBack);
await renames.MigrateAsync();
Check("a book picked, renamed, edited and renamed back before a pass: the edit and its cover over the match",
    overrides.Get(owedDir) is { Overview: "Edited away.", CoverFile: not null, Match.Id: "B0PICK0001" } && overrides.Get(pickEditedAt) is null && owedFolder.Overview == "Edited away." && File.Exists(pickEditedCopy), $"{overrides.Get(owedDir)?.Overview} {overrides.Get(pickEditedAt)?.Overview} {PickOf(owedFolder)} {File.Exists(pickEditedCopy)}");

// Edited with its chapters, renamed, picked, and renamed on, or back, before a pass: the pick, with the title and chapters.
foreach (var back in new[] { false, true })
{
    overrides.Set(owedDir, new BookOverride());
    PickRename("Edited, first");
    await EditedWithChapter("Edited First", "First's");
    var pickFirst = owedDir;
    PickRename("Edited, then picked");
    await Pick();
    var pickSecond = owedDir;
    PickRename(back ? "Edited, first" : "Edited, on");
    await renames.MigrateAsync();
    Check($"a book edited, renamed, picked and renamed {(back ? "back" : "on")} before a pass: the pick, with its own title and chapters",
        overrides.Get(owedDir) is { Title: "Edited First", HasItemEdits: false, Chapters.Titles.Count: 1, Match.Id: "B0PICK0001" } && PickOf(owedFolder) == Picked1
        && new[] { pickFirst, pickSecond }.All(at => at == owedDir || overrides.Get(at) is null), $"{overrides.Get(owedDir)?.Title} {overrides.Get(owedDir)?.Match?.Id} {PickOf(owedFolder)}");
}

// Edited, renamed, then edited, given a cover or its chapters before a pass: what each leaves of the rest stays.
foreach (var change in new[] { "edited again", "given a cover", "given chapters" })
{
    overrides.Set(owedDir, new BookOverride());
    PickRename("Changed, first");
    await Pick();
    await EditedWithChapter("Changed First", "First's");
    PickRename($"Changed, {change}");
    await (change switch
    {
        "edited again" => svc.EditAsync(OwedBook(), new EditRequest { Title = "Changed Again", Author = "Pick Author", Overview = "Changed again." }, default),
        "given a cover" => svc.SaveCoverAsync(OwedBook(), Png(35), default),
        _ => Task.Run(() => svc.EditChapters(OwedBook(), new ChapterEditDto[] { new() { FileIndex = 0, Title = "First's" }, new() { FileIndex = 1, Title = "Second's" } }))
    });
    await renames.MigrateAsync();
    var (changed, again) = (overrides.Get(owedDir), change == "edited again");
    Check($"a book picked, edited, renamed and {change} before a pass: one record, with all of it, on its item",
        changed?.Match?.Id == "B0PICK0001" && changed.Title == (again ? "Changed Again" : "Changed First") && owedFolder.Overview == (again ? "Changed again." : "Forgotten.")
        && changed.CoverFile is not null == (change == "given a cover") && changed.Chapters?.Titles?.Count == (change == "given chapters" ? 2 : 1) && !PickOwed(),
        $"{changed?.Match?.Id} {changed?.Title} [{owedFolder.Overview}] {changed?.CoverFile} {changed?.Chapters?.Titles?.Count} owed {PickOwed()}");
}

// The chapters of a page opened before a pass are the item's, without the book's own: a save of them is refused, and the
// book has its own title and chapters from then on.
overrides.Set(owedDir, new BookOverride());
PickRename("Chapters, first");
await EditedWithChapter("Chapters First", "First's");
PickRename("Chapters, on");
var pickPage = svc.GetChapters(OwedBook(), out _).Select(c => new ChapterEditDto { FileIndex = c.FileIndex, StartTicks = c.StartTicks, Title = c.Title }).ToList();
var pickRefused = svc.EditChapters(OwedBook(), pickPage.Select(c => new ChapterEditDto { FileIndex = c.FileIndex, StartTicks = c.StartTicks, Title = "New " + c.FileIndex }).ToList(), pickPage);
Check("a renamed book's chapters saved from a page opened before a pass: refused, as they aren't the book's own, which show from then on",
    pickRefused is not null && OwedBook().Title == "Chapters First" && svc.GetChapters(OwedBook(), out _)[0].Title == "First's", $"{pickRefused} | {OwedBook().Title} {svc.GetChapters(OwedBook(), out _)[0].Title}");

// Another copy of the book, each with a record of its own: that one deleted, this one keeps its own alone.
void PickCopyListed((Folder Folder, AudioBook[] Parts) copy, bool listed)
{
    if (listed)
    {
        folders.Add(copy.Folder);
        allItems.AddRange(copy.Parts);
    }
    else
    {
        folders.Remove(copy.Folder);
        allItems.RemoveAll(i => copy.Parts.Contains(i));
    }

    index.Invalidate();
}

overrides.Set(owedDir, new BookOverride());
PickRename("Copy one");
await Pick();
var (pickCopyDir, pickCopied) = (owedDir, (owedFolder, owedParts));
PickRename("Copy two");
PickCopyListed(pickCopied, true);
await svc.EditAsync(OwedBook(), new EditRequest { Title = "Copy Two", Author = "Pick Author", Overview = "Its own." }, default);
await renames.MigrateAsync();
PickCopyListed(pickCopied, false);
await renames.MigrateAsync();
Check("a copy of a book deleted that had a match picked: the other copy, edited, keeps its own match", overrides.Get(owedDir) is { Overview: "Its own.", Match: null } && PickOf(owedFolder).StartsWith("Audible:B0AUTO0001", StringComparison.Ordinal), PickOf(owedFolder));
overrides.Set(pickCopyDir, new BookOverride());
overrides.Set(owedDir, new BookOverride());
PickRename("Copy three");
await svc.EditAsync(OwedBook(), new EditRequest { Title = "Copy Three", Author = "Pick Author" }, default);
(pickCopyDir, pickCopied) = (owedDir, (owedFolder, owedParts));
PickRename("Copy four");
PickCopyListed(pickCopied, true);
await Pick();
await renames.MigrateAsync();
PickRename("Copy five"); // and settled there
await renames.MigrateAsync();
PickCopyListed(pickCopied, false);
await renames.MigrateAsync();
Check("a copy of a book deleted that had a title of its own: the other copy, whose match was picked, doesn't get it", overrides.Get(owedDir) is { Title: null, Match.Id: "B0PICK0001" }, overrides.Get(owedDir)?.Title);
overrides.Set(pickCopyDir, new BookOverride());

// A record of a book that is gone, whose file was as long as several of this one's (parts cut to the same length): it can't
// be told whose it is, and it stays where it is.
overrides.Set(owedDir, new BookOverride());
var (pickSizes, pickGone) = ((owedSizes[0], owedSizes[1]), $"{Root}/Pick Author/Long gone");
(owedSizes[0], owedSizes[1]) = (47_500_000, 47_500_000);
PickRename("Even parts");
var pickGoneRecord = new BookOverride { Title = "Long Gone" };
pickGoneRecord.TieTo(new FileKey(47_500_000, "part 1.mp3"));
overrides.Set(pickGone, pickGoneRecord);
await svc.SaveCoverAsync(OwedBook(), Png(36), default);
Check("a cover saved on a book with parts of one size, which a deleted book's file had too: that one's record isn't taken for its own",
    overrides.Get(owedDir) is { Title: null, CoverFile: not null } && overrides.Get(pickGone) is { Title: "Long Gone" }, overrides.Get(owedDir)?.Title);
overrides.Set(pickGone, new BookOverride());
overrides.Set(owedDir, new BookOverride());
(owedSizes[0], owedSizes[1]) = pickSizes;
PickRename("Of two sizes");

// Its file put in the folder of another book, whose own is gone and had a match picked: the moved book's record replaces
// that one.
overrides.Set(owedDir, new BookOverride());
await svc.EditAsync(OwedBook(), new EditRequest { Title = "Moved In", Author = "Pick Author", Overview = "Moved in." }, default);
var pickReplaced = new BookOverride { Match = PickedMatch.Of(new BookCandidate { Source = "Audible", Id = "B0PICK0002", Title = "Gone" }, coverSaved: false) };
pickReplaced.TieTo(new FileKey(49_500_000, "gone.mp3"));
overrides.Set($"{Root}/Pick Author/Moved in", pickReplaced);
var pickMovedFrom = owedDir;
pickTracker = Tracker();
await pickTracker.StartAsync(default);
PickRename("Moved in");
Raise("ItemAdded", new ItemChangeEventArgs { Item = owedFolder });
await pickTracker.MigrateAsync();
var pickMovedAtOnce = overrides.Get(owedDir)?.Overview; // nothing else may change in the library, for another pass
await pickTracker.StopAsync(default);
await pickTracker.MigrateAsync(); // after a pass of its own still under way
Check("a book's file put in the folder of another whose match was picked: its own record follows it whole, the other's match is forgotten",
    pickMovedAtOnce == "Moved in." && overrides.Get(owedDir) is { Overview: "Moved in.", Match: null } && overrides.Get(pickMovedFrom) is null && owedFolder.Overview == "Moved in.", $"{overrides.Get(owedDir)?.Overview} {overrides.Get(owedDir)?.Match?.Id} {overrides.Get(pickMovedFrom)?.Overview} {PickOf(owedFolder)}");

// A book that is still listed keeps its record, though the file it is tied to isn't there any more: that file was moved to a
// folder of its own, its drive is away, or it is a copy that Jellyfin hasn't seen deleted yet. On a real folder, its library
// in reach: that used to be enough to take the record.
overrides.Set(owedDir, new BookOverride());
var pickDisk = Directory.CreateTempSubdirectory().FullName;
_ = Directory.CreateDirectory($"{pickDisk}/Pick Author/On disk (1)");
libraryLocations.Add(pickDisk);
OwedRename($"{pickDisk}/Pick Author/On disk");
owedFolder.DateLastRefreshed = readByJellyfin;
await svc.EditAsync(OwedBook(), new EditRequest { Title = "Still Listed", Author = "Pick Author" }, default);
(pickCopyDir, pickCopied) = (owedDir, (owedFolder, owedParts));
OwedRename($"{pickDisk}/Pick Author/On disk (1)");
owedFolder.DateLastRefreshed = readByJellyfin;
PickCopyListed(pickCopied, true);
await Pick();
Check("a match picked on a book with the file of another that is listed still: that one keeps its record",
    overrides.Get(pickCopyDir) is { Title: "Still Listed", Match: null } && overrides.Get(owedDir) is { Title: null, Match.Id: "B0PICK0001" }, $"{overrides.Get(pickCopyDir)?.Title} {overrides.Get(owedDir)?.Title}");
PickCopyListed(pickCopied, false);
overrides.Set(pickCopyDir, new BookOverride());
overrides.Set(owedDir, new BookOverride());
OwedRename($"{Root}/Pick Author/Off that disk");
_ = libraryLocations.Remove(pickDisk);
index.Invalidate();
Directory.Delete(pickDisk, true);

// The book's item made again where it was, with these files, and a pass that sees it made.
async Task PickMadeAgain(Func<AudioBook[]> files, Action given)
{
    pickTracker = Tracker();
    await pickTracker.StartAsync(default);
    await pickTracker.MigrateAsync();
    OwedMadeAgain(told: false);
    owedFolder.Id = Guid.NewGuid(); // a pass still under way, from before, doesn't know it
    Raise("ItemAdded", new ItemChangeEventArgs { Item = owedFolder });
    given();
    owedFolder.DateLastRefreshed = readByJellyfin;
    OwedFilesMade(told: false, files());
    await pickTracker.MigrateAsync();
    await pickTracker.StopAsync(default);
    await pickTracker.MigrateAsync(); // after a pass of its own still under way
}

// Another recording put in the book's folder: a new item where the book was, matched anew. Files of it still there, one
// more beside them, are the book still.
foreach (var (what, files, stays) in new (string, Func<AudioBook[]>, bool)[]
{
    ("a book's item made again with one more file: the picked match is put on it", () => OwedParts(owedDir).Prepend(UpPart(owedDir, "00.mp3", 49_000_003)).ToArray(), true),
    ("a book's files replaced by another recording's: its new item keeps the match it was given, and the picked one is forgotten", () => new[] { UpPart(owedDir, "take 1.mp3", 49_000_001), UpPart(owedDir, "take 2.mp3", 49_000_002) }, false)
})
{
    await Pick();
    await PickMadeAgain(files, () => PickMatchedByItself(owedFolder));
    Check(what, PickOf(owedFolder) == (stays ? Picked1 : PickAuto) && overrides.Get(owedDir) is not null == stays && !PickOwed(), $"{PickOf(owedFolder)} {overrides.Get(owedDir)?.Match?.Id}");
}

// Combined into one file, and a pass comes before the conversion has moved the record to it (it waits for the file's
// length): the new item has the ids the old one had (M4bCombiner.KeepMatch), the record is still tied to a file that is
// gone. The old item had the match picked, or was still to be given it.
foreach (var given in new[] { true, false })
{
    overrides.Set(owedDir, new BookOverride());
    PickRename($"Combined, {given}"); // a book of the two files again
    await Pick();
    if (!given)
    {
        PickRename("Combined later", read: false);
        await renames.MigrateAsync();
    }

    var pickHad = given ? "Audible:B0PICK0001" : "Audible:B0AUTO0001";
    var pickWaited = PickOwed();
    var pickOnePart = UpPart(owedDir, "Combined.m4b", 49_000_004);
    (var pickLength, pickOnePart.RunTimeTicks) = (pickOnePart.RunTimeTicks, null);
    using var pickCombiner = OwedConvert(Guid.NewGuid(), pickOnePart.Path);
    await PickMadeAgain(() => new[] { pickOnePart }, () => owedFolder.SetProviderId(ProviderKeys.Match, pickHad));
    var pickUncombined = $"{owedFolder.Overview} {overrides.Get(owedDir)?.Match?.Id} {PickOwed()} {owedFolder.HasImage(ImageType.Primary, 0)}";
    pickOnePart.RunTimeTicks = pickLength;
    index.Invalidate();
    await pickCombiner.ApplyPendingAsync(index.GetBooks());
    await renames.MigrateAsync();
    Check($"a combined book, looked at before its record has followed it to the new file, {(given ? "its old item with the picked match" : "the match still owed to its old item")}: the picked match is put on it once it has",
        pickWaited != given && pickUncombined == " B0PICK0001 False False" && PickOf(owedFolder) == Picked1 && owedFolder.HasImage(ImageType.Primary, 0) && !PickOwed(), $"{pickWaited} {pickUncombined} | {PickOf(owedFolder)}");
}

allItems.RemoveAll(i => owedParts.Contains(i));
folders.Remove(owedFolder);
index.Invalidate();
await renames.MigrateAsync();

// ---------- the player's settings name only the libraries the user can open
var outsider = new User("outsider", "Default", "Default");
TestRoot.NoAccess.Add(outsider.Id);
Jellyfin.Plugin.DogEar.Api.ClientConfigDto ConfigFor(User who)
{
    var controller = new ClientController(svc, Fake<IUserManager>.Create((m, a) => m.Name == "GetUserById" ? who : Common(m, a)))
    {
        ControllerContext = new Microsoft.AspNetCore.Mvc.ControllerContext
        {
            HttpContext = new Microsoft.AspNetCore.Http.DefaultHttpContext { User = new System.Security.Claims.ClaimsPrincipal(new System.Security.Claims.ClaimsIdentity(new[] { new System.Security.Claims.Claim("Jellyfin-UserId", who.Id.ToString()) }, "test")) }
        }
    };
    return controller.GetClientConfig().Value!;
}
Check("client settings: the user's audiobook library is listed", ConfigFor(user).LibraryIds.Contains(libId));
Check("client settings: a user without access gets neither its id nor its name", ConfigFor(outsider) is { LibraryIds.Length: 0, LibraryName: null });
Check("client settings: smart rewind's steps, as the server's", ConfigFor(user).SmartRewindSteps is { Length: 6 } steps
    && steps.All(st => SmartRewind.Seconds(TimeSpan.FromSeconds(st[0]), true, 0) == st[1] && (st[0] == 0 || SmartRewind.Seconds(TimeSpan.FromSeconds(st[0] - 1), true, 0) != st[1])));

// ---------- the Audible id field: audiobooks and the audiobook libraries' folders only
var audibleId = new AudibleExternalId(index);
Check("audible id: on audiobooks and book folders", audibleId.Supports(phm) && audibleId.Supports(againFolder));
Check("audible id: not on a TV series or another library's folder", !audibleId.Supports(new MediaBrowser.Controller.Entities.TV.Series { Path = Root + "/Not A Series" }) && !audibleId.Supports(new Folder { Path = "/media/Movies/Some Film" }));

// ---------- an API key is no user: Jellyfin gives its requests an empty id (CustomAuthenticationHandler.cs v12.4 line 64), and
// throws when asked for the user with it (UserManager.cs lines 123-128)
{
    var keyUsers = Fake<IUserManager>.Create((m, a) => m.Name == "GetUserById" ? (Guid)a![0]! == Guid.Empty ? throw new ArgumentException("Guid can't be empty") : user : Common(m, a));
    var byKey = Fakes.RequestOf(Guid.Empty);
    string Answer<T>(Func<Microsoft.AspNetCore.Mvc.ActionResult<T>> request)
    {
        try
        {
            var answer = request();
            return answer.Result?.GetType().Name ?? answer.Value?.GetType().Name ?? "nothing";
        }
        catch (ArgumentException ex)
        {
            return ex.Message;
        }
    }

    var keyBooks = new BooksController(svc, keyUsers, library, displayPrefsMgr, news, NullLogger<BooksController>.Instance) { ControllerContext = byKey };
    var keyClient = new ClientController(svc, keyUsers) { ControllerContext = byKey };
    var (keyList, keyBook, keyConfig) = (Answer(() => keyBooks.GetBooks(null, null, null, null, null)), Answer(() => keyBooks.GetBook(phm.Id)), Answer(keyClient.GetClientConfig));
    Check("API key: a request that needs a user is told so, a 401", keyList == "UnauthorizedResult" && keyBook == "UnauthorizedResult", $"{keyList} {keyBook}");
    Check("API key: the player's settings answer it, with no library", keyConfig == nameof(ClientConfigDto) && keyClient.GetClientConfig().Value!.LibraryIds.Length == 0, keyConfig);
}

// ---------- cached metadata answers past their time are dropped, not kept until the cache fills
ResponseCache.Clear();
ResponseCache.Lifetime = TimeSpan.FromMilliseconds(50);
ResponseCache.Set("https://example.org/a", "{}");
await Task.Delay(100);
Check("response cache: an expired answer is dropped where it's found", ResponseCache.TryGet("https://example.org/a") is null && ResponseCache.Count == 0);
ResponseCache.Lifetime = TimeSpan.FromMinutes(30);

// ---------- "not found" is remembered (an ASIN Audnexus doesn't know), a server error isn't
ResponseCache.Clear();
var audnexus = new StatusHandler(u => u.Host == "api.audnex.us"
    ? (u.AbsolutePath.Contains("B0DOWN", StringComparison.Ordinal) ? System.Net.HttpStatusCode.ServiceUnavailable : System.Net.HttpStatusCode.NotFound)
    : System.Net.HttpStatusCode.OK, """{"product":{"asin":"B0UNKNOWN1","title":"From the Catalog"}}""");
var missAudible = new AudibleSource(Http(audnexus), NullLogger<AudibleSource>.Instance);
var fromCatalog = await missAudible.GetAsync("B0UNKNOWN1", default);
await missAudible.GetAsync("B0UNKNOWN1", default);
Check("not found: Audible's catalog answers, and Audnexus is asked once, not on every refresh",
    fromCatalog?.Title == "From the Catalog" && audnexus.Calls("api.audnex.us") == 1, audnexus.Calls("api.audnex.us").ToString());
await missAudible.GetAsync("B0DOWN0000", default);
await missAudible.GetAsync("B0DOWN0000", default);
Check("a server error isn't remembered: Audnexus is asked again once it's back", audnexus.Calls("api.audnex.us") == 3, audnexus.Calls("api.audnex.us").ToString());
ResponseCache.Clear();
await missAudible.GetAsync("B0UNKNOWN1", default);
Check("not found: forgotten with the cache", audnexus.Calls("api.audnex.us") == 4);

// ---------- a lookup that failed isn't one that found nothing (dogear-bug-metadata-failed-lookup)
// The identified book's record can't be asked (503) while a search answers another edition: the match stays the admin's.
var (lookupMatchBefore, lookupOverviewBefore) = (againFolder.GetProviderId(ProviderKeys.Match), againFolder.Overview);
againFolder.SetProviderId(ProviderKeys.Match, "OpenLibrary:OL42W");
againFolder.Overview = "Identified by hand.";
index.Invalidate();
var lookupDir = Directory.CreateTempSubdirectory().FullName;
var lookupState = new ScanState(PathsAt(lookupDir), NullLogger<ScanState>.Instance);
var recordDown = true;
var lookupHttp = new AnswerHandler(u => u.AbsolutePath switch
{
    "/works/OL42W.json" => recordDown ? (System.Net.HttpStatusCode.ServiceUnavailable, string.Empty) : (System.Net.HttpStatusCode.OK, """{"title":"Ancillary Justice","description":"The right edition."}"""),
    "/works/OL7W.json" => (System.Net.HttpStatusCode.OK, """{"title":"Ancillary Justice","description":"Another edition."}"""),
    "/search.json" => (System.Net.HttpStatusCode.OK, """{"docs":[{"key":"/works/OL7W","title":"Ancillary Justice","author_name":["Ann Leckie"],"cover_i":77}]}"""),
    _ => (System.Net.HttpStatusCode.NotFound, string.Empty)
});
ResponseCache.Clear();
var lookupMeta = MetaWith(lookupHttp);
var lookupProc = new BookProcessor(lookupMeta, overrides, chapterMgr, lookupState, NullLogger<BookProcessor>.Instance);
await lookupProc.FillMetadataAsync(index.GetBook(relisten.Id)!, true, default);
Check("a stored match that can't be asked: the book keeps it, not the best of a search",
    againFolder.GetProviderId(ProviderKeys.Match) == "OpenLibrary:OL42W" && againFolder.Overview == "Identified by hand.", $"{againFolder.GetProviderId(ProviderKeys.Match)} {againFolder.Overview}");
// The same for a one-file book, through Jellyfin's refresh: the provider throws, as Jellyfin then keeps what the book
// has, where an empty answer to "replace all metadata" erases it (MetadataService.cs v12.4 lines 902-906).
var lookupProvider = new AudioBookProvider(lookupMeta, index, covers, scanState, NullLogger<AudioBookProvider>.Instance);
async Task<string> Asked<T>(Func<Task<T>> ask, Func<T, string> say)
{
    try { return say(await ask()); } catch (Exception ex) { return "threw " + ex.GetType().Name; }
}
AudioBookProvider ProviderWith(System.Net.Http.HttpMessageHandler openLibrary, System.Net.Http.HttpMessageHandler? audible = null, System.Net.Http.HttpMessageHandler? iTunes = null) =>
    new(MetaWith(openLibrary, audible, iTunes), index, covers, scanState, NullLogger<AudioBookProvider>.Instance);
// The covers the provider offers the book, by address.
Task<string> CoversOffered(Dictionary<string, string> ids, System.Net.Http.HttpMessageHandler openLibrary, System.Net.Http.HttpMessageHandler? audible = null, System.Net.Http.HttpMessageHandler? iTunes = null)
{
    ResponseCache.Clear();
    var item = new AudioBook { Id = Guid.NewGuid(), Path = againFolder.Path + "/01 Part 1.mp3", Name = "Ancillary Justice", ProviderIds = ids };
    return Asked(() => ProviderWith(openLibrary, audible, iTunes).GetImages(item, default), r => string.Join(",", r.Select(i => i.Url)));
}

var lookupIds = new Dictionary<string, string> { [ProviderKeys.Match] = "OpenLibrary:OL42W" };
var lookupInfo = new SongInfo { Path = againFolder.Path + "/01 Part 1.mp3", Name = "Ancillary Justice", ProviderIds = lookupIds };
var lookupAnswer = await Asked(() => lookupProvider.GetMetadata(lookupInfo, default), r => r.Item?.GetProviderId(ProviderKeys.Match) ?? "empty");
var lookupImages = await CoversOffered(lookupIds, lookupHttp);
Check("a stored match that can't be asked: Jellyfin's refresh is told so, and offered no other edition's fields or cover",
    lookupAnswer.StartsWith("threw", StringComparison.Ordinal) && lookupImages.Length == 0, $"{lookupAnswer} | {lookupImages}");
// A part of a book outside a series folder keeps its number in its name; the sources, which don't know it, are asked
// without it, by Jellyfin's refresh and by the scan. A title edited in DogEar is asked for as it is.
var partAsked = "";
ResponseCache.Clear();
await ProviderWith(new AnswerHandler(u => { partAsked += u.AbsolutePath == "/search.json" ? u.Query : ""; return (System.Net.HttpStatusCode.OK, """{"docs":[]}"""); }))
    .GetMetadata(new SongInfo { Path = Root + "/Stephen King/It, Part 2/01.mp3", Name = "01" }, default);
Check("a part of a book: the sources are asked for the book, without the part's number", partAsked.Contains("&title=It&", StringComparison.Ordinal), partAsked);
Book PartBook(string title, bool inSeries = false) => new() { Key = "part", Id = Guid.NewGuid(), LibraryIds = [libId], Representative = ch[0], Files = [ch[0]], Title = title, FolderTitle = "It, Part 2", SeriesFromFolders = inSeries, FolderSeries = inSeries ? "Series" : null };
Check("...by the scan too; an edited title, or one in a series folder, is asked for as it is",
    PartBook("It, Part 2").SearchTitle == "It" && PartBook("It, Part 3").SearchTitle == "It, Part 3" && PartBook("It, Part 2", true).SearchTitle == "It, Part 2");
// The search found the match itself: its cover is the book's own, and is offered (alone).
var ownHttp = new AnswerHandler(u => u.AbsolutePath == "/search.json"
    ? (System.Net.HttpStatusCode.OK, """{"docs":[{"key":"/works/OL7W","title":"Ancillary Justice","author_name":["Ann Leckie"],"cover_i":77},{"key":"/works/OL8W","title":"Ancillary Justice","author_name":["Ann Leckie"],"cover_i":88}]}""")
    : (System.Net.HttpStatusCode.ServiceUnavailable, string.Empty));
var ownImages = await CoversOffered(new() { [ProviderKeys.Match] = "OpenLibrary:OL8W" }, ownHttp);
Check("a stored match that can't be asked, but that the search found: its own cover is offered, and no other", ownImages == "https://covers.openlibrary.org/b/id/88-L.jpg", ownImages);

// Not its fields: the search's copy can lack some, which the refresh would erase.
var thinAudible = new AnswerHandler(u => u.AbsolutePath == "/1.0/catalog/products"
    ? (System.Net.HttpStatusCode.OK, """{"products":[{"asin":"B0PICKED01","title":"Ancillary Justice","authors":[{"name":"Ann Leckie"}],"publisher_summary":"No publisher."}]}""")
    : (System.Net.HttpStatusCode.ServiceUnavailable, string.Empty));
ResponseCache.Clear();
var thinInfo = new SongInfo { Path = lookupInfo.Path, Name = lookupInfo.Name, ProviderIds = new() { [ProviderKeys.Match] = "Audible:B0PICKED01" } };
var thinAnswer = await Asked(() => ProviderWith(ownHttp, thinAudible).GetMetadata(thinInfo, default), r => $"{r.Item?.GetProviderId(ProviderKeys.Match)} {r.Item?.Overview}");
Check("...but not its fields: the refresh is told the match couldn't be asked, and keeps what the book has", thinAnswer == "threw SourceUnavailableException", thinAnswer);

// The book's ASIN is another edition's (an earlier match's), and only that one is in the search: no cover is offered.
var oldAudible = new RouteHandler(new Dictionary<string, string>
{
    ["/1.0/catalog/products"] = """{"products":[{"asin":"B0OLD00001","title":"Ancillary Justice","authors":[{"name":"Ann Leckie"}],"product_images":{"500":"https://m.media-amazon.com/images/I/old.jpg"}}]}"""
});
var oldImages = await CoversOffered(new() { [ProviderKeys.Match] = "OpenLibrary:OL9W", [ProviderKeys.Audible] = "B0OLD00001" }, ownHttp, oldAudible);
Check("a stored match that can't be asked, and a search that found only the book's older ASIN: no cover is offered", oldImages.Length == 0, oldImages);

// iTunes searches by words, so another author's book of the same title can come first: no match, nor its cover, which
// Jellyfin's automatic refresh would save. The author's own, found after it, is the match.
RouteHandler ITunesFinds(params (int Id, string Author)[] found) => new(new Dictionary<string, string>
{
    ["/search"] = "{\"results\":[" + string.Join(",", found.Select(f => $$"""{"collectionId":{{f.Id}},"collectionName":"Ancillary Justice","artistName":"{{f.Author}}","artworkUrl100":"https://is1-ssl.mzstatic.com/{{f.Id}}/100x100bb.jpg"}""")) + "]}"
});
async Task<string> MatchAndCovers(System.Net.Http.HttpMessageHandler openLibrary, System.Net.Http.HttpMessageHandler iTunes)
{
    ResponseCache.Clear();
    var match = await Asked(() => MetaWith(openLibrary, iTunes: iTunes).FindBestAsync("Ancillary Justice", "Ann Leckie", null, default), r => r.Match?.MatchId ?? "none");
    return match + " | " + await CoversOffered(new(), openLibrary, iTunes: iTunes);
}

RouteHandler OpenLibraryFinds(string title, string author) => new(new Dictionary<string, string>
{
    ["/search.json"] = $$"""{"docs":[{"key":"/works/OL5W","title":"{{title}}","author_name":["{{author}}"],"cover_i":55}]}"""
});
var nothingFound = new NotFoundHandler();
var otherAuthor = await MatchAndCovers(nothingFound, ITunesFinds((5, "Danielle Steel")));
Check("only another author's book of the same title found: no match, and its cover isn't offered", otherAuthor == "none | ", otherAuthor);
var bothAuthors = await MatchAndCovers(nothingFound, ITunesFinds((5, "Danielle Steel"), (7, "A. Leckie")));
Check("the author's own book found after it: that one is the match, its cover the first",
    bothAuthors.StartsWith("iTunes:7 | https://is1-ssl.mzstatic.com/7/", StringComparison.Ordinal), bothAuthors);
// Open Library was asked for the author, and answers by the name it keeps: a pen name's, or another script's.
var otherName = await MatchAndCovers(OpenLibraryFinds("Ancillary Justice", "Danielle Steel"), nothingFound);
Check("a source that keeps to the author asked for: matched under another name of theirs", otherName == "OpenLibrary:OL5W | https://covers.openlibrary.org/b/id/55-L.jpg", otherName);
// The author's other book, too far off to match (0.67): with no match, its cover would become this book's.
var siblingBook = await MatchAndCovers(OpenLibraryFinds("Ancillary", "Ann Leckie"), nothingFound);
Check("only the author's other book found: no match, and its cover isn't offered", siblingBook == "none | ", siblingBook);

// A match in a source the admin took out of the settings is still the book's match: down, the book is left as it is too.
var sourcesWere = Jellyfin.Plugin.DogEar.Plugin.Config.MetadataSources;
Jellyfin.Plugin.DogEar.Plugin.Config.MetadataSources = new[] { "OpenLibrary" };
var offIds = new Dictionary<string, string> { [ProviderKeys.Match] = "Audible:B0OFF00001", [ProviderKeys.Audible] = "B0OFF00001" };
Task<string> OffMatch(StatusHandler audible)
{
    ResponseCache.Clear();
    return Asked(() => MetaWith(lookupHttp, audible).FindBestAsync("Ancillary Justice", "Ann Leckie", offIds, default), r => r.Match?.MatchId ?? "none");
}

var offDown = await OffMatch(new StatusHandler(_ => System.Net.HttpStatusCode.TooManyRequests, string.Empty));
Check("a stored match whose source is switched off and down: the book is left as it is", offDown == "threw SourceUnavailableException", offDown);
// Its source answers that it has no such record: the book is searched for, once the record was asked for.
var goneAudible = new StatusHandler(_ => System.Net.HttpStatusCode.Gone, string.Empty);
var offGone = await OffMatch(goneAudible);
Jellyfin.Plugin.DogEar.Plugin.Config.MetadataSources = sourcesWere;
Check("...and once its source answers that it has no such record, the book is searched for", offGone == "OpenLibrary:OL7W", offGone);
Check("...the record asked for once, not again by the ASIN that names it", goneAudible.Calls("api.audnex.us") == 1, goneAudible.Calls("api.audnex.us").ToString());

// A field that can't be read (half a surrogate pair, which JsonElement.GetString refuses) costs the record that field alone.
ResponseCache.Clear();
var brokenHttp = new AnswerHandler(u => (System.Net.HttpStatusCode.OK, u.AbsolutePath == "/search.json" ? """{"docs":[]}""" : """{"title":"Ancillary Justice","description":"\ud83d"}"""));
var brokenMatch = await Asked(() => MetaWith(brokenHttp).FindBestAsync("Ancillary Justice", "Ann Leckie", lookupIds, default), r => $"{r.Match?.MatchId} '{r.Match?.Title}' '{r.Match?.Description}'");
Check("a stored match with a field that can't be read: matched, without that field", brokenMatch == "OpenLibrary:OL42W 'Ancillary Justice' ''", brokenMatch);
// An answer in a character set .NET doesn't know can't be read at all: the match couldn't be asked.
ResponseCache.Clear();
var charsetMatch = await Asked(() => MetaWith(new AnswerHandler(_ => (System.Net.HttpStatusCode.OK, "{}"), "application/json; charset=no-such-set")).FindBestAsync("Ancillary Justice", "Ann Leckie", lookupIds, default), r => r.Match?.MatchId ?? "none");
Check("a stored match answered in an unknown character set: as one that couldn't be asked", charsetMatch == "threw SourceUnavailableException", charsetMatch);
// A work merged into another answers with where it went, a deleted one with that: records of no book, which blanked it.
async Task<string> Work(string id, int hops = 0)
{
    ResponseCache.Clear();
    var http = new AnswerHandler(u => (System.Net.HttpStatusCode.OK, u.AbsolutePath switch
    {
        "/search.json" => """{"docs":[]}""",
        "/works/OL1DELETED.json" => """{"type":{"key":"/type/delete"},"key":"/works/OL1DELETED"}""",
        "/works/OL2AUTHOR.json" => """{"type":{"key":"/type/redirect"},"location":"/authors/OL1A"}""",
        "/works/OL9W.json" => """{"type":{"key":"/type/work"},"title":"Ancillary Justice","description":"The kept record."}""",
        var path => $$"""{"type":{"key":"/type/redirect"},"location":"/works/{{(path == "/works/OL0W.json" ? "OL9W" : "OL" + (int.Parse(path[9..^6]) - 1) + "W")}}"}""",
    }));
    return await Asked(() => MetaWith(http).GetByMatchIdAsync("OpenLibrary:" + id, default), r => r is null ? "none" : $"{r.MatchId} {r.Title}: {r.Description}");
}

var works = (await Work("OL0W"), await Work("OL2W"), await Work("OL3W"), await Work("OL1DELETED"), await Work("OL2AUTHOR"));
const string KeptWork = "OpenLibrary:OL9W Ancillary Justice: The kept record.";
Check("an Open Library work merged into another is that one, up to three merges on", (works.Item1, works.Item2, works.Item3) == (KeptWork, KeptWork, "none"), works.ToString());
Check("...and one deleted, or merged into no work, is no record", (works.Item4, works.Item5) == ("none", "none"), works.ToString());
// Audible sends its whole description only when it is asked for by name; without, there is the cut-off one.
async Task<string?> Described(string audnexus, string catalog)
{
    ResponseCache.Clear();
    var http = new AnswerHandler(u => u.Host == "api.audnex.us" ? (audnexus.Length == 0 ? System.Net.HttpStatusCode.NotFound : System.Net.HttpStatusCode.OK, audnexus)
        : (System.Net.HttpStatusCode.OK, "{\"product\":{\"asin\":\"B0DESCRIBE\",\"title\":\"T\",\"merchandising_summary\":\"Cut off...\"" + (u.Query.Contains("product_extended_attrs", StringComparison.Ordinal) ? catalog : string.Empty) + "}}"));
    return (await new AudibleSource(Http(http), NullLogger<AudibleSource>.Instance).GetAsync("B0DESCRIBE", default))?.Description;
}

var described = (await Described("", ""","publisher_summary":"<p>All of it.</p>" """), await Described("", ""","publisher_summary":"<p> </p>" """),
    await Described("""{"asin":"B0DESCRIBE","title":"T","summary":"<p></p>","description":"The short one."}""", ""), await Described("""{"asin":"B0DESCRIBE","title":"T","summary":"<p></p>"}""", ""));
Check("a book only Audible's catalog has gets its whole description", described.Item1 == "All of it.", described.Item1);
Check("a description with no words in it is none: the short one is taken, if there is one", (described.Item2, described.Item3, described.Item4) == ("Cut off...", "The short one.", null), described.ToString());
// A start that isn't a number cost Audible's whole list.
async Task<string> Starts(string chaptersJson)
{
    ResponseCache.Clear();
    var http = new AnswerHandler(_ => (System.Net.HttpStatusCode.OK, "{\"chapters\":[" + chaptersJson + "]}"));
    return await Asked(() => new AudibleSource(Http(http), NullLogger<AudibleSource>.Instance).GetChaptersAsync("B0STARTS01", default), r => string.Join(",", r.Select(c => c.StartMs)));
}

var starts = await Starts("""{"startOffsetMs":0,"lengthMs":30000},{"startOffsetMs":"30000","lengthMs":30000},{"startOffsetMs":null,"startOffsetSec":60,"lengthMs":50500},{"startOffsetMs":"x"},{"startOffsetMs":null},{"startOffsetSec":130},{"startOffsetMs":140000.5},7""");
Check("Audible chapters: a start that can't be read is where the chapter before ends, or its seconds, and costs no other", starts == "0,30000,60000,110500,130000,140000", starts);
ResponseCache.Clear();
// The same in one result of a search: the others are still offered.
var brokenSearch = await Asked(() => MetaWith(new AnswerHandler(_ => (System.Net.HttpStatusCode.OK, """{"docs":[{"key":"/works/OL9W","title":"\ud83d"},{"key":"/works/OL7W","title":"Ancillary Justice","author_name":["Ann Leckie","\ud83d"]}]}"""))).SearchAsync("Ancillary Justice", "Ann Leckie", default),
    r => string.Join(",", r.Select(c => c.MatchId + " " + string.Join("+", c.Authors))));
Check("a search with a result that can't be read: the others are offered", brokenSearch == "OpenLibrary:OL7W Ann Leckie", brokenSearch);

ResponseCache.Clear();
recordDown = false;
await lookupProc.FillMetadataAsync(index.GetBook(relisten.Id)!, true, default);
Check("...and once it answers, the book gets its own match's record", againFolder.GetProviderId(ProviderKeys.Match) == "OpenLibrary:OL42W" && againFolder.Overview == "The right edition.", $"{againFolder.GetProviderId(ProviderKeys.Match)} {againFolder.Overview}");

// A search a source failed in is held back for a while, in memory; one every source answered, for the 7 days ScanState
// keeps. Told apart by a processor made anew on the same state, as after a restart.
againFolder.ProviderIds.Remove(ProviderKeys.Match);
againFolder.ProviderIds.Remove(ProviderKeys.Audible);
againFolder.Overview = null;
index.Invalidate();
var lookupBook = index.GetBook(relisten.Id)!;
async Task<(int Once, int Twice, int Restarted)> Searches(System.Net.HttpStatusCode status)
{
    using var state = new ScanState(PathsAt(Directory.CreateTempSubdirectory().FullName), NullLogger<ScanState>.Instance);
    var http = new StatusHandler(u => u.AbsolutePath == "/search.json" ? status : System.Net.HttpStatusCode.NotFound, string.Empty);
    BookProcessor Made() => new(MetaWith(http), overrides, chapterMgr, state, NullLogger<BookProcessor>.Instance);
    async Task<int> After(BookProcessor by)
    {
        ResponseCache.Clear();
        await by.FillMetadataAsync(lookupBook, false, default);
        return http.Calls("openlibrary.org");
    }

    var first = Made();
    return (await After(first), await After(first), await After(Made()));
}

var (searchFailed, searchEmpty) = (await Searches(System.Net.HttpStatusCode.TooManyRequests), await Searches(System.Net.HttpStatusCode.NotFound));
Check("a search that failed is held back for a while, not stored as one that found nothing", searchFailed == (1, 1, 2) && searchEmpty == (1, 1, 1), $"{searchFailed} {searchEmpty}");

// The same for a new one-file book, which Jellyfin's refresh asks the provider for once, whatever came of it
// (MetadataService.cs v12.4 line 223): the scans ask again, held back the same way, until the source answers.
var newOne = Ab($"{Root}/Ann Leckie/Provenance/Provenance.m4b", 500, mixed: false, name: "Provenance");
newOne.Size = 88_000_009;
allItems.Add(newOne);
index.Invalidate();
async Task<string> NewOne(System.Net.HttpStatusCode duringRefresh, bool locked = false, bool cover = false, bool lockedDuring = false)
{
    var stateDir = PathsAt(Directory.CreateTempSubdirectory().FullName);
    var state = new ScanState(stateDir, NullLogger<ScanState>.Instance);
    var search = duringRefresh;
    var asked = 0;
    var scanning = false;
    var http = new AnswerHandler(u =>
    {
        asked += u.AbsolutePath == "/search.json" ? 1 : 0;
        newOne.IsLocked |= scanning && lockedDuring && u.AbsolutePath == "/works/OL11W.json";
        return u.AbsolutePath switch
        {
            "/search.json" => (search, search == System.Net.HttpStatusCode.OK ? """{"docs":[{"key":"/works/OL11W","title":"Provenance","author_name":["Ann Leckie"],"cover_i":111}]}""" : string.Empty),
            "/works/OL11W.json" => (System.Net.HttpStatusCode.OK, """{"title":"Provenance","description":"Ingray frees a thief.","subjects":["Space opera"],"covers":[111]}"""),
            _ => (System.Net.HttpStatusCode.NotFound, string.Empty)
        };
    });
    var service = MetaWith(http);
    newOne.ProviderIds = new Dictionary<string, string>();
    newOne.Overview = null;
    newOne.ImageInfos = cover ? new[] { new ItemImageInfo { Path = "/embedded.jpg", Type = ImageType.Primary } } : Array.Empty<ItemImageInfo>();
    newOne.IsLocked = false;
    newOne.Genres = new[] { "Audiobook" }; // from the file's tags, as Jellyfin reads them
    peopleOf[newOne.Id] = new List<PersonInfo> { new() { Name = "Leckie, Ann", Type = Jellyfin.Data.Enums.PersonKind.Author } };
    keepPeople.Add(newOne.Id);
    ResponseCache.Clear();
    Task<MetadataResult<AudioBook>> Refresh() => new AudioBookProvider(service, index, covers, state, NullLogger<AudioBookProvider>.Instance)
        .GetMetadata(new SongInfo { Path = newOne.Path, Name = newOne.Name, ProviderIds = new() }, default);
    var refreshed = await Refresh();
    if (duringRefresh != System.Net.HttpStatusCode.NotFound)
    {
        // Refreshed by hand once the source answers, a refresh that then fails before Jellyfin saves: still to be asked for.
        search = System.Net.HttpStatusCode.OK;
        ResponseCache.Clear();
        await Refresh();
        search = duringRefresh;
        asked = 1;
    }

    state.Dispose(); // saved, and read again: a restart between the refresh and the scans
    using var restarted = new ScanState(stateDir, NullLogger<ScanState>.Instance);
    var processor = new BookProcessor(service, overrides, chapterMgr, restarted, NullLogger<BookProcessor>.Instance);
    newOne.IsLocked = locked;
    scanning = true;
    index.Invalidate();
    var steps = new List<string> { refreshed.HasMetadata ? "found" : "empty" };
    foreach (var step in new[] { "scan", "scan", "back", "daily", "daily" })
    {
        ResponseCache.Clear();
        if (step == "back")
        {
            search = System.Net.HttpStatusCode.OK;
        }
        else if (step == "daily")
        {
            processor.AskFailedAgain();
        }

        await processor.FillMetadataAsync(index.GetBook(newOne.Id)!, false, default);
        steps.Add($"{asked}{(newOne.Overview is null ? string.Empty : "+")}");
        if (lockedDuring && newOne.IsLocked)
        {
            (newOne.IsLocked, lockedDuring) = (false, false); // and unlocked before the next run
        }
    }

    newOne.IsLocked = false;
    keepPeople.Remove(newOne.Id);
    return string.Join(' ', steps);
}

var newDown = await NewOne(System.Net.HttpStatusCode.TooManyRequests);
Check("a new one-file book whose search failed: searched for again by the scans, held back between daily runs, and filled in once the source answers",
    newDown == "empty 2 2 2 4+ 4+" && newOne.GetProviderId(ProviderKeys.Match) == "OpenLibrary:OL11W" && newOne.HasImage(ImageType.Primary, 0), newDown);
Check("...nothing it had replaced: its genre, author", string.Join(",", newOne.Genres) == "Audiobook" && AuthorsOf(newOne) == "Leckie, Ann", $"{string.Join(",", newOne.Genres)} {AuthorsOf(newOne)}");
var newCovered = await NewOne(System.Net.HttpStatusCode.TooManyRequests, cover: true);
Check("...or cover", newCovered == newDown && newOne.GetImagePath(ImageType.Primary, 0) == "/embedded.jpg", $"{newCovered} {newOne.GetImagePath(ImageType.Primary, 0)}");
var newUnknown = await NewOne(System.Net.HttpStatusCode.NotFound);
Check("...one every source answered for isn't searched for again", newUnknown == "empty 1 1 1 1 1", newUnknown);
// Until the settings change: then the scans ask once with the new ones, held back while the source is down, and fill it in.
async Task<string> NewOneUnmatched(bool changedBack = false)
{
    using var state = new ScanState(PathsAt(Directory.CreateTempSubdirectory().FullName), NullLogger<ScanState>.Instance);
    var (threshold, search, detail, asked) = (Jellyfin.Plugin.DogEar.Plugin.Config.MatchThreshold, System.Net.HttpStatusCode.OK, System.Net.HttpStatusCode.ServiceUnavailable, 0);
    var http = new AnswerHandler(u =>
    {
        asked += u.AbsolutePath == "/search.json" ? 1 : 0; // each search, and once with each record
        return u.AbsolutePath switch
        {
            "/search.json" => (search, """{"docs":[{"key":"/works/OL11W","title":"Provenance of the Lost","author_name":["Ann Leckie"]}]}"""),
            "/works/OL11W.json" => (detail, """{"title":"Provenance of the Lost","description":"Ingray frees a thief."}"""),
            _ => (System.Net.HttpStatusCode.NotFound, string.Empty)
        };
    });
    var service = MetaWith(http);
    (newOne.ProviderIds, newOne.Overview) = (new Dictionary<string, string>(), null);
    index.Invalidate();
    ResponseCache.Clear();
    await new AudioBookProvider(service, index, covers, state, NullLogger<AudioBookProvider>.Instance)
        .GetMetadata(new SongInfo { Path = newOne.Path, Name = newOne.Name, ProviderIds = new() }, default);
    var processor = new BookProcessor(service, overrides, chapterMgr, state, NullLogger<BookProcessor>.Instance);
    var steps = new List<string>();
    async Task Scan()
    {
        index.Invalidate(); // as Jellyfin tells of the last write
        ResponseCache.Clear();
        processor.AskFailedAgain();
        await processor.FillMetadataAsync(index.GetBook(newOne.Id)!, false, default);
        steps.Add($"{asked}{(newOne.HasProviderId(ProviderKeys.Match) ? "m" : string.Empty)}{(newOne.Overview is null ? string.Empty : "+")}");
    }

    await Scan();
    if (!changedBack)
    {
        Jellyfin.Plugin.DogEar.Plugin.Config.MatchThreshold = 0.99; // still nothing, and asked once
        await Scan();
        await Scan();
    }

    (Jellyfin.Plugin.DogEar.Plugin.Config.MatchThreshold, search) = (0.3, System.Net.HttpStatusCode.TooManyRequests);
    await Scan();
    search = System.Net.HttpStatusCode.OK; // matched, but its record can't be asked: again, until it can
    await Scan();
    detail = System.Net.HttpStatusCode.OK;
    Jellyfin.Plugin.DogEar.Plugin.Config.MatchThreshold = changedBack ? threshold : 0.3;
    await Scan();
    Jellyfin.Plugin.DogEar.Plugin.Config.MatchThreshold = threshold;
    return string.Join(' ', steps);
}

var newSettings = await NewOneUnmatched();
Check("...until the settings change: then it is, until the sources answer", newSettings == "1 2 2 3 5m 6m+", newSettings);
var settingsBack = await NewOneUnmatched(changedBack: true);
Check("...also when they are changed back before its match's record could be asked", settingsBack == "1 2 4m 5m+", settingsBack);
var newLocked = await NewOne(System.Net.HttpStatusCode.TooManyRequests, locked: true);
Check("...nor one locked in Jellyfin since", newLocked == "empty 1 1 1 1 1", newLocked);
var newLockedDuring = await NewOne(System.Net.HttpStatusCode.TooManyRequests, lockedDuring: true);
Check("...one locked while it is looked up isn't written, and is looked up again once unlocked", newLockedDuring == "empty 2 2 2 4 6+", newLockedDuring);
libraryOptions.TypeOptions = new[] { new MediaBrowser.Model.Configuration.TypeOptions { Type = "AudioBook", MetadataFetchers = new[] { "Another" } } };
var newSwitchedOff = await NewOne(System.Net.HttpStatusCode.TooManyRequests);
libraryOptions.TypeOptions = new[] { new MediaBrowser.Model.Configuration.TypeOptions { Type = "AudioBook", MetadataFetchers = new[] { "DogEar" } } };
var newSwitchedOn = await NewOne(System.Net.HttpStatusCode.TooManyRequests);
libraryOptions.TypeOptions = Array.Empty<MediaBrowser.Model.Configuration.TypeOptions>();
Check("...nor is one searched for once DogEar is switched off in its library's metadata sources", newSwitchedOff == "empty 1 1 1 1 1" && newSwitchedOn == newDown, $"{newSwitchedOff} | {newSwitchedOn}");
var onlineTitlesWere = Jellyfin.Plugin.DogEar.Plugin.Config.UseOnlineTitles;
Jellyfin.Plugin.DogEar.Plugin.Config.UseOnlineTitles = true;
newOne.Name = "provenance_64k";
await NewOne(System.Net.HttpStatusCode.TooManyRequests);
Jellyfin.Plugin.DogEar.Plugin.Config.UseOnlineTitles = onlineTitlesWere;
Check("...with online titles asked for in the settings, it gets the match's, as any book does", newOne.Name == "Provenance", newOne.Name);
allItems.Remove(newOne);
index.Invalidate();

// Audible's chapters: a failed read isn't stored as "checked"; it is asked again after a while (or a restart). "Not
// found" is an answer, and is stored.
var chapterItem = Ab($"{Root}/Chapter Author/Chapter Book/chapter.m4b", 60, mixed: false, name: "Chapter Book");
chapterItem.Size = 88_000_008;
chapterItem.SetProviderId(ProviderKeys.Audible, "B0CHAPTER1");
allItems.Add(chapterItem);
index.Invalidate();
var chapterBook = index.FindByAnyId(chapterItem.Id)!;
var chaptersWere = Jellyfin.Plugin.DogEar.Plugin.Config.UseAudibleChapters;
Jellyfin.Plugin.DogEar.Plugin.Config.UseAudibleChapters = true;
var chapterStatus = System.Net.HttpStatusCode.ServiceUnavailable;
var chapterHttp = new StatusHandler(_ => chapterStatus, string.Empty);
int ChapterCalls() => chapterHttp.Calls("api.audnex.us");
BookProcessor ChapterProc() => new(MetaWith(new NotFoundHandler(), chapterHttp), overrides, chapterMgr, lookupState, NullLogger<BookProcessor>.Instance);

ResponseCache.Clear();
var chapterProc = ChapterProc();
await chapterProc.FillChaptersAsync(chapterBook, default);
await chapterProc.FillChaptersAsync(chapterBook, default);
var chapterCallsDown = ChapterCalls(); // the next scan, moments later, doesn't ask a service that is down
await ChapterProc().FillChaptersAsync(chapterBook, default);
var chapterCallsLater = ChapterCalls();
chapterStatus = System.Net.HttpStatusCode.NotFound;
await ChapterProc().FillChaptersAsync(chapterBook, default);
ResponseCache.Clear();
await ChapterProc().FillChaptersAsync(chapterBook, default);
Check("Audible chapters: a failed read is asked again later, a \"not found\" isn't", (chapterCallsDown, chapterCallsLater, ChapterCalls()) == (1, 2, 3), $"{chapterCallsDown} {chapterCallsLater} {ChapterCalls()}");
Jellyfin.Plugin.DogEar.Plugin.Config.UseAudibleChapters = chaptersWere;
allItems.Remove(chapterItem);
againFolder.Overview = lookupOverviewBefore;
if (lookupMatchBefore is not null)
{
    againFolder.SetProviderId(ProviderKeys.Match, lookupMatchBefore);
}

index.Invalidate();
ResponseCache.Clear();
lookupState.Dispose();
Directory.Delete(lookupDir, true);

var swept = new Jellyfin.Plugin.DogEar.Storage.ExpiringCache<string, string>(TimeSpan.FromMilliseconds(50), 10);
swept.Set("a", "x");
await Task.Delay(400);
Check("expiring cache: swept on its own once expired (a scan's answers don't stay after it)", swept.Count == 0, swept.Count.ToString());
var capped = new Jellyfin.Plugin.DogEar.Storage.ExpiringCache<string, string>(TimeSpan.FromHours(1), 8);
for (var i = 0; i < 9; i++)
{
    capped.Set("k" + i, "x");
    await Task.Delay(2); // distinct times, so "oldest" is well defined
}

Check("expiring cache: full, the oldest go first", capped.Count <= 8 && !capped.TryGet("k0", out _) && capped.TryGet("k8", out _), capped.Count.ToString());

// ---------- data files: an unreadable one is kept aside, not overwritten by the next save
var brokenPath = Path.Combine(tmp, "Audiobooks", "broken-test.json");
File.WriteAllText(brokenPath, "{ not json");
var brokenFile = new Jellyfin.Plugin.DogEar.Storage.JsonFile(paths, "broken-test.json", NullLogger.Instance);
Check("unreadable data file: read as empty, kept aside", brokenFile.Read<Dictionary<string, int>>() is null && !File.Exists(brokenPath)
    && Directory.GetFiles(Path.Combine(tmp, "Audiobooks"), "broken-test.json.unreadable-*").Length == 1);
brokenFile.Write("{\"a\":1}");
Check("unreadable data file: the copy survives the next save", Directory.GetFiles(Path.Combine(tmp, "Audiobooks"), "broken-test.json.unreadable-*").Length == 1 && brokenFile.Read<Dictionary<string, int>>()?["a"] == 1);
Release(brokenFile);

// ---------- edits: the store hands out copies
overrides.Set("/copy/test", new BookOverride { Title = "Stored", Genres = new[] { "A" } });
var copied = overrides.Get("/copy/test")!;
copied.Title = "Changed, not saved";
copied.Genres![0] = "B";
Check("overrides: changing what Get returned changes nothing stored", overrides.Get("/copy/test") is { Title: "Stored", Genres: ["A"] });
overrides.Set("/copy/test", new BookOverride()); // empty: removed again

// ---------- Recently Added exclusions: what earlier versions added to users' lists is taken out again, and nothing added
Jellyfin.Plugin.DogEar.Configuration.UserExclusions[] Excluded(params User[] of) => of.Select(u => new Jellyfin.Plugin.DogEar.Configuration.UserExclusions { UserId = u.Id, LibraryIds = new[] { libId } }).ToArray();
var otherLib = Guid.NewGuid();
var userConfig = new UserConfiguration { LatestItemsExcludes = new[] { otherLib } };
var userUpdates = 0;
var failUserUpdates = false;
var integUsers = Fake<IUserManager>.Create((m, a) => m.Name switch
{
    "GetUsers" => new[] { user },
    "GetUserDto" => new MediaBrowser.Model.Dto.UserDto { Configuration = new UserConfiguration { LatestItemsExcludes = userConfig.LatestItemsExcludes } },
    "UpdateConfigurationAsync" when ++userUpdates > 0 && failUserUpdates => throw new InvalidOperationException("database is locked"),
    "UpdateConfigurationAsync" => Record(() => userConfig = (UserConfiguration)a![1]!),
    _ => Common(m, a)
});
var integ = new LibraryIntegration(integUsers, index, NullLogger<LibraryIntegration>.Instance);
var integConfig = new Jellyfin.Plugin.DogEar.Configuration.PluginConfiguration { HideNativeRecentlyAdded = true };
var configSaves = 0;
Task Integrate(bool uninstall) => integ.ApplyAsync(() => integConfig, record =>
{
    integConfig.ExcludedForUsers = record;
    configSaves++;
}, uninstall);
await Integrate(uninstall: false);
Check("recently added: the audiobook library is added to nobody's \"exclude from latest\" list",
    userConfig.LatestItemsExcludes.SequenceEqual(new[] { otherLib }) && integConfig.ExcludedForUsers.Length == 0 && userUpdates == 0 && configSaves == 0, $"{userUpdates} {configSaves}");
foreach (var uninstalling in new[] { false, true })
{
    (userConfig, integConfig.ExcludedForUsers, configSaves, userUpdates) = (new UserConfiguration { LatestItemsExcludes = new[] { otherLib, libId } }, Excluded(user), 0, 0);
    await Integrate(uninstalling);
    await Integrate(uninstalling);
    Check((uninstalling ? "uninstall" : "recently added, after an update") + ": the plugin's own exclusion is taken out once, the user's own kept, the record emptied",
        userConfig.LatestItemsExcludes.SequenceEqual(new[] { otherLib }) && integConfig.ExcludedForUsers.Length == 0 && configSaves == 1 && userUpdates == 1, $"{string.Join(",", userConfig.LatestItemsExcludes)} {configSaves} {userUpdates}");
}

(userConfig, integConfig.ExcludedForUsers, failUserUpdates) = (new UserConfiguration { LatestItemsExcludes = new[] { libId } }, Excluded(user), true);
await Integrate(uninstall: false);
var keptOnRecord = integConfig.ExcludedForUsers is [{ LibraryIds: [var keptLib] }] && keptLib == libId;
failUserUpdates = false;
await Integrate(uninstall: false);
Check("recently added: an exclusion that couldn't be taken out stays on record, and the next pass takes it out",
    keptOnRecord && userConfig.LatestItemsExcludes.Length == 0 && integConfig.ExcludedForUsers.Length == 0, $"{keptOnRecord} {userConfig.LatestItemsExcludes.Length}");

// a user who had excluded the audiobook library themselves keeps it, whatever the plugin does
userConfig = new UserConfiguration { LatestItemsExcludes = new[] { libId } };
await Integrate(uninstall: false);
await Integrate(uninstall: true);
Check("their own exclusion, not on record: kept by a pass and by an uninstall", userConfig.LatestItemsExcludes.SequenceEqual(new[] { libId }));

// ---------- speed and voice boost: kept per user and book, the default from the last speed picked
var setBook = index.FindByAnyId(hp[2].Id)!;
var fresh0 = svc.ToDetail(setBook, user).Settings;
store.SaveSettings(user.Id, setBook.Id, 1.25, 1.25, null, setBook.KeyAt(0));
store.SaveSettings(user.Id, setBook.Id, null, null, true, null);
var other = new User("other", "Default", "Default");
Check("settings: none at first, then speed and boost kept together", fresh0 is { Speed: null, Boost: null } && svc.ToDetail(setBook, user).Settings is { Speed: 1.25, Boost: true, DefaultSpeed: 1.25 });
Check("settings: the default speed goes to books without their own", svc.ToDetail(index.FindByAnyId(hp[1].Id)!, user).Settings is { Speed: null, DefaultSpeed: 1.25 });
Check("settings: per user", store.GetSettings(other.Id, setBook.Id) is ({ Speed: null }, null));
store.Flush();
var storeAgain = new ProgressStore(paths, NullLogger<ProgressStore>.Instance);
Check("settings: saved with progress", storeAgain.GetSettings(user.Id, setBook.Id) is ({ Speed: 1.25, Boost: true }, 1.25));
storeAgain.Dispose();
var renamedAway = Guid.NewGuid();
store.SaveSettings(user.Id, renamedAway, 2.0, null, null, null);
store.Flush();
var movedOnto = store.MoveSettings(user.Id, renamedAway, setBook.Id, null); // onto a book with its own: it keeps them
store.Flush();
var storeMoved = new ProgressStore(paths, NullLogger<ProgressStore>.Instance);
Check("settings: moved onto a book with its own, the old ones are gone from the file too", movedOnto == 0 && storeMoved.GetSettings(user.Id, renamedAway).Book.Speed is null
    && storeMoved.GetSettings(user.Id, setBook.Id).Book.Speed == 1.25, storeMoved.GetSettings(user.Id, renamedAway).Book.Speed?.ToString());
storeMoved.Dispose();
store.SaveSleep(user.Id, "30", 22);
store.SaveSleep(user.Id, "chapter", null);
Check("sleep timer: the last choice and the bedtime hour, the user's for every book", svc.ToDetail(index.FindByAnyId(hp[1].Id)!, user).Settings is { SleepTimer: "chapter", BedtimeHour: 22 }
    && store.GetSleep(other.Id) == (null, null));
store.SaveSleep(user.Id, null, -1);
Check("sleep timer: bedtime off, the choice kept", store.GetSleep(user.Id) == ("chapter", null));

// ---------- bookmarks: capped per user and book
var capBook = Guid.NewGuid();
for (var i = 0; i < ProgressStore.MaxBookmarksPerBook; i++) { store.AddBookmark(user.Id, capBook, 0, i, null); }
Check("bookmarks: capped per book", store.AddBookmark(user.Id, capBook, 0, 1, "one too many") is null && store.GetBookmarks(user.Id, capBook).Count == ProgressStore.MaxBookmarksPerBook);

// ---------- 1.8.2: the home rows learn the user's Jellyfin section order
var homeWithOrder = (controller.GetHome(10).Result as Microsoft.AspNetCore.Mvc.OkObjectResult)?.Value as HomeDto;
Check("1.8.2: home carries the section order, stored slots over Jellyfin's defaults",
    homeWithOrder?.Sections is { } homeOrder && string.Join(",", homeOrder) == "latestmedia,resume,resumeaudio,resumeaudio,livetv,nextup,latestmedia,none,none,none",
    homeWithOrder?.Sections is null ? "null" : string.Join(",", homeWithOrder.Sections));
Check("1.8.2: read from jellyfin-web's own preferences", prefsAsked.Count > 0 && prefsAsked[^1].User == user.Id && prefsAsked[^1].Client == "emby" && prefsAsked[^1].Item == MediaBrowser.Common.Extensions.BaseExtensions.GetMD5("usersettings"));
prefsFail = true;
var homeNoOrder = (controller.GetHome(10).Result as Microsoft.AspNetCore.Mvc.OkObjectResult)?.Value as HomeDto;
Check("1.8.2: preferences unreadable: the rows still come, without an order", homeNoOrder is not null && homeNoOrder.Sections is null && homeNoOrder.ContinueListening.Count + homeNoOrder.RecentlyAdded.Count > 0);
prefsFail = false;

// ---------- the plugin itself, with its own settings file (the newcomer check below runs on its settings)
var settingsDir = Directory.CreateTempSubdirectory().FullName;
// Saved by an older version: the settings since removed (SettingsVersion until 0.8.0.0, the pre-0.5.4 exclusion list)
// are ignored.
File.WriteAllText(Path.Combine(settingsDir, "Jellyfin.Plugin.DogEar.xml"), "<?xml version=\"1.0\"?><PluginConfiguration><SkipBackSeconds>17</SkipBackSeconds>"
    + "<ExcludedFromLatestByPlugin><guid>" + Guid.NewGuid() + "</guid></ExcludedFromLatestByPlugin><SettingsVersion>2</SettingsVersion><CardSize>large</CardSize></PluginConfiguration>");
var settingsPaths = Fake<IApplicationPaths>.Create((m, a) => m.Name is "get_PluginConfigurationsPath" or "get_PluginsPath" ? settingsDir : Common(m, a));
var xmlFiles = Fake<MediaBrowser.Model.Serialization.IXmlSerializer>.Create((m, a) =>
{
    switch (m.Name)
    {
        case "DeserializeFromFile":
            using (var s = File.OpenRead((string)a![1]!))
            {
                return new System.Xml.Serialization.XmlSerializer((Type)a[0]!).Deserialize(s);
            }
        case "SerializeToFile":
            using (var s = File.Create((string)a![1]!))
            {
                new System.Xml.Serialization.XmlSerializer(a[0]!.GetType()).Serialize(s, a[0]);
            }
            return null;
        default:
            return Common(m, a);
    }
});
var dogEarPlugin = new Jellyfin.Plugin.DogEar.Plugin(settingsPaths, xmlFiles, Fake<MediaBrowser.Common.Plugins.IPluginManager>.Create(Common), NullLogger<Jellyfin.Plugin.DogEar.Plugin>.Instance);
Check("plugin: its settings read from its own file, settings since removed ignored", dogEarPlugin.Configuration.SkipBackSeconds == 17 && dogEarPlugin.Configuration.CardSize == "large"
    && Jellyfin.Plugin.DogEar.Plugin.Instance == dogEarPlugin);

// ---------- Recently Added's record, with settings saved while a pass empties it, and a pass that waits for another (with
// the plugin's own settings)
var midUser = new User("mid", "Default", "Default");
var midConfig = new UserConfiguration { LatestItemsExcludes = new[] { libId } };
var midUpdates = 0;
TaskCompletionSource? midHold = null; // Jellyfin's save of the user's settings waits for it: the pass is part-way
var midUsers = Fake<IUserManager>.Create((m, a) => m.Name switch
{
    "GetUsers" => new[] { midUser },
    "GetUserDto" => new MediaBrowser.Model.Dto.UserDto { Configuration = new UserConfiguration { LatestItemsExcludes = midConfig.LatestItemsExcludes } },
    "UpdateConfigurationAsync" when ++midUpdates > 0 => (midHold?.Task ?? Task.CompletedTask).ContinueWith(_ => { midConfig = (UserConfiguration)a![1]!; }, TaskScheduler.Default),
    _ => Common(m, a)
});
var midIntegration = new LibraryIntegration(midUsers, index, NullLogger<LibraryIntegration>.Instance);
// The settings as the settings page sends them: what it read, with its changes.
Jellyfin.Plugin.DogEar.Configuration.PluginConfiguration FromPage(Action<Jellyfin.Plugin.DogEar.Configuration.PluginConfiguration> change)
{
    var read = JsonSerializer.Deserialize<Jellyfin.Plugin.DogEar.Configuration.PluginConfiguration>(JsonSerializer.Serialize(dogEarPlugin.Configuration))!;
    change(read);
    return read;
}

bool OnRecord(User of) => dogEarPlugin.Configuration.ExcludedForUsers.Any(r => r.UserId == of.Id);
dogEarPlugin.SaveExcludedForUsers(Excluded(midUser));
var pageRead = FromPage(c => c.SkipBackSeconds = 19); // read before the pass, with the record in it
var midRecordedBefore = OnRecord(midUser) && pageRead.ExcludedForUsers.Length == 1;
midHold = new TaskCompletionSource();
var midPass = midIntegration.ApplyAsync();
var midWaiting = midIntegration.ApplyAsync(); // queued behind it: a library's change, say
dogEarPlugin.UpdateConfiguration(pageRead);
midHold.SetResult();
await Task.WhenAll(midPass, midWaiting);
Check("recently added: settings saved while a pass runs stay, with the record emptied, in the plugin and its file; a pass that waited for it finds nothing left to do",
    midRecordedBefore && midConfig.LatestItemsExcludes.Length == 0 && midUpdates == 1 && dogEarPlugin.Configuration.SkipBackSeconds == 19 && !OnRecord(midUser)
    && !File.ReadAllText(Path.Combine(settingsDir, "Jellyfin.Plugin.DogEar.xml")).Contains(midUser.Id.ToString(), StringComparison.Ordinal), $"{midRecordedBefore} {midUpdates}");
dogEarPlugin.UpdateConfiguration(FromPage(c => { c.SkipBackSeconds = 18; c.ExcludedForUsers = Excluded(midUser); }));
Check("recently added: settings from a page read before the pass ended don't bring its record back (the record is the plugin's own)",
    dogEarPlugin.Configuration.SkipBackSeconds == 18 && !OnRecord(midUser));
dogEarPlugin.UpdateConfiguration(FromPage(c => { c.SkipBackSeconds = 17; c.HideNativeRecentlyAdded = true; }));
await LibraryRenameTests.Run(Check, dogEarPlugin, overrides);
LatestRowsTests.Run(Check, dogEarPlugin, overrides);
LibraryFollowTests.Run(Check, dogEarPlugin);

// ---------- stored data: what stays as it is when a read fails (pins, before the read rule changes how files are read)
// Each in a data folder of its own. A file held open with FileShare.None, as another process holding it or a stalled
// mount would: on Linux .NET's lock stops every other open of it, and doesn't stop a rename.
string DataDirWith(params (string Name, string Text)[] files)
{
    var dir = Directory.CreateTempSubdirectory("abp-stored").FullName;
    Directory.CreateDirectory(Path.Combine(dir, "Audiobooks"));
    foreach (var (name, text) in files)
    {
        File.WriteAllText(Path.Combine(dir, "Audiobooks", name), text);
    }

    return dir;
}

IApplicationPaths PathsAt(string dir) => Fake<IApplicationPaths>.Create((m, a) => m.Name == "get_PluginConfigurationsPath" ? dir : Common(m, a));
FileStream Hold(string dir, string name) => new(Path.Combine(dir, "Audiobooks", name), FileMode.Open, FileAccess.ReadWrite, FileShare.None);
string[] KeptAside(string dir, string name) => Directory.GetFiles(Path.Combine(dir, "Audiobooks"), name + ".unreadable-*");

var noFileDir = DataDirWith();
using (var noFileStore = new ProgressStore(PathsAt(noFileDir), NullLogger<ProgressStore>.Instance))
{
    var startedEmpty = noFileStore.Get(user.Id, phm.Id) is null;
    noFileStore.Set(user.Id, phm.Id, 1234, false, null);
    noFileStore.Flush();
    Check("stored data: a store with no file starts fresh and saves",
        startedEmpty && File.ReadAllText(Path.Combine(noFileDir, "Audiobooks", "progress.json")).Contains(user.Id.ToString(), StringComparison.Ordinal));
}

var corruptDir = DataDirWith(("progress.json", "{ not json"));
using (var corruptStore = new ProgressStore(PathsAt(corruptDir), NullLogger<ProgressStore>.Instance))
{
    var startedFresh = corruptStore.Get(user.Id, phm.Id) is null && KeptAside(corruptDir, "progress.json").Length == 1;
    corruptStore.Set(user.Id, phm.Id, 1234, false, null);
    corruptStore.Flush();
    Check("stored data: a store's broken file is kept aside, the store starts fresh and saves",
        startedFresh && KeptAside(corruptDir, "progress.json").Length == 1
        && File.ReadAllText(Path.Combine(corruptDir, "Audiobooks", "progress.json")).Contains(user.Id.ToString(), StringComparison.Ordinal));
}

// The library list read again once its minute is up (here the cached list made older by hand), and that read failing:
// the list read before stays.
var librariesBefore = index.GetLibraries().Select(l => l.Id).ToList();
var cachedLibraries = typeof(BookIndex).GetField("_libraries", BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(index)!;
cachedLibraries.GetType().GetField("<Read>k__BackingField", BindingFlags.Instance | BindingFlags.NonPublic)!.SetValue(cachedLibraries, DateTime.UtcNow.AddHours(-1));
failVirtualFolders = true;
var librariesDuring = index.GetLibraries().Select(l => l.Id).ToList();
failVirtualFolders = false;
Check("stored data: a failed read of the library list keeps the list read before", librariesBefore.Count == 1 && librariesDuring.SequenceEqual(librariesBefore), string.Join(",", librariesDuring));

// Jellyfin's own Mark played and Play from beginning, through a book's progress whose file is held at start: they write
// Jellyfin's played flag and place, as playback does.
var leaver = new User("leaver", "Default", "Default");
var leaverConfig = new UserConfiguration { LatestItemsExcludes = new[] { libId } };
var leaverUsers = Fake<IUserManager>.Create((m, a) => m.Name switch
{
    "GetUsers" => new[] { leaver },
    "GetUserDto" => new MediaBrowser.Model.Dto.UserDto { Configuration = leaverConfig },
    "UpdateConfigurationAsync" => Record(() => leaverConfig = (UserConfiguration)a![1]!),
    _ => Common(m, a)
});
var leaverIntegration = new LibraryIntegration(leaverUsers, index, NullLogger<LibraryIntegration>.Instance);
dogEarPlugin.SaveExcludedForUsers(Excluded(leaver));
var leaverAdded = OnRecord(leaver);
var heldDir = DataDirWith(("progress.json", "{}"));
using (var heldProgress = Hold(heldDir, "progress.json"))
using (var heldStore = new ProgressStore(PathsAt(heldDir), NullLogger<ProgressStore>.Instance))
{
    var heldSvc = new BookService(index, heldStore, userDataMgr, chapterMgr, sessions, library, images, providers, covers, overrides, watch, listening, NullLogger<BookService>.Instance);
    heldSvc.JustFinishedLifetime = TimeSpan.Zero;
    var heldListener = new User("held-listener", "Default", "Default");
    heldSvc.MarkFinished(phmBook, heldListener, byHand: false);
    var finishedThen = userData.TryGetValue((heldListener.Id, phm.Id), out var heldFinished) && heldFinished.Played;
    heldSvc.AwaitStartOver(phmBook, heldListener, "dev1");
    heldSvc.StartedPlaying(phmBook, heldListener, "dev1");
    var restarted = userData[(heldListener.Id, phm.Id)] is { Played: false, PlaybackPositionTicks: 0 };
    Check("stored data: with the progress file held, the player's finish and Play from beginning write Jellyfin's played flag and place",
        finishedThen && restarted, $"{finishedThen} {restarted}");

    // The uninstall takes out the Recently Added exclusions DogEar added, whatever data file is held.
    typeof(LibraryIntegration).GetMethod("OnUninstalling", BindingFlags.Instance | BindingFlags.NonPublic)!.Invoke(leaverIntegration, new object?[] { null, EventArgs.Empty });
    Check("stored data: with the progress file held, an uninstall takes out the exclusions DogEar added",
        leaverAdded && !leaverConfig.LatestItemsExcludes.Contains(libId) && !OnRecord(leaver),
        $"{leaverAdded} {string.Join(",", leaverConfig.LatestItemsExcludes)}");
}

// Settings that are there but broken, with no copy beside them: the plugin runs on the defaults until an admin saves,
// and an edit goes through meanwhile, saved, as on any settings.
var brokenSettingsDir = Directory.CreateTempSubdirectory("abp-settings").FullName;
File.WriteAllText(Path.Combine(brokenSettingsDir, "Jellyfin.Plugin.DogEar.xml"), "<PluginConfiguration><SkipBackSeconds>");
var brokenSettingsPaths = Fake<IApplicationPaths>.Create((m, a) => m.Name is "get_PluginConfigurationsPath" or "get_PluginsPath" ? brokenSettingsDir : Common(m, a));
var brokenSettingsPlugin = new Jellyfin.Plugin.DogEar.Plugin(brokenSettingsPaths, xmlFiles, Fake<MediaBrowser.Common.Plugins.IPluginManager>.Create(Common), NullLogger<Jellyfin.Plugin.DogEar.Plugin>.Instance);
var pinItem = Ab($"{Root}/Pin Author/Pinned Book/Pinned Book.m4b", 60, mixed: false, name: "Pinned Book");
pinItem.Size = 77_000_001;
allItems.Add(pinItem);
index.Invalidate();
var pinBook = index.FindByAnyId(pinItem.Id)!;
await svc.EditAsync(pinBook, new EditRequest { Title = "Pinned Book", Overview = "Edited on broken settings." }, default);
Check("stored data: broken settings with no copy: an edit is saved",
    brokenSettingsPlugin.SettingsUnread && pinItem.Overview == "Edited on broken settings." && overrides.Get(pinBook.Key) is not null && !overrides.Unsaved, pinItem.Overview);
typeof(Jellyfin.Plugin.DogEar.Plugin).GetProperty(nameof(Jellyfin.Plugin.DogEar.Plugin.Instance))!.SetValue(null, dogEarPlugin);
((object)brokenSettingsPlugin as IDisposable)?.Dispose();
allItems.Remove(pinItem);
overrides.Set(pinBook.Key, new BookOverride());
index.Invalidate();

// ---------- listening history: time listened, finishes, stats
var t0 = new DateTime(2026, 3, 15, 12, 0, 0, DateTimeKind.Utc);
long Sec(double seconds) => TimeSpan.FromSeconds(seconds).Ticks;
Check("listened: the time between two playing reports", ListeningCounter.Listened(t0, Sec(60), false, t0.AddSeconds(10), Sec(70)) == TimeSpan.FromSeconds(10));
Check("listened: at 2x, still the clock's time", ListeningCounter.Listened(t0, 0, false, t0.AddSeconds(10), Sec(20)) == TimeSpan.FromSeconds(10));
Check("listened: nothing after a paused report", ListeningCounter.Listened(t0, 0, true, t0.AddSeconds(10), Sec(10)) == TimeSpan.Zero);
Check("listened: nothing over a long silence", ListeningCounter.Listened(t0, 0, false, t0.AddMinutes(6), Sec(360)) == TimeSpan.Zero);
Check("listened: nothing for a seek, forward or back", ListeningCounter.Listened(t0, 0, false, t0.AddSeconds(10), Sec(300)) == TimeSpan.Zero && ListeningCounter.Listened(t0, Sec(300), false, t0.AddSeconds(10), Sec(240)) == TimeSpan.Zero);
Check("listened: buffering counts only what played", ListeningCounter.Listened(t0, 0, false, t0.AddSeconds(10), Sec(1)) == TimeSpan.FromSeconds(4));

var logDir = Directory.CreateTempSubdirectory().FullName;
var logPaths = Fake<IApplicationPaths>.Create((m, a) => m.Name == "get_PluginConfigurationsPath" ? logDir : Common(m, a));
var log = new ListeningLog(logPaths, NullLogger<ListeningLog>.Instance);
var (bookA, bookB, bookC) = (Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid());
var keyA = new FileKey(123_456, "a.m4b");
var nowUtc = DateTime.UtcNow;
var lastHour = new DateTime(nowUtc.Year, nowUtc.Month, nowUtc.Day, nowUtc.Hour, 0, 0, DateTimeKind.Utc).AddHours(-1);
string HourOf(int plus) => ListeningLog.HourKey(lastHour.AddHours(plus));
log.Add(user.Id, bookA, lastHour.AddMinutes(50), lastHour.AddMinutes(70), keyA);
var snap = log.Snapshot(user.Id);
Check("log: time split over the hours it spans", snap.Hours[HourOf(0)][bookA] == 600 && snap.Hours[HourOf(1)][bookA] == 600, string.Join(",", snap.Hours.Select(h => h.Key + "=" + h.Value[bookA])));
log.Add(user.Id, bookA, lastHour, lastHour.AddMinutes(59));
Check("log: an hour holds at most an hour", log.Snapshot(user.Id).Hours[HourOf(0)][bookA] == 3600);
snap.Hours.Clear();
Check("log: a snapshot is a copy", log.Snapshot(user.Id).Hours.Count == 2);
for (var i = 0; i < 10; i++)
{
    log.Add(user.Id, bookB, lastHour.AddMinutes(30).AddMilliseconds(250 * i), lastHour.AddMinutes(30).AddMilliseconds(250 * (i + 1))); // a fading sleep timer's reports
}

var bookU = Guid.NewGuid();
log.Finish(user.Id, bookU, nowUtc.AddDays(-30));
log.Add(user.Id, bookU, lastHour.AddMinutes(40), lastHour.AddMinutes(41), heard: TimeSpan.FromSeconds(150));
Check("log: what is heard of a finished book counts in book time", log.ListenedSinceFinished(user.Id, bookU) == 150);
log.Finish(user.Id, bookU, nowUtc, undoable: true);
Check("log: a finish undone soon after: gone, and what was heard before it counts again",
    log.UndoFinish(user.Id, bookU, TimeSpan.FromMinutes(10)) && log.TimesFinished(user.Id, bookU) == 1 && log.ListenedSinceFinished(user.Id, bookU) == 150
    && !log.UndoFinish(user.Id, bookU, TimeSpan.FromMinutes(10)));
log.Finish(user.Id, bookU, nowUtc.AddMinutes(-11), undoable: true);
Check("log: ...not one marked longer ago", !log.UndoFinish(user.Id, bookU, TimeSpan.FromMinutes(10)) && log.TimesFinished(user.Id, bookU) == 2);
// Marked by hand in the book's second file, at its minute 100, and reopened by a play
bool GoneWhenReopened(int file, double minutes, int markedMinutesAgo = 1)
{
    var bookM = Guid.NewGuid();
    log.Finish(user.Id, bookM, DateTime.UtcNow.AddMinutes(-markedMinutesAgo), undoable: true, from: (1, TimeSpan.FromMinutes(100).Ticks));
    var gone = log.Reopened(user.Id, bookM, (file, TimeSpan.FromMinutes(minutes).Ticks), TimeSpan.FromMinutes(10));
    return gone == (log.TimesFinished(user.Id, bookM) == 0) ? gone : throw new InvalidOperationException("one answer");
}

Check("log: a finish marked by hand goes when a play puts the place back where it was, a rewind before, or further on", GoneWhenReopened(1, 100) && GoneWhenReopened(1, 98) && GoneWhenReopened(1, 101) && GoneWhenReopened(2, 1));
Check("log: ...and stays when one starts again short of there, or much later", !GoneWhenReopened(1, 97) && !GoneWhenReopened(0, 200) && !GoneWhenReopened(1, 101, markedMinutesAgo: 11));
Check("log: reports a fraction of a second apart add up", log.Snapshot(user.Id).Hours[HourOf(0)][bookB] == 2, log.Snapshot(user.Id).Hours[HourOf(0)][bookB].ToString());
log.Finish(user.Id, bookA, nowUtc.AddDays(-30));
log.Finish(user.Id, bookA, nowUtc.AddDays(-60));
Check("log: finishes counted, oldest first", log.TimesFinished(user.Id, bookA) == 2 && log.Snapshot(user.Id).Finished[bookA] is [var f1, var f2] && f1 < f2);
log.Add(user.Id, bookB, lastHour.AddMinutes(10), lastHour.AddMinutes(20));
log.Finish(user.Id, bookB, nowUtc);
log.MoveBook(bookA, bookB, keyA);
var merged = log.Snapshot(user.Id);
Check("log: moving a book merges its time and finishes into the new id",
    log.TimesFinished(user.Id, bookA) == 0 && log.TimesFinished(user.Id, bookB) == 3 && merged.Hours[HourOf(0)][bookB] == 3600 && merged.Hours[HourOf(1)][bookB] == 600
    && !merged.Hours.Values.Any(h => h.ContainsKey(bookA)) && log.KnownBooks().SequenceEqual(new[] { (bookB, (FileKey?)keyA) }),
    string.Join(",", log.KnownBooks()));
log.Add(user.Id, bookC, nowUtc - ListeningLog.Kept - TimeSpan.FromDays(1), nowUtc - ListeningLog.Kept - TimeSpan.FromDays(1) + TimeSpan.FromMinutes(10), new FileKey(9, "c.mp3"));
log.Flush();
var logAgain = new ListeningLog(logPaths, NullLogger<ListeningLog>.Instance);
Check("log: saved, hours past a year dropped, and a book with nothing left forgotten",
    logAgain.TimesFinished(user.Id, bookB) == 3 && logAgain.Snapshot(user.Id).Hours.Count == 2 && logAgain.KnownBooks().SequenceEqual(new[] { (bookB, (FileKey?)keyA) }),
    string.Join(",", logAgain.KnownBooks()));
log.Dispose();
logAgain.Dispose();

var day0 = new DateTime(2026, 3, 15, 0, 0, 0, DateTimeKind.Utc);
var hist = new UserListening();
void Heard(UserListening h, DateTime at, Guid book, int seconds) { var k = ListeningLog.HourKey(at); if (!h.Hours.TryGetValue(k, out var d)) { h.Hours[k] = d = new(); } d[book] = seconds; }
Heard(hist, day0.AddHours(10), bookA, 1200);             // today
Heard(hist, day0.AddDays(-1).AddHours(20), bookB, 600);  // yesterday
Heard(hist, day0.AddDays(-2).AddHours(9), bookA, 30);    // too little for a streak day
for (var d = 3; d <= 5; d++) { Heard(hist, day0.AddDays(-d).AddHours(9), bookA, 100); }
Heard(hist, day0.AddDays(-20).AddHours(9), bookB, 50);   // last month
Heard(hist, new DateTime(2025, 12, 31, 12, 0, 0, DateTimeKind.Utc), bookA, 3600); // last year
hist.Finished[bookA] = new() { new DateTime(2025, 6, 1, 0, 0, 0, DateTimeKind.Utc), new DateTime(2026, 1, 2, 0, 0, 0, DateTimeKind.Utc) };
hist.Finished[bookB] = new() { new DateTime(2026, 3, 1, 0, 0, 0, DateTimeKind.Utc) };
var (st, topBooks) = ListeningStats.Compute(hist, TimeZoneInfo.Utc, day0.AddHours(15));
Check("stats: today, the last 7 days, this month, this year, everything",
    st is { TodaySeconds: 1200, WeekSeconds: 2130, MonthSeconds: 2130, YearSeconds: 2180, TotalSeconds: 5780 },
    $"{st.TodaySeconds} {st.WeekSeconds} {st.MonthSeconds} {st.YearSeconds} {st.TotalSeconds}");
Check("stats: streaks need a minute a day", st is { CurrentStreakDays: 2, LongestStreakDays: 3 }, $"{st.CurrentStreakDays} {st.LongestStreakDays}");
Check("stats: the last 30 days, oldest first", st.Days.Count == 30 && st.Days[^1] is { Date: "2026-03-15", Seconds: 1200 } && st.Days[0].Date == "2026-02-14" && st.Days[^3].Seconds == 30);
Check("stats: finished per year, newest first", st.FinishedPerYear.Select(y => (y.Year, y.Count)).SequenceEqual(new[] { (2026, 2), (2025, 1) }), string.Join(",", st.FinishedPerYear.Select(y => (y.Year, y.Count))));
Check("stats: this month's books, most first", topBooks.SequenceEqual(new[] { (bookA, 1530L), (bookB, 600L) }), string.Join(",", topBooks));
Check("stats: before listening today, the streak runs to yesterday", ListeningStats.Compute(hist, TimeZoneInfo.Utc, day0.AddDays(1).AddHours(8)).Stats.CurrentStreakDays == 2
    && ListeningStats.Compute(hist, TimeZoneInfo.Utc, day0.AddDays(2).AddHours(8)).Stats.CurrentStreakDays == 0);
var lateNight = new UserListening();
Heard(lateNight, day0.AddHours(-1), bookA, 300); // 23:00 UTC the day before: 01:00 at UTC+2
Check("stats: days in the listener's time zone", ListeningStats.Compute(lateNight, ListeningStats.Zone(null, 120), day0.AddHours(15)).Stats.TodaySeconds == 300
    && ListeningStats.Compute(lateNight, TimeZoneInfo.Utc, day0.AddHours(15)).Stats.TodaySeconds == 0);
Check("stats: the zone by name, else by offset, else UTC",
    ListeningStats.Zone("Europe/Berlin", 0).Id == "Europe/Berlin" && ListeningStats.Zone(null, 330).BaseUtcOffset == TimeSpan.FromMinutes(330)
    && ListeningStats.Zone("Nowhere/Atlantis", -300).BaseUtcOffset == TimeSpan.FromHours(-5) && ListeningStats.Zone(null, null) == TimeZoneInfo.Utc && ListeningStats.Zone(" ", 5000) == TimeZoneInfo.Utc);
var yearOneFinish = new UserListening();
yearOneFinish.Finished[bookA] = new List<DateTime> { ResumeCalculator.PlayedWithoutDate, day0 }; // 0.9.5.0 dated a finish so
var yearOneRows = ListeningStats.Compute(yearOneFinish, TimeZoneInfo.Utc, day0.AddHours(15)).Stats.FinishedPerYear;
Check("stats: a finish 0.9.5.0 dated year 1 (played in Jellyfin without a date) gets no year 1 row",
    yearOneRows.Count == 1 && yearOneRows[0].Year == day0.Year && yearOneRows[0].Count == 1, string.Join(",", yearOneRows.Select(y => $"{y.Year}:{y.Count}")));

// The monitor counts the time between a play session's reports, by its clock: moved on 1.1 s between them here
var tallyFile = Ab($"{Root}/Martha Wells/All Systems Red/All Systems Red.m4b", 600, mixed: false, name: "All Systems Red"); tallyFile.Size = 99_000_001;
allItems.Add(tallyFile);
index.Invalidate();
var tally = index.FindByAnyId(tallyFile.Id)!;
long HeardOf(Guid book) => listening.Snapshot(user.Id).Hours.Values.Sum(h => (long)h.GetValueOrDefault(book));
PlaybackProgressEventArgs Report(double seconds, bool paused = false) => new() { Item = tallyFile, Users = new List<User> { user }, PlaybackPositionTicks = Sec(seconds), IsPaused = paused, PlaySessionId = "play1", Session = session };
var listeningClock = PlaybackMonitor.ListeningClock;
Check("monitor: counts by the real clock, in UTC", listeningClock() is var real && real.Kind == DateTimeKind.Utc && (real - DateTime.UtcNow).Duration() < TimeSpan.FromSeconds(1), listeningClock().ToString("o"));
var tallyNow = DateTime.UtcNow.AddSeconds(-5); // in the past: what it records is never ahead of the real time
PlaybackMonitor.ListeningClock = () => tallyNow;
Raise("PlaybackProgress", Report(600));
tallyNow += TimeSpan.FromSeconds(1.1);
Raise("PlaybackProgress", Report(601.1));
var heard = HeardOf(tally.Id);
Check("monitor: the time between two playing reports is listened", heard is >= 1 and <= 2, heard.ToString());
Raise("PlaybackProgress", Report(601.1, paused: true));
tallyNow += TimeSpan.FromSeconds(1.1);
Raise("PlaybackProgress", Report(601.1));
Check("monitor: paused time isn't", HeardOf(tally.Id) == heard, HeardOf(tally.Id).ToString());
tallyNow += TimeSpan.FromSeconds(1.1);
Raise("PlaybackProgress", Report(1200));
Check("monitor: a seek isn't", HeardOf(tally.Id) == heard, HeardOf(tally.Id).ToString());
tallyNow += TimeSpan.FromSeconds(1.1);
Raise("PlaybackStopped", new PlaybackStopEventArgs { Item = tallyFile, Users = new List<User> { user }, PlaybackPositionTicks = Sec(1201.1), PlaySessionId = "play1", Session = session });
Check("monitor: a stop counts the time since the last report", HeardOf(tally.Id) is var afterStop && afterStop > heard && afterStop <= heard + 2, HeardOf(tally.Id).ToString());

// One listener on two devices, the same file on each: jellyfin-web sends "" as the play's id in direct play, so each
// device's session tells its reports apart (as one, every report looked like a seek, and nothing counted)
var tallyTablet = new SessionInfo(sessions, NullLogger.Instance) { Id = "tally-tablet", DeviceId = "tally-tablet" };
PlaybackProgressEventArgs OnDevice(SessionInfo on, double seconds) => Prog(tallyFile, SecMin(seconds), playSessionId: string.Empty, on: on);
var beforeTwo = HeardOf(tally.Id);
for (var i = 0; i < 5; i++)
{
    Raise("PlaybackProgress", OnDevice(session, 100 + (10 * i)));
    Raise("PlaybackProgress", OnDevice(tallyTablet, 1500 + (10 * i)));
    tallyNow += TimeSpan.FromSeconds(10);
}

Check("monitor: two devices on the same file, no play id: each one's time counts", HeardOf(tally.Id) - beforeTwo == 80, (HeardOf(tally.Id) - beforeTwo).ToString());
PlaybackMonitor.ListeningClock = listeningClock;

// Finishes: each time the book turns finished, however it gets there
ResumePoint ResumeOf(Book b) => svc.GetResume(b, user);
Raise("PlaybackStopped", Stop(tallyFile, 600, completed: true));
Check("finishes: playing to the end counts one", svc.ToDetail(tally, user).Book.TimesFinished == 1 && listening.TimesFinished(user.Id, tally.Id) == 1);
svc.MarkFinished(tally, user);
Check("finishes: marking a finished book played again doesn't count", listening.TimesFinished(user.Id, tally.Id) == 1);
await Task.Delay(20);
Raise("PlaybackProgress", Prog(tallyFile, 12));
Check("finishes: listening again, the last finish still counts", !ResumeOf(tally).IsFinished && svc.TimesFinished(tally, user, ResumeOf(tally)) == 1);
svc.SetPosition(tally, user, tally.DurationTicks);
Check("finishes: back at the end after a few minutes of it doesn't count again", listening.TimesFinished(user.Id, tally.Id) == 1, listening.TimesFinished(user.Id, tally.Id).ToString());
svc.ResetProgress(tally, user);
svc.MarkFinished(tally, user);
Check("finishes: ...nor Mark unplayed, then played", listening.TimesFinished(user.Id, tally.Id) == 1);
await Task.Delay(20);
Raise("PlaybackProgress", Prog(tallyFile, 12));
listening.Add(user.Id, tally.Id, DateTime.UtcNow.AddMinutes(-121), DateTime.UtcNow, heard: TimeSpan.FromMinutes(302)); // half the 600 minutes again, at 2.5×
svc.SetPosition(tally, user, tally.DurationTicks);
Check("finishes: \"listened up to here\" at the end, after half the book heard again (at any speed), counts", svc.ToDetail(tally, user).Book.TimesFinished == 2, svc.ToDetail(tally, user).Book.TimesFinished.ToString());
var olderFile = Ab($"{Root}/Martha Wells/Artificial Condition/Artificial Condition.m4b", 400, mixed: false, name: "Artificial Condition"); olderFile.Size = 99_000_002;
allItems.Add(olderFile);
index.Invalidate();
var older = index.FindByAnyId(olderFile.Id)!;
await Task.Delay(20);
store.Set(user.Id, olderFile.Id, olderFile.RunTimeTicks!.Value, true, older.KeyAt(0)); // finished before finishes were recorded
Check("finishes: a book finished before they were recorded counts once", listening.TimesFinished(user.Id, older.Id) == 0 && svc.ToDetail(older, user).Book.TimesFinished == 1);
await Task.Delay(20);
Raise("PlaybackProgress", Prog(olderFile, 5));
Check("finishes: ...still once while listening to it again (a one-file book)", !ResumeOf(older).IsFinished && svc.TimesFinished(older, user, ResumeOf(older)) == 1);
listening.Add(user.Id, older.Id, DateTime.UtcNow.AddMinutes(-201), DateTime.UtcNow); // more than half of its 400 minutes
await Task.Delay(20);
Raise("PlaybackStopped", Stop(olderFile, 400, completed: true));
Check("finishes: ...and twice at the end, after listening to it again", svc.ToDetail(older, user).Book.TimesFinished == 2);
var slipFile = Ab($"{Root}/Martha Wells/Rogue Protocol/Rogue Protocol.m4b", 300, mixed: false, name: "Rogue Protocol"); slipFile.Size = 99_000_003;
allItems.Add(slipFile);
index.Invalidate();
var slip = index.FindByAnyId(slipFile.Id)!;
svc.MarkFinished(slip, user);
svc.MarkUnplayed(slip, user);
Check("finishes: Mark played undone by Mark unplayed counts none", listening.TimesFinished(user.Id, slip.Id) == 0 && svc.ToDetail(slip, user).Book.TimesFinished == 0);
// Marked by a slip as it plays: the play goes on, and is heard on, without a start (dogear-bug-server-review-0-10-1-low, point 3).
var slipPhone = new SessionInfo(sessions, NullLogger.Instance) { Id = "slip-phone", DeviceId = "slip-phone" };
Started(slipFile, slipPhone, "slip1");
Raise("PlaybackProgress", Prog(slipFile, 30, playSessionId: "slip1", on: slipPhone));
svc.MarkFinished(slip, user);
listening.Add(user.Id, slip.Id, DateTime.UtcNow.AddMinutes(-2), DateTime.UtcNow);
svc.MarkUnplayed(slip, user);
Check("finishes: ...so is one of a book that played, heard on since", listening.TimesFinished(user.Id, slip.Id) == 0 && svc.ToDetail(slip, user).Book.TimesFinished == 0, listening.TimesFinished(user.Id, slip.Id).ToString());
Raise("PlaybackProgress", Prog(slipFile, 31, playSessionId: "slip1", on: slipPhone));
svc.MarkFinished(slip, user);
await Task.Delay(20);
Raise("PlaybackProgress", Prog(slipFile, 32, playSessionId: "slip1", on: slipPhone));
Check("finishes: Mark played on a book that plays on, which puts its place back, counts none", listening.TimesFinished(user.Id, slip.Id) == 0 && ResumeOf(slip) is { IsFinished: false, IsInProgress: true } && svc.ToDetail(slip, user).Book.TimesFinished == 0,
    $"{listening.TimesFinished(user.Id, slip.Id)} {ResumeOf(slip).IsFinished}");
svc.MarkFinished(slip, user);
Started(slipFile, playId: "slip2"); // on another device: a play of its own
await Task.Delay(20);
Raise("PlaybackProgress", Prog(slipFile, 3, playSessionId: "slip2"));
Check("finishes: ...played anew after it, the finish stays", listening.TimesFinished(user.Id, slip.Id) == 1 && ResumeOf(slip).IsInProgress, listening.TimesFinished(user.Id, slip.Id).ToString());
listening.Add(user.Id, slip.Id, DateTime.UtcNow.AddMinutes(-2), DateTime.UtcNow);
svc.MarkUnplayed(slip, user);
Check("finishes: ...a finish some of it was heard after stays", listening.TimesFinished(user.Id, slip.Id) == 1 && svc.ToDetail(slip, user).Book.TimesFinished == 1);
svc.MarkUnplayed(older, user);
Check("finishes: ...as does one that was played to", listening.TimesFinished(user.Id, older.Id) == 2);
svc.MarkUnplayed(slip, user);
var slipTimes = listening.TimesFinished(user.Id, slip.Id);
listening.Add(user.Id, slip.Id, DateTime.UtcNow.AddMinutes(-151), DateTime.UtcNow); // more than half of its 300 minutes
svc.MarkFinished(slip, user, byHand: false); // the player reached the skipped end credits
svc.MarkUnplayed(slip, user);
Check("finishes: ...as does one the player marked at the skipped end credits", listening.TimesFinished(user.Id, slip.Id) == slipTimes + 1);
// Marked played, each in a book of its own; at 296 of its 300 minutes unless said.
var markedBooks = 0;
(AudioBook File, Book Book) MarkedAt(double? minutes, string playId)
{
    var title = $"Marked {++markedBooks}";
    var file = Ab($"{Root}/Martha Wells/{title}/{title}.m4b", 300, mixed: false, name: title);
    file.Size = 99_200_000 + markedBooks;
    allItems.Add(file);
    index.Invalidate();
    var book = index.FindByAnyId(file.Id)!;
    Started(file, slipPhone, playId);
    if (minutes is { } reported)
    {
        Raise("PlaybackProgress", Prog(file, reported, playSessionId: playId, on: slipPhone));
    }

    svc.MarkFinished(book, user);
    Thread.Sleep(20);
    return (file, book);
}

var stillPaused = MarkedAt(200, "paused1");
Raise("PlaybackProgress", Prog(stillPaused.File, 200, paused: true, playSessionId: "paused1", on: slipPhone));
Check("finishes: ...marked by a slip on a book left paused, whose reports put its place back: the finish goes with it", listening.TimesFinished(user.Id, stillPaused.Book.Id) == 0 && ResumeOf(stillPaused.Book).IsInProgress, $"{listening.TimesFinished(user.Id, stillPaused.Book.Id)} {ResumeOf(stillPaused.Book).IsInProgress}");

var stoppedOn = MarkedAt(200, "stopped1");
Raise("PlaybackStopped", Stop(stoppedOn.File, 201, playSessionId: "stopped1", on: slipPhone));
Check("finishes: ...or stopped further on", listening.TimesFinished(user.Id, stoppedOn.Book.Id) == 0 && ResumeOf(stoppedOn.Book).IsInProgress, listening.TimesFinished(user.Id, stoppedOn.Book.Id).ToString());

var replayed = MarkedAt(296, "again1");
Raise("PlaybackStopped", Stop(replayed.File, 296, playSessionId: "again1", on: slipPhone));
Started(replayed.File, slipPhone, "again2");
Raise("PlaybackProgress", Prog(replayed.File, 1, playSessionId: "again2", on: slipPhone));
Check("finishes: ...marked at the end credits, then played again at once: the finish stays", listening.TimesFinished(user.Id, replayed.Book.Id) == 1 && ResumeOf(replayed.Book).IsInProgress, listening.TimesFinished(user.Id, replayed.Book.Id).ToString());

var playedOut = MarkedAt(299.5, "out1");
Raise("PlaybackStopped", Stop(playedOut.File, 300, completed: true, playSessionId: "out1", on: slipPhone));
svc.MarkUnplayed(playedOut.Book, user);
Check("finishes: ...marked just before its end, then played to it: the finish stays after Mark unplayed", listening.TimesFinished(user.Id, playedOut.Book.Id) == 1, listening.TimesFinished(user.Id, playedOut.Book.Id).ToString());

var creditsOut = MarkedAt(296, "out2");
svc.MarkFinished(creditsOut.Book, user, byHand: false); // the player reached the skipped end credits
svc.MarkUnplayed(creditsOut.Book, user);
Check("finishes: ......or to its skipped end credits", listening.TimesFinished(user.Id, creditsOut.Book.Id) == 1, listening.TimesFinished(user.Id, creditsOut.Book.Id).ToString());

foreach (var (marked, first) in new[] { (3.0, 1.0), (1.5, 0.3) }) // the first of its reports that counts
{
    var (fromStart, anewId) = (MarkedAt(marked, "start1-" + marked), "start2-" + marked);
    Started(fromStart.File, playId: anewId);
    Raise("PlaybackProgress", Prog(fromStart.File, first, playSessionId: anewId));
    Raise("PlaybackProgress", Prog(fromStart.File, 4, playSessionId: anewId));
    Check($"finishes: ...marked at minute {marked}, then played from the start past that place: the finish stays", listening.TimesFinished(user.Id, fromStart.Book.Id) == 1, listening.TimesFinished(user.Id, fromStart.Book.Id).ToString());
}

foreach (var (minutes, back, what) in new (double?, double, string)[] { (200, 185, "skipped back in"), (null, 0.2, "marked before its first report") })
{
    var unheard = MarkedAt(minutes, "unheard" + minutes);
    Raise("PlaybackProgress", Prog(unheard.File, back, paused: true, playSessionId: "unheard" + minutes, on: slipPhone));
    var marksCounted = listening.TimesFinished(user.Id, unheard.Book.Id);
    svc.MarkUnplayed(unheard.Book, user);
    Check($"finishes: ...on a book left paused, {what}: Mark unplayed takes it back, as nothing was heard since", marksCounted == 1 && listening.TimesFinished(user.Id, unheard.Book.Id) == 0, $"{marksCounted} {listening.TimesFinished(user.Id, unheard.Book.Id)}");
}

// A play's first report can be handled before its Start, which is raised on the thread pool (SessionManager.cs v12.4 lines 826-834, 961).
var elsewhereAnew = MarkedAt(296, "early1");
Raise("PlaybackProgress", Prog(elsewhereAnew.File, 100, playSessionId: "early2"));
Started(elsewhereAnew.File, playId: "early2");
Check("finishes: ...played anew on another device, whose report is handled before its Start: the finish stays", listening.TimesFinished(user.Id, elsewhereAnew.Book.Id) == 1, listening.TimesFinished(user.Id, elsewhereAnew.Book.Id).ToString());
var hereAnew = MarkedAt(296, "early3");
Raise("PlaybackStopped", Stop(hereAnew.File, 296, playSessionId: "early3", on: slipPhone));
Raise("PlaybackProgress", Prog(hereAnew.File, 1, playSessionId: "early4", on: slipPhone));
Check("finishes: ......or on the same one", listening.TimesFinished(user.Id, hereAnew.Book.Id) == 1, listening.TimesFinished(user.Id, hereAnew.Book.Id).ToString());

// A second listen, marked by a slip past its middle: the finish of the first stays, and what was heard of the second still
// counts towards its own.
Started(olderFile, slipPhone, "older3");
await Task.Delay(20);
Raise("PlaybackProgress", Prog(olderFile, 5, playSessionId: "older3", on: slipPhone));
listening.Add(user.Id, older.Id, DateTime.UtcNow.AddMinutes(-201), DateTime.UtcNow); // more than half of its 400 minutes
var secondHeard = listening.ListenedSinceFinished(user.Id, older.Id);
svc.MarkFinished(older, user);
var olderMarked = listening.TimesFinished(user.Id, older.Id);
await Task.Delay(20);
listening.Add(user.Id, older.Id, DateTime.UtcNow.AddMinutes(-3), DateTime.UtcNow);
Raise("PlaybackProgress", Prog(olderFile, 210, playSessionId: "older3", on: slipPhone));
Check("finishes: ...marked by a slip in a second listen, which goes on: the first one's stays, and all that was heard counts on",
    olderMarked == 3 && listening.TimesFinished(user.Id, older.Id) == 2 && listening.ListenedSinceFinished(user.Id, older.Id) >= secondHeard + 180, $"{olderMarked} {listening.TimesFinished(user.Id, older.Id)} {secondHeard} {listening.ListenedSinceFinished(user.Id, older.Id)}");
Raise("PlaybackStopped", Stop(olderFile, 400, completed: true, on: slipPhone, playSessionId: "older3"));
Check("finishes: ...and its end counts then", listening.TimesFinished(user.Id, older.Id) == 3, listening.TimesFinished(user.Id, older.Id).ToString());
// "Listened up to here" right after a Mark played by mistake: the way to undo it and keep the place
var exitFiles = Enumerable.Range(1, 3).Select(n => { var x = Ab($"{Root}/Martha Wells/Exit Strategy/0{n} Part {n}.mp3", 100, name: "Part " + n); x.Size = 99_100_000 + n; return x; }).ToList();
folders.Add(new Folder { Id = Guid.NewGuid(), Path = $"{Root}/Martha Wells/Exit Strategy", Name = "Exit Strategy" });
allItems.AddRange(exitFiles);
index.Invalidate();
var exit = index.FindByAnyId(exitFiles[0].Id)!;
var exitWindow = svc.JustFinishedLifetime;
svc.JustFinishedLifetime = TimeSpan.FromSeconds(30);
svc.MarkFinished(exit, user);
svc.SetPosition(exit, user, exit.DurationTicks);
Check("finishes: \"listened up to\" the end after a Mark played: still finished, once", ResumeOf(exit).IsFinished && listening.TimesFinished(user.Id, exit.Id) == 1);
svc.SetPosition(exit, user, TimeSpan.FromMinutes(150).Ticks);
Check("finishes: \"listened up to\" part 2 right after a Mark played: the slip's finish taken back, the place kept",
    ResumeOf(exit) is { IsFinished: false, BookPositionTicks: var exitAt } && exitAt == TimeSpan.FromMinutes(150).Ticks && listening.TimesFinished(user.Id, exit.Id) == 0
    && svc.ToDetail(exit, user).Book.TimesFinished == 0, $"{ResumeOf(exit).IsFinished} {listening.TimesFinished(user.Id, exit.Id)}");
Raise("PlaybackProgress", Prog(exitFiles[1], 55));
Check("finishes: ...and Jellyfin's reports for the parts it reopened count at once", ResumeOf(exit).BookPositionTicks == TimeSpan.FromMinutes(155).Ticks
    && !svc.JustFinished(user.Id, exitFiles[2].Id), $"{ResumeOf(exit).BookPositionTicks / TimeSpan.TicksPerMinute} {svc.JustFinished(user.Id, exitFiles[2].Id)}");
svc.JustFinishedLifetime = exitWindow;
// "Listened up to here" on the same chapter again, after part of an earlier file was heard: back at that place, though
// its file already holds that position (the earlier file turned finished again mustn't be the latest)
svc.SetPosition(exit, user, TimeSpan.FromMinutes(160).Ticks);
await Task.Delay(20);
svc.SetFileProgress(exit, user, exitFiles[0].Id, TimeSpan.FromMinutes(30).Ticks, false);
await Task.Delay(20);
svc.SetPosition(exit, user, TimeSpan.FromMinutes(160).Ticks);
Check("\"listened up to\" the same place again after part 1 was heard: back at that place, not at the start of its file",
    ResumeOf(exit) is { FileIndex: 1, PositionTicks: var exitAgain } && exitAgain == TimeSpan.FromMinutes(60).Ticks,
    $"{ResumeOf(exit).FileIndex} {ResumeOf(exit).PositionTicks / TimeSpan.TicksPerMinute}");
// Marked by a slip just before a file ends: the queue goes on to the next one, whose start is no new play. A start over is.
foreach (var over in new[] { false, true })
{
    svc.ResetProgress(exit, user);
    var exitTimes = listening.TimesFinished(user.Id, exit.Id);
    Started(exitFiles[0], slipPhone, "exit1" + over);
    Raise("PlaybackProgress", Prog(exitFiles[0], 99.8, playSessionId: "exit1" + over, on: slipPhone));
    listening.Add(user.Id, exit.Id, DateTime.UtcNow.AddMinutes(-160), DateTime.UtcNow); // over half of it: each counts
    svc.MarkFinished(exit, user);
    var exitMarked = listening.TimesFinished(user.Id, exit.Id);
    Raise("PlaybackStopped", Stop(exitFiles[0], 100, playSessionId: "exit1" + over, on: slipPhone));
    if (over)
    {
        svc.AwaitStartOver(exit, user, slipPhone.DeviceId);
    }

    Started(exitFiles[over ? 0 : 1], slipPhone, "exit2" + over);
    await Task.Delay(20);
    Raise("PlaybackProgress", Prog(exitFiles[over ? 0 : 1], 1, playSessionId: "exit2" + over, on: slipPhone));
    listening.Add(user.Id, exit.Id, DateTime.UtcNow.AddMinutes(-1), DateTime.UtcNow);
    svc.MarkUnplayed(exit, user);
    Check(over ? "finishes: a book marked played, then played from its beginning: its finish stays" : "finishes: a book marked played by a slip as its queue moves on to its next file: its finish is taken back",
        exitMarked == exitTimes + 1 && listening.TimesFinished(user.Id, exit.Id) == exitTimes + (over ? 1 : 0), $"{exitTimes} {exitMarked} {listening.TimesFinished(user.Id, exit.Id)}");
}

svc.MarkFinished(older, user);
Check("finishes: other books show none", svc.ToDetail(phmBook2, user).Book.TimesFinished == 0 && Home(50, true).ContinueListening.All(b => b.TimesFinished == 0));

var againRow = Home(50, true, includeListenAgain: true).ListenAgain;
Check("listen again: finished books, the last finished first", againRow.Count >= 2 && againRow[0].Id == older.Id && againRow.Any(b => b.Id == tally.Id) && againRow.All(b => b.Progress?.IsFinished == true),
    string.Join(",", againRow.Select(b => b.Title)));
Check("listen again: only when asked for", Home(50, true).ListenAgain.Count == 0);
Jellyfin.Plugin.DogEar.Plugin.Config.ShowListenAgainShelf = true;
var homeAgain = (controller.GetHome(10).Result as Microsoft.AspNetCore.Mvc.OkObjectResult)?.Value as HomeDto;
Jellyfin.Plugin.DogEar.Plugin.Config.ShowListenAgainShelf = false;
Check("listen again: the setting turns the row on", homeAgain?.ListenAgain.FirstOrDefault()?.Id == older.Id && ((controller.GetHome(10).Result as Microsoft.AspNetCore.Mvc.OkObjectResult)?.Value as HomeDto)?.ListenAgain.Count == 0);

// The Stats endpoint: books gone from the library are left out of the most listened
var goneBook = Guid.NewGuid();
listening.Add(user.Id, goneBook, DateTime.UtcNow.AddMinutes(-3), DateTime.UtcNow.AddMinutes(-1));
var goneMost = Enumerable.Range(0, ListeningStats.TopBooks).Select(_ => Guid.NewGuid()).ToList(); // listened most, then removed
goneMost.ForEach(g => listening.Add(user.Id, g, DateTime.UtcNow.AddMinutes(-400), DateTime.UtcNow));
var statsDto = (controller.GetStats("Etc/UTC", null).Result as Microsoft.AspNetCore.Mvc.OkObjectResult)?.Value as ListeningStatsDto;
Check("stats endpoint: totals, days and finishes", statsDto is { Days.Count: 30 } && statsDto.TodaySeconds >= 120 + afterStop && statsDto.Days[^1].Date == DateTime.UtcNow.ToString("yyyy-MM-dd") && statsDto.FinishedPerYear.Sum(y => y.Count) >= 4,
    $"{statsDto?.TodaySeconds} {statsDto?.Days.LastOrDefault()?.Date} {statsDto?.FinishedPerYear.Sum(y => y.Count)}");
Check("stats endpoint: most listened books still in the library, the next ones moving up past removed ones",
    statsDto?.TopBooks.Any(b => b.Book.Id == tally.Id && b.Book.Title == "All Systems Red") == true && statsDto.TopBooks.Count >= 2
    && statsDto.TopBooks.All(b => b.Book.Id != goneBook && !goneMost.Contains(b.Book.Id)), string.Join(",", statsDto?.TopBooks.Select(b => b.Book.Title) ?? Array.Empty<string>()));

// A rename carries the history to the book's new id
listening.Add(user.Id, older.Id, DateTime.UtcNow.AddMinutes(-10), DateTime.UtcNow.AddMinutes(-5));
var olderHeard = HeardOf(older.Id);
var olderRenamed = Ab($"{Root}/Martha Wells/Murderbot 2 - Artificial Condition/Artificial Condition.m4b", 400, mixed: false, name: "Artificial Condition"); olderRenamed.Size = olderFile.Size;
allItems.Remove(olderFile); allItems.Add(olderRenamed);
index.Invalidate();
await renames.MigrateAsync();
var olderNow = index.FindByAnyId(olderRenamed.Id)!;
Check("rename: listening history follows", olderNow.Id != older.Id && listening.TimesFinished(user.Id, olderNow.Id) == 3 && listening.TimesFinished(user.Id, older.Id) == 0 && HeardOf(olderNow.Id) == olderHeard && HeardOf(older.Id) == 0,
    $"{listening.TimesFinished(user.Id, olderNow.Id)} {HeardOf(olderNow.Id)}/{olderHeard}");

// ---------- New in your series: a book released since the series was first looked at, once, for those reading it
var ctFile = Ab($"{Root}/Adrian Tchaikovsky/Children of Time/1 - Children of Time/Children of Time.m4b", 300, mixed: false, name: "Children of Time"); ctFile.Size = 55_000_001;
ctFile.SetProviderId("Audible", "B0CTIME001");
allItems.Add(ctFile);
index.Invalidate();
var ctBook = index.FindByAnyId(ctFile.Id)!;
Check("new in series: the test book is in a series", ctBook.Series == "Children of Time" && ctBook.SeriesIndex == 1, $"{ctBook.Series} {ctBook.SeriesIndex}");
string Child(string asin, string seq, string sku, int sort) => $$"""{"asin":"{{asin}}","relationship_to_product":"child","relationship_type":"series","sequence":"{{seq}}","sku":"{{sku}}","sort":"{{sort}}"}""";
string Product(string asin, string title, string date) => $$$"""{"asin":"{{{asin}}}","title":"{{{title}}}","release_date":"{{{date}}}","product_images":{"500":"https://m.media-amazon.com/images/I/{{{asin}}}._SL500_.jpg"}}""";
var tomorrow = DateTime.UtcNow.AddDays(1).ToString("yyyy-MM-dd");
var lastYear = DateTime.UtcNow.AddYears(-1).ToString("yyyy-MM-dd");
var listedSeries = "B0CTSERIES"; // the Audible series the list comes from
void Listing(params (string Asin, string Seq, string Sku, string Title, string Date)[] books)
{
    newsRoutes["/1.0/catalog/products/B0CTIME001"] = $$$"""{"product":{"asin":"B0CTIME001","series":[{"asin":"{{{listedSeries}}}","sequence":"1","title":"Children of Time"}]}}""";
    newsRoutes["/1.0/catalog/products/" + listedSeries] = "{\"product\":{\"relationships\":[" + string.Join(",", books.Select((b, i) => Child(b.Asin, b.Seq, b.Sku, i + 1))) + "]}}";
    newsRoutes["/1.0/catalog/products"] = "{\"products\":[" + string.Join(",", books.Select(b => Product(b.Asin, b.Title, b.Date))) + "]}";
    ResponseCache.Clear();
}
newsLookup.ListingLifetime = TimeSpan.Zero; // each check below is another day
Listing(("B0CTIME001", "1", "BK_A", "Children of Time", "2016-06-02"), ("B0CRUIN002", "2", "BK_A", "Children of Ruin", "2019-05-14"),
    ("B0CPLACE04", "4", "PL_X", "Book 4", "2030-01-01"), ("B0CTOMOR05", "5", "BK_A", "Children of Tomorrow", tomorrow));
var ctListing = await newsLookup.ListingAsync(new[] { ctBook }, "Children of Time", default);
Check("series listing: a book out tomorrow is upcoming (the day counts, not the year); covers come with it",
    ctListing.Single(e => e.Sequence == "5").Upcoming && !ctListing.Single(e => e.Sequence == "2").Upcoming && ctListing[1].CoverUrl == "https://m.media-amazon.com/images/I/B0CRUIN002._SL500_.jpg");
Check("new in series: nobody has started the series: nothing looked at", await news.CheckAsync(default) == 0 && news.For(user, 10).Count == 0);
Raise("PlaybackProgress", Prog(ctFile, 10));
Check("new in series: the first look only records what is there", await news.CheckAsync(default) == 0 && news.For(user, 10).Count == 0);
Listing(("B0CTIME001", "1", "BK_A", "Children of Time", "2016-06-02"), ("B0CRUIN002", "2", "BK_A", "Children of Ruin", "2019-05-14"),
    ("B0CMEM0003", "3", "BK_A", "Children of Memory", lastYear), ("B0CPLACE04", "4", "PL_X", "Book 4", "2030-01-01"), ("B0CTOMOR05", "5", "BK_A", "Children of Tomorrow", tomorrow));
Check("new in series: a book released since is new", await news.CheckAsync(default) == 1);
var freshNews = news.For(user, 10);
Check("new in series: shown to the listener, with its place and cover",
    freshNews is [{ Title: "Children of Memory", Sequence: "3", Series: "Children of Time", Asin: "B0CMEM0003" } nb] && nb.Year == DateTime.UtcNow.Year - 1 && nb.CoverUrl!.Contains("B0CMEM0003"), string.Join(",", freshNews.Select(n => n.Title)));
Check("new in series: not to someone who hasn't started the series", svc.GetSeriesBooks(stranger, "Children of Time", ctBook.Author).Count == 1 && news.For(stranger, 10).Count == 0);
Check("new in series: once (the next day's check finds nothing more)", await news.CheckAsync(default) == 0 && news.For(user, 10).Count == 1);
Listing(("B0CTIME001", "1", "BK_A", "Children of Time", "2016-06-02"), ("B0CRUIN002", "2", "BK_A", "Children of Ruin", "2019-05-14"),
    ("B0CMEM0003", "3", "BK_A", "Children of Memory", lastYear), ("B0CPLACE04", "4", "PL_X", "Book 4", "2030-01-01"), ("B0COLD0006", "6", "BK_A", "Children of Old", "2001-03-01"), ("B0CREAL004", "4", "BK_A", "Children of Strife", lastYear),
    ("B0CTOMOR05", "5", "BK_A", "Children of Tomorrow", tomorrow));
Check("new in series: an announced book is new once it's out, the newest found first; one out for years, listed since, isn't", await news.CheckAsync(default) == 1 && news.For(user, 10).Select(n => n.Sequence).SequenceEqual(new[] { "4", "3" }),
    string.Join(",", news.For(user, 10).Select(n => n.Sequence)));
var homeNews = (controller.GetHome(10).Result as Microsoft.AspNetCore.Mvc.OkObjectResult)?.Value as HomeDto;
Check("new in series: on the home request", homeNews?.NewInSeries.Count == 2);
Jellyfin.Plugin.DogEar.Plugin.Config.ShowHomeShelf = false;
Jellyfin.Plugin.DogEar.Plugin.Config.ShowRecentlyAddedShelf = false;
var homeNewsOnly = (controller.GetHome(10).Result as Microsoft.AspNetCore.Mvc.OkObjectResult)?.Value as HomeDto;
Jellyfin.Plugin.DogEar.Plugin.Config.ShowHomeShelf = true;
Jellyfin.Plugin.DogEar.Plugin.Config.ShowRecentlyAddedShelf = true;
Check("home rows: only the rows that are on are built (New in Your Series alone)",
    homeNewsOnly is { ContinueListening.Count: 0, RecentlyAdded.Count: 0, NewInSeries.Count: 2 } && homeNews!.ContinueListening.Count + homeNews.RecentlyAdded.Count > 0);
var tools = new ToolsController(svc, new LibraryHealth(index, chapterMgr, NullLogger<LibraryHealth>.Instance), newsLookup, news, combiner, users) { ControllerContext = controller.ControllerContext };
var oneFileInLibrary = index.GetBooks().First(b => b.Files.Count == 1 && b.FolderPath is not null);
var combineInfo = (await tools.GetCombineAsync(oneFileInLibrary.Id, default)).Value;
Check("combine or convert API: a one-file book can be converted, not combined", combineInfo is { CannotCombine: not null, CannotConvert: null, FileCount: 1, State: "none" } && combineInfo.Codecs.Length == 0,
    $"{combineInfo?.CannotCombine} {combineInfo?.CannotConvert} {combineInfo?.Codecs.Length}");
var unknownFormat = (await tools.StartCombineAsync(oneFileInLibrary.Id, new CombineRequest { OneFile = false, Format = "flac" }, default)).Result as Microsoft.AspNetCore.Mvc.BadRequestObjectResult;
Check("combine or convert API: an unknown format is refused", unknownFormat?.Value is CombineStatusDto { State: "failed" });
var unreadable = (await tools.StartCombineAsync(oneFileInLibrary.Id, new CombineRequest { OneFile = false, Format = "opus" }, default)).Result as Microsoft.AspNetCore.Mvc.BadRequestObjectResult;
Check("combine or convert API: a file that can't be read is named", (unreadable?.Value as CombineStatusDto)?.Message == "Could not read " + Path.GetFileName(oneFileInLibrary.Files[0].Path) + ".",
    (unreadable?.Value as CombineStatusDto)?.Message);
var noBody = (await tools.StartCombineAsync(oneFileInLibrary.Id, null, default)).Result as Microsoft.AspNetCore.Mvc.BadRequestObjectResult;
Check("combine or convert API: no body means one file in AAC, as before", (noBody?.Value as CombineStatusDto)?.Message == "The book is already one file.");
// A refused Delete originals says why, as text the page shows (audiobooks.js toastWhy); it answered a bare 404 before.
var noOriginals = tools.DeleteOriginals(oneFileInLibrary.Id);
Check("delete originals API: a refusal answers 409 with its reason",
    ((noOriginals as Microsoft.AspNetCore.Mvc.ConflictObjectResult)?.Value as CombineStatusDto)?.Message == "This book has no original files to delete.", noOriginals.GetType().Name);
var missingNews = (await tools.GetMissingAsync("Children of Time", ctBook.Author, default)).Value!;
Check("new in series: marked New among the series page's missing books",
    string.Join(",", missingNews.Select(m => m.Sequence + (m.IsNew ? "*" : ""))) == "2,3*,4*,5,6", string.Join(",", missingNews.Select(m => m.Sequence + (m.IsNew ? "*" : ""))));
var missingAnyAuthor = (await tools.GetMissingAsync("Children of Time", null, default)).Value!;
Check("new in series: marked New on the series page opened without an author too",
    string.Join(",", missingAnyAuthor.Select(m => m.Sequence + (m.IsNew ? "*" : ""))) == "2,3*,4*,5,6", string.Join(",", missingAnyAuthor.Select(m => m.Sequence + (m.IsNew ? "*" : ""))));
var ctMemory = Ab($"{Root}/Adrian Tchaikovsky/Children of Time/3 - Children of Memory/Children of Memory.m4b", 300, mixed: false, name: "Children of Memory"); ctMemory.Size = 55_000_003;
allItems.Add(ctMemory);
index.Invalidate();
Check("new in series: in the library, it isn't new any more", news.For(user, 10).Select(n => n.Sequence).SequenceEqual(new[] { "4" }));
await news.CheckAsync(default);
// Jellyfin counts an interval again from each start (12.4's IntervalTrigger.cs:51): on a server restarted every day, a day of
// it never passes (dogear-bug-series-task-interval).
Check("daily tasks: at a time of day, so a restart every day doesn't put them off for good, and not at one a restart is likely set to",
    new[] { new NewInSeriesTask(news).GetDefaultTriggers(), new AudiobookScanTask(index, null!, null!, null!).GetDefaultTriggers() }
        .All(t => t.Single() is { Type: TaskTriggerInfoType.DailyTrigger, TimeOfDayTicks: { } at } && TimeSpan.FromTicks(at) is { Hours: >= 17 and < 22, Minutes: not 0 and not 30 }));
var newsAgain = new NewInSeries(newsLookup, svc, everyone, paths, NullLogger<NewInSeries>.Instance);
Check("new in series: kept across restarts", newsAgain.For(user, 10).Select(n => n.Sequence).SequenceEqual(new[] { "4" }) && await newsAgain.CheckAsync(default) == 0);
Release(newsAgain);
// The list comes from another Audible series than before (a wrong match put right): what it holds is that series' back
// catalogue, its next book is news whatever number the old list had it under, and a book gone from the list for a day isn't
// news again.
(string, string, string, string, string)[] wrongSeries = [("B0CTIME001", "1", "BK_A", "Children of Time", "2016-06-02"), ("B0COTHER09", "9", "BK_A", "Another Series", "2001-01-01")];
(string, string, string, string, string)[] rightSeries = [("B0CTIME001", "1", "BK_A", "Children of Time", "2016-06-02"), ("B0CLAST008", "8", "BK_A", "Children of Last", lastYear),
    ("B0CBOTH003", "6", "BK_A", "Children of Both", lastYear), ("B0CUSED004", "4", "BK_A", "Children of Two Lands", lastYear),
    ("B0CPART001", "7", "BK_A", "Children of Parts (1 of 2)", lastYear), ("B0CMARK005", "5", "BK_A", "The Children\u2019s Path", lastYear)];
(string, string, string, string, string)[] rightWithNext = [.. rightSeries, ("B0CNEXT009", "9", "BK_A", "Children of Next", lastYear)];
var switched = new NewInSeries(newsLookup, svc, everyone, PathsAt(DataDirWith()), NullLogger<NewInSeries>.Instance);
var switchNews = new List<string>();
foreach (var (fromSeries, itsBooks) in new (string, (string, string, string, string, string)[])[]
{
    ("B0CWRONGSE", wrongSeries),
    ("B0CWRONGSE", [.. wrongSeries, ("B0COTHER10", "10", "BK_A", "Another Next", lastYear),
        ("B0CBOTH003", "11", "BK_A", "Children of Both", lastYear), ("B0CUKED012", "12", "BK_A", "Children of Two Lands", lastYear),
        ("B0CPART002", "13", "BK_A", "Children of Parts (2 of 2)", lastYear), ("B0CMARK014", "14", "BK_A", "The Children's Path", lastYear)]),
    ("B0CTSERIES", rightSeries),
    ("B0CTSERIES", rightWithNext),
    ("B0CTSERIES", rightSeries),
    ("B0CTSERIES", rightWithNext),
})
{
    listedSeries = fromSeries;
    Listing(itsBooks);
    switchNews.Add(await switched.CheckAsync(default) + ":" + string.Join("+", switched.For(user, 10).Select(n => n.Sequence + " " + n.Title).Order(StringComparer.Ordinal)));
}

const string carried = "4 Children of Two Lands+5 The Children\u2019s Path+6 Children of Both", carriedAndNext = carried + "+9 Children of Next";
Check("new in series: the list from another series now: its back catalogue isn't news, its next book is, once",
    switchNews.SequenceEqual(new[]
    {
        "0:", "5:10 Another Next+11 Children of Both+12 Children of Two Lands+13 Children of Parts (2 of 2)+14 The Children's Path",
        "0:" + carried, // of the old series' news, the books this one lists too, under its numbers (one as another edition)
        "1:" + carriedAndNext, "0:" + carriedAndNext, "0:" + carriedAndNext
    }), string.Join(" | ", switchNews));
Release(switched);
// Announced by an older version, though out for years: not news in the new watch either.
var oldNewsDir = DataDirWith(("new-in-series.json", JsonSerializer.Serialize(new NewInSeriesData
{
    Series = { [NewInSeries.KeyOf(ctBook.Series, ctBook.Author)] = new SeriesWatch { Series = ctBook.Series!, Author = ctBook.Author, New = [new NewBook { Asin = "B0COLD0006", Sequence = "6", Number = 6, Title = "Children of Old", Year = 2001, FoundUtc = DateTime.UtcNow }] } } // ! : checked above
})));
Listing(("B0CTIME001", "1", "BK_A", "Children of Time", "2016-06-02"), ("B0COLD0006", "6", "BK_A", "Children of Old", "2001-03-01"));
var oldNews = new NewInSeries(newsLookup, svc, everyone, PathsAt(oldNewsDir), NullLogger<NewInSeries>.Instance);
Check("new in series: a book out for years that an older version announced goes with the first look", oldNews.For(user, 10).Count == 1 && await oldNews.CheckAsync(default) == 0 && oldNews.For(user, 10).Count == 0,
    string.Join(",", oldNews.For(user, 10).Select(n => n.Title)));
Release(oldNews);
// Recorded before the list's Audible series was kept, and a box set ("1-3") under its first number: not news after the update.
var newsFile = Path.Combine(tmp, "Audiobooks", "new-in-series.json");
File.WriteAllText(newsFile, File.ReadAllText(newsFile).Replace("\"AudibleSeries\":\"B0CTSERIES\",", string.Empty, StringComparison.Ordinal));
Listing(("B0CTIME001", "1", "BK_A", "Children of Time", "2016-06-02"), ("B0CRUIN002", "2", "BK_A", "Children of Ruin", "2019-05-14"),
    ("B0CMEM0003", "3", "BK_A", "Children of Memory", lastYear), ("B0CREAL004", "4", "BK_A", "Children of Strife", lastYear),
    ("B0CTOMOR05", "5", "BK_A", "Children of Tomorrow", tomorrow), ("B0CBOXED13", "1-3", "BK_A", "The Children of Time Trilogy", lastYear));
var newsUpdated = new NewInSeries(newsLookup, svc, everyone, paths, NullLogger<NewInSeries>.Instance);
Check("new in series: a box set recorded before the update isn't news", await newsUpdated.CheckAsync(default) == 0 && newsUpdated.For(user, 10).Select(n => n.Sequence).SequenceEqual(new[] { "4" }));
Release(newsUpdated);
Check("new in series: a box set new since the last look is new, beside book 1", await news.CheckAsync(default) == 1 && news.For(user, 10).Select(n => n.Sequence).SequenceEqual(new[] { "1-3", "4" }),
    string.Join(",", news.For(user, 10).Select(n => n.Sequence)));
Jellyfin.Plugin.DogEar.Plugin.Config.ShowNewInSeriesShelf = false;
Check("new in series: off: no row, no check, nothing marked New on a series page", news.For(user, 10).Count == 0 && await news.CheckAsync(default) == 0
    && news.NewAsins("Children of Time", ctBook.Author).Count == 0);
Jellyfin.Plugin.DogEar.Plugin.Config.ShowNewInSeriesShelf = true;
newsLookup.ListingLifetime = TimeSpan.FromHours(12);

// The libraries of one user can't be read (the first the check looks at): the daily check still looks at the others',
// and records the series they started.
TestRoot.Failing.Add(stranger.Id);
var oneFailingDir = DataDirWith();
var strangerFirst = Fake<IUserManager>.Create((m, a) => m.Name == "GetUsers" ? new[] { stranger, user } : Common(m, a));
var oneFailingNews = new NewInSeries(newsLookup, svc, strangerFirst, PathsAt(oneFailingDir), NullLogger<NewInSeries>.Instance);
await oneFailingNews.CheckAsync(default);
Release(oneFailingNews);
TestRoot.Failing.Remove(stranger.Id);
var oneFailingFile = Path.Combine(oneFailingDir, "Audiobooks", "new-in-series.json");
Check("new in series: one user's libraries can't be read: the check still looks at the other users",
    File.Exists(oneFailingFile) && File.ReadAllText(oneFailingFile).Contains("Children of Time", StringComparison.Ordinal));

// ---------- the chapter editor (admins): into Jellyfin and the book's override, which wins over what is read later
var edFile = Ab($"{Root}/Octavia E. Butler/Kindred/Kindred.m4b", 200, mixed: false, name: "Kindred"); edFile.Size = 88_000_001;
allItems.Add(edFile);
index.Invalidate();
var edBook = index.FindByAnyId(edFile.Id)!;
long Min(double m) => TimeSpan.FromMinutes(m).Ticks;
ChapterEditDto Ce(int file, double minutes, string? title) => new() { FileIndex = file, StartTicks = Min(minutes), Title = title };
string Chs(Book b) => string.Join("|", svc.GetChapters(b, out _).Select(c => c.FileIndex + ":" + c.StartTicks / Min(1) + ":" + c.Title));
Check("chapter editor: a book without chapters is one chapter", Chs(edBook) == "0:0:Kindred", Chs(edBook));
Check("chapter editor: refused: no chapters", svc.EditChapters(edBook, new List<ChapterEditDto>()) is not null);
Check("chapter editor: refused: a start past the end", svc.EditChapters(edBook, new[] { Ce(0, 0, "A"), Ce(0, 200, "B") }) is not null);
Check("chapter editor: refused: a file the book doesn't have", svc.EditChapters(edBook, new[] { Ce(0, 0, "A"), Ce(1, 0, "B") }) is not null);
Check("chapter editor: a refused edit saves nothing", Chs(edBook) == "0:0:Kindred" && overrides.Get(edBook.Key) is null && !chapters.ContainsKey(edFile.Id));
Check("chapter editor: refused: two chapters starting at the same time (one added where one starts)",
    svc.EditChapters(edBook, new[] { Ce(0, 0, "A"), Ce(0, 95, "B"), Ce(0, 95, "again") }) is not null && overrides.Get(edBook.Key) is null);
var edError = svc.EditChapters(edBook, new[] { Ce(0, 95, "  Part Two  "), Ce(0, 5, "Part One"), Ce(0, 150, "") });
Check("chapter editor: in time order, the first at the start, an untitled one numbered",
    edError is null && Chs(edBook) == "0:0:Part One|0:95:Part Two|0:150:Chapter 3", edError + " " + Chs(edBook));
Check("chapter editor: saved into Jellyfin too", chapters.TryGetValue(edFile.Id, out var inJellyfin) && inJellyfin.Count == 3 && inJellyfin[1].Name == "Part Two");
var edExpected = Chs(edBook);
chapters[edFile.Id] = new[] { new ChapterInfo { StartPositionTicks = 0, Name = "Track 1" }, new ChapterInfo { StartPositionTicks = Min(50), Name = "Track 2" } };
BookService.ChaptersChanged(); // Jellyfin read the file's own again
Check("chapter editor: the edit wins over what Jellyfin read since", Chs(edBook) == edExpected, Chs(edBook));
await processor.FillChaptersAsync(edBook, default);
Check("chapter editor: the next scan puts the edit back into Jellyfin, no side-car or Audible read", chapters[edFile.Id].Select(c => c.Name).SequenceEqual(new[] { "Part One", "Part Two", "Chapter 3" }));
chapters[edFile.Id] = new[] { new ChapterInfo { StartPositionTicks = 0, Name = "Track 1" } };
await processor.FillChaptersAsync(edBook, default);
Check("chapter editor: ...on every scan, the file unchanged (Jellyfin read its chapters again)", chapters[edFile.Id].Select(c => c.Name).SequenceEqual(new[] { "Part One", "Part Two", "Chapter 3" }));
var edStale = svc.EditChapters(edBook, new[] { Ce(0, 0, "Track 1"), Ce(0, 20, "From an old page") }, new[] { Ce(0, 0, "Track 1") });
Check("chapter editor: a list edited from older chapters than the book's is refused, and undoes nothing", edStale?.StartsWith("The chapters changed", StringComparison.Ordinal) == true && Chs(edBook) == edExpected, $"{edStale} {Chs(edBook)}");
failChapterSaves = 1;
var edRenamed = svc.GetChapters(edBook, out _).Select(c => Ce(c.FileIndex, c.StartTicks / (double)Min(1), c.Title == "Part Two" ? "Part Two, saved later" : c.Title)).ToList();
Check("chapter editor: Jellyfin failing to save still keeps the edit", svc.EditChapters(edBook, edRenamed, svc.GetChapters(edBook, out _).Select(c => Ce(c.FileIndex, c.StartTicks / (double)Min(1), c.Title)).ToList()) is null && failChapterSaves == 0
    && Chs(edBook).Contains("Part Two, saved later", StringComparison.Ordinal) && chapters[edFile.Id][1].Name == "Part Two", Chs(edBook));
await processor.FillChaptersAsync(edBook, default);
Check("chapter editor: ...and the next scan saves it into Jellyfin", chapters[edFile.Id][1].Name == "Part Two, saved later", chapters[edFile.Id][1].Name);
// Whole-plugin review before 0.10.0.0: a chapter save landing while a scan puts the edited chapters back (raised on
// another thread as the scan reads Jellyfin's chapters) waits for it, and Jellyfin keeps the new save. Found, the scan
// wrote the chapters it had read before the save over it.
var scanSaveList = svc.GetChapters(edBook, out _).Select(c => Ce(c.FileIndex, c.StartTicks / (double)Min(1), c.Title == "Part Two, saved later" ? "Part Two, during a scan" : c.Title)).ToList();
Task<string?>? scanEdit = null;
onChapterRead = () => { scanEdit = Task.Run(() => svc.EditChapters(edBook, scanSaveList)); scanEdit.Wait(300); };
await processor.FillChaptersAsync(edBook, default);
var scanEditError = await scanEdit!;
Check("chapter editor: a save during a scan's put-back is what Jellyfin keeps", scanEditError is null && chapters[edFile.Id][1].Name == "Part Two, during a scan",
    $"{scanEditError} {chapters[edFile.Id][1].Name}");

// Whole-plugin review before 0.10.0.0: a side-car corrected after DogEar imported its chapters (its folder changed) is
// read again; Jellyfin's own chapters still win. Found, the imported chapters counted as the file's own, and the
// corrected side-car was never read.
string ChapterNames(Guid fileId) => string.Join(",", chapters[fileId].Select(c => c.Name));
var carDir = Directory.CreateTempSubdirectory("abp-sidecar").FullName;
var carFile = new AudioBook { Id = Guid.NewGuid(), Path = Path.Combine(carDir, "car.m4b"), Name = "Car", RunTimeTicks = Min(60) };
var carBook = new Book { Key = "sidecar-test", Id = carFile.Id, LibraryIds = [libId], Representative = carFile, Files = new BaseItem[] { carFile }, Title = "Car" };
File.WriteAllText(Path.Combine(carDir, "car.chapters.txt"), "00:00:00 One\n00:10:00 Two\n");
await processor.FillChaptersAsync(carBook, default);
var carFirst = string.Join(",", chapters.TryGetValue(carFile.Id, out var carRead) ? carRead.Select(c => c.Name) : Array.Empty<string>());
File.WriteAllText(Path.Combine(carDir, "car.chapters.txt"), "00:00:00 One\n00:12:00 Two, corrected\n00:30:00 Three\n");
Directory.SetLastWriteTimeUtc(carDir, DateTime.UtcNow.AddMinutes(1));
await processor.FillChaptersAsync(carBook, default);
var carCorrected = ChapterNames(carFile.Id);
// Corrected again and saved in place, as most editors do: the folder's own time doesn't move.
var carFolderTime = Directory.GetLastWriteTimeUtc(carDir);
File.WriteAllText(Path.Combine(carDir, "car.chapters.txt"), "00:00:00 One\n00:14:00 Two, in place\n");
File.SetLastWriteTimeUtc(Path.Combine(carDir, "car.chapters.txt"), DateTime.UtcNow.AddMinutes(1));
var carFolderStill = Directory.GetLastWriteTimeUtc(carDir) == carFolderTime;
await processor.FillChaptersAsync(carBook, default);
var carInPlace = ChapterNames(carFile.Id);
// The side-car a link to a file elsewhere, which is corrected there: neither the folder's time nor the link's moves.
var carTarget = Path.Combine(Directory.CreateTempSubdirectory("abp-sidecar-target").FullName, "master.txt");
File.WriteAllText(carTarget, "00:00:00 One\n00:15:00 Two, linked\n");
File.Delete(Path.Combine(carDir, "car.chapters.txt"));
File.CreateSymbolicLink(Path.Combine(carDir, "car.chapters.txt"), carTarget);
Directory.SetLastWriteTimeUtc(carDir, DateTime.UtcNow.AddMinutes(1.5));
await processor.FillChaptersAsync(carBook, default);
var carLinked = ChapterNames(carFile.Id);
File.WriteAllText(carTarget, "00:00:00 One\n00:16:00 Two, at the link's target\n");
File.SetLastWriteTimeUtc(carTarget, DateTime.UtcNow.AddMinutes(1));
await processor.FillChaptersAsync(carBook, default);
var carAtTarget = ChapterNames(carFile.Id);
// The target out of reach for a while (a mount that is down), with Audible's chapters on and there: the imported chapters
// stay, and the side-car is read again once it is back.
carFile.SetProviderId(ProviderKeys.Audible, "B0SIDECAR1");
var carAudibleWas = Jellyfin.Plugin.DogEar.Plugin.Config.UseAudibleChapters;
Jellyfin.Plugin.DogEar.Plugin.Config.UseAudibleChapters = true;
var carAudible = new RouteHandler(new Dictionary<string, string>
{
    ["/books/B0SIDECAR1/chapters"] = """{"chapters":[{"startOffsetMs":0,"title":"Audible 1"},{"startOffsetMs":3300000,"title":"Audible 2"}]}""",
    ["/books/B0SIDECAR2/chapters"] = """{"chapters":[{"startOffsetMs":0,"title":"Other 1"},{"startOffsetMs":3300000,"title":"Other 2"}]}"""
});
var carProc = new BookProcessor(MetaWith(new NotFoundHandler(), carAudible), overrides, chapterMgr, scanState, NullLogger<BookProcessor>.Instance);
await carProc.FillChaptersAsync(carBook, default);
File.Delete(carTarget);
await carProc.FillChaptersAsync(carBook, default);
var carAway = ChapterNames(carFile.Id);
File.WriteAllText(carTarget, "00:00:00 One\n00:17:00 Two, back\n");
await carProc.FillChaptersAsync(carBook, default);
var carBack = ChapterNames(carFile.Id);
// Out of reach as the book is identified as another edition: that edition's chapters come, as with no side-car.
File.Delete(carTarget);
carFile.SetProviderId(ProviderKeys.Audible, "B0SIDECAR2");
await carProc.FillChaptersAsync(carBook, default);
var carOther = ChapterNames(carFile.Id);
carFile.SetProviderId(ProviderKeys.Audible, "B0SIDECAR1");
// Taken away for good, it gives way to Audible's.
File.Delete(Path.Combine(carDir, "car.chapters.txt"));
Directory.SetLastWriteTimeUtc(carDir, DateTime.UtcNow.AddMinutes(1.8));
await carProc.FillChaptersAsync(carBook, default);
var carGone = ChapterNames(carFile.Id);
Jellyfin.Plugin.DogEar.Plugin.Config.UseAudibleChapters = carAudibleWas;
Directory.Delete(Path.GetDirectoryName(carTarget)!, true);
chapters[carFile.Id] = new[] { new ChapterInfo { StartPositionTicks = 0, Name = "Own 1" }, new ChapterInfo { StartPositionTicks = Min(5), Name = "Own 2" } };
Directory.SetLastWriteTimeUtc(carDir, DateTime.UtcNow.AddMinutes(2));
await processor.FillChaptersAsync(carBook, default);
var carOwn = ChapterNames(carFile.Id);
chapters.Remove(carFile.Id);
Directory.Delete(carDir, true);
// Side-cars that are links or can't be read, each corrected in place with Audible's chapters on and there: a relative link
// in a book folder that is a link itself; one beside a dead link; one another program holds as the scan comes, also on
// the first scan after an update from 0.10.0.0, whose stamps say nothing of side-cars; one imported before 0.10.0.0,
// which kept no record of what it imported, corrected ("older") or taken away ("removed"); a new file whose own markers
// equal its side-car ("own").
string EarlierStamp(string dir, AudioBook file, string asin) => string.Join(':', Directory.GetLastWriteTimeUtc(dir).Ticks, file.DateModified.Ticks, file.RunTimeTicks, asin,
    Jellyfin.Plugin.DogEar.Plugin.Config.ReadSidecarChapters, Jellyfin.Plugin.DogEar.Plugin.Config.UseAudibleChapters);
async Task<string> Corrected(string kind)
{
    var root = Directory.CreateTempSubdirectory("abp-sidecar-" + kind).FullName;
    var dir = Directory.CreateDirectory(Path.Combine(root, "real", "a", "Book")).FullName;
    var sidecar = Path.Combine(dir, "book.chapters.txt");
    var holds = kind == "relative" ? Path.Combine(Directory.CreateDirectory(Path.Combine(root, "real", "a", "master")).FullName, "x.txt") : sidecar;
    File.WriteAllText(holds, "00:00:00 One\n00:10:00 Two\n");
    if (kind == "relative")
    {
        File.CreateSymbolicLink(sidecar, "../master/x.txt");
        Directory.CreateSymbolicLink(Path.Combine(root, "library"), dir);
        dir = Path.Combine(root, "library");
    }
    else if (kind == "beside")
    {
        File.CreateSymbolicLink(Path.Combine(dir, "chapters.txt"), Path.Combine(root, "gone.txt"));
    }

    var file = new AudioBook { Id = Guid.NewGuid(), Path = Path.Combine(dir, "book.m4b"), Name = "Book", RunTimeTicks = Min(60) };
    file.SetProviderId(ProviderKeys.Audible, "B0SIDECAR1");
    var book = new Book { Key = "sidecar-" + kind, Id = file.Id, LibraryIds = [libId], Representative = file, Files = new BaseItem[] { file }, Title = "Book" };
    var was = Jellyfin.Plugin.DogEar.Plugin.Config.UseAudibleChapters;
    Jellyfin.Plugin.DogEar.Plugin.Config.UseAudibleChapters = true;
    if (kind is "older" or "removed" or "own")
    {
        chapters[file.Id] = new[] { new ChapterInfo { StartPositionTicks = 0, Name = "One" }, new ChapterInfo { StartPositionTicks = Min(10), Name = "Two" } };
        if (kind != "own")
        {
            scanState.MarkChaptersChecked(file.Id, EarlierStamp(dir, file, "B0SIDECAR1"));
        }
    }

    await carProc.FillChaptersAsync(book, default);
    var seen = ChapterNames(file.Id);
    if (kind == "removed")
    {
        // Looked at once more before that, as something else changed in the folder.
        Directory.SetLastWriteTimeUtc(dir, DateTime.UtcNow.AddMinutes(1));
        await carProc.FillChaptersAsync(book, default);
        File.Delete(holds);
        Directory.SetLastWriteTimeUtc(dir, DateTime.UtcNow.AddMinutes(2));
    }
    else
    {
        File.WriteAllText(holds, "00:00:00 One\n00:20:00 Two, corrected\n");
        File.SetLastWriteTimeUtc(holds, DateTime.UtcNow.AddMinutes(1));
    }

    if (kind == "updated")
    {
        scanState.MarkChaptersChecked(file.Id, EarlierStamp(dir, file, "B0SIDECAR1"));
    }

    if (kind is "held" or "updated")
    {
        using (new FileStream(holds, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
        {
            await carProc.FillChaptersAsync(book, default);
            seen += " | " + ChapterNames(file.Id);
        }
    }

    await carProc.FillChaptersAsync(book, default);
    seen += " | " + ChapterNames(file.Id);
    Jellyfin.Plugin.DogEar.Plugin.Config.UseAudibleChapters = was;
    chapters.Remove(file.Id);
    Directory.Delete(root, true);
    return seen;
}

var (carRelative, carBeside, carHeld, carUpdated, carOlder) = (await Corrected("relative"), await Corrected("beside"), await Corrected("held"), await Corrected("updated"), await Corrected("older"));
// Side-cars in the code page of an older Windows, and in UTF-8 with a damaged letter. (The detector Jellyfin has for the
// other code pages isn't beside this suite, as it may not be in a later Jellyfin: tests/Harness has it.)
async Task<string> InOldLetters(string titles, byte[] bytes, string importedBroken = "")
{
    var dir = Directory.CreateTempSubdirectory("abp-letters").FullName;
    File.WriteAllBytes(Path.Combine(dir, "book.chapters.txt"), bytes);
    var file = new AudioBook { Id = Guid.NewGuid(), Path = Path.Combine(dir, "book.m4b"), Name = "Book", RunTimeTicks = Min(60) };
    var book = new Book { Key = "letters", Id = file.Id, LibraryIds = [libId], Representative = file, Files = new BaseItem[] { file }, Title = "Book" };
    var at = PathsAt(Directory.CreateTempSubdirectory().FullName);
    using (var state = new ScanState(at, NullLogger<ScanState>.Instance))
    {
        await new BookProcessor(MetaWith(new NotFoundHandler()), overrides, chapterMgr, state, NullLogger<BookProcessor>.Instance).FillChaptersAsync(book, default);
        if (importedBroken.Length > 0)
        {
            // As 0.11.0.0 left it: every odd letter U+FFFD, the file looked at.
            var broken = chapters[file.Id].Select(c => new ChapterInfo { StartPositionTicks = c.StartPositionTicks, Name = new string(c.Name!.Select(l => l > 127 ? '\uFFFD' : l).ToArray()) }).ToArray();
            chapters[file.Id] = broken;
            state.MarkChaptersImported(file.Id, importedBroken == "on record" ? broken : []);
            if (importedBroken == "before records") state.MarkChaptersLikeSidecar(file.Id, broken);
            if (importedBroken == "never updated since") state.MarkChaptersChecked(file.Id, EarlierStamp(dir, file, string.Empty));
        }
    }

    using var restarted = new ScanState(at, NullLogger<ScanState>.Instance);
    await new BookProcessor(MetaWith(new NotFoundHandler()), overrides, chapterMgr, restarted, NullLogger<BookProcessor>.Instance).FillChaptersAsync(book, default);
    var got = ChapterNames(file.Id);
    chapters.Remove(file.Id);
    Directory.Delete(dir, true);
    return got == titles ? "ok" : got;
}

var western = System.Text.CodePagesEncodingProvider.Instance.GetEncoding(1252)!.GetBytes("00:00:00 Prologue – L’été\n00:10:00 Zwölf\n");
var damaged = "00:00:00 Été à Genève?\n00:10:00 Deux\n"u8.ToArray();
damaged[Array.IndexOf(damaged, (byte)'?')] = 0xE9;
var letters = (await InOldLetters("Prologue – L’été,Zwölf", western), await InOldLetters("Prologue – L’été,Zwölf", western, "on record"),
    await InOldLetters("Prologue – L’été,Zwölf", western, "before records"), await InOldLetters("Été à Genève\uFFFD,Deux", damaged),
    await InOldLetters("Prologue – L’été,Zwölf", western, "never updated since"));
Check("side-car: one in Windows' older letters is read as it was written", letters.Item1 == "ok", letters.Item1);
Check("side-car: ...and again after the update, where its letters were imported broken", (letters.Item2, letters.Item3, letters.Item5) == ("ok", "ok", "ok"), letters.ToString());
Check("side-car: one in UTF-8 with a damaged letter loses that letter alone", letters.Item4 == "ok", letters.Item4);

var misreadAt = PathsAt(Directory.CreateTempSubdirectory().FullName);
var misreadFile = Guid.NewGuid();
using (var before = new ScanState(misreadAt, NullLogger<ScanState>.Instance))
{
    before.MarkChaptersChecked(misreadFile, "1:2:3::True:False:99");
    before.MarkChaptersImported(misreadFile, new[] { new ChapterInfo { Name = "Zw\uFFFDlf" } });
}

using (var after = new ScanState(misreadAt, NullLogger<ScanState>.Instance))
{
    Check("side-car: ...but not while it can't be read", !after.ChaptersChecked(misreadFile, "1:2:3::True:False:99") && after.ChaptersChecked(misreadFile, "1:2:3::True:False:?"));
}

// The region Audible's chapters are asked in counts: a change of it asks again. One set before it counted (its stamp
// names none) is asked for once more, and a side-car of an earlier version's is still known for what it is.
var regionDir = Directory.CreateTempSubdirectory("abp-region").FullName;
var regionFile = new AudioBook { Id = Guid.NewGuid(), Path = Path.Combine(regionDir, "book.m4b"), Name = "Book", RunTimeTicks = Min(60) };
regionFile.SetProviderId(ProviderKeys.Audible, "B0REGION01");
var regionBook = new Book { Key = "region", Id = regionFile.Id, LibraryIds = [libId], Representative = regionFile, Files = new BaseItem[] { regionFile }, Title = "Book" };
var regionAsked = new List<string>();
var regionProc = new BookProcessor(MetaWith(new NotFoundHandler(), new AnswerHandler(u =>
{
    regionAsked.Add(u.Query[^2..]);
    return u.Query.EndsWith("uk", StringComparison.Ordinal) ? (System.Net.HttpStatusCode.OK, """{"chapters":[{"startOffsetMs":0,"title":"Uk 1"},{"startOffsetMs":3300000,"title":"Uk 2"}]}""") : (System.Net.HttpStatusCode.NotFound, string.Empty);
})), overrides, chapterMgr, scanState, NullLogger<BookProcessor>.Instance);
Jellyfin.Plugin.DogEar.Plugin.Config.UseAudibleChapters = true;
var regionWas = Jellyfin.Plugin.DogEar.Plugin.Config.AudibleRegion;
foreach (var region in new[] { "us", "us", "uk", "uk" })
{
    Jellyfin.Plugin.DogEar.Plugin.Config.AudibleRegion = region;
    await regionProc.FillChaptersAsync(regionBook, default);
}

var regionChapters = ChapterNames(regionFile.Id);
var (regionOlder, regionHeld) = (await Corrected("older"), await Corrected("updated"));
Jellyfin.Plugin.DogEar.Plugin.Config.AudibleRegion = regionWas;
Jellyfin.Plugin.DogEar.Plugin.Config.UseAudibleChapters = carAudibleWas;
chapters.Remove(regionFile.Id);
Directory.Delete(regionDir, true);
Check("Audible chapters: asked again once the region changed", string.Join(",", regionAsked) == "us,uk" && regionChapters == "Uk 1,Uk 2", $"{string.Join(",", regionAsked)} {regionChapters}");
Check("side-car: one that can't be read on the first scan after an update keeps its chapters in another region too", regionHeld == "One,Two | One,Two | One,Two, corrected", regionHeld);
Check("side-car: one imported before imports were recorded is read again in another region too", regionOlder == "One,Two | One,Two, corrected", regionOlder);
Check("side-car: a relative link in a linked book folder, corrected in place, is read again", carRelative == "One,Two | One,Two, corrected", carRelative);
Check("side-car: one corrected in place beside a dead link is read again", carBeside == "One,Two | One,Two, corrected", carBeside);
Check("side-car: one corrected and held by another program keeps its chapters meanwhile, and is read once let go", carHeld == "One,Two | One,Two | One,Two, corrected", carHeld);
Check("side-car: one that can't be read on the first scan after an update keeps its chapters, and is read once it can", carUpdated == "One,Two | One,Two | One,Two, corrected", carUpdated);
Check("side-car: one imported before imports were recorded, corrected after the update, is read again", carOlder == "One,Two | One,Two, corrected", carOlder);
var (carRemoved, carOwnMarkers) = (await Corrected("removed"), await Corrected("own"));
Check("side-car: ... and taken away instead, its chapters stay from Audible's (they may be the file's own)", carRemoved == "One,Two | One,Two", carRemoved);
Check("side-car: a new file's own markers stay, though they equalled its side-car before it was corrected", carOwnMarkers == "One,Two | One,Two", carOwnMarkers);

// A file with no side-car: looked at by an earlier version, it isn't looked at again after an update (each would ask
// Audible once more), nor when a text file DogEar wouldn't read for it is saved in its folder.
var bareDir = Directory.CreateTempSubdirectory("abp-bare").FullName;
var bareFile = new AudioBook { Id = Guid.NewGuid(), Path = Path.Combine(bareDir, "bare.m4b"), Name = "Bare", RunTimeTicks = Min(60) };
File.WriteAllText(bareFile.Path, "x");
File.WriteAllText(Path.Combine(bareDir, "booklist.txt"), "x");
scanState.MarkChaptersChecked(bareFile.Id, EarlierStamp(bareDir, bareFile, string.Empty));
var bareReads = chapterReads;
await processor.FillChaptersAsync(new Book { Key = "bare-test", Id = bareFile.Id, LibraryIds = [libId], Representative = bareFile, Files = new BaseItem[] { bareFile }, Title = "Bare" }, default);
Directory.Delete(bareDir, true);
Check("side-car: a file without one keeps its stamp (another text file beside it): looked at before, it isn't again", chapterReads == bareReads, $"{chapterReads - bareReads}");
Check("side-car: corrected after its import, it is read again; the file's own chapters still win",
    (carFirst, carCorrected, carOwn) == ("One,Two", "One,Two, corrected,Three", "Own 1,Own 2"), $"{carFirst} | {carCorrected} | {carOwn}");
Check("side-car: corrected and saved in place (its folder's time unmoved), it is read again", carFolderStill && carInPlace == "One,Two, in place", $"{carFolderStill} {carInPlace}");
Check("side-car: a link, its target corrected in place, is read again", (carLinked, carAtTarget) == ("One,Two, linked", "One,Two, at the link's target"), $"{carLinked} | {carAtTarget}");
Check("side-car: one that can't be read for a while keeps its chapters from Audible's, and is read again once it can", (carAway, carBack, carGone) == ("One,Two, at the link's target", "One,Two, back", "Audible 1,Audible 2"),
    $"{carAway} | {carBack} | {carGone}");
Check("side-car: one that can't be read doesn't keep a newly identified edition's chapters out", carOther == "Other 1,Other 2", carOther);

// A chapter save landing while another is built on the record as it was (another admin's, or a convert's migration moving
// the chapters to the new files: dogear-bug-chapter-save-races): the later save is refused and writes nothing, so the
// one that landed is kept, in the record and in Jellyfin. It used to be replaced by the later list whole.
// The book's edit taken away first, so this save reads Jellyfin's chapters (an edited file's aren't read): the other save
// lands as they are read, after this one read the record.
var raceKept = overrides.Get(edBook.Key)!; // the book has edits: the chapter saves above
overrides.Update(edBook.Key, o =>
{
    o!.Chapters = null; // raceKept was just read from it
    return o;
});
BookService.ChaptersChanged();
var raceList = svc.GetChapters(edBook, out _).Select(c => Ce(c.FileIndex, c.StartTicks / (double)Min(1), c.Title == "Part One" ? "Mine" : c.Title)).ToList();
var raceJellyfin = chapters[edFile.Id][0].Name;
BookService.ChaptersChanged(); // so this save reads Jellyfin's chapters again, after the record
onChapterRead = () => overrides.Update(edBook.Key, o =>
{
    o ??= new BookOverride();
    o.Chapters = raceKept.Chapters;
    return o;
});
var raceAnswer = svc.EditChapters(edBook, raceList);
var raceRecord = overrides.Get(edBook.Key)?.Chapters?.Marks?[0][0].Title;
Check("chapter editor: a save that lands while another is built is kept: the other is refused, and writes nothing to Jellyfin",
    raceAnswer?.StartsWith("The chapters changed while these were edited", StringComparison.Ordinal) == true && onChapterRead is null
    && raceRecord == "Part One" && chapters[edFile.Id][0].Name == raceJellyfin,
    $"{raceAnswer} {raceRecord} {chapters[edFile.Id][0].Name} {raceJellyfin}");
onChapterRead = null;
overrides.Set(edBook.Key, raceKept);
BookService.ChaptersChanged();
edExpected = Chs(edBook);
await svc.EditAsync(edBook, new EditRequest { Title = "Kindred", Author = "Octavia E. Butler", Series = "Standalones", SeriesIndex = 1 }, default);
index.Invalidate();
edBook = index.FindByAnyId(edFile.Id)!;
Check("chapter editor: a metadata edit keeps the chapters", Chs(edBook) == edExpected, Chs(edBook));
var edCopy = overrides.Get(edBook.Key)!;
edCopy.Chapters!.Marks![0] = new[] { new ChapterMark { Title = "Changed, not saved" } };
Check("chapter editor: the store hands out copies of the chapters too", overrides.Get(edBook.Key)!.Chapters!.Marks![0][0].Title == "Part One");
// An edit of the description alone doesn't pin the author, the series or its number (the dialog sends them all): a later
// rename of the author's or the series' folder shows, once the edit is carried over to the new path (as RenameTracker
// does). A series cleared or changed by the edit, and a number changed, are still kept (dogear-bug-edit-pins-layout).
var layoutFile = Ab($"{Root}/Pin Author/Pin Series/2 - Pin Book/Pin Book.m4b", 30, mixed: false, name: "Pin Book");
allItems.Add(layoutFile);
index.Invalidate();
var layoutBook = index.FindByAnyId(layoutFile.Id)!;
await svc.EditAsync(layoutBook, new EditRequest { Title = layoutBook.Title, Author = layoutBook.Author, Series = layoutBook.Series, SeriesIndex = layoutBook.SeriesIndex, Overview = "Only this changed" }, default);
var layoutKept = overrides.Get(layoutBook.Key)!;
layoutFile.Path = $"{Root}/Renamed Author/Renamed Series/2 - Pin Book/Pin Book.m4b";
index.Invalidate();
overrides.Set(index.FindByAnyId(layoutFile.Id)!.Key, layoutKept);
index.Invalidate();
var layoutRenamed = index.FindByAnyId(layoutFile.Id)!;
var layoutShows = (layoutRenamed.Author, layoutRenamed.Series, layoutRenamed.SeriesIndex, layoutKept.Overview);
// Jellyfin's item keeps the author and the series the edit didn't change (written from the folder's when not stored).
var layoutItem = (layoutFile.SeriesName, string.Join(",", peopleOf.GetValueOrDefault(layoutFile.Id, new()).Where(p => p.Type == Jellyfin.Data.Enums.PersonKind.Author).Select(p => p.Name)));
await svc.EditAsync(layoutRenamed, new EditRequest { Title = layoutRenamed.Title, Author = layoutRenamed.Author, Series = "", SeriesIndex = layoutRenamed.SeriesIndex }, default);
index.Invalidate();
var layoutCleared = index.FindByAnyId(layoutFile.Id)!.Series;
await svc.EditAsync(layoutRenamed, new EditRequest { Title = layoutRenamed.Title, Author = "Other Author", Series = "Renamed Series", SeriesIndex = 5 }, default);
index.Invalidate();
var layoutChanged = index.FindByAnyId(layoutFile.Id)!;
Check("edit: a description edit doesn't pin author, series or number: renamed folders show; a cleared series, another author and number are kept",
    layoutShows == ("Renamed Author", "Renamed Series", 2m, "Only this changed") && layoutItem == ("Pin Series", "Pin Author") && layoutCleared is null
    && (layoutChanged.Author, layoutChanged.Series, layoutChanged.SeriesIndex) == ("Other Author", "Renamed Series", 5m),
    $"{layoutShows} {layoutItem} {layoutCleared} {layoutChanged.Author} {layoutChanged.Series} {layoutChanged.SeriesIndex}");
allItems.Remove(layoutFile);
index.Invalidate();

// A series the edit gave a book whose folders give none stays kept at the next edit, though the item now carries it
// (the index reads a series from the item when the folders give none), so a refresh that changes the item's series
// doesn't lose it (final review round).
var ownSeriesFile = Ab($"{Root}/Own Author/Own Book/Own Book.m4b", 30, mixed: false, name: "Own Book");
allItems.Add(ownSeriesFile);
index.Invalidate();
var ownSeriesBook = index.FindByAnyId(ownSeriesFile.Id)!;
await svc.EditAsync(ownSeriesBook, new EditRequest { Title = ownSeriesBook.Title, Author = ownSeriesBook.Author, Series = "Saga", SeriesIndex = 2 }, default);
index.Invalidate();
ownSeriesBook = index.FindByAnyId(ownSeriesFile.Id)!;
await svc.EditAsync(ownSeriesBook, new EditRequest { Title = ownSeriesBook.Title, Author = ownSeriesBook.Author, Series = ownSeriesBook.Series, SeriesIndex = ownSeriesBook.SeriesIndex, Overview = "Narrator only" }, default);
ownSeriesFile.SeriesName = null; // a metadata refresh replaced it
index.Invalidate();
var ownSeriesShows = index.FindByAnyId(ownSeriesFile.Id)!;
Check("edit: a series the edit gave a book outside any series folder is still kept after another edit and a refresh",
    (ownSeriesShows.Series, ownSeriesShows.SeriesIndex) == ("Saga", 2m), $"{ownSeriesShows.Series} {ownSeriesShows.SeriesIndex}");
allItems.Remove(ownSeriesFile);

// The same where the series folder's name cleans to nothing ("[MP3]"): its series is the item's own too (review).
var bracketFile = Ab($"{Root}/Bracket Author/[MP3]/Bracket Book/Bracket Book.m4b", 30, mixed: false, name: "Bracket Book");
allItems.Add(bracketFile);
index.Invalidate();
var bracketBook = index.FindByAnyId(bracketFile.Id)!;
await svc.EditAsync(bracketBook, new EditRequest { Title = bracketBook.Title, Author = bracketBook.Author, Series = "Saga", SeriesIndex = 2 }, default);
index.Invalidate();
bracketBook = index.FindByAnyId(bracketFile.Id)!;
await svc.EditAsync(bracketBook, new EditRequest { Title = bracketBook.Title, Author = bracketBook.Author, Series = bracketBook.Series, SeriesIndex = bracketBook.SeriesIndex, Overview = "Narrator only" }, default);
bracketFile.SeriesName = null;
index.Invalidate();
var bracketShows = index.FindByAnyId(bracketFile.Id)!.Series;
Check("edit: a series the edit gave a book whose series folder's name cleans to nothing is still kept after another edit and a refresh",
    bracketShows == "Saga", $"{bracketShows}");
allItems.Remove(bracketFile);

// A description edit doesn't pin a metadata series that carries stray spaces (the dialog sends it trimmed) (review).
var spacedFile = Ab($"{Root}/Spaced Author/Spaced Book/Spaced Book.m4b", 30, mixed: false, name: "Spaced Book");
spacedFile.SeriesName = "Foundation ";
allItems.Add(spacedFile);
index.Invalidate();
var spacedBook = index.FindByAnyId(spacedFile.Id)!;
await svc.EditAsync(spacedBook, new EditRequest { Title = spacedBook.Title, Author = spacedBook.Author, Series = spacedBook.Series?.Trim(), SeriesIndex = spacedBook.SeriesIndex, Overview = "Only this" }, default);
var spacedKept = overrides.Get(spacedBook.Key)!.Series;
Check("edit: a description edit doesn't pin a metadata series with stray spaces", spacedKept is null, $"'{spacedKept}'");
allItems.Remove(spacedFile);
index.Invalidate();

// A number edited in the folder's series follows the folder (the user's choice, 20 Dec): a series folder renamed keeps
// the book in it, and after a move to another series' folder the edited number shows there.
var numberFile = Ab($"{Root}/Num Author/Num Series/3 - Num Book/Num Book.m4b", 30, mixed: false, name: "Num Book");
allItems.Add(numberFile);
index.Invalidate();
var numberBook = index.FindByAnyId(numberFile.Id)!;
await svc.EditAsync(numberBook, new EditRequest { Title = numberBook.Title, Author = numberBook.Author, Series = numberBook.Series, SeriesIndex = 3.5m }, default);
var numberKept = overrides.Get(numberBook.Key)!;
numberFile.Path = $"{Root}/Num Author/Renamed Num Series/3 - Num Book/Num Book.m4b";
index.Invalidate();
overrides.Set(index.FindByAnyId(numberFile.Id)!.Key, numberKept);
index.Invalidate();
var numberRenamed = index.FindByAnyId(numberFile.Id)!;
Check("edit: a number edited in the folder's series follows a rename of the series folder",
    (numberRenamed.Series, numberRenamed.SeriesIndex, numberKept.Series) == ("Renamed Num Series", 3.5m, null), $"{numberRenamed.Series} {numberRenamed.SeriesIndex} {numberKept.Series}");
allItems.Remove(numberFile);
index.Invalidate();

// Whole-plugin review before 0.10.0.0: an author folder named "Last, First" is one author, also on Jellyfin's item after
// an edit that didn't change it; an author typed with commas is several. Found, the folder's name was split in two.
var commaFile = Ab($"{Root}/Weir, Andy/Project Hail Mary/Project Hail Mary.m4b", 30, mixed: false, name: "Project Hail Mary");
allItems.Add(commaFile);
index.Invalidate();
var commaBook = index.FindByAnyId(commaFile.Id)!;
string AuthorsOf(BaseItem item) => string.Join("|", peopleOf.GetValueOrDefault(item.Id, new()).Where(p => p.Type == Jellyfin.Data.Enums.PersonKind.Author).Select(p => p.Name));
await svc.EditAsync(commaBook, new EditRequest { Title = commaBook.Title, Author = commaBook.Author, Overview = "Only this changed" }, default);
var commaKept = AuthorsOf(commaFile);
await svc.EditAsync(index.FindByAnyId(commaFile.Id)!, new EditRequest { Title = commaBook.Title, Author = "Douglas Preston, Lincoln Child" }, default);
var commaTyped = AuthorsOf(commaFile);
allItems.Remove(commaFile);
index.Invalidate();
Check("edit: a \"Last, First\" author folder stays one author; an author typed with commas is several",
    (commaKept, commaTyped) == ("Weir, Andy", "Douglas Preston|Lincoln Child"), $"{commaKept} / {commaTyped}");

// Whole-plugin review before 0.10.0.0: a number the folders give, emptied by an edit, stays empty, in the folder's
// series and in a series of the edit's own. Found, the folder's number came back at the next build.
var unnumberedFile = Ab($"{Root}/Num Author/Num Series/3 - Unnumbered/Unnumbered.m4b", 30, mixed: false, name: "Unnumbered");
allItems.Add(unnumberedFile);
index.Invalidate();
var unnumberedBook = index.FindByAnyId(unnumberedFile.Id)!;
var unnumberedBefore = unnumberedBook.SeriesIndex;
await svc.EditAsync(unnumberedBook, new EditRequest { Title = unnumberedBook.Title, Author = unnumberedBook.Author, Series = unnumberedBook.Series, SeriesIndex = null }, default);
var unnumberedShows = index.FindByAnyId(unnumberedFile.Id)!;
await svc.EditAsync(unnumberedShows, new EditRequest { Title = unnumberedBook.Title, Author = unnumberedBook.Author, Series = "Own Series", SeriesIndex = null }, default);
var unnumberedOwn = index.FindByAnyId(unnumberedFile.Id)!;
Check("edit: a number the folders give, emptied, stays empty (in the folder's series and in one of the edit's own)",
    (unnumberedBefore, unnumberedShows.Series, unnumberedShows.SeriesIndex, unnumberedOwn.Series, unnumberedOwn.SeriesIndex) == (3m, "Num Series", null, "Own Series", null),
    $"{unnumberedBefore} {unnumberedShows.Series} {unnumberedShows.SeriesIndex} {unnumberedOwn.Series} {unnumberedOwn.SeriesIndex}");
allItems.Remove(unnumberedFile);
index.Invalidate();

// A series from the item's metadata (no series folder) that the edit clears stays cleared after a refresh brings it back
// (final review round, fix-only: pinned).
var clearFile = Ab($"{Root}/Clear Author/Clear Book/Clear Book.m4b", 30, mixed: false, name: "Clear Book");
clearFile.SeriesName = "Foundation";
allItems.Add(clearFile);
index.Invalidate();
var clearBook = index.FindByAnyId(clearFile.Id)!;
var clearBefore = clearBook.Series;
await svc.EditAsync(clearBook, new EditRequest { Title = clearBook.Title, Author = clearBook.Author, Series = "", SeriesIndex = null }, default);
clearFile.SeriesName = "Foundation"; // a metadata refresh brought it back
index.Invalidate();
var clearShows = index.FindByAnyId(clearFile.Id)!.Series;
Check("edit: a metadata series the edit cleared stays cleared after a refresh brings it back", clearBefore == "Foundation" && clearShows is null, $"{clearBefore} {clearShows}");
allItems.Remove(clearFile);
index.Invalidate();

var edits = new EditController(svc, users, meta) { ControllerContext = controller.ControllerContext };
// Identify, the book's files changed before the match is written, or as it is (from the ask given on).
foreach (var from in new[] { 1, 2 })
{
    var changingAsks = 0;
    Func<Book, bool> changing = _ => ++changingAsks >= from;
    ResponseCache.Clear();
    svc.FilesHeld += changing;
    var matchHeld = await turnEdits.ApplyMetadataAsync(edBook.Id, new MatchRequest { Source = "OpenLibrary", Id = "OL42W" }, default);
    svc.FilesHeld -= changing;
    Check($"Identify while the book's files are being changed (seen at ask {from}): told to pick again, as the new files get the match the book had",
        Code(matchHeld) == 503 && changingAsks == from, $"{Code(matchHeld)} {changingAsks}");
}
Check("chapter editor: the endpoint refuses a bad list", edits.SaveChapters(edBook.Id, new ChaptersEditRequest()) is Microsoft.AspNetCore.Mvc.BadRequestObjectResult);
Check("sleep timer: the settings endpoint refuses a timer that isn't minutes or \"chapter\", and a bedtime past 23",
    controller.SaveSettings(edBook.Id, new BookSettingsRequest { SleepTimer = "soon" }) is Microsoft.AspNetCore.Mvc.BadRequestObjectResult
    && controller.SaveSettings(edBook.Id, new BookSettingsRequest { BedtimeHour = 24 }) is Microsoft.AspNetCore.Mvc.BadRequestObjectResult
    && controller.SaveSettings(edBook.Id, new BookSettingsRequest { SleepTimer = "45", BedtimeHour = 21 }) is Microsoft.AspNetCore.Mvc.NoContentResult
    && store.GetSleep(user.Id) == ("45", 21));
Check("chapter editor: the endpoint saves a good one (a chapter deleted, one renamed)",
    edits.SaveChapters(edBook.Id, new ChaptersEditRequest { Chapters = { Ce(0, 0, "Part One"), Ce(0, 150, "Finale") } }) is Microsoft.AspNetCore.Mvc.NoContentResult
    && Chs(edBook) == "0:0:Part One|0:150:Finale", Chs(edBook));
// A save DogEar couldn't write to disk: the endpoint says so (500), so the page doesn't say Saved; once writes work again,
// the next save answers as before (dogear-bug-edit-save-ignored).
var edBlock = Path.Combine(tmp, "Audiobooks", "overrides.json.tmp");
Directory.CreateDirectory(edBlock);
var edUnsaved = edits.SaveChapters(edBook.Id, new ChaptersEditRequest { Chapters = { Ce(0, 0, "Part One"), Ce(0, 150, "Finale") } });
Directory.Delete(edBlock);
var edSavedAgain = edits.SaveChapters(edBook.Id, new ChaptersEditRequest { Chapters = { Ce(0, 0, "Part One"), Ce(0, 150, "Finale") } });
Check("chapter editor: a save that can't be written to disk answers 500, and the next one that can answers as before",
    edUnsaved is Microsoft.AspNetCore.Mvc.ObjectResult { StatusCode: 500 } && edSavedAgain is Microsoft.AspNetCore.Mvc.NoContentResult && !svc.EditsUnsaved,
    $"{edUnsaved} {edSavedAgain}");
var edFileRenamed = Ab($"{Root}/Octavia E. Butler/Kindred/01 - Kindred.m4b", 200, mixed: false, name: "Kindred"); edFileRenamed.Size = edFile.Size;
allItems.Remove(edFile); allItems.Add(edFileRenamed); // the file renamed: Jellyfin makes a new item, reading the file's own chapters
chapters[edFileRenamed.Id] = new[] { new ChapterInfo { StartPositionTicks = 0, Name = "Track 1" } };
index.Invalidate();
await renames.MigrateAsync();
edFile = edFileRenamed;
edBook = index.FindByAnyId(edFile.Id)!;
Check("chapter editor: a renamed file keeps the edit", Chs(edBook) == "0:0:Part One|0:150:Finale", Chs(edBook));
await processor.FillChaptersAsync(edBook, default);
Check("chapter editor: ...and the next scan puts it into Jellyfin's new item", chapters[edFile.Id].Select(c => c.Name).SequenceEqual(new[] { "Part One", "Finale" }));
edFile.Size = 61_000_009; // replaced by another encode: the markers were set on the old one
index.Invalidate();
edBook = index.FindByAnyId(edFile.Id)!;
chapters[edFile.Id] = new[] { new ChapterInfo { StartPositionTicks = 0, Name = "Opening" }, new ChapterInfo { StartPositionTicks = Min(100), Name = "Closing" } }; // Jellyfin reads the new file
Check("chapter editor: a file replaced since: the edit no longer fits it, the new file's chapters show",
    Chs(edBook) == "0:0:Opening|0:100:Closing" && overrides.Get(edBook.Key)!.ChaptersFor(edBook) is null, Chs(edBook));
const double OneSec = 1 / 60.0;
var tooNearAfter = svc.EditChapters(edBook, new[] { Ce(0, 0, "Opening"), Ce(0, 100, "Closing"), Ce(0, 100 + OneSec, "Blink") });
var tooNearBefore = svc.EditChapters(edBook, new[] { Ce(0, 0, "Opening"), Ce(0, 100 - OneSec, "Blink"), Ce(0, 100, "Closing") });
var tooNearEnd = svc.EditChapters(edBook, new[] { Ce(0, 0, "Opening"), Ce(0, 100, "Closing"), Ce(0, 200 - OneSec, "Blink") });
var tooNearMoved = svc.EditChapters(edBook, new[] { Ce(0, 0, "Opening"), Ce(0, OneSec, "Closing") });
Check("chapter editor: refused: a chapter added or moved under 2 seconds from another or the file's end, naming it",
    tooNearAfter == "\"Blink\" would start less than 2 seconds from \"Closing\"." && tooNearBefore == "\"Blink\" would start less than 2 seconds from \"Closing\"."
    && tooNearEnd == "\"Blink\" would start less than 2 seconds from the end of its file." && tooNearMoved == "\"Closing\" would start less than 2 seconds from \"Opening\".",
    string.Join(" / ", tooNearAfter, tooNearBefore, tooNearEnd, tooNearMoved));
Check("chapter editor: ...and saves nothing", Chs(edBook) == "0:0:Opening|0:100:Closing" && overrides.Get(edBook.Key)!.ChaptersFor(edBook) is null, Chs(edBook));
Check("chapter editor: 2 seconds is long enough", svc.EditChapters(edBook, new[] { Ce(0, 0, "Opening"), Ce(0, 100, "Closing"), new ChapterEditDto { FileIndex = 0, StartTicks = Min(100) + TimeSpan.FromSeconds(2).Ticks, Title = "Two seconds" } }) is null
    && svc.GetChapters(edBook, out _).Count == 3);
chapters[edFile.Id] = new[] { new ChapterInfo { StartPositionTicks = 0, Name = "Opening" }, new ChapterInfo { StartPositionTicks = TimeSpan.FromSeconds(0.5).Ticks, Name = "Blip" },
    new ChapterInfo { StartPositionTicks = Min(100), Name = "Closing" } };
var edNoChapters = overrides.Get(edBook.Key)!;
edNoChapters.Chapters = null;
overrides.Set(edBook.Key, edNoChapters); // back to the file's own chapters, one of them half a second long
BookService.ChaptersChanged();
var shortOwn = svc.GetChapters(edBook, out _).Select(c => new ChapterEditDto { FileIndex = c.FileIndex, StartTicks = c.StartTicks, Title = c.Title == "Closing" ? "The End" : c.Title }).ToList();
var shortOwnError = svc.EditChapters(edBook, shortOwn);
Check("chapter editor: a file's own short chapter doesn't stop other edits", shortOwnError is null && Chs(edBook).EndsWith(":The End", StringComparison.Ordinal), shortOwnError + " " + Chs(edBook));

var mbFolder = new Folder { Id = Guid.NewGuid(), Path = $"{Root}/Arkady Martine/A Memory Called Empire", Name = "A Memory Called Empire" };
var mbFiles = new[] { Ab($"{mbFolder.Path}/Part 1.mp3", 60), Ab($"{mbFolder.Path}/Part 2.mp3", 60) };
mbFiles[0].Size = 78_000_001; mbFiles[1].Size = 78_000_002;
folders.Add(mbFolder);
allItems.AddRange(mbFiles);
index.Invalidate();
var mbBook = index.FindByAnyId(mbFiles[0].Id)!;
Check("chapter editor: a book whose chapters are its files", Chs(mbBook) == "0:0:Part 1|1:0:Part 2", Chs(mbBook));
Check("chapter editor: refused: each file keeps a chapter", svc.EditChapters(mbBook, new[] { Ce(0, 0, "A") }) is not null);
Check("chapter editor: refused: files as chapters can only be renamed", svc.EditChapters(mbBook, new[] { Ce(0, 0, "A"), Ce(0, 10, "B"), Ce(1, 0, "C") }) is not null);
Check("chapter editor: files as chapters renamed, an emptied title back to the file's",
    svc.EditChapters(mbBook, new[] { Ce(0, 0, "The Radch"), Ce(1, 0, " ") }) is null && Chs(mbBook) == "0:0:The Radch|1:0:Part 2"
    && !chapters.ContainsKey(mbFiles[0].Id), Chs(mbBook));
var mbEdit = overrides.Get(mbBook.Key)!; // ! : saved above
mbEdit.Chapters = new ChapterEdit { Files = mbBook.FileKeys().AsEnumerable().Reverse().ToList(), Titles = new() { [1] = "The Radch" } };
overrides.Set(mbBook.Key, mbEdit); // as saved when another version of DogEar ordered the files the other way
index.Invalidate();
await renames.MigrateAsync();
Check("chapter editor: the files in another order: the edit follows, and is stored so", Chs(index.FindByAnyId(mbFiles[0].Id)!) == "0:0:The Radch|1:0:Part 2"
    && overrides.Get(mbBook.Key)!.Chapters is { } mbNow && mbNow.Files.SequenceEqual(mbBook.FileKeys()) && mbNow.Titles!.Keys.Single() == 0);
var mbMore = Ab($"{mbFolder.Path}/Part 3.mp3", 60); mbMore.Size = 78_000_003;
allItems.Add(mbMore);
index.Invalidate();
mbBook = index.FindByAnyId(mbFiles[0].Id)!;
Check("chapter editor: a file added since: the edit no longer fits the book", Chs(mbBook) == "0:0:Part 1|1:0:Part 2|2:0:Part 3", Chs(mbBook));

// ---------- listening again to a book finished in Jellyfin only (no record of DogEar's): the later parts reopen, heard
// when Jellyfin says (a part played with no date: as long ago as can be)
var jfFolder = new Folder { Id = Guid.NewGuid(), Path = $"{Root}/Ann Leckie/Ancillary Sword", Name = "Ancillary Sword" };
var jfFiles = Enumerable.Range(1, 3).Select(n => { var x = Ab($"{jfFolder.Path}/0{n} Part {n}.mp3", 30, name: "Part " + n); x.Size = 34_000_000 + n; return x; }).ToList();
folders.Add(jfFolder);
allItems.AddRange(jfFiles);
index.Invalidate();
var jfBook = index.FindByAnyId(jfFiles[0].Id)!;
var jfHeard = new DateTime(2026, 3, 1, 20, 0, 0, DateTimeKind.Utc);
userData[(user.Id, jfFiles[0].Id)] = new UserItemData { Key = "k", Played = true, LastPlayedDate = jfHeard.AddHours(-2) };
userData[(user.Id, jfFiles[1].Id)] = new UserItemData { Key = "k", Played = true, LastPlayedDate = jfHeard };
userData[(user.Id, jfFiles[2].Id)] = new UserItemData { Key = "k", Played = true };
Check("finished in Jellyfin only: the book reads as finished", svc.GetResume(jfBook, user).IsFinished && jfFiles.All(f => store.Get(user.Id, f.Id) is null));
Raise("PlaybackProgress", Prog(jfFiles[0], 12));
var jfPart2 = store.Get(user.Id, jfFiles[1].Id);
var jfPart3 = store.Get(user.Id, jfFiles[2].Id);
Check("finished in Jellyfin only, listened to again: the later parts reopen, heard when Jellyfin says",
    jfPart2 is { F: false, P: 0 } && jfPart2.T == jfHeard && jfPart3 is { F: false, P: 0 } && jfPart3.T == DateTime.MinValue.AddDays(1)
    && svc.GetResume(jfBook, user) is { IsFinished: false, FileIndex: 0 },
    $"{jfPart2?.F} {jfPart2?.T:o} / {jfPart3?.F} {jfPart3?.T:o}");
Check("finished in Jellyfin only, listened to again: that listen counts, when it was last heard", listening.TimesFinished(user.Id, jfBook.Id) == 1
    && listening.Snapshot(user.Id).Finished.TryGetValue(jfBook.Id, out var jfFinishes) && jfFinishes.SequenceEqual(new[] { jfHeard }));

// ...and a book played in Jellyfin with no date at all: that listen counts too, dated when the new one started, not year 1
var jfNoDate = Ab($"{Root}/Ann Leckie/Ancillary Mercy/Ancillary Mercy.m4b", 600, mixed: false, name: "Ancillary Mercy"); jfNoDate.Size = 35_000_001;
allItems.Add(jfNoDate);
index.Invalidate();
var jfNoDateBook = index.FindByAnyId(jfNoDate.Id)!;
userData[(user.Id, jfNoDate.Id)] = new UserItemData { Key = "k", Played = true };
Check("played in Jellyfin with no date: finished, when isn't known (not year 1)", svc.GetResume(jfNoDateBook, user) is { IsFinished: true, LastActivityUtc: null }, $"{svc.GetResume(jfNoDateBook, user).LastActivityUtc:o}");
Raise("PlaybackProgress", Prog(jfNoDate, 12));
var jfNoDateFinishes = listening.Snapshot(user.Id).Finished.GetValueOrDefault(jfNoDateBook.Id);
Check("played in Jellyfin with no date, listened to again: that listen counts, dated now, not year 1",
    jfNoDateFinishes is [var jfNoDateAt] && (DateTime.UtcNow - jfNoDateAt).Duration() < TimeSpan.FromMinutes(1), string.Join(",", jfNoDateFinishes?.Select(f => f.ToString("o")) ?? Array.Empty<string>()));

// ---------- a request cut off once something is saved: the rest goes on whole (an edit, a cover, Identify), as Jellyfin's
// own edits do, and the plugin's pages show it
var cutFile = Ab($"{Root}/Octavia E. Butler/Dawn/Dawn.m4b", 400, mixed: false, name: "Dawn"); cutFile.Size = 77_000_001;
allItems.Add(cutFile);
index.Invalidate();
var cutBook = index.FindByAnyId(cutFile.Id)!;
int SavesOf(Guid id) { lock (itemSaves) { return itemSaves.Count(i => i == id); } }
// Whether the request was cut off and Jellyfin saved the item after that.
async Task<bool> CutOff(Func<CancellationToken, Task> request)
{
    using var cut = new CancellationTokenSource();
    var before = SavesOf(cutFile.Id);
    abortRequest = cut;
    try
    {
        await request(cut.Token);
    }
    catch (OperationCanceledException)
    {
    }
    finally
    {
        abortRequest = null;
    }

    return cut.IsCancellationRequested && SavesOf(cutFile.Id) > before;
}

var cutEdit = await CutOff(ct => svc.EditAsync(cutBook, new EditRequest { Title = "Dawn", Author = "Octavia E. Butler", Series = "Xenogenesis", SeriesIndex = 1 }, ct));
Check("edit cut off at the people: the item saved whole, its fields locked, and the plugin's pages show it",
    cutEdit && cutFile.LockedFields.Contains(MetadataField.Cast) && index.GetBook(cutBook.Id)?.Series == "Xenogenesis", $"{cutEdit} {string.Join(",", cutFile.LockedFields)} {index.GetBook(cutBook.Id)?.Series}");
// ReapplyAsync takes no token, so no cut-off can reach it: CutOff only tells that Jellyfin saved the people (they cut
// the request off) and then the item
var cutReapply = await CutOff(_ => svc.ReapplyAsync(cutBook, AllOwed(cutBook.Key)));
Check("an edit put back after a rename: Jellyfin saves its people, then the item", cutReapply);
var cutCover = await CutOff(ct => svc.SaveCoverAsync(cutBook, Png(1, 2, 3), ct));
Check("cover upload cut off once Jellyfin has the image: the item saved, the cover kept with the book", cutCover && File.Exists(CoverAt(overrides.Get(cutBook.Key)?.CoverFile)), $"{cutCover} {overrides.Get(cutBook.Key)?.CoverFile}");
var cutUrl = await CutOff(ct => svc.SaveCoverFromUrlAsync(cutBook, "https://example.org/dawn.jpg", ct));
Check("cover from an address cut off once Jellyfin has it: the item saved, the address kept with the book", cutUrl && overrides.Get(cutBook.Key)?.CoverUrl == "https://example.org/dawn.jpg", $"{cutUrl} {overrides.Get(cutBook.Key)?.CoverUrl}");
using (var cutFirst = new CancellationTokenSource())
{
    cutFirst.Cancel();
    var (cutFirstImages, cutFirstSaves) = (savedImages.Count, SavesOf(cutFile.Id));
    string cutFirstEnd;
    try
    {
        await svc.SaveCoverFromUrlAsync(cutBook, "https://example.org/dawn-first.jpg", cutFirst.Token);
        cutFirstEnd = "ran";
    }
    catch (OperationCanceledException ex)
    {
        cutFirstEnd = ex.GetType().Name;
    }

    Check("cover from an address, its request cut off before it starts: no image saved, the item not saved, the address as it was",
        cutFirstEnd != "ran" && savedImages.Count == cutFirstImages && SavesOf(cutFile.Id) == cutFirstSaves && overrides.Get(cutBook.Key)?.CoverUrl == "https://example.org/dawn.jpg",
        $"{cutFirstEnd} {savedImages.Count - cutFirstImages} {SavesOf(cutFile.Id) - cutFirstSaves} {overrides.Get(cutBook.Key)?.CoverUrl}");
}

// Cut off during the download (the tab reloaded while a slow host answers), then a cover uploaded: the download stops
// with its request, so it can't land over the upload afterwards
using (var abandon = new CancellationTokenSource())
{
    var abandonImages = savedImages.Count;
    var abandonGate = imageHosts.Hold();
    var abandoned = svc.SaveCoverFromUrlAsync(cutBook, "https://slow.example.org/abandoned.jpg", abandon.Token);
    await Task.WhenAny(imageHosts.Waiting.Task, Task.Delay(TimeSpan.FromSeconds(10)));
    abandon.Cancel();
    await svc.SaveCoverAsync(cutBook, Png(7, 8, 9), default);
    var abandonUpload = overrides.Get(cutBook.Key)?.CoverFile;
    imageHosts.Gate = null;
    abandonGate.SetResult(); // the slow host answers
    string abandonEnd;
    try
    {
        await abandoned;
        abandonEnd = "ran";
    }
    catch (OperationCanceledException ex)
    {
        abandonEnd = ex.GetType().Name;
    }

    Check("cover from an address, its request cut off during the download, then a cover uploaded: the download stops there, the upload stays the cover",
        abandonEnd != "ran" && savedImages.Count == abandonImages + 1 && overrides.Get(cutBook.Key) is { CoverUrl: null } abandonAfter && abandonAfter.CoverFile == abandonUpload && File.Exists(CoverAt(abandonUpload)),
        $"{abandonEnd} {savedImages.Count - abandonImages} {overrides.Get(cutBook.Key)?.CoverUrl} {File.Exists(abandonUpload ?? "")}");
}

ResponseCache.Clear();
var cutEdits = new EditController(svc, users, MetaWith(olHttp)) { ControllerContext = controller.ControllerContext };
var cutIdentify = await CutOff(ct => cutEdits.ApplyMetadataAsync(cutBook.Id, new MatchRequest { Source = "OpenLibrary", Id = "OL42W" }, ct));
Check("Identify cut off at the people: the match saved whole, the book's stored edits forgotten", cutIdentify && overrides.Get(cutBook.Key) is { HasItemEdits: false }, $"{cutIdentify} {overrides.Get(cutBook.Key)?.HasItemEdits}");
// Cut off while Jellyfin writes the image over the cover's file: it is given no token to stop at, as with Jellyfin's own
// upload (Jellyfin.Api/Controllers/ImageController.cs:379), so the image is written whole and the item saved
CancellationToken LastImageToken() { lock (imageTokens) { return imageTokens[^1]; } }
cutWhileWriting = true;
var cutWriting = await CutOff(ct => svc.SaveCoverAsync(cutBook, Png(4, 5, 6), ct));
var cutWritingToken = LastImageToken();
var cutWritingCover = overrides.Get(cutBook.Key)?.CoverFile;
var cutWritingCoverKept = File.Exists(CoverAt(cutWritingCover));
var cutWritingUrl = await CutOff(ct => svc.SaveCoverFromUrlAsync(cutBook, "https://example.org/dawn-2.jpg", ct));
var cutWritingUrlToken = LastImageToken();
cutWhileWriting = false;
Check("cover upload cut off while Jellyfin writes the image: given no token, the image written whole, the item saved, the cover kept",
    cutWriting && !cutWritingToken.CanBeCanceled && cutWritingCoverKept, $"{cutWriting} {cutWritingToken.CanBeCanceled} {cutWritingCover}");
Check("cover from an address cut off while Jellyfin writes it: the same", cutWritingUrl && !cutWritingUrlToken.CanBeCanceled && overrides.Get(cutBook.Key)?.CoverUrl == "https://example.org/dawn-2.jpg",
    $"{cutWritingUrl} {cutWritingUrlToken.CanBeCanceled} {overrides.Get(cutBook.Key)?.CoverUrl}");

// Identify cut off during its match's cover download (the tab reloaded while a slow host answers), then a cover
// uploaded: the match is still saved whole, without its cover, whose download stops with the request, so it can't land
// over the upload afterwards and have the upload's kept copy forgotten
ResponseCache.Clear();
var abandonEdits = new EditController(svc, users, MetaWith(coverHttp)) { ControllerContext = controller.ControllerContext };
using (var abandonIdentify = new CancellationTokenSource())
{
    var (abandonIdImages, abandonIdSaves, abandonIdRequests) = (savedImages.Count, SavesOf(cutFile.Id), imageHosts.Requested.Count);
    var abandonIdGate = imageHosts.Hold();
    var abandonedId = abandonEdits.ApplyMetadataAsync(cutBook.Id, new MatchRequest { Source = "OpenLibrary", Id = "OL7W" }, abandonIdentify.Token);
    await Task.WhenAny(imageHosts.Waiting.Task, Task.Delay(TimeSpan.FromSeconds(10)));
    abandonIdentify.Cancel();
    await svc.SaveCoverAsync(cutBook, Png(7, 8, 9), default);
    var abandonIdUpload = overrides.Get(cutBook.Key)?.CoverFile;
    imageHosts.Gate = null;
    abandonIdGate.SetResult(); // the slow host answers
    string abandonIdEnd;
    try
    {
        abandonIdEnd = (await abandonedId).GetType().Name;
    }
    catch (OperationCanceledException ex)
    {
        abandonIdEnd = ex.GetType().Name;
    }

    // The match's cover was asked for and held at the gate, so the request was cut off during its download.
    var abandonIdRaced = imageHosts.Waiting.Task.IsCompleted && imageHosts.Requested.Skip(abandonIdRequests).Contains(CoverHttpCover);
    Check("Identify cut off during its cover's download, then a cover uploaded: the match saved whole without its cover, the upload stays the cover with its copy",
        abandonIdEnd == nameof(Microsoft.AspNetCore.Mvc.NoContentResult) && abandonIdRaced && cutFile.Overview == "Breq was a ship." && SavesOf(cutFile.Id) >= abandonIdSaves + 2
        && savedImages.Count == abandonIdImages + 1 && overrides.Get(cutBook.Key)?.CoverFile is { } abandonIdKept && abandonIdKept == abandonIdUpload && File.Exists(CoverAt(abandonIdKept)),
        $"{abandonIdEnd} raced {abandonIdRaced} {cutFile.Overview} {SavesOf(cutFile.Id) - abandonIdSaves} {savedImages.Count - abandonIdImages} {overrides.Get(cutBook.Key)?.CoverFile} {File.Exists(CoverAt(abandonIdUpload))}");
}

// ---------- the cover upload's endpoint: the request as the edit dialog sent it (a File through ApiClient.ajax) is
// refused with what to send, and the cover stays; an image is saved whatever type the request names, or none (a
// browser names a picked file by its extension: an image named cover.bin goes out as application/octet-stream)
var uploadRequest = abandonEdits.ControllerContext.HttpContext.Request;
async Task<Microsoft.AspNetCore.Mvc.ActionResult> Upload(string? contentType, byte[] body)
{
    (uploadRequest.ContentType, uploadRequest.Body) = (contentType, new MemoryStream(body));
    var answer = await abandonEdits.UploadImageAsync(cutBook.Id, default);
    (uploadRequest.ContentType, uploadRequest.Body) = (null, Stream.Null);
    return answer;
}

var uploadCover = overrides.Get(cutBook.Key)?.CoverFile;
var uploadText = await Upload("image/png", fileAsText);
Check("cover upload endpoint: a File's properties as text under an image type are refused (400, with what to send); the cover stays",
    uploadText is Microsoft.AspNetCore.Mvc.BadRequestObjectResult { Value: "Send a JPEG, PNG, GIF or WebP image" } && overrides.Get(cutBook.Key)?.CoverFile == uploadCover,
    $"{uploadText} {(uploadText as Microsoft.AspNetCore.Mvc.ObjectResult)?.Value} {overrides.Get(cutBook.Key)?.CoverFile == uploadCover}");
var uploads = new List<string>();
foreach (var uploadType in new[] { "image/jpeg; charset=binary", "application/octet-stream", null })
{
    var uploadBefore = overrides.Get(cutBook.Key)?.CoverFile;
    lastImageType = null;
    uploads.Add($"{(await Upload(uploadType, Png(4, 5, 6).ToArray())).GetType().Name} {lastImageType} {overrides.Get(cutBook.Key)?.CoverFile is { } uploadKept && uploadKept != uploadBefore}");
}

Check("cover upload endpoint: an image is saved (204) by its bytes' type, under another image's type, a type that isn't an image's, or none",
    uploads.All(u => u == "NoContentResult image/png True"), string.Join(" | ", uploads));

// ---------- a cover download that hits HttpClient's own timeout (a TaskCanceledException, nothing cancelled): the match
// is saved without the cover, in Identify as in the scheduled scan, which goes on to the next book; the timeout is the
// plugin's (its sources'), set on Jellyfin's client, not that client's own 100 s
imageHosts.Hanging = "covers.openlibrary.org";
ResponseCache.Clear();
var slowEdits = new EditController(svc, users, MetaWith(coverHttp)) { ControllerContext = controller.ControllerContext };
var slowIdentifyBefore = SavesOf(cutFile.Id);
var slowIdentifyWaits = imageHosts.TimedOut.Count;
object? slowIdentify;
try
{
    slowIdentify = await slowEdits.ApplyMetadataAsync(cutBook.Id, new MatchRequest { Source = "OpenLibrary", Id = "OL7W" }, default);
}
catch (OperationCanceledException ex)
{
    slowIdentify = ex;
}

Check("Identify with a cover that times out: the match saved without it", slowIdentify is Microsoft.AspNetCore.Mvc.NoContentResult && SavesOf(cutFile.Id) > slowIdentifyBefore && cutFile.Overview == "Breq was a ship.",
    $"{slowIdentify?.GetType().Name} {cutFile.Overview}");
List<double> WaitsSince(int from) { lock (imageHosts.TimedOut) { return imageHosts.TimedOut.Skip(from).Select(t => t.Seconds).ToList(); } }
var identifyWaits = WaitsSince(slowIdentifyWaits);
var slowBooks = new[] { "Ancillary Justice", "Ancillary Sword" }.Select((title, n) =>
{
    var dir = $"{Root}/Ann Leckie/{title}";
    var parts = Enumerable.Range(1, 2).Select(i => { var x = Ab($"{dir}/0{i} Part {i}.mp3", 60, name: "Part " + i); x.Size = 67_000_000 + 10 * n + i; return x; }).ToList();
    return (Folder: new Folder { Id = Guid.NewGuid(), Path = dir, Name = title }, Parts: parts);
}).ToList();
otherRows.AddRange(slowBooks.Select(b => b.Folder)); // rows of the server's database too, where the scan writes them
List<BaseItem> SlowItems(InternalItemsQuery q) => q.ParentId != libId ? new List<BaseItem>()
    : q.IncludeItemTypes.Contains(BaseItemKind.Folder) ? slowBooks.Select(b => (BaseItem)b.Folder).ToList() : slowBooks.SelectMany(b => b.Parts).Cast<BaseItem>().ToList();
var slowLibrary = Fake<ILibraryManager>.Create((m, a) => m.Name switch
{
    "GetVirtualFolders" when failVirtualFolders => throw new IOException("a library's options file can't be read"),
    "GetVirtualFolders" => ListRead(),
    "GetItemList" when a!.Length == 1 && a[0] is InternalItemsQuery q => SlowItems(q),
    "FindByPath" => slowBooks.Select(b => b.Folder).FirstOrDefault(f => f.Path == (string)a![0]!),
    "GetItemById" when a!.Length == 1 && a[0] is Guid g => slowBooks.SelectMany(b => b.Parts.Cast<BaseItem>().Prepend(b.Folder)).FirstOrDefault(i => i.Id == g),
    _ when m.Name.StartsWith("add_") || m.Name.StartsWith("remove_") => null, // the library's own events stay the main fake's
    _ => Common(m, a)
});
var slowOpenLibrary = new RouteHandler(new Dictionary<string, string>
{
    ["/search.json"] = """{"docs":[{"key":"/works/OL7W","title":"Ancillary Justice","author_name":["Ann Leckie"],"cover_i":123},{"key":"/works/OL8W","title":"Ancillary Sword","author_name":["Ann Leckie"],"cover_i":124}]}""",
    ["/works/OL7W.json"] = """{"title":"Ancillary Justice","description":"Breq was a ship.","covers":[123]}""",
    ["/works/OL8W.json"] = """{"title":"Ancillary Sword","description":"Breq goes to Athoek.","covers":[124]}""",
});
var slowScanDir = Directory.CreateTempSubdirectory().FullName;
var slowState = new ScanState(Fake<IApplicationPaths>.Create((m, a) => m.Name == "get_PluginConfigurationsPath" ? slowScanDir : Common(m, a)), NullLogger<ScanState>.Instance);
var slowIndex = new BookIndex(slowLibrary, overrides, NullLogger<BookIndex>.Instance);
var slowScan = new AudiobookScanTask(slowIndex, new BookProcessor(MetaWith(slowOpenLibrary), overrides, chapterMgr, slowState, NullLogger<BookProcessor>.Instance), slowState, NullLogger<AudiobookScanTask>.Instance);

// A source that is down: the books it couldn't be asked for are left alone by the scans that follow Jellyfin's library
// scans, and asked for again by the scheduled run, whenever that is.
var downSearch = new StatusHandler(u => u.AbsolutePath == "/search.json" ? System.Net.HttpStatusCode.TooManyRequests : System.Net.HttpStatusCode.NotFound, string.Empty);
using (var downState = new ScanState(PathsAt(Directory.CreateTempSubdirectory().FullName), NullLogger<ScanState>.Instance))
{
    var downScan = new AudiobookScanTask(slowIndex, new BookProcessor(MetaWith(downSearch), overrides, chapterMgr, downState, NullLogger<BookProcessor>.Instance), downState, NullLogger<AudiobookScanTask>.Instance);
    var afterScanWas = Jellyfin.Plugin.DogEar.Plugin.Config.FetchMetadataAfterScan;
    Jellyfin.Plugin.DogEar.Plugin.Config.FetchMetadataAfterScan = true;
    var downCalls = new List<int>();
    foreach (var run in new Func<IProgress<double>, CancellationToken, Task>[] { downScan.Run, downScan.Run, downScan.ExecuteAsync, downScan.Run })
    {
        ResponseCache.Clear();
        await run(new Progress<double>(), default);
        downCalls.Add(downSearch.Calls("openlibrary.org"));
    }

    Jellyfin.Plugin.DogEar.Plugin.Config.FetchMetadataAfterScan = afterScanWas;
    var perScan = slowBooks.Count;
    Check("a source that is down: not asked again by the next library scan's run, asked again by the scheduled one", downCalls.SequenceEqual(new[] { perScan, perScan, 2 * perScan, 2 * perScan }), string.Join(" ", downCalls));
}

// A source that times out isn't waited for by each book: twice in a row, then not for a while. An answer of any kind, an
// admin's search and the scheduled run each have it asked again.
{
    var hangs = true;
    var hanging = new StatusHandler(_ => hangs ? throw new TaskCanceledException("timed out", new TimeoutException()) : System.Net.HttpStatusCode.NotFound, string.Empty);
    var hangMeta = MetaWith(hanging);
    async Task<int> WaitsOf(Func<Task> ask, int times = 1)
    {
        var from = hanging.Calls("openlibrary.org");
        for (var i = 0; i < times; i++)
        {
            ResponseCache.Clear();
            await ask();
        }

        return hanging.Calls("openlibrary.org") - from;
    }

    Task Search() => hangMeta.SearchAsync("Ancillary Justice", "Ann Leckie", default);
    DownHosts.AskAgain();
    var perScan = await WaitsOf(Search, 6);
    using var hangState = new ScanState(PathsAt(Directory.CreateTempSubdirectory().FullName), NullLogger<ScanState>.Instance);
    var hangProc = new BookProcessor(hangMeta, overrides, chapterMgr, hangState, NullLogger<BookProcessor>.Instance);
    hangProc.AskFailedAgain();
    var scheduled = await WaitsOf(Search, 3);
    var hangEdits = new EditController(svc, users, hangMeta) { ControllerContext = controller.ControllerContext };
    var byAdmin = await WaitsOf(() => hangEdits.SearchMetadataAsync(cutBook.Id, null, null, default));
    DownHosts.AskAgain();
    var slowOnce = await WaitsOf(Search);
    hangs = false;
    await Search();
    hangs = true;
    var afterAnswer = await WaitsOf(Search, 3);
    Check("a source that times out: asked twice, then not for a while, but again by the scheduled run, for an admin's search and once it has answered",
        (perScan, scheduled, byAdmin, slowOnce, afterAnswer) == (2, 2, 1, 1, 2), $"{perScan} {scheduled} {byAdmin} {slowOnce} {afterAnswer}");
    DownHosts.AskAgain();
    // Two requests sent at once wait out one silence.
    var sentTogether = System.Diagnostics.Stopwatch.GetTimestamp();
    DownHosts.AddTimeout("openlibrary.org", sentTogether);
    DownHosts.AddTimeout("openlibrary.org", sentTogether);
    var afterOne = DownHosts.Has("openlibrary.org");
    DownHosts.AddTimeout("openlibrary.org", System.Diagnostics.Stopwatch.GetTimestamp());
    Check("a source that times out: two requests sent at once count once", !afterOne && DownHosts.Has("openlibrary.org"), $"{afterOne}");
    // Jellyfin's image refresh, which a timeout ends with nothing saved: asked all the same. A cover put back after a rename
    // isn't: it stays owed, and a later pass asks (it was asked all the same while the put-back was tried once).
    DownHosts.AddTimeout("example.org", System.Diagnostics.Stopwatch.GetTimestamp());
    DownHosts.AddTimeout("example.org", System.Diagnostics.Stopwatch.GetTimestamp());
    var downHost = DownHosts.Has("example.org");
    imageHosts.Hanging = null;
    var evenDown = await Asked(async () =>
    {
        using var image = await lookupProvider.GetImageResponse("https://example.org/refresh-down.jpg", default);
        var byRefresh = image.IsSuccessStatusCode;
        DownHosts.AddTimeout("example.org", System.Diagnostics.Stopwatch.GetTimestamp());
        DownHosts.AddTimeout("example.org", System.Diagnostics.Stopwatch.GetTimestamp());
        var putBack = "put back";
        try
        {
            await svc.ReapplyAsync(cutBook, new BookOverride { CoverUrl = "https://example.org/reapply-down.jpg", PutBackSince = DateTime.UtcNow, Owed = RecordParts.Cover });
        }
        catch (TaskCanceledException)
        {
            putBack = "left for later";
        }

        return $"{byRefresh} {putBack}, asked {imageHosts.Requested.Contains("https://example.org/reapply-down.jpg")}";
    }, asked => asked);
    imageHosts.Hanging = "covers.openlibrary.org";
    Check("a cover host that has just timed out: asked all the same by Jellyfin's image refresh, but not for a cover put back after a rename, which a later pass tries",
        downHost && evenDown == "True left for later, asked False", $"{downHost} {evenDown}");
    DownHosts.AskAgain();
}

// A match whose cover's host doesn't answer is complete once the cover comes: asked for again with the books a source
// couldn't be asked for, not after ScanState's 7 days. One the host answers it hasn't got waits those.
async Task<string> CoverAgain(bool hangs)
{
    using var state = new ScanState(PathsAt(Directory.CreateTempSubdirectory().FullName), NullLogger<ScanState>.Instance);
    var folder = slowBooks[0].Folder;
    var (ids, overview, images) = (folder.ProviderIds, folder.Overview, folder.ImageInfos);
    (folder.ProviderIds, folder.Overview, folder.ImageInfos) = (new Dictionary<string, string>(), null, Array.Empty<ItemImageInfo>());
    slowIndex.Invalidate();
    var book = slowIndex.GetBooks().First(b => b.Representative.Id == folder.Id);
    var processor = new BookProcessor(MetaWith(slowOpenLibrary), overrides, chapterMgr, state, NullLogger<BookProcessor>.Instance);
    imageHosts.Hanging = hangs ? "covers.openlibrary.org" : null;
    imageHosts.Missing = hangs ? null : "covers.openlibrary.org";
    var from = imageHosts.Requested.Count;
    var steps = new List<string>();
    foreach (var daily in new[] { false, false, true })
    {
        ResponseCache.Clear();
        if (daily)
        {
            processor.AskFailedAgain();
            (imageHosts.Hanging, imageHosts.Missing) = (null, null);
        }

        await processor.FillMetadataAsync(book, false, default);
        steps.Add($"{imageHosts.Requested.Count - from}{(folder.HasImage(ImageType.Primary, 0) ? "+" : string.Empty)}");
    }

    (folder.ProviderIds, folder.Overview, folder.ImageInfos) = (ids, overview, images);
    imageHosts.Hanging = "covers.openlibrary.org";
    DownHosts.AskAgain();
    return string.Join(' ', steps);
}

var (coverHung, coverMissing) = (await CoverAgain(hangs: true), await CoverAgain(hangs: false));
Check("a match whose cover couldn't be asked for: held back from the next scan, and got by the daily run; one that isn't there waits the 7 days",
    coverHung == "1 1 2+" && coverMissing == "1 1 1", $"{coverHung} | {coverMissing}");
var slowScanBefore = slowBooks.Select(b => SavesOf(b.Folder.Id)).ToList();
var slowScanWaits = imageHosts.TimedOut.Count;
ResponseCache.Clear();
string slowScanEnd;
try
{
    await slowScan.ExecuteAsync(new Progress<double>(), default);
    slowScanEnd = "ran";
}
catch (OperationCanceledException ex)
{
    slowScanEnd = ex.GetType().Name;
}

imageHosts.Hanging = null;
Check("the scheduled scan with covers that time out: each book's match saved without its cover, the scan going on to the next",
    slowScanEnd == "ran" && slowBooks.Select((b, n) => SavesOf(b.Folder.Id) > slowScanBefore[n] && b.Folder.Overview is not null).All(saved => saved),
    $"{slowScanEnd} {string.Join(" | ", slowBooks.Select(b => $"{b.Folder.Name}: {SavesOf(b.Folder.Id)} {b.Folder.Overview}"))}");
var scanWaits = WaitsSince(slowScanWaits);
Check("the scheduled scan with a cover host that doesn't answer: each book's cover given up at the plugin's timeout, not Jellyfin's 100 s",
    pluginTimeout < TimeSpan.FromSeconds(100) && scanWaits.Count == 2 && scanWaits.All(s => s == pluginTimeout.TotalSeconds), $"{pluginTimeout.TotalSeconds}: {string.Join(",", scanWaits)}");
slowIndex.Dispose();
Directory.Delete(slowScanDir, true);
// A rename: an edit whose cover address times out moves with the book, and the pass ends as usual (it went on past it)
var slowCoverFile = Ab($"{Root}/Ann Leckie/Translation State/Translation State.m4b", 600, mixed: false, name: "Translation State"); slowCoverFile.Size = 35_000_003;
allItems.Add(slowCoverFile);
index.Invalidate();
var slowCoverEdit = new BookOverride { CoverUrl = "https://slow.example.org/cover.jpg" };
slowCoverEdit.TieTo(index.FindByAnyId(slowCoverFile.Id)!.KeyAt(0));
overrides.Set(index.FindByAnyId(slowCoverFile.Id)!.Key, slowCoverEdit);
var slowCoverMoved = Ab($"{Root}/Ann Leckie/Translation State (2023)/Translation State.m4b", 600, mixed: false, name: "Translation State"); slowCoverMoved.Size = 35_000_003;
allItems.Remove(slowCoverFile); allItems.Add(slowCoverMoved);
index.Invalidate();
imageHosts.Hanging = "slow.example.org";
var slowRenameWaits = imageHosts.TimedOut.Count;
string slowRename;
try
{
    slowRename = (await renames.MigrateAsync()).ToString();
}
catch (OperationCanceledException ex)
{
    slowRename = ex.GetType().Name;
}

imageHosts.Hanging = null;
Check("rename: an edit whose cover address times out moves with the book, and the pass ends as usual",
    int.TryParse(slowRename, out var slowMoved) && slowMoved > 0 && overrides.Get(index.FindByAnyId(slowCoverMoved.Id)!.Key)?.CoverUrl == "https://slow.example.org/cover.jpg",
    $"{slowRename} {overrides.Get(index.FindByAnyId(slowCoverMoved.Id)!.Key)?.CoverUrl}");
var renameWaits = WaitsSince(slowRenameWaits);
Check("Identify and a rename with a cover host that doesn't answer: given up at the plugin's timeout too, not Jellyfin's 100 s",
    identifyWaits.Count == 1 && renameWaits.Count == 1 && identifyWaits.Concat(renameWaits).All(s => s == pluginTimeout.TotalSeconds), $"{string.Join(",", identifyWaits)} | {string.Join(",", renameWaits)}");
// Jellyfin's own image refresh of a single-file book downloads the covers the provider offers through it: made as
// Jellyfin makes providers, from its services (ActivatorUtilities)
var refreshServices = new ServiceCollection().AddSingleton(imageHttp).AddSingleton(covers).AddSingleton(scanState).AddSingleton(MetaWith(coverHttp)).AddSingleton(index).BuildServiceProvider();
var refresh = (IRemoteImageProvider)ActivatorUtilities.CreateInstance(refreshServices, typeof(AudioBookProvider), NullLogger<AudioBookProvider>.Instance);
using (var refreshAnswer = await refresh.GetImageResponse("https://example.org/refresh.jpg", default))
{
    var refreshAsked = imageHosts.Requested.LastIndexOf("https://example.org/refresh.jpg");
    Check("Jellyfin's image refresh asks for a cover as an image, not as the sources' JSON", refreshAsked >= 0 && refreshAnswer.IsSuccessStatusCode && imageHosts.Accepts[refreshAsked] == "image/*",
        refreshAsked >= 0 ? $"Accept '{imageHosts.Accepts[refreshAsked]}'" : "not asked");
    imageHosts.Hanging = "slow.example.org";
    var refreshWaits = imageHosts.TimedOut.Count;
    string refreshSlow;
    try
    {
        using var never = await refresh.GetImageResponse("https://slow.example.org/refresh.jpg", default);
        refreshSlow = "answered";
    }
    catch (OperationCanceledException ex)
    {
        refreshSlow = ex.GetType().Name;
    }

    imageHosts.Hanging = null;
    var refreshWait = WaitsSince(refreshWaits);
    Check("Jellyfin's image refresh downloads a cover with Jellyfin's own client too, given up at the plugin's timeout",
        refreshAsked >= 0 && imageHosts.Clients[refreshAsked] == MediaBrowser.Common.Net.NamedClient.Default && refreshSlow == nameof(TaskCanceledException) && refreshWait is [var refreshSeconds] && refreshSeconds == pluginTimeout.TotalSeconds,
        $"{(refreshAsked >= 0 ? imageHosts.Clients[refreshAsked] : "not asked")} {refreshSlow} {string.Join(",", refreshWait)}");
}

// A book played without a date, as a convert now keeps it, renamed: Jellyfin's new item gets the played mark, no date
var undatedFile = Ab($"{Root}/Ann Leckie/Provenance/Provenance.m4b", 500, mixed: false, name: "Provenance"); undatedFile.Size = 35_000_004;
allItems.Add(undatedFile);
index.Invalidate();
store.Set(user.Id, undatedFile.Id, undatedFile.RunTimeTicks!.Value, true, index.FindByAnyId(undatedFile.Id)!.KeyAt(0), ResumeCalculator.PlayedWithoutDate);
var undatedMoved = Ab($"{Root}/Ann Leckie/Provenance (2017)/Provenance.m4b", 500, mixed: false, name: "Provenance"); undatedMoved.Size = 35_000_004;
allItems.Remove(undatedFile); allItems.Add(undatedMoved);
index.Invalidate();
await renames.MigrateAsync();
Check("rename of a book finished when isn't known: moved, and Jellyfin's new item gets the played mark with no date (not year 1)",
    store.Get(user.Id, undatedMoved.Id) is { F: true } && userData.GetValueOrDefault((user.Id, undatedMoved.Id)) is { Played: true, LastPlayedDate: null },
    $"{store.Get(user.Id, undatedMoved.Id)?.F} {userData.GetValueOrDefault((user.Id, undatedMoved.Id))?.LastPlayedDate:o}");

// A favourite book with nothing else kept for it (no place, no bookmark), renamed: a favourite of the same listener still,
// also when the library is read once between the old folder's end and the new one's start. Nobody asked for the
// favourites before: the passes read them.
var favRenamer = new User("fav-renamer", "Default", "Default");
var favBystander = new User("fav-bystander", "Default", "Default");
var favUsersFail = false;
var favRenames = new RenameTracker(index, svc, store, overrides, library, Fake<IUserManager>.Create((m, a) => m.Name switch
{
    "GetUsers" => favUsersFail ? throw new InvalidOperationException("database is locked") : new[] { favRenamer, favBystander },
    "GetUserById" => a![0] is Guid id && id == favRenamer.Id ? favRenamer : favBystander,
    _ => Common(m, a)
}), userDataMgr, Fakes.ReadyHost(), NullLogger<RenameTracker>.Instance);
(Folder Folder, List<AudioBook> Files) FavFolder(string name)
{
    var files = new[] { "01", "02" }.Select(n => Ab($"{Root}/Ann Leckie/{name}/{n}.mp3", 300)).ToList();
    files[0].Size = 35_100_001;
    files[1].Size = 35_100_002;
    return (new Folder { Id = Guid.NewGuid(), Path = $"{Root}/Ann Leckie/{name}", Name = name }, files);
}

var (favOldFolder, favOldFiles) = FavFolder("Lake of Souls");
folders.Add(favOldFolder);
allItems.AddRange(favOldFiles);
index.Invalidate();
favoriteIds.Add(favOldFolder.Id);
var favRetry = WatchState.FavoritesRetry;
WatchState.FavoritesRetry = TimeSpan.Zero; // the failed read above holds off the next ones
await favRenames.MigrateAsync();
WatchState.FavoritesRetry = favRetry;
favoriteIds.Clear();
SetFavorite(favBystander, favOldFolder, false);
await svc.EditAsync(index.GetBook(favOldFolder.Id)!, new EditRequest { Title = "Lake of Souls", Author = "Ann Leckie", Overview = "Edited." }, default);
folders.Remove(favOldFolder);
allItems.RemoveAll(favOldFiles.Contains);
index.Invalidate();
await favRenames.MigrateAsync();
var (favNewFolder, favNewFiles) = FavFolder("Lake of Souls (2023)");
folders.Add(favNewFolder);
allItems.AddRange(favNewFiles);
index.Invalidate();
favUsersFail = true;
string favFailed;
try { favFailed = (await favRenames.MigrateAsync()).ToString(); }
catch (InvalidOperationException ex) { favFailed = "threw " + ex.Message; }
favUsersFail = false;
Check("rename: a failed read of the users for the favourites doesn't keep the book's edits from following", overrides.Get(favNewFolder.Path) is { Overview: "Edited." }, favFailed);
index.GetBooks();
await favRenames.MigrateAsync();
Check("rename: a favourite alone carried over doesn't have the index read again", index.IsCurrent);
Check("rename: a favourite book with nothing else kept for it stays its listener's favourite, in Jellyfin and in DogEar, and nobody else's",
    index.GetBook(favNewFolder.Id) is { } favMoved && svc.IsFavorite(favRenamer, favMoved) && userData.GetValueOrDefault((favRenamer.Id, favNewFolder.Id)) is { IsFavorite: true }
    && !svc.IsFavorite(favBystander, favMoved) && userData.GetValueOrDefault((favBystander.Id, favNewFolder.Id)) is not { IsFavorite: true },
    $"{index.GetBook(favNewFolder.Id) is not null} {watch.IsFavorite(favRenamer, favNewFolder.Id)} {watch.IsFavorite(favBystander, favNewFolder.Id)}");
SetFavorite(favRenamer, favNewFolder, false);
index.Invalidate();
await favRenames.MigrateAsync();
Check("rename: a favourite carried over once, then taken off, stays off", !watch.IsFavorite(favRenamer, favNewFolder.Id) && userData[(favRenamer.Id, favNewFolder.Id)] is { IsFavorite: false });

// A book back in the library: Jellyfin gives it its favourite back without UserDataSaved, and the next pass reads it. One
// taken off as that read runs stays off, and one whose book is gone, which the read leaves out, stays known.
var (favBackFolder, favBackFiles) = FavFolder("Lake of Souls, Back");
folders.Add(favBackFolder);
allItems.AddRange(favBackFiles);
index.Invalidate();
var favGoneId = Guid.NewGuid();
SetFavorite(favRenamer, new Folder { Id = favGoneId }, true);
SetFavorite(favRenamer, favNewFolder, true);
favoriteIds.AddRange([favBackFolder.Id, favNewFolder.Id]);
whileItemIds = () => SetFavorite(favRenamer, favNewFolder, false);
WatchState.FavoritesRetry = TimeSpan.Zero;
await favRenames.MigrateAsync();
WatchState.FavoritesRetry = favRetry;
Check("favourites: a book that came back as one, given back by Jellyfin without an event, shows after the pass", watch.IsFavorite(favRenamer, favBackFolder.Id));
Check("favourites: one taken off as the pass reads them stays off, and a gone book's stays known",
    !watch.IsFavorite(favRenamer, favNewFolder.Id) && watch.IsFavorite(favRenamer, favGoneId));
favoriteIds.Clear();

// ---------- a device's name, client and version in the log: control characters blanked, so they can't start lines that
// look like the server's own (Jellyfin URL-decodes them from the client's Authorization header)
const string Forged = "\n[2026-12-09 12:00:00.000 +00:00] [ERR] forged";
var diagSession = new SessionInfo(sessions, NullLogger.Instance) { Id = "s-diag", UserId = user.Id, DeviceId = "dev-diag", DeviceName = "Pixel" + Forged, Client = "Web" + Forged, ApplicationVersion = "10" + Forged };
diagSession.SessionControllers = new[] { Fake<ISessionController>.Create((m, a) => m.Name is "get_IsSessionActive" or "get_SupportsMediaControl" ? true : Common(m, a)) };
sessionList.Add(diagSession);
var logLines = new List<string>();
var diagPlayback = new PlaybackController(svc, users, new Lines<PlaybackController>(logLines))
{
    ControllerContext = new Microsoft.AspNetCore.Mvc.ControllerContext
    {
        HttpContext = new Microsoft.AspNetCore.Http.DefaultHttpContext
        {
            User = new System.Security.Claims.ClaimsPrincipal(new System.Security.Claims.ClaimsIdentity(new[]
            {
                new System.Security.Claims.Claim("Jellyfin-UserId", user.Id.ToString("N")), new System.Security.Claims.Claim("Jellyfin-DeviceId", "dev-diag")
            }, "test"))
        }
    }
};
const string Entry = "[2026-12-09 12:00:00.000 +00:00] [ERR] forged";
diagPlayback.Diagnostics(new DiagnosticsRequest { Reason = "r", UserAgent = Entry, Events = new[] { Entry, "e2" } });
Check("diagnostics: the device's name, client and version can't start log lines", logLines.Count == 1 && logLines[0].Split('\n').Length == 4, string.Join(" | ", logLines));
// Whole-plugin review before 0.10.0.0: the user agent's and each event's own lines start with a mark, so none can read
// as an entry of the server's own. Found, each began with the device's text.
Check("diagnostics: the user agent and the events can't start log lines", logLines.Count == 1 && logLines[0].Split('\n').Skip(1).All(l => l.StartsWith("  | ", StringComparison.Ordinal)), string.Join(" | ", logLines));
Check("log text: format characters past U+FFFF (tag characters, a surrogate pair) blanked too, both halves", LogText.Clean("a\U000E0041b", 100) == "a  b", LogText.Clean("a\U000E0041b", 100));
Check("log text: Unicode's format characters blanked too (a right-to-left override can't turn a line's text round)", LogText.Clean("ok \u202Erorre\u2066x\u200B", 100) == "ok  rorre x ", LogText.Clean("ok \u202Erorre\u2066x\u200B", 100));
Check("log text: Unicode's line and paragraph separators blanked too, and NEL", LogText.Clean("Pixel\u2028[ERR] a\u2029b\u0085c", 100) == "Pixel [ERR] a b c",
    LogText.Clean("Pixel\u2028[ERR] a\u2029b\u0085c", 100)!.Replace("\u2028", "<LS>").Replace("\u2029", "<PS>"));
await diagPlayback.PlayAsync(cutBook.Id, null, null, sessionId: "s-diag");
Check("a play the device fails: its name can't start log lines", logLines.Count == 2 && logLines[1].Contains("could not start 'Dawn'") && !logLines[1].Contains('\n'), string.Join(" | ", logLines));
var resumeLines = new List<string>();
var loggingMonitor = Arrivals.Monitor(sessions, svc, store, new Lines<PlaybackMonitor>(resumeLines));
await loggingMonitor.StartAsync(default); // takes the fake session manager's events over from the monitor above
var resumeFile = Ab($"{Root}/Nnedi Okorafor/Binti/Binti.m4b", 90, mixed: false, name: "Binti"); resumeFile.Size = 78_000_001;
allItems.Add(resumeFile);
index.Invalidate();
store.Set(user.Id, resumeFile.Id, TimeSpan.FromMinutes(30).Ticks, false, index.FindByAnyId(resumeFile.Id)!.KeyAt(0));
PlaybackMonitor.SeekDelay = TimeSpan.FromMilliseconds(100);
Raise("PlaybackStart", new PlaybackStartEventArgs { Item = resumeFile, Users = new List<User> { user }, PlaybackPositionTicks = 0, Session = diagSession });
SpinWait.SpinUntil(() => { lock (resumeLines) { return resumeLines.Count > 0; } }, 3000);
PlaybackMonitor.SeekDelay = seekDelay;
await monitor.StartAsync(default); // and gives them back
Check("auto-resume: the device's name can't start log lines", resumeLines.Count == 1 && resumeLines[0].Contains("resumed 'Binti'") && !resumeLines[0].Contains('\n'), string.Join(" | ", resumeLines));
sessionList.Remove(diagSession);

// ---------- the low findings of the server reviews (dogear-bug-server-review-low, -0-9-8-low,
// dogear-bug-review-after-r2-low) Next in your series: another copy of the number just finished isn't the next book.
// Found, it was offered.
var copyFiles = new[] { ("1 - Empress", "Empress"), ("1 - Empress Unabridged", "Empress Unabridged"), ("2 - Tiger", "Tiger") }
    .Select((b, n) => { var x = Ab($"{Root}/Nghi Vo/Singing Hills/{b.Item1}/{b.Item2}.m4b", 100, mixed: false, name: b.Item2); x.Size = 93_000_001 + n; return x; }).ToArray();
allItems.AddRange(copyFiles);
index.Invalidate();
svc.MarkFinished(index.FindByAnyId(copyFiles[0].Id)!, user);
var afterCopy = Home(200, true).ContinueListening.Where(b => b.Series == "Singing Hills").Select(b => b.Title).ToList();
Check("next in your series: another copy of the number just finished is passed over", afterCopy.SequenceEqual(new[] { "Tiger" }), string.Join(",", afterCopy));

// "Listened up to here" where Jellyfin hasn't measured the files yet. Found: with none measured the place came to 0,
// which cleared the listener's place and answered 204; a file with no length before the place stayed unlistened, so the
// book never counted as finished. One after the place stays so: "listened up to" the last measured chapter is the end of
// what is measured, not of the book.
AudioBook[] Unmeasured(string title, params long?[] minutes)
{
    var parts = minutes.Select((m, n) =>
    {
        var x = Ab($"{Root}/Nghi Vo/{title}/0{n + 1} Part.mp3", m ?? 0, name: $"{title} {n + 1}");
        x.Size = 93_100_001 + n + (title.Length * 1000);
        x.RunTimeTicks = m is null ? null : x.RunTimeTicks;
        return x;
    }).ToArray();
    folders.Add(new Folder { Id = Guid.NewGuid(), Path = $"{Root}/Nghi Vo/{title}", Name = title });
    allItems.AddRange(parts);
    index.Invalidate();
    return parts;
}

var noLength = Unmeasured("The Chosen", null, null);
var noLengthBook = index.FindByAnyId(noLength[0].Id)!;
store.Set(user.Id, noLength[1].Id, Min(7), false, noLengthBook.KeyAt(1));
var noLengthSet = controller.SetPosition(noLengthBook.Id, new PositionRequest { BookPositionTicks = Min(30) });
Check("\"listened up to\" in a book with no file measured: refused with a reason, the place kept",
    noLengthSet is Microsoft.AspNetCore.Mvc.ConflictObjectResult { Value: string } && store.Get(user.Id, noLength[1].Id)?.P == Min(7), $"{noLengthSet} {store.Get(user.Id, noLength[1].Id)?.P}");
var firstUnmeasured = Unmeasured("Siren Queen", null, 100);
var firstUnmeasuredBook = index.FindByAnyId(firstUnmeasured[0].Id)!;
svc.SetPosition(firstUnmeasuredBook, user, Min(50));
Check("\"listened up to\" past a file that isn't measured: that file is listened, the place in the next one",
    store.Get(user.Id, firstUnmeasured[0].Id) is { F: true } && ResumeOf(firstUnmeasuredBook) is { FileIndex: 1, PositionTicks: var pastUnmeasured } && pastUnmeasured == Min(50),
    $"{store.Get(user.Id, firstUnmeasured[0].Id)?.F} {ResumeOf(firstUnmeasuredBook).FileIndex} {ResumeOf(firstUnmeasuredBook).PositionTicks / Min(1)}");
var lastUnmeasured = Unmeasured("City in Glass", 100, null, null);
var lastUnmeasuredBook = index.FindByAnyId(lastUnmeasured[0].Id)!;
svc.SetPosition(lastUnmeasuredBook, user, Min(100));
Check("\"listened up to\" the end of the last measured file: the ones after it aren't listened, and the book goes on in the next",
    ResumeOf(lastUnmeasuredBook) is { IsFinished: false, FileIndex: 1, PositionTicks: 0 } && store.Get(user.Id, lastUnmeasured[0].Id) is { F: true } && store.Get(user.Id, lastUnmeasured[1].Id) is null,
    $"{ResumeOf(lastUnmeasuredBook).IsFinished} {ResumeOf(lastUnmeasuredBook).FileIndex}");
svc.ResetProgress(lastUnmeasuredBook, user);
svc.SetPosition(lastUnmeasuredBook, user, 0);
Check("\"listened up to\" the start of a book: nothing listened", !ResumeOf(lastUnmeasuredBook).IsStarted && store.Get(user.Id, lastUnmeasured[1].Id) is null);

// A bookmark past its file's end. Found, it was kept there, and playing from it asked for a place the file doesn't have.
controller.AddBookmark(lastUnmeasuredBook.Id, new BookmarkRequest { FileIndex = 0, PositionTicks = Min(600), Note = new string('a', 499) + "😀" });
controller.AddBookmark(lastUnmeasuredBook.Id, new BookmarkRequest { FileIndex = 1, PositionTicks = Min(5) });
var cappedMarks = store.GetBookmarks(user.Id, lastUnmeasuredBook.Id);
Check("bookmark past its file's end: at the end; in a file not measured, as asked",
    cappedMarks.Select(b => (b.FileIndex, b.PositionTicks)).Order().SequenceEqual(new[] { (0, Min(100)), (1, Min(5)) }), string.Join(",", cappedMarks.Select(b => (b.FileIndex, b.PositionTicks / Min(1)))));
// Text cut to a length: a character past U+FFFF at the cut goes whole. Found, half of it stayed, which isn't text.
Check("bookmark note: cut without splitting a character", cappedMarks.Any(b => b.Note == new string('a', 499)), string.Join(",", cappedMarks.Select(b => b.Note.Length)));
Check("chapter title: cut without splitting a character",
    svc.EditChapters(edBook, new[] { Ce(0, 0, new string('b', 199) + "😀") }) is null && svc.GetChapters(edBook, out _)[0].Title == new string('b', 199), svc.GetChapters(edBook, out _)[0].Title.Length.ToString());

// An edit that empties the title: the plugin shows the folder's again, and so does Jellyfin. Found, Jellyfin's own pages
// went on showing the edited one.
var emptiedFile = Ab($"{Root}/Nghi Vo/Sleep/sleep.m4b", 60, mixed: false, name: "Sleep"); emptiedFile.Size = 93_200_001;
allItems.Add(emptiedFile);
index.Invalidate();
await svc.EditAsync(index.FindByAnyId(emptiedFile.Id)!, new EditRequest { Title = "Don't Sleep", Author = "Nghi Vo" }, default);
index.Invalidate();
var emptiedEdited = (emptiedFile.Name, index.FindByAnyId(emptiedFile.Id)!.Title);
await svc.EditAsync(index.FindByAnyId(emptiedFile.Id)!, new EditRequest { Title = "", Author = "Nghi Vo" }, default);
index.Invalidate();
Check("edit that empties the title: the folder's again, in Jellyfin too",
    emptiedEdited == ("Don't Sleep", "Don't Sleep") && (emptiedFile.Name, index.FindByAnyId(emptiedFile.Id)!.Title) == ("Sleep", "Sleep"),
    $"{emptiedEdited} {emptiedFile.Name} {index.FindByAnyId(emptiedFile.Id)!.Title}");
// An edit whose request ended while it waited for another write. Found, it was saved all the same.
var endedSaves = SavesOf(emptiedFile.Id);
var endedKey = index.FindByAnyId(emptiedFile.Id)!.Key;
string endedEdit;
using (var ended = new CancellationTokenSource())
{
    var otherHeld = HoldPeople(cutFile.Id);
    var otherWrite = svc.EditAsync(index.FindByAnyId(cutFile.Id)!, new EditRequest { Title = "Dawn", Author = "Octavia E. Butler" }, default);
    await otherHeld.Reached.Task;
    var waitingEdit = svc.EditAsync(index.FindByAnyId(emptiedFile.Id)!, new EditRequest { Title = "Too Late", Author = "Nghi Vo" }, ended.Token);
    endedEdit = waitingEdit.IsCompleted ? "didn't wait, " : string.Empty;
    ended.Cancel();
    otherHeld.Gate.SetResult();
    await otherWrite;
    try
    {
        await waitingEdit;
        endedEdit += "ran";
    }
    catch (OperationCanceledException)
    {
        endedEdit += "stopped";
    }
}

Check("edit whose request ended as it waited for another write: nothing saved, nor recorded", endedEdit == "stopped" && SavesOf(emptiedFile.Id) == endedSaves && overrides.Get(endedKey) is { Title: null },
    $"{endedEdit} {SavesOf(emptiedFile.Id) - endedSaves}");

// A cover from an address that gives no image, or doesn't answer in time: refused with a reason the page shows. Found,
// the exception went on to Jellyfin, which answers 500 with no reason.
Task<string> FromUrl(string url) => Asked(() => abandonEdits.ImageFromUrlAsync(cutBook.Id, new ImageUrlRequest { Url = url }, default),
    r => r is Microsoft.AspNetCore.Mvc.BadRequestObjectResult { Value: string why } ? why : "no reason");
var hugeWhy = await FromUrl($"https://{ImageHosts.Huge}/c.jpg");
imageHosts.Hanging = "slow.example.org";
var slowWhy = await FromUrl("https://slow.example.org/c.jpg");
imageHosts.Hanging = null;
Check("cover from an address that can't be read, or doesn't answer in time: 400 with the reason",
    hugeWhy.StartsWith("No image could be read from that address: ", StringComparison.Ordinal) && slowWhy == "That address didn't answer in time", $"{hugeWhy} | {slowWhy}");

// A play the device fails: what the page shows doesn't carry the exception's own words, which any user would see.
sessionList.Add(diagSession);
var failedPlay = PlanOf(await diagPlayback.PlayAsync(cutBook.Id, null, null, sessionId: "s-diag"));
Check("a play the device fails: the page is told where the reason is, not the exception's words", failedPlay is { Sent: false, Error: "the server log says why." }, failedPlay?.Error);
// Control takes a command by its name. Found, a number, or two names joined by a comma, passed too.
var controls = new List<string>();
foreach (var command in new[] { "3", "99", "Stop,Pause", " Stop", "nothing", "stop" })
{
    try
    {
        controls.Add(await diagPlayback.ControlAsync(new ControlRequest { Command = command }, default) is Microsoft.AspNetCore.Mvc.BadRequestObjectResult ? "refused" : "taken");
    }
    catch (Exception ex) when (ex is not OperationCanceledException)
    {
        controls.Add("taken"); // sent, to the session that fails
    }
}

Check("control: a command by its name alone", controls.SequenceEqual(new[] { "refused", "refused", "refused", "refused", "refused", "taken" }), string.Join(",", controls));
sessionList.Remove(diagSession);
// Diagnostics: a client names its device itself, so one with a new name each time wrote to the log without end.
int DiagnosticsFrom(string device)
{
    diagPlayback.ControllerContext.HttpContext.User = new System.Security.Claims.ClaimsPrincipal(new System.Security.Claims.ClaimsIdentity(new[]
    {
        new System.Security.Claims.Claim("Jellyfin-UserId", user.Id.ToString("N")), new System.Security.Claims.Claim("Jellyfin-DeviceId", device)
    }, "test"));
    return Code(diagPlayback.Diagnostics(new DiagnosticsRequest { Reason = "r" }));
}

var diagAnswers = Enumerable.Range(1, 12).Select(n => DiagnosticsFrom("named-" + n)).ToList();
Check("diagnostics: a user's reports under ever new device names stop at ten a minute", diagAnswers[0] == 204 && diagAnswers[^1] == 429, string.Join(",", diagAnswers));

// The Recently Added exclusions' record, when saving it fails: the plugin holds it all the same, so it looked saved, and
// no later pass wrote it: the file kept what was on record before.
var unsavedExcludes = new UserConfiguration { LatestItemsExcludes = new[] { libId } };
var unsavedUsers = Fake<IUserManager>.Create((m, a) => m.Name switch
{
    "GetUsers" => new[] { user },
    "GetUserDto" => new MediaBrowser.Model.Dto.UserDto { Configuration = unsavedExcludes },
    "UpdateConfigurationAsync" => Record(() => unsavedExcludes = (UserConfiguration)a![1]!),
    _ => Common(m, a)
});
var unsavedExclusions = new LibraryIntegration(unsavedUsers, index, NullLogger<LibraryIntegration>.Instance);
var unsavedSettings = new Jellyfin.Plugin.DogEar.Configuration.PluginConfiguration { ExcludedForUsers = Excluded(user) };
var recordSaves = new List<string>();
async Task<string> TakeOut(bool diskFull)
{
    try
    {
        await unsavedExclusions.ApplyAsync(() => unsavedSettings, record =>
        {
            unsavedSettings.ExcludedForUsers = record; // as Plugin.SaveExcludedForUsers: held, then written
            recordSaves.Add(diskFull ? "failed" : "saved");
            if (diskFull)
            {
                throw new IOException("No space left on device");
            }
        }, uninstall: false);
        return "ran";
    }
    catch (IOException)
    {
        return "threw";
    }
}

var tookOut = (await TakeOut(diskFull: true), await TakeOut(diskFull: false), await TakeOut(diskFull: false));
await unsavedExclusions.StopAsync(default);
Check("Recently Added: a record that couldn't be saved is saved by the next pass, once",
    tookOut == ("threw", "ran", "ran") && recordSaves.SequenceEqual(new[] { "failed", "saved" }) && unsavedSettings.ExcludedForUsers.Length == 0 && unsavedExcludes.LatestItemsExcludes.Length == 0,
    $"{tookOut} {string.Join(",", recordSaves)}");
// A start given up while it waits to run its pass runs none. Found, the pass ran at once, on a server shutting down.
var givenUpPasses = 0;
var givenUpUsers = Fake<IUserManager>.Create((m, a) => m.Name == "GetUsers" ? Passed() : Common(m, a));
User[] Passed() { Interlocked.Increment(ref givenUpPasses); return Array.Empty<User>(); }
var givenUp = new LibraryIntegration(givenUpUsers, index, NullLogger<LibraryIntegration>.Instance);
await givenUp.StartAsync(new CancellationToken(true));
var givenUpRan = Soon(() => Volatile.Read(ref givenUpPasses) > 0, 500);
await givenUp.StopAsync(default);
Check("Recently Added: a start given up runs no pass", !givenUpRan);
// Nor one stopped during that wait (a Restart in the server's first 20 s): the next server in the process runs its own.
var startDelay = LibraryIntegration.StartDelay;
LibraryIntegration.StartDelay = TimeSpan.FromMilliseconds(200);
var stoppedEarly = new LibraryIntegration(givenUpUsers, index, NullLogger<LibraryIntegration>.Instance);
await stoppedEarly.StartAsync(default);
await stoppedEarly.StopAsync(default);
var stoppedRan = Soon(() => Volatile.Read(ref givenUpPasses) > 0, 500);
var startedOn = new LibraryIntegration(givenUpUsers, index, NullLogger<LibraryIntegration>.Instance);
await startedOn.StartAsync(default);
var startedRan = Soon(() => Volatile.Read(ref givenUpPasses) > 0);
await startedOn.StopAsync(default);
LibraryIntegration.StartDelay = startDelay;
Check("Recently Added: a start stopped during its wait runs no pass; one left to run does", !stoppedRan && startedRan, $"{stoppedRan} {startedRan}");

// The listening log after a rename or a convert: what is only in memory follows the book. Found, a Mark played just
// before it couldn't be taken back after it, and a part of a second was lost.
var movedLog = new ListeningLog(PathsAt(DataDirWith()), NullLogger<ListeningLog>.Instance);
var (movedFrom, movedTo, movedAt) = (Guid.NewGuid(), Guid.NewGuid(), DateTime.UtcNow.AddMinutes(-5));
movedLog.Finish(user.Id, movedFrom, DateTime.UtcNow, undoable: true);
movedLog.MoveBook(movedFrom, movedTo);
var undoneAfterMove = movedLog.UndoFinish(user.Id, movedTo, TimeSpan.FromMinutes(10));
var (partFrom, partTo) = (Guid.NewGuid(), Guid.NewGuid());
movedLog.Add(user.Id, partFrom, movedAt, movedAt.AddSeconds(0.6));
movedLog.MoveBook(partFrom, partTo);
movedLog.Add(user.Id, partTo, movedAt.AddSeconds(0.6), movedAt.AddSeconds(1.2));
var partSeconds = movedLog.Snapshot(user.Id).Hours.Values.Sum(h => h.GetValueOrDefault(partTo));
Check("log: a Mark played just before a rename can still be taken back after it", undoneAfterMove && movedLog.TimesFinished(user.Id, movedTo) == 0, $"{undoneAfterMove} {movedLog.TimesFinished(user.Id, movedTo)}");
Check("log: the part of a second heard before a rename counts after it", partSeconds == 1, partSeconds.ToString());
movedLog.Dispose();

// New books processed: the log names those that were. Found, it named one whose processing failed among them.
var namedLines = new List<string>();
var namedState = new ScanState(PathsAt(DataDirWith()), NullLogger<ScanState>.Instance);
var namedChapters = Fake<IChapterManager>.Create((m, a) => m.Name == "GetChapters" && (Guid)a![0]! == emptiedFile.Id ? throw new OperationCanceledException("a file that fails") : Common(m, a) ?? Array.Empty<ChapterInfo>());
var namedWatcher = new NewBookWatcher(library, index, new BookProcessor(MetaWith(new NotFoundHandler()), overrides, namedChapters, namedState, NullLogger<BookProcessor>.Instance), new Lines<NewBookWatcher>(namedLines));
await namedWatcher.StartAsync(default);
Raise("ItemAdded", new ItemChangeEventArgs { Item = emptiedFile });
Raise("ItemAdded", new ItemChangeEventArgs { Item = copyFiles[2] });
var namedCount = await namedWatcher.FlushAsync();
await namedWatcher.StopAsync(default);
Release(namedWatcher, namedState);
var namedLine = namedLines.SingleOrDefault(l => l.Contains("processed", StringComparison.Ordinal) && l.StartsWith("Information", StringComparison.Ordinal));
Check("new books: the log names the ones processed, not one that failed", namedCount == 1 && namedLine?.EndsWith(": Tiger", StringComparison.Ordinal) == true,
    $"{namedCount} {string.Join(" | ", namedLines)}");

// The daily check for new books in series, cut off at its second series (a Restart): the first's is kept. Found, nothing
// was saved until every series was looked at, so the first look was made again and what came out meanwhile never showed.
foreach (var (copy, asin) in new[] { (copyFiles[0], "B0CHILLS01"), (hp[1], "B0CSAGA002") })
{
    copy.SetProviderId(ProviderKeys.Audible, asin);
}

index.Invalidate();
var cutNewsDir = DataDirWith();
using (var cutNews = new CancellationTokenSource())
{
    var cutSeries = new HashSet<string>();
    var cutAudible = new AnswerHandler(u =>
    {
        // Each series is asked for by its own books, whatever order they come in: the second one asked for cuts it off.
        var asked = u.AbsolutePath.Split('/')[^1];
        if (SeriesRecords.Of(u, asin => $$$"""{"product":{"asin":"{{{asin}}}","series":[{"asin":"B0CXSERIES","sequence":"1","title":"Series of {{{asin}}}"}]}}""") is { } record)
        {
            if (cutSeries.Add(record) && cutSeries.Count == 2)
            {
                cutNews.Cancel();
                throw new OperationCanceledException(cutNews.Token);
            }

            return (System.Net.HttpStatusCode.OK, record);
        }

        return (System.Net.HttpStatusCode.OK, asked == "products" ? "{\"products\":[" + Product("B0CTIME001", "Book One", "2016-06-02") + "]}"
            : "{\"product\":{\"relationships\":[" + Child("B0CTIME001", "1", "BK_A", 1) + "]}}");
    });
    ResponseCache.Clear();
    var cutLookup = new SeriesLookup(new AudibleSource(Http(cutAudible), NullLogger<AudibleSource>.Instance), svc, NullLogger<SeriesLookup>.Instance);
    var cutCheck = new NewInSeries(cutLookup, svc, everyone, PathsAt(cutNewsDir), NullLogger<NewInSeries>.Instance);
    var cutEnd = await Asked(() => cutCheck.CheckAsync(cutNews.Token), _ => "ran");
    var cutFileJson = DataFile(cutNewsDir, "new-in-series.json");
    Check("new in series: cut off at the second series, the first is kept", cutEnd is "threw OperationCanceledException" or "threw TaskCanceledException" && File.Exists(cutFileJson) && File.ReadAllText(cutFileJson).Contains("\"Released\":[\"1\"]", StringComparison.Ordinal),
        $"{cutEnd} {string.Join(",", cutSeries)} {(File.Exists(cutFileJson) ? File.ReadAllText(cutFileJson) : "no file")}");
    Release(cutCheck);
}

hp[1].ProviderIds.Remove(ProviderKeys.Audible);
ResponseCache.Clear();

// The originals kept aside, when they can't all be listed (here a path too long to open; in a library, a folder Jellyfin
// may not read). Found, the book's page and the Tools list failed with it.
var deepDir = Directory.CreateTempSubdirectory("dogear-originals").FullName;
var deepKept = Directory.CreateDirectory(Path.Combine(deepDir, M4bCombiner.OriginalsFolder)).FullName;
File.WriteAllBytes(Path.Combine(deepKept, "one.mp3"), new byte[10]);
var deepLevel = Directory.CreateDirectory(Path.Combine(deepKept, new string('d', 200))).FullName;
File.CreateSymbolicLink(Path.Combine(deepLevel, "up"), deepKept); // each time round, 204 characters more
var deepBook = BookOf(deepDir, new[] { Path.Combine(deepDir, "Deep.m4b") });
var deepFound = await Asked(() => Task.FromResult(M4bCombiner.Originals(deepBook)), o => o.Files > 0 ? "kept" : "none");
File.Delete(Path.Combine(deepLevel, "up"));
Check("originals that can't all be listed: they still count as kept", deepFound == "kept" && M4bCombiner.Originals(deepBook) == (1, 10), deepFound);
Directory.Delete(deepDir, true);

foreach (var made in copyFiles.Concat(noLength).Concat(firstUnmeasured).Concat(lastUnmeasured).Append(emptiedFile))
{
    allItems.Remove(made);
}

folders.RemoveAll(f => f.Path.StartsWith($"{Root}/Nghi Vo/", StringComparison.Ordinal));
index.Invalidate();

// ---------- two copies of the plugin in one server (TwoCopies.cs)
// ---------- stored data: a file that is there but can't be read is never written over, and is read again (R4)
// The intervals, hooks and opener are reached by name: on a version without them nothing is set, and the checks fail on
// what the stores do.
var dogEarAssembly = typeof(Jellyfin.Plugin.DogEar.Storage.JsonFile).Assembly;
void SetStatic(string type, string name, object? value) =>
    dogEarAssembly.GetType(type)?.GetProperty(name, BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic)?.SetValue(null, value);
object? GetStatic(string type, string name) =>
    dogEarAssembly.GetType(type)?.GetProperty(name, BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic)?.GetValue(null);
const string JsonFileType = "Jellyfin.Plugin.DogEar.Storage.JsonFile";
const string StoredReadType = "Jellyfin.Plugin.DogEar.Storage.StoredRead";
var (readAgainFirst, readAgainEvery) = (GetStatic(JsonFileType, "ReadAgainFirst"), GetStatic(JsonFileType, "ReadAgainEvery"));
SetStatic(JsonFileType, "ReadAgainFirst", TimeSpan.FromMilliseconds(100));
SetStatic(JsonFileType, "ReadAgainEvery", TimeSpan.FromMilliseconds(400));
bool Soon(Func<bool> cond, int ms = 3000) => SpinWait.SpinUntil(cond, ms);
string DataFile(string dir, string name) => Path.Combine(dir, "Audiobooks", name);
var alice = Guid.NewGuid();
var bob = Guid.NewGuid();
// A data folder whose progress.json holds alice's place in Project Hail Mary.
string WithAlice()
{
    var dir = DataDirWith();
    using var first = new ProgressStore(PathsAt(dir), NullLogger<ProgressStore>.Instance);
    first.Set(alice, phm.Id, 4321, false, null);
    first.Flush();
    return dir;
}

// U1: progress.json held at start (a lock, a stalled mount): kept as it is, read once it can be, with alice's place in it;
// the place recorded meanwhile is dropped (the file wins, R4 decision 1). It was moved aside and everyone's places lost.
var heldAtStart = WithAlice();
var aliceFile = File.ReadAllText(DataFile(heldAtStart, "progress.json"));
var u1Hold = Hold(heldAtStart, "progress.json");
using (var u1Store = new ProgressStore(PathsAt(heldAtStart), NullLogger<ProgressStore>.Instance))
{
    var emptyWhileHeld = u1Store.Get(alice, phm.Id) is null;
    u1Store.Set(bob, phm.Id, 99, false, null);
    u1Store.Flush();
    u1Hold.Position = 0;
    var untouchedWhileHeld = new StreamReader(u1Hold, leaveOpen: true).ReadToEnd() == aliceFile; // read through the hold
    u1Hold.Dispose();
    var readAgain = Soon(() => u1Store.Get(alice, phm.Id) is not null);
    Check("stored data: a progress file held at start is kept, nothing saved over it, and read again once let go: everyone's places there",
        emptyWhileHeld && untouchedWhileHeld && readAgain && u1Store.Get(alice, phm.Id)?.P == 4321 && KeptAside(heldAtStart, "progress.json").Length == 0,
        $"{emptyWhileHeld} {untouchedWhileHeld} {readAgain} {KeptAside(heldAtStart, "progress.json").Length}");
    Check("stored data: a place recorded while the file couldn't be read is dropped once it reads (the file wins)", u1Store.Get(bob, phm.Id) is null);
    Check("stored data: ...and no longer counts as a change to the book", !u1Store.ChangedSince(bob, new[] { phm.Id }, DateTime.MinValue, "tab", byHand: true, page: null));
}

// A file where the data folder goes: the stores are built (their constructors threw, and with them Jellyfin's start),
// save nothing meanwhile, and once it is gone they read (no file, twice: a fresh start, what they hold saved) and a
// cover can be saved.
var blockedRoot = Directory.CreateTempSubdirectory("abp-blocked").FullName;
File.WriteAllText(Path.Combine(blockedRoot, "Audiobooks"), "a file where the data folder goes");
Exception? blockedThrew = null;
ProgressStore? blockedStore = null;
BookOverrides? blockedEdits = null;
try
{
    blockedStore = new ProgressStore(PathsAt(blockedRoot), NullLogger<ProgressStore>.Instance);
    blockedEdits = new BookOverrides(PathsAt(blockedRoot), NullLogger<BookOverrides>.Instance);
}
catch (Exception ex)
{
    blockedThrew = ex;
}

if (blockedStore is not null && blockedEdits is not null)
{
    blockedStore.Set(alice, phm.Id, 777, false, null);
    blockedStore.Flush();
    blockedEdits.Set("/blocked/book", new BookOverride { Title = "Kept in memory" });
    var unsavedWhileBlocked = blockedEdits.Unsaved && File.Exists(Path.Combine(blockedRoot, "Audiobooks"));
    File.Delete(Path.Combine(blockedRoot, "Audiobooks"));
    var savedOnce = Soon(() => File.Exists(DataFile(blockedRoot, "overrides.json")) && File.Exists(DataFile(blockedRoot, "progress.json")) && !blockedEdits.Unsaved);
    Check("stored data: a file where the data folder goes: the stores are built, save nothing, and save what they hold once the folder can be made",
        unsavedWhileBlocked && savedOnce && File.ReadAllText(DataFile(blockedRoot, "overrides.json")).Contains("Kept in memory", StringComparison.Ordinal)
        && File.ReadAllText(DataFile(blockedRoot, "progress.json")).Contains(alice.ToString(), StringComparison.Ordinal)
        && Directory.Exists(blockedEdits.CoverDirectory) && !blockedEdits.Unsaved, $"{unsavedWhileBlocked} {savedOnce}");
}
else
{
    Check("stored data: a file where the data folder goes: the stores are built, save nothing, and save what they hold once the folder can be made", false, blockedThrew?.Message);
}

Release(blockedStore, blockedEdits);

// A dangling link where the data folder goes: unread at every read again, however long, and nothing saved.
var danglingRoot = Directory.CreateTempSubdirectory("abp-dangling").FullName;
File.CreateSymbolicLink(Path.Combine(danglingRoot, "Audiobooks"), Path.Combine(danglingRoot, "gone", "Audiobooks"));
Exception? danglingThrew = null;
ProgressStore? danglingStore = null;
var readAgains = 0;
try
{
    danglingStore = new ProgressStore(PathsAt(danglingRoot), NullLogger<ProgressStore>.Instance);
    SetStatic(JsonFileType, "BeforeReadAgain", new Action<Jellyfin.Plugin.DogEar.Storage.JsonFile>(f => { if (f.Path.StartsWith(danglingRoot, StringComparison.Ordinal)) { Interlocked.Increment(ref readAgains); } }));
    danglingStore.Set(alice, phm.Id, 1, false, null);
    Soon(() => Volatile.Read(ref readAgains) >= 4);
    danglingStore.Flush();
}
catch (Exception ex)
{
    danglingThrew = ex;
}

SetStatic(JsonFileType, "BeforeReadAgain", null);
Release(danglingStore);
Check("stored data: a dangling link where the data folder goes: read again and again, nothing saved, the link left as it is",
    danglingThrew is null && readAgains >= 4 && new FileInfo(Path.Combine(danglingRoot, "Audiobooks")).LinkTarget is not null && !Directory.Exists(Path.Combine(danglingRoot, "gone")),
    $"{danglingThrew?.Message} {readAgains}");

// A save while the file is read again, between its read and the store's callback: nothing written, and the file's data
// swapped in after.
var midReadDir = WithAlice();
var midReadText = File.ReadAllText(DataFile(midReadDir, "progress.json"));
var midReadHold = Hold(midReadDir, "progress.json");
using (var midReadStore = new ProgressStore(PathsAt(midReadDir), NullLogger<ProgressStore>.Instance))
{
    var midReadDone = false;
    string? midReadOnDisk = null;
    SetStatic(JsonFileType, "AfterReadAgainRead", new Action<Jellyfin.Plugin.DogEar.Storage.JsonFile>(f =>
    {
        if (!f.Path.StartsWith(midReadDir, StringComparison.Ordinal) || midReadDone)
        {
            return;
        }

        midReadDone = true;
        midReadStore.Set(bob, phm.Id, 55, false, null);
        midReadStore.Flush();
        midReadOnDisk = File.ReadAllText(f.Path);
    }));
    midReadHold.Dispose();
    var swapped = Soon(() => midReadStore.Get(alice, phm.Id) is not null);
    SetStatic(JsonFileType, "AfterReadAgainRead", null);
    Check("stored data: a save between a read again's read and its callback writes nothing, and the file's data is swapped in after",
        midReadDone && midReadOnDisk == midReadText && swapped && midReadStore.Get(bob, phm.Id) is null && File.ReadAllText(DataFile(midReadDir, "progress.json")) == midReadText,
        $"{midReadDone} {swapped}");
}

// A read again held until its store is disposed: it swaps nothing, writes nothing, and isn't set again.
var disposedDir = WithAlice();
var disposedText = File.ReadAllText(DataFile(disposedDir, "progress.json"));
var disposedHold = Hold(disposedDir, "progress.json");
var disposedStore = new ProgressStore(PathsAt(disposedDir), NullLogger<ProgressStore>.Instance);
disposedStore.Set(bob, phm.Id, 66, false, null);
using (var reachedRead = new ManualResetEventSlim())
using (var letRead = new ManualResetEventSlim())
{
    var disposedReads = 0;
    SetStatic(JsonFileType, "BeforeReadAgain", new Action<Jellyfin.Plugin.DogEar.Storage.JsonFile>(f =>
    {
        if (f.Path.StartsWith(disposedDir, StringComparison.Ordinal) && Interlocked.Increment(ref disposedReads) == 1)
        {
            reachedRead.Set();
            letRead.Wait(5000);
        }
    }));
    var reached = reachedRead.Wait(3000);
    disposedHold.Dispose();
    disposedStore.Dispose();
    letRead.Set();
    await Task.Delay(1200); // three read-again intervals
    SetStatic(JsonFileType, "BeforeReadAgain", null);
    Check("stored data: a read again under way as its store is disposed swaps nothing, writes nothing, and isn't set again",
        reached && disposedStore.Get(alice, phm.Id) is null && File.ReadAllText(DataFile(disposedDir, "progress.json")) == disposedText && disposedReads == 1,
        $"{reached} {disposedReads}");
}

// A read again that throws (here between its read and the store's callback) is logged and tried again.
var throwsDir = WithAlice();
var throwsHold = Hold(throwsDir, "progress.json");
var throwsLines = new List<string>();
using (var throwsStore = new ProgressStore(PathsAt(throwsDir), new Lines<ProgressStore>(throwsLines)))
{
    var thrown = 0;
    SetStatic(JsonFileType, "AfterReadAgainRead", new Action<Jellyfin.Plugin.DogEar.Storage.JsonFile>(f =>
    {
        if (f.Path.StartsWith(throwsDir, StringComparison.Ordinal) && Interlocked.Increment(ref thrown) == 1)
        {
            throw new InvalidOperationException("a test's failure");
        }
    }));
    throwsHold.Dispose();
    var readAfterThrow = Soon(() => throwsStore.Get(alice, phm.Id) is not null);
    SetStatic(JsonFileType, "AfterReadAgainRead", null);
    bool LoggedThrow() { lock (throwsLines) { return throwsLines.Any(l => l.StartsWith("Error:", StringComparison.Ordinal) && l.Contains("tried again", StringComparison.Ordinal)); } }
    Check("stored data: a read again that throws is logged and tried again", readAfterThrow && thrown >= 2 && LoggedThrow(), $"{readAfterThrow} {thrown}");
}

// The read rule: an I/O error, or any other error, from opening the file is Unavailable: the file is kept and nothing is
// saved over it, until it reads.
var originalOpener = GetStatic(StoredReadType, "Opener") as Func<string, Stream>;
foreach (var (what, error) in new (string, Exception)[] { ("an I/O error", new IOException("Stale file handle")), ("another error", new InvalidOperationException("something else")) })
{
    var openerDir = WithAlice();
    var openerText = File.ReadAllText(DataFile(openerDir, "progress.json"));
    var failing = true;
    SetStatic(StoredReadType, "Opener", new Func<string, Stream>(path => failing && path.StartsWith(openerDir, StringComparison.Ordinal) ? throw error : originalOpener!(path)));
    using (var openerStore = new ProgressStore(PathsAt(openerDir), NullLogger<ProgressStore>.Instance))
    {
        openerStore.Set(bob, phm.Id, 77, false, null);
        openerStore.Flush();
        var keptWhileFailing = File.ReadAllText(DataFile(openerDir, "progress.json")) == openerText && KeptAside(openerDir, "progress.json").Length == 0;
        failing = false;
        var readOnceItCan = Soon(() => openerStore.Get(alice, phm.Id) is not null);
        Check($"stored data: {what} opening a data file: unavailable, kept, nothing saved over it, and read once it can be",
            originalOpener is not null && keptWhileFailing && readOnceItCan, $"{keptWhileFailing} {readOnceItCan}");
    }
}

SetStatic(StoredReadType, "Opener", originalOpener);

// After the file couldn't be read, no file once is not believed (a mount coming back can show an empty folder for a
// moment): nothing saved. No file a second time in a row is: the store keeps what it holds and saves it, new-in-series.json
// with no check run.
var goneDir = WithAlice();
var goneHold = Hold(goneDir, "progress.json");
var goneNewsFile = DataFile(goneDir, "new-in-series.json");
File.WriteAllText(goneNewsFile, "{}");
var goneNewsHold = Hold(goneDir, "new-in-series.json");
var goneTicks = 0;
SetStatic(JsonFileType, "BeforeReadAgain", new Action<Jellyfin.Plugin.DogEar.Storage.JsonFile>(f => { if (f.Path == DataFile(goneDir, "progress.json")) { Interlocked.Increment(ref goneTicks); } }));
using (var goneStore = new ProgressStore(PathsAt(goneDir), NullLogger<ProgressStore>.Instance))
{
    var goneNews = new NewInSeries(newsLookup, svc, everyone, PathsAt(goneDir), NullLogger<NewInSeries>.Instance);
    goneStore.Set(bob, phm.Id, 88, false, null);
    File.Delete(DataFile(goneDir, "progress.json"));
    File.Delete(goneNewsFile);
    goneHold.Dispose();
    goneNewsHold.Dispose();
    Soon(() => Volatile.Read(ref goneTicks) >= 1);
    await Task.Delay(150);
    var nothingAfterOne = !File.Exists(DataFile(goneDir, "progress.json")) && !File.Exists(goneNewsFile);
    var savedAfterTwo = Soon(() => File.Exists(DataFile(goneDir, "progress.json")) && File.Exists(goneNewsFile));
    Check("stored data: after a file couldn't be read, no file once saves nothing; twice in a row, what the store holds is saved (new-in-series.json with no check run)",
        nothingAfterOne && savedAfterTwo && File.ReadAllText(DataFile(goneDir, "progress.json")).Contains(bob.ToString(), StringComparison.Ordinal),
        $"{nothingAfterOne} {savedAfterTwo} {goneTicks}");
    Release(goneNews);
}

SetStatic(JsonFileType, "BeforeReadAgain", null);

// combine-pending.json held at start: left in place, not moved aside (its list started empty and was lost).
var pendingHeldDir = DataDirWith(("combine-pending.json", "[]"));
var pendingHold = Hold(pendingHeldDir, "combine-pending.json");
using (new M4bCombiner(index, svc, store, overrides, usersAll, userDataMgr, encoder, libListing, sessions, PathsAt(pendingHeldDir), NullLogger<M4bCombiner>.Instance))
{
}

pendingHold.Dispose();
Check("stored data: combine-pending.json held at start is left in place, not moved aside",
    File.Exists(DataFile(pendingHeldDir, "combine-pending.json")) && KeptAside(pendingHeldDir, "combine-pending.json").Length == 0);
SetStatic(JsonFileType, "ReadAgainFirst", readAgainFirst);
SetStatic(JsonFileType, "ReadAgainEvery", readAgainEvery);

// ---------- what DogEar holds while a data file can't be read: what acts outside its own files waits, playback goes on (R4)
// The held store is one of a data folder of its own: the hold is the plugin's whole.
SetStatic(JsonFileType, "ReadAgainFirst", TimeSpan.FromMilliseconds(100));
SetStatic(JsonFileType, "ReadAgainEvery", TimeSpan.FromMilliseconds(400));
var holdCounter = new CountingHandler(); // every lookup the metadata sources make
var holdHttp = Fake<System.Net.Http.IHttpClientFactory>.Create((m, a) => new System.Net.Http.HttpClient(holdCounter, disposeHandler: false));
var holdMeta = new BookMetadataService(new AudibleSource(holdHttp, NullLogger<AudibleSource>.Instance), new ITunesSource(holdHttp, NullLogger<ITunesSource>.Instance),
    new OpenLibrarySource(holdHttp, NullLogger<OpenLibrarySource>.Instance), new GoogleBooksSource(holdHttp, NullLogger<GoogleBooksSource>.Instance), library, covers, NullLogger<BookMetadataService>.Instance);
var holdEdits = new EditController(svc, users, holdMeta) { ControllerContext = controller.ControllerContext };
var holdTools = new ToolsController(svc, new LibraryHealth(index, chapterMgr, NullLogger<LibraryHealth>.Instance), newsLookup, news, combiner, users) { ControllerContext = controller.ControllerContext };
int Code(object? result)
{
    var action = result is Microsoft.AspNetCore.Mvc.Infrastructure.IConvertToActionResult convert ? convert.Convert() : result;
    return action is Microsoft.AspNetCore.Mvc.Infrastructure.IStatusCodeActionResult { StatusCode: { } code } ? code : 200;
}

string? MessageOf(object? result) =>
    ((result is Microsoft.AspNetCore.Mvc.Infrastructure.IConvertToActionResult convert ? convert.Convert() : result) as Microsoft.AspNetCore.Mvc.ObjectResult)?.Value is { } body
        ? body.GetType().GetProperty("Message")?.GetValue(body) as string
        : null;

// A data file held at start, in a folder of its own, with the store or combiner that reads it.
(IDisposable Made, FileStream Hold, string Dir) Holding(string name)
{
    var dir = DataDirWith((name, name == "combine-running.json" ? "{}" : name.StartsWith("combine", StringComparison.Ordinal) ? "[]" : "{}"));
    var hold = Hold(dir, name);
    IDisposable made = name switch
    {
        "overrides.json" => new BookOverrides(PathsAt(dir), NullLogger<BookOverrides>.Instance),
        "progress.json" => new ProgressStore(PathsAt(dir), NullLogger<ProgressStore>.Instance),
        _ => new M4bCombiner(index, svc, store, overrides, usersAll, userDataMgr, encoder, libListing, sessions, PathsAt(dir), NullLogger<M4bCombiner>.Instance),
    };
    if (made is M4bCombiner started)
    {
        started.StartAsync(default).GetAwaiter().GetResult(); // reads combine-running.json
    }

    return (made, hold, dir);
}

// Disposed before the hold is let go: a file disposed while unread runs no hold's end.
void LetGo((IDisposable Made, FileStream Hold, string Dir) held)
{
    held.Made.Dispose();
    held.Hold.Dispose();
}

// A book the test's user can open now, as the late checks' controllers see it.
var holdBook = index.GetBooks().First(b => b.Files.Count == 1 && svc.CanAccess(b, user));
var holdItem = holdBook.Representative;
var overviewBefore = holdItem.Overview;
var heldEdits = Holding("overrides.json");
var heldEdit = await holdEdits.SaveEditAsync(holdBook.Id, new EditRequest { Title = holdBook.Title, Overview = "Edited while held" }, default);
LetGo(heldEdits);
Check("hold: with overrides.json unread, an edit answers 503 with its reason, and Jellyfin's item is untouched",
    Code(heldEdit) == 503 && MessageOf(heldEdit) == "DogEar can't read its saved data just now; try again in a minute" && holdItem.Overview == overviewBefore,
    $"{Code(heldEdit)} {MessageOf(heldEdit)} {holdItem.Overview}");

var heldPlaces = Holding("progress.json");
var heldCombine = await holdTools.StartCombineAsync(holdBook.Id, new CombineRequest { OneFile = true }, default);
var heldMarked = controller.MarkFinished(holdBook.Id, played: false);
var heldPosition = controller.SetPosition(holdBook.Id, new PositionRequest { BookPositionTicks = 1 });
var heldUnmarked = controller.ResetProgress(holdBook.Id);
LetGo(heldPlaces);
Check("hold: with progress.json unread, a combine is refused before any file moves, and Mark played, Set position and Mark unplayed by hand answer 503",
    Code(heldCombine) == 503 && MessageOf(heldCombine) is not null && Code(heldMarked) == 503 && Code(heldPosition) == 503 && Code(heldUnmarked) == 503
    && combiner.Status(holdBook).State == "none", $"{Code(heldCombine)} {Code(heldMarked)} {Code(heldPosition)} {Code(heldUnmarked)}");

var heldPending = Holding("combine-pending.json");
var heldPendingCombine = await holdTools.StartCombineAsync(holdBook.Id, new CombineRequest { OneFile = true }, default);
LetGo(heldPending);
var heldRunning = Holding("combine-running.json");
var heldDelete = holdTools.DeleteOriginals(holdBook.Id);
LetGo(heldRunning);
Check("hold: with a combine file unread, a combine and a Delete originals answer 503",
    Code(heldPendingCombine) == 503 && Code(heldDelete) == 503, $"{Code(heldPendingCombine)} {Code(heldDelete)}");
var afterDisposed = await holdEdits.SearchMetadataAsync(holdBook.Id, null, null, default);
Check("hold: a held store disposed holds nothing after", Code(afterDisposed) == 200, Code(afterDisposed).ToString(System.Globalization.CultureInfo.InvariantCulture));

// Settings that can't be read: what looks things up on them doesn't run on the defaults (gap 1).
var lookupsBefore = holdCounter.Count;
var unreadSettingsDir = Directory.CreateTempSubdirectory("abp-settings").FullName;
File.WriteAllText(Path.Combine(unreadSettingsDir, "Jellyfin.Plugin.DogEar.xml"), "<PluginConfiguration><SkipBackSeconds>");
var unreadSettingsPlugin = new Jellyfin.Plugin.DogEar.Plugin(Fake<IApplicationPaths>.Create((m, a) => m.Name is "get_PluginConfigurationsPath" or "get_PluginsPath" ? unreadSettingsDir : Common(m, a)),
    xmlFiles, Fake<MediaBrowser.Common.Plugins.IPluginManager>.Create(Common), NullLogger<Jellyfin.Plugin.DogEar.Plugin>.Instance);
var holdState = new ScanState(PathsAt(DataDirWith()), NullLogger<ScanState>.Instance);
var holdProcessor = new BookProcessor(holdMeta, overrides, chapterMgr, holdState, NullLogger<BookProcessor>.Instance);
var holdScan = new AudiobookScanTask(index, holdProcessor, holdState, NullLogger<AudiobookScanTask>.Instance);
await holdScan.ExecuteAsync(new Progress<double>(), default);
await holdScan.Run(new Progress<double>(), default);
var holdWatcher = new NewBookWatcher(library, index, holdProcessor, NullLogger<NewBookWatcher>.Instance);
await holdWatcher.StartAsync(default);
var heldNewItem = Ab($"{Root}/Held Author/Held New Book/held.m4b", 50, mixed: false, name: "Held New Book");
heldNewItem.Size = 88_000_001;
allItems.Add(heldNewItem);
index.Invalidate();
Raise("ItemAdded", new ItemChangeEventArgs { Item = heldNewItem });
var flushedWhileUnread = await holdWatcher.FlushAsync();
var provider = new AudioBookProvider(holdMeta, index, covers, scanState, NullLogger<AudioBookProvider>.Instance);
var providerMeta = await provider.GetMetadata(new SongInfo { Path = phm.Path, Name = phm.Name }, default);
var providerFound = await provider.GetSearchResults(new SongInfo { Path = phm.Path, Name = phm.Name }, default);
var providerImages = await provider.GetImages(phm, default);
var unreadSearch = await holdEdits.SearchMetadataAsync(holdBook.Id, null, null, default);
var unreadApply = await holdEdits.ApplyMetadataAsync(holdBook.Id, new MatchRequest { Source = "openlibrary", Id = "OL1W" }, default);
var lookupsWhileUnread = holdCounter.Count - lookupsBefore;
typeof(Jellyfin.Plugin.DogEar.Plugin).GetProperty(nameof(Jellyfin.Plugin.DogEar.Plugin.Instance))!.SetValue(null, dogEarPlugin);
Release(unreadSettingsPlugin);
Check("hold: settings that can't be read: the scan task, the post-scan run and a book added look nothing up, the provider answers nothing, and the editor's search and apply answer 503",
    lookupsWhileUnread == 0 && flushedWhileUnread == 0 && !providerMeta.HasMetadata && !providerFound.Any() && !providerImages.Any() && Code(unreadSearch) == 503 && Code(unreadApply) == 503,
    $"{lookupsWhileUnread} {flushedWhileUnread} {providerMeta.HasMetadata} {Code(unreadSearch)} {Code(unreadApply)}");
await holdWatcher.FlushAsync(); // the book added, once the settings read
allItems.Remove(heldNewItem);
index.Invalidate();

// Held work runs when the hold ends, with no request: a book added is processed a quiet period later (shortened), a
// pending migration applies (the hold's end reads the index), an exclusion on record is taken out.
var endQuiet = NewBookWatcher.QuietPeriod;
NewBookWatcher.QuietPeriod = TimeSpan.FromMilliseconds(300);
var endItem = Ab($"{Root}/Held Author/Held End Book/held-end.m4b", 40, mixed: false, name: "Held End Book");
endItem.Size = 88_000_002;
var endPendingDir = DataDirWith();
var endPending = new M4bCombiner.PendingMigration { NewPath = endItem.Path, NewPaths = new() { endItem.Path }, OldBookId = Guid.NewGuid(), OldFileIds = new() { Guid.NewGuid() } };
var endListener = new User("end-listener", "Default", "Default");
endPending.Positions.Add(new M4bCombiner.PendingPosition { UserId = endListener.Id, Finished = true, LastActivityUtc = DateTime.UtcNow });
WriteOnce(PathsAt(endPendingDir), "combine-pending.json", JsonSerializer.Serialize(new[] { endPending }));
var endCombiner = new M4bCombiner(index, svc, store, overrides, usersAll, userDataMgr, encoder, libListing, sessions, PathsAt(endPendingDir), NullLogger<M4bCombiner>.Instance);
await endCombiner.StartAsync(default);
var endLeft = new User("end-left", "Default", "Default");
var endLeftConfig = new UserConfiguration { LatestItemsExcludes = new[] { libId } };
dogEarPlugin.SaveExcludedForUsers(Excluded(endLeft));
var endUsers = Fake<IUserManager>.Create((m, a) => m.Name switch
{
    "GetUsers" => new[] { endLeft },
    "GetUserDto" => new MediaBrowser.Model.Dto.UserDto { Configuration = endLeftConfig },
    "UpdateConfigurationAsync" => Record(() => endLeftConfig = (UserConfiguration)a![1]!),
    _ => Common(m, a)
});
var endIntegration = new LibraryIntegration(endUsers, index, NullLogger<LibraryIntegration>.Instance);
var endHeld = Holding("progress.json");
using var endStarting = new CancellationTokenSource();
endStarting.Cancel(); // no pass of its start's own: the hold's end runs one
await endIntegration.StartAsync(endStarting.Token);
var chapterReadsAtHold = chapterReads; // a one-file book added is processed for its chapters
allItems.Add(endItem);
index.Invalidate();
index.GetBooks(); // a rebuild while held: the migration waits
Raise("ItemAdded", new ItemChangeEventArgs { Item = endItem });
var endFlushed = await holdWatcher.FlushAsync();
await endIntegration.ApplyAsync(); // a library's change, say
await Task.Delay(300);
var whileHeld = (endFlushed, chapterReads - chapterReadsAtHold, store.Get(endListener.Id, endItem.Id) is null, endLeftConfig.LatestItemsExcludes.Length);
endHeld.Hold.Dispose(); // read again: the hold ends
var endRan = Soon(() => store.Get(endListener.Id, endItem.Id) is { F: true } && endLeftConfig.LatestItemsExcludes.Length == 0 && chapterReads > chapterReadsAtHold, 5000);
NewBookWatcher.QuietPeriod = endQuiet;
Check("hold: while held a book added, a pending migration and an exclusion to take out wait; once the file reads each runs, with no request",
    whileHeld == (0, 0, true, 1) && endRan,
    $"{whileHeld} {store.Get(endListener.Id, endItem.Id)?.F} {string.Join(",", endLeftConfig.LatestItemsExcludes)} {chapterReads - chapterReadsAtHold}");
endHeld.Made.Dispose();
await endIntegration.StopAsync(default);
await holdWatcher.StopAsync(default);
Release(endCombiner, holdWatcher, holdState);
allItems.Remove(endItem);
index.Invalidate();
SetStatic(JsonFileType, "ReadAgainFirst", readAgainFirst);
SetStatic(JsonFileType, "ReadAgainEvery", readAgainEvery);

// ---------- the combine's two files: the cleanup after a stopped change waits until both read (R4)
// A change stopped in its commit: one original moved aside, its new file placed, the other still a partial file. Its
// cleanup puts the original back and deletes the new file (PutBack).
SetStatic(JsonFileType, "ReadAgainFirst", TimeSpan.FromMilliseconds(100));
SetStatic(JsonFileType, "ReadAgainEvery", TimeSpan.FromMilliseconds(400));
const string CombinerType = "Jellyfin.Plugin.DogEar.Combine.M4bCombiner";
const string ChangeUnderWay = "A change is running, or the cleanup after a stopped one is due: try again when it ends.";
var holdEnds = 0; // hold's ends whose handlers have all run (Ended is raised last)
Action countEnd = () => Interlocked.Increment(ref holdEnds);
Jellyfin.Plugin.DogEar.Storage.DataHold.Ended += countEnd;
var failingProbe = EncoderAt("ffmpeg", "/bin/false");
M4bCombiner LateCombiner(string dir, MediaBrowser.Controller.MediaEncoding.IMediaEncoder? with = null, BookIndex? of = null, FolderListing? listing = null) =>
    new(of ?? index, svc, store, overrides, usersAll, userDataMgr, with ?? encoder, listing ?? libListing, sessions, PathsAt(dir), NullLogger<M4bCombiner>.Instance);
T Inside<T>(object o, string field) => (T)o.GetType().GetField(field, BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(o)!;
bool RunningUnread(M4bCombiner c) => Inside<Jellyfin.Plugin.DogEar.Storage.JsonFile>(c, "_runningFile").Unread;
bool Listens(object source, string name, object target) =>
    (source.GetType().GetField(name, BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(source) as Delegate)?.GetInvocationList().Any(d => d.Target == target) == true;
bool AtHoldEnd(M4bCombiner c) =>
    (typeof(Jellyfin.Plugin.DogEar.Storage.DataHold).GetField("Waiting", BindingFlags.Static | BindingFlags.NonPublic)!.GetValue(null) as Delegate)?.GetInvocationList().Any(d => d.Target == c) == true;
(string Dir, string[] Originals, string[] Finals, string[] Partials, string Work) StoppedInCommit(string name)
{
    var b = KilledBook(name);
    Directory.CreateDirectory(Path.Combine(b.Dir, M4bCombiner.OriginalsFolder));
    File.WriteAllText(Path.Combine(b.Dir, M4bCombiner.OriginalsFolder, ".ignore"), string.Empty);
    File.Move(b.Originals[0], Path.Combine(b.Dir, M4bCombiner.OriginalsFolder, Path.GetFileName(b.Originals[0])));
    File.WriteAllText(b.Finals[0], "new one");
    File.WriteAllText(b.Partials[1], "half of new two");
    return b;
}

bool PutBack((string Dir, string[] Originals, string[] Finals, string[] Partials, string Work) b) => b.Originals.All(File.Exists) && !File.Exists(b.Finals[0]);
Book BookOf(string dir, IEnumerable<string> files)
{
    var items = files.Select(f => (BaseItem)new AudioBook { Id = Guid.NewGuid(), Path = f, RunTimeTicks = TimeSpan.FromMinutes(1).Ticks }).ToList();
    return new Book { Key = dir, Id = items[0].Id, LibraryIds = [libId], Representative = items[0], Files = items, Title = Path.GetFileName(dir), FolderTitle = Path.GetFileName(dir), FolderPath = dir, DateAdded = DateTime.UtcNow, Keys = items.Select(_ => (FileKey?)null).ToList() };
}

// The cleanup cut off as well, while it waits to delete a new file something has open: the originals are back, and the
// partial files still there, so the start after it can tell a file put in a new file's place from the job's own.
{
    var cutTwice = StoppedInCommit("Stopped Twice");
    File.WriteAllText(cutTwice.Finals[1], "a file of that name put there since, not the job's");
    using var cutTwiceCombiner = LateCombiner(DataDirWith(("combine-running.json", JsonSerializer.Serialize(KilledJob(cutTwice, true)))));
    bool? inOrder = null;
    SetStatic(CombinerType, "BeforeFile", new Action<string>(f => { if (f == cutTwice.Finals[0]) { inOrder ??= cutTwice.Originals.All(File.Exists) && File.Exists(cutTwice.Partials[1]); } }));
    await cutTwiceCombiner.StartAsync(default);
    await cutTwiceCombiner.StopAsync(default);
    SetStatic(CombinerType, "BeforeFile", null);
    Check("killed in its commit: the originals go back first, and the partial files, which tell the new files from others', go last",
        inOrder == true && PutBack(cutTwice) && File.Exists(cutTwice.Finals[1]) && !File.Exists(cutTwice.Partials[1]), $"{inOrder} {PutBack(cutTwice)}");
}

// combine-running.json held at start: the cleanup waits, and runs once the file reads.
var runHeld = StoppedInCommit("Late Running Held");
var runHeldDir = DataDirWith(("combine-running.json", JsonSerializer.Serialize(KilledJob(runHeld, true))));
var runHeldHold = Hold(runHeldDir, "combine-running.json");
var runHeldCombiner = LateCombiner(runHeldDir);
await runHeldCombiner.StartAsync(default);
var runHeldWaited = !PutBack(runHeld) && JobLock(runHeldCombiner) == 0;
runHeldHold.Dispose();
var runHeldRan = Soon(() => PutBack(runHeld) && !File.Exists(DataFile(runHeldDir, "combine-running.json")) && JobLock(runHeldCombiner) == 1);
Check("combine files: combine-running.json held at start: the cleanup waits, holding the job lock, and runs once the file reads",
    runHeldWaited && runHeldRan && KeptAside(runHeldDir, "combine-running.json").Length == 0, $"{runHeldWaited} {runHeldRan} {PutBack(runHeld)} {JobLock(runHeldCombiner)}");
await runHeldCombiner.StopAsync(default);
Release(runHeldCombiner);

// combine-pending.json held, combine-running.json readable with a job stopped in its commit, its migration (which
// replaced an earlier one) in the pending list: the cleanup waits for the list, Delete originals is refused meanwhile.
var pendHeld = StoppedInCommit("Late Pending Held");
var pendHeldJob = KilledJob(pendHeld, true);
var pendEarlier = new M4bCombiner.PendingMigration { Id = Guid.NewGuid(), NewPaths = new() { pendHeld.Finals[0] }, OldBookId = Guid.NewGuid() };
var pendNewer = new M4bCombiner.PendingMigration { Id = pendHeldJob.Migration, NewPaths = pendHeld.Finals.ToList(), OldBookId = Guid.NewGuid(), Replaced = { pendEarlier } };
var pendHeldDir = DataDirWith(("combine-running.json", JsonSerializer.Serialize(pendHeldJob)), ("combine-pending.json", JsonSerializer.Serialize(new[] { pendNewer })));
var pendHeldHold = Hold(pendHeldDir, "combine-pending.json");
var pendHeldCombiner = LateCombiner(pendHeldDir);
await pendHeldCombiner.StartAsync(default);
var pendHeldWhy = pendHeldCombiner.DeleteOriginals(BookOf(pendHeld.Dir, new[] { pendHeld.Finals[0] }));
var pendHeldWaited = !PutBack(pendHeld) && File.Exists(Path.Combine(pendHeld.Dir, M4bCombiner.OriginalsFolder, Path.GetFileName(pendHeld.Originals[0])));
pendHeldHold.Dispose();
var pendHeldRan = Soon(() => PutBack(pendHeld) && !File.Exists(DataFile(pendHeldDir, "combine-running.json")) && JobLock(pendHeldCombiner) == 1);
var pendHeldLeft = ReadOnce<List<M4bCombiner.PendingMigration>>(PathsAt(pendHeldDir), "combine-pending.json");
Check("combine files: combine-pending.json held: the originals stay aside and Delete originals is refused with its own reason; once it reads, the cleanup puts them back, forgets the undone migration and puts back the one it replaced, which then runs at rebuilds",
    pendHeldWhy == ChangeUnderWay && pendHeldWaited && pendHeldRan && pendHeldLeft is [{ } pendBack] && pendBack.Id == pendEarlier.Id && Listens(index, "Rebuilt", pendHeldCombiner),
    $"{pendHeldWhy} {pendHeldWaited} {pendHeldRan} {pendHeldLeft?.Count}");
await pendHeldCombiner.StopAsync(default);
Release(pendHeldCombiner);

// Delete originals of one book while another book's change runs (its probe held): refused, 503, with its own reason.
var slowProbeDir = Directory.CreateTempSubdirectory("abp-slow-probe").FullName;
var slowProbe = Path.Combine(slowProbeDir, "ffprobe");
File.WriteAllText(slowProbe, $"#!/bin/sh\ntouch '{slowProbeDir}/started'\nwhile [ ! -f '{slowProbeDir}/go' ]; do sleep 0.05; done\nexit 1\n");
if (!OperatingSystem.IsWindows())
{
    File.SetUnixFileMode(slowProbe, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
}

var slowProbeEncoder = EncoderAt("ffmpeg", slowProbe);
var jobCombiner = LateCombiner(DataDirWith(), slowProbeEncoder);
await jobCombiner.StartAsync(default);
var jobBookFiles = KilledBook("Change Running");
var jobBook = BookOf(jobBookFiles.Dir, jobBookFiles.Originals);
var jobStarted = await jobCombiner.StartAsync(jobBook, true, AudioFormat.Aac, default) is null && Soon(() => File.Exists(Path.Combine(slowProbeDir, "started")), 5000);
var jobTools = new ToolsController(svc, new LibraryHealth(index, chapterMgr, NullLogger<LibraryHealth>.Instance), newsLookup, news, jobCombiner, users) { ControllerContext = controller.ControllerContext };
var duringJob = jobTools.DeleteOriginals(holdBook.Id);
File.WriteAllText(Path.Combine(slowProbeDir, "go"), string.Empty);
Soon(() => jobCombiner.Status(jobBook).State == "failed", 5000);
Check("combine files: Delete originals of one book during another book's change answers 503 with its own reason",
    jobStarted && Code(duringJob) == 503 && MessageOf(duringJob) == ChangeUnderWay, $"{jobStarted} {Code(duringJob)} {MessageOf(duringJob)}");
await jobCombiner.StopAsync(default);
Release(jobCombiner);

// combine-running.json Unavailable at start, read by its timer, then Missing at the cleanup's own read: the cleanup stays
// due and runs once it reads, and the read after that Missing waits the longer interval.
SetStatic(JsonFileType, "ReadAgainEvery", TimeSpan.FromMilliseconds(1500));
var onceGone = StoppedInCommit("Late Missing Once");
var onceGoneJson = JsonSerializer.Serialize(KilledJob(onceGone, true));
var onceGoneDir = DataDirWith(("combine-running.json", onceGoneJson));
var onceGonePath = DataFile(onceGoneDir, "combine-running.json");
var onceGoneHold = Hold(onceGoneDir, "combine-running.json");
var onceGoneCombiner = LateCombiner(onceGoneDir);
await onceGoneCombiner.StartAsync(default);
var onceGoneDeleted = 0;
SetStatic(JsonFileType, "AfterReadAgainRead", new Action<Jellyfin.Plugin.DogEar.Storage.JsonFile>(f =>
{
    if (f.Path == onceGonePath && Interlocked.Exchange(ref onceGoneDeleted, 1) == 0)
    {
        File.Delete(onceGonePath); // after the timer's read, before the cleanup's
    }
}));
var onceGoneEnds = holdEnds;
onceGoneHold.Dispose();
var onceGoneDue = Soon(() => holdEnds > onceGoneEnds) && RunningUnread(onceGoneCombiner) && JobLock(onceGoneCombiner) == 0 && AtHoldEnd(onceGoneCombiner) && !PutBack(onceGone);
File.WriteAllText(onceGonePath, onceGoneJson);
var onceGoneEarly = Soon(() => PutBack(onceGone), 700);
var onceGoneRan = Soon(() => PutBack(onceGone) && !File.Exists(onceGonePath) && JobLock(onceGoneCombiner) == 1, 4000);
SetStatic(JsonFileType, "AfterReadAgainRead", null);
SetStatic(JsonFileType, "ReadAgainEvery", TimeSpan.FromMilliseconds(400));
Check("combine files: a Missing at the cleanup's own read keeps it due, read again at the longer interval, and it runs once the record reads",
    onceGoneDue && !onceGoneEarly && onceGoneRan, $"{onceGoneDue} {onceGoneEarly} {onceGoneRan}");
await onceGoneCombiner.StopAsync(default);
Release(onceGoneCombiner);

// The last file reading between StartAsync's check and its subscription (a test hook) still runs the cleanup.
var between = StoppedInCommit("Late Between");
var betweenDir = DataDirWith(("combine-running.json", JsonSerializer.Serialize(KilledJob(between, true))));
var betweenHold = Hold(betweenDir, "combine-running.json");
M4bCombiner? betweenCombiner = null;
betweenCombiner = LateCombiner(betweenDir);
SetStatic(CombinerType, "BeforeCleanUpCheck", new Action(() =>
{
    betweenHold.Dispose();
    Soon(() => !RunningUnread(betweenCombiner));
}));
await betweenCombiner.StartAsync(default);
SetStatic(CombinerType, "BeforeCleanUpCheck", null);
betweenHold.Dispose();
Check("combine files: a record that reads between the start's check and its subscription is cleaned up at once",
    PutBack(between) && JobLock(betweenCombiner) == 1 && !AtHoldEnd(betweenCombiner) && Listens(index, "Rebuilt", betweenCombiner), $"{PutBack(between)} {JobLock(betweenCombiner)}");
await betweenCombiner.StopAsync(default);
Release(betweenCombiner);

// A stopped and disposed combiner runs nothing at a later hold's end.
var stopped = StoppedInCommit("Late Stopped");
var stoppedDir = DataDirWith(("combine-running.json", JsonSerializer.Serialize(KilledJob(stopped, true))));
var stoppedHold = Hold(stoppedDir, "combine-running.json");
var stoppedCombiner = LateCombiner(stoppedDir);
await stoppedCombiner.StartAsync(default);
await stoppedCombiner.StopAsync(default);
var stoppedLeft = !AtHoldEnd(stoppedCombiner);
Release(stoppedCombiner);
stoppedHold.Dispose();
var stoppedOther = Holding("progress.json");
var stoppedEnds = holdEnds;
stoppedOther.Hold.Dispose();
var stoppedEnded = Soon(() => holdEnds > stoppedEnds);
stoppedOther.Made.Dispose();
Check("combine files: a stopped and disposed combiner runs nothing at a later hold's end",
    stoppedLeft && stoppedEnded && !PutBack(stopped) && File.Exists(DataFile(stoppedDir, "combine-running.json")), $"{stoppedLeft} {stoppedEnded} {PutBack(stopped)}");

// A StopAsync, or a Dispose with no StopAsync, while the late cleanup holds _pendingLock (a test hook inside it): it
// subscribes nothing and lets go of nothing after.
foreach (var disposing in new[] { false, true })
{
    var inside = StoppedInCommit(disposing ? "Late Disposed Inside" : "Late Stopped Inside");
    var insideDir = DataDirWith(("combine-running.json", JsonSerializer.Serialize(KilledJob(inside, true))));
    var insideHold = Hold(insideDir, "combine-running.json");
    var insideCombiner = LateCombiner(insideDir);
    await insideCombiner.StartAsync(default);
    SetStatic(CombinerType, "InsideLateCleanUpLock", new Action(() =>
    {
        if (disposing)
        {
            insideCombiner.Dispose();
        }
        else
        {
            insideCombiner.StopAsync(default).GetAwaiter().GetResult();
        }
    }));
    var insideEnds = holdEnds;
    insideHold.Dispose();
    var insideEnded = Soon(() => holdEnds > insideEnds);
    SetStatic(CombinerType, "InsideLateCleanUpLock", null);
    Check($"combine files: a {(disposing ? "Dispose with no StopAsync" : "StopAsync")} while the late cleanup holds its lock leaves it subscribing nothing and letting go of nothing",
        insideEnded && PutBack(inside) && !Listens(index, "Rebuilt", insideCombiner) && !AtHoldEnd(insideCombiner) && JobLock(insideCombiner) == 0,
        $"{insideEnded} {PutBack(inside)} {Listens(index, "Rebuilt", insideCombiner)} {JobLock(insideCombiner)}");
    Release(insideCombiner);
}

// combine-pending.json held at start with no combine-running.json: once it reads, the cleanup finds nothing, lets go of
// the job lock, and a combine runs (to its probe, which fails here).
var nothingDir = DataDirWith(("combine-pending.json", "[]"));
var nothingHold = Hold(nothingDir, "combine-pending.json");
var nothingCombiner = LateCombiner(nothingDir, failingProbe);
await nothingCombiner.StartAsync(default);
var nothingHeld = JobLock(nothingCombiner) == 0;
nothingHold.Dispose();
var nothingLet = Soon(() => JobLock(nothingCombiner) == 1 && Listens(index, "Rebuilt", nothingCombiner));
var nothingBookFiles = KilledBook("Late Nothing To Clean");
var nothingBook = BookOf(nothingBookFiles.Dir, nothingBookFiles.Originals);
await nothingCombiner.StartAsync(nothingBook, true, AudioFormat.Aac, default);
var nothingRan = Soon(() => nothingCombiner.Status(nothingBook).State == "failed", 5000);
Check("combine files: combine-pending.json held with no record: once it reads, the cleanup finds nothing, lets go of the job lock, and a combine runs",
    nothingHeld && nothingLet && nothingRan, $"{nothingHeld} {nothingLet} {nothingCombiner.Status(nothingBook).State}");
await nothingCombiner.StopAsync(default);
Release(nothingCombiner);

// A hold that begins and ends again while the late cleanup runs doesn't run it twice.
var twice = StoppedInCommit("Late Twice");
var twiceDir = DataDirWith(("combine-running.json", JsonSerializer.Serialize(KilledJob(twice, true))));
var twiceHold = Hold(twiceDir, "combine-running.json");
var twiceCombiner = LateCombiner(twiceDir);
await twiceCombiner.StartAsync(default);
var twiceRuns = 0;
(IDisposable Made, FileStream Hold, string Dir)? twiceAgain = null;
SetStatic(CombinerType, "InsideLateCleanUpLock", new Action(() =>
{
    if (Interlocked.Increment(ref twiceRuns) == 1)
    {
        twiceAgain = Holding("progress.json"); // the hold begins again,
        twiceAgain.Value.Hold.Dispose();     // and ends once the store reads
    }
}));
var twiceEnds = holdEnds;
twiceHold.Dispose();
var twiceEnded = Soon(() => holdEnds >= twiceEnds + 2, 5000);
SetStatic(CombinerType, "InsideLateCleanUpLock", null);
twiceAgain?.Made.Dispose();
Check("combine files: a hold that begins and ends again while the late cleanup runs doesn't run it twice",
    twiceEnded && twiceRuns == 1 && PutBack(twice) && JobLock(twiceCombiner) == 1, $"{twiceEnded} {twiceRuns} {JobLock(twiceCombiner)}");
await twiceCombiner.StopAsync(default);
Release(twiceCombiner);

// The late cleanup's own read of combine-running.json failing (the opener, after the timer's read): the job lock stays
// held and the hold on, and the cleanup runs at the next hold's end.
var readFails = StoppedInCommit("Late Read Fails");
var readFailsDir = DataDirWith(("combine-running.json", JsonSerializer.Serialize(KilledJob(readFails, true))));
var readFailsPath = DataFile(readFailsDir, "combine-running.json");
var readFailsHold = Hold(readFailsDir, "combine-running.json");
var readFailsCombiner = LateCombiner(readFailsDir);
await readFailsCombiner.StartAsync(default);
var readFailing = 0;
SetStatic(StoredReadType, "Opener", new Func<string, Stream>(path => readFailing == 2 && path == readFailsPath ? throw new IOException("test: the cleanup's read fails") : originalOpener!(path)));
SetStatic(JsonFileType, "AfterReadAgainRead", new Action<Jellyfin.Plugin.DogEar.Storage.JsonFile>(f =>
{
    if (f.Path == readFailsPath)
    {
        Interlocked.CompareExchange(ref readFailing, 2, 0); // the timer's read went through: the next one fails
    }
}));
var readFailsEnds = holdEnds;
readFailsHold.Dispose();
var readFailsKept = Soon(() => holdEnds > readFailsEnds) && RunningUnread(readFailsCombiner) && JobLock(readFailsCombiner) == 0
    && Jellyfin.Plugin.DogEar.Storage.DataHold.Held && AtHoldEnd(readFailsCombiner) && !PutBack(readFails);
SetStatic(JsonFileType, "AfterReadAgainRead", null);
readFailing = 1;
var readFailsRan = Soon(() => PutBack(readFails) && JobLock(readFailsCombiner) == 1 && !Jellyfin.Plugin.DogEar.Storage.DataHold.Held);
SetStatic(StoredReadType, "Opener", originalOpener);
Check("combine files: the late cleanup's own read failing keeps the job lock and the hold, and the cleanup runs at the next hold's end",
    readFailsKept && readFailsRan, $"{readFailsKept} {readFailsRan}");
await readFailsCombiner.StopAsync(default);
Release(readFailsCombiner);

// combine-running.json held at start, then gone: Missing twice is believed, the cleanup cleans nothing up, a combine runs
// and a pending migration applies (at the hold's end's rebuild).
var twiceGone = StoppedInCommit("Late Missing Twice");
var twiceGoneItem = Ab($"{Root}/Held Author/Late Missing Book/late-missing.m4b", 40, mixed: false, name: "Late Missing Book");
twiceGoneItem.Size = 88_000_003;
var twiceGoneListener = new User("late-listener", "Default", "Default");
var twiceGoneMigration = new M4bCombiner.PendingMigration { NewPath = twiceGoneItem.Path, NewPaths = new() { twiceGoneItem.Path }, OldBookId = Guid.NewGuid(), OldFileIds = new() { Guid.NewGuid() } };
twiceGoneMigration.Positions.Add(new M4bCombiner.PendingPosition { UserId = twiceGoneListener.Id, Finished = true, LastActivityUtc = DateTime.UtcNow });
var twiceGoneDir = DataDirWith(("combine-running.json", JsonSerializer.Serialize(KilledJob(twiceGone, true))), ("combine-pending.json", JsonSerializer.Serialize(new[] { twiceGoneMigration })));
var twiceGoneHold = Hold(twiceGoneDir, "combine-running.json");
var twiceGoneCombiner = LateCombiner(twiceGoneDir, failingProbe);
await twiceGoneCombiner.StartAsync(default);
allItems.Add(twiceGoneItem);
index.Invalidate();
File.Delete(DataFile(twiceGoneDir, "combine-running.json"));
twiceGoneHold.Dispose();
var twiceGoneLet = Soon(() => !RunningUnread(twiceGoneCombiner) && JobLock(twiceGoneCombiner) == 1);
var twiceGoneApplied = Soon(() => store.Get(twiceGoneListener.Id, twiceGoneItem.Id) is { F: true });
var twiceGoneBookFiles = KilledBook("Late Missing Twice Next");
var twiceGoneBook = BookOf(twiceGoneBookFiles.Dir, twiceGoneBookFiles.Originals);
await twiceGoneCombiner.StartAsync(twiceGoneBook, true, AudioFormat.Aac, default);
var twiceGoneRan = Soon(() => twiceGoneCombiner.Status(twiceGoneBook).State == "failed", 5000);
Check("combine files: a record believed missing (twice in a row) cleans nothing up, then a combine runs and a pending migration applies",
    twiceGoneLet && !PutBack(twiceGone) && twiceGoneApplied && twiceGoneRan, $"{twiceGoneLet} {PutBack(twiceGone)} {twiceGoneApplied} {twiceGoneRan}");
await twiceGoneCombiner.StopAsync(default);
Release(twiceGoneCombiner);
allItems.Remove(twiceGoneItem);
index.Invalidate();
Jellyfin.Plugin.DogEar.Storage.DataHold.Ended -= countEnd;
SetStatic(JsonFileType, "ReadAgainFirst", readAgainFirst);
SetStatic(JsonFileType, "ReadAgainEvery", readAgainEvery);

// ---------- the settings: a file that can't be read for now is never written over, holds DogEar, and is read again (R4)
const string PluginType = "Jellyfin.Plugin.DogEar.Plugin";
SetStatic(PluginType, "ReadAgainFirst", TimeSpan.FromMilliseconds(100));
SetStatic(PluginType, "ReadAgainEvery", TimeSpan.FromMilliseconds(400));
var instanceOfPlugin = typeof(Jellyfin.Plugin.DogEar.Plugin).GetProperty(nameof(Jellyfin.Plugin.DogEar.Plugin.Instance))!;
Jellyfin.Plugin.DogEar.Plugin SettingsPlugin(string dir) =>
    new(Fake<IApplicationPaths>.Create((m, a) => m.Name is "get_PluginConfigurationsPath" or "get_PluginsPath" ? dir : Common(m, a)),
        xmlFiles, Fake<MediaBrowser.Common.Plugins.IPluginManager>.Create(Common), NullLogger<Jellyfin.Plugin.DogEar.Plugin>.Instance);
string SettingsAt(string dir) => Path.Combine(dir, "Jellyfin.Plugin.DogEar.xml");
byte[] SettingsBytes(int skipBack)
{
    using var bytes = new MemoryStream();
    new System.Xml.Serialization.XmlSerializer(typeof(Jellyfin.Plugin.DogEar.Configuration.PluginConfiguration)).Serialize(bytes, new Jellyfin.Plugin.DogEar.Configuration.PluginConfiguration { SkipBackSeconds = skipBack });
    return bytes.ToArray();
}

string SettingsDir(int? skipBack)
{
    var dir = Directory.CreateTempSubdirectory("abp-settings").FullName;
    if (skipBack is { } s)
    {
        File.WriteAllBytes(SettingsAt(dir), SettingsBytes(s));
    }

    return dir;
}

FileStream HoldSettings(string path) => new(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
bool SettingsHeldIn(Jellyfin.Plugin.DogEar.Plugin p) => typeof(Jellyfin.Plugin.DogEar.Plugin).GetProperty("SettingsHeld")?.GetValue(p) as bool? == true;
void BackToSharedPlugin(Jellyfin.Plugin.DogEar.Plugin made)
{
    (made as IDisposable)?.Dispose();
    instanceOfPlugin.SetValue(null, dogEarPlugin);
}

var defaultSkipBack = new Jellyfin.Plugin.DogEar.Configuration.PluginConfiguration().SkipBackSeconds;

// Held at start: the defaults, unread and held; an edit, Mark played by hand and a combine answer 503; once let go the
// file's settings apply, with ConfigurationChanged.
var heldSettingsDir = SettingsDir(17);
var heldSettingsHold = HoldSettings(SettingsAt(heldSettingsDir));
var heldSettings = SettingsPlugin(heldSettingsDir);
var heldSettingsChanged = new List<MediaBrowser.Model.Plugins.BasePluginConfiguration>();
heldSettings.ConfigurationChanged += (_, c) => heldSettingsChanged.Add(c);
var heldAtStartSettings = (SettingsHeldIn(heldSettings), heldSettings.SettingsUnread, Jellyfin.Plugin.DogEar.Storage.DataHold.Held, heldSettings.Configuration.SkipBackSeconds == defaultSkipBack);
var settingsHeldEdit = await holdEdits.SaveEditAsync(holdBook.Id, new EditRequest { Title = holdBook.Title, Overview = "Edited while the settings were held" }, default);
var settingsHeldMark = controller.MarkFinished(holdBook.Id, played: false);
var settingsHeldCombine = await holdTools.StartCombineAsync(holdBook.Id, new CombineRequest { OneFile = true }, default);
heldSettingsHold.Dispose();
var heldSettingsApplied = Soon(() => !heldSettings.SettingsUnread && heldSettings.Configuration.SkipBackSeconds == 17 && heldSettingsChanged.Count == 1);
Check("settings: held at start: the defaults, held, and an edit, Mark played and a combine answer 503; once they read they apply, with ConfigurationChanged",
    heldAtStartSettings == (true, true, true, true) && Code(settingsHeldEdit) == 503 && Code(settingsHeldMark) == 503 && Code(settingsHeldCombine) == 503 && heldSettingsApplied
    && !Jellyfin.Plugin.DogEar.Storage.DataHold.Held,
    $"{heldAtStartSettings} {Code(settingsHeldEdit)} {Code(settingsHeldMark)} {Code(settingsHeldCombine)} {heldSettingsApplied} {heldSettingsChanged.Count}");
BackToSharedPlugin(heldSettings);

// Held at start, then read: the hold's end and the settings' change run Recently Added's pass once between them, not
// once each (dogear-bug-settings-read-double-rebuild): ConfigurationChanged is raised while the hold still holds that
// work.
var onceDir = SettingsDir(17);
var onceHold = HoldSettings(SettingsAt(onceDir));
var oncePlugin = SettingsPlugin(onceDir);
var oncePasses = 0;
User[] CountPass()
{
    Interlocked.Increment(ref oncePasses);
    return Array.Empty<User>();
}

var onceUsers = Fake<IUserManager>.Create((m, a) => m.Name switch
{
    "GetUsers" => CountPass(),
    _ => Common(m, a)
});
var onceIntegration = new LibraryIntegration(onceUsers, index, NullLogger<LibraryIntegration>.Instance);
using var onceStart = new CancellationTokenSource();
await onceIntegration.StartAsync(onceStart.Token);
var onceHeldWhenRaised = new List<bool>();
oncePlugin.ConfigurationChanged += (_, _) => onceHeldWhenRaised.Add(Jellyfin.Plugin.DogEar.Storage.DataHold.Held);
oncePlugin.ConfigurationChanged += (_, _) => throw new InvalidOperationException("a handler that fails"); // the settings still apply
onceHold.Dispose();
var onceRead = Soon(() => !oncePlugin.SettingsUnread && Volatile.Read(ref oncePasses) >= 1);
Thread.Sleep(500);
typeof(LibraryIntegration).GetField("_uninstalled", BindingFlags.Instance | BindingFlags.NonPublic)!.SetValue(onceIntegration, true); // its start's delayed pass does nothing
await onceIntegration.StopAsync(default);
BackToSharedPlugin(oncePlugin);
Check("settings: read again after a hold at start: one Recently Added pass, ConfigurationChanged raised once while the hold still holds it; a handler that throws doesn't keep them held",
    onceRead && oncePasses == 1 && onceHeldWhenRaised.SequenceEqual(new[] { true }), $"{onceRead} {oncePasses} {string.Join(",", onceHeldWhenRaised)}");

// Held at start, let go, then a save before the read again: refused, the file as it was.
SetStatic(PluginType, "ReadAgainFirst", TimeSpan.FromSeconds(30));
var refusedDir = SettingsDir(17);
var refusedHold = HoldSettings(SettingsAt(refusedDir));
var refusedPlugin = SettingsPlugin(refusedDir);
refusedHold.Dispose();
var refusedBefore = File.ReadAllBytes(SettingsAt(refusedDir));
string? refusedWhy = null;
try
{
    refusedPlugin.UpdateConfiguration(new Jellyfin.Plugin.DogEar.Configuration.PluginConfiguration { SkipBackSeconds = 5 });
}
catch (InvalidOperationException ex)
{
    refusedWhy = ex.Message;
}

Check("settings: a save while they can't be read for now is refused, and the file stays as it was",
    refusedWhy == "DogEar can't read its settings file just now, so it won't write over it: try again in a minute" && File.ReadAllBytes(SettingsAt(refusedDir)).SequenceEqual(refusedBefore),
    refusedWhy);
BackToSharedPlugin(refusedPlugin);
SetStatic(PluginType, "ReadAgainFirst", TimeSpan.FromMilliseconds(100));

// A .saving copy beside a held file isn't used; a missing file with a held copy is unread.
var copyHeldDir = SettingsDir(17);
File.WriteAllBytes(SettingsAt(copyHeldDir) + ".saving", SettingsBytes(9));
var copyFileHold = HoldSettings(SettingsAt(copyHeldDir));
var besideHeld = SettingsPlugin(copyHeldDir);
var besideNotUsed = besideHeld.Configuration.SkipBackSeconds == defaultSkipBack && SettingsHeldIn(besideHeld);
copyFileHold.Dispose();
var besideThenFile = Soon(() => besideHeld.Configuration.SkipBackSeconds == 17);
BackToSharedPlugin(besideHeld);
var onlyCopyDir = SettingsDir(null);
File.WriteAllBytes(SettingsAt(onlyCopyDir) + ".saving", SettingsBytes(9));
var onlyCopyHold = HoldSettings(SettingsAt(onlyCopyDir) + ".saving");
var onlyCopy = SettingsPlugin(onlyCopyDir);
var onlyCopyUnread = SettingsHeldIn(onlyCopy) && onlyCopy.SettingsUnread;
onlyCopyHold.Dispose();
var onlyCopyThenCopy = Soon(() => onlyCopy.Configuration.SkipBackSeconds == 9 && !onlyCopy.SettingsUnread);
BackToSharedPlugin(onlyCopy);
Check("settings: a .saving copy beside a held file isn't used, and no file with a held copy is unread (each then read again)",
    besideNotUsed && besideThenFile && onlyCopyUnread && onlyCopyThenCopy, $"{besideNotUsed} {besideThenFile} {onlyCopyUnread} {onlyCopyThenCopy}");

// The configurations folder a file, or a dangling link: Unavailable, not Missing.
var folderIsFile = Path.Combine(Directory.CreateTempSubdirectory("abp-settings").FullName, "configurations");
File.WriteAllText(folderIsFile, "not a folder");
var onFile = SettingsPlugin(folderIsFile);
var onFileHeld = SettingsHeldIn(onFile);
BackToSharedPlugin(onFile);
var folderIsLink = Path.Combine(Directory.CreateTempSubdirectory("abp-settings").FullName, "configurations");
File.CreateSymbolicLink(folderIsLink, folderIsLink + "-gone");
var onLink = SettingsPlugin(folderIsLink);
var onLinkHeld = SettingsHeldIn(onLink);
BackToSharedPlugin(onLink);
Check("settings: a file or a dangling link where their folder goes: can't be read for now, not missing", onFileHeld && onLinkHeld, $"{onFileHeld} {onLinkHeld}");

// An I/O error unwrapped (as the reader starts) and wrapped (by the serializer, once reading): both Unavailable.
var ioDir = SettingsDir(17);
var ioPath = SettingsAt(ioDir);
var ioHead = 0;
SetStatic(StoredReadType, "Opener", new Func<string, Stream>(path => path == ioPath ? new FailingStream(File.ReadAllBytes(path).Take(ioHead).ToArray()) : originalOpener!(path)));
var ioUnwrapped = SettingsPlugin(ioDir);
var ioUnwrappedHeld = SettingsHeldIn(ioUnwrapped);
BackToSharedPlugin(ioUnwrapped);
ioHead = File.ReadAllBytes(ioPath).Length / 2;
var ioWrapped = SettingsPlugin(ioDir);
var ioWrappedHeld = SettingsHeldIn(ioWrapped);
BackToSharedPlugin(ioWrapped);
SetStatic(StoredReadType, "Opener", originalOpener);
Check("settings: an I/O error, unwrapped or wrapped by the serializer, means they can't be read for now", ioUnwrappedHeld && ioWrappedHeld, $"{ioUnwrappedHeld} {ioWrappedHeld}");

// A byte-order mark and bytes that aren't UTF-8: broken, not held; an admin's save writes the file.
var bomDir = SettingsDir(null);
File.WriteAllBytes(SettingsAt(bomDir), new byte[] { 0xEF, 0xBB, 0xBF, 0xFF, 0xFE, 0xC3, 0x28, 0xA0, 0xA1 });
var bomPlugin = SettingsPlugin(bomDir);
var bomBroken = bomPlugin.SettingsUnread && !SettingsHeldIn(bomPlugin);
bomPlugin.UpdateConfiguration(new Jellyfin.Plugin.DogEar.Configuration.PluginConfiguration { SkipBackSeconds = 11 });
var bomSaved = !bomPlugin.SettingsUnread && File.ReadAllText(SettingsAt(bomDir)).Contains("<SkipBackSeconds>11</SkipBackSeconds>", StringComparison.Ordinal);
BackToSharedPlugin(bomPlugin);
Check("settings: a file of a byte-order mark and bytes that aren't UTF-8 is broken, not held, and an admin's save writes it", bomBroken && bomSaved, $"{bomBroken} {bomSaved}");

// A held file that reads again as broken: the defaults stay, nothing is raised, the hold narrows to the lookups.
var brokenAgainDir = SettingsDir(17);
var brokenAgainHold = HoldSettings(SettingsAt(brokenAgainDir));
var brokenAgain = SettingsPlugin(brokenAgainDir);
var brokenAgainChanged = 0;
brokenAgain.ConfigurationChanged += (_, _) => brokenAgainChanged++;
brokenAgainHold.SetLength(0);
brokenAgainHold.Write("<PluginConfiguration><SkipBackSeconds>"u8);
brokenAgainHold.Dispose();
var brokenAgainNarrowed = Soon(() => !SettingsHeldIn(brokenAgain) && !Jellyfin.Plugin.DogEar.Storage.DataHold.Held);
Check("settings: a held file that reads again as broken keeps the defaults, raises nothing, and holds only the lookups",
    brokenAgainNarrowed && brokenAgain.SettingsUnread && Jellyfin.Plugin.DogEar.Storage.DataHold.LookupsHeld && brokenAgainChanged == 0 && brokenAgain.Configuration.SkipBackSeconds == defaultSkipBack,
    $"{brokenAgainNarrowed} {brokenAgain.SettingsUnread} {brokenAgainChanged}");
BackToSharedPlugin(brokenAgain);

// After Unavailable, one Missing keeps them unread; a second in a row ends it (the try after it waits the longer interval).
SetStatic(PluginType, "ReadAgainEvery", TimeSpan.FromMilliseconds(1500));
var goneSettingsDir = SettingsDir(17);
var goneSettingsHold = HoldSettings(SettingsAt(goneSettingsDir));
var goneSettings = SettingsPlugin(goneSettingsDir);
File.Delete(SettingsAt(goneSettingsDir));
goneSettingsHold.Dispose();
Thread.Sleep(700); // past the first read again (Missing once), before the second
var goneOnce = SettingsHeldIn(goneSettings);
var goneTwice = Soon(() => !goneSettings.SettingsUnread);
BackToSharedPlugin(goneSettings);
SetStatic(PluginType, "ReadAgainEvery", TimeSpan.FromMilliseconds(400));
Check("settings: after they couldn't be read, one Missing keeps them unread and a second in a row ends it",
    goneOnce && goneTwice && !File.Exists(SettingsAt(goneSettingsDir)), $"{goneOnce} {goneTwice}");

// An admin's save that ends broken settings processes the books added meanwhile, a quiet period after it (shortened).
var quietPeriod = NewBookWatcher.QuietPeriod;
NewBookWatcher.QuietPeriod = TimeSpan.FromMilliseconds(300);
var savedEndsDir = SettingsDir(null);
File.WriteAllText(SettingsAt(savedEndsDir), "<PluginConfiguration><SkipBackSeconds>");
var savedEnds = SettingsPlugin(savedEndsDir);
var savedEndsState = new ScanState(PathsAt(DataDirWith()), NullLogger<ScanState>.Instance);
var savedEndsWatcher = new NewBookWatcher(library, index, new BookProcessor(holdMeta, overrides, chapterMgr, savedEndsState, NullLogger<BookProcessor>.Instance), NullLogger<NewBookWatcher>.Instance);
await savedEndsWatcher.StartAsync(default);
var savedEndsItem = Ab($"{Root}/Held Author/Saved Ends Book/saved-ends.m4b", 30, mixed: false, name: "Saved Ends Book");
savedEndsItem.Size = 88_000_004;
allItems.Add(savedEndsItem);
index.Invalidate();
Raise("ItemAdded", new ItemChangeEventArgs { Item = savedEndsItem });
var savedEndsWhileBroken = await savedEndsWatcher.FlushAsync();
var savedEndsReads = chapterReads;
savedEnds.UpdateConfiguration(new Jellyfin.Plugin.DogEar.Configuration.PluginConfiguration());
var savedEndsProcessed = Soon(() => chapterReads > savedEndsReads);
NewBookWatcher.QuietPeriod = quietPeriod;
await savedEndsWatcher.StopAsync(default);
Release(savedEndsWatcher, savedEndsState);
allItems.Remove(savedEndsItem);
index.Invalidate();
BackToSharedPlugin(savedEnds);
Check("settings: an admin's save that ends broken settings processes the books added meanwhile", savedEndsWhileBroken == 0 && savedEndsProcessed, $"{savedEndsWhileBroken} {savedEndsProcessed}");

// An ordinary save, nothing held back: a book queued meanwhile waits for its quiet period (its files may still be
// copying), and is processed once by the flush (review round 1).
var quietPlugin = SettingsPlugin(SettingsDir(17));
var quietState = new ScanState(PathsAt(DataDirWith()), NullLogger<ScanState>.Instance);
var quietWatcher = new NewBookWatcher(library, index, new BookProcessor(holdMeta, overrides, chapterMgr, quietState, NullLogger<BookProcessor>.Instance), NullLogger<NewBookWatcher>.Instance);
await quietWatcher.StartAsync(default);
var quietItem = Ab($"{Root}/Held Author/Quiet Book/quiet.m4b", 30, mixed: false, name: "Quiet Book");
quietItem.Size = 88_000_007;
allItems.Add(quietItem);
index.Invalidate();
Raise("ItemAdded", new ItemChangeEventArgs { Item = quietItem });
var quietReads = chapterReads;
quietPlugin.UpdateConfiguration(new Jellyfin.Plugin.DogEar.Configuration.PluginConfiguration { SkipBackSeconds = 18 });
Thread.Sleep(500);
var quietBySave = chapterReads - quietReads;
var quietFlushed = await quietWatcher.FlushAsync();
await quietWatcher.StopAsync(default);
Release(quietWatcher, quietState);
allItems.Remove(quietItem);
index.Invalidate();
BackToSharedPlugin(quietPlugin);
Check("settings: an ordinary save doesn't process a book queued meanwhile before its quiet period; the flush does",
    quietBySave == 0 && quietFlushed == 1, $"{quietBySave} {quietFlushed}");

// Held at start with a pending migration, then read again as broken: the migration runs with no library change and no
// request (the hold's end), and only the lookups stay held.
var brokenEndItem = Ab($"{Root}/Held Author/Broken End Book/broken-end.m4b", 30, mixed: false, name: "Broken End Book");
brokenEndItem.Size = 88_000_005;
var brokenEndListener = new User("broken-end-listener", "Default", "Default");
var brokenEndMigration = new M4bCombiner.PendingMigration { NewPath = brokenEndItem.Path, NewPaths = new() { brokenEndItem.Path }, OldBookId = Guid.NewGuid(), OldFileIds = new() { Guid.NewGuid() } };
brokenEndMigration.Positions.Add(new M4bCombiner.PendingPosition { UserId = brokenEndListener.Id, Finished = true, LastActivityUtc = DateTime.UtcNow });
var brokenEndData = DataDirWith(("combine-pending.json", JsonSerializer.Serialize(new[] { brokenEndMigration })));
var brokenEndCombiner = LateCombiner(brokenEndData);
await brokenEndCombiner.StartAsync(default);
var brokenEndDir = SettingsDir(17);
var brokenEndHold = HoldSettings(SettingsAt(brokenEndDir));
var brokenEnd = SettingsPlugin(brokenEndDir);
allItems.Add(brokenEndItem);
index.Invalidate();
index.GetBooks(); // a rebuild while held: the migration waits
Thread.Sleep(300); // past the migrations the rebuild would start
var brokenEndWaited = store.Get(brokenEndListener.Id, brokenEndItem.Id) is null;
brokenEndHold.SetLength(0);
brokenEndHold.Write("<PluginConfiguration><SkipBackSeconds>"u8);
brokenEndHold.Dispose();
var brokenEndRan = Soon(() => store.Get(brokenEndListener.Id, brokenEndItem.Id) is { F: true }, 5000);
Check("settings: held at start with a pending migration, then broken: the migration runs at the hold's end, and only the lookups stay held",
    brokenEndWaited && brokenEndRan && !Jellyfin.Plugin.DogEar.Storage.DataHold.Held && Jellyfin.Plugin.DogEar.Storage.DataHold.LookupsHeld, $"{brokenEndWaited} {brokenEndRan}");
BackToSharedPlugin(brokenEnd);
await brokenEndCombiner.StopAsync(default);
Release(brokenEndCombiner);
allItems.Remove(brokenEndItem);
index.Invalidate();

// ---------- a pending migration from an older record, its bookmarks without ids (review round 1): applied whole, the
// listener's bookmark carried over, not stopped part way by two recorded bookmarks sharing the empty id.
var noIdDir = Directory.CreateTempSubdirectory("abp-noid").FullName;
var noIdFile = Path.Combine(noIdDir, "No Id.m4b");
File.WriteAllBytes(noIdFile, new byte[10]);
var noIdItem = new AudioBook { Id = Guid.NewGuid(), Path = noIdFile, Name = "No Id", RunTimeTicks = TimeSpan.FromMinutes(10).Ticks };
var noIdListener = Guid.NewGuid();
var noIdOld = Guid.NewGuid();
var noIdMigration = new M4bCombiner.PendingMigration { NewPath = noIdFile, NewPaths = new() { noIdFile }, OldBookId = noIdOld, OldFileIds = new() { Guid.NewGuid() } };
noIdMigration.Positions.Add(new M4bCombiner.PendingPosition { UserId = noIdListener, BookPositionTicks = TimeSpan.FromMinutes(2).Ticks, LastActivityUtc = DateTime.UtcNow });
noIdMigration.Bookmarks.Add(new M4bCombiner.PendingBookmark { UserId = noIdListener, BookPositionTicks = TimeSpan.FromMinutes(1).Ticks, Note = "one" });
noIdMigration.Bookmarks.Add(new M4bCombiner.PendingBookmark { UserId = noIdListener, BookPositionTicks = TimeSpan.FromMinutes(3).Ticks, Note = "two" });
store.AddBookmark(noIdListener, noIdOld, 0, TimeSpan.FromMinutes(5).Ticks, "one"); // since moved: the record's place is kept
var noIdOther = Guid.NewGuid(); // not in the record: a bookmark added since, kept (review round 3)
store.AddBookmark(noIdOther, noIdOld, 0, TimeSpan.FromMinutes(4).Ticks, "other's");
store.SaveSettings(noIdListener, noIdOld, 1.4, null, null, null);
var noIdCombiner = LateCombiner(DataDirWith(("combine-pending.json", JsonSerializer.Serialize(new[] { noIdMigration }))));
await noIdCombiner.StartAsync(default);
var noIdApplied = 0;
try
{
    noIdApplied = await noIdCombiner.ApplyPendingAsync(new[] { OneFileBook(noIdItem, noIdDir, "No Id") });
}
catch (ArgumentException)
{
    noIdApplied = -1;
}

await noIdCombiner.StopAsync(default);
Release(noIdCombiner);
var noIdMarks = store.GetBookmarks(noIdListener, noIdItem.Id).OrderBy(b => b.PositionTicks).ToList();
var noIdOthers = store.GetBookmarks(noIdOther, noIdItem.Id);
Check("migration: an older record (no ids, no file starts) moves its recorded bookmarks as then, every one at its recorded place with an id of its own; a listener it doesn't name keeps theirs; speed carried over",
    noIdApplied == 1 && noIdMarks is [{ Note: "one" } noIdOne, { Note: "two" } noIdTwo] && noIdOne.PositionTicks == TimeSpan.FromMinutes(1).Ticks
    && noIdTwo.PositionTicks == TimeSpan.FromMinutes(3).Ticks && noIdOne.Id.Length > 0 && noIdTwo.Id.Length > 0 && noIdOne.Id != noIdTwo.Id
    && noIdOthers is [{ Note: "other's" } noIdOthersMark] && noIdOthersMark.PositionTicks == TimeSpan.FromMinutes(4).Ticks
    && store.GetBookmarks(noIdOther, noIdOld).Count == 0 && store.GetSettings(noIdListener, noIdItem.Id).Book.Speed == 1.4,
    $"{noIdApplied} {string.Join(",", noIdMarks.Select(b => $"{b.Note}@{b.PositionTicks}#{b.Id}"))} {noIdOthers.Count} {store.GetSettings(noIdListener, noIdItem.Id).Book.Speed}");

// ---------- a migration that fails part way (an edit whose chapter titles don't fit its files): logged, not thrown, and
// kept on file; the next rebuild finishes it, and a place heard on since stays (dogear-bug-server-review-low, finding
// 2).
var halfwayDir = Directory.CreateTempSubdirectory("abp-partway").FullName;
var halfwayFile = Path.Combine(halfwayDir, "Part Way.m4b");
File.WriteAllBytes(halfwayFile, new byte[10]);
var halfwayItem = new AudioBook { Id = Guid.NewGuid(), Path = halfwayFile, Name = "Part Way", RunTimeTicks = TimeSpan.FromMinutes(10).Ticks, DateLastRefreshed = readByJellyfin };
var halfwayBook = OneFileBook(halfwayItem, halfwayDir, "Part Way");
var halfwayListener = Guid.NewGuid();
var halfwayOld = Guid.NewGuid();
var halfwayOldKeys = new List<FileKey?> { new FileKey(77, "Part Way.mp3") };
var halfwayMigration = new M4bCombiner.PendingMigration { NewPath = halfwayFile, NewPaths = new() { halfwayFile }, OldBookId = halfwayOld, OldFileIds = new() { Guid.NewGuid() }, OldKeys = halfwayOldKeys };
halfwayMigration.Positions.Add(new M4bCombiner.PendingPosition { UserId = halfwayListener, BookPositionTicks = TimeSpan.FromMinutes(2).Ticks, LastActivityUtc = DateTime.UtcNow.AddMinutes(-5) });
halfwayMigration.Favorites.Add(user.Id);
store.SaveSettings(halfwayListener, halfwayOld, 1.4, null, null, null);
listening.Add(halfwayListener, halfwayOld, DateTime.UtcNow.AddMinutes(-7), DateTime.UtcNow.AddMinutes(-5));
BookOverride HalfwayEdit(int file) => new() { Chapters = new ChapterEdit { Files = halfwayOldKeys.ToList(), Titles = new() { [file] = "Renamed" } } };
overrides.Update(halfwayBook.Key, _ => HalfwayEdit(7));
var halfwayData = DataDirWith(("combine-pending.json", JsonSerializer.Serialize(new[] { halfwayMigration })));
var halfwayCombiner = LateCombiner(halfwayData);
await halfwayCombiner.StartAsync(default);
async Task<int> ApplyHalfway()
{
    try { return await halfwayCombiner.ApplyPendingAsync(new[] { halfwayBook }); }
    catch (ArgumentOutOfRangeException) { return -1; }
}

long? HalfwayPlaceOnDisk() => ReadOnce<Dictionary<Guid, UserProgress>>(paths, "progress.json")?.GetValueOrDefault(halfwayListener)?.Items.GetValueOrDefault(halfwayItem.Id)?.P;
var halfwayFirst = await ApplyHalfway();
var halfwayKept = ReadOnce<List<M4bCombiner.PendingMigration>>(PathsAt(halfwayData), "combine-pending.json")?.Any(p => p.OldBookId == halfwayOld) == true;
var halfwayMoved = store.Get(halfwayListener, halfwayItem.Id)?.P;
var halfwayOnDisk = HalfwayPlaceOnDisk();
var halfwayHistory = File.ReadAllText(DataFile(tmp, "listening.json")).Contains(halfwayBook.Id.ToString(), StringComparison.Ordinal);
store.Set(halfwayListener, halfwayItem.Id, TimeSpan.FromMinutes(6).Ticks, false); // heard on in the new file
var halfwayFavorite = userData.GetValueOrDefault((user.Id, halfwayItem.Id)) is { IsFavorite: true };
SetFavorite(user, halfwayItem, false); // and no favourite any more
overrides.Update(halfwayBook.Key, _ => HalfwayEdit(0));
var historyBlock = DataFile(tmp, "listening.json.tmp"); // the history can't be saved: the record goes all the same
Directory.CreateDirectory(historyBlock);
listening.Add(halfwayListener, halfwayBook.Id, DateTime.UtcNow.AddMinutes(-4), DateTime.UtcNow.AddMinutes(-3));
var halfwaySecond = await ApplyHalfway();
Directory.Delete(historyBlock);
var halfwayGone = !File.Exists(DataFile(halfwayData, "combine-pending.json"));
await halfwayCombiner.StopAsync(default);
Release(halfwayCombiner);
Check("migration: one that fails part way isn't thrown away: kept on file, finished at the next rebuild, a place heard on and a favourite taken off since kept",
    halfwayFirst == 0 && halfwayKept && halfwayMoved == TimeSpan.FromMinutes(2).Ticks && halfwayOnDisk == halfwayMoved && halfwayHistory && halfwaySecond == 1 && halfwayGone
    && store.Get(halfwayListener, halfwayItem.Id)?.P == TimeSpan.FromMinutes(6).Ticks && store.GetSettings(halfwayListener, halfwayItem.Id).Book.Speed == 1.4
    && halfwayFavorite && userData.GetValueOrDefault((user.Id, halfwayItem.Id)) is { IsFavorite: false },
    $"{halfwayFirst} {halfwayKept} {halfwayMoved} {halfwayOnDisk} {halfwayHistory} {halfwaySecond} {halfwayGone} {store.Get(halfwayListener, halfwayItem.Id)?.P}");
overrides.Update(halfwayBook.Key, _ => new BookOverride());

// ---------- the same in a book that kept its id (each file converted), whose old file started a minute into it: a
// bookmark is moved once, whatever a later run does. And when the index is read again, for RenameTracker to put a
// book's edit on a new item (a cover's download can take long), what has moved is off the record on file: a server
// stopped then doesn't move it again.
var keptIdMigration = new M4bCombiner.PendingMigration { NewPath = halfwayFile, NewPaths = new() { halfwayFile }, OldBookId = halfwayBook.Id, OldFileIds = new() { Guid.NewGuid() }, OldKeys = halfwayOldKeys, OldStarts = new() { TimeSpan.FromMinutes(1).Ticks } };
store.AddBookmark(halfwayListener, halfwayBook.Id, 0, TimeSpan.FromMinutes(3).Ticks, "kept id");
overrides.Update(halfwayBook.Key, _ => HalfwayEdit(7));
var keptIdData = DataDirWith(("combine-pending.json", JsonSerializer.Serialize(new[] { keptIdMigration })));
halfwayCombiner = LateCombiner(keptIdData);
await halfwayCombiner.StartAsync(default);
var keptIdFirst = await ApplyHalfway();
var keptIdOnce = store.GetBookmarks(halfwayListener, halfwayBook.Id);
var keptIdLater = Guid.NewGuid(); // a first bookmark of theirs, in the new file
store.AddBookmark(keptIdLater, halfwayBook.Id, 0, TimeSpan.FromMinutes(5).Ticks, "added since");
Inside<List<M4bCombiner.PendingMigration>>(halfwayCombiner, "_pending")[0].Positions.Add(new M4bCombiner.PendingPosition { UserId = halfwayListener, BookPositionTicks = TimeSpan.FromMinutes(7).Ticks, LastActivityUtc = DateTime.UtcNow });
overrides.Update(halfwayBook.Key, _ => { var edit = HalfwayEdit(0); edit.HasItemEdits = true; return edit; });
var keptIdRead = new TaskCompletionSource<(int OnFile, long? Place, bool Owed)>(TaskCreationOptions.RunContinuationsAsynchronously);
EventHandler keptIdRebuilt = (_, _) => keptIdRead.TrySetResult((ReadOnce<List<M4bCombiner.PendingMigration>>(PathsAt(keptIdData), "combine-pending.json")?.Count ?? 0, // no file: none left
    HalfwayPlaceOnDisk(), overrides.Get(halfwayBook.Key)?.PutBackSince is not null));
index.Rebuilt += keptIdRebuilt;
var keptIdDone = await ApplyHalfway();
var keptIdSeen = await Task.WhenAny(keptIdRead.Task, Task.Delay(TimeSpan.FromSeconds(10))) == keptIdRead.Task ? await keptIdRead.Task : default;
index.Rebuilt -= keptIdRebuilt;
await halfwayCombiner.StopAsync(default);
Release(halfwayCombiner);
var keptIdTwice = store.GetBookmarks(halfwayListener, halfwayBook.Id);
Check("migration: one that fails part way in a book that kept its id moves each bookmark once, and none added since",
    keptIdFirst == 0 && keptIdDone == 1 && keptIdOnce is [{ } keptIdMark] && keptIdMark.PositionTicks == TimeSpan.FromMinutes(4).Ticks
    && keptIdTwice is [{ } keptIdSame] && keptIdSame.PositionTicks == TimeSpan.FromMinutes(4).Ticks
    && store.GetBookmarks(keptIdLater, halfwayBook.Id) is [{ } keptIdNew] && keptIdNew.PositionTicks == TimeSpan.FromMinutes(5).Ticks,
    $"{keptIdFirst} {keptIdDone} {store.GetBookmarks(keptIdLater, halfwayBook.Id).FirstOrDefault()?.PositionTicks} {string.Join(",", keptIdOnce.Select(b => b.PositionTicks))} {string.Join(",", keptIdTwice.Select(b => b.PositionTicks))}");
Check("migration: as the index is read once the book's edit has followed it, the places moved are on disk and off the record on file, and nothing is owed to an item that stayed",
    keptIdSeen is (0, { } keptIdPlace, false) && keptIdPlace == TimeSpan.FromMinutes(7).Ticks, $"{keptIdSeen}");
overrides.Update(halfwayBook.Key, _ => new BookOverride());

// ---------- a pending combine from an older record (ids, no old file starts): a bookmark added since can't be placed in
// the one new file, so it is dropped as that version did, not put at a guessed place (review round 4).
var oldCombineDir = Directory.CreateTempSubdirectory("abp-oldcombine").FullName;
var oldCombineFile = Path.Combine(oldCombineDir, "Old Combine.m4b");
File.WriteAllBytes(oldCombineFile, new byte[10]);
var oldCombineItem = new AudioBook { Id = Guid.NewGuid(), Path = oldCombineFile, Name = "Old Combine", RunTimeTicks = TimeSpan.FromMinutes(30).Ticks };
var oldCombineListener = Guid.NewGuid();
var oldCombineOld = Guid.NewGuid();
var oldCombineKept = store.AddBookmark(oldCombineListener, oldCombineOld, 1, TimeSpan.FromMinutes(1).Ticks, "recorded")!;
store.AddBookmark(oldCombineListener, oldCombineOld, 2, TimeSpan.FromMinutes(2).Ticks, "added since");
store.AddBookmark(oldCombineListener, oldCombineOld, 0, TimeSpan.FromMinutes(5).Ticks, "added since in the first file"); // its start is 0 (round 5)
var oldCombineMigration = new M4bCombiner.PendingMigration
{
    NewPath = oldCombineFile, NewPaths = new() { oldCombineFile }, OldBookId = oldCombineOld, OldFileIds = new() { Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid() }
};
oldCombineMigration.Bookmarks.Add(new M4bCombiner.PendingBookmark
{
    UserId = oldCombineListener, Id = oldCombineKept.Id, BookPositionTicks = TimeSpan.FromMinutes(11).Ticks, Note = "recorded", CreatedUtc = oldCombineKept.CreatedUtc
});
var oldCombiner = LateCombiner(DataDirWith(("combine-pending.json", JsonSerializer.Serialize(new[] { oldCombineMigration }))));
await oldCombiner.StartAsync(default);
var oldCombineApplied = await oldCombiner.ApplyPendingAsync(new[] { OneFileBook(oldCombineItem, oldCombineDir, "Old Combine") });
await oldCombiner.StopAsync(default);
Release(oldCombiner);
var oldCombineMarks = store.GetBookmarks(oldCombineListener, oldCombineItem.Id);
Check("migration: an older combine record without the old files' starts keeps the recorded bookmark at its place, one added since in the first file at its own, and drops one added in another, not at a guess",
    oldCombineApplied == 1 && oldCombineMarks.OrderBy(b => b.PositionTicks).ToList() is [{ Note: "added since in the first file" } oldCombineFirst, { Note: "recorded" } oldCombineMark]
    && oldCombineFirst.PositionTicks == TimeSpan.FromMinutes(5).Ticks && oldCombineMark.PositionTicks == TimeSpan.FromMinutes(11).Ticks,
    $"{oldCombineApplied} {string.Join(",", oldCombineMarks.Select(b => $"{b.Note}@{b.FileIndex}:{b.PositionTicks}"))}");

// A disposed instance (a Restart's old one) reads nothing again and applies nothing.
var disposedSettingsDir = SettingsDir(17);
var disposedSettingsHold = HoldSettings(SettingsAt(disposedSettingsDir));
var disposedSettings = SettingsPlugin(disposedSettingsDir);
(disposedSettings as IDisposable)?.Dispose();
disposedSettingsHold.Dispose();
Thread.Sleep(600);
var disposedApplied = disposedSettings.Configuration.SkipBackSeconds == 17 || !disposedSettings.SettingsUnread;
BackToSharedPlugin(disposedSettings);
Check("settings: a disposed instance reads nothing again and applies nothing", disposedSettings is IDisposable && !disposedApplied, disposedApplied.ToString());
// ---------- the settings' save (gaps 5 and 6)
// Broken settings, no copy: a save of the wrong type throws and leaves them unread.
var wrongTypeDir = SettingsDir(null);
File.WriteAllText(SettingsAt(wrongTypeDir), "<PluginConfiguration><SkipBackSeconds>");
var wrongType = SettingsPlugin(wrongTypeDir);
Exception? wrongTypeError = null;
try
{
    wrongType.UpdateConfiguration(new MediaBrowser.Model.Plugins.BasePluginConfiguration());
}
catch (Exception ex)
{
    wrongTypeError = ex;
}

var wrongTypeStillUnread = wrongType.SettingsUnread;
BackToSharedPlugin(wrongType);
Check("settings: a save of the wrong type throws and leaves broken settings unread",
    wrongTypeError is InvalidCastException && wrongTypeStillUnread && File.ReadAllText(SettingsAt(wrongTypeDir)) == "<PluginConfiguration><SkipBackSeconds>", wrongTypeError?.GetType().Name);

// A ConfigurationChanged handler that saves from another thread finishes (it waited on the save lock it was raised under).
var handlerSavesDir = SettingsDir(17);
var handlerSaves = SettingsPlugin(handlerSavesDir);
bool? handlerSaved = null;
handlerSaves.ConfigurationChanged += (_, _) => handlerSaved = Task.Run(() => handlerSaves.SaveConfiguration()).Wait(2000);
handlerSaves.UpdateConfiguration(new Jellyfin.Plugin.DogEar.Configuration.PluginConfiguration { SkipBackSeconds = 21 });
BackToSharedPlugin(handlerSaves);
Check("settings: a ConfigurationChanged handler that saves from another thread finishes", handlerSaved == true, handlerSaved?.ToString());

// ---------- no pass after an uninstall, and its removal reads the settings again (gap 4)
void Uninstall(LibraryIntegration integration) =>
    typeof(LibraryIntegration).GetMethod("OnUninstalling", BindingFlags.Instance | BindingFlags.NonPublic)!.Invoke(integration, new object?[] { null, EventArgs.Empty });

// A pass waiting on the gate while the uninstall's removal runs, and one after it, do nothing.
var goneHome = new User("gone-home", "Default", "Default");
var goneNew = new User("gone-new", "Default", "Default");
var goneConfigs = new Dictionary<Guid, UserConfiguration>
{
    [goneHome.Id] = new UserConfiguration { LatestItemsExcludes = new[] { libId } },
    [goneNew.Id] = new UserConfiguration { LatestItemsExcludes = new[] { libId } },
};
var gonePasses = 0;
User[] GonePass()
{
    Interlocked.Increment(ref gonePasses);
    return new[] { goneHome, goneNew };
}

using var goneBlock = new ManualResetEventSlim(false);
using var goneInside = new ManualResetEventSlim(false);
var goneUsers = Fake<IUserManager>.Create((m, a) => m.Name switch
{
    "GetUsers" => GonePass(),
    "GetUserDto" => new MediaBrowser.Model.Dto.UserDto { Configuration = goneConfigs[((User)a![0]!).Id] },
    "UpdateConfigurationAsync" => Task.Run(() =>
    {
        goneInside.Set();
        goneBlock.Wait();
        lock (goneConfigs)
        {
            goneConfigs[(Guid)a![0]!] = (UserConfiguration)a[1]!;
        }
    }),
    _ => Common(m, a)
});
var goneIntegration = new LibraryIntegration(goneUsers, index, NullLogger<LibraryIntegration>.Instance);
dogEarPlugin.SaveExcludedForUsers(Excluded(goneHome, goneNew));
var goneRemoval = Task.Run(() => Uninstall(goneIntegration));
goneInside.Wait(5000); // the removal holds the gate, writing the first user's settings
var goneWaiting = goneIntegration.ApplyAsync(); // waits on the gate
goneBlock.Set();
await goneRemoval;
await goneWaiting;
await goneIntegration.ApplyAsync(); // a library's change, after the uninstall
Check("uninstall: its removal takes out every user's exclusion; a pass that waited on the gate meanwhile, and one after it, do nothing",
    gonePasses == 1 && goneConfigs.Values.All(c => c.LatestItemsExcludes.Length == 0) && dogEarPlugin.Configuration.ExcludedForUsers.Length == 0,
    $"{gonePasses} {string.Join(",", goneConfigs.Values.Select(c => c.LatestItemsExcludes.Length))}");

// Settings held at start and let go before the uninstall, not read again yet: the removal reads the file once more and
// takes out the exclusions it records. Still held: it logs the error, takes out none, and the uninstall goes on.
byte[] RecordedSettings(Guid userId)
{
    using var bytes = new MemoryStream();
    new System.Xml.Serialization.XmlSerializer(typeof(Jellyfin.Plugin.DogEar.Configuration.PluginConfiguration)).Serialize(bytes, new Jellyfin.Plugin.DogEar.Configuration.PluginConfiguration
    {
        HideNativeRecentlyAdded = true,
        ExcludedForUsers = new[] { new Jellyfin.Plugin.DogEar.Configuration.UserExclusions { UserId = userId, LibraryIds = new[] { libId } } }
    });
    return bytes.ToArray();
}

SetStatic(PluginType, "ReadAgainFirst", TimeSpan.FromSeconds(30));
foreach (var stillHeld in new[] { false, true })
{
    var recorded = new User(stillHeld ? "recorded-held" : "recorded", "Default", "Default");
    var recordedConfig = new UserConfiguration { LatestItemsExcludes = new[] { libId } };
    var recordedUsers = Fake<IUserManager>.Create((m, a) => m.Name switch
    {
        "GetUsers" => new[] { recorded },
        "GetUserDto" => new MediaBrowser.Model.Dto.UserDto { Configuration = recordedConfig },
        "UpdateConfigurationAsync" => Record(() => recordedConfig = (UserConfiguration)a![1]!),
        _ => Common(m, a)
    });
    var recordedDir = SettingsDir(null);
    File.WriteAllBytes(SettingsAt(recordedDir), RecordedSettings(recorded.Id));
    var recordedHold = HoldSettings(SettingsAt(recordedDir));
    var recordedPlugin = SettingsPlugin(recordedDir);
    if (!stillHeld)
    {
        recordedHold.Dispose();
    }

    var recordedLines = new List<string>();
    var recordedIntegration = new LibraryIntegration(recordedUsers, index, new Lines<LibraryIntegration>(recordedLines));
    Exception? recordedError = null;
    try
    {
        Uninstall(recordedIntegration);
    }
    catch (Exception ex)
    {
        recordedError = ex;
    }

    recordedHold.Dispose();
    var takenOut = !recordedConfig.LatestItemsExcludes.Contains(libId);
    var fileKept = File.ReadAllBytes(SettingsAt(recordedDir)).SequenceEqual(RecordedSettings(recorded.Id));
    BackToSharedPlugin(recordedPlugin);
    Check(stillHeld
            ? "uninstall: settings still held: the removal logs that the exclusions stay, takes none out, and the uninstall goes on"
            : "uninstall: settings let go but not read again yet: the removal reads them once more and takes out the exclusions they record",
        recordedError is null && fileKept && (stillHeld
            ? !takenOut && recordedLines.Any(l => l.StartsWith("Error: DogEar can't read its settings, which record", StringComparison.Ordinal))
                && !recordedLines.Any(l => l.Contains("removed its Recently Added exclusions", StringComparison.Ordinal))
            : takenOut),
        $"{recordedError?.Message} {takenOut} {fileKept} {string.Join(" | ", recordedLines)}");
}

SetStatic(PluginType, "ReadAgainFirst", TimeSpan.FromMilliseconds(100));

SetStatic(PluginType, "ReadAgainFirst", TimeSpan.FromSeconds(2));
SetStatic(PluginType, "ReadAgainEvery", TimeSpan.FromSeconds(30));

// ---------- reads from Jellyfin: a library list or a user's libraries that can't be read are a failure, not "none" (R4)
var listLines = new List<string>();
var listSvc = new BookService(index, store, userDataMgr, chapterMgr, sessions, library, images, providers, covers, overrides, watch, listening, new Lines<BookService>(listLines));
var listBooks = new BooksController(listSvc, users, library, displayPrefsMgr, news, NullLogger<BooksController>.Instance) { ControllerContext = controller.ControllerContext };
var listClient = new ClientController(listSvc, users) { ControllerContext = controller.ControllerContext };
var listTools = new ToolsController(listSvc, new LibraryHealth(index, chapterMgr, NullLogger<LibraryHealth>.Instance), newsLookup, news, combiner, users) { ControllerContext = controller.ControllerContext };
int Listed(object? result) => result is Microsoft.AspNetCore.Mvc.ActionResult<IEnumerable<BookSummaryDto>> { Value: { } list } ? list.Count()
    : (result as Microsoft.AspNetCore.Mvc.ActionResult<IEnumerable<BookSummaryDto>>)?.Result is Microsoft.AspNetCore.Mvc.OkObjectResult { Value: IEnumerable<BookSummaryDto> ok } ? ok.Count() : -1;

// The library list fails after an Invalidate: the books stay listed from the last build, no exclusion is taken out, and
// the player's settings answer 503.
var listedBefore = index.GetBooks().Count;
var listUser = new User("list-user", "Default", "Default");
var listUserConfig = new UserConfiguration { LatestItemsExcludes = new[] { libId } };
var listUsers = Fake<IUserManager>.Create((m, a) => m.Name switch
{
    "GetUsers" => new[] { listUser },
    "GetUserDto" => new MediaBrowser.Model.Dto.UserDto { Configuration = listUserConfig },
    "UpdateConfigurationAsync" => Record(() => listUserConfig = (UserConfiguration)a![1]!),
    _ => Common(m, a)
});
var listIntegration = new LibraryIntegration(listUsers, index, NullLogger<LibraryIntegration>.Instance);
failVirtualFolders = true;
index.Invalidate();
var listedDuring = index.GetBooks().Count;
dogEarPlugin.SaveExcludedForUsers(Excluded(listUser));
await listIntegration.ApplyAsync();
var listClientDuring = listClient.GetClientConfig();
failVirtualFolders = false;
await listIntegration.StopAsync(default);
index.Invalidate();
Check("library list: a failed read after an Invalidate keeps the books listed, takes no exclusion out, and the player's settings answer 503",
    listedBefore > 0 && listedDuring == listedBefore && listUserConfig.LatestItemsExcludes.Contains(libId) && OnRecord(listUser) && Code(listClientDuring) == 503,
    $"{listedBefore} {listedDuring} {string.Join(",", listUserConfig.LatestItemsExcludes)} {OnRecord(listUser)} {Code(listClientDuring)}");
dogEarPlugin.SaveExcludedForUsers(Array.Empty<Jellyfin.Plugin.DogEar.Configuration.UserExclusions>());

// Whole-plugin review before 0.10.0.0: a settings save (Invalidate) while the list is being read: the list read from
// the settings before it isn't kept for the next minute. Found, it was, and the next read used it.
var racyIndex = new BookIndex(library, overrides, NullLogger<BookIndex>.Instance);
onListRead = racyIndex.Invalidate;
racyIndex.IsManagedPath($"{Root}/Someone/Book/b.m4b");
listReads = 0;
racyIndex.IsManagedPath($"{Root}/Someone/Book/b.m4b");
racyIndex.Dispose();
Check("library list: one read across an Invalidate isn't kept: the next read reads it again", listReads == 1, listReads.ToString());

// The user's libraries can't be read: a book, a book list and a series' missing books answer 503, not 404 or empty.
var listBook = index.GetBooks().First(b => svc.CanAccess(b, user) && !string.IsNullOrEmpty(b.Series));
TestRoot.Failing.Add(user.Id);
var rootFailBook = listBooks.GetBook(listBook.Id);
var rootFailList = listBooks.GetBooks(null, null, null, null, null);
var rootFailMissing = await listTools.GetMissingAsync(listBook.Series!, listBook.Author, default);
TestRoot.Failing.Remove(user.Id);
Check("user's libraries: when they can't be read, a book, a book list and a series' missing books answer 503",
    Code(rootFailBook) == 503 && Code(rootFailList) == 503 && Code(rootFailMissing) == 503 && MessageOf(rootFailBook) == "DogEar couldn't read Jellyfin's libraries just now; try again in a minute",
    $"{Code(rootFailBook)} {Code(rootFailList)} {Code(rootFailMissing)}");

// One book's visibility check fails: its request and Locate's check of it answer 503; a list leaves it out, with a Warning.
var checkFails = new FailingVisibility { Id = Guid.NewGuid(), Path = $"{Root}/Check Author/Check Book/check.m4b", RunTimeTicks = TimeSpan.FromMinutes(20).Ticks, Name = "Check Book", Size = 88_000_006 };
allItems.Add(checkFails);
index.Invalidate();
var listedWithIt = Listed(listBooks.GetBooks(null, null, null, null, null));
FailingVisibility.Failing.Add(checkFails.Id);
listLines.Clear();
var checkFailsBook = listBooks.GetBook(checkFails.Id);
var checkFailsLocate = listBooks.Locate(checkFails.Id);
var listedWithout = Listed(listBooks.GetBooks(null, null, null, null, null));
FailingVisibility.Failing.Remove(checkFails.Id);
allItems.Remove(checkFails);
index.Invalidate();
Check("visibility: a book whose check fails answers 503, and so does Locate; a list leaves it out with a Warning",
    Code(checkFailsBook) == 503 && Code(checkFailsLocate) == 503 && listedWithout == listedWithIt - 1 && listLines.Any(l => l.StartsWith("Warning: DogEar couldn't check whether", StringComparison.Ordinal)),
    $"{Code(checkFailsBook)} {Code(checkFailsLocate)} {listedWithIt} {listedWithout} {string.Join(" | ", listLines)}");

// A book hidden from the user (library access, parental rating): Locate names nothing of it from the index, neither for
// the book nor for the series and author folders above it, where an edit's names would otherwise show
// (dogear-bug-locate-ignores-access). Seen first, while the book is visible: the edit's names are what the folders
// answer.
var hiddenBook = new FailingVisibility { Id = Guid.NewGuid(), Path = $"{Root}/Hidden Author/Hidden Saga/Hidden Title/hidden.m4b", RunTimeTicks = TimeSpan.FromMinutes(20).Ticks, Name = "Hidden Title", Size = 88_000_007 };
var hiddenSeries = new Folder { Id = Guid.NewGuid(), Path = $"{Root}/Hidden Author/Hidden Saga", Name = "Hidden Saga" };
var hiddenAuthor = new Folder { Id = Guid.NewGuid(), Path = $"{Root}/Hidden Author", Name = "Hidden Author" };
allItems.Add(hiddenBook);
folders.AddRange(new[] { hiddenSeries, hiddenAuthor });
index.Invalidate();
var hiddenKey = index.GetBooks().First(b => b.Id == hiddenBook.Id).Key;
overrides.Set(hiddenKey, new BookOverride { Series = "Secret Series", Author = "Secret Name" });
index.Invalidate();
LocateDto? Located(Guid id) => (listBooks.Locate(id).Result as Microsoft.AspNetCore.Mvc.OkObjectResult)?.Value as LocateDto;
var seenSeries = Located(hiddenSeries.Id);
var seenAuthor = Located(hiddenAuthor.Id);
FailingVisibility.Hidden.Add(hiddenBook.Id);
var hiddenBookCode = Code(listBooks.Locate(hiddenBook.Id));
var hiddenSeriesDto = Located(hiddenSeries.Id);
var hiddenAuthorDto = Located(hiddenAuthor.Id);
FailingVisibility.Hidden.Remove(hiddenBook.Id);
// A hidden book of several files is a folder itself: 404 too, not the names of its path.
var hiddenMulti = new HidableFolder { Id = Guid.NewGuid(), Path = $"{Root}/Hidden Author/Hidden Parts", Name = "Hidden Parts" };
var hiddenParts = Enumerable.Range(1, 2).Select(n => { var x = Ab($"{hiddenMulti.Path}/0{n}.mp3", 20, name: "Part " + n); x.Size = 88_000_010 + n; return x; }).ToList();
folders.Add(hiddenMulti);
allItems.AddRange(hiddenParts);
index.Invalidate();
var multiSeen = Code(listBooks.Locate(hiddenMulti.Id));
FailingVisibility.Hidden.Add(hiddenMulti.Id);
var multiHidden = (Code(listBooks.GetBook(hiddenMulti.Id)), Code(listBooks.Locate(hiddenMulti.Id)));
// A book the user may see in a folder under it: the folder is a series to them, by its own name.
var besideHidden = Ab($"{hiddenMulti.Path}/Seen Title/seen.m4b", 20, mixed: false, name: "Seen Title");
besideHidden.Size = 88_000_020;
allItems.Add(besideHidden);
index.Invalidate();
var multiAbove = Located(hiddenMulti.Id);
allItems.Remove(besideHidden);
FailingVisibility.Hidden.Remove(hiddenMulti.Id);
folders.Remove(hiddenMulti);
hiddenParts.ForEach(x => allItems.Remove(x));
Check("visibility: a hidden book's folder with a book the user may see under it: their series, not a 404", multiAbove is { BookId: null, Series: "Hidden Parts", Author: "Hidden Author" }, $"{multiAbove?.BookId} {multiAbove?.Series}/{multiAbove?.Author}");
Check("visibility: Locate answers 404 for a hidden book of several files too", multiSeen == 200 && multiHidden == (404, 404), $"{multiSeen} {multiHidden}");
overrides.Set(hiddenKey, new BookOverride()); // an empty edit is removed
allItems.Remove(hiddenBook);
folders.Remove(hiddenSeries);
folders.Remove(hiddenAuthor);
index.Invalidate();
Check("visibility: Locate names nothing from the index of a book hidden from the user: the book is 404, its folders answer their own names",
    seenSeries is { Series: "Secret Series", Author: "Secret Name" } && seenAuthor is { Author: "Secret Name" } && hiddenBookCode == 404
        && hiddenSeriesDto is { Series: "Hidden Saga", Author: "Hidden Author", BookId: null } && hiddenAuthorDto is { Author: "Hidden Author", Series: null },
    $"{seenSeries?.Series}/{seenSeries?.Author} {seenAuthor?.Author} {hiddenBookCode} {hiddenSeriesDto?.Series}/{hiddenSeriesDto?.Author} {hiddenAuthorDto?.Author}");

// The library list fails with none read before: the provider answers nothing, the path of a book added counts as
// managed, a book and a book list answer 503 while no build has worked, and Recently Added's pass is tried again.
SetStatic("Jellyfin.Plugin.DogEar.Library.LibraryIntegration", "RetryAfter", TimeSpan.FromMilliseconds(300));
var listReadAgainAfter = BookIndex.ListReadAgainAfter;
BookIndex.ListReadAgainAfter = TimeSpan.FromSeconds(1); // the checks within the window below have a second (final round)
var neverIndex = new BookIndex(library, overrides, NullLogger<BookIndex>.Instance);
var neverSvc = new BookService(neverIndex, store, userDataMgr, chapterMgr, sessions, library, images, providers, covers, overrides, watch, listening, NullLogger<BookService>.Instance);
var neverBooks = new BooksController(neverSvc, users, library, displayPrefsMgr, news, NullLogger<BooksController>.Instance) { ControllerContext = controller.ControllerContext };
var neverUser = new User("never-user", "Default", "Default");
var neverUserConfig = new UserConfiguration { LatestItemsExcludes = new[] { libId } };
dogEarPlugin.SaveExcludedForUsers(Excluded(neverUser));
var neverUsers = Fake<IUserManager>.Create((m, a) => m.Name switch
{
    "GetUsers" => new[] { neverUser },
    "GetUserDto" => new MediaBrowser.Model.Dto.UserDto { Configuration = neverUserConfig },
    "UpdateConfigurationAsync" => Record(() => neverUserConfig = (UserConfiguration)a![1]!),
    _ => Common(m, a)
});
var neverIntegration = new LibraryIntegration(neverUsers, neverIndex, NullLogger<LibraryIntegration>.Instance);
failVirtualFolders = true;
var neverLookups = holdCounter.Count;
var neverProvider = new AudioBookProvider(holdMeta, neverIndex, covers, scanState, NullLogger<AudioBookProvider>.Instance);
var neverMeta = await neverProvider.GetMetadata(new SongInfo { Path = phm.Path, Name = phm.Name }, default);
var neverManaged = neverIndex.IsManagedPath($"{Root}/Someone/New Book/new.m4b");
var neverBook = neverBooks.GetBook(phm.Id);
var neverList = neverBooks.GetBooks(null, null, null, null, null);
await neverIntegration.ApplyAsync();
var neverWhileFailing = neverUserConfig.LatestItemsExcludes.Length;
failVirtualFolders = false;
var neverRetried = Soon(() => neverUserConfig.LatestItemsExcludes.Length == 0);
await neverIntegration.StopAsync(default);
neverIndex.Dispose();
SetStatic("Jellyfin.Plugin.DogEar.Library.LibraryIntegration", "RetryAfter", TimeSpan.FromSeconds(60));
Check("library list: unreadable with none read before: no lookup, paths count as managed, a book and a list answer 503, and Recently Added's pass runs again once it reads",
    !neverMeta.HasMetadata && holdCounter.Count == neverLookups && neverManaged && Code(neverBook) == 503 && Code(neverList) == 503 && neverWhileFailing == 1 && neverRetried,
    $"{neverMeta.HasMetadata} {holdCounter.Count - neverLookups} {neverManaged} {Code(neverBook)} {Code(neverList)} {neverWhileFailing} {neverRetried}");

// The list reads again within MinRebuildInterval of a first build that failed: until a build works a book and a list
// answer 503, not "not a book" or empty from the empty index; once the interval has passed, the next read builds it
// (review rounds 1 and 2).
var lateIndex = new BookIndex(library, overrides, NullLogger<BookIndex>.Instance);
var lateBooks = new BooksController(new BookService(lateIndex, store, userDataMgr, chapterMgr, sessions, library, images, providers, covers, overrides, watch, listening, NullLogger<BookService>.Instance),
    users, library, displayPrefsMgr, news, NullLogger<BooksController>.Instance) { ControllerContext = controller.ControllerContext };
var lateId = index.GetBooks().First(b => svc.CanAccess(b, user)).Id;
failVirtualFolders = true;
var lateWhileFailing = Code(lateBooks.GetBook(lateId));
failVirtualFolders = false;
var lateWithin = (Code(lateBooks.GetBook(lateId)), Code(lateBooks.GetBooks(null, null, null, null, null)));
var lateLocate = Code(lateBooks.Locate(lateId));
bool lateHealthRefused;
try
{
    new LibraryHealth(lateIndex, chapterMgr, NullLogger<LibraryHealth>.Instance).Check();
    lateHealthRefused = false;
}
catch (LibrariesUnreadableException)
{
    lateHealthRefused = true;
}

var lateInterval = BookIndex.MinRebuildInterval;
BookIndex.MinRebuildInterval = TimeSpan.FromMilliseconds(50);
BookIndex.ListReadAgainAfter = TimeSpan.FromMilliseconds(50); // from here on: the reads again come after a short window
Thread.Sleep(100);
var lateOnceRead = Code(lateBooks.GetBook(lateId));
var lateListed = Listed(lateBooks.GetBooks(null, null, null, null, null));
BookIndex.MinRebuildInterval = lateInterval;
lateIndex.Dispose();
Check("library list: read again right after a first build failed: 503 until a build works (a book, the list, Locate; Library health refuses), not 404, empty or 'fine'; then the books",
    lateWhileFailing == 503 && lateWithin == (503, 503) && lateLocate == 503 && lateHealthRefused && lateOnceRead == 200 && lateListed > 0,
    $"{lateWhileFailing} {lateWithin} {lateLocate} {lateHealthRefused} {lateOnceRead} {lateListed}");

// A book added while the index can't be built (the library list never read) waits for a flush that can find it, rather
// than being dropped by the first (final review round).
var unbuiltIndex = new BookIndex(library, overrides, NullLogger<BookIndex>.Instance);
var unbuiltState = new ScanState(PathsAt(DataDirWith()), NullLogger<ScanState>.Instance);
var unbuiltWatcher = new NewBookWatcher(library, unbuiltIndex, new BookProcessor(holdMeta, overrides, chapterMgr, unbuiltState, NullLogger<BookProcessor>.Instance), NullLogger<NewBookWatcher>.Instance);
await unbuiltWatcher.StartAsync(default);
failVirtualFolders = true;
var unbuiltItem = Ab($"{Root}/Held Author/Unbuilt Book/unbuilt.m4b", 30, mixed: false, name: "Unbuilt Book");
unbuiltItem.Size = 88_000_006;
allItems.Add(unbuiltItem);
Raise("ItemAdded", new ItemChangeEventArgs { Item = unbuiltItem });
var unbuiltWhileFailing = await unbuiltWatcher.FlushAsync();
failVirtualFolders = false;
var unbuiltReads = chapterReads;
var unbuiltOnceRead = await unbuiltWatcher.FlushAsync();
await unbuiltWatcher.StopAsync(default);
Release(unbuiltWatcher, unbuiltState, unbuiltIndex);
allItems.Remove(unbuiltItem);
index.Invalidate();
Check("new books: one added while the library list can't be read is processed once it can, not dropped",
    unbuiltWhileFailing == 0 && unbuiltOnceRead == 1 && chapterReads > unbuiltReads, $"{unbuiltWhileFailing} {unbuiltOnceRead} {chapterReads - unbuiltReads}");

// A playback report for a book within MinRebuildInterval of a first build that failed, the list readable again: once
// ListReadAgainAfter has passed the book is found, not taken as "not a book" by the empty index
// (dogear-bug-playback-before-first-index). While the list still can't be read, it is a miss.
var firstIndex = new BookIndex(library, overrides, NullLogger<BookIndex>.Instance);
var firstBook = index.GetBooks().First();
failVirtualFolders = true;
var firstWhileFailing = firstIndex.FindByAnyId(firstBook.Files[0].Id);
failVirtualFolders = false;
Thread.Sleep(100); // ListReadAgainAfter is 50 ms here, MinRebuildInterval 5 s
var firstManaged = firstIndex.IsManagedPath(firstBook.Files[0].Path); // a library event reads the list first (review round 1)
var firstOnceRead = firstIndex.FindByAnyId(firstBook.Files[0].Id);
firstIndex.Dispose();
Check("index never built: a file's book is found once the library list reads again and ListReadAgainAfter has passed, within MinRebuildInterval, a library event having read the list first; a miss while it can't",
    firstWhileFailing is null && firstManaged && firstOnceRead?.Id == firstBook.Id, $"{firstWhileFailing?.Id} {firstManaged} {firstOnceRead?.Id} {firstBook.Id}");

// The list reads but the first build fails for another reason: misses within MinRebuildInterval don't force a build
// each (a walk of the library per playback report).
var brokenIndex = new BookIndex(library, overrides, NullLogger<BookIndex>.Instance);
failItemList = true;
var brokenListsBefore = audioItemLists;
var brokenFound = Enumerable.Range(0, 5).Count(i =>
{
    Thread.Sleep(60); // past ListReadAgainAfter (50 ms here) each time: the list reads, so it isn't what fails (fix round 1)
    return brokenIndex.FindByAnyId(firstBook.Files[0].Id) is not null;
});
var brokenBuilds = audioItemLists - brokenListsBefore;
failItemList = false;
brokenIndex.Dispose();
Check("index never built: a build that fails with the list read is tried again after MinRebuildInterval, not on every miss",
    brokenFound == 0 && brokenBuilds == 1, $"{brokenFound} {brokenBuilds}");

// A first build whose list read blocks, then fails: the retry waits for the list's own window, counted from the
// failure, rather than failing at once on the standing failure and putting the next try off again (fix round 1).
BookIndex.ListReadAgainAfter = TimeSpan.FromSeconds(1);
var stallIndex = new BookIndex(library, overrides, NullLogger<BookIndex>.Instance);
failVirtualFolders = true;
listFailAfterMs = 300;
var stallStart = DateTime.UtcNow;
var stallWhileFailing = stallIndex.FindByAnyId(firstBook.Files[0].Id); // attempt at 0, failure at 300 ms or later
listFailAfterMs = 0;
failVirtualFolders = false;
Thread.Sleep(Math.Max(0, 500 - (int)(DateTime.UtcNow - stallStart).TotalMilliseconds));
var stallInWindow = stallIndex.FindByAnyId(firstBook.Files[0].Id); // 500 ms: the failure (window 1 s) still stands
Thread.Sleep(Math.Max(0, 1800 - (int)(DateTime.UtcNow - stallStart).TotalMilliseconds));
var stallAfter = stallIndex.FindByAnyId(firstBook.Files[0].Id); // 1.8 s: past the failure's window
stallIndex.Dispose();
BookIndex.ListReadAgainAfter = TimeSpan.FromMilliseconds(50);
Check("index never built: a stalled list read that fails is tried again once its window from the failure has passed",
    stallWhileFailing is null && stallInWindow is null && stallAfter?.Id == firstBook.Id, $"{stallWhileFailing?.Id} {stallInWindow?.Id} {stallAfter?.Id}");

// A stalled list read that fails after an Invalidate doesn't undo it: the read right after the Invalidate still reads
// the list (final round).
var raceIndex = new BookIndex(library, overrides, NullLogger<BookIndex>.Instance);
failVirtualFolders = true;
listFailAfterMs = 400;
var raceStalled = Task.Run(() => raceIndex.IsManagedPath($"{Root}/Someone/Book/a.m4b")); // fails at about 400 ms
Thread.Sleep(150);
listFailAfterMs = 0;
failVirtualFolders = false;
raceIndex.Invalidate();
await raceStalled;
var raceRead = raceIndex.TryGetLibraries(out var raceLibs);
raceIndex.Dispose();
Check("library list: a stalled read that fails after an Invalidate doesn't keep the next read from reading",
    raceRead && raceLibs.Count == 1, $"{raceRead} {raceLibs.Count}");

// A flush whose first lookup misses in the index never built, the list reading again during the second: the books
// missed in the index never built wait for the next flush rather than being dropped (review round 1: a first build that
// works partway through the loop made the index current, and the first miss was dropped).
var partIndex = new BookIndex(library, overrides, NullLogger<BookIndex>.Instance);
var partState = new ScanState(PathsAt(DataDirWith()), NullLogger<ScanState>.Instance);
var partWatcher = new NewBookWatcher(library, partIndex, new BookProcessor(holdMeta, overrides, chapterMgr, partState, NullLogger<BookProcessor>.Instance), NullLogger<NewBookWatcher>.Instance);
await partWatcher.StartAsync(default);
var partItems = new[] { "Part One", "Part Two" }.Select((name, i) =>
{
    var item = Ab($"{Root}/Part Author/{name}/part{i}.m4b", 30, mixed: false, name: name);
    item.Size = 88_000_010 + i;
    return item;
}).ToList();
allItems.AddRange(partItems);
failVirtualFolders = true;
foreach (var item in partItems)
{
    Raise("ItemAdded", new ItemChangeEventArgs { Item = item });
}

var partLookups = 0;
onItemRead = _ =>
{
    if (++partLookups == 2)
    {
        failVirtualFolders = false; // the second id's lookup: the list reads again
        Thread.Sleep(100);
    }
};
var partFirst = await partWatcher.FlushAsync();
onItemRead = null;
var partSecond = await partWatcher.FlushAsync();
await partWatcher.StopAsync(default);
Release(partWatcher, partState, partIndex);
allItems.RemoveAll(i => partItems.Contains(i));
index.Invalidate();
Check("new books: a flush during which the list reads again processes, then or at the next flush, every book it missed",
    partFirst + partSecond == 2, $"{partFirst} {partSecond}");

// The library list fails with none read before: a library scan's events and repeated requests read it once in the
// window, not once each (dogear-bug-library-list-failure-cached); a read after the window, and one after an Invalidate,
// read it again.
BookIndex.ListReadAgainAfter = listReadAgainAfter;
var failIndex = new BookIndex(library, overrides, NullLogger<BookIndex>.Instance);
failVirtualFolders = true;
failedListReads = 0;
var failManaged = Enumerable.Range(0, 50).All(i => failIndex.IsManagedPath($"{Root}/Someone/Book {i}/a.m4b"));
var failLibs = Enumerable.Range(0, 5).Count(i => failIndex.TryGetLibraries(out _));
var failFound = Enumerable.Range(0, 20).Count(i => failIndex.FindByAnyId(Guid.NewGuid()) is not null); // playback reports (review round 1)
var failReadsInWindow = failedListReads;
failIndex.Invalidate();
failIndex.TryGetLibraries(out _);
var failReadsAfterInvalidate = failedListReads;
failVirtualFolders = false;
failIndex.Dispose();
Check("library list: unreadable with none read before: 75 events, requests and playback lookups in the window read it once; an Invalidate reads it again",
    failManaged && failLibs == 0 && failFound == 0 && failReadsInWindow == 1 && failReadsAfterInvalidate == 2, $"{failManaged} {failLibs} {failFound} {failReadsInWindow} {failReadsAfterInvalidate}");

// ---------- favourites that can't be read: none kept, read again later; saves during a read show (R4)
const string WatchStateType = "Jellyfin.Plugin.DogEar.Playback.WatchState";
SetStatic(WatchStateType, "FavoritesRetry", TimeSpan.FromMilliseconds(500));
var favLines = new List<string>();
var favWatch = new WatchState(userDataMgr, library, store, index, new Lines<WatchState>(favLines));
var favFailUser = new User("fav-fail", "Default", "Default");
var favOtherUser = new User("fav-other", "Default", "Default");
favoriteIds.Clear();
favoriteIds.Add(phm.Id);
var favCallsBefore = itemIdsCalls;
duringItemIds = () => { }; // the first read fails
var favDuringSpell = new[] { favWatch.IsFavorite(favFailUser, phm.Id), favWatch.IsFavorite(favFailUser, ch[0].Id), favWatch.IsFavorite(favFailUser, phm.Id), favWatch.IsFavorite(favOtherUser, phm.Id) };
var favSpellCalls = itemIdsCalls - favCallsBefore;
var favSpellWarnings = favLines.Count(l => l.StartsWith("Warning: DogEar couldn't read the favourites", StringComparison.Ordinal));
Thread.Sleep(600);
var favAfterSpell = favWatch.IsFavorite(favFailUser, phm.Id);
Check("favourites: a failed read keeps no set; within the retry interval a list makes one query and one warning, another user none; after it they read",
    favDuringSpell.All(f => !f) && favSpellCalls == 1 && favSpellWarnings == 1 && favAfterSpell, $"{string.Join(",", favDuringSpell)} {favSpellCalls} {favSpellWarnings} {favAfterSpell}");

// A favourite saved while the first read runs, before its query returns or after, shows.
var favDuring = new User("fav-during", "Default", "Default");
favoriteIds.Clear();
whileItemIds = () => Raise("UserDataSaved", Favourite(favDuring, true));
var favSavedDuringQuery = favWatch.IsFavorite(favDuring, phm.Id);
var favAfter = new User("fav-after", "Default", "Default");
SetStatic(WatchStateType, "AfterFavoritesQuery", new Action<Guid>(id =>
{
    if (id == favAfter.Id)
    {
        Raise("UserDataSaved", Favourite(favAfter, true));
    }
}));
var favSavedAfterQuery = favWatch.IsFavorite(favAfter, phm.Id);
SetStatic(WatchStateType, "AfterFavoritesQuery", null);
SetStatic(WatchStateType, "FavoritesRetry", TimeSpan.FromSeconds(30));
favWatch.Dispose();
Check("favourites: one saved while the first read runs shows, before its query returns or after", favSavedDuringQuery && favSavedAfterQuery, $"{favSavedDuringQuery} {favSavedAfterQuery}");

// ---------- the settings page's status, for admins: what DogEar can't read just now (R4)
// The endpoint is new: reached by reflection, so this file builds without it.
var statusMethod = typeof(ToolsController).GetMethod("GetDataStatus");
var statusAdminsOnly = statusMethod?.GetCustomAttributes(typeof(Microsoft.AspNetCore.Authorization.AuthorizeAttribute), false)
    .OfType<Microsoft.AspNetCore.Authorization.AuthorizeAttribute>().Any(a => a.Policy == MediaBrowser.Common.Api.Policies.RequiresElevation) == true;
JsonElement? Status()
{
    var answer = statusMethod?.Invoke(holdTools, null);
    return answer?.GetType().GetProperty("Value")?.GetValue(answer) is { } body ? JsonSerializer.SerializeToElement(body) : null;
}

string[] Unread(JsonElement? status) =>
    status is { } s ? s.GetProperty("UnreadFiles").EnumerateArray().Select(f => f.GetString()!).ToArray() : Array.Empty<string>(); // ! as the list holds paths

var statusSettingsDir = SettingsDir(17);
var statusSettingsHold = HoldSettings(SettingsAt(statusSettingsDir));
var statusPlugin = SettingsPlugin(statusSettingsDir);
var statusData = Holding("progress.json");
var statusHeld = Status();
var statusHeldRight = statusHeld is { } heldNow && heldNow.GetProperty("Settings").GetString() == "unavailable" && heldNow.GetProperty("SettingsPath").GetString() == SettingsAt(statusSettingsDir)
    && Unread(heldNow).Contains(Path.Combine(statusData.Dir, "Audiobooks", "progress.json"));
statusSettingsHold.Dispose();
var statusSettingsRead = Soon(() => !statusPlugin.SettingsUnread);
var statusAfterSettings = Status();
LetGo(statusData);
var statusAllRead = Status();
BackToSharedPlugin(statusPlugin);
var statusBrokenDir = SettingsDir(null);
File.WriteAllText(SettingsAt(statusBrokenDir), "<PluginConfiguration><SkipBack");
var statusBrokenPlugin = SettingsPlugin(statusBrokenDir);
var statusBroken = Status();
BackToSharedPlugin(statusBrokenPlugin);
Check("settings page's status: admins only; names the settings file that can't be read for now and a data file that can't, then read; broken settings",
    statusAdminsOnly && statusHeldRight && statusSettingsRead && statusAfterSettings?.GetProperty("Settings").GetString() == "read" && Unread(statusAfterSettings).Length == 1
    && statusAllRead?.GetProperty("Settings").GetString() == "read" && Unread(statusAllRead).Length == 0 && statusBroken?.GetProperty("Settings").GetString() == "broken",
    $"{statusAdminsOnly} {statusHeld} {statusSettingsRead} {statusAfterSettings} {statusAllRead} {statusBroken}");

// What lived for the rest of the run, after its last use (the shared fixtures, read at the start, live on).
Release(scanState, news, combiner, killedData, killedPending, slowState);
Arrivals.UnitTests(Check);
await SharedFolderTests.Run(Check);
await RenamedBookTests.Run(Check);
await LateStopTests.Run(Check);
LongIdTests.Run(Check);
LongIdTests.Devices(Check, svc, mist, user);
await StartUpTests.Run(Check);
await TwoCopies.Run(Check);

Console.WriteLine($"\n{pass} passed, {fail} failed");
return fail == 0 ? 0 : 1;

// An item as Jellyfin keeps it: Read makes a new object of a row, as Jellyfin deserializes one, and Write puts an
// object saved onto its row, every field of it, so each holds the lists it owns (images, ids, locks and the like) on
// its own.
public static class Stored
{
    private static readonly MethodInfo Clone = typeof(object).GetMethod("MemberwiseClone", BindingFlags.Instance | BindingFlags.NonPublic)!;

    public static BaseItem Read(BaseItem row)
    {
        var item = (BaseItem)Clone.Invoke(row, null)!;
        Write(row, item);
        return item;
    }

    public static void Write(BaseItem from, BaseItem to)
    {
        for (var type = from.GetType(); type != typeof(object); type = type.BaseType!)
        {
            foreach (var field in type.GetFields(BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly))
            {
                field.SetValue(to, Own(field.GetValue(from)));
            }
        }
    }

    private static object? Own(object? value) => value switch
    {
        ItemImageInfo[] images => images.Select(i => (ItemImageInfo)Clone.Invoke(i, null)!).ToArray(),
        Array array => array.Clone(),
        Dictionary<string, string> ids => new Dictionary<string, string>(ids, ids.Comparer),
        _ => value,
    };
}

public class CountingHandler : System.Net.Http.HttpMessageHandler
{
    public int Count;
    protected override Task<System.Net.Http.HttpResponseMessage> SendAsync(System.Net.Http.HttpRequestMessage request, CancellationToken cancellationToken)
    {
        Interlocked.Increment(ref Count);
        return Task.FromResult(new System.Net.Http.HttpResponseMessage(System.Net.HttpStatusCode.OK) { Content = new System.Net.Http.StringContent("{}") });
    }
}

public class RouteHandler : System.Net.Http.HttpMessageHandler
{
    private readonly Dictionary<string, string> _routes;
    public RouteHandler(Dictionary<string, string> routes) { _routes = routes; }
    public int Calls { get; private set; }
    protected override Task<System.Net.Http.HttpResponseMessage> SendAsync(System.Net.Http.HttpRequestMessage request, CancellationToken cancellationToken)
    {
        Calls++;
        var url = request.RequestUri!;
        return Task.FromResult((SeriesRecords.Of(url, asin => _routes.GetValueOrDefault(url.AbsolutePath + "/" + asin)) ?? _routes.GetValueOrDefault(url.AbsolutePath)) is { } body
            ? new System.Net.Http.HttpResponseMessage(System.Net.HttpStatusCode.OK) { Content = new System.Net.Http.StringContent(body) }
            : new System.Net.Http.HttpResponseMessage(System.Net.HttpStatusCode.NotFound));
    }
}

// Audible's answer to the series of several books asked for at once (?asins=...&response_groups=series), from each book's
// own answer (null: Audible doesn't know the book). Null for any other request, and when it knows none of them.
public static class SeriesRecords
{
    public static string? Of(Uri url, Func<string, string?> bookAnswer)
    {
        var query = System.Web.HttpUtility.ParseQueryString(url.Query);
        if (query["response_groups"] != "series" || query["asins"] is not { } asins)
        {
            return null;
        }

        if (asins.Trim(',', ' ').Length == 0)
        {
            return """{"products":[{"asin":"B0NEWEST01","series":[{"asin":"B0SAGA","sequence":"1","title":"In Death"}]}]}"""; // as Audible: its newest
        }

        var products = asins.Split(',').Select(bookAnswer).OfType<string>().Select(b => System.Text.Json.Nodes.JsonNode.Parse(b)!["product"]!.ToJsonString()).ToList();
        return products.Count == 0 ? null : "{\"products\":[" + string.Join(",", products) + "]}";
    }
}

// Answers each address with the status and body chosen from it.
public class AnswerHandler : System.Net.Http.HttpMessageHandler
{
    private readonly Func<Uri, (System.Net.HttpStatusCode Status, string Body)> _answer;
    private readonly string? _contentType;
    public AnswerHandler(Func<Uri, (System.Net.HttpStatusCode Status, string Body)> answer, string? contentType = null) { _answer = answer; _contentType = contentType; }
    protected override Task<System.Net.Http.HttpResponseMessage> SendAsync(System.Net.Http.HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var (status, body) = _answer(request.RequestUri!);
        var content = new System.Net.Http.StringContent(body);
        if (_contentType is not null)
        {
            content.Headers.ContentType = System.Net.Http.Headers.MediaTypeHeaderValue.Parse(_contentType);
        }

        return Task.FromResult(new System.Net.Http.HttpResponseMessage(status) { Content = content });
    }
}

// Answers each address with a status chosen from it (a body for 200s), counting the calls per host.
public class StatusHandler : System.Net.Http.HttpMessageHandler
{
    private readonly Func<Uri, System.Net.HttpStatusCode> _status;
    private readonly string _body;
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, int> _calls = new();
    public StatusHandler(Func<Uri, System.Net.HttpStatusCode> status, string body) { _status = status; _body = body; }
    public int Calls(string host) => _calls.TryGetValue(host, out var n) ? n : 0;
    protected override Task<System.Net.Http.HttpResponseMessage> SendAsync(System.Net.Http.HttpRequestMessage request, CancellationToken cancellationToken)
    {
        _calls.AddOrUpdate(request.RequestUri!.Host, 1, (_, n) => n + 1);
        var code = _status(request.RequestUri!);
        return Task.FromResult(new System.Net.Http.HttpResponseMessage(code) { Content = new System.Net.Http.StringContent(code == System.Net.HttpStatusCode.OK ? _body : string.Empty) });
    }
}

// Image hosts, as the server's IHttpClientFactory's clients reach them: Client makes one by name, with HttpClient's
// defaults; Jellyfin's default client also with the User-Agent and Accept Jellyfin gives it (Jellyfin.Server/Startup.cs:82-87, :101-107), so a request's
// own Accept is told from one added to the client's; the code that asked for it may set its own timeout or cap before
// it sends, as HttpClient allows. Every address answers a small JPEG, but: a request to Hanging is taken and never
// answered, so its client's timeout ends it (not waited out: the time it would wait, its client's Timeout as it sends,
// is recorded in TimedOut, and the request ends as HttpClient ends one past its Timeout, with a TaskCanceledException
// around a TimeoutException and the caller's token not cancelled); after Hold, a request waits for the gate it returns,
// or for its token, and Waiting is set once one does. Huge's images are a byte past the plugin's 16 MB cap on answers.
public sealed class ImageHosts
{
    public const string Huge = "huge.example.org";
    public List<string> Requested { get; } = new();
    public List<string> Accepts { get; } = new(); // what each request asked for, by its Accept
    public List<string> UserAgents { get; } = new(); // who each request said it was, by its User-Agent
    public List<string> Clients { get; } = new(); // the name of each request's client, as the factory was asked for it
    public List<(string Url, double Seconds)> TimedOut { get; } = new();
    public string? Hanging { get; set; }
    public string? Missing { get; set; } // answers 404
    public static readonly byte[] Jpeg = { 0xFF, 0xD8, 0xFF, 0xE0 };
    public byte[] Image { get; set; } = Jpeg; // what each address gives, as an image/jpeg
    public TaskCompletionSource? Gate { get; set; }
    public TaskCompletionSource Waiting { get; private set; } = new();
    public TaskCompletionSource Hold()
    {
        Waiting = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        return Gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    public System.Net.Http.HttpClient Client(string name)
    {
        var handler = new Handler(this, name);
        var client = handler.Client = new System.Net.Http.HttpClient(handler);
        if (name == MediaBrowser.Common.Net.NamedClient.Default)
        {
            var version = typeof(MediaBrowser.Common.Net.NamedClient).Assembly.GetName().Version!.ToString(3);
            client.DefaultRequestHeaders.UserAgent.Add(new System.Net.Http.Headers.ProductInfoHeaderValue("Jellyfin-Server", version));
            client.DefaultRequestHeaders.Accept.Add(new System.Net.Http.Headers.MediaTypeWithQualityHeaderValue("application/json", 1.0));
            client.DefaultRequestHeaders.Accept.Add(new System.Net.Http.Headers.MediaTypeWithQualityHeaderValue("application/xml", 0.9));
            client.DefaultRequestHeaders.Accept.Add(new System.Net.Http.Headers.MediaTypeWithQualityHeaderValue("*/*", 0.8));
        }

        return client;
    }

    private sealed class Handler(ImageHosts hosts, string name) : System.Net.Http.HttpMessageHandler
    {
        public System.Net.Http.HttpClient? Client { get; set; }

        protected override async Task<System.Net.Http.HttpResponseMessage> SendAsync(System.Net.Http.HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var url = request.RequestUri!.ToString();
            lock (hosts.Requested) { hosts.Requested.Add(url); hosts.Accepts.Add(request.Headers.Accept.ToString()); hosts.UserAgents.Add(request.Headers.UserAgent.ToString()); hosts.Clients.Add(name); }
            if (request.RequestUri.Host == hosts.Hanging)
            {
                var timeout = Client!.Timeout;
                lock (hosts.TimedOut) { hosts.TimedOut.Add((url, timeout.TotalSeconds)); }
                // What HttpClient throws past its Timeout (HttpClient.HandleFailure): thrown here, by the handler, it reaches
                // the caller as it is, as HttpClient passes on a cancellation it didn't cause.
                throw new TaskCanceledException($"The request was canceled due to the configured HttpClient.Timeout of {timeout.TotalSeconds} seconds elapsing.", new TimeoutException());
            }

            if (request.RequestUri.Host == hosts.Missing)
            {
                return new System.Net.Http.HttpResponseMessage(System.Net.HttpStatusCode.NotFound);
            }

            if (hosts.Gate is { } gate)
            {
                hosts.Waiting.TrySetResult();
                await gate.Task.WaitAsync(cancellationToken);
            }

            var image = request.RequestUri.Host == Huge ? new byte[(16 * 1024 * 1024) + 1] : hosts.Image;
            return new System.Net.Http.HttpResponseMessage(System.Net.HttpStatusCode.OK)
            {
                Content = new System.Net.Http.ByteArrayContent(image) { Headers = { ContentType = new("image/jpeg") } }
            };
        }
    }
}

public class NotFoundHandler : System.Net.Http.HttpMessageHandler
{
    protected override Task<System.Net.Http.HttpResponseMessage> SendAsync(System.Net.Http.HttpRequestMessage request, CancellationToken cancellationToken)
        => Task.FromResult(new System.Net.Http.HttpResponseMessage(System.Net.HttpStatusCode.NotFound));
}

// Jellyfin's rows of a library on the disk, as its scan keeps them (Folder.ValidateChildren, `AudioResolver.cs` v12.4 lines
// 170-184): a folder with one audio file is that file, listed in the folder above; one with several is a folder of them.
// A file that is there keeps its row; one that is gone loses its, and then a new one gets one, told as Jellyfin tells it.
public sealed class ListedRows
{
    private readonly Dictionary<string, BaseItem> _rows = new(StringComparer.Ordinal);
    private EventHandler<ItemChangeEventArgs>? _added, _removed;

    public Action? Between { get; set; } // runs once what is gone is out, and what is new not in yet
    public Func<Task>? Fails { get; set; } // runs in the place of a look DogEar asks for (after it, with Unmeasured)
    public bool Unmeasured { get; set; } // new files are listed without their length
    public Action<BaseItem>? Kept { get; init; } // told of each new row, whose saves then reach it

    public List<BaseItem> Of(bool folders) => _rows.Values.Where(r => r is Folder == folders).Select(Stored.Read).ToList();
    public BaseItem? At(string path) => _rows.TryGetValue(path, out var row) ? Stored.Read(row) : null;
    public BaseItem? WithId(Guid id) => _rows.Values.FirstOrDefault(r => r.Id == id);

    // Whether this is a listener of the library's events, coming or going.
    public bool Listens(string method, object?[]? args)
    {
        var handler = args is [EventHandler<ItemChangeEventArgs> h] ? h : null;
        switch (method)
        {
            case "add_ItemAdded": _added += handler; return true;
            case "remove_ItemAdded": _added -= handler; return true;
            case "add_ItemRemoved": _removed += handler; return true;
            case "remove_ItemRemoved": _removed -= handler; return true;
            default: return method.StartsWith("add_", StringComparison.Ordinal) || method.StartsWith("remove_", StringComparison.Ordinal);
        }
    }

    public void Look(string dir, bool recursive)
    {
        List(dir, () => new LookedAt(this) { Id = Guid.NewGuid(), Path = dir, Name = Path.GetFileName(dir) });
        var files = AudioIn(dir).Select(f => (File: f, Mixed: true)).ToList();
        var subs = new List<string>();
        foreach (var sub in Directory.GetDirectories(dir).Where(d => !Path.GetFileName(d).StartsWith('.')))
        {
            if (AudioIn(sub) is [var only]) { files.Add((only, false)); } else { subs.Add(sub); }
        }

        // What was listed in this folder and is in it no more goes, a folder with all that was in it.
        var here = files.Select(f => f.File).Concat(subs).ToHashSet(StringComparer.Ordinal);
        var gone = _rows.Where(r => r.Key != dir && !here.Contains(r.Key) && ParentOf(r.Value) == dir).Select(r => r.Key).ToList();
        foreach (var path in _rows.Keys.Where(k => gone.Any(g => k == g || k.StartsWith(g + "/", StringComparison.Ordinal))).ToList())
        {
            _rows.Remove(path, out var row);
            _removed?.Invoke(this, new ItemChangeEventArgs { Item = row! }); // ! : a key of the rows
        }

        if (gone.Count > 0) { Between?.Invoke(); }
        foreach (var (file, mixed) in files)
        {
            if (_rows.GetValueOrDefault(file) is AudioBook { IsInMixedFolder: var was } && was != mixed) { _rows.Remove(file); }
            List(file, () => new AudioBook
            {
                Id = Guid.NewGuid(), Path = file, Name = Path.GetFileNameWithoutExtension(file), IsInMixedFolder = mixed, Size = new FileInfo(file).Length,
                RunTimeTicks = Unmeasured ? null : LengthOf(file)
            });
        }

        foreach (var sub in subs)
        {
            if (recursive) { Look(sub, true); } else { List(sub, () => new LookedAt(this) { Id = Guid.NewGuid(), Path = sub, Name = Path.GetFileName(sub) }); }
        }
    }

    public void Measure()
    {
        Unmeasured = false;
        foreach (var file in _rows.Values.Where(r => r is AudioBook { RunTimeTicks: null })) { file.RunTimeTicks = LengthOf(file.Path); }
    }

    private static long LengthOf(string file) =>
        TimeSpan.FromSeconds(FfTools.ProbeAsync("ffprobe", file, default).GetAwaiter().GetResult()!.DurationSeconds).Ticks; // ! : the test made it

    private static string? ParentOf(BaseItem row) => Path.GetDirectoryName(row is AudioBook { IsInMixedFolder: false } ? Path.GetDirectoryName(row.Path) : row.Path);

    private static string[] AudioIn(string dir) => Directory.GetFiles(dir).Where(f => Path.GetExtension(f) is ".mp3" or ".m4a" or ".m4b").Order(StringComparer.Ordinal).ToArray();

    private void List(string path, Func<BaseItem> make)
    {
        if (!_rows.ContainsKey(path))
        {
            var row = _rows[path] = make();
            Kept?.Invoke(row);
            _added?.Invoke(this, new ItemChangeEventArgs { Item = Stored.Read(row) });
        }
    }

    private sealed class LookedAt(ListedRows rows) : Folder
    {
        protected override async Task ValidateChildrenInternal(IProgress<double> progress, bool recursive, bool refreshChildMetadata, bool allowRemoveRoot, MetadataRefreshOptions refreshOptions, IDirectoryService directoryService, CancellationToken cancellationToken)
        {
            if (rows.Fails is null || rows.Unmeasured) { rows.Look(Path, recursive); }
            if (rows.Fails is { } fails) { await fails(); }
        }
    }
}

public class TestRoot : Folder
{
    private readonly BaseItem _lib;
    public TestRoot(BaseItem lib) { _lib = lib; }
    // Users that can open no library.
    public static HashSet<Guid> NoAccess { get; } = new();
    // Users whose libraries can't be read (GetChildren throws).
    public static HashSet<Guid> Failing { get; } = new();
    // Counts the listings of a user's libraries that the test's own code makes from CountListings to StopCounting (the
    // count flows with that code, into the tasks it starts), so a save or timer from an earlier step that lists them
    // meanwhile doesn't count.
    private static readonly AsyncLocal<System.Runtime.CompilerServices.StrongBox<int>?> _listings = new();
    public static System.Runtime.CompilerServices.StrongBox<int> CountListings()
    {
        var listings = new System.Runtime.CompilerServices.StrongBox<int>();
        _listings.Value = listings;
        return listings;
    }

    public static void StopCounting() => _listings.Value = null;
    public override IReadOnlyList<BaseItem> GetChildren(User user, bool includeLinkedChildren, InternalItemsQuery query = null)
    {
        if (_listings.Value is { } listings)
        {
            Interlocked.Increment(ref listings.Value);
        }

        if (Failing.Contains(user.Id))
        {
            throw new InvalidOperationException("database is locked");
        }

        return NoAccess.Contains(user.Id) ? Array.Empty<BaseItem>() : new[] { _lib };
    }
}

// A logger that runs an action at each warning.
public sealed class Watch : ILogger
{
    private readonly Action _onWarning;

    public Watch(Action onWarning) => _onWarning = onWarning;

    public IDisposable? BeginScope<TState>(TState state)
        where TState : notnull => null;

    public bool IsEnabled(LogLevel logLevel) => true;

    public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
    {
        if (logLevel == LogLevel.Warning)
        {
            _onWarning();
        }
    }
}

// A stream that gives its bytes, then throws an I/O error (a read that fails part-way). Not seekable, as a file on a
// failing mount may be: an XmlReader then reads as it is made, and an empty head fails there, unwrapped.
public class FailingStream : MemoryStream
{
    public FailingStream(byte[] head)
        : base(head)
    {
    }

    public override bool CanSeek => false;

    public override int Read(byte[] buffer, int offset, int count) => Position < Length ? base.Read(buffer, offset, count) : throw new IOException("test: the read fails part-way");

    public override int Read(Span<byte> buffer) => Position < Length ? base.Read(buffer) : throw new IOException("test: the read fails part-way");
}

// An audiobook whose visibility check can be made to fail (Jellyfin's IsVisible throwing: a broken parental rating, say),
// or to say no.
// By id: the index holds copies of the items (Stored.Read).
public class FailingVisibility : AudioBook
{
    public static readonly HashSet<Guid> Failing = new();

    // Hidden from every user, as a parental rating over the user's limit would hide it.
    public static readonly HashSet<Guid> Hidden = new();

    public override bool IsVisible(User user, bool skipAllowedTagsCheck = false) =>
        Failing.Contains(Id) ? throw new InvalidOperationException("test: the visibility check fails") : !Hidden.Contains(Id) && base.IsVisible(user, skipAllowedTagsCheck);
}

// A folder hidden by the same list, as a hidden book of several files is.
public class HidableFolder : Folder
{
    public override bool IsVisible(User user, bool skipAllowedTagsCheck = false) => !FailingVisibility.Hidden.Contains(Id) && base.IsVisible(user, skipAllowedTagsCheck);
}
