// ---------------- The Updates page's server side
// What counts as newer (UpdateRules): the installed plugins against the repositories, Jellyfin against its releases. And
// a look with Jellyfin's installer and download server faked (UpdatesService): a repository that fails or doesn't answer,
// one turned off, no answer from the download server.
using System.Net;
using Jellyfin.Plugin.ServerControlInterface.Updates;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Common.Updates;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Controller.Events.Updates;
using MediaBrowser.Model.Configuration;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Updates;
using Microsoft.Extensions.Logging.Abstractions;

static class Updates
{
    private const string Listing = """
        <a href="../">../</a>
        <a href="v10.11.11/">v10.11.11/</a>                                         06-Jun-2026 15:55                   -
        <a href="v12.10/">v12.10/</a>                                             26-Oct-2026 21:22                   -
        <a href="v12.4/">v12.4/</a>                                             05-Oct-2026 23:02                   -
        <a href="latest/">latest/</a>                                             05-Oct-2026 23:02                   -
        """;

    private static readonly Version Server = new(12, 4, 0, 0);

    public static async Task Run(Action<string, bool, string?> check)
    {
        PluginRules(check);
        CopyRules(check);
        ServerRules(check);
        await Looks(check);
        await Installs(check);
    }

    // Jellyfin's installer says what it begins, and how each ends.
    private static async Task Installs(Action<string, bool, string?> check)
    {
        var watch = new InstallWatch();
        var x = new InstallationInfo { Id = Guid.NewGuid() };
        var ends = new Func<Task>[]
        {
            () => watch.OnEvent(new PluginInstalledEventArgs(x)), () => watch.OnEvent(new PluginUpdatedEventArgs(x)),
            () => watch.OnEvent(new PluginInstallationCancelledEventArgs(x)), () => watch.OnEvent(new InstallationFailedEventArgs { InstallationInfo = x, Exception = new IOException() })
        };
        var seen = new List<bool>();
        foreach (var end in ends)
        {
            await watch.OnEvent(new PluginInstallingEventArgs(x));
            seen.Add(watch.Running().Contains(x.Id));
            await end();
            seen.Add(!watch.Running().Contains(x.Id));
        }

        check("updates: a plugin is installing from its beginning to its end, however it ends", seen.All(s => s), string.Join(",", seen));
        await watch.OnEvent(new PluginInstallingEventArgs(x));
        await watch.OnEvent(new PluginInstallingEventArgs(x));
        await ends[3]();
        check("updates: two installs of one plugin: installing until both end", watch.Running().Contains(x.Id), null);
        await ends[0]();
        check("updates: both ended", !watch.Running().Contains(x.Id), null);
    }

    private static void PluginRules(Action<string, bool, string?> check)
    {
        var id = Guid.NewGuid();
        PluginUpdateLine Look(string installed, params PackageInfo[] packages) => UpdateRules.Lines([Copy(id, installed)], packages, Server).Single();

        var update = Look("1.0.0.0", Package(id, "A", V("1.0.0.0"), V("1.2.0.0", changes: "Two"), V("1.10.0.0", "12.0.0.0", "Ten"), V("0.9.0.0")));
        check("updates: the newest version by number, wherever it is listed", update.Update is { Version: "1.10.0.0", Repositories: [{ Name: "A", Url: "https://a/m.json" }], Needs: "12.0.0.0" } && update.Listed, update.Update?.Version);
        check("updates: what each version since the installed one changed, the newest first", string.Join(",", update.Notes.Select(n => n.Version + " " + n.Changes)) == "1.10.0.0 Ten,1.2.0.0 Two", null);
        check("updates: the version's date, as UTC", update.Update?.ReleasedUtc == new DateTime(2026, 10, 1, 12, 0, 0, DateTimeKind.Utc), update.Update?.ReleasedUtc?.ToString("O"));

        var current = Look("1.2.0.0", Package(id, "A", V("1.2.0.0"), V("1.0.0.0")));
        check("updates: none when the newest is installed", current is { Update: null, NeedsServer: null, Listed: true, Notes.Count: 0 }, null);
        check("updates: 1.2 and 1.2.0.0 are one version", Look("1.2.0.0", Package(id, "A", V("1.2"))).Update is null && Look("1.2", Package(id, "A", V("1.2.0.0"))).Update is null, null);
        check("updates: a plugin in none of the repositories", Look("1.0.0.0", Package(Guid.NewGuid(), "A", V("2.0.0.0"))) is { Listed: false, Update: null }, null);

        var later = Look("1.0.0.0", Package(id, "A", V("1.1.0.0", "12.4.0.0"), V("2.0.0.0", "13.0.0.0")));
        check("updates: a version for a newer Jellyfin isn't offered but said, and the newest this one runs is offered",
            later.Update?.Version == "1.1.0.0" && later.NeedsServer is { Version: "2.0.0.0", Needs: "13.0.0.0" } && later.Notes.Count == 1, null);
        check("updates: nothing said of a version for a newer Jellyfin that is older than the one offered",
            Look("1.0.0.0", Package(id, "A", V("1.1.0.0", "13.0.0.0"), V("2.0.0.0", "12.0.0.0"))).NeedsServer is null, null);
        check("updates: a needed version that can't be read (Jellyfin's installer fails on it) isn't offered",
            Look("1.0.0.0", Package(id, "A", V("2.0.0.0", "twelve"))) is { Update: null, NeedsServer: null, Blocked: "2.0.0.0" }, null);
        var blocked = Look("1.0.0.0", Package(id, "A", V("2.0.0.0", "12.0.0.0"), V("1.0.0.0", "12.0.0.0"), V("0.9.0.0", "12")));
        check("updates: one version's needed Jellyfin can't be read, an old one's too: Jellyfin's installer fails on all, so none is offered, and that is told",
            blocked is { Update: null, Held: null, Blocked: "2.0.0.0", BlockedBy: "0.9.0.0" } && Look("2.0.0.0", Package(id, "A", V("2.0.0.0", "12.0.0.0"), V("0.9.0.0", "12"))).Blocked is null,
            $"{blocked.Update?.Version} {blocked.Blocked} {blocked.BlockedBy}");

        var two = Look("1.0.0.0", Package(id, "A", V("2.0.0.0")), Package(id, "B", V("2.0.0.0"), V("1.5.0.0")));
        check("updates: a version two repositories list names both, and is told once",
            string.Join(",", two.Update!.Repositories.Select(r => r.Name)) == "A,B" && string.Join(",", two.Notes.Select(n => n.Version)) == "2.0.0.0,1.5.0.0", null);

        var many = Look("1.0.0.0", Package(id, "A", Enumerable.Range(1, 30).Select(i => V($"2.{i}.0.0", changes: new string('x', 5000))).ToArray()));
        check("updates: the changes of many versions, and long ones, are cut", many.Notes.Count == UpdateRules.MaxNotes && many.Notes.All(n => n.Changes?.Length == UpdateRules.MaxChanges + 1), null);
    }

    private static void CopyRules(Action<string, bool, string?> check)
    {
        var id = Guid.NewGuid();
        PackageInfo[] packages = [Package(id, "A", V("3.0.0.0"))];
        PluginUpdateLine[] Look(params LocalPlugin[] copies) => UpdateRules.Lines(copies, packages, Server).ToArray();

        var updated = Look(Copy(id, "1.0.0.0", PluginStatus.Superseded, runs: true), Copy(id, "3.0.0.0", waiting: true));
        check("updates: a plugin just updated is one line: the new version, waiting, with the one that runs",
            updated is [{ Version: "3.0.0.0", Running: "1.0.0.0", Waiting: true, Removed: false, Update: null }], null);
        check("updates: an older version installed over a newer one is the one compared", Look(Copy(id, "2.0.0.0", PluginStatus.Superseded, runs: true), Copy(id, "1.0.0.0", waiting: true))
            is [{ Version: "1.0.0.0", Update.Version: "3.0.0.0" }], null);
        check("updates: an older version Jellyfin runs beside a newer one that failed to load, or is turned off, is the one compared",
            Look(Copy(id, "2.0.0.0", PluginStatus.Malfunctioned), Copy(id, "1.0.0.0", waiting: true)) is [{ Version: "1.0.0.0", Waiting: true, Update.Version: "3.0.0.0" }]
            && Look(Copy(id, "2.0.0.0", PluginStatus.Disabled), Copy(id, "1.0.0.0", runs: true)) is [{ Version: "1.0.0.0", Disabled: false, Running: "1.0.0.0" }], null);
        // A version installed and turned off stays off when installed again, and one that failed here may fail again and take
        // the copy that runs with it.
        PluginUpdateLine Beside(PluginStatus status) => Look(Copy(id, "3.0.0.0", status), Copy(id, "1.0.0.0", runs: true)).Single();
        check("updates: a newer version already installed, turned off or failed, isn't offered as an update",
            Beside(PluginStatus.Disabled).Update is null && Beside(PluginStatus.Malfunctioned).Update is null && Beside(PluginStatus.NotSupported).Update is null, null);
        check("updates: an older version installed over a newer one: the newer one, which Jellyfin goes back to, is told and not offered",
            Look(Copy(id, "3.0.0.0", PluginStatus.Superseded, runs: true), Copy(id, "1.0.0.0", waiting: true)) is [{ Version: "1.0.0.0", Running: "3.0.0.0", Update: null, Beside: [{ Version: "3.0.0.0", Status: "Superseded" }] }], null);
        check("updates: nor does one that is on but made for a newer Jellyfin, which this one never loads",
            Look(Copy(id, "4.0.0.0", supported: false), Copy(id, "2.0.0.0", runs: true)) is [{ Version: "2.0.0.0", Update.Version: "3.0.0.0", Beside.Count: 0 }], null);
        check("updates: and one being removed isn't told, nor holds anything back", Beside(PluginStatus.Deleted) is { Update.Version: "3.0.0.0", Beside.Count: 0 }, null);
        PackageInfo[] three = [Package(id, "A", V("4.0.0.0"), V("3.0.0.0", changes: "Breaks."), V("2.0.0.0"))];
        PluginUpdateLine Between(PluginStatus status, params PackageInfo[] listed) => UpdateRules.Lines([Copy(id, "3.0.0.0", status), Copy(id, "1.0.0.0", runs: true)], listed, Server).Single();
        PackageInfo[] middle = [Package(id, "A", V("3.0.0.0"), V("2.0.0.0"))];
        check("updates: nor is a version older than it, which is told instead, whether a repository still lists the newer one or not",
            Between(PluginStatus.Malfunctioned, middle) is { Update: null, Held: "2.0.0.0" } && Between(PluginStatus.Disabled, middle) is { Update: null, Held: "2.0.0.0" }
            && Between(PluginStatus.Malfunctioned, Package(id, "A", V("2.0.1.0"), V("1.0.0.0"))) is { Update: null, Held: "2.0.1.0" }
            && Beside(PluginStatus.Disabled).Held is null && Between(PluginStatus.Disabled, three).Held is null, null);
        check("updates: one newer than it is offered, with the changes of every version since the one that runs",
            Between(PluginStatus.Disabled, three) is { Update.Version: "4.0.0.0", Notes: [{ Version: "4.0.0.0" }, { Version: "3.0.0.0", Changes: "Breaks." }, { Version: "2.0.0.0" }] }, null);
        check("updates: a plugin turned off is offered its update, and said to be off", Look(Copy(id, "1.0.0.0", PluginStatus.Disabled)) is [{ Disabled: true, Waiting: false, Running: null, Update.Version: "3.0.0.0" }], null);
        check("updates: a removed plugin is offered none", Look(Copy(id, "1.0.0.0", PluginStatus.Deleted, runs: true)) is [{ Removed: true, Waiting: true, Update: null }], null);
        check("updates: Jellyfin's bundled plugins are left out", Look(Copy(id, "1.0.0.0", runs: true, bundled: true)).Length == 0, null);
        check("updates: whether Jellyfin updates it by itself: its task passes over a copy turned off or removed, not one replaced",
            Look(Copy(id, "1.0.0.0")) is [{ AutoUpdate: true }] && Look(Copy(id, "1.0.0.0", PluginStatus.Disabled)) is [{ AutoUpdate: false }]
            && Look(Copy(id, "2.0.0.0", PluginStatus.Disabled), Copy(id, "1.0.0.0", PluginStatus.Superseded)) is [{ Disabled: true, AutoUpdate: true }], null);
        PackageInfo[] unread = [Package(id, "A", V("3.0.0.0"), V("0.9.0.0", "12"))];
        PluginUpdateLine Unread(PluginStatus status) => UpdateRules.Lines([Copy(id, "3.0.0.0", status), Copy(id, "1.0.0.0", runs: true)], unread, Server).Single();
        check("updates: a version that can't be installed isn't told as newer when it is installed already, turned off or failed",
            Unread(PluginStatus.Disabled) is { Blocked: null, Update: null, Beside.Count: 1 } && Unread(PluginStatus.Deleted).Blocked == "3.0.0.0", Unread(PluginStatus.Disabled).Blocked);
        // Its task looks for every plugin's update first, and fails as a whole on the version it can't read.
        var other = Guid.NewGuid();
        List<PluginUpdateLine> Task(PluginStatus status) => UpdateRules.Lines([Copy(id, "1.0.0.0", status), Copy(other, "1.0.0.0")], [.. unread, Package(other, "A", V("2.0.0.0"))], Server);
        check("updates: no plugin is said to be updated by itself when a needed Jellyfin its task can't read makes it fail; one it passes over doesn't",
            Task(PluginStatus.Active).All(l => !l.AutoUpdate) && Task(PluginStatus.Disabled).Count(l => l.AutoUpdate) == 1, null);
        check("updates: not one no repository lists", UpdateRules.Lines([Copy(id, "1.0.0.0")], [], Server) is [{ Listed: false, AutoUpdate: false }], null);
    }

    private static void ServerRules(Action<string, bool, string?> check)
    {
        var newest = UpdateRules.NewestServer(Listing, Server);
        check("updates: Jellyfin's newest release by number, with its date and notes", newest is { Version: "12.10", Newer: true, Major: false, NotesUrl: "https://github.com/jellyfin/jellyfin/releases/tag/v12.10" }
            && newest.ReleasedUtc == new DateTime(2026, 10, 26, 21, 22, 0, DateTimeKind.Utc), newest?.Version);
        check("updates: not newer when it runs, or when a later one does", UpdateRules.NewestServer(Listing, new Version(12, 10, 0, 0)) is { Newer: false } && UpdateRules.NewestServer(Listing, new Version(13, 0, 0, 0)) is { Newer: false, Major: false }, null);
        check("updates: a new first number is a major release", UpdateRules.NewestServer("<a href=\"v13.0/\">v13.0/</a>", Server) is { Newer: true, Major: true, ReleasedUtc: null }, null);
        check("updates: a listing with no release gives none", UpdateRules.NewestServer("<html>Moved</html>", Server) is null, null);
    }

    private static async Task Looks(Action<string, bool, string?> check)
    {
        var id = Guid.NewGuid();
        var asked = new List<string>();
        var repositories = new[]
        {
            new RepositoryInfo { Name = "Good", Url = "https://good/m.json", Enabled = true },
            new RepositoryInfo { Name = "Off", Url = "https://off/m.json", Enabled = false },
            new RepositoryInfo { Name = "Empty", Url = "https://empty/m.json", Enabled = true },
            new RepositoryInfo { Name = "Throws", Url = "https://throws/m.json", Enabled = true },
            new RepositoryInfo { Name = "No versions", Url = "https://null/m.json", Enabled = true }
        };
        var installer = Fake<IInstallationManager>.Of((m, a) =>
        {
            if (m.Name != nameof(IInstallationManager.GetPackages))
            {
                return null;
            }

            var url = (string)a![1]!;
            lock (asked)
            {
                asked.Add(url + " " + a[2]);
            }

            return url switch
            {
                "https://good/m.json" => Task.FromResult(new[] { Package(id, "Good", V("2.0.0.0")) }),
                "https://throws/m.json" => Task.FromException<PackageInfo[]>(new TaskCanceledException("no answer in time")),
                "https://null/m.json" => Task.FromResult(new[] { new PackageInfo { Id = id, Versions = null! } }),
                _ => Task.FromResult(Array.Empty<PackageInfo>())
            };
        });

        var installs = new InstallWatch();
        await installs.OnEvent(new PluginInstallingEventArgs(new InstallationInfo { Id = id }));
        var report = await Service(installer, repositories, id, installs, _ => new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(Listing) }).CheckAsync();
        check("updates: a look reads the repositories turned on, versions for a newer Jellyfin included",
            asked.Count == 4 && asked.All(u => u.EndsWith(" False", StringComparison.Ordinal)) && !asked.Any(u => u.StartsWith("https://off", StringComparison.Ordinal)), string.Join(", ", asked));
        check("updates: a look has the plugins and Jellyfin's newest, whatever a repository does", report is { Repositories: 4, ServerVersion: "12.4.0", NewestServer.Version: "12.10", Plugins: [{ Update.Version: "2.0.0.0", Installing: true }] }, null);
        check("updates: the repositories that gave nothing are named", string.Join(",", report.Unread.Select(r => r.Name)) == "Empty,Throws,No versions", string.Join(",", report.Unread.Select(r => r.Name)));

        var offline = await Service(installer, repositories, id, new InstallWatch(), _ => throw new HttpRequestException("offline")).CheckAsync();
        check("updates: no answer from Jellyfin's download server: its newest version unknown, the plugins still told", offline is { NewestServer: null, Plugins: [{ Installing: false }] }, null);
    }

    private static UpdatesService Service(IInstallationManager installer, RepositoryInfo[] repositories, Guid id, InstallWatch installs, Func<HttpRequestMessage, HttpResponseMessage> answer) => new(
        installer,
        Fake<IPluginManager>.Of((m, _) => m.Name == "get_Plugins" ? new[] { Copy(id, "1.0.0.0") } : null),
        Fake<IServerConfigurationManager>.Of((m, _) => m.Name == "get_Configuration" ? new ServerConfiguration { PluginRepositories = repositories } : null),
        Fake<IServerApplicationHost>.Of((m, _) => m.Name switch { "get_ApplicationVersion" => Server, "get_ApplicationVersionString" => "12.4.0", _ => null }),
        Fake<IHttpClientFactory>.Of((_, _) => new HttpClient(new Answers(answer))),
        installs,
        NullLogger<UpdatesService>.Instance);

    private static LocalPlugin Copy(Guid id, string version, PluginStatus status = PluginStatus.Active, bool waiting = false, bool runs = false, bool bundled = false, bool supported = true) =>
        new("/plugins/P_" + version, supported, new PluginManifest { Id = id, Name = "P", Version = version, Status = status, AutoUpdate = true })
        {
            RestartRequired = waiting,
            Instance = runs ? Fake<IPlugin>.Of((m, _) => m.Name == "get_CanUninstall" ? !bundled : null) : null
        };

    // As Jellyfin's installer hands it over: each version with its repository's name and address.
    private static PackageInfo Package(Guid id, string repository, params VersionInfo[] versions)
    {
        foreach (var v in versions)
        {
            v.RepositoryName = repository;
            v.RepositoryUrl = $"https://{repository.ToLowerInvariant()}/m.json";
        }

        return new PackageInfo { Id = id, Name = "P", Versions = versions.ToList() };
    }

    private static VersionInfo V(string version, string? needs = null, string? changes = null) => new() { Version = version, TargetAbi = needs, Changelog = changes, Timestamp = "2026-10-01T12:00:00Z" };

    private sealed class Answers(Func<HttpRequestMessage, HttpResponseMessage> answer) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) => Task.FromResult(answer(request));
    }
}
