// ---------------- Two copies of the plugin in one server
// Jellyfin 12.4 loads plugins only as it starts (its Restart starts it again in the same process). After an older version
// is installed over a newer one it loads both at the next start, each in a PluginLoadContext of its own: the newer one is
// marked superseded, its folder kept for that, then marked active again since nothing newer is enabled. Both copies'
// hosted services, middleware and controllers are then in the one server. The copy Jellyfin's plugin manager gives for
// the id (the first loaded, which the settings API uses too) acts; the other stands aside. Here each copy is loaded in a
// context of its own the same way, sharing Jellyfin's and ASP.NET Core's assemblies, with Jellyfin's settings serializer
// as 12.4 has it (which neither copy uses: the plugin keeps its settings file itself). After Web Client Fixes' tests of
// the same name.
using System.Net;
using System.Reflection;
using System.Runtime.Loader;
using Jellyfin.Plugin.ServerControlInterface;
using Jellyfin.Plugin.ServerControlInterface.Backups;
using Jellyfin.Plugin.ServerControlInterface.Configuration;
using Jellyfin.Plugin.ServerControlInterface.Web;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Net;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.LiveTv;
using MediaBrowser.Controller.MediaEncoding;
using MediaBrowser.Controller.Net;
using MediaBrowser.Controller.Plugins;
using MediaBrowser.Model.Activity;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;
using MediaBrowser.Model.System;
using MediaBrowser.Model.Tasks;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.ApiExplorer;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Logging;

static class TwoCopies
{
    private const string Page = "<!DOCTYPE html><html><head><title>Jellyfin</title></head><body><script src=\"main.js\"></script></body></html>";

    private static readonly List<string> Temp = new();

    // The plugins Jellyfin's fake plugin manager lists (as folders with a manifest each).
    private static readonly List<LocalPlugin> Listed = new();

    // The settings file's XML, as these tests write and read it.
    private static readonly System.Xml.Serialization.XmlSerializer SettingsXml = new(typeof(PluginConfiguration));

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

    private static string NewDir()
    {
        var dir = Directory.CreateTempSubdirectory("sci-copies-").FullName;
        Temp.Add(dir);
        return dir;
    }

    private static async Task Checks(Action<string, bool, string?> check)
    {
        RunningCopyChecks(check);
        var (copiesDir, manager, copyA, copyB, pluginA) = StandAsideChecks(check);
        await ServerChecks(check, copiesDir, manager, copyA, copyB, pluginA);
        await SettingsFileChecks(check);
    }

    // Which copy Jellyfin runs, as its plugin manager gives it; every controller marked to answer only there.
    private static void RunningCopyChecks(Action<string, bool, string?> check)
    {
        var self = Fake<IPlugin>.Of((_, _) => null);
        var other = Fake<IPlugin>.Of((_, _) => null);
        var changing = Fake<IPluginManager>.Of((_, _) => throw new InvalidOperationException("Collection was modified"));
        bool? IsCurrentIn(IPluginManager manager, IPlugin self) => Plugin.IsCurrentCopy(Plugin.RunningCopy(manager), self);
        check("copies: the copy Jellyfin runs is the one its plugin manager gives; can't tell with no plugin, no instance yet, or its list changing",
            IsCurrentIn(Manager(() => self), self) == true && IsCurrentIn(Manager(() => other), self) == false
            && IsCurrentIn(Fake<IPluginManager>.Of((_, _) => null), self) is null && IsCurrentIn(Manager(() => null), self) is null
            && Plugin.RunningCopy(changing) is null && IsCurrentIn(changing, self) is null, null);
        var unmarked = typeof(Plugin).Assembly.GetTypes().Where(t => typeof(Microsoft.AspNetCore.Mvc.ControllerBase).IsAssignableFrom(t)
            && !t.IsDefined(typeof(Jellyfin.Plugin.ServerControlInterface.Api.CurrentCopyAttribute), true)).Select(t => t.Name).ToList();
        check("copies: every controller answers only in the copy Jellyfin runs ([CurrentCopy])", unmarked.Count == 0, string.Join(",", unmarked));
        check("copies: a plugin alone (no instance: these tests) never stands aside", !Plugin.StandsAside, null);
    }

    // Two copies loaded apart with one settings file, as Jellyfin loads them: the one it runs acts, the other stands aside
    // and says so (and an older copy standing aside instead), both read the file, only the acting one offers its pages, and
    // the one standing aside still saves new settings. Its folder, Jellyfin's plugin manager and the copies, for the server.
    private static (string Dir, IPluginManager Manager, Assembly CopyA, Assembly CopyB, IPlugin PluginA) StandAsideChecks(Action<string, bool, string?> check)
    {
        var copiesDir = NewDir();
        var settingsFile = SettingsIn(copiesDir);
        var settingsSaved = File.ReadAllText(settingsFile);
        var jellyfinSerializer = new JellyfinXmlSerializer(); // one for the server, as Jellyfin has
        var pluginDll = typeof(Plugin).Assembly.Location;
        var copyA = new PluginCopy("SCI A").LoadPlugin(pluginDll);
        var copyB = new PluginCopy("SCI B").LoadPlugin(pluginDll);
        var linesA = new List<string>();
        var linesB = new List<string>();
        IPlugin? running = null;
        var manager = Manager(() => running);
        var pluginA = NewPlugin(copyA, PathsIn(copiesDir), jellyfinSerializer, manager, linesA);
        var pluginB = NewPlugin(copyB, PathsIn(copiesDir), jellyfinSerializer, manager, linesB);
        check("copies: two copies loaded apart, as Jellyfin loads them", pluginA.GetType() != pluginB.GetType() && pluginA.GetType() != typeof(Plugin), null);
        check("copies: before Jellyfin has given either copy its instance, both act (as a plugin alone does) and look again later",
            !StandsAsideIn(copyA) && !StandsAsideIn(copyB) && linesA.Count == 0 && linesB.Count == 0, null);
        running = pluginA;
        Listed.Add(Listing("0.1.0.1", pluginB));
        var asideOnce = StandsAsideIn(copyB) && StandsAsideIn(copyB) && !StandsAsideIn(copyA);
        // The way back names the newer copy's folder, here this one's: the next start keeps the newer copy and deletes
        // the older (Jellyfin 12.4's Emby.Server.Implementations/Plugins/PluginManager.cs:812-850), and the dashboard's
        // Plugins page shows only the copy that runs (one card per plugin, the first entry: jellyfin-web 12.4's
        // src/apps/dashboard/features/plugins/api/pluginInfo.ts:8-25; the older copy is listed first).
        check("copies: the copy Jellyfin runs acts, the other stands aside, and says so once, with both versions, the one the next start keeps, and its folder", asideOnce && linesA.Count == 0 && linesB.Count == 1
            && linesB[0].StartsWith("Warning: Server Control Interface 0.1.0.1 stands aside: Jellyfin runs Server Control Interface 0.1.0.0 as well", StringComparison.Ordinal)
            && linesB[0].Contains("At its next start Jellyfin deletes the older copy and runs 0.1.0.1 alone", StringComparison.Ordinal)
            && linesB[0].Contains("delete the newer copy's folder (" + Path.GetDirectoryName(pluginDll) + ")", StringComparison.Ordinal), string.Join(" | ", linesB));
        // Should the older copy stand aside instead, the newer one is still the one kept: the warning names it, and its folder.
        var copyOlder = new PluginCopy("SCI older").LoadPlugin(pluginDll);
        var linesOlder = new List<string>();
        var pluginOlder = NewPlugin(copyOlder, PathsIn(NewDir()), new JellyfinXmlSerializer(), manager, linesOlder);
        Listed.Add(Listing("0.0.9.0", pluginOlder));
        check("copies: an older copy standing aside names the newer one as the one the next start keeps, and the newer one's folder", StandsAsideIn(copyOlder) && linesOlder.Count == 1
            && linesOlder[0].Contains("At its next start Jellyfin deletes the older copy and runs 0.1.0.0 alone", StringComparison.Ordinal)
            && linesOlder[0].Contains("delete the newer copy's folder (/plugins/Server Control Interface_0.1.0.0)", StringComparison.Ordinal), string.Join(" | ", linesOlder));
        check("copies: both read the settings file (countdown 9 minutes), neither through Jellyfin's serializer; the file as it was",
            CountdownIn(copyA) == 9 && CountdownIn(copyB) == 9 && jellyfinSerializer.Uses == 0 && File.ReadAllText(settingsFile) == settingsSaved, CountdownIn(copyA) + "/" + CountdownIn(copyB));
        check("copies: only the copy that acts offers its pages (the dashboard lists every copy's)",
            ((IHasWebPages)pluginA).GetPages().Count() == 6 && !((IHasWebPages)pluginB).GetPages().Any(), null);
        var pages = string.Join(" | ", ((IHasWebPages)pluginA).GetPages().Select(p => $"{p.Name}, {p.DisplayName}, {p.EmbeddedResourcePath}, {p.EnableInMainMenu}, {p.MenuSection}, {p.MenuIcon}"));
        check("copies: the pages, each in the dashboard's Server menu with its icon",
            pages == "Server Control Interface, Server Control Interface, Jellyfin.Plugin.ServerControlInterface.Configuration.configPage.html, True, server, settings_power"
                + " | ServerControlSessions, Sessions, Jellyfin.Plugin.ServerControlInterface.Configuration.sessionsPage.html, True, server, cast_connected"
                + " | ServerControlHealth, Server health, Jellyfin.Plugin.ServerControlInterface.Configuration.healthPage.html, True, server, monitor_heart"
                + " | ServerControlLog, Server log, Jellyfin.Plugin.ServerControlInterface.Configuration.logPage.html, True, server, receipt_long"
                + " | ServerControlUpdates, Updates, Jellyfin.Plugin.ServerControlInterface.Configuration.updatesPage.html, True, server, system_update_alt"
                + " | ServerControlBackups, Settings backups, Jellyfin.Plugin.ServerControlInterface.Configuration.backupsPage.html, True, server, settings_backup_restore", pages);
        var beneath = ((IHasWebPages)pluginA).GetPages().Count(p => p.Name.StartsWith("ServerControl", StringComparison.Ordinal));
        check("copies: the page script knows how many of them go beneath Dashboard (sci.js, MENU_PAGES)",
            System.Text.Encoding.UTF8.GetString(PageScript.Get()!.Plain).Contains($"var MENU_PAGES = {beneath};", StringComparison.Ordinal), beneath.ToString());

        // Once the acting copy is uninstalled while the server runs, the other answers Jellyfin's settings API: it saves
        // new settings with its own serializer, which the file then has.
        ((IHasPluginConfiguration)pluginB).UpdateConfiguration(SettingsWith(copyB, 12));
        check("copies: the copy that stood aside saves new settings the file then has, without Jellyfin's serializer",
            File.ReadAllText(settingsFile).Contains("<CountdownMinutes>12</CountdownMinutes>", StringComparison.Ordinal) && jellyfinSerializer.Uses == 0, File.ReadAllText(settingsFile));
        return (copiesDir, manager, copyA, copyB, pluginA);
    }

    // The two copies in one server, the one standing aside alone in a server, and a copy that learns only after starting
    // that it stands aside.
    private static async Task ServerChecks(Action<string, bool, string?> check, string copiesDir, IPluginManager manager, Assembly copyA, Assembly copyB, IPlugin pluginA)
    {
        using var http = new HttpClient();

        // In one server, as Jellyfin registers them (each copy's PluginServiceRegistrator): B first, so its middleware is
        // outermost and sees every request first. Only the plugins' own controllers.
        var (both, bothBase) = await Host(Web(), PathsIn(copiesDir), manager, [copyB, copyA]);
        var page = await http.GetStringAsync(bothBase + "/web/index.html");
        check("copies: the page has one script tag, with the acting copy's settings", CountOf(page, ScriptInjectionStartupFilter.ScriptPath) == 1, page);
        var line = await http.GetAsync(bothBase + "/ServerControlInterface/Maintenance");
        check("copies: the API answers (both copies' routes, the one standing aside left out: not ambiguous)", line.StatusCode == HttpStatusCode.OK, line.StatusCode.ToString());
        var described = both.Services.GetRequiredService<IApiDescriptionGroupCollectionProvider>().ApiDescriptionGroups.Items
            .SelectMany(g => g.Items).Select(d => d.HttpMethod + " " + d.RelativePath).Where(d => d.Contains("ServerControlInterface/", StringComparison.Ordinal)).ToList();
        check("copies: the API description has each of the plugin's routes once (the copy standing aside left out)",
            described.Count > 0 && described.Count == described.Distinct().Count() && described.Contains("GET ServerControlInterface/Maintenance"), string.Join(" | ", described));
        var history = StateFolder(copiesDir);
        await Until(() => File.Exists(Path.Combine(history, "history.json"))); // the restart service's first tick notes this start

        await both.StopAsync();
        await both.DisposeAsync();
        check("copies: the acting copy's restart service ran (this start in the history, the stop noted)",
            File.Exists(Path.Combine(history, "history.json")) && File.Exists(Path.Combine(history, "stopping.json")), string.Join(",", Directory.Exists(history) ? Directory.GetFiles(history).Select(Path.GetFileName) : Array.Empty<string?>()));
        var settingsCopies = SettingsBackupService.FolderIn(PathsIn(copiesDir));
        check("copies: the acting copy's settings backup ran (one copy, as the server stopped)", Directory.Exists(settingsCopies) && Directory.GetFiles(settingsCopies).Length == 1, Files(copiesDir));

        // The copy that stands aside alone in a server (its own folders), with maintenance mode on in its file: nothing it
        // does shows, and it writes nothing.
        var asideDir = NewDir();
        StateFile(asideDir, "maintenance.json", "{\"on\":true,\"message\":\"Back soon\",\"mode\":\"now\",\"by\":\"admin\"}");
        SettingsIn(asideDir); // for the settings backup to copy, did it act
        var before = Files(asideDir);
        var (aside, asideBase) = await Host(Web(), PathsIn(asideDir), manager, [copyB]);
        check("copies: standing aside, the page goes out as Jellyfin's", await http.GetStringAsync(asideBase + "/web/index.html") == Page, null);
        var asideApi = await http.GetAsync(asideBase + "/ServerControlInterface/Maintenance");
        check("copies: standing aside, its controllers are left out", asideApi.StatusCode == HttpStatusCode.NotFound, asideApi.StatusCode.ToString());
        var asideGate = await http.SendAsync(new HttpRequestMessage(HttpMethod.Get, asideBase + "/UserViews") { Headers = { { "X-Emby-Token", "viewer" } } });
        check("copies: standing aside, its maintenance gate lets requests by", asideGate.StatusCode == HttpStatusCode.NotFound && !asideGate.Headers.Contains("X-Sci-Maintenance"), asideGate.StatusCode.ToString());
        await aside.StopAsync(); // a copy standing aside starts no timer: nothing to wait for
        await aside.DisposeAsync();
        (aside, asideBase) = await Host(Web(), PathsIn(asideDir), manager, [copyB], ready: () => false);
        using (var atOnce = new CancellationTokenSource(TimeSpan.FromSeconds(5)))
        {
            var held = Task.WhenAll(new[] { $"/Videos/{Playback.Item}/stream.mp4", "/" + ScriptInjectionStartupFilter.ScriptPath }.Select(path => http.GetAsync(asideBase + path, atOnce.Token)));
            var passed = await held.ContinueWith(t => t.IsCompletedSuccessfully && t.Result.All(r => r.StatusCode == HttpStatusCode.ServiceUnavailable), TaskScheduler.Default);
            check("copies: standing aside, it holds no request while Jellyfin starts", passed, null);
        }

        await aside.StopAsync();
        await aside.DisposeAsync();
        check("copies: standing aside, its services write nothing (no history, no stop noted, no settings copied, maintenance as it was)", Files(asideDir) == before, Files(asideDir));

        // A copy that couldn't tell at start (Jellyfin hadn't given the running copy its instance yet) starts its timers, and
        // stands aside from their first tick once it can tell: no history, no stop noted, no failing task.
        var lateDir = NewDir();
        var copyD = new PluginCopy("SCI D").LoadPlugin(typeof(Plugin).Assembly.Location);
        IPlugin? runningD = null;
        var managerD = Manager(() => runningD);
        var linesD = new List<string>();
        var pluginD = NewPlugin(copyD, PathsIn(lateDir), new JellyfinXmlSerializer(), managerD, linesD);
        SettingsIn(lateDir);
        var lateBefore = Files(lateDir);
        EventHandler<TaskCompletionEventArgs>? completed = null;
        var following = Fake<ITaskManager>.Of((m, args) =>
        {
            completed = m.Name == "add_TaskCompleted" ? completed + (EventHandler<TaskCompletionEventArgs>)args![0]! : completed;
            return m.Name == "get_ScheduledTasks" ? Array.Empty<IScheduledTaskWorker>() : null;
        });
        var (late, _) = await Host(Web(), PathsIn(lateDir), managerD, [copyD], s => s.AddSingleton(following));
        runningD = pluginA; // another copy, known from now on
        var failedTask = Fake<IScheduledTaskWorker>.Of((m, _) => m.Name is "get_Id" or "get_Name" ? "scan" : null);
        completed!(null, new TaskCompletionEventArgs(failedTask, new TaskResult { Status = TaskCompletionStatus.Failed, EndTimeUtc = DateTime.UtcNow }));
        await Task.Delay(1300); // past the restart service's first tick
        await late.StopAsync();
        await late.DisposeAsync();
        check("copies: a copy that learns only after starting that it stands aside writes nothing from then on", Files(lateDir) == lateBefore, Files(lateDir));
        check("copies: a copy missing from Jellyfin's plugin list names its assembly's version",
            linesD.Count(l => l.Contains("stands aside", StringComparison.Ordinal)) == 1 && linesD.Any(l => l.StartsWith("Warning: Server Control Interface " + pluginD.Version + " stands aside", StringComparison.Ordinal)),
            string.Join(" | ", linesD));
    }

    // The settings file, each copy alone with its own: written beside the file and moved over it (in place only where
    // that can't be done), what runs is what it holds, and one that can't be read or isn't there yet.
    private static async Task SettingsFileChecks(Action<string, bool, string?> check)
    {
        var pluginDll = typeof(Plugin).Assembly.Location;

        // The settings file is written beside the file and moved over it; through a link, beside the file the link
        // points to, so the link stays one, that file stays where it is, and nothing is left beside either. In place,
        // as Jellyfin writes it (MyXmlSerializer.cs:72-78), only where that can't be done: a folder it can't write in,
        // a name too long for a temporary name beside it (below), or a file mounted on its own into a container, where
        // a rename over it fails (that needs mount: not checked here).
        var copyE = new PluginCopy("SCI E").LoadPlugin(pluginDll);
        var linkedDir = NewDir();
        var linkedFile = SettingsIn(linkedDir);
        var linkTarget = Path.Combine(NewDir(), "settings.xml");
        File.Move(linkedFile, linkTarget);
        File.CreateSymbolicLink(linkedFile, linkTarget);
        ((IHasPluginConfiguration)Alone(copyE, linkedDir)).UpdateConfiguration(SettingsWith(copyE, 13));
        var beside = Directory.GetFiles(Path.GetDirectoryName(linkedFile)!).Concat(Directory.GetFiles(Path.GetDirectoryName(linkTarget)!)).ToList();
        check("copies: a save writes through a linked settings file, and leaves nothing beside it or the file it links to",
            new FileInfo(linkedFile).LinkTarget == linkTarget && File.ReadAllText(linkTarget).Contains("<CountdownMinutes>13</CountdownMinutes>", StringComparison.Ordinal)
            && beside.Count == 2, new FileInfo(linkedFile).LinkTarget + " " + string.Join(",", beside));

        // A plain settings file is replaced whole: the new one written beside it, flushed, and moved over it, so a save
        // cut off (a full disk, a power cut) leaves the old one. A handle opened before the save still reads the old file.
        var plainDir = NewDir();
        var plainFile = SettingsIn(plainDir);
        string held;
        using (var old = new FileStream(plainFile, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        {
            ((IHasPluginConfiguration)Alone(copyE, plainDir)).UpdateConfiguration(SettingsWith(copyE, 16));
            held = new StreamReader(old).ReadToEnd();
        }

        var besidePlain = Directory.GetFiles(Path.GetDirectoryName(plainFile)!);
        check("copies: a save replaces a plain settings file whole (a new file moved over it), and leaves nothing beside it",
            held.Contains("<CountdownMinutes>9</CountdownMinutes>", StringComparison.Ordinal) && File.ReadAllText(plainFile).Contains("<CountdownMinutes>16</CountdownMinutes>", StringComparison.Ordinal)
            && besidePlain.Length == 1, (held.Contains("<CountdownMinutes>16<", StringComparison.Ordinal) ? "written in place " : string.Empty) + string.Join(",", besidePlain.Select(Path.GetFileName)));

        // A save that fails (here the settings path is a folder) puts back the settings that ran: what runs is what the
        // file holds.
        var failingDir = NewDir();
        var failing = (IHasPluginConfiguration)Alone(copyE, failingDir);
        Directory.CreateDirectory(Path.Combine(failingDir, "plugins", "configurations", "Jellyfin.Plugin.ServerControlInterface.xml"));
        string? failed = null;
        try
        {
            failing.UpdateConfiguration(SettingsWith(copyE, 17));
        }
        catch (Exception ex)
        {
            failed = ex.GetType().Name;
        }

        check("copies: a save that fails throws, and puts back the settings that ran", failed is not null && Countdown(failing.Configuration) == 5, $"{failed ?? "no error"}, {Countdown(failing.Configuration)} running");

        // A save keeps the settings file's mode (one made private stays private). Here 0740, which no umask gives a new
        // file (made 0666 less the umask: never an execute bit), so a save that kept no mode can't pass by chance (as
        // 0600 did under umask 077).
        if (!OperatingSystem.IsWindows())
        {
            var privateDir = NewDir();
            var privateFile = SettingsIn(privateDir);
            const UnixFileMode Private = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute | UnixFileMode.GroupRead;
            File.SetUnixFileMode(privateFile, Private);
            ((IHasPluginConfiguration)Alone(copyE, privateDir)).UpdateConfiguration(SettingsWith(copyE, 14));
            check("copies: a save keeps the settings file's mode",
                File.ReadAllText(privateFile).Contains("<CountdownMinutes>14</CountdownMinutes>", StringComparison.Ordinal) && File.GetUnixFileMode(privateFile) == Private, File.GetUnixFileMode(privateFile).ToString());
        }

        // Where the new settings can't be written beside the file (in a server, a folder it can't write in; here a name too
        // long for a temporary name beside it, which root can't get past either), they are written in place, through the link.
        var longDir = NewDir();
        var longLink = SettingsIn(longDir);
        var longTarget = Path.Combine(NewDir(), new string('s', 230) + ".xml");
        File.Move(longLink, longTarget);
        File.CreateSymbolicLink(longLink, longTarget);
        ((IHasPluginConfiguration)Alone(copyE, longDir)).UpdateConfiguration(SettingsWith(copyE, 15));
        var besideLong = Directory.GetFiles(Path.GetDirectoryName(longTarget)!);
        check("copies: where the new settings can't be written beside the settings file, they are written in place, through its link",
            new FileInfo(longLink).LinkTarget == longTarget && File.ReadAllText(longTarget).Contains("<CountdownMinutes>15</CountdownMinutes>", StringComparison.Ordinal) && besideLong.Length == 1,
            string.Join(",", besideLong.Select(Path.GetFileName)));

        // What runs is what the file holds: each save sets the settings and writes them in one turn, so saves at the same
        // moment can't leave the server on one and the file on the other (Jellyfin's UpdateConfiguration sets them outside
        // its save lock: BasePluginOfT.cs:163-169).
        var savesDir = NewDir();
        var savesFile = SettingsIn(savesDir);
        var saves = (IHasPluginConfiguration)Alone(copyE, savesDir);
        int inFile = 0, inMemory = 0;
        for (var round = 0; round < 40 && inFile == inMemory; round++)
        {
            await Task.WhenAll(Enumerable.Range(0, 8).Select(i => Task.Run(() => saves.UpdateConfiguration(SettingsWith(copyE, 20 + i)))));
            using (var file = File.OpenRead(savesFile))
            {
                inFile = ((PluginConfiguration)SettingsXml.Deserialize(file)!).CountdownMinutes;
            }

            inMemory = Countdown(saves.Configuration);
        }

        check("copies: after saves at the same moment, the settings running are the ones in the file", inFile == inMemory, inFile + " in the file, " + inMemory + " running");

        // A message with a control character (pasted from elsewhere): what was saved is read back, not taken for a file
        // that can't be read (which would lose every setting at the next start).
        var controlDir = NewDir();
        var control = (PluginConfiguration)Activator.CreateInstance(typeof(PluginConfiguration))!;
        control.CountdownMinutes = 18;
        control.ViewerMessage = "Back\u000b soon";
        ((IHasPluginConfiguration)Alone(typeof(Plugin).Assembly, controlDir)).UpdateConfiguration(control);
        var controlLines = new List<string>();
        var reread = (PluginConfiguration)((IHasPluginConfiguration)Alone(typeof(Plugin).Assembly, controlDir, controlLines)).Configuration;
        check("copies: a message for viewers with a control character is read back with the other settings at the next start",
            reread is { CountdownMinutes: 18, ViewerMessage: "Back\u000b soon" } && controlLines.Count == 0, $"{reread.CountdownMinutes} {string.Join(" | ", controlLines)}");

        // A settings file that can't be read: the defaults, logged once, the file left as it is. No file yet: the
        // defaults, nothing written.
        var copyC = new PluginCopy("SCI C").LoadPlugin(pluginDll);
        var linesC = new List<string>();
        var brokenDir = NewDir();
        var brokenFile = SettingsIn(brokenDir);
        File.WriteAllText(brokenFile, "<PluginConfiguration><CountdownMinutes>");
        Alone(copyC, brokenDir, linesC);
        check("copies: a settings file that can't be read: the defaults, logged once, the file as it was",
            CountdownIn(copyC) == 5 && linesC.Count == 1 && linesC[0].StartsWith("Error: Server Control Interface couldn't read its settings file", StringComparison.Ordinal)
            && File.ReadAllText(brokenFile) == "<PluginConfiguration><CountdownMinutes>", string.Join(" | ", linesC));
        var emptyDir = NewDir();
        linesC.Clear();
        Alone(copyC, emptyDir, linesC);
        check("copies: no settings file yet: the defaults, nothing logged or written", CountdownIn(copyC) == 5 && linesC.Count == 0 && Files(emptyDir).Length == 0, Files(emptyDir));

        // Saved before the health alerts (0.1.0.0) with the dialog and the card both off, nothing was added to the page:
        // the alerts (which add the script) load off. With one part on, or once saved with the switch, as saved.
        bool AlertsFrom(string settings)
        {
            var dir = NewDir();
            var file = SettingsIn(dir);
            File.WriteAllText(file, settings);
            var config = In(copyC, typeof(Plugin)).GetProperty(nameof(Plugin.Config))!;
            Alone(copyC, dir);
            var loaded = config.GetValue(null)!;
            return (bool)loaded.GetType().GetProperty(nameof(PluginConfiguration.HealthAlerts))!.GetValue(loaded)!;
        }

        const string Before = "<?xml version=\"1.0\"?><PluginConfiguration><ReplaceRestartButton>false</ReplaceRestartButton><ShowRestartCard>false</ShowRestartCard>{0}</PluginConfiguration>";
        var upgraded = AlertsFrom(Before.Replace("{0}", string.Empty, StringComparison.Ordinal));
        var oneOn = AlertsFrom(Before.Replace("<ShowRestartCard>false", "<ShowRestartCard>true", StringComparison.Ordinal).Replace("{0}", string.Empty, StringComparison.Ordinal));
        var savedOn = AlertsFrom(Before.Replace("{0}", "<HealthAlerts>true</HealthAlerts>", StringComparison.Ordinal));
        check("settings: from before the health alerts, with the dialog and the card off: the alerts off, so nothing is added to the page unasked",
            !upgraded && oneOn && savedOn, $"both off {upgraded}, one on {oneOn}, saved on {savedOn}");
    }

    private static IPluginManager Manager(Func<IPlugin?> running) => Fake<IPluginManager>.Of((m, _) => m.Name switch
    {
        nameof(IPluginManager.GetPlugin) => Listing("0.1.0.0", running()),
        "get_Plugins" => Listed.ToArray(),
        _ => null
    });

    // The plugin as Jellyfin's plugin manager lists a version of it, in its folder, with the copy loaded from there.
    private static LocalPlugin Listing(string version, IPlugin? instance) =>
        new("/plugins/Server Control Interface_" + version, true, new PluginManifest { Id = Plugin.PluginGuid, Name = Plugin.PluginName, Version = version }) { Instance = instance };

    // A copy alone, with its own folders and its own plugin manager, which gives it as the copy Jellyfin runs.
    private static IPlugin Alone(Assembly copy, string dir, List<string>? lines = null)
    {
        IPlugin? running = null;
        running = NewPlugin(copy, PathsIn(dir), new JellyfinXmlSerializer(), Manager(() => running), lines ?? new List<string>());
        return running;
    }

    internal static IServerApplicationPaths PathsIn(string root) => Fake<IServerApplicationPaths>.Of((m, _) => m.Name switch
    {
        "get_DefaultUserViewsPath" => Path.Combine(root, "root", "default"),
        "get_DataPath" => Path.Combine(root, "data"),
        "get_ConfigurationDirectoryPath" => Path.Combine(root, "config"),
        "get_PluginsPath" => Path.Combine(root, "plugins"),
        "get_PluginConfigurationsPath" => Path.Combine(root, "plugins", "configurations"),
        "get_LogDirectoryPath" => Path.Combine(root, "log"),
        _ => null
    });

    // The folder of the plugin's own files (maintenance.json, history.json, stopping.json, failing-tasks.json) under PathsIn's folders.
    internal static string StateFolder(string root) => Path.Combine(root, "plugins", "configurations", "ServerControlInterface");

    // One of the plugin's own files, written as given (its folder made).
    internal static void StateFile(string root, string name, string text)
    {
        Directory.CreateDirectory(StateFolder(root));
        File.WriteAllText(Path.Combine(StateFolder(root), name), text);
    }

    // The settings file as Jellyfin keeps it, with the countdown at 9 minutes (the default is 5).
    private static string SettingsIn(string root)
    {
        var file = Path.Combine(root, "plugins", "configurations", "Jellyfin.Plugin.ServerControlInterface.xml");
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        using var stream = File.Create(file);
        SettingsXml.Serialize(stream, new PluginConfiguration { CountdownMinutes = 9 });
        return file;
    }

    private static Type In(Assembly copy, Type type) => copy.GetType(type.FullName!, true)!;

    private static IPlugin NewPlugin(Assembly copy, IApplicationPaths paths, IXmlSerializer serializer, IPluginManager manager, List<string> lines) =>
        (IPlugin)Activator.CreateInstance(In(copy, typeof(Plugin)), paths, serializer, manager, Activator.CreateInstance(typeof(Lines<>).MakeGenericType(In(copy, typeof(Plugin))), lines))!;

    private static bool StandsAsideIn(Assembly copy) => (bool)In(copy, typeof(Plugin)).GetProperty(nameof(Plugin.StandsAside))!.GetValue(null)!;

    private static int CountdownIn(Assembly copy) => Countdown(In(copy, typeof(Plugin)).GetProperty(nameof(Plugin.Config))!.GetValue(null)!);

    // The countdown minutes of settings of any copy's type.
    private static int Countdown(object config) => (int)config.GetType().GetProperty(nameof(PluginConfiguration.CountdownMinutes))!.GetValue(config)!;

    // New settings of a copy's own type, with the countdown at the given minutes.
    private static BasePluginConfiguration SettingsWith(Assembly copy, int minutes)
    {
        var settings = Activator.CreateInstance(In(copy, typeof(PluginConfiguration)))!;
        settings.GetType().GetProperty(nameof(PluginConfiguration.CountdownMinutes))!.SetValue(settings, minutes);
        return (BasePluginConfiguration)settings;
    }

    private static int CountOf(string text, string part) => (text.Length - text.Replace(part, string.Empty, StringComparison.Ordinal).Length) / part.Length;

    private static string Files(string root) => string.Join(",", Directory.GetFiles(root, "*", SearchOption.AllDirectories).Order(StringComparer.Ordinal)
        .Select(f => Path.GetRelativePath(root, f) + ":" + File.ReadAllText(f).GetHashCode()));

    // jellyfin-web's folder, with this page as its index.html.
    private static string Web()
    {
        var web = NewDir();
        File.WriteAllText(Path.Combine(web, "index.html"), Page);
        return web;
    }

    // The server's id in Host's.
    internal const string ServerId = "0123456789abcdef0123456789abcdef";

    // A server with the given copies registered as Jellyfin registers them, Jellyfin's services faked, serving the web
    // folder as Jellyfin does (its response compression, /web/ as index.html, no-cache). What `outside` registers goes in
    // ahead of the copies, what `inside` registers after them: a startup filter registered first wraps the ones after it.
    // `ready`: whether its start is complete (always, by default); until it is, most requests get Jellyfin's 503. IndexPage, MaintenanceGate and Playback use it too.
    internal static async Task<(WebApplication App, string Url)> Host(string web, IServerApplicationPaths paths, IPluginManager manager, Assembly[] copies, Action<IServiceCollection>? outside = null,
        Action<IServiceCollection>? inside = null, Func<bool>? ready = null, params Assembly[] controllers)
    {
        var server = Fake<IServerApplicationHost>.Of((m, _) => m.Name switch
        {
            "get_ApplicationVersion" => new Version(12, 4, 0),
            "get_CoreStartupHasCompleted" => ready is null || ready(),
            "get_SystemId" => ServerId,
            _ => null
        });
        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        var services = builder.Services;
        services.AddResponseCompression(); // as Jellyfin registers it: its defaults, so nothing over HTTPS
        services.AddSingleton<IApplicationPaths>(paths);
        services.AddSingleton(paths);
        services.AddSingleton(manager);
        services.AddSingleton(server);
        services.AddSingleton(Fake<ISystemManager>.Of((_, _) => null));
        services.AddSingleton(Fake<ITaskManager>.Of((m, _) => m.Name == "get_ScheduledTasks" ? Array.Empty<IScheduledTaskWorker>() : null));
        services.AddSingleton(Fake<IRecordingsManager>.Of((_, _) => null));
        services.AddSingleton(Services.NoSessions);
        services.AddSingleton(Fake<IUserManager>.Of((_, _) => null));
        services.AddSingleton(Fake<IActivityManager>.Of((_, _) => null));
        services.AddSingleton(Fake<IEventManager>.Of((_, _) => null));
        services.AddHttpContextAccessor();
        services.AddSingleton(Fake<IMediaEncoder>.Of((_, _) => null));
        // Every token is a viewer's, not an administrator's: the one kind of request maintenance mode refuses.
        services.AddSingleton(Fake<IAuthorizationContext>.Of((_, _) => Task.FromResult(new AuthorizationInfo { IsAuthenticated = true, DeviceId = "viewer-tv" })));
        services.AddSingleton(Fake<IServerConfigurationManager>.Of((m, _) => m.Name == "GetConfiguration" ? new NetworkConfiguration() : null));
        outside?.Invoke(services);
        foreach (var copy in copies)
        {
            ((IPluginServiceRegistrator)Activator.CreateInstance(In(copy, typeof(PluginServiceRegistrator)))!).RegisterServices(services, server);
        }

        if (ready is not null)
        {
            // Until then Jellyfin sends its web files, and refuses the rest with 503 (12.4's ServerStartupMessageMiddleware.cs:46).
            services.AddSingleton<IStartupFilter>(new Around(async (context, rest) =>
            {
                if (ready() || context.Request.Path.StartsWithSegments("/web"))
                {
                    await rest(context);
                    return;
                }

                context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
                await context.Response.WriteAsync("starting", context.RequestAborted);
            }));
        }

        inside?.Invoke(services);
        services.AddControllers().ConfigureApplicationPartManager(parts =>
        {
            parts.ApplicationParts.Clear();
            foreach (var copy in copies.Concat(controllers))
            {
                parts.ApplicationParts.Add(new Microsoft.AspNetCore.Mvc.ApplicationParts.AssemblyPart(copy));
            }
        });
        var app = builder.Build();
        var files = new PhysicalFileProvider(web);
        app.UseResponseCompression(); // Jellyfin's own, inside the plugins' startup filters
        app.UseDefaultFiles(new DefaultFilesOptions { FileProvider = files, RequestPath = "/web" });
        app.UseStaticFiles(new StaticFileOptions { FileProvider = files, RequestPath = "/web", OnPrepareResponse = c => c.Context.Response.Headers.CacheControl = "no-cache" });
        app.MapControllers();
        await app.StartAsync();
        return (app, app.Urls.First());
    }

    // Waits until `done` holds, looking every 50 ms, for up to 5 s (the caller's check then says whether it did).
    internal static async Task Until(Func<bool> done)
    {
        for (var waited = 0; waited < 5000 && !done(); waited += 50)
        {
            await Task.Delay(50);
        }
    }
}

// An interface answered by a function (Jellyfin's services, faked); value types get their default when it gives null.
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

    protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
    {
        var answer = _answer(targetMethod!, args);
        var type = targetMethod!.ReturnType;
        if (answer is null && type.IsValueType && type != typeof(void))
        {
            return Activator.CreateInstance(type);
        }

        return answer ?? (type == typeof(Task) ? Task.CompletedTask : null);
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

// Jellyfin's settings serializer (MyXmlSerializer), shared by every copy: 12.4's keeps one XmlSerializer per type name,
// so it fails for a second copy's settings (seen live). The plugin must never use it: this one only counts, and refuses.
sealed class JellyfinXmlSerializer : IXmlSerializer
{
    private int _uses;

    public int Uses => _uses;

    public object? DeserializeFromStream(Type type, Stream stream) => Refuse();

    public void SerializeToStream(object obj, Stream stream) => Refuse();

    public void SerializeToFile(object obj, string file) => Refuse();

    public object? DeserializeFromFile(Type type, string file) => Refuse();

    public object? DeserializeFromBytes(Type type, byte[] buffer) => Refuse();

    private object? Refuse()
    {
        Interlocked.Increment(ref _uses);
        throw new InvalidCastException("Jellyfin's serializer, shared by both copies");
    }
}

// A logger for any category, another copy's types too: each line as "Level: message", into a list it shares.
sealed class Lines<T> : ILogger<T>
{
    private readonly List<string> _lines;

    private readonly Action<string>? _seen;

    public Lines(List<string> lines) => _lines = lines;

    public Lines(List<string> lines, Action<string>? seen)
        : this(lines) => _seen = seen;

    public IDisposable? BeginScope<TState>(TState state)
        where TState : notnull => null;

    public bool IsEnabled(LogLevel logLevel) => true;

    public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
    {
        lock (_lines)
        {
            _lines.Add(logLevel + ": " + formatter(state, exception));
        }

        _seen?.Invoke(formatter(state, exception));
    }
}
