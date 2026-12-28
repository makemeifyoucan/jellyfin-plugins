// ---------------- The settings backup's server side
// What goes in a copy and what stays out (SettingsFiles), what differs between two (SettingsParts), which are kept
// (SettingsBackupStore), when one is made and what a failing one holds up (SettingsBackupService), and the page's
// endpoints. Files on disk, laid out as Jellyfin's data folder; its plugin manager and host faked.
using System.IO.Compression;
using System.Security.Claims;
using System.Text;
using Jellyfin.Plugin.ServerControlInterface.Api;
using Jellyfin.Plugin.ServerControlInterface.Backups;
using Jellyfin.Plugin.ServerControlInterface.Restart;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Controller.Events.Updates;
using MediaBrowser.Model.Configuration;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Tasks;
using MediaBrowser.Model.Updates;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;

static class Backups
{
    internal const string System12 = "<ServerConfiguration><IsStartupWizardCompleted>true</IsStartupWizardCompleted><ServerName>Home</ServerName></ServerConfiguration>";

    public static async Task Run(Action<string, bool, string?> check)
    {
        var root = Directory.CreateTempSubdirectory("sci-backups-").FullName;
        try
        {
            var stuck = StuckDrive(Path.Combine(root, "stuck")); // waits out the limits
            Whole(check);
            await WhatGoesIn(check, Path.Combine(root, "files"));
            await CutShort(check, Path.Combine(root, "cut"));
            await When(check, Path.Combine(root, "when"));
            Parts(check);
            Kept(check);
            await Listed(check, Path.Combine(root, "listed"));
            await Failing(check, Path.Combine(root, "failing"));
            await Endpoints(check, Path.Combine(root, "api"));
            await LostAndReplaced(check, Path.Combine(root, "lost"));
            await ClockAhead(check, Path.Combine(root, "clock"));
            var trigger = new SettingsBackupTask(Service(root, out _)).GetDefaultTriggers().Single();
            // An interval counts from each start of Jellyfin (12.4's IntervalTrigger.cs:51): a day of it never passes on a
            // server restarted every night.
            check("backup: the daily task has a time of day, so a restart doesn't put it off", trigger.Type == TaskTriggerInfoType.DailyTrigger && trigger.TimeOfDayTicks == TimeSpan.FromHours(4).Ticks, trigger.Type.ToString());
            await LateCopy(check, Path.Combine(root, "late"));
            var (install, stop, asked, lines) = await stuck;
            check("backup: a settings file on a drive that doesn't answer holds a plugin install and a stop up for their limits (10 s and 5 s; here 0.6 and 0.3), no longer",
                (install is null or (>= 0.55 and < 5)) && (stop is null or (>= 0.25 and < 5)) && Service(root, out _) is { InstallWait.TotalSeconds: 10, StopWait.TotalSeconds: 5 }, $"install {install:0.0} s, stop {stop:0.0} s {lines}");
            check("backup: one asked for by hand, and the daily one after it, fail there (after a minute; here 0.3 s) rather than wait for good", asked is null or "TimeoutException,TimeoutException", asked);
        }
        finally
        {
            Directory.Delete(root, true);
        }
    }

    private static void Whole(Action<string, bool, string?> check)
    {
        static bool Is(string extension, string text) => SettingsFiles.IsWhole(extension, Encoding.UTF8.GetBytes(text));
        check("backup: XML is whole to its end: not empty, not cut short; a byte order mark and a control character's reference are fine",
            Is(".xml", System12) && Is(".XML", "\uFEFF<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<A><B>&#x1B;</B></A>\n") && !Is(".xml", string.Empty) && !Is(".xml", System12[..30]) && !Is(".xml", "<A><B></A>"), null);
        check("backup: so is JSON (a task's .js too), with the comments and trailing commas a logging.json can have; any other file is as it is",
            Is(".json", "\uFEFF{ // mine\n \"a\": [1, 2,], }") && Is(".js", "[]") && !Is(".js", "[{\"Type\":") && !Is(".json", string.Empty) && Is(".collection", string.Empty), null);
        check("backup: a library's folder with nothing in it yet is being written", Is(".mblink", "/media/films") && !Is(".mblink", string.Empty), null);
    }

    private static async Task WhatGoesIn(Action<string, bool, string?> check, string root)
    {
        DataFolder(root);
        Put(root, "config/.jellyfin-config", string.Empty);
        Put(root, "config/users/abc/profile.png", "png");
        Put(root, "config/notes.txt", "mine");
        Put(root, "data/jellyfin.db", "database");
        Put(root, "root/default/Films/poster.jpg", "jpg");
        Put(root, "plugins/configurations/ServerControlInterface/history.json", "[]");
        Put(root, "plugins/configurations/DogEar/books.xml", "<Books/>");
        Put(root, "plugins/configurations/Big.xml", "<A>" + new string('x', (int)SettingsFiles.MaxSize) + "</A>");
        Put(root, "plugins/configurations/Cut.xml", "<A><B>");
        var service = Service(root, out _);
        var made = await service.MakeAsync(SettingsBackupManifest.Hand, null, "Admin", default);
        var file = Directory.GetFiles(SettingsBackupService.FolderIn(TwoCopies.PathsIn(root))).Single();
        using (var zip = ZipFile.OpenRead(file))
        {
            var names = zip.Entries.Select(e => e.FullName).ToList();
            string[] expected =
            [
                "settings-backup.json", "config/ScheduledTasks/0a1b.js", "config/logging.json", "config/system.xml", "plugins/configurations/Jellyfin.Plugin.DogEar.xml",
                "root/default/Films/Films.mblink", "root/default/Films/movies.collection", "root/default/Films/options.xml"
            ];
            check("backup: a copy holds Jellyfin's settings, its tasks' times, each library's folders and options and the plugins' settings files, and nothing else",
                made && names.SequenceEqual(expected), string.Join(" ", names));
            using var reader = new StreamReader(zip.GetEntry("config/system.xml")!.Open());
            check("backup: each file as it is on disk", await reader.ReadToEndAsync() == System12, null);
        }

        var manifest = Newest(root);
        check("backup: a file over 5 MB and one that isn't whole are left out, and named",
            string.Join(" ", manifest.LeftOut.Select(l => l.Path + "=" + l.Why)) == "plugins/configurations/Big.xml=large plugins/configurations/Cut.xml=unreadable", string.Join(" ", manifest.LeftOut.Select(l => l.Path + "=" + l.Why)));
        var system = manifest.Files.Find(f => f.Path == "config/system.xml");
        check("backup: it says when, why and by whom it was made, what ran, and each file's size and checksum",
            manifest is { Kind: "hand", By: "Admin", What: null, ServerVersion: "12.4.0" } && DateTime.UtcNow - manifest.CreatedUtc < TimeSpan.FromMinutes(1)
            && manifest.Plugins is [{ Name: "DogEar", Version: "0.10.0.0", File: "Jellyfin.Plugin.DogEar.xml" }] && manifest.Files.Count == 7
            && system?.Size == System12.Length && system.Sha256 == Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes(System12))), System.Text.Json.JsonSerializer.Serialize(manifest));
        if (!OperatingSystem.IsWindows())
        {
            const UnixFileMode Others = UnixFileMode.GroupRead | UnixFileMode.GroupWrite | UnixFileMode.GroupExecute | UnixFileMode.OtherRead | UnixFileMode.OtherWrite | UnixFileMode.OtherExecute;
            check("backup: only the account Jellyfin runs as can read it, or list the folder",
                (File.GetUnixFileMode(file) & Others) == 0 && (File.GetUnixFileMode(Path.GetDirectoryName(file)!) & Others) == 0, File.GetUnixFileMode(file) + " / " + File.GetUnixFileMode(Path.GetDirectoryName(file)!));
        }

        // A copy the server was killed during leaves a temporary file no later copy shares a name with.
        var leftover = file + ".0123.tmp";
        File.WriteAllText(leftover, "PK");
        File.SetLastWriteTimeUtc(leftover, DateTime.UtcNow.AddHours(-1));
        await service.MakeAsync(SettingsBackupManifest.Hand, null, null, default);
        check("backup: what an interrupted copy left behind goes with the next one, and is never listed", !File.Exists(leftover) && Store(root).List().Count == 2, null);
    }

    // Jellyfin writes a settings file in place, so a read can find it cut short: read again a moment later.
    private static async Task CutShort(Action<string, bool, string?> check, string root)
    {
        DataFolder(root);
        Put(root, "config/system.xml", System12[..40]);
        var making = Service(root, out _).MakeAsync(SettingsBackupManifest.Hand, null, null, default);
        await Task.Delay(50);
        Put(root, "config/system.xml", System12);
        await making;
        var manifest = Newest(root);
        check("backup: a file read while Jellyfin was writing it is read again, and in the copy", manifest.LeftOut.Count == 0 && manifest.Files.Exists(f => f.Path == "config/system.xml"), null);
    }

    private static async Task When(Action<string, bool, string?> check, string root)
    {
        DataFolder(root);
        var version = "0.10.0.0";
        var stopping = new CancellationTokenSource();
        var service = Service(root, out var lines, () => version, stopping.Token);
        await service.StartAsync(default);
        string Kinds() => string.Join(",", Store(root).List().Select(e => e.Kind));
        await service.OnEvent(Installing("DogEar", "0.10.1.0"));
        check("backup: a copy before a plugin is installed, naming it", Kinds() == "install" && Newest(root).What == "DogEar 0.10.1.0", Kinds() + string.Join("|", lines));
        await service.OnEvent(Installing("Intro Skipper", "1.0.0.0"));
        var daily = await service.MakeAsync(SettingsBackupManifest.Daily, null, null, default);
        check("backup: no automatic copy that would hold the same as the newest", !daily && Kinds() == "install", Kinds());
        await service.MakeAsync(SettingsBackupManifest.Hand, null, null, default);
        check("backup: one asked for by hand is always made", Kinds() == "hand,install", Kinds());
        Put(root, "config/system.xml", System12.Replace("Home", "Den", StringComparison.Ordinal));
        await service.MakeAsync(SettingsBackupManifest.Daily, null, null, default);
        check("backup: a setting changed: a new copy", Kinds() == "daily,hand,install", Kinds());
        version = "0.10.1.0";
        await stopping.CancelAsync();
        await service.StopAsync(default);
        check("backup: a copy as Jellyfin begins to stop, made before the plugin's service has stopped (here a plugin's version changed alone)", Kinds() == "stop,daily,hand,install", Kinds() + string.Join("|", lines));
        // The newest is a damaged zip: nothing to compare with, so a copy is made.
        File.WriteAllText(Store(root).List()[0].File, "not a zip");
        check("backup: after a copy that can't be read, a new one", await service.MakeAsync(SettingsBackupManifest.Daily, null, null, default), Kinds());
    }

    private static void Parts(Action<string, bool, string?> check)
    {
        var dogEar = Guid.NewGuid();
        var skipper = Guid.NewGuid();
        var gone = Guid.NewGuid();
        SettingsBackupManifest Copy(string server, (Guid Id, string Name, string Version)[]? plugins, params string[] files) => new()
        {
            ServerVersion = server,
            Plugins = plugins?.Select(p => new SettingsBackupPlugin { Id = p.Id, Name = p.Name, Version = p.Version, File = "Jellyfin.Plugin." + p.Name.Replace(" ", string.Empty, StringComparison.Ordinal) + ".xml" }).ToList(),
            Files = files.Select(f => f.Split('=')).Select(f => new SettingsBackupFile { Path = f[0], Sha256 = f[1] }).ToList()
        };
        var one = Copy("12.4.0", [(dogEar, "DogEar", "0.10.0.0"), (gone, "Gone", "1.0")], "config/system.xml=1", "config/encoding.xml=1", "config/other.xml=1", "config/ScheduledTasks/a.js=1", "config/ScheduledTasks/b.js=1",
            "root/default/Films/options.xml=1", "root/default/Films/Films.mblink=1", "root/default/Music/options.xml=1", "plugins/configurations/Jellyfin.Plugin.IntroSkipper.xml=1", "plugins/configurations/Jellyfin.Plugin.Gone.xml=1", "plugins/configurations/Old.xml=1");
        var two = Copy("12.5.0", [(dogEar, "DogEar", "0.10.1.0"), (skipper, "Intro Skipper", "2.0")], "config/system.xml=1", "config/encoding.xml=2", "config/other.xml=2", "config/ScheduledTasks/a.js=2", "config/ScheduledTasks/c.js=1",
            "root/default/Films/options.xml=2", "root/default/Films/Films.mblink=2", "root/default/Shows/options.xml=1", "plugins/configurations/Jellyfin.Plugin.IntroSkipper.xml=2", "plugins/configurations/Old.xml=2");
        var changed = string.Join(", ", SettingsParts.Changed(one, two));
        check("backup: what changed since the copy before, in words, each part once: Jellyfin's settings, tasks, libraries (one new, one gone), plugins by name",
            changed == "Transcoding, other.xml, Scheduled tasks, Library Films, Library Music, Library Shows, Gone, Intro Skipper, Old", changed);
        two.LeftOut.Add(new SettingsBackupLeftOut { Path = "config/encoding.xml", Why = "unreadable" });
        check("backup: a file the later copy left out isn't told as changed", !SettingsParts.Changed(one, two).Contains("Transcoding"), null);
        var versions = string.Join(", ", SettingsParts.Versions(one, two).Select(v => $"{v.Name} {v.From}>{v.To}"));
        check("backup: which versions ran: Jellyfin, a plugin updated, one gone, one new", versions == "Jellyfin 12.4.0>12.5.0, DogEar 0.10.0.0>0.10.1.0, Gone 1.0>, Intro Skipper >2.0", versions);
        var unknown = Copy("12.4.0", null, one.Files.Select(f => f.Path + "=" + f.Sha256).ToArray());
        check("backup: a copy made while Jellyfin's plugin list couldn't be read is the same as one with its files",
            SettingsParts.Same(one, unknown) && SettingsParts.Same(unknown, one) && !SettingsParts.Same(one, two) && SettingsParts.Same(two, two), null);
        unknown.LeftOut.Add(new SettingsBackupLeftOut { Path = "config/network.xml", Why = "unreadable" });
        check("backup: not the same once a file is left out", !SettingsParts.Same(one, unknown), null);
    }

    private static void Kept(Action<string, bool, string?> check)
    {
        var now = new DateTime(2026, 12, 22, 12, 0, 0, DateTimeKind.Utc);
        SettingsBackupStore.Entry At(DateTime at, string kind = "daily") => new(at.ToString("yyyy-MM-dd"), "x", at.Year * 1000 + at.DayOfYear, at, kind);
        // A copy every day for 500 days, and one by hand on the oldest of them.
        var copies = Enumerable.Range(0, 500).Select(d => At(now.AddDays(-d), d % 3 == 0 ? "stop" : "daily")).Append(At(now.AddDays(-499), "hand")).ToList();
        var kept = copies.Except(SettingsBackupStore.Expired(copies)).ToList();
        var expected = Enumerable.Range(0, 10).Select(d => now.AddDays(-d)) // 22 to 13 December
            .Concat(Enumerable.Range(0, 11).Select(m => new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc).AddMonths(-m).AddDays(-1))) // the last day of November, back to January's
            .Append(now.AddDays(-499)).ToList();
        check("backup: kept are the last 10 automatic copies, the newest of each of the last 12 months, and every one made by hand",
            kept.Select(k => k.CreatedUtc).SequenceEqual(expected) && kept[^1].Kind == "hand", string.Join(" ", kept.Select(k => k.Id + k.Kind)));
        // A board without a battery makes copies before its clock is right: dated in March, or years ahead. The clock is wrong
        // when they are pruned too, so the rule doesn't ask what the time is.
        List<SettingsBackupStore.Entry> Numbered(IEnumerable<DateTime> dates) => dates.Select((d, i) => new SettingsBackupStore.Entry(i.ToString(), "x", i, d, "daily")).ToList();
        string Left(List<SettingsBackupStore.Entry> all) => string.Join(",", all.Except(SettingsBackupStore.Expired(all)).Select(e => e.Id));
        var months = Enumerable.Range(1, 11).Select(m => new DateTime(2026, m, 28, 0, 0, 0, DateTimeKind.Utc)).ToList();
        var once = Left(Numbered(months.Concat(Enumerable.Range(1, 12).Select(d => now.AddDays(d - 13))).Append(new DateTime(2026, 3, 1, 0, 0, 0, DateTimeKind.Utc))));
        check("backup: one copy made with the clock months behind costs no month its copy", once == "0,1,2,3,4,5,6,7,8,9,10,14,15,16,17,18,19,20,21,22,23", once);
        var often = Left(Numbered(Enumerable.Range(0, 200).Select(i => i % 4 == 1 ? now.AddMonths(-9).AddMinutes(i) : i % 4 == 3 ? now.AddYears(3).AddMinutes(i) : now.AddHours(i - 200))));
        check("backup: with a clock wrong again and again, still only the last 10 made and one for a month", often == "190,191,192,193,194,195,196,197,198,199", often);
        var few = Enumerable.Range(0, 10).Select(d => At(now.AddYears(-3).AddDays(-d))).ToList();
        check("backup: 10 or fewer are kept however old", SettingsBackupStore.Expired(few).Count == 0, null);
    }

    private static async Task Listed(Action<string, bool, string?> check, string root)
    {
        DataFolder(root);
        var service = Service(root, out _);
        check("backup: no copy yet: an empty list, with the folder they go in", service.Report() is { Copies.Count: 0 } none && none.Folder == Path.Combine(root, "data", "ServerControlInterface", "settings-backups"), null);
        await service.MakeAsync(SettingsBackupManifest.Daily, null, null, default);
        Put(root, "config/system.xml", System12.Replace("Home", "Den", StringComparison.Ordinal));
        await service.MakeAsync(SettingsBackupManifest.Hand, null, "Admin", default);
        await service.MakeAsync(SettingsBackupManifest.Hand, null, null, default);
        var folder = SettingsBackupService.FolderIn(TwoCopies.PathsIn(root));
        File.WriteAllText(Path.Combine(folder, "settings-000099-20261223-000000-stop.zip"), "damaged");
        File.WriteAllText(Path.Combine(folder, "settings-mine.zip"), "not one of ours");
        var copies = service.Report().Copies;
        check("backup: the copies, newest first, each with what changed since the one before; the oldest has none to compare with",
            copies.Count == 4 && copies[1] is { Kind: "hand", By: null, Changed.Count: 0 } && copies[2] is { Kind: "hand", By: "Admin", Changed: ["General"] } && copies[3] is { Kind: "daily", Changed: null, ServerVersion: "12.4.0" },
            string.Join(" / ", copies.Select(c => c.Id + " " + (c.Changed is null ? "-" : string.Join(",", c.Changed)))));
        check("backup: a damaged copy is listed by its name, without what it holds", copies[0] is { Kind: "stop", ServerVersion: null, Changed: null }, null);
        check("backup: only a copy listed can be read or deleted, never a path",
            new[] { "../../../config/system", "settings-mine", string.Empty, copies[1].Id + ".zip", "/etc/passwd" }.All(id => service.FileOf(id) is null && service.Delete(id) == SettingsBackupService.Deletion.NoCopy) && service.FileOf(copies[1].Id) is not null, null);
        check("backup: a damaged copy can be deleted", service.Delete(copies[0].Id) == SettingsBackupService.Deletion.Deleted && service.Report().Copies.Count == 3 && service.Delete(copies[0].Id) == SettingsBackupService.Deletion.NoCopy, null);
    }

    private static async Task Failing(Action<string, bool, string?> check, string root)
    {
        DataFolder(root);
        Put(root, "data", "a file where the copies' folder would go");
        var stopping = new CancellationTokenSource();
        var service = Service(root, out var lines, null, stopping.Token);
        await service.StartAsync(default);
        string? thrown = null;
        try
        {
            await service.OnEvent(Installing("DogEar", "0.10.1.0"));
            await stopping.CancelAsync();
            await service.StopAsync(default);
        }
        catch (Exception ex)
        {
            thrown = ex.ToString();
        }

        check("backup: a copy that fails is logged, and holds up neither a plugin install nor a stop",
            thrown is null && lines.Count == 2 && lines.TrueForAll(l => l.StartsWith("Error: Server Control Interface: couldn't copy the settings", StringComparison.Ordinal)), thrown ?? string.Join(" | ", lines));
        string? failed = null;
        try
        {
            await new SettingsBackupTask(service).ExecuteAsync(new Progress<double>(), default);
        }
        catch (Exception ex)
        {
            failed = ex.GetType().Name;
        }

        check("backup: the daily task fails with it, so Server health tells of it", failed is not null, failed);
        var empty = Path.Combine(root, "empty");
        string? nothing = null;
        try
        {
            await Service(empty, out _).MakeAsync(SettingsBackupManifest.Daily, null, null, default);
        }
        catch (InvalidOperationException ex)
        {
            nothing = ex.Message;
        }

        check("backup: a server whose settings aren't found fails rather than make an empty copy", nothing is not null && !Directory.Exists(empty), nothing);
    }

    private static async Task<(double? Install, double? Stop, string? Asked, string Lines)> StuckDrive(string root)
    {
        if (OperatingSystem.IsWindows())
        {
            return (null, null, null, "no named pipe in a folder on Windows");
        }

        async Task<(double Seconds, List<string> Lines)> Timed(string folder, Func<SettingsBackupService, CancellationTokenSource, Task> act)
        {
            await DataFolderWithPipe(folder);
            var stopping = new CancellationTokenSource();
            var service = Service(folder, out var lines, null, stopping.Token);
            service.InstallWait = TimeSpan.FromSeconds(0.6);
            service.StopWait = TimeSpan.FromSeconds(0.3);
            await service.StartAsync(default);
            var clock = System.Diagnostics.Stopwatch.StartNew();
            await act(service, stopping);
            return (clock.Elapsed.TotalSeconds, lines);
        }

        var install = Timed(Path.Combine(root, "install"), (service, _) => service.OnEvent(Installing("DogEar", "0.10.1.0")));
        var stop = Timed(Path.Combine(root, "stop"), async (service, stopping) =>
        {
            await stopping.CancelAsync();
            await service.StopAsync(default);
        });
        var asked = new List<string>();
        await Task.WhenAll(install, stop, Timed(Path.Combine(root, "asked"), async (service, _) =>
        {
            service.AskedWait = TimeSpan.FromSeconds(0.3);
            foreach (var kind in new[] { SettingsBackupManifest.Hand, SettingsBackupManifest.Daily })
            {
                var copy = service.MakeAsync(kind, null, null, default);
                await Task.WhenAny(copy, Task.Delay(5000));
                asked.Add(copy.Exception?.InnerException?.GetType().Name ?? copy.Status.ToString());
            }
        }));
        return ((await install).Seconds, (await stop).Seconds, string.Join(",", asked), string.Join(" | ", (await install).Lines.Concat((await stop).Lines)));
    }

    // A plugin's settings file cut short is left out of a copy; Jellyfin then starts the plugin with the defaults, which
    // replace the file. The copy after that has to say so: it is what the copies are for.
    private static async Task LostAndReplaced(Action<string, bool, string?> check, string root)
    {
        DataFolder(root);
        var service = Service(root, out _);
        async Task Now(string settings)
        {
            Put(root, "plugins/configurations/Jellyfin.Plugin.DogEar.xml", settings);
            await service.MakeAsync(SettingsBackupManifest.Hand, null, null, default);
        }

        await Now("<PluginConfiguration><Mine/></PluginConfiguration>");
        await Now("<PluginConfiguration><Mi");
        await Now("<PluginConfiguration/>");
        await Now("<PluginConfiguration><Mi");
        await Now("<PluginConfiguration/>");
        var changed = string.Join(" / ", service.Report().Copies.Select(c => c.Changed is null ? "-" : string.Join(",", c.Changed)));
        check("backup: a file left out of the copies between is compared with the last copy that has it: a plugin's settings replaced by the defaults show", changed == " /  / DogEar /  / -", changed);
        await Now("<PluginConfiguration><Mi");
        foreach (var old in service.Report().Copies.Skip(1))
        {
            service.Delete(old.Id);
        }

        await Now("<PluginConfiguration/>");
        check("backup: ...and with no copy that has it, one that has it again tells it", service.Report().Copies[0].Changed is ["DogEar"], null);
    }

    // The clock set years ahead for one copy (a board without a battery, before it asks the time), then right.
    private static async Task ClockAhead(Action<string, bool, string?> check, string root)
    {
        DataFolder(root);
        var service = Service(root, out _);
        await service.MakeAsync(SettingsBackupManifest.Daily, null, null, default);
        var ahead = Newest(root);
        ahead.CreatedUtc = DateTime.UtcNow.AddYears(4);
        Store(root).Write(ahead, []);
        await service.MakeAsync(SettingsBackupManifest.Hand, null, null, default);
        var copies = service.Report().Copies;
        check("backup: made after one the clock had put years ahead: its own time, and still the newest",
            copies.Count == 3 && copies[0].Kind == "hand" && (DateTime.UtcNow - copies[0].CreatedUtc).Duration() < TimeSpan.FromMinutes(1) && copies[1].CreatedUtc > DateTime.UtcNow.AddYears(3), string.Join(" ", copies.Select(c => c.Id)));
    }

    // Jellyfin answers once the limit has passed and the install has gone on: a copy made then would hold the settings as
    // they are after it. Here its plugin list is what doesn't answer, asked for once the files are read.
    private static async Task LateCopy(Action<string, bool, string?> check, string root)
    {
        DataFolder(root);
        using var asked = new ManualResetEventSlim();
        using var answer = new ManualResetEventSlim();
        var service = Service(root, out var lines, () =>
        {
            asked.Set();
            answer.Wait(5000);
            return "0.10.0.0";
        });
        service.InstallWait = TimeSpan.FromSeconds(1);
        await service.OnEvent(Installing("DogEar", "0.10.1.0"));
        var reached = asked.IsSet;
        answer.Set();
        await Task.Delay(500);
        check("backup: a copy that missed its limit isn't made afterwards", reached && lines.Count == 1 && Store(root).List().Count == 0, $"{reached} {string.Join(" | ", lines)}");
    }

    private static async Task Endpoints(Action<string, bool, string?> check, string root)
    {
        DataFolder(root);
        var api = new Server(root).Api(out var http);
        var report = (await api.Make()).Value;
        check("backup api: Back up now makes a copy, named after who asked, and answers with the list", report?.Copies is [{ Kind: "hand", By: "Admin" }] && http.Response.Headers.CacheControl == "no-store", null);
        var id = report!.Copies[0].Id;
        var download = api.Download(id) as FileStreamResult;
        var bytes = new byte[2];
        download?.FileStream.ReadExactly(bytes);
        download?.FileStream.Dispose();
        check("backup api: a copy downloads as its zip", download is { ContentType: "application/zip" } && download.FileDownloadName == id + ".zip" && bytes is [(byte)'P', (byte)'K'], download?.FileDownloadName);
        check("backup api: deleted, then not found", api.Delete(id) is NoContentResult && api.Delete(id) is NotFoundResult && api.Download(id) is NotFoundResult && api.List().Value?.Copies.Count == 0, null);
        check("backup api: the list names the start it is from", api.List().Value is { BootId.Length: 32 }, api.List().Value?.BootId);
        Directory.Delete(Path.Combine(root, "config"), true);
        Directory.Delete(Path.Combine(root, "root"), true);
        Directory.Delete(Path.Combine(root, "plugins"), true);
        check("backup api: a copy that can't be made says so", (await api.Make()).Result is ObjectResult { StatusCode: 500, Value: ProblemDetails { Detail: "The settings couldn't be copied." } }, null);
    }

    // ---- helpers

    // A data folder as Jellyfin lays it out, with a settings file of each sort.
    internal static void DataFolder(string root)
    {
        Put(root, "config/system.xml", System12);
        Put(root, "config/logging.json", "{}");
        Put(root, "config/ScheduledTasks/0a1b.js", "[]");
        Put(root, "root/default/Films/options.xml", "<LibraryOptions/>");
        Put(root, "root/default/Films/Films.mblink", "/media/films");
        Put(root, "root/default/Films/movies.collection", string.Empty);
        Put(root, "plugins/configurations/Jellyfin.Plugin.DogEar.xml", "<PluginConfiguration/>");
    }

    // With a settings file that is a named pipe: nobody writes to it, so it opens never, as a file on a share that has gone.
    private static async Task DataFolderWithPipe(string root)
    {
        DataFolder(root);
        using var mkfifo = System.Diagnostics.Process.Start("mkfifo", Path.Combine(root, "config", "stuck.xml"));
        await mkfifo.WaitForExitAsync();
    }

    internal static void Put(string root, string path, string text)
    {
        var file = Path.Combine(root, path);
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        File.WriteAllText(file, text);
    }

    private static PluginInstallingEventArgs Installing(string name, string version) => new(new InstallationInfo { Id = Guid.NewGuid(), Name = name, Version = Version.Parse(version) });

    internal static SettingsBackupStore Store(string root) => new(SettingsBackupService.FolderIn(TwoCopies.PathsIn(root)), NullLogger.Instance);

    internal static SettingsBackupManifest Newest(string root) => Store(root).Read(Store(root).List()[0])!;

    private static SettingsBackupService Service(string root, out List<string> lines, Func<string>? dogEar = null, CancellationToken stopping = default)
    {
        var server = new Server(root, stopping) { DogEar = dogEar ?? (() => "0.10.0.0") };
        lines = server.Lines;
        return server.Backups;
    }

    /// <summary>A server with its settings in a folder: DogEar running, a plugin turned off, and the services over them.</summary>
    internal sealed class Server
    {
        private static readonly Guid DogEarId = Guid.NewGuid();
        private static readonly Guid OffId = Guid.NewGuid();
        private readonly CancellationTokenSource _stopped = new();
        private readonly CancellationTokenSource _stopping = new();

        public Server(string root, CancellationToken stopping = default)
        {
            var running = Fake<IPlugin>.Of((m, _) => m.Name == nameof(IPlugin.GetPluginInfo) ? new PluginInfo("DogEar", new Version(0, 1), string.Empty, DogEarId, true) { ConfigurationFileName = "Jellyfin.Plugin.DogEar.xml" } : null);
            LocalPlugin Local(Guid id, string name, string version, IPlugin? instance, params string[] dlls) => new("/plugins/" + name, true, new PluginManifest { Id = id, Name = name, Version = version }) { Instance = instance, DllFiles = dlls.Select(d => "/plugins/" + name + "/" + d).ToList() };
            var plugins = Fake<IPluginManager>.Of((m, _) => m.Name == "get_Plugins"
                ? new[] { Local(OffId, "Off", "1.0.0.0", null, "Lib.dll", "Jellyfin.Plugin.Off.dll") }.Concat(OffUpdated ? [Local(OffId, "Off", "1.1.0.0", null)] : Array.Empty<LocalPlugin>()).Concat(DogEar() is { Length: > 0 } version ? [Local(DogEarId, "DogEar", version, running)] : Array.Empty<LocalPlugin>()).ToArray()
                : null);
            var host = Fake<IServerApplicationHost>.Of((m, _) => m.Name == "get_ApplicationVersionString" ? Jellyfin : m.Name == "get_RestoreBackupPath" ? Restores : null);
            stopping.Register(_stopping.Cancel);
            var lifetime = Fake<IHostApplicationLifetime>.Of((m, _) => m.Name == "get_ApplicationStopping" ? _stopping.Token : m.Name == "get_ApplicationStopped" ? _stopped.Token : null);
            PutBack = new SettingsPutBackService(TwoCopies.PathsIn(root), host, plugins, Fake<IServerConfigurationManager>.Of((m, _) => m.Name == "GetConfiguration" ? new EncodingOptions() : null), new Lines<SettingsPutBackService>(Lines, l => OnLine?.Invoke(l)));
            Backups = new SettingsBackupService(TwoCopies.PathsIn(root), host, plugins, PutBack, lifetime, new Lines<SettingsBackupService>(Lines));
            Restart = Services.Restart(TwoCopies.PathsIn(root), plugins, false);
        }

        public List<string> Lines { get; } = new();

        /// <summary>What a line putting back logs sets off.</summary>
        public Action<string>? OnLine { get; set; }

        /// <summary>Whether the plugin turned off was updated since Jellyfin started.</summary>
        public bool OffUpdated { get; init; }

        public string Jellyfin { get; set; } = "12.4.0";

        /// <summary>The backup of Jellyfin's own that the next start restores.</summary>
        public string? Restores { get; set; }

        /// <summary>DogEar's version; empty when it isn't installed.</summary>
        public Func<string> DogEar { get; init; } = () => "0.10.0.0";

        public SettingsPutBackService PutBack { get; }

        public SettingsBackupService Backups { get; }

        public RestartService Restart { get; }

        /// <summary>The page's endpoints, asked by an administrator.</summary>
        public SettingsBackupsController Api(out DefaultHttpContext http)
        {
            http = new DefaultHttpContext { User = new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.Name, "Admin")], "test")) };
            return new SettingsBackupsController(Backups, PutBack, Restart, NullLogger<SettingsBackupsController>.Instance) { ControllerContext = new ControllerContext { HttpContext = http } };
        }

        /// <summary>Stops as Jellyfin's host does; before the services have stopped, <paramref name="between"/>.</summary>
        public async Task Stop(Action? between = null)
        {
            await Backups.StartAsync(default);
            await _stopping.CancelAsync();
            await Backups.StopAsync(default);
            between?.Invoke();
            await _stopped.CancelAsync();
        }
    }
}
