// ---------------- Jellyfin's Recently Added without the audiobook libraries (dogear-limit-recently-added-hides-listening)
// LatestRows on a web server of its own, over a stand-in for Jellyfin's controller with its name, its two actions and one
// beside them. That the plugin registers it, and that a copy standing aside does nothing, is checked in TwoCopies.cs.
using System.Net;
using System.Text.Json;
using Jellyfin.Plugin.DogEar;
using Jellyfin.Plugin.DogEar.Configuration;
using Jellyfin.Plugin.DogEar.Library;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Audio;
using MediaBrowser.Controller.Entities.Movies;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Entities;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.ApplicationParts;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

static class LatestRowsTests
{
    public static async Task Run(Action<string, bool, string?> check, Plugin plugin, BookOverrides overrides)
    {
        var before = LibraryRenameTests.Page(plugin, _ => { });
        var (books, more, films) = (Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid());
        var failLists = false;

        // The newest first: 600 files of new books, a film, an ebook, another library's book, 30 films, and one Jellyfin no longer has.
        var items = Enumerable.Range(1, 600).Select(n => (BaseItem)new AudioBook { Id = Guid.NewGuid(), Path = $"/latest/books/Ann/New/{n}.mp3", Name = "Part " + n })
            .Append(new Movie { Id = Guid.NewGuid(), Path = "/latest/films/New.mkv", Name = "New film" })
            .Append(new MediaBrowser.Controller.Entities.Book { Id = Guid.NewGuid(), Path = "/latest/books/Ann/Read.epub", Name = "Ebook" })
            .Append(new AudioBook { Id = Guid.NewGuid(), Path = "/latest/books-more/Other.m4b", Name = "Other book" })
            .Concat(Enumerable.Range(1, 30).Select(n => new Movie { Id = Guid.NewGuid(), Path = $"/latest/films/{n}.mkv", Name = "Film " + n }))
            .Append(new Movie { Id = Guid.NewGuid(), Name = "No path" })
            .ToList();
        var library = Fake<ILibraryManager>.Create((m, a) => m.Name switch
        {
            "GetVirtualFolders" when failLists => throw new IOException("a library's options file can't be read"),
            "GetVirtualFolders" => new List<VirtualFolderInfo>
            {
                new() { Name = "Books", ItemId = books.ToString("N"), CollectionType = CollectionTypeOptions.books, Locations = new[] { "/latest/books" } },
                new() { Name = "More", ItemId = more.ToString("N"), CollectionType = CollectionTypeOptions.books, Locations = new[] { "/latest/books-more" } },
                new() { Name = "Films", ItemId = films.ToString("N"), CollectionType = CollectionTypeOptions.movies, Locations = new[] { "/latest/films" } }
            },
            "GetItemById" when a is [Guid id] => items.FirstOrDefault(i => i.Id == id),
            _ => Fakes.Nothing(m, a)
        });
        using var index = new BookIndex(library, overrides, NullLogger<BookIndex>.Instance);
        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Services.AddSingleton(new LatestRows(index, library));
        builder.Services.Configure<MvcOptions>(o => o.Conventions.Add(new LatestRowsConvention()));
        builder.Services.AddControllers().ConfigureApplicationPartManager(parts =>
        {
            parts.ApplicationParts.Clear();
            parts.ApplicationParts.Add(new AssemblyPart(typeof(LatestRowsTests).Assembly));
        });
        await using var app = builder.Build();
        app.MapControllers();
        await app.StartAsync();
        using var http = new HttpClient();
        var asked = 0; // requests that reached Jellyfin's action
        Jellyfin.Api.Controllers.UserLibraryController.Newest = limit =>
        {
            asked++;
            return items.Take(limit).Select(i => new BaseItemDto { Id = i.Id, Name = i.Name, Type = i.GetBaseItemKind() });
        };

        async Task<string[]> Get(string path)
        {
            using var answer = await http.GetAsync(app.Urls.First() + path);
            var text = await answer.Content.ReadAsStringAsync();
            return answer.StatusCode == HttpStatusCode.OK
                ? JsonDocument.Parse(text).RootElement.EnumerateArray().Select(i => i.GetProperty("name").GetString()!).ToArray() // ! : every item above has a name
                : new[] { answer.StatusCode + " " + text };
        }

        string Say(string[] names) => names.Length + ": " + string.Join(",", names.Take(25));
        void Save(Action<PluginConfiguration> change)
        {
            plugin.UpdateConfiguration(LibraryRenameTests.Page(plugin, change));
            index.Invalidate();
        }

        try
        {
            Save(c => { c.LibraryIds = Array.Empty<Guid>(); c.HideNativeRecentlyAdded = true; });
            var user = Guid.NewGuid();
            foreach (var route in new[] { "/Items/Latest?userId=" + user, $"/Users/{user}/Items/Latest?isPlayed=false" })
            {
                asked = 0;
                var ofBooks = await Get(route + "&parentId=" + books);
                var undashed = await Get(route + "&parentId=" + more.ToString("N"));
                check("latest: nothing for an audiobook library, without asking Jellyfin for it " + route[..7], ofBooks.Length == 0 && undashed.Length == 0 && asked == 0, $"{Say(ofBooks)} {Say(undashed)} {asked}");
                var ofFilms = await Get(route + "&limit=5&parentId=" + films);
                check("latest: another library's answer is Jellyfin's own " + route[..7], ofFilms.SequenceEqual(items.Take(5).Select(i => i.Name)), Say(ofFilms));
                var everywhere = await Get(route);
                check("latest: of every library together, as many as Jellyfin gives with no limit asked, and no books " + route[..7],
                    everywhere.SequenceEqual(new[] { "New film" }.Concat(Enumerable.Range(1, 19).Select(n => "Film " + n))), Say(everywhere));
                var few = await Get(route + "&limit=3&parentId=" + Guid.Empty);
                check("latest: ... and as many as asked, 600 files of new books or not " + route[..7], few.SequenceEqual(new[] { "New film", "Film 1", "Film 2" }), Say(few));
                var many = await Get(route + "&limit=1001");
                check("latest: ... all there are when more are asked for, one with no path among them " + route[..7], many.Length == 32 && many[^1] == "No path", Say(many));
            }

            // Kinds asked for by name.
            var askedFor = 0;
            var newest = Jellyfin.Api.Controllers.UserLibraryController.Newest;
            Jellyfin.Api.Controllers.UserLibraryController.Newest = limit => newest(askedFor = limit);
            asked = 0;
            await Get("/Items/Latest?limit=4&includeItemTypes=Movie&includeItemTypes=AudioBook");
            check("latest: books dropped, Jellyfin is asked for more until there are as many as wanted", askedFor == 2500 && asked == 5, $"{askedFor} {asked}");
            asked = 0;
            var byName = (Of: await Get("/Items/Latest?limit=2&includeItemTypes=AudioBook&parentId=" + books), All: await Get("/Items/Latest?limit=2&includeItemTypes=AudioBook&includeItemTypes=Book"));
            check("latest: an app that asks for audiobooks or ebooks by name, and nothing else, gets Jellyfin's own answer",
                byName.Of.SequenceEqual(new[] { "Part 1", "Part 2" }) && byName.All.SequenceEqual(byName.Of) && asked == 2, $"{Say(byName.Of)} {Say(byName.All)} {asked}");
            Jellyfin.Api.Controllers.UserLibraryController.Newest = limit =>
            {
                asked++;
                return items.Take(3).Select(i => new BaseItemDto { Id = i.Id, Name = i.Name, Type = i.GetBaseItemKind() });
            };
            asked = 0;
            var only = await Get("/Items/Latest");
            check("latest: nothing but books on the server: an empty answer, and Jellyfin asked once more at most", only.Length == 0 && asked == 2, $"{Say(only)} {asked}");
            Jellyfin.Api.Controllers.UserLibraryController.Newest = limit => throw new InvalidOperationException("Jellyfin's own error");
            var error = await Get("/Items/Latest");
            check("latest: an error of Jellyfin's stays one", error.Length == 1 && error[0].StartsWith("InternalServerError", StringComparison.Ordinal), Say(error));
            Jellyfin.Api.Controllers.UserLibraryController.Newest = newest;

            var beside = await Get($"/Items/{books}/Intros?parentId={books}");
            check("latest: Jellyfin's other actions aren't touched", beside.Length == 1 && beside[0] == "Part 1", Say(beside));

            Save(c => c.LibraryIds = new[] { books });
            var unpicked = await Get("/Items/Latest?limit=2&parentId=" + more);
            var withUnpicked = await Get("/Items/Latest?limit=3");
            check("latest: a Books library that isn't picked stays in", unpicked.Length == 2 && withUnpicked.SequenceEqual(new[] { "New film", "Other book", "Film 1" }), $"{Say(unpicked)} {Say(withUnpicked)}");

            failLists = true;
            index.Invalidate();
            var unread = (Of: await Get("/Items/Latest?limit=2&parentId=" + books), All: await Get("/Items/Latest?limit=2"));
            failLists = false;
            check("latest: Jellyfin's own answers while the library list can't be read", unread.Of.Length == 2 && unread.All.SequenceEqual(new[] { "Part 1", "Part 2" }), $"{Say(unread.Of)} {Say(unread.All)}");

            Save(c => c.HideNativeRecentlyAdded = false);
            var off = (Of: await Get("/Items/Latest?limit=2&parentId=" + books), All: await Get("/Items/Latest?limit=2"));
            Save(c => c.HideNativeRecentlyAdded = true);
            var on = await Get("/Items/Latest?limit=2&parentId=" + books);
            check("latest: the setting turned off gives Jellyfin's own answers at once, and turned on again leaves the books out",
                off.Of.Length == 2 && off.All.SequenceEqual(new[] { "Part 1", "Part 2" }) && on.Length == 0, $"{Say(off.Of)} {Say(off.All)} {Say(on)}");
        }
        finally
        {
            await app.StopAsync();
            Save(c =>
            {
                c.LibraryIds = before.LibraryIds;
                c.HideNativeRecentlyAdded = before.HideNativeRecentlyAdded;
            });
        }
    }
}
