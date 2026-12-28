// ---------------- Two copies of the plugin in one server
// Jellyfin 12.4 loads plugins only as it starts (its Restart starts it again in the same process). After an older version
// is installed over a newer one it loads both at the next start, each in a PluginLoadContext of its own: the newer one is
// marked superseded, its folder kept for that, then marked active again since nothing newer is enabled. Both copies'
// hosted services, middleware, controllers, scheduled tasks and providers are then in the one server. The copy Jellyfin's
// plugin manager gives for the id (the first loaded, which the settings API uses too) acts; the other stands aside. Here
// each copy is loaded in a context of its own the same way, sharing Jellyfin's and ASP.NET Core's assemblies, with
// Jellyfin's settings serializer as 12.4 has it (which neither copy uses: the plugin keeps its settings file itself).
// After Web Client Fixes' tests of the same name.
using System.Net;
using System.Reflection;
using System.Runtime.Loader;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar;
using Jellyfin.Plugin.DogEar.Api;
using Jellyfin.Plugin.DogEar.Configuration;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Metadata;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Chapters;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Controller.Drawing;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.MediaEncoding;
using MediaBrowser.Controller.Net;
using MediaBrowser.Controller.Plugins;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Configuration;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;
using MediaBrowser.Model.Tasks;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.ApiExplorer;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Http;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

static class TwoCopies
{
    private const string Page = "<!DOCTYPE html><html><head><title>Jellyfin</title></head><body><script src=\"main.js\"></script></body></html>";
    private const string WebConfig = "{\"plugins\":[\"htmlAudioPlayer/plugin\"],\"servers\":[]}";
    private const string Player = "/Audiobooks/Client/player.js";

    private static readonly List<string> Temp = new();

    // The plugins Jellyfin's fake plugin manager lists, each as its folder's manifest has it.
    private static readonly List<LocalPlugin> Listed = new();

    // The one user the hosts' start requests come from, and the args of the last start request a host's consumers had.
    private static readonly User StartsBy = new("two-copies", "Default", "Default");
    private static PlaybackStartEventArgs? LastStart;

    public static async Task Run(Action<string, bool, string?> check)
    {
        try
        {
            await Checks(check);
        }
        finally
        {
            foreach (var dir in Temp)
            {
                try
                {
                    Directory.Delete(dir, true);
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    // left for the system's temp cleanup
                }
            }

            Temp.Clear();
            Listed.Clear();
        }
    }

    private static async Task Checks(Action<string, bool, string?> check)
    {
        var self = Fake<IPlugin>.Create((_, _) => null);
        var other = Fake<IPlugin>.Create((_, _) => null);
        var changing = Fake<IPluginManager>.Create((_, _) => throw new InvalidOperationException("Collection was modified"));
        bool? IsCurrentIn(IPluginManager manager, IPlugin plugin) => Plugin.IsCurrentCopy(Plugin.RunningCopy(manager), plugin);
        check("copies: the copy Jellyfin runs is the one its plugin manager gives; can't tell with no plugin, no instance yet, or its list changing",
            IsCurrentIn(Manager(() => self), self) == true && IsCurrentIn(Manager(() => other), self) == false
            && IsCurrentIn(Fake<IPluginManager>.Create((_, _) => null), self) is null && IsCurrentIn(Manager(() => null), self) is null
            && Plugin.RunningCopy(changing) is null && IsCurrentIn(changing, self) is null, null);
        var unmarked = typeof(Plugin).Assembly.GetTypes().Where(t => typeof(Microsoft.AspNetCore.Mvc.ControllerBase).IsAssignableFrom(t) && !t.IsAbstract
            && !t.IsDefined(typeof(CurrentCopyAttribute), true)).Select(t => t.Name).ToList();
        check("copies: every controller answers only in the copy Jellyfin runs ([CurrentCopy])", unmarked.Count == 0, string.Join(",", unmarked));
        check("copies: a plugin alone (Jellyfin's plugin manager can't tell: these tests) never stands aside", !Plugin.StandsAside, null);

        var copiesDir = NewDir();
        var settingsFile = SettingsIn(copiesDir);
        var settingsSaved = File.ReadAllText(settingsFile);
        var pluginDll = typeof(Plugin).Assembly.Location;
        var copyA = new PluginCopy("DogEar A").LoadPlugin(pluginDll);
        var copyB = new PluginCopy("DogEar B").LoadPlugin(pluginDll);

        // What keeping the file itself avoids: Jellyfin's serializer keeps one XmlSerializer per type name, so the second copy
        // to ask got the first copy's type (the InvalidCastException on every page request), and its save of the defaults,
        // made in a file opened with FileMode.Create, left nothing in the file but the XML declaration.
        var shared = new JellyfinXmlSerializer();
        var firstRead = shared.DeserializeFromFile(In(copyA, typeof(PluginConfiguration)), settingsFile);
        var secondRead = shared.DeserializeFromFile(In(copyB, typeof(PluginConfiguration)), settingsFile);
        var emptied = Path.Combine(copiesDir, "emptied.xml");
        File.Copy(settingsFile, emptied);
        var saveFailed = false;
        try
        {
            shared.SerializeToFile(Activator.CreateInstance(In(copyB, typeof(PluginConfiguration)))!, emptied);
        }
        catch (InvalidOperationException)
        {
            saveFailed = true;
        }

        var left = File.ReadAllText(emptied);
        check("copies: Jellyfin's serializer, as 12.4 has it, gives the second copy the first copy's type, and its save leaves the file without settings",
            firstRead?.GetType() == In(copyA, typeof(PluginConfiguration)) && secondRead?.GetType() == In(copyA, typeof(PluginConfiguration)) && saveFailed
            && left.TrimEnd() == "<?xml version=\"1.0\" encoding=\"utf-8\"?>", left);
        File.Delete(emptied);

        var linesA = new List<string>();
        var linesB = new List<string>();
        IPlugin? running = null;
        var manager = Manager(() => running);
        var jellyfinSerializer = new JellyfinXmlSerializer(); // one for the server, as Jellyfin has
        var pluginA = NewPlugin(copyA, PathsIn(copiesDir), jellyfinSerializer, manager, linesA);
        var pluginB = NewPlugin(copyB, PathsIn(copiesDir), jellyfinSerializer, manager, linesB);
        check("copies: two copies loaded apart, as Jellyfin loads them", pluginA.GetType() != pluginB.GetType() && pluginA.GetType() != typeof(Plugin), null);
        check("copies: before Jellyfin has given either copy its instance, both act (as a plugin alone does) and look again later",
            !StandsAsideIn(copyA) && !StandsAsideIn(copyB) && linesA.Count == 0 && linesB.Count == 0, null);
        running = pluginA;
        Listed.Add(new LocalPlugin("/plugins/DogEar_0.9.5.1", true, new PluginManifest { Id = Plugin.PluginGuid, Name = Plugin.PluginName, Version = "0.9.5.1" }) { Instance = pluginB });
        var asideOnce = StandsAsideIn(copyB) && StandsAsideIn(copyB) && !StandsAsideIn(copyA);
        check("copies: the copy Jellyfin runs acts, the other stands aside, and says so once, with both versions and the folder to delete to keep the older",
            asideOnce && linesA.Count == 0 && linesB.Count == 1
            && linesB[0].StartsWith("Warning: DogEar 0.9.5.1 stands aside: Jellyfin runs DogEar 0.9.5.0 as well", StringComparison.Ordinal)
            && linesB[0].Contains("At its next restart Jellyfin deletes the older copy and runs this one alone", StringComparison.Ordinal)
            && linesB[0].Contains("delete this copy's folder (" + Path.GetDirectoryName(pluginDll) + ") while Jellyfin is stopped", StringComparison.Ordinal),
            string.Join(" | ", linesB));
        check("copies: both read the settings file (skip back 17 s), neither through Jellyfin's serializer; the file as it was",
            SkipBackIn(copyA) == 17 && SkipBackIn(copyB) == 17 && jellyfinSerializer.Uses == 0 && File.ReadAllText(settingsFile) == settingsSaved, SkipBackIn(copyA) + "/" + SkipBackIn(copyB));
        check("copies: only the copy that acts offers its settings page (the dashboard lists every copy's)",
            ((IHasWebPages)pluginA).GetPages().Count() == 1 && !((IHasWebPages)pluginB).GetPages().Any(), null);

        using var http = new HttpClient(new HttpClientHandler { AutomaticDecompression = DecompressionMethods.All });

        // In one server, as Jellyfin registers them (each copy's PluginServiceRegistrator), in both orders: Jellyfin
        // registers the older copy, the one that acts, first, so its page edit is outermost and sees every request first;
        // the other order puts the copy that stands aside outermost. Only the plugins' own controllers, and the stand-in for
        // Jellyfin's (JellyfinLatest.cs). No users: the
        // acting copy's Recently Added pass, 20 s after the start, finds nothing to do.
        foreach (var (order, copies) in new[] { ("acting copy first, as Jellyfin registers them", new[] { copyA, copyB }), ("acting copy last", new[] { copyB, copyA }) })
        {
            var both = new Server(users: false);
            var (bothApp, bothBase) = await Host(copiesDir, both, manager, copies);
            var page = await http.GetAsync(bothBase + "/web/index.html");
            var pageText = await page.Content.ReadAsStringAsync();
            check($"copies ({order}): the page has DogEar's scripts once, with the ETag of DogEar's edit",
                CountOf(pageText, "Audiobooks/Client/audiobooks.js") == 1 && CountOf(pageText, "Audiobooks/Client/player.js") == 1 && page.Headers.ETag?.Tag.StartsWith("\"dogear-", StringComparison.Ordinal) == true, pageText);
            var webConfig = await http.GetStringAsync(bothBase + "/web/config.json");
            check($"copies ({order}): config.json names DogEar's player once", CountOf(webConfig, "\"DogEarPlayer\"") == 1, webConfig);
            var player = await http.GetAsync(bothBase + Player);
            check($"copies ({order}): the player answers (both copies' routes, the one standing aside left out: not ambiguous)",
                player.StatusCode == HttpStatusCode.OK && (await player.Content.ReadAsStringAsync()).Contains("DogEarPlayer", StringComparison.Ordinal), player.StatusCode.ToString());
            var described = bothApp.Services.GetRequiredService<IApiDescriptionGroupCollectionProvider>().ApiDescriptionGroups.Items
                .SelectMany(g => g.Items).Select(d => d.HttpMethod + " " + d.RelativePath).Where(d => d.Contains("Audiobooks/", StringComparison.Ordinal)).ToList();
            check($"copies ({order}): the API description has each of the plugin's routes once (the copy standing aside left out)",
                described.Count > 0 && described.Count == described.Distinct().Count() && described.Contains("GET Audiobooks/Client/player.js"), string.Join(" | ", described));
            check($"copies ({order}): the acting copy's services listen to playback, new files and Mark played",
                both.Listeners(copyA) == "ItemAdded:BookIndex,ItemAdded:M4bCombiner,ItemAdded:NewBookWatcher,ItemAdded:RenameTracker,ItemRemoved:BookIndex,ItemUpdated:BookIndex,PlaybackProgress:PlaybackMonitor,PlaybackStart:PlaybackMonitor,PlaybackStopped:PlaybackMonitor,UserDataSaved:WatchState",
                both.Listeners(copyA));
            check($"copies ({order}): the other copy's only the library's changes its index counts and the saves it ignores (no playback, no new files)",
                both.Listeners(copyB) == "ItemAdded:BookIndex,ItemRemoved:BookIndex,ItemUpdated:BookIndex,UserDataSaved:WatchState", both.Listeners(copyB));
            var tasksA = Tasks(bothApp, copyA);
            var tasksB = Tasks(bothApp, copyB);
            check($"copies ({order}): only the acting copy's scheduled tasks are listed and run on their schedule (the other's hidden and off)",
                tasksA.All(t => !t.IsHidden && t.IsEnabled && t.IsLogged) && tasksB.All(t => t.IsHidden && !t.IsEnabled) && tasksA.Count == 2 && tasksB.Count == 2, null);
            var clientSetUps = bothApp.Services.GetService<IOptionsMonitor<HttpClientFactoryOptions>>()?.Get("Audiobooks");
            check($"copies ({order}): no named client of the plugin's own for both copies to set up (the metadata lookups use Jellyfin's, with their headers on each request)",
                clientSetUps is null || clientSetUps.HttpClientActions.Count == 0, clientSetUps is null ? "no client factory" : clientSetUps.HttpClientActions.Count.ToString());
            Jellyfin.Api.Controllers.UserLibraryController.Newest = _ => [new MediaBrowser.Model.Dto.BaseItemDto { Name = "newest" }];
            var latest = await http.GetStringAsync($"{bothBase}/Items/Latest?parentId={both.LibraryId}");
            check($"copies ({order}): Jellyfin's Recently Added has nothing for the audiobook library", latest == "[]", latest);
            LastStart = null;
            var startSent = await http.PostAsync(bothBase + "/Sessions/Playing", new StringContent("{}"));
            var (numberA, sequenceA) = TurnOfStart(bothApp, copyA);
            var (numberB, sequenceB) = TurnOfStart(bothApp, copyB);
            check($"copies ({order}): only the acting copy numbers a start request, and its consumer gives the start that number (the other numbers nothing)",
                startSent.StatusCode == HttpStatusCode.NoContent && LastStart is not null && numberA == 1 && sequenceA == 1 && numberB is null && sequenceB == 0,
                $"{startSent.StatusCode} {numberA} {sequenceA} {numberB} {sequenceB}");
            var (putBackA, putBackB) = (PutsBack(bothApp, copyA), PutsBack(bothApp, copyB));
            check($"copies ({order}): only the acting copy puts back a book that a late Stop cleared", putBackA && !putBackB, $"{putBackA} {putBackB}");
            await bothApp.StopAsync();
            await bothApp.DisposeAsync();
            check($"copies ({order}): the settings file as it was after the server ran with both", File.ReadAllText(settingsFile) == settingsSaved && SkipBackIn(copyA) == 17 && jellyfinSerializer.Uses == 0, null);
        }

        // A copy that stands aside alone in a server (its own folders, with settings, progress and a user): nothing it does
        // shows, whatever comes in, and it writes nothing.
        var asideDir = NewDir();
        SettingsIn(asideDir);
        var progressFile = Path.Combine(asideDir, "plugins", "configurations", "Audiobooks", "progress.json");
        Directory.CreateDirectory(Path.GetDirectoryName(progressFile)!);
        File.WriteAllText(progressFile, "{}");
        // A change stopped in its commit, on record, its pending list held at start: a copy that stands aside never cleans
        // up after it, before or after the list reads (the running copy does).
        var asideBook = Path.Combine(asideDir, "media", "Late Aside");
        Directory.CreateDirectory(Path.Combine(asideBook, ".audiobooks-originals"));
        File.WriteAllText(Path.Combine(asideBook, ".audiobooks-originals", "01 One.mp3"), "audio one");
        File.WriteAllText(Path.Combine(asideBook, "02 Two.mp3"), "audio two");
        File.WriteAllText(Path.Combine(asideBook, "01 One.m4b"), "new one");
        File.WriteAllText(Path.Combine(asideBook, "02 Two.m4b.abp-partial"), "half of new two");
        var asideRecord = new
        {
            Folder = asideBook,
            Work = Path.Combine(asideDir, "work"),
            Partials = new[] { Path.Combine(asideBook, "01 One.m4b.abp-partial"), Path.Combine(asideBook, "02 Two.m4b.abp-partial") },
            Finals = new[] { Path.Combine(asideBook, "01 One.m4b"), Path.Combine(asideBook, "02 Two.m4b") },
            Committing = true,
            Originals = new[] { "01 One.mp3", "02 Two.mp3" }.Select(f => new { From = Path.Combine(asideBook, f), To = Path.Combine(asideBook, ".audiobooks-originals", f) }).ToArray()
        };
        File.WriteAllText(Path.Combine(Path.GetDirectoryName(progressFile)!, "combine-running.json"), System.Text.Json.JsonSerializer.Serialize(asideRecord));
        File.WriteAllText(Path.Combine(Path.GetDirectoryName(progressFile)!, "combine-pending.json"), "[]");
        var before = Files(asideDir);
        var asidePendingHold = new FileStream(Path.Combine(Path.GetDirectoryName(progressFile)!, "combine-pending.json"), FileMode.Open, FileAccess.ReadWrite, FileShare.None);
        var copyC = new PluginCopy("DogEar C").LoadPlugin(pluginDll);
        var asideFileType = copyC.GetType("Jellyfin.Plugin.DogEar.Storage.JsonFile");
        asideFileType?.GetProperty("ReadAgainFirst")?.SetValue(null, TimeSpan.FromMilliseconds(50));
        asideFileType?.GetProperty("ReadAgainEvery")?.SetValue(null, TimeSpan.FromMilliseconds(100));
        var linesC = new List<string>();
        var pluginC = NewPlugin(copyC, PathsIn(asideDir), jellyfinSerializer, manager, linesC); // Jellyfin runs A
        var aside = new Server(users: true);
        var (asideApp, asideBase) = await Host(asideDir, aside, manager, copyC);
        var asidePage = await http.GetAsync(asideBase + "/web/index.html");
        check("copies: standing aside, the page goes out as Jellyfin's", await asidePage.Content.ReadAsStringAsync() == Page && asidePage.Headers.ETag?.Tag.StartsWith("\"dogear-", StringComparison.Ordinal) != true, null);
        check("copies: standing aside, config.json goes out as Jellyfin's", await http.GetStringAsync(asideBase + "/web/config.json") == WebConfig, null);
        var asidePlayer = await http.GetAsync(asideBase + Player);
        check("copies: standing aside, its controllers are left out", asidePlayer.StatusCode == HttpStatusCode.NotFound, asidePlayer.StatusCode.ToString());
        Jellyfin.Api.Controllers.UserLibraryController.Newest = _ => [new MediaBrowser.Model.Dto.BaseItemDto { Name = "newest" }];
        var asideLatest = await http.GetStringAsync($"{asideBase}/Items/Latest?parentId={aside.LibraryId}");
        check("copies: standing aside, Jellyfin's Recently Added is Jellyfin's own", asideLatest.Contains("newest", StringComparison.Ordinal), asideLatest);
        aside.Ready = false;
        var asideAtStart = http.GetAsync(asideBase + Player);
        await Task.WhenAny(asideAtStart, Task.Delay(TimeSpan.FromSeconds(5)));
        check("copies: standing aside, it holds no request while Jellyfin starts", asideAtStart.IsCompletedSuccessfully, asideAtStart.Status.ToString());
        aside.Ready = true;
        check("copies: standing aside, it offers no settings page, and a copy Jellyfin doesn't list names its assembly's version",
            !((IHasWebPages)pluginC).GetPages().Any() && linesC.Count(l => l.StartsWith("Warning: DogEar " + pluginC.Version + " stands aside", StringComparison.Ordinal)) == 1, string.Join(" | ", linesC));
        check("copies: standing aside, its services listen to no playback and no new files", aside.Listeners(copyC) == "ItemAdded:BookIndex,ItemRemoved:BookIndex,ItemUpdated:BookIndex,UserDataSaved:WatchState", aside.Listeners(copyC));

        // Every way in: Jellyfin's events (a Mark played among them), the scheduled tasks and the post-scan
        // task, the metadata provider, the Audible id and link.
        var book = new AudioBook { Id = Guid.NewGuid(), Path = "/media/Audiobooks/Andy Weir/Project Hail Mary/Project Hail Mary.m4b", Name = "Project Hail Mary", RunTimeTicks = TimeSpan.FromHours(16).Ticks };
        book.SetProviderId(ProviderKeys.Audible, "B08G9PRS1K");
        aside.Raise("UserDataSaved", new UserDataSaveEventArgs { UserId = aside.Listener.Id, Item = book, UserData = new UserItemData { Key = "k", Played = true }, SaveReason = UserDataSaveReason.TogglePlayed });
        aside.Raise("ItemAdded", new ItemChangeEventArgs { Item = book });
        foreach (var task in Tasks(asideApp, copyC))
        {
            await task.Task.ExecuteAsync(new Progress<double>(), CancellationToken.None);
            if (task.Task is ILibraryPostScanTask afterScan)
            {
                await afterScan.Run(new Progress<double>(), CancellationToken.None);
            }
        }

        var provider = ActivatorUtilities.CreateInstance(asideApp.Services, In(copyC, typeof(AudioBookProvider)));
        var song = new SongInfo { Name = book.Name, Path = book.Path };
        var metadata = await ((IRemoteMetadataProvider<AudioBook, SongInfo>)provider).GetMetadata(song, CancellationToken.None);
        var found = await ((IRemoteMetadataProvider<AudioBook, SongInfo>)provider).GetSearchResults(song, CancellationToken.None);
        var audibleId = (IExternalId)ActivatorUtilities.CreateInstance(asideApp.Services, In(copyC, typeof(AudibleExternalId)));
        var audibleLink = (IExternalUrlProvider)ActivatorUtilities.CreateInstance(asideApp.Services, In(copyC, typeof(AudibleExternalUrlProvider)));
        check("copies: standing aside, its metadata provider looks nothing up and offers no images, nor an Audible id or link",
            !metadata.HasMetadata && !found.Any() && !((IRemoteImageProvider)provider).Supports(book) && !audibleId.Supports(book) && !audibleLink.GetExternalUrls(book).Any()
            && aside.Lookups.Count == 0, aside.Lookups.Count.ToString());
        asidePendingHold.Dispose(); // read again: the hold ends
        await Task.Delay(300); // past the pending list's read again
        check("copies: standing aside with a combine file held, it never cleans up after a stopped change",
            File.Exists(Path.Combine(asideBook, ".audiobooks-originals", "01 One.mp3")) && File.Exists(Path.Combine(asideBook, "01 One.m4b"))
            && File.Exists(Path.Combine(Path.GetDirectoryName(progressFile)!, "combine-running.json")), null);
        asideFileType?.GetProperty("ReadAgainFirst")?.SetValue(null, TimeSpan.FromSeconds(2));
        asideFileType?.GetProperty("ReadAgainEvery")?.SetValue(null, TimeSpan.FromSeconds(30));
        await asideApp.StopAsync();
        await asideApp.DisposeAsync(); // its stores save what changed as they go
        check("copies: standing aside, it writes nothing (settings, progress, scan state) and changes no user's home settings",
            Files(asideDir) == before && aside.UserUpdates == 0, Files(asideDir) + " users " + aside.UserUpdates);

        // The page edit is asked of every request. Before Jellyfin has given the running copy its instance, which copy runs
        // can't be told and is asked of Jellyfin's plugin manager each time: only for a file the edit changes, with the
        // player on. (The first request builds the routes, whose controllers ask once each.)
        var asks = 0;
        var unsure = Fake<IPluginManager>.Create((m, _) =>
        {
            if (m.Name == nameof(IPluginManager.GetPlugin))
            {
                Interlocked.Increment(ref asks);
            }

            return null;
        });
        var copyE = new PluginCopy("DogEar E").LoadPlugin(pluginDll);
        var unsureDir = NewDir();
        NewPlugin(copyE, PathsIn(unsureDir), jellyfinSerializer, unsure, new List<string>());
        var (unsureApp, unsureBase) = await Host(unsureDir, new Server(users: false), unsure, copyE);
        var edited = await http.GetStringAsync(unsureBase + "/web/index.html");
        var asked = Volatile.Read(ref asks);
        await http.GetAsync(unsureBase + "/web/main.js");
        var askedOtherFile = Volatile.Read(ref asks) - asked;
        SetIn(copyE, nameof(PluginConfiguration.InjectWebClient), false);
        await http.GetAsync(unsureBase + "/web/index.html");
        var askedSwitchedOff = Volatile.Read(ref asks) - asked - askedOtherFile;
        await unsureApp.StopAsync();
        await unsureApp.DisposeAsync();
        check("copies: the page edit asks which copy runs only for a file it changes with the player on (asked of every request)",
            CountOf(edited, Player) == 1 && asked > 0 && askedOtherFile == 0 && askedSwitchedOff == 0, $"{asked} {askedOtherFile} {askedSwitchedOff}");

        // Once the acting copy is uninstalled while the server runs, the other answers Jellyfin's settings API: it saves new
        // settings with its own serializer, which the file then has.
        ((IHasPluginConfiguration)pluginB).UpdateConfiguration(NewSettings(copyB, 25));
        check("copies: the copy that stood aside saves new settings the file then has, without Jellyfin's serializer",
            File.ReadAllText(settingsFile).Contains("<SkipBackSeconds>25</SkipBackSeconds>", StringComparison.Ordinal) && jellyfinSerializer.Uses == 0,
            File.ReadAllText(settingsFile));

        // A settings file that can't be read: the defaults, logged once, the file left as it is. No file yet: the defaults,
        // nothing written.
        var copyD = new PluginCopy("DogEar D").LoadPlugin(pluginDll);
        var linesD = new List<string>();
        var brokenDir = NewDir();
        var brokenFile = SettingsIn(brokenDir);
        File.WriteAllText(brokenFile, "<PluginConfiguration><SkipBackSeconds>");
        IPlugin? runningD = null;
        runningD = NewPlugin(copyD, PathsIn(brokenDir), new JellyfinXmlSerializer(), Manager(() => runningD), linesD);
        check("copies: a settings file that can't be read: the defaults, logged once, the file as it was",
            SkipBackIn(copyD) == 30 && linesD.Count == 1 && linesD[0].StartsWith("Error: DogEar couldn't read its settings file", StringComparison.Ordinal)
            && File.ReadAllText(brokenFile) == "<PluginConfiguration><SkipBackSeconds>", string.Join(" | ", linesD));

        // Until settings are saved, the defaults stay in the plugin: Recently Added's pass doesn't go by them, and nothing saves them over the file. Then both again.
        var brokenServer = new Server(users: true);
        var brokenServices = new ServiceCollection();
        brokenServices.AddLogging();
        brokenServices.AddSingleton(PathsIn(brokenDir));
        brokenServices.AddSingleton(Fake<ILibraryManager>.Create(brokenServer.Answer));
        brokenServices.AddSingleton(Fake<MediaBrowser.Model.IO.IFileSystem>.Create(brokenServer.Answer));
        brokenServices.AddSingleton(Fake<IUserManager>.Create(brokenServer.Answer));
        ((IPluginServiceRegistrator)Activator.CreateInstance(In(copyD, typeof(PluginServiceRegistrator)))!).RegisterServices(brokenServices, Fake<IServerApplicationHost>.Create(brokenServer.Answer));
        await using (var brokenProvider = brokenServices.BuildServiceProvider())
        {
            var integration = brokenProvider.GetRequiredService(In(copyD, typeof(LibraryIntegration)));
            Task Pass() => (Task)integration.GetType().GetMethod(nameof(LibraryIntegration.ApplyAsync), Type.EmptyTypes)!.Invoke(integration, null)!;
            await Pass();
            runningD.GetType().GetMethod(nameof(Plugin.SaveConfiguration), Type.EmptyTypes)!.Invoke(runningD, null);
            check("copies: a settings file that can't be read: no Recently Added pass, and no save of the defaults over it, until settings are saved",
                brokenServer.UserUpdates == 0 && File.ReadAllText(brokenFile) == "<PluginConfiguration><SkipBackSeconds>", brokenServer.UserUpdates + " " + File.ReadAllText(brokenFile));
            ((IHasPluginConfiguration)runningD).UpdateConfiguration(NewSettings(copyD, 27));
            await Pass();
            var savedSince = File.ReadAllText(brokenFile);
            check("copies: once settings are saved, the file has them and the pass runs, the libraries it follows saved",
                brokenServer.UserUpdates == 0 && savedSince.Contains("<SkipBackSeconds>27</SkipBackSeconds>", StringComparison.Ordinal)
                && savedSince.Contains(brokenServer.LibraryId.ToString(), StringComparison.Ordinal), brokenServer.UserUpdates + " " + savedSince);
        }

        var emptyDir = NewDir();
        linesD.Clear();
        runningD = NewPlugin(copyD, PathsIn(emptyDir), new JellyfinXmlSerializer(), Manager(() => runningD), linesD);
        check("copies: no settings file yet: the defaults, nothing logged or written", SkipBackIn(copyD) == 30 && linesD.Count == 0 && Files(emptyDir).Length == 0, Files(emptyDir));

        // A settings file that is a link (to a file kept elsewhere, as a container may mount it): saved in place, so the link
        // stays one and the file it points to has the new settings.
        var linkDir = NewDir();
        var linkFile = SettingsIn(linkDir);
        var linkTarget = Path.Combine(linkDir, "kept-elsewhere.xml");
        File.Move(linkFile, linkTarget);
        File.CreateSymbolicLink(linkFile, linkTarget);
        IPlugin? runningLinked = null;
        runningLinked = NewPlugin(copyD, PathsIn(linkDir), new JellyfinXmlSerializer(), Manager(() => runningLinked), linesD);
        var readThroughLink = SkipBackIn(copyD);
        ((IHasPluginConfiguration)runningLinked).UpdateConfiguration(NewSettings(copyD, 26));
        check("copies: a settings file that is a link is read through it, and saved in place: still a link, the file it points to with the settings",
            readThroughLink == 17 && new FileInfo(linkFile).LinkTarget == linkTarget && File.ReadAllText(linkTarget).Contains("<SkipBackSeconds>26</SkipBackSeconds>", StringComparison.Ordinal),
            readThroughLink + " " + new FileInfo(linkFile).LinkTarget);

        // A save writes the whole file beside it first: in place, a full disk once left the file cut short, and the next
        // start ran on the defaults. A save that can't write that copy (here a folder takes its name) fails and leaves the
        // file as it was; a save that finishes leaves no copy; a file cut short with the copy beside it starts with the
        // copy's settings, and the next save puts them in the file.
        var cutDir = NewDir();
        var cutFile = SettingsIn(cutDir);
        var cutCopy = cutFile + ".saving";
        var cutBefore = File.ReadAllText(cutFile);
        IPlugin? cutter = null;
        cutter = NewPlugin(copyD, PathsIn(cutDir), new JellyfinXmlSerializer(), Manager(() => cutter), linesD);
        Directory.CreateDirectory(cutCopy);
        var copyRefused = false;
        try
        {
            ((IHasPluginConfiguration)cutter).UpdateConfiguration(NewSettings(copyD, 21));
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            copyRefused = true;
        }

        check("copies: a save that can't write the whole file beside it first fails, and leaves the settings file as it was",
            copyRefused && File.ReadAllText(cutFile) == cutBefore, copyRefused + " " + File.ReadAllText(cutFile));
        Directory.Delete(cutCopy);
        ((IHasPluginConfiguration)cutter).UpdateConfiguration(NewSettings(copyD, 22));
        var cutWhole = File.ReadAllText(cutFile);
        check("copies: a save that finishes leaves the settings file alone, with the settings",
            Directory.GetFiles(Path.GetDirectoryName(cutFile)!).Length == 1 && cutWhole.Contains("<SkipBackSeconds>22</SkipBackSeconds>", StringComparison.Ordinal),
            Files(cutDir));
        File.WriteAllText(cutCopy, cutWhole);
        File.WriteAllText(cutFile, cutWhole[..(cutWhole.Length / 2)]);
        linesD.Clear();
        cutter = NewPlugin(copyD, PathsIn(cutDir), new JellyfinXmlSerializer(), Manager(() => cutter), linesD);
        var startedWith = SkipBackIn(copyD);
        cutter.GetType().GetMethod(nameof(Plugin.SaveConfiguration), Type.EmptyTypes)!.Invoke(cutter, null);
        check("copies: a settings file a failed save cut short: the whole copy it wrote beside it, logged once, and the next save puts it in the file",
            startedWith == 22 && linesD.Count == 1 && linesD[0].StartsWith("Warning: DogEar couldn't read its settings file", StringComparison.Ordinal)
            && File.ReadAllText(cutFile) == cutWhole && !File.Exists(cutCopy), startedWith + " " + string.Join(" | ", linesD) + " " + Files(cutDir));

        // No file yet, and only the cut-off copy of a first save that failed: the defaults, as with no file, not the
        // settings-unread state (which holds back Recently Added and every save until an admin saves).
        File.Delete(cutFile);
        File.WriteAllText(cutCopy, cutWhole[..(cutWhole.Length / 2)]);
        linesD.Clear();
        cutter = NewPlugin(copyD, PathsIn(cutDir), new JellyfinXmlSerializer(), Manager(() => cutter), linesD);
        check("copies: no settings file and only a cut-off copy of a first save: the defaults, not unread, a warning",
            SkipBackIn(copyD) == 30 && !(bool)cutter.GetType().GetProperty(nameof(Plugin.SettingsUnread))!.GetValue(cutter)! // a bool property of the plugin
            && linesD.Count == 1 && linesD[0].StartsWith("Warning:", StringComparison.Ordinal), string.Join(" | ", linesD));

        // A whole copy beside no file (a first save that failed in place): the copy's settings. A copy left beside a file that
        // reads (its delete failed): the file's.
        var copyOnlyDir = NewDir();
        var copyOnlyFile = SettingsIn(copyOnlyDir);
        File.Move(copyOnlyFile, copyOnlyFile + ".saving");
        IPlugin? copyOnly = null;
        copyOnly = NewPlugin(copyD, PathsIn(copyOnlyDir), new JellyfinXmlSerializer(), Manager(() => copyOnly), linesD);
        check("copies: no settings file and a whole copy beside it: the copy's settings, read",
            SkipBackIn(copyD) == 17 && !(bool)copyOnly.GetType().GetProperty(nameof(Plugin.SettingsUnread))!.GetValue(copyOnly)!, null);
        var leftDir = NewDir();
        var leftFile = SettingsIn(leftDir);
        File.WriteAllText(leftFile + ".saving", File.ReadAllText(leftFile).Replace("<SkipBackSeconds>17<", "<SkipBackSeconds>23<", StringComparison.Ordinal));
        IPlugin? leftBeside = null;
        leftBeside = NewPlugin(copyD, PathsIn(leftDir), new JellyfinXmlSerializer(), Manager(() => leftBeside), linesD);
        check("copies: a settings file that reads, with a copy left beside it: the file's settings", SkipBackIn(copyD) == 17, SkipBackIn(copyD).ToString(System.Globalization.CultureInfo.InvariantCulture));

        // A save raises ConfigurationChanged once, with the settings saved; a save of nothing throws.
        var changedTo = new List<BasePluginConfiguration>();
        leftBeside.GetType().GetProperty(nameof(Plugin.ConfigurationChanged))!.SetValue(leftBeside, new EventHandler<BasePluginConfiguration>((_, c) => changedTo.Add(c)));
        var savedSettings = NewSettings(copyD, 24);
        ((IHasPluginConfiguration)leftBeside).UpdateConfiguration(savedSettings);
        check("copies: a settings save raises ConfigurationChanged once, with the settings saved",
            changedTo.Count == 1 && ReferenceEquals(changedTo[0], savedSettings) && SkipBackIn(copyD) == 24, changedTo.Count.ToString(System.Globalization.CultureInfo.InvariantCulture));
        var nullThrew = false;
        try
        {
            ((IHasPluginConfiguration)leftBeside).UpdateConfiguration(null!);
        }
        catch (ArgumentNullException)
        {
            nullThrew = true;
        }

        check("copies: a settings save of nothing throws, and changes nothing", nullThrew && changedTo.Count == 1 && SkipBackIn(copyD) == 24, null);

        // Settings changed at the same moment (the settings page open in two browsers, say), and the settings saved as they
        // are (Recently Added's pass saves through Jellyfin's SaveConfiguration()) at the same moment as changes: each time,
        // the file is whole and has the settings the plugin has.
        var raceDir = NewDir();
        IPlugin? racer = null;
        racer = NewPlugin(copyD, PathsIn(raceDir), new JellyfinXmlSerializer(), Manager(() => racer), linesD);
        var racing = (IHasPluginConfiguration)racer;
        var raceFile = Path.Combine(raceDir, "plugins", "configurations", "Jellyfin.Plugin.DogEar.xml");
        (int Broken, int Mismatched) Race(Func<int, Action> thread)
        {
            var (broken, mismatched) = (0, 0);
            for (var round = 0; round < 100; round++)
            {
                using var together = new Barrier(8);
                var savers = Enumerable.Range(0, 8).Select(i =>
                {
                    var save = thread(i);
                    return new Thread(() =>
                    {
                        together.SignalAndWait();
                        save();
                    });
                }).ToList();
                savers.ForEach(t => t.Start());
                savers.ForEach(t => t.Join());
                var saved = System.Text.RegularExpressions.Regex.Match(File.ReadAllText(raceFile), "<SkipBackSeconds>([0-9]+)</SkipBackSeconds>");
                if (!saved.Success)
                {
                    broken++;
                }
                else if (int.Parse(saved.Groups[1].Value, System.Globalization.CultureInfo.InvariantCulture) != SkipBackIn(copyD))
                {
                    mismatched++;
                }
            }

            return (broken, mismatched);
        }

        var changes = Race(i =>
        {
            var settings = NewSettings(copyD, 100 + i);
            return () => racing.UpdateConfiguration(settings);
        });
        check("copies: settings changed at the same moment: each time the file is whole, with the settings the plugin has",
            changes == (0, 0), $"{changes.Broken} broken, {changes.Mismatched} not the plugin's, of 100");
        var saveAsTheyAre = racer.GetType().GetMethod(nameof(Plugin.SaveConfiguration), Type.EmptyTypes)!;
        var saves = Race(i =>
        {
            var settings = NewSettings(copyD, 200 + i);
            return i % 2 == 0 ? () => racing.UpdateConfiguration(settings) : () => saveAsTheyAre.Invoke(racer, null);
        });
        check("copies: settings saved as they are at the same moment as changes: each time the file is whole, with the settings the plugin has",
            saves == (0, 0), $"{saves.Broken} broken, {saves.Mismatched} not the plugin's, of 100");

        // A copy older than the one Jellyfin runs, or of the same version, that stands aside: its warning names the folder to
        // delete to keep it, the running copy's, never its own (Jellyfin keeps the newest copy at its next restart).
        foreach (var (version, says) in new[]
        {
            ("0.9.4.0", "Warning: DogEar 0.9.4.0 stands aside: Jellyfin runs DogEar 0.9.5.0 as well, a newer version. That copy does the work and this one passes everything on. At its next restart Jellyfin deletes this older copy and runs the newer one alone. To keep this older version instead, delete the other copy's folder (/plugins/DogEar_0.9.5.0) while Jellyfin is stopped"),
            ("0.9.5.0", "Warning: DogEar 0.9.5.0 stands aside: Jellyfin runs another copy of the same version as well (/plugins/DogEar_0.9.5.0). That copy does the work and this one passes everything on. At its next restart Jellyfin keeps one of the two and deletes the other. To choose which, delete the other's folder while Jellyfin is stopped, before it starts again: this copy's is " + Path.GetDirectoryName(pluginDll))
        })
        {
            var lines = new List<string>();
            var standing = NewPlugin(copyD, PathsIn(NewDir()), new JellyfinXmlSerializer(), manager, lines); // Jellyfin runs A, 0.9.5.0
            Listed.Add(new LocalPlugin("/plugins/DogEar_" + version, true, new PluginManifest { Id = Plugin.PluginGuid, Name = Plugin.PluginName, Version = version }) { Instance = standing });
            check($"copies: a copy of {version} that stands aside for 0.9.5.0 says to delete the running copy's folder to keep it, not its own",
                StandsAsideIn(copyD) && lines.Count == 1 && lines[0].StartsWith(says, StringComparison.Ordinal), string.Join(" | ", lines));
        }

        // A copy that stands aside never moves a data file aside or saves over one: the running copy decides (R4). A broken
        // file stays in place; a file held at start and moved aside meanwhile (by the running copy) is left alone, with
        // nothing written in its place.
        var asideRoot = NewDir();
        var asideData = Path.Combine(asideRoot, "plugins", "configurations", "Audiobooks");
        Directory.CreateDirectory(asideData);
        File.WriteAllText(Path.Combine(asideData, "progress.json"), "{ broken");
        object NewStore(Assembly copy) => Activator.CreateInstance(In(copy, typeof(ProgressStore)), PathsIn(asideRoot),
            Activator.CreateInstance(typeof(Microsoft.Extensions.Logging.Abstractions.NullLogger<>).MakeGenericType(In(copy, typeof(ProgressStore)))))!;
        var storeType = In(copyD, typeof(ProgressStore));
        void Saved(object store, Guid user)
        {
            storeType.GetMethod(nameof(ProgressStore.Set))!.Invoke(store, new object?[] { user, Guid.NewGuid(), 10L, false, null, null, null, null });
            storeType.GetMethod(nameof(ProgressStore.Flush))!.Invoke(store, null);
        }

        var asideStore = NewStore(copyD);
        Saved(asideStore, Guid.NewGuid());
        check("copies: a copy that stands aside leaves a broken data file in place, and saves nothing over it",
            StandsAsideIn(copyD) && File.ReadAllText(Path.Combine(asideData, "progress.json")) == "{ broken" && Directory.GetFiles(asideData).Length == 1,
            Files(asideRoot));
        ((IDisposable)asideStore).Dispose();

        var fileType = copyD.GetType("Jellyfin.Plugin.DogEar.Storage.JsonFile");
        void Interval(string name, TimeSpan value) => fileType?.GetProperty(name)?.SetValue(null, value);
        Interval("ReadAgainFirst", TimeSpan.FromMilliseconds(50));
        Interval("ReadAgainEvery", TimeSpan.FromMilliseconds(100));
        File.WriteAllText(Path.Combine(asideData, "progress.json"), "{}");
        var asideHold = new FileStream(Path.Combine(asideData, "progress.json"), FileMode.Open, FileAccess.ReadWrite, FileShare.None);
        var heldAside = NewStore(copyD);
        File.Move(Path.Combine(asideData, "progress.json"), Path.Combine(asideData, "progress.json.unreadable-test"));
        asideHold.Dispose();
        Saved(heldAside, Guid.NewGuid());
        await Task.Delay(600); // several reads again
        Saved(heldAside, Guid.NewGuid());
        check("copies: a copy that stands aside writes nothing at a read again that finds its file moved aside",
            !File.Exists(Path.Combine(asideData, "progress.json")) && Directory.GetFiles(asideData).Length == 1, Files(asideRoot));
        ((IDisposable)heldAside).Dispose();
        Interval("ReadAgainFirst", TimeSpan.FromSeconds(2));
        Interval("ReadAgainEvery", TimeSpan.FromSeconds(30));
    }

    private static string NewDir()
    {
        var dir = Directory.CreateTempSubdirectory("dogear-copies-").FullName;
        Temp.Add(dir);
        return dir;
    }

    private static IPluginManager Manager(Func<IPlugin?> running) => Fake<IPluginManager>.Create((m, _) => m.Name switch
    {
        nameof(IPluginManager.GetPlugin) => new LocalPlugin("/plugins/DogEar_0.9.5.0", true,
            new PluginManifest { Id = Plugin.PluginGuid, Name = Plugin.PluginName, Version = "0.9.5.0" }) { Instance = running() },
        "get_Plugins" => Listed.ToArray(),
        _ => null
    });

    private static IApplicationPaths PathsIn(string root) => Fake<IApplicationPaths>.Create((m, _) => m.Name switch
    {
        "get_PluginsPath" => Path.Combine(root, "plugins"),
        "get_PluginConfigurationsPath" => Path.Combine(root, "plugins", "configurations"),
        _ => null
    });

    // The settings file as Jellyfin keeps it, with skip back at 17 s (the default is 30).
    private static string SettingsIn(string root)
    {
        var file = Path.Combine(root, "plugins", "configurations", "Jellyfin.Plugin.DogEar.xml");
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        using var stream = File.Create(file);
        new System.Xml.Serialization.XmlSerializer(typeof(PluginConfiguration)).Serialize(stream, new PluginConfiguration { SkipBackSeconds = 17 });
        return file;
    }

    private static Type In(Assembly copy, Type type) => copy.GetType(type.FullName!, true)!;

    private static IPlugin NewPlugin(Assembly copy, IApplicationPaths paths, IXmlSerializer serializer, IPluginManager manager, List<string> lines) =>
        (IPlugin)Activator.CreateInstance(In(copy, typeof(Plugin)), paths, serializer, manager, Activator.CreateInstance(typeof(Lines<>).MakeGenericType(In(copy, typeof(Plugin))), lines))!;

    // New settings of a copy's own type, skip back at the given seconds.
    private static BasePluginConfiguration NewSettings(Assembly copy, int skipBack)
    {
        var settings = (BasePluginConfiguration)Activator.CreateInstance(In(copy, typeof(PluginConfiguration)))!;
        settings.GetType().GetProperty(nameof(PluginConfiguration.SkipBackSeconds))!.SetValue(settings, skipBack);
        return settings;
    }

    // A copy's number for the last start request (null: none), and how many numbers it has given, read from its own
    // DeviceTurns (each copy loads its own type).
    private static (long? Number, long Given) TurnOfStart(WebApplication app, Assembly copy)
    {
        var type = In(copy, typeof(DeviceTurns));
        var turns = app.Services.GetRequiredService(type);
        var turn = type.GetMethod(nameof(DeviceTurns.Of))!.Invoke(turns, new object?[] { LastStart });
        var given = (long)type.GetField("_sequence", BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(turns)!;
        return ((long?)turn?.GetType().GetProperty(nameof(Turn.Number))!.GetValue(turn), given);
    }

    // Whether a copy's consumers alone put back a book that the Stop of the one before cleared.
    private static bool PutsBack(WebApplication app, Assembly copy)
    {
        var (first, next) = (new AudioBook { Id = Guid.NewGuid() }, new AudioBook { Id = Guid.NewGuid() });
        var session = new LateStopTests.Session(app.Services, In(copy, typeof(LateStopRepair)));
        session.Start(first, "first");
        session.Start(next, "next");
        session.Stop(first, "first");
        return session.Shows != "nothing";
    }

    private static bool StandsAsideIn(Assembly copy) => (bool)In(copy, typeof(Plugin)).GetProperty(nameof(Plugin.StandsAside))!.GetValue(null)!;

    private static int SkipBackIn(Assembly copy)
    {
        var config = In(copy, typeof(Plugin)).GetProperty(nameof(Plugin.Config))!.GetValue(null)!;
        return (int)config.GetType().GetProperty(nameof(PluginConfiguration.SkipBackSeconds))!.GetValue(config)!;
    }

    // Changes a setting the copy's plugin has, as it runs (not saved).
    private static void SetIn(Assembly copy, string setting, object value)
    {
        var config = In(copy, typeof(Plugin)).GetProperty(nameof(Plugin.Config))!.GetValue(null)!;
        config.GetType().GetProperty(setting)!.SetValue(config, value);
    }

    // A copy's scheduled tasks, made as Jellyfin makes them (from the server's services).
    private static List<(IScheduledTask Task, bool IsHidden, bool IsEnabled, bool IsLogged)> Tasks(WebApplication app, Assembly copy) =>
        new[] { typeof(AudiobookScanTask), typeof(NewInSeriesTask) }
            .Select(t => (IScheduledTask)ActivatorUtilities.CreateInstance(app.Services, In(copy, t)))
            .Select(t => t is IConfigurableScheduledTask c ? (t, c.IsHidden, c.IsEnabled, c.IsLogged) : (t, false, true, true))
            .ToList();

    private static int CountOf(string text, string part) => (text.Length - text.Replace(part, string.Empty, StringComparison.Ordinal).Length) / part.Length;

    private static string Files(string root) => string.Join(",", Directory.GetFiles(root, "*", SearchOption.AllDirectories).Order(StringComparer.Ordinal)
        .Select(f => Path.GetRelativePath(root, f) + ":" + File.ReadAllText(f).GetHashCode()));

    // A server with the given copies registered as Jellyfin registers them, Jellyfin's services faked.
    private static async Task<(WebApplication App, string Url)> Host(string root, Server server, IPluginManager manager, params Assembly[] copies)
    {
        var web = NewDir();
        File.WriteAllText(Path.Combine(web, "index.html"), Page);
        File.WriteAllText(Path.Combine(web, "config.json"), WebConfig);
        var host = Fake<IServerApplicationHost>.Create(server.Answer);
        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        var services = builder.Services;
        services.AddResponseCompression();
        services.AddSingleton(PathsIn(root));
        services.AddSingleton(manager);
        services.AddSingleton(host);
        services.AddSingleton(Fake<ILibraryManager>.Create(server.Answer));
        services.AddSingleton(Fake<MediaBrowser.Model.IO.IFileSystem>.Create(server.Answer));
        services.AddSingleton(Fake<IUserManager>.Create(server.Answer));
        services.AddSingleton(Fake<ISessionManager>.Create(server.Answer));
        services.AddSingleton(Fake<IUserDataManager>.Create(server.Answer));
        services.AddSingleton(Fake<IServerConfigurationManager>.Create(server.Answer));
        services.AddSingleton(Fake<IChapterManager>.Create(server.Answer));
        services.AddSingleton(Fake<IImageProcessor>.Create(server.Answer));
        services.AddSingleton(Fake<IProviderManager>.Create(server.Answer));
        services.AddSingleton(Fake<IMediaEncoder>.Create(server.Answer));
        services.AddSingleton(Fake<ILibraryMonitor>.Create(server.Answer));
        // Who sent a request, for the copies' numbering of starts and stops (DeviceTurnsFilter): one signed-in device.
        services.AddHttpContextAccessor();
        services.AddSingleton(Fake<IAuthorizationContext>.Create((m, _) => m.Name == "GetAuthorizationInfo"
            ? Task.FromResult(new AuthorizationInfo { User = StartsBy, Client = "Tests", DeviceId = "two-copies" })
            : throw new NotSupportedException(m.Name)));
        services.Configure<RouteOptions>(o => o.SuppressCheckForUnhandledSecurityMetadata = true); // nobody signs in: only anonymous routes are asked
        foreach (var copy in copies)
        {
            ((IPluginServiceRegistrator)Activator.CreateInstance(In(copy, typeof(PluginServiceRegistrator)))!).RegisterServices(services, host);
        }

        // The metadata sources' web calls, counted instead of made.
        services.AddHttpClient("Audiobooks").ConfigurePrimaryHttpMessageHandler(() => server.Lookups);
        services.AddControllers().ConfigureApplicationPartManager(parts =>
        {
            parts.ApplicationParts.Clear();
            foreach (var copy in copies)
            {
                parts.ApplicationParts.Add(new Microsoft.AspNetCore.Mvc.ApplicationParts.AssemblyPart(copy));
            }

            parts.ApplicationParts.Add(new Microsoft.AspNetCore.Mvc.ApplicationParts.AssemblyPart(typeof(TwoCopies).Assembly)); // JellyfinLatest.cs
        });
        var app = builder.Build();

        // A start request, after the startup filters, as Jellyfin's would: its consumers awaited inside it with the args
        // its event is then raised with (SessionManager.cs 12.4 lines 802-834), kept in LastStart.
        app.Use(async (context, next) =>
        {
            if (!HttpMethods.IsPost(context.Request.Method) || context.Request.Path != "/Sessions/Playing")
            {
                await next(context);
                return;
            }

            var start = new PlaybackStartEventArgs { Session = new SessionInfo(Fake<ISessionManager>.Create((_, _) => null), Microsoft.Extensions.Logging.Abstractions.NullLogger.Instance) { Client = "Tests", DeviceId = "two-copies", UserId = StartsBy.Id } };
            foreach (var consumer in context.RequestServices.GetServices<IEventConsumer<PlaybackStartEventArgs>>())
            {
                await consumer.OnEvent(start);
            }

            LastStart = start;
            context.Response.StatusCode = 204;
        });
        app.UseResponseCompression();
        app.UseStaticFiles(new StaticFileOptions { FileProvider = new PhysicalFileProvider(web), RequestPath = "/web" });
        app.MapControllers();
        await app.StartAsync();
        return (app, app.Urls.First());
    }

    // Jellyfin's services as the plugin uses them, faked: who subscribes to their events, what the plugin changes, and its
    // metadata sources' web calls. One Books library; one user, or none.
    private sealed class Server
    {
        private readonly List<(string Event, Delegate Handler)> _heard = new();
        private readonly bool _users;
        private int _userUpdates;

        public Server(bool users) => _users = users;

        public Guid LibraryId { get; } = Guid.NewGuid();

        public User Listener { get; } = new("listener", "Default", "Default");

        public CountingHandler Lookups { get; } = new();

        public int UserUpdates => _userUpdates;

        // Whether Jellyfin's start-up is done (IServerApplicationHost).
        public bool Ready { get; set; } = true;

        public object? Answer(MethodInfo m, object?[]? a)
        {
            if (m.Name.StartsWith("add_", StringComparison.Ordinal) || m.Name.StartsWith("remove_", StringComparison.Ordinal))
            {
                var handler = (Delegate)a![0]!;
                lock (_heard)
                {
                    if (m.Name[0] == 'a')
                    {
                        _heard.Add((m.Name[4..], handler));
                    }
                    else
                    {
                        _heard.Remove((m.Name[7..], handler));
                    }
                }

                return null;
            }

            switch (m.Name)
            {
                case "get_CoreStartupHasCompleted":
                    return Ready;
                case "GetVirtualFolders":
                    return new List<VirtualFolderInfo> { new() { Name = "Audiobooks", ItemId = LibraryId.ToString("N"), CollectionType = CollectionTypeOptions.books, Locations = new[] { "/media/Audiobooks" } } };
                case "GetUsers":
                    return _users ? new[] { Listener } : Array.Empty<User>();
                case "GetUserDto":
                    return new UserDto { Configuration = new UserConfiguration { LatestItemsExcludes = Array.Empty<Guid>() } };
                case "UpdateConfigurationAsync":
                    Interlocked.Increment(ref _userUpdates);
                    return Task.CompletedTask;
                case "get_Sessions":
                    return new List<SessionInfo>();
                case "GetItemList":
                    return new List<BaseItem>();
            }

            var type = m.ReturnType;
            if (type == typeof(Task))
            {
                return Task.CompletedTask;
            }

            return type.IsValueType && type != typeof(void) ? Activator.CreateInstance(type) : null;
        }

        // Each event and the type listening to it, of one copy's code: "Event:Type", sorted.
        public string Listeners(Assembly copy)
        {
            lock (_heard)
            {
                return string.Join(",", _heard.Where(h => h.Handler.Target?.GetType().Assembly == copy)
                    .Select(h => h.Event + ":" + h.Handler.Target!.GetType().Name).Order(StringComparer.Ordinal));
            }
        }

        // Raises an event of Jellyfin's to everyone listening, as Jellyfin does (a listener's failure is its own).
        public void Raise(string name, object args)
        {
            List<Delegate> listening;
            lock (_heard)
            {
                listening = _heard.Where(h => h.Event == name).Select(h => h.Handler).ToList();
            }

            foreach (var handler in listening)
            {
                try
                {
                    handler.DynamicInvoke(null, args);
                }
                catch (TargetInvocationException)
                {
                }
            }
        }
    }
}

// A copy of the plugin loaded in a context of its own, as Jellyfin's PluginLoadContext loads each plugin folder: the
// plugin's assembly its own, Jellyfin's and ASP.NET Core's shared with the server.
sealed class PluginCopy : AssemblyLoadContext
{
    private Assembly? _own;

    public PluginCopy(string name)
        : base(name)
    {
    }

    public Assembly LoadPlugin(string path) => _own = LoadFromAssemblyPath(path);

    protected override Assembly? Load(AssemblyName name) => name.Name == _own?.GetName().Name ? _own : null;
}

// Jellyfin's settings serializer as 12.4 has it (MyXmlSerializer): one for the server, an XmlSerializer per type name, made
// at its first use; a file opened with FileMode.Create, so emptied, before it is written. Uses: the files it was asked to
// read or write.
sealed class JellyfinXmlSerializer : IXmlSerializer
{
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, System.Xml.Serialization.XmlSerializer> _serializers = new();
    private int _uses;

    public int Uses => _uses;

    public object? DeserializeFromStream(Type type, Stream stream)
    {
        using var reader = System.Xml.XmlReader.Create(stream);
        return For(type).Deserialize(reader);
    }

    public void SerializeToStream(object obj, Stream stream)
    {
        using var writer = new StreamWriter(stream, null, -1, true);
        using var xml = new System.Xml.XmlTextWriter(writer) { Formatting = System.Xml.Formatting.Indented };
        For(obj.GetType()).Serialize(xml, obj);
    }

    public void SerializeToFile(object obj, string file)
    {
        Interlocked.Increment(ref _uses);
        using var stream = new FileStream(file, FileMode.Create, FileAccess.Write);
        SerializeToStream(obj, stream);
    }

    public object? DeserializeFromFile(Type type, string file)
    {
        Interlocked.Increment(ref _uses);
        using var stream = File.OpenRead(file);
        return DeserializeFromStream(type, stream);
    }

    public object? DeserializeFromBytes(Type type, byte[] buffer)
    {
        using var stream = new MemoryStream(buffer, false);
        return DeserializeFromStream(type, stream);
    }

    private System.Xml.Serialization.XmlSerializer For(Type type) => _serializers.GetOrAdd(type.FullName!, _ => new System.Xml.Serialization.XmlSerializer(type));
}

// A logger for any category, another copy's types too: each line as "Level: message", into a list it shares.
sealed class Lines<T> : ILogger<T>
{
    private readonly List<string> _lines;

    public Lines(List<string> lines) => _lines = lines;

    public IDisposable? BeginScope<TState>(TState state)
        where TState : notnull => null;

    public bool IsEnabled(LogLevel logLevel) => true;

    public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
    {
        lock (_lines)
        {
            _lines.Add(logLevel + ": " + formatter(state, exception));
        }
    }
}
