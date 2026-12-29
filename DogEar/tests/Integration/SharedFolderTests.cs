// ---------------- Two libraries with a folder in common (dogear-bug-server-review-0-10-1-low, point 1)
// Jellyfin lists the folder's items, the same ones, in both, and lets a user who can open either see them
// (BaseItem.cs v12.4 lines 1574-1619). DogEar had each of its books twice, once per library.
using Jellyfin.Data.Enums;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Api;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Metadata;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Chapters;
using MediaBrowser.Controller.Drawing;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Audio;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Entities;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging.Abstractions;

static class SharedFolderTests
{
    // One library's folder is inside another's, an author's folder: Jellyfin lists the files in one of the two (BookIndex.Build).
    private static void NestedFolders(Action<string, bool, string?> check)
    {
        AudioBook Part(int n) => new() { Id = Guid.NewGuid(), Path = $"/media/An Author/A Title/0{n}.mp3", Name = $"0{n}", Size = 1_000 + n, RunTimeTicks = Minute, DateLastRefreshed = DateTime.UtcNow };
        var files = new List<BaseItem> { Part(1), Part(2) };
        var (outer, inner) = (Guid.NewGuid(), Guid.NewGuid());
        var data = Directory.CreateTempSubdirectory().FullName;
        var paths = Fake<IApplicationPaths>.Create((m, a) => m.Name == "get_PluginConfigurationsPath" ? data : Fakes.Nothing(m, a));
        foreach (var innerFirst in new[] { false, true })
        {
            VirtualFolderInfo[] libraries =
            [
                new() { Name = "outer", ItemId = outer.ToString("N"), CollectionType = CollectionTypeOptions.books, Locations = ["/media"] },
                new() { Name = "inner", ItemId = inner.ToString("N"), CollectionType = CollectionTypeOptions.books, Locations = ["/media/An Author"] }
            ];
            var library = Fake<ILibraryManager>.Create((m, a) => m.Name switch
            {
                "GetVirtualFolders" => (innerFirst ? Enumerable.Reverse(libraries) : libraries).ToList(),
                "GetItemList" when a is [InternalItemsQuery q] => q.IncludeItemTypes.Contains(BaseItemKind.AudioBook) && q.ParentId == outer ? files : new List<BaseItem>(),
                _ => Fakes.Nothing(m, a)
            });
            using var overrides = new BookOverrides(paths, NullLogger<BookOverrides>.Instance);
            using var index = new BookIndex(library, overrides, NullLogger<BookIndex>.Instance);
            var said = string.Join(" | ", index.GetBooks().Select(b => $"{b.Title} by {b.Author ?? "nobody"}, {b.Files.Count} files, {b.LibraryIds.Count}"));
            check($"nested folders: a book Jellyfin lists in the outer library is read from that one's folder, the inner one an author's folder {(innerFirst ? "and first" : "and last")}",
                said == "A Title by An Author, 2 files, 1", said);
        }

        Directory.Delete(data, true);
    }

    private static readonly long Minute = TimeSpan.FromMinutes(1).Ticks;

    // What the user may open, as Jellyfin's root folder lists it for them.
    private sealed class Views : UserRootFolder
    {
        public List<BaseItem> Open { get; } = new();

        public int Listings { get; set; }

        public override IReadOnlyList<BaseItem> GetChildren(User user, bool includeLinkedChildren, InternalItemsQuery query)
        {
            Listings++;
            return Open;
        }
    }

    public static async Task Run(Action<string, bool, string?> check)
    {
        NestedFolders(check);
        // "All" and "Kids" share /shared; "Own" has a folder to itself.
        var (shared, own) = (new Folder { Id = Guid.NewGuid(), Path = "/shared" }, new Folder { Id = Guid.NewGuid(), Path = "/own" });
        CollectionFolder Library(string name, Folder folder) => new() { Id = Guid.NewGuid(), Name = name, Path = "/config/root/default/" + name, PhysicalFolderIds = new[] { folder.Id } };
        var (all, kids, ownLibrary) = (Library("All", shared), Library("Kids", shared), Library("Own", own));
        var listed = new[] { (Item: all, Folder: shared), (Item: kids, Folder: shared), (Item: ownLibrary, Folder: own) };
        var files = new List<AudioBook>();
        var folders = new List<Folder>();

        // A book of two files, as Jellyfin has it: new items each time it is made.
        Folder Add(string folder, long size)
        {
            var made = new Folder { Id = Guid.NewGuid(), Path = folder, Name = Path.GetFileName(folder), DateLastRefreshed = DateTime.UtcNow };
            folders.Add(made);
            files.AddRange(new[] { 1, 2 }.Select(n => new AudioBook
            {
                Id = Guid.NewGuid(), Path = $"{folder}/0{n}.mp3", Name = "0" + n, RunTimeTicks = 30 * Minute, Size = size + n, IsInMixedFolder = true, DateLastRefreshed = DateTime.UtcNow
            }));
            return made;
        }

        Add("/shared/Sam/The Shared Book", 1_000_000);
        Add("/own/Olive/The Own Book", 2_000_000);
        var views = new Views();
        views.Open.AddRange(new[] { all, kids, ownLibrary });
        var library = Fake<ILibraryManager>.Create((m, a) => m.Name switch
        {
            "GetVirtualFolders" => listed.Select(l => new VirtualFolderInfo { Name = l.Item.Name, ItemId = l.Item.Id.ToString("N"), CollectionType = CollectionTypeOptions.books, Locations = new[] { l.Folder.Path } }).ToList(),
            "GetItemList" when a is [InternalItemsQuery q] => (q.IncludeItemTypes.Contains(BaseItemKind.Folder) ? folders.Cast<BaseItem>() : files)
                .Where(i => listed.Any(l => l.Item.Id == q.ParentId && i.Path.StartsWith(l.Folder.Path + "/", StringComparison.Ordinal))).ToList(),
            "GetItemById" or "RetrieveItem" when a is [Guid id] => files.Concat<BaseItem>(folders).Concat(listed.Select(l => l.Item)).FirstOrDefault(i => i.Id == id),
            "GetUserRootFolder" => views,
            "GetPeople" => new List<PersonInfo>(),
            "GetItemIds" => new List<Guid>(),
            _ => Fakes.Nothing(m, a)
        });
        var data = Directory.CreateTempSubdirectory().FullName;
        var paths = Fake<IApplicationPaths>.Create((m, a) => m.Name == "get_PluginConfigurationsPath" ? data : Fakes.Nothing(m, a));
        var user = new User("sharer", "Default", "Default");
        var users = Fake<IUserManager>.Create((m, a) => m.Name switch { "GetUserById" => user, "GetUsers" => new[] { user }, _ => Fakes.Nothing(m, a) });
        var watched = new Dictionary<Guid, UserItemData>();
        var userData = Fake<IUserDataManager>.Create((m, a) => m.Name == "GetUserData" && a is [_, BaseItem i]
            ? watched.TryGetValue(i.Id, out var d) ? d : watched[i.Id] = new UserItemData { Key = i.Id.ToString() }
            : Fakes.Nothing(m, a));
        using var overrides = new BookOverrides(paths, NullLogger<BookOverrides>.Instance);
        using var store = new ProgressStore(paths, NullLogger<ProgressStore>.Instance);
        using var listening = new ListeningLog(paths, NullLogger<ListeningLog>.Instance);
        using var index = new BookIndex(library, overrides, NullLogger<BookIndex>.Instance);
        var providers = Fake<IProviderManager>.Create(Fakes.Nothing);
        var http = Fake<System.Net.Http.IHttpClientFactory>.Create(Fakes.Nothing);
        var books = new BookService(
            index, store, userData, Fake<IChapterManager>.Create((m, a) => m.Name == "GetChapters" ? Array.Empty<ChapterInfo>() : Fakes.Nothing(m, a)), Fake<ISessionManager>.Create(Fakes.Nothing), library,
            Fake<IImageProcessor>.Create(Fakes.Nothing), providers, new CoverDownloader(http, providers), overrides, new WatchState(userData, library, store, index, NullLogger<WatchState>.Instance), listening, NullLogger<BookService>.Instance);
        using var news = new NewInSeries(new SeriesLookup(new AudibleSource(http, NullLogger<AudibleSource>.Instance), books, NullLogger<SeriesLookup>.Instance), books, users, paths, NullLogger<NewInSeries>.Instance);
        var api = new BooksController(books, users, library, Fake<IDisplayPreferencesManager>.Create(Fakes.Nothing), news, NullLogger<BooksController>.Instance)
        {
            ControllerContext = Fakes.RequestOf(user.Id)
        };
        static T? Body<T>(ActionResult<T> answer) where T : class => (answer.Result as OkObjectResult)?.Value as T;
        string Under(Guid id) => listed.FirstOrDefault(l => l.Item.Id == id).Item?.Name ?? "none";
        string Cards(IEnumerable<BookSummaryDto>? cards) => string.Join(", ", (cards ?? []).Select(b => $"{b.Title} in {Under(b.LibraryId)}"));
        string List(Guid? of = null, string? series = null) => Cards(Body(api.GetBooks(of, null, series, null, null)));

        // ---------------- listed once, in each library
        const string Both = "The Own Book in Own, The Shared Book in All";
        check("shared folder: its book is listed once", List() == Both, List());
        check("shared folder: ...in each of the two libraries", List(all.Id) == "The Shared Book in All" && List(kids.Id) == "The Shared Book in Kids" && List(ownLibrary.Id) == "The Own Book in Own", $"{List(all.Id)} | {List(kids.Id)} | {List(ownLibrary.Id)}");
        check("shared folder: ...and once on the home page", Cards(Body(api.GetHome(null))?.RecentlyAdded.OrderBy(b => b.Title)) == Both, Cards(Body(api.GetHome(null))?.RecentlyAdded));

        // ---------------- a user who can open one of the two alone
        var book = index.GetBooks().First(b => b.Title == "The Shared Book");
        foreach (var (closed, open) in new[] { (all, kids), (kids, all) })
        {
            views.Open.Remove(closed);
            check($"shared folder: a user of \"{open.Name}\" alone sees its book there", List() == $"The Own Book in Own, The Shared Book in {open.Name}" && List(open.Id) == $"The Shared Book in {open.Name}", $"{List()} | {List(open.Id)}");
            check($"shared folder: ...and nothing of \"{closed.Name}\", which is closed to them", List(closed.Id).Length == 0, List(closed.Id));
            check("shared folder: ...opens it", Body(api.GetBook(book.Id))?.Book is { } page && page.Id == book.Id && page.LibraryId == open.Id, api.GetBook(book.Id).Result?.ToString());
            check("shared folder: ...and finds it from its item", Body(api.Locate(book.Files[1].Id)) is { } located && located.BookId == book.Id && located.LibraryId == open.Id, api.Locate(book.Files[1].Id).Result?.ToString());
            views.Open.Add(closed);
        }

        views.Listings = 0;
        List();
        check("shared folder: a list asks for the user's libraries once, not for each book", views.Listings == 1, views.Listings.ToString());
        views.Open.RemoveAll(l => l != ownLibrary);
        check("shared folder: a user of neither library doesn't see it", List() == "The Own Book in Own" && api.GetBook(book.Id).Result is NotFoundResult && books.GetVisibleBooks(user, kids.Id).ToList().Count == 0, List());
        views.Open.AddRange(new[] { all, kids });

        // ---------------- an edit of its series: a series' list goes by the library too
        await books.EditAsync(book, new EditRequest { Title = book.Title, Author = book.Author, Series = "Saga" }, default);
        check("shared folder: its series lists it in the second library too", List(kids.Id, "Saga") == "The Shared Book in Kids" && List(ownLibrary.Id, "Saga").Length == 0, $"{List(kids.Id, "Saga")} | {List(ownLibrary.Id, "Saga")}");

        views.Open.Remove(all);
        check("shared folder: ...and not in one closed to the user", List(all.Id, "Saga").Length == 0 && List(kids.Id, "Saga") == "The Shared Book in Kids", List(all.Id, "Saga"));
        views.Open.Insert(1, all);

        // ---------------- kept while Jellyfin lists new files for it
        var during = string.Empty;
        await index.KeepWhileAsync(index.GetBook(book.Id)!, () => // ! : listed above
        {
            index.Invalidate();
            during = $"{List(all.Id)} | {List(kids.Id)} | {List()}";
            return Task.CompletedTask;
        });
        check("shared folder: a book kept while its files change stays in both, once", during == "The Shared Book in All | The Shared Book in Kids | " + Both, during);

        // ---------------- its author's folder renamed: Jellyfin makes every item anew
        var tracker = new RenameTracker(index, books, store, overrides, library, users, userData, Fakes.ReadyHost(), NullLogger<RenameTracker>.Instance);
        foreach (var each in index.GetBooks())
        {
            books.SetPosition(each, user, 40 * Minute);
            store.AddBookmark(user.Id, each.Id, 1, 5 * Minute, "mine", each.KeyAt(1));
            store.SaveSettings(user.Id, each.Id, 1.5, null, null, each.KeyAt(0));
        }

        await tracker.MigrateAsync();
        files.Clear();
        folders.Clear();
        Add("/shared/Samuel/The Shared Book", 1_000_000);
        Add("/own/Olivia/The Own Book", 2_000_000);
        index.Invalidate();
        await tracker.MigrateAsync();
        foreach (var title in new[] { "The Own Book", "The Shared Book" })
        {
            var now = index.GetBooks().First(b => b.Title == title);
            var (place, marks, speed) = (books.GetResume(now, user).BookPositionTicks / Minute, store.GetBookmarks(user.Id, now.Id).Count, store.GetSettings(user.Id, now.Id).Book.Speed);
            check($"shared folder: \"{title}\" keeps its place, bookmark and speed when its author's folder is renamed", place == 40 && marks == 1 && speed == 1.5, $"{place} min, {marks} bookmarks, speed {speed}");
        }

        Directory.Delete(data, true);
    }
}
