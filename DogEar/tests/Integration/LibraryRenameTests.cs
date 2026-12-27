// ---------------- A library Jellyfin gives a new id: the settings follow it (dogear-bug-library-renamed-settings)
// The plugin's settings, its book index and Recently Added's pass over a stand-in for Jellyfin's library list, which
// renames, removes and adds libraries as 12.4 does: a rename is a new id with the same folders
// (LibraryStructureController.cs v12.4 lines 184-188), and it moves each user's own exclusion to the new id (lines
// 206-211). The rule by itself is checked in LibraryFollowTests.cs.
using System.Text.Json;
using Jellyfin.Data.Enums;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar;
using Jellyfin.Plugin.DogEar.Configuration;
using Jellyfin.Plugin.DogEar.Library;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Audio;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Configuration;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging.Abstractions;

static class LibraryRenameTests
{
    private sealed record Lib(Guid Id, string Name, string Folder, CollectionTypeOptions Type = CollectionTypeOptions.books);

    private static Lib New(string name, string folder) => new(Guid.NewGuid(), name, folder);

    public static async Task Run(Action<string, bool, string?> check, Plugin plugin, BookOverrides overrides)
    {
        var before = Page(plugin, _ => { });
        var listed = new List<Lib>();
        var itemLists = 0; // reads of Jellyfin's items: the index being built
        var failReads = 0; // how many of the next reads of the library list fail
        var unready = new HashSet<Guid>(); // libraries Jellyfin has added and not yet given their folders' ids
        var unlisted = new HashSet<Guid>(); // libraries Jellyfin lists by their folder on the disk alone, with no id
        var unadded = new HashSet<Guid>(); // ... and has no item for yet
        var shelf = new Folder { Id = Guid.NewGuid(), Path = "/lib/shelf" }; // the one folder that holds a book
        var shelved = new AudioBook { Id = Guid.NewGuid(), Path = "/lib/shelf/Ann Author/A Book.m4b", Name = "A Book", RunTimeTicks = TimeSpan.FromMinutes(5).Ticks, IsInMixedFolder = true };
        var handlers = new Dictionary<string, Delegate>();

        // A library's item: added without its folders' ids, which its first refresh sets, with no event
        // (SpecialFolderResolver.cs v12.4 lines 55-59, CollectionFolder.cs line 285).
        BaseItem? LibraryItem(Guid id) => !unadded.Contains(id) && listed.FirstOrDefault(l => l.Id == id) is { } lib
            ? new CollectionFolder { Id = id, Name = lib.Name, PhysicalFolderIds = unready.Contains(id) || lib.Folder != shelf.Path ? Array.Empty<Guid>() : new[] { shelf.Id } }
            : null;

        // Items in a library are those under its folders' ids: none while it has none (LibraryManager.cs v12.4 lines
        // 2045-2057 and 2179-2182).
        List<BaseItem> Items(InternalItemsQuery q)
        {
            itemLists++;
            var under = LibraryItem(q.ParentId) is CollectionFolder lib ? lib.PhysicalFolderIds : q.TopParentIds;
            return under.Contains(shelf.Id) && q.IncludeItemTypes.Contains(BaseItemKind.AudioBook) ? new List<BaseItem> { shelved } : new List<BaseItem>();
        }

        ILibraryManager library = null!; // ! : set on the next line, before anything raises an event
        library = Fake<ILibraryManager>.Create((m, a) =>
        {
            if (m.Name.StartsWith("add_", StringComparison.Ordinal))
            {
                handlers[m.Name[4..]] = (Delegate)a![0]!;
                return null;
            }

            return m.Name switch
            {
                "GetVirtualFolders" when failReads > 0 && failReads-- > 0 => throw new IOException("a library's folder went as it was listed"),
                "GetVirtualFolders" => listed.Select(l => new VirtualFolderInfo { Name = l.Name, ItemId = unlisted.Contains(l.Id) ? null : l.Id.ToString("N"), CollectionType = l.Type, Locations = new[] { l.Folder } }).ToList(),
                "GetItemList" => Items((InternalItemsQuery)a![0]!), // ! : Jellyfin's method takes a query, never null
                "GetUserRootFolder" => new UserRootFolder { Path = "/config/root/default" },
                "GetNewItemId" when a is [string key, Type type] && type == typeof(CollectionFolder) => listed.FirstOrDefault(l => "/config/root/default/" + l.Name == key)?.Id ?? Guid.NewGuid(),
                "GetItemById" when a is [Guid id] => LibraryItem(id),
                "FindByPath" => (string)a![0]! == shelf.Path ? shelf : null, // ! : as above, a path
                _ => Fakes.Nothing(m, a)
            };
        });
        void Changed(Lib lib) => handlers["ItemRemoved"].DynamicInvoke(library, new ItemChangeEventArgs { Item = new CollectionFolder { Id = lib.Id, Name = lib.Name } });

        var user = new User("renames", "Default", "Default");
        var home = new UserConfiguration { LatestItemsExcludes = Array.Empty<Guid>() };
        var users = Fake<IUserManager>.Create((m, a) => m.Name switch
        {
            "GetUsers" => new[] { user },
            "GetUserDto" => new MediaBrowser.Model.Dto.UserDto { Configuration = home },
            "UpdateConfigurationAsync" => Set(() => home = (UserConfiguration)a![1]!),
            _ => Fakes.Nothing(m, a)
        });
        using var index = new BookIndex(library, overrides, NullLogger<BookIndex>.Instance);
        var pass = new LibraryIntegration(users, index, NullLogger<LibraryIntegration>.Instance);
        await pass.StartAsync(default);

        Guid[] Picks() => plugin.Configuration.LibraryIds;
        Guid[] Hidden() => home.LatestItemsExcludes.OrderBy(id => id).ToArray();
        Guid[] Recorded() => plugin.Configuration.ExcludedForUsers.Where(r => r.UserId == user.Id).SelectMany(r => r.LibraryIds).OrderBy(id => id).ToArray();
        Guid[] InDogEar() => index.GetLibraries().Select(l => l.Id).ToArray();
        string Names(IEnumerable<Guid> ids) => string.Join(",", ids.Select(id => listed.FirstOrDefault(l => l.Id == id)?.Name ?? "gone:" + id.ToString("N")[..6]));
        bool Only(Guid[] ids, params Lib[] libs) => ids.OrderBy(id => id).SequenceEqual(libs.Select(l => l.Id).OrderBy(id => id));
        bool Soon(Func<bool> cond) => SpinWait.SpinUntil(cond, 5000);

        // The settings page's save, then the pass it starts, and one more behind it: that one ends after both.
        async Task Save(Action<PluginConfiguration> change)
        {
            plugin.UpdateConfiguration(Page(plugin, change));
            await pass.ApplyAsync();
        }

        try
        {
            var alpha = New("Alpha", "/lib/alpha");
            var beta = New("Beta", "/lib/beta");
            listed.AddRange(new[] { alpha, beta });
            await Save(c => { c.LibraryIds = new[] { alpha.Id }; c.HideNativeRecentlyAdded = true; });
            check("renamed library: before, the picked library is DogEar's and is left out of Recently Added",
                Only(InDogEar(), alpha) && Only(Hidden(), alpha) && Only(Recorded(), alpha), $"{Names(InDogEar())} | {Names(Hidden())} | {Names(Recorded())}");

            // ---- renamed: Jellyfin's own change of the user's list, then its events
            var alpha2 = New("Alpha two", alpha.Folder);
            listed[0] = alpha2;
            home = new UserConfiguration { LatestItemsExcludes = new[] { alpha2.Id } };
            Changed(alpha);
            Changed(alpha2);
            var followed = Soon(() => Only(Picks(), alpha2) && Only(Recorded(), alpha2));
            check("renamed library: its change alone has the pick follow it, and its books stay DogEar's",
                followed && Only(InDogEar(), alpha2), $"{Names(Picks())} | {Names(InDogEar())}");
            await pass.ApplyAsync();
            check("renamed library: Recently Added's record follows it, and the old id leaves it",
                Only(Hidden(), alpha2) && Only(Recorded(), alpha2), $"{Names(Hidden())} | {Names(Recorded())}");

            await Save(c => c.HideNativeRecentlyAdded = false);
            check("renamed library: \"hide Recently Added\" turned off takes its exclusion out again",
                Hidden().Length == 0 && Recorded().Length == 0, $"{Names(Hidden())} | {Names(Recorded())}");
            await Save(c => c.HideNativeRecentlyAdded = true);

            // ---- removed, then added under another name: Jellyfin leaves the user's list alone
            listed.RemoveAt(0);
            Changed(alpha2);
            await pass.ApplyAsync();
            check("removed library: its pick, its exclusion and the record stay while it is picked",
                Only(Picks(), alpha2) && InDogEar().Length == 0 && Only(Hidden(), alpha2) && Only(Recorded(), alpha2), $"{Names(Picks())} | {Names(Hidden())} | {Names(Recorded())}");
            await Save(c => c.SkipBackSeconds = 22);
            check("removed library: a save of another setting keeps the pick (none picked would mean every Books library)",
                Only(Picks(), alpha2) && InDogEar().Length == 0, $"{Names(Picks())} | {Names(InDogEar())}");

            var known = New("Alpha again", alpha.Folder);
            listed.Add(known);
            Changed(known);
            await pass.ApplyAsync();
            check("removed library, added under another name: picked again, the gone id out of the user's list and the record",
                Only(Picks(), known) && Only(InDogEar(), known) && Only(Hidden(), known) && Only(Recorded(), known), $"{Names(Picks())} | {Names(Hidden())} | {Names(Recorded())}");

            // ---- a library seen beside the picked one, with the same folders, is another library
            var twin = New("Twin", alpha.Folder);
            listed.Add(twin);
            await pass.ApplyAsync();
            listed.Remove(known);
            Changed(known);
            await pass.ApplyAsync();
            check("removed library: another one seen beside it with the same folders isn't taken for it",
                Picks().SequenceEqual(new[] { known.Id }) && InDogEar().Length == 0, $"{Names(Picks())} | {Names(InDogEar())}");

            // ---- its row unticked on the settings page
            await Save(c => c.LibraryIds = new[] { beta.Id });
            check("removed library, unpicked: its exclusion and the record go",
                Only(Picks(), beta) && Only(Hidden(), beta) && Only(Recorded(), beta), $"{Names(Picks())} | {Names(Hidden())} | {Names(Recorded())}");

            // ---- none picked (every Books library): one made while the server runs, one renamed
            await Save(c => c.LibraryIds = Array.Empty<Guid>());
            var made = New("Made", "/lib/made");
            listed.Add(made);
            Changed(made);
            check("new library, none picked: left out of Recently Added without a restart or a save",
                Soon(() => Only(Hidden(), beta, twin, made)) && Only(Recorded(), beta, twin, made), $"{Names(Hidden())} | {Names(Recorded())}");
            await pass.ApplyAsync(); // after the one its event started
            _ = index.GetBooks();
            var listings = itemLists;
            await pass.ApplyAsync();
            _ = index.GetBooks();
            var quiet = itemLists - listings;
            var made2 = New("Made two", made.Folder);
            listed[listed.IndexOf(made)] = made2;
            home = new UserConfiguration { LatestItemsExcludes = home.LatestItemsExcludes.Select(id => id == made.Id ? made2.Id : id).ToArray() };
            await pass.ApplyAsync(); // no event yet: only the pass can have the books listed again
            _ = index.GetBooks();
            check("renamed library, none picked: the pass has the books listed again at once, and only when the libraries changed",
                quiet == 0 && itemLists > listings, $"{quiet} {itemLists - listings}");
            Changed(made);
            await pass.ApplyAsync();
            await Save(c => c.HideNativeRecentlyAdded = false);
            check("renamed library, none picked: the record follows it, so \"hide Recently Added\" off takes every exclusion out",
                Hidden().Length == 0 && Recorded().Length == 0 && Picks().Length == 0, $"{Names(Hidden())} | {Names(Recorded())}");

            // ---- renamed, and the pass runs before Jellyfin has given the new library its folders' ids
            var shelfLib = New("Shelf", shelf.Path);
            listed.Add(shelfLib);
            Changed(shelfLib);
            await pass.ApplyAsync();
            var shelfBefore = index.GetBooks().Select(b => b.LibraryId).ToArray();
            async Task<Lib> ShelfRenamed(Lib from, string to, params HashSet<Guid>[] states)
            {
                var lib = New(to, shelf.Path);
                foreach (var state in states)
                {
                    state.Add(lib.Id);
                }

                listed[listed.IndexOf(from)] = lib;
                Changed(from);
                if (!unadded.Contains(lib.Id))
                {
                    Changed(lib);
                }

                await pass.ApplyAsync();
                return lib;
            }

            var shelfLib2 = await ShelfRenamed(shelfLib, "Shelf two", unready);
            var shelfAfter = index.GetBooks().Select(b => b.LibraryId).ToArray();
            check("renamed library, its folders' ids not there yet: its books are listed all the same",
                Only(shelfBefore, shelfLib) && Only(shelfAfter, shelfLib2), $"{Names(shelfBefore)} | {Names(shelfAfter)}");

            // ---- ... and before Jellyfin lists the new library with its id: as it raises its last event for it
            await Save(c => c.LibraryIds = new[] { shelfLib2.Id });
            var shelfLib3 = await ShelfRenamed(shelfLib2, "Shelf three", unready, unlisted);
            shelfAfter = index.GetBooks().Select(b => b.LibraryId).ToArray();
            check("renamed library, listed without its id at Jellyfin's last event: the pick follows it, and its books are listed",
                Only(Picks(), shelfLib3) && Only(shelfAfter, shelfLib3), $"{Names(Picks())} | {Names(shelfAfter)}");

            // ---- ... and renamed with no refresh: Jellyfin has no item for it before its next scan
            var shelfLib4 = await ShelfRenamed(shelfLib3, "Shelf four", unready, unlisted, unadded);
            shelfAfter = index.GetBooks().Select(b => b.LibraryId).ToArray();
            check("renamed library, not refreshed: the pick follows it, and its books are listed",
                Only(Picks(), shelfLib4) && Only(shelfAfter, shelfLib4), $"{Names(Picks())} | {Names(shelfAfter)}");
            await Save(c => c.LibraryIds = Array.Empty<Guid>());
            listed.Remove(shelfLib4);
            Changed(shelfLib4);
            await pass.ApplyAsync();

            // ---- removed, and another kind of library made under its name: Jellyfin gives it the same id
            await Save(c => c.HideNativeRecentlyAdded = true);
            listed[listed.IndexOf(made2)] = made2 with { Folder = "/lib/songs", Type = CollectionTypeOptions.music };
            Changed(made2);
            await pass.ApplyAsync();
            check("removed library, its name taken by a music library (the same id): that one isn't left out of Recently Added",
                Only(Hidden(), beta, twin) && Only(Recorded(), beta, twin), $"{Names(Hidden())} | {Names(Recorded())}");

            // ---- renamed, and the library list can't be read as the pass looks for it
            await Save(c => c.LibraryIds = new[] { beta.Id });
            var beta2 = New("Beta two", beta.Folder);
            listed[listed.IndexOf(beta)] = beta2;
            home = new UserConfiguration { LatestItemsExcludes = new[] { beta2.Id } };
            index.Invalidate(); // as the library's event does: the list is read again
            failReads = 1;
            await pass.ApplyAsync();
            await pass.ApplyAsync(); // in the plugin, the retry
            check("renamed library, the list unreadable at the pass's first look: the record still follows it",
                failReads == 0 && Only(Picks(), beta2) && Only(Hidden(), beta2) && Only(Recorded(), beta2), $"{failReads} | {Names(Picks())} | {Names(Hidden())} | {Names(Recorded())}");

            // ---- renamed, and the settings can't be saved as they follow it
            await Save(c => c.LibraryIds = new[] { beta2.Id });
            var beta3 = New("Beta three", beta.Folder);
            listed[listed.IndexOf(beta2)] = beta3;
            var copy = plugin.ConfigurationFilePath + ".saving";
            Directory.CreateDirectory(copy); // in the way of the save's first write
            var threw = false;
            try
            {
                await pass.ApplyAsync();
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                threw = true;
            }

            _ = index.GetBooks(); // built by the settings as they follow
            var builds = itemLists;
            try
            {
                await pass.ApplyAsync(); // the retry: nothing more to follow, the save fails again
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
            }

            _ = index.GetBooks();
            check("renamed library, the settings still unsaved at the next pass: the index isn't built again for it", itemLists == builds, $"{itemLists - builds}");
            Directory.Delete(copy);
            await pass.ApplyAsync();
            check("renamed library, the settings unsaved as they follow it: its books are DogEar's, and the next pass saves the settings",
                threw && Only(InDogEar(), beta3) && File.ReadAllText(plugin.ConfigurationFilePath).Contains(beta3.Id.ToString(), StringComparison.OrdinalIgnoreCase),
                $"{threw} | {Names(InDogEar())} | {Names(Picks())}");

            // ---- ... and the settings page picks another library before they are saved, in a save that fails too
            var beta4 = New("Beta four", beta.Folder);
            listed[listed.IndexOf(beta3)] = beta4;
            Directory.CreateDirectory(copy);
            var failed = 0;
            foreach (var save in new Func<Task>[] { () => pass.ApplyAsync(), () => Set(() => plugin.UpdateConfiguration(Page(plugin, c => c.LibraryIds = new[] { twin.Id }))) })
            {
                try
                {
                    await save();
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    failed++;
                }

                _ = index.GetLibraries(); // read by the picks of that moment
            }

            Directory.Delete(copy);
            await pass.ApplyAsync();
            check("renamed library, a page's save failed before the settings are saved: the books are listed by the picks the plugin holds",
                failed == 2 && Only(Picks(), twin) && Only(InDogEar(), twin), $"{failed} | {Names(Picks())} | {Names(InDogEar())}");
        }
        finally
        {
            await pass.StopAsync(default);
            plugin.UpdateConfiguration(Page(plugin, c =>
            {
                c.LibraryIds = before.LibraryIds;
                c.HideNativeRecentlyAdded = before.HideNativeRecentlyAdded;
                c.SkipBackSeconds = before.SkipBackSeconds;
            }));
        }
    }

    // The settings as the settings page sends them: what it read, with its changes.
    public static PluginConfiguration Page(Plugin plugin, Action<PluginConfiguration> change)
    {
        var read = JsonSerializer.Deserialize<PluginConfiguration>(JsonSerializer.Serialize(plugin.Configuration))!; // ! : settings never serialize to null
        change(read);
        return read;
    }

    private static Task Set(Action act)
    {
        act();
        return Task.CompletedTask;
    }
}
