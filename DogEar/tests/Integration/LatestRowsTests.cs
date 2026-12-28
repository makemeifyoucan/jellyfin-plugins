// ---------------- Jellyfin's Recently Added without the audiobook libraries (dogear-limit-recently-added-hides-listening)
// LatestRows in front of a stand-in for Jellyfin's IUserViewManager. That the plugin puts it there, and that a copy standing
// aside does nothing, is checked in TwoCopies.cs.
using Jellyfin.Data;
using Jellyfin.Data.Enums;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Database.Implementations.Enums;
using Jellyfin.Plugin.DogEar;
using Jellyfin.Plugin.DogEar.Configuration;
using Jellyfin.Plugin.DogEar.Library;
using MediaBrowser.Controller.Dto;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Movies;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Library;
using MediaBrowser.Model.Querying;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

static class LatestRowsTests
{
    // Jellyfin's, noting what each query for the latest items leaves out.
    public sealed class Jellyfins : IUserViewManager
    {
        public List<Guid[]> LeftOut { get; } = new();

        public bool Fails { get; set; }

        public Folder[] GetUserViews(UserViewQuery query) => [new Folder { Name = "a view" }];

        public UserView GetUserSubView(Guid parentId, CollectionType? type, string localizationKey, string sortName) => new() { Name = localizationKey };

        public List<Tuple<BaseItem, List<BaseItem>>> GetLatestItems(LatestItemsQuery request, DtoOptions options)
        {
            LeftOut.Add(request.User?.GetPreferenceValues<Guid>(PreferenceKind.LatestItemExcludes) ?? []);
            return Fails ? throw new InvalidOperationException("Jellyfin's own error") : [new(null!, [new Movie { Name = "newest" }])]; // ! : as Jellyfin's own for an item in no group
        }
    }

    public static void Run(Action<string, bool, string?> check, Plugin plugin, BookOverrides overrides)
    {
        var before = LibraryRenameTests.Page(plugin, _ => { });
        var (books, more, films) = (Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid());
        var failLists = false;
        VirtualFolderInfo Lib(Guid id, string name, CollectionTypeOptions type) => new() { Name = name, ItemId = id.ToString("N"), CollectionType = type, Locations = new[] { "/latest/" + name } };
        var library = Fake<ILibraryManager>.Create((m, a) => m.Name switch
        {
            "GetVirtualFolders" when failLists => throw new IOException("a library's options file can't be read"),
            "GetVirtualFolders" => new List<VirtualFolderInfo> { Lib(books, "Books", CollectionTypeOptions.books), Lib(more, "More", CollectionTypeOptions.books), Lib(films, "Films", CollectionTypeOptions.movies) },
            _ => Fakes.Nothing(m, a)
        });
        using var index = new BookIndex(library, overrides, NullLogger<BookIndex>.Instance);
        var jellyfins = new Jellyfins();

        // The server's, with this in front, however Jellyfin's is registered.
        IUserViewManager Served(Action<IServiceCollection> register)
        {
            var services = new ServiceCollection();
            services.AddSingleton(index);
            register(services);
            LatestRows.AddTo(services);
            return services.BuildServiceProvider().GetRequiredService<IUserViewManager>();
        }

        var served = Served(s => s.AddSingleton<IUserViewManager>(jellyfins));
        var user = new User("latest", "Default", "Default");
        var options = new DtoOptions();

        // What the row has, and what Jellyfin was asked to leave out for it: null when it wasn't asked.
        (int Items, Guid[]? LeftOut) Ask(Guid parent, params BaseItemKind[] kinds)
        {
            jellyfins.LeftOut.Clear();
            var items = served.GetLatestItems(new LatestItemsQuery { ParentId = parent, User = user, IncludeItemTypes = kinds, Limit = 20 }, options);
            return (items.Count, jellyfins.LeftOut.SingleOrDefault());
        }

        bool Same(Guid[]? ids, params Guid[] wanted) => ids is not null && ids.Order().SequenceEqual(wanted.Order());
        string Say((int Items, Guid[]? LeftOut) row) => $"{row.Items} {(row.LeftOut is null ? "not asked" : string.Join(",", row.LeftOut))}";
        Guid[] Own() => user.GetPreferenceValues<Guid>(PreferenceKind.LatestItemExcludes);
        void Save(Action<PluginConfiguration> change)
        {
            plugin.UpdateConfiguration(LibraryRenameTests.Page(plugin, change));
            index.Invalidate();
        }

        try
        {
            Save(c => { c.LibraryIds = Array.Empty<Guid>(); c.HideNativeRecentlyAdded = true; });
            var (ofBooks, ofMore, ofFilms) = (Ask(books), Ask(more), Ask(films));
            check("latest: nothing for an audiobook library, without asking Jellyfin for it", ofBooks == (0, null) && ofMore == (0, null), $"{Say(ofBooks)} {Say(ofMore)}");
            check("latest: another library's row is Jellyfin's own", ofFilms.Items == 1, Say(ofFilms));
            var gone = Ask(Guid.NewGuid());
            check("latest: a library that is gone (renamed with a home page open), which Jellyfin takes for every library together, brings no books",
                gone.Items == 1 && Same(gone.LeftOut, books, more), Say(gone));
            var all = Ask(Guid.Empty);
            check("latest: for every library together, Jellyfin's query leaves the audiobook libraries out, and the user's list is as it was",
                all.Items == 1 && Same(all.LeftOut, books, more) && Own().Length == 0, $"{Say(all)} {Own().Length}");
            user.SetPreference(PreferenceKind.LatestItemExcludes, new[] { films, books });
            var withOwn = Ask(Guid.Empty);
            check("latest: ... and what the user left out themselves, which stays on their list",
                Same(withOwn.LeftOut, books, more, films) && Own().SequenceEqual(new[] { films, books }), $"{Say(withOwn)} {string.Join(",", Own())}");
            jellyfins.Fails = true;
            string? error = null;
            try
            {
                Ask(Guid.Empty);
            }
            catch (InvalidOperationException ex)
            {
                error = ex.Message;
            }

            jellyfins.Fails = false;
            check("latest: an error of Jellyfin's comes through as it is, and the user's list is as it was",
                error == "Jellyfin's own error" && Own().SequenceEqual(new[] { films, books }), $"{error} {string.Join(",", Own())}");
            user.SetPreference(PreferenceKind.LatestItemExcludes, Array.Empty<Guid>());

            var (byName, allByName) = (Ask(books, BaseItemKind.AudioBook), Ask(Guid.Empty, BaseItemKind.AudioBook, BaseItemKind.Book));
            check("latest: an app that asks for audiobooks or ebooks by name, and nothing else, gets Jellyfin's own answer",
                byName.Items == 1 && allByName.Items == 1 && Same(allByName.LeftOut), $"{Say(byName)} {Say(allByName)}");
            var mixed = Ask(Guid.Empty, BaseItemKind.Movie, BaseItemKind.AudioBook);
            check("latest: one that asks for films too doesn't get books", Same(mixed.LeftOut, books, more), Say(mixed));
            var noUser = served.GetLatestItems(new LatestItemsQuery(), options);
            check("latest: a query with no user goes on as it came", noUser.Count == 1, noUser.Count.ToString());
            check("latest: Jellyfin's other answers go through",
                served.GetUserViews(new UserViewQuery { User = user }) is [{ Name: "a view" }] && served.GetUserSubView(books, null, "key", "sort").Name == "key", null);

            Save(c => c.LibraryIds = new[] { books });
            var (picked, unpicked, allPicked) = (Ask(books), Ask(more), Ask(Guid.Empty));
            check("latest: a Books library that isn't picked stays in", picked == (0, null) && unpicked.Items == 1 && Same(allPicked.LeftOut, books), $"{Say(picked)} {Say(unpicked)} {Say(allPicked)}");

            failLists = true;
            index.Invalidate();
            var (unread, allUnread) = (Ask(books), Ask(Guid.Empty));
            failLists = false;
            check("latest: Jellyfin's own answers while the library list can't be read", unread.Items == 1 && Same(allUnread.LeftOut), $"{Say(unread)} {Say(allUnread)}");

            Save(c => c.HideNativeRecentlyAdded = false);
            var (off, allOff) = (Ask(books), Ask(Guid.Empty));
            Save(c => c.HideNativeRecentlyAdded = true);
            var on = Ask(books);
            check("latest: the setting turned off gives Jellyfin's own answers at once, and turned on again leaves the books out",
                off.Items == 1 && Same(allOff.LeftOut) && on == (0, null), $"{Say(off)} {Say(allOff)} {Say(on)}");

            var others = new[] { Served(s => s.AddSingleton<IUserViewManager, Jellyfins>()), Served(s => s.AddSingleton<IUserViewManager>(_ => new Jellyfins())) };
            check("latest: the same however Jellyfin registers its own",
                others.All(o => o.GetLatestItems(new LatestItemsQuery { ParentId = books, User = user }, options).Count == 0 && o.GetLatestItems(new LatestItemsQuery { ParentId = films, User = user }, options).Count == 1), null);
            var none = new ServiceCollection();
            LatestRows.AddTo(none);
            check("latest: nothing is registered in a server that has none", none.Count == 0, none.Count.ToString());
        }
        finally
        {
            Save(c =>
            {
                c.LibraryIds = before.LibraryIds;
                c.HideNativeRecentlyAdded = before.HideNativeRecentlyAdded;
            });
        }
    }
}
