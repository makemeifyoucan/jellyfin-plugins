// ---------------- Putting settings back from a copy
// What of a copy can be put back (SettingsPutBackRules), the request and what a stop does with it (SettingsPutBackService,
// called by SettingsBackupService as Jellyfin stops), and the endpoints. After Backups.cs, with its data folder and server.
using System.Reflection;
using System.Text;
using System.Xml.Linq;
using Jellyfin.Plugin.ServerControlInterface;
using Jellyfin.Plugin.ServerControlInterface.Api;
using Jellyfin.Plugin.ServerControlInterface.Backups;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Model.Configuration;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging.Abstractions;

static class PutBack
{
    private const string General = "config/system.xml";
    private const string Transcoding = "config/encoding.xml";
    private const string DogEar = "plugins/configurations/Jellyfin.Plugin.DogEar.xml";
    private const string Off = "plugins/configurations/Jellyfin.Plugin.Off.xml";
    private const string Films = "root/default/Films/options.xml";
    private const string Changed = "<PluginConfiguration><Changed/></PluginConfiguration>";

    public static async Task Run(Action<string, bool, string?> check)
    {
        var root = Directory.CreateTempSubdirectory("sci-putback-").FullName;
        try
        {
            Rules(check);
            Libraries(check);
            Folders(check);
            Unread(check);
            Recased(check);
            await Renamed(check, Path.Combine(root, "renamed"));
            await Running(check, Path.Combine(root, "running"));
            await AtTheStop(check, Path.Combine(root, "stop"));
            await TurnedOff(check, Path.Combine(root, "off"));
            await Refused(check, Path.Combine(root, "refused"));
            await CutShort(check, Path.Combine(root, "cut"));
            await NotCopied(check, Path.Combine(root, "notcopied"));
            await Failing(check, Path.Combine(root, "failing"));
            await Restoring(check, Path.Combine(root, "restoring"));
            await ChangedAgain(check, Path.Combine(root, "changed"));
            await Overtaken(check, Path.Combine(root, "overtaken"));
            await NotSaved(check, Path.Combine(root, "notsaved"));
            await SetAside(check, Path.Combine(root, "aside"));
            await Memory(check, Path.Combine(root, "memory"));
            await OnePartDamaged(check, Path.Combine(root, "damaged"));
            await Kept(check, Path.Combine(root, "kept"));
            await Endpoints(check, Path.Combine(root, "api"));
        }
        finally
        {
            Directory.Delete(root, true);
        }
    }

    private static string Told(IEnumerable<SettingsBackupChoice> choices)
        => string.Join(", ", choices.Select(c => c.Name + (c.Blocked is not null ? "!" + c.Blocked : c.Same ? "=" : "~") + (c.VersionNow is null ? string.Empty : $" {c.Version}>{c.VersionNow}")));

    private static string Naming(string element, string folder) => Backups.System12.Replace("</ServerConfiguration>", $"<{element}>{folder}</{element}></ServerConfiguration>", StringComparison.Ordinal);

    private static byte[] Bytes(string text) => Encoding.UTF8.GetBytes(text);

    private static void Rules(Action<string, bool, string?> check)
    {
        var (dogEar, off, gone, twin) = (Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid());
        SettingsBackupPlugin Ran(Guid id, string name, string version, string? file) => new() { Id = id, Name = name, Version = version, File = file };
        var then = new Dictionary<string, byte[]>
        {
            [General] = Bytes(Backups.System12),
            ["config/network.xml"] = Bytes("<A/>"),
            ["config/logging.json"] = Bytes("{}"),
            ["config/logging.default.json"] = Bytes("{}"),
            ["config/database.xml"] = Bytes("<A/>"),
            ["config/migrations.xml"] = Bytes("<A/>"),
            ["config/ScheduledTasks/a.js"] = Bytes("[]"),
            ["config/ScheduledTasks/b.js"] = Bytes("[]"),
            [Films] = Bytes("<LibraryOptions/>"),
            ["root/default/Films/Films.mblink"] = Bytes("/films"),
            ["root/default/Old/options.xml"] = Bytes("<LibraryOptions/>"),
            [DogEar] = Bytes("<A/>"),
            ["plugins/configurations/Off.xml"] = Bytes("<A/>"),
            ["plugins/configurations/Gone.xml"] = Bytes("<A/>"),
            ["plugins/configurations/Twin.xml"] = Bytes("<A/>")
        };
        var copy = new SettingsBackupManifest
        {
            ServerVersion = "12.4.0",
            Plugins = [Ran(dogEar, "DogEar", "0.10.0.0", "Jellyfin.Plugin.DogEar.xml"), Ran(off, "Off", "1.0", "Off.xml"), Ran(gone, "Gone", "1.0", "Gone.xml"), Ran(twin, "DogEar", "7.0", "Twin.xml")],
            Files = then.Keys.Append("config/encoding.xml").Select(p => new SettingsBackupFile { Path = p }).ToList() // encoding.xml: its checksum didn't match
        };
        SettingsNow Now(string server, Dictionary<string, byte[]>? files = null) => new(
            server,
            [Ran(dogEar, "DogEar", "0.11.0.0", "Jellyfin.Plugin.DogEar.xml"), Ran(off, "Off", "1.0", null), Ran(twin, "DogEar", "7.0", "Twin.xml")],
            ["Films"],
            files ?? new(then) { [General] = Bytes("<Other/>"), ["config/logging.json"] = Bytes("{ }"), ["config/ScheduledTasks/b.js"] = Bytes("[1]") });
        var choices = SettingsPutBackRules.Choices(copy, then, Now("12.4.0"));
        var told = Told(choices);
        check("put back: each part of a copy, changed since (~) or the same as now (=): Jellyfin's settings, task times, a library's options, plugins (one turned off too, each of two with one name); not the database engine's nor an old Jellyfin's conversions, nor what is no longer there, nor a damaged file",
            choices.Single(c => c.MovesServer).Name == "Networking" && told == "General~, Transcoding!damaged, Networking=, Database engine!never, Logging~, migrations.xml!never, Scheduled tasks~, Library Films=, Library Old!gone, DogEar= 0.10.0.0>0.11.0.0, DogEar=, Gone!gone, Off=", told);
        // A task's times get a file once they are changed.
        var since = SettingsPutBackRules.Choices(copy, then, Now("12.4.0", new(then) { ["config/ScheduledTasks/c.js"] = Bytes("[]") }));
        check("put back: task times set since the copy, which has none of them, stay: told, and not the same as now", string.Join(",", since.Where(c => c.Keeps).Select(c => c.Name)) == "Scheduled tasks" && Told(since).Contains("Scheduled tasks~", StringComparison.Ordinal) && !choices.Exists(c => c.Keeps), Told(since));
        told = Told(SettingsPutBackRules.Choices(copy, then, Now("12.5.0")));
        check("put back: once Jellyfin runs in another version, only plugins' settings, with both of the plugin's versions named",
            told == "General!version, Transcoding!version, Networking!version, Database engine!never, Logging!version, migrations.xml!never, Scheduled tasks!version, Library Films!version, Library Old!gone, DogEar= 0.10.0.0>0.11.0.0, DogEar=, Gone!gone, Off=", told);
        told = Told(SettingsPutBackRules.Choices(copy, then, Now("12.4.0", new())));
        check("put back: a file the server lost, or can't read, counts as changed", told.Contains("Networking~", StringComparison.Ordinal) && told.Contains("Off~", StringComparison.Ordinal) && told.Contains("Library Films~", StringComparison.Ordinal), told);
        foreach (var early in new[] { "<ServerConfiguration/>", Backups.System12.Replace("true", "false", StringComparison.Ordinal) })
        {
            then[General] = Bytes(early);
            told = Told(SettingsPutBackRules.Choices(copy, then, Now("12.4.0")));
            check("put back: not Jellyfin's General settings from before its first setup was finished, which would open it again to anyone", told.StartsWith("General!setup, ", StringComparison.Ordinal), told);
        }

        // Whole XML that says the setup was finished, and Jellyfin starts from its defaults all the same (ConfigurationHelper.cs:27-37), where it wasn't.
        foreach (var other in new[] { Backups.System12.Replace("ServerConfiguration", "A", StringComparison.Ordinal), Naming("LogFileRetentionDays", "x"),
            "<ServerConfiguration xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\" xsi:nil=\"true\"/>" })
        {
            then[General] = Bytes(other);
            told = Told(SettingsPutBackRules.Choices(copy, then, Now("12.4.0")));
            check("put back: nor General settings Jellyfin can't read, which would open it too", told.StartsWith("General!unread, ", StringComparison.Ordinal), told);
        }
    }

    // The folders Jellyfin needs to start (12.4's BaseConfigurationManager.cs:228-231, ServerConfigurationManager.cs:74-80, Program.cs:199).
    private static void Folders(Action<string, bool, string?> check)
    {
        foreach (var (path, element) in new[] { (General, "CachePath"), (General, "MetadataPath"), ("config/encoding.xml", "TranscodingTempPath"), ("config/encoding.xml", "EncoderAppPath") })
        {
            var copy = new SettingsBackupManifest { Files = [new() { Path = path }] };
            var then = Bytes(Naming(element, "/then"));
            foreach (var (now, stays) in new (string?, string?)[] { (Naming(element, "/now"), "/now"), (Backups.System12, null), (null, null) }) // null: lost, or not whole
            {
                var server = new SettingsNow(string.Empty, [], [], now is null ? new() : new() { [path] = Bytes(now) });
                var written = XDocument.Parse(Encoding.UTF8.GetString(SettingsPutBackRules.Content(path, then, server))).Root!;
                check($"put back: {element} stays as it is now ({stays ?? "none"}), the rest as copied", written.Element(element)?.Value == stays && written.Element("ServerName")?.Value == "Home", written.ToString());
                var choice = SettingsPutBackRules.Choices(copy, new Dictionary<string, byte[]> { [path] = then }, server)[0];
                check($"put back: ...and the form names the copy's, the rest the same as now unless it is lost ({stays ?? "none"})", string.Join(",", choice.OtherFolders) == "/then" && choice.Same == (server.Files.Count > 0), string.Join(",", choice.OtherFolders) + " " + choice.Same);
            }

            var same = SettingsPutBackRules.Choices(copy, new Dictionary<string, byte[]> { [path] = then }, new SettingsNow(string.Empty, [], [], new() { [path] = then }))[0];
            check($"put back: {element} the same: nothing to name", same.OtherFolders.Count == 0 && same.Same, string.Join(",", same.OtherFolders));
        }

        // With the file lost, the ffmpeg in use is the one Jellyfin runs with: the copy's may have gone, or work no more, and
        // Jellyfin may find none without the one chosen (MediaEncoder.cs:179-207).
        var running = new SettingsNow(string.Empty, [], [], new()) { Ffmpeg = "/opt/ffmpeg7/ffmpeg" };
        foreach (var chosen in new[] { Environment.ProcessPath!, "/opt/ffmpeg7/ffmpeg" }) // one that is there, but isn't ffmpeg; the same
        {
            var then = Bytes(Naming("EncoderAppPath", chosen));
            var choice = SettingsPutBackRules.Choices(new SettingsBackupManifest { Files = [new() { Path = Transcoding }] }, new Dictionary<string, byte[]> { [Transcoding] = then }, running)[0];
            check($"put back: with the file lost, the ffmpeg Jellyfin runs with stays, not {chosen} of the copy",
                XDocument.Parse(Encoding.UTF8.GetString(SettingsPutBackRules.Content(Transcoding, then, running))).Root!.Element("EncoderAppPath")?.Value == running.Ffmpeg
                && string.Join(",", choice.OtherFolders) == (chosen == running.Ffmpeg ? string.Empty : chosen), string.Join(",", choice.OtherFolders));
        }

        // What Jellyfin found ffmpeg at, which it writes as it starts (12.4's MediaEncoder.cs:212-215): never the copy's, and nothing to say of it.
        var found = Bytes(Naming("EncoderAppPathDisplay", "/then"));
        var today = new SettingsNow(string.Empty, [], [], new() { [Transcoding] = Bytes(Naming("EncoderAppPathDisplay", "/now")) });
        var transcoding = SettingsPutBackRules.Choices(new SettingsBackupManifest { Files = [new() { Path = Transcoding }] }, new Dictionary<string, byte[]> { [Transcoding] = found }, today)[0];
        check("put back: where Jellyfin found ffmpeg stays as it is now, and is neither named nor a change",
            Encoding.UTF8.GetString(SettingsPutBackRules.Content(Transcoding, found, today)).Contains("/now", StringComparison.Ordinal) && transcoding.Same && transcoding.OtherFolders.Count == 0, string.Join(",", transcoding.OtherFolders) + " " + transcoding.Same);
    }

    // The ffmpeg Jellyfin runs with is asked of its settings in memory.
    private static async Task Running(Action<string, bool, string?> check, string root)
    {
        var service = new SettingsPutBackService(TwoCopies.PathsIn(root), Fake<IServerApplicationHost>.Of((m, _) => m.Name == "get_ApplicationVersionString" ? "12.4.0" : null), Services.NoPlugins,
            Fake<IServerConfigurationManager>.Of((m, a) => m.Name == "GetConfiguration" && (string)a![0]! == "encoding" ? new EncodingOptions { EncoderAppPath = "/opt/ffmpeg7/ffmpeg" } : null), NullLogger<SettingsPutBackService>.Instance);
        var now = await (Task<SettingsNow>)typeof(SettingsPutBackService).GetMethod("NowAsync", BindingFlags.Instance | BindingFlags.NonPublic)!.Invoke(service, [CancellationToken.None])!;
        check("put back: the ffmpeg in use is the one of the settings Jellyfin runs with", now.Ffmpeg == "/opt/ffmpeg7/ffmpeg", now.Ffmpeg);
    }

    // A control character saved in a setting: Jellyfin can't read the file again, and starts it afresh (12.4's
    // ConfigurationHelper.cs:27-37). This plugin reads its own all the same.
    private static void Unread(Action<string, bool, string?> check)
    {
        const string Own = "plugins/configurations/Jellyfin.Plugin.ServerControlInterface.xml";
        var bad = Bytes("<A><B>&#x1B;</B></A>");
        var then = new[] { "config/network.xml", Films, DogEar, Own }.ToDictionary(p => p, _ => bad);
        SettingsBackupPlugin Ran(string name) => new() { Id = Guid.NewGuid(), Name = name, Version = "1.0", File = $"Jellyfin.Plugin.{name}.xml" };
        List<SettingsBackupPlugin> plugins = [Ran("DogEar"), Ran("ServerControlInterface")];
        var copy = new SettingsBackupManifest { Plugins = [.. plugins], Files = then.Keys.Select(p => new SettingsBackupFile { Path = p }).ToList() };
        var told = Told(SettingsPutBackRules.Choices(copy, then, new SettingsNow(string.Empty, plugins, ["Films"], new())));
        check("put back: not a file Jellyfin can't read, which it would write its defaults over; this plugin's own, which it reads, all the same",
            told == "Networking!unread, Library Films!unread, DogEar!unread, ServerControlInterface~", told);

        then = new() { ["config/Mine.XML"] = bad, [Own] = Bytes("<A/>") };
        copy = new SettingsBackupManifest { Plugins = [new() { Id = plugins[0].Id, Name = "DogEar", Version = "1.0", File = Own.Split('/')[^1] }], Files = then.Keys.Select(p => new SettingsBackupFile { Path = p }).ToList() };
        told = Told(SettingsPutBackRules.Choices(copy, then, new SettingsNow(string.Empty, plugins, [], new())));
        check("put back: nor one whose name ends in .XML; and a plugin's file goes by the plugin that reads it now, whatever an uploaded copy calls it", told == "Mine.XML!unread, ServerControlInterface~", told);
    }

    // Jellyfin's own files go by their exact names. On a drive that ignores case (Windows) config/Encoding.xml is the same file
    // as encoding.xml, which the rules know, and on any other Jellyfin never reads it: either way it isn't put back.
    private static void Recased(Action<string, bool, string?> check)
    {
        var then = new[] { "config/System.xml", "config/Encoding.XML", "config/Network.xml", "config/Database.xml", "config/MIGRATIONS.xml", "config/Branding.xml", "config/Logging.json", "config/Mine.xml", "config/encoding.xml" }.ToDictionary(p => p, _ => Bytes("<A/>"));
        var copy = new SettingsBackupManifest { Files = then.Keys.Select(p => new SettingsBackupFile { Path = p }).ToList() };
        var told = Told(SettingsPutBackRules.Choices(copy, then, new SettingsNow(string.Empty, [], [], new() { ["config/encoding.xml"] = then["config/encoding.xml"], ["config/ENCODING.xml"] = Bytes("<B/>") })));
        check("put back: not a file of Jellyfin's named in another case; the one named as Jellyfin does, and other files, all the same",
            told == "General!case, Branding!case, Transcoding!case, Transcoding=, Networking!case, Database engine!case, Logging!case, MIGRATIONS.xml!case, Mine.xml~", told);

        // A plugin's file goes by the name the plugin reads now, once it says which.
        then = new[] { "Dogear.xml", "DogEar.xml", "off.xml", "traKt.xml" }.ToDictionary(p => SettingsFiles.PluginsPrefix + p, _ => Bytes("<A/>"));
        copy = new SettingsBackupManifest { Plugins = [new() { Id = Guid.NewGuid(), Name = "Off", Version = "1.0", File = "off.xml" }], Files = then.Keys.Select(p => new SettingsBackupFile { Path = p }).ToList() };
        List<SettingsBackupPlugin> plugins = [new() { Id = Guid.NewGuid(), Name = "DogEar", Version = "1.0", File = "DogEar.xml" }, new() { Id = copy.Plugins[0].Id, Name = "Off", Version = "1.0", Guesses = ["Off.xml"] }, new() { Id = Guid.NewGuid(), Name = "Trakt", Version = "1.0", Guesses = ["Trakt.xml"] }];
        told = Told(SettingsPutBackRules.Choices(copy, then, new SettingsNow(string.Empty, plugins, [], new())));
        check("put back: nor a plugin's, which it wouldn't read on a drive that minds case, while one turned off doesn't say its file's name", told == "DogEar!case, DogEar~, Off~, Trakt~", told);

        // Its own file so named on the disk (Windows: a plugin's program renamed since it was first saved): one rule everywhere.
        told = Told(SettingsPutBackRules.Choices(copy, then, new SettingsNow(string.Empty, plugins, [], new() { ["plugins/configurations/Dogear.xml"] = Bytes("<B/>") })));
        check("put back: nor where the server has a plugin's file under that name too", told.StartsWith("DogEar!case, ", StringComparison.Ordinal), told);
    }

    // The server's own files renamed by hand. A disk that ignores case (Windows) still has each by the name it is read by, and
    // the folders General and Transcoding settings name stay; on any other disk such a file is a stray one.
    private static async Task Renamed(Action<string, bool, string?> check, string root)
    {
        const string Options = "root/default/Films/Options.xml";
        const string Plugin = "plugins/configurations/jellyfin.plugin.dogear.xml";
        Backups.Put(root, "config/System.xml", Naming("CachePath", "/ssd/cache"));
        Backups.Put(root, "config/Encoding.xml", Naming("TranscodingTempPath", "/ssd/transcodes"));
        Backups.Put(root, "config/Mine.xml", "<A/>");
        Backups.Put(root, Options, "<LibraryOptions/>");
        Backups.Put(root, Plugin, "<PluginConfiguration/>");
        async Task<Dictionary<string, byte[]>> Read(Func<string, string?>? open)
            => (await SettingsFiles.ReadAsync(TwoCopies.PathsIn(root), default, open)).Files.ToDictionary(f => f.Path, f => f.Bytes);
        string? IgnoringCase(string file) => File.Exists(file) ? file : Array.Find(Directory.GetFiles(Path.GetDirectoryName(file)!), f => f.Equals(file, StringComparison.OrdinalIgnoreCase));

        var files = await Read(IgnoringCase);
        check("backup: on a disk that ignores case, a file of Jellyfin's renamed in other capitals goes by the name it is read by; a plugin's by its own",
            files.Keys.SequenceEqual(new[] { General, Transcoding, "config/Mine.xml", Films, Plugin }.Order(StringComparer.Ordinal)), string.Join(" ", files.Keys));

        var then = new Dictionary<string, byte[]> { [General] = Bytes(Naming("CachePath", "/then")), [Transcoding] = Bytes(Naming("TranscodingTempPath", "/then")) };
        var copy = new SettingsBackupManifest { Files = then.Keys.Select(p => new SettingsBackupFile { Path = p }).ToList() };
        var now = new SettingsNow(string.Empty, [], [], files);
        var written = string.Concat(then.Select(f => Encoding.UTF8.GetString(SettingsPutBackRules.Content(f.Key, f.Value, now))));
        var others = SettingsPutBackRules.Choices(copy, then, now).Sum(c => c.OtherFolders.Count);
        check("put back: over General and Transcoding settings so renamed, the folders in use stay, and the copy's are named",
            written.Contains("<CachePath>/ssd/cache<", StringComparison.Ordinal) && written.Contains("<TranscodingTempPath>/ssd/transcodes<", StringComparison.Ordinal) && !written.Contains("/then", StringComparison.Ordinal) && others == 2, written);

        Backups.Put(root, General, Backups.System12);
        files = await Read(IgnoringCase);
        check("backup: with the exact name there too (a disk that minds case, whatever it answers), each file keeps its own", files.ContainsKey(General) && files.ContainsKey("config/System.xml"), string.Join(" ", files.Keys));
        File.Delete(Path.Combine(root, General));
        if (!File.Exists(Path.Combine(root, General))) // this disk minds case
        {
            files = await Read(null);
            check("backup: on a disk that minds case, a file in other capitals is a stray one, by its own name", files.ContainsKey("config/System.xml") && !files.ContainsKey(General) && files.ContainsKey(Options), string.Join(" ", files.Keys));

            Backups.Put(root, "config/SYSTEM.xml", Naming("CachePath", "/ssd/cache"));
            files = await Read(IgnoringCase);
            check("backup: two in other capitals, on a share that ignores case and lists both: one file, by the name it is read by, so its folders stay in a put back",
                files.Keys.Count(k => k.Equals(General, StringComparison.OrdinalIgnoreCase)) == 1
                && Encoding.UTF8.GetString(SettingsPutBackRules.Content(General, then[General], new SettingsNow(string.Empty, [], [], files))).Contains("<CachePath>/ssd/cache<", StringComparison.Ordinal), string.Join(" ", files.Keys));
        }
    }

    private static void Libraries(Action<string, bool, string?> check)
    {
        const string Then = "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<LibraryOptions>\n  <Enabled>false</Enabled>\n  <PathInfos><MediaPathInfo><Path>/old</Path></MediaPathInfo></PathInfos>\n  <CustomTagDelimiters><string> </string></CustomTagDelimiters>\n  <SeasonZeroDisplayName>&#x1B;é</SeasonZeroDisplayName>\n</LibraryOptions>";
        var copy = new SettingsBackupManifest { Files = [new() { Path = Films }] };
        SettingsNow Now(string? options) => new(
            string.Empty,
            [],
            ["Films"],
            new[] { (Films, options), ("root/default/Films/b.mblink", "/b & c"), ("root/default/Films/a.mblink", "/a"), ("root/default/Films 2/c.mblink", "/c") }.Where(f => f.Item2 is not null).ToDictionary(f => f.Item1, f => Bytes(f.Item2!)));
        foreach (var options in new[] { "<LibraryOptions><Enabled>true</Enabled></LibraryOptions>", null })
        {
            var written = Encoding.UTF8.GetString(SettingsPutBackRules.Content(Films, Bytes(Then), Now(options)));
            check("put back: a library's options with the folders it has today" + (options is null ? ", its options file lost too" : string.Empty),
                written.Contains("<Enabled>false</Enabled>", StringComparison.Ordinal) && written.Contains("<string> </string>", StringComparison.Ordinal) && written.Contains("é</SeasonZeroDisplayName>", StringComparison.Ordinal) && !written.Contains("/old", StringComparison.Ordinal)
                && string.Concat(written.Split("<PathInfos>")[^1].Where(c => !char.IsWhiteSpace(c))) == "<MediaPathInfo><Path>/a</Path></MediaPathInfo><MediaPathInfo><Path>/b&amp;c</Path></MediaPathInfo></PathInfos></LibraryOptions>"
                && SettingsFiles.IsWhole(".xml", Bytes(written)), written);
        }

        var readable = Then.Replace("&#x1B;", string.Empty, StringComparison.Ordinal);
        var moved = readable.Replace("/old", "/a", StringComparison.Ordinal).Replace("\n  ", " ", StringComparison.Ordinal);
        bool Same(string now) => SettingsPutBackRules.Choices(copy, new Dictionary<string, byte[]> { [Films] = Bytes(readable) }, Now(now))[0].Same;
        check("put back: a library whose folders alone changed is the same as now", Same(moved) && !Same(moved.Replace("false", "true", StringComparison.Ordinal)) && !Same(moved.Replace("<string> </string>", "<string></string>", StringComparison.Ordinal)), null);
    }

    // A server with a copy made, everything changed since, and the copy's id.
    private static async Task<(Backups.Server Server, string Id)> ChangedSince(string root)
    {
        var server = new Backups.Server(root);
        Backups.DataFolder(root);
        await server.Backups.MakeAsync(SettingsBackupManifest.Hand, null, null, default);
        Backups.Put(root, General, Backups.System12.Replace("Home", "Den", StringComparison.Ordinal));
        Backups.Put(root, DogEar, Changed);
        Backups.Put(root, Films, "<LibraryOptions><Enabled>false</Enabled></LibraryOptions>");
        return (server, Backups.Store(root).List()[0].Id);
    }

    private static string Read(string root, string path) => File.ReadAllText(Path.Combine(root, path));

    private static bool GeneralIsBack(string root) => XNode.DeepEquals(XDocument.Parse(Read(root, General)).Root, XDocument.Parse(Backups.System12).Root);

    private static string StateOf(string root) => Path.Combine(root, "data", "ServerControlInterface", "put-back.json");

    // A folder where the file goes: it can't be moved over.
    private static void Unwritable(string file)
    {
        File.Delete(file);
        Directory.CreateDirectory(Path.Combine(file, "x"));
    }

    private static string Told(SettingsPutBackRequest? request)
        => request is null ? "none" : (request.DoneUtc is null ? "waits" : "done") + (request.Missed ? " missed" : string.Empty) + ": " + string.Join(", ", request.Files.Select(f => f.Part + " " + f.State + (f.Why is null ? string.Empty : " " + f.Why)));

    private static async Task AtTheStop(Action<string, bool, string?> check, string root)
    {
        var (server, id) = await ChangedSince(root);
        var answer = await server.PutBack.AskAsync(id, [General, Films], "Admin", default);
        var asked = server.PutBack.Current();
        check("put back: asked for, it waits, and nothing changes", answer == SettingsPutBackAnswer.Waits && Told(asked) == "waits: General waiting, Library Films waiting" && asked!.Backup == id && Read(root, General).Contains("Den", StringComparison.Ordinal), Told(asked));
        check("put back: another request while one waits is refused", await server.PutBack.AskAsync(id, [DogEar], null, default) == SettingsPutBackAnswer.AnotherWaits && server.PutBack.Current()!.Files.Count == 2, null);
        string? between = null;
        await server.Stop(() => between = Read(root, General));
        var newest = Backups.Store(root).List()[0];
        check("put back: at the stop, first a copy of the settings as they are, then, once the services have stopped, the files asked for; no other is touched",
            between!.Contains("Den", StringComparison.Ordinal) && newest.Kind == "putback" && GeneralIsBack(root) && !Read(root, Films).Contains("Enabled", StringComparison.Ordinal) && Read(root, Films).Contains("/media/films", StringComparison.Ordinal) && Read(root, DogEar) == Changed,
            newest.Kind + " " + Read(root, Films) + string.Join("|", server.Lines));
        var next = new Backups.Server(root);
        check("put back: told after the next start", Told(next.PutBack.Current()) == "done: General back, Library Films back" && next.Backups.Report().PutBack is { DoneUtc: not null }, Told(next.PutBack.Current()));
        Backups.Put(root, General, Backups.System12.Replace("Home", "Attic", StringComparison.Ordinal));
        await next.Stop();
        check("put back: once: the stop after it leaves the settings alone", Read(root, General).Contains("Attic", StringComparison.Ordinal) && Backups.Store(root).List()[0].Kind == "stop", null);
        next = new Backups.Server(root);
        var undo = await next.PutBack.AskAsync(newest.Id, [General], null, default);
        await next.Stop();
        check("put back: the copy made before it undoes it", Read(root, General).Contains("Den", StringComparison.Ordinal), undo + " " + Told(next.PutBack.Current()) + " " + string.Join("|", next.Lines));
    }

    private static async Task TurnedOff(Action<string, bool, string?> check, string root)
    {
        // One updated while turned off: Jellyfin has both versions until its next start, the new one without its assemblies
        // (12.4's PluginManager.cs:245, 827).
        foreach (var updated in new[] { false, true })
        {
            var folder = Path.Combine(root, updated.ToString());
            Backups.DataFolder(folder);
            Backups.Put(folder, Off, "<A/>");
            var server = new Backups.Server(folder) { OffUpdated = updated };
            await server.Backups.MakeAsync(SettingsBackupManifest.Hand, null, null, default);
            var off = (await server.PutBack.ChoicesAsync(Backups.Store(folder).List()[0].Id, default))!.Parts[^1];
            check("put back: a plugin turned off since before the copy is installed all the same" + (updated ? ", updated meanwhile too" : string.Empty), off is { Name: "Off", Blocked: null, VersionNow: null }, off.Name + " " + off.Blocked);
        }
    }

    private static async Task Refused(Action<string, bool, string?> check, string root)
    {
        var (server, id) = await ChangedSince(root);
        Backups.Put(root, "secret.xml", "<A/>");
        var answers = new List<SettingsPutBackAnswer>();
        foreach (var files in new string[][] { [], ["config/nothing.xml"], [General, "../secret.xml"], ["root/default/Films/Films.mblink"], ["settings-backup.json"] })
        {
            answers.Add(await server.PutBack.AskAsync(id, files, null, default));
        }

        check("put back: nothing asked for, a file the copy doesn't have, or one of a library's that isn't its options: refused, with all asked for beside it",
            answers.TrueForAll(a => a == SettingsPutBackAnswer.Refused) && server.PutBack.Current() is null, string.Join(",", answers));
        check("put back: from a copy there isn't, or a damaged one: no such copy", await server.PutBack.AskAsync("../" + id, [General], null, default) == SettingsPutBackAnswer.NoCopy && await Damaged(), null);
        var thrown = new[] { "config/../secret.xml", "config/a/b.xml", "root/default/../x.xml", "root/default/options.xml", "plugins/configurations/", "data/x.xml", "/etc/x.xml", "config/.." }.Count(name =>
        {
            try
            {
                SettingsFiles.FileOf(TwoCopies.PathsIn(root), name);
                return false;
            }
            catch (ArgumentException)
            {
                return true;
            }
        });
        check("put back: a name that leads elsewhere has no place on the server", thrown == 8 && SettingsFiles.FileOf(TwoCopies.PathsIn(root), Films) == Path.Combine(root, Films), thrown.ToString());

        string[] places = ["config/system.xml", "config/logging.json", "config/ScheduledTasks/0a1b.js", "config/ScheduledTasks.xml", Films, "root/default/Films/Films.mblink", DogEar];
        check("put back: each file a copy takes goes where it was, wherever its folder is", places.All(p => SettingsFiles.FileOf(TwoCopies.PathsIn(root), p) == Path.Combine(root, p)), null);

        async Task<bool> Damaged()
        {
            File.WriteAllText(Backups.Store(root).Find(id)!.File, "not a zip");
            return await server.PutBack.AskAsync(id, [General], null, default) == SettingsPutBackAnswer.NoCopy;
        }
    }

    // Docker kills Jellyfin 10 seconds after asking it to stop: before its services have stopped, or part of the way through.
    private static async Task CutShort(Action<string, bool, string?> check, string root)
    {
        var (server, id) = await ChangedSince(root);
        await server.PutBack.AskAsync(id, [General, DogEar], null, default);
        var next = new Backups.Server(root);
        check("put back: a stop killed before it: still waiting, and said", Told(next.PutBack.Current()) == "waits missed: General waiting, DogEar waiting", Told(next.PutBack.Current()));

        // Killed after the first file: the request as it was saved then.
        var half = next.PutBack.Current()!;
        half.Files[0].State = SettingsPutBackFile.Back;
        JsonStateFile.Write(StateOf(root), half, NullLogger.Instance);
        await next.Stop();
        check("put back: one killed part of the way through is finished at the next stop, from where it was", Told(next.PutBack.Current()) == "done: General back, DogEar back" && Read(root, General).Contains("Den", StringComparison.Ordinal) && Read(root, DogEar) == "<PluginConfiguration/>", Told(next.PutBack.Current()));

        // Killed as it wrote one, noted beforehand: that one may be back, and is never written again.
        await next.PutBack.AskAsync(id, [General, DogEar], null, default);
        half = next.PutBack.Current()!;
        (half.Files[0].State, half.Files[0].Why) = (SettingsPutBackFile.Failed, SettingsPutBackFile.CutShort);
        JsonStateFile.Write(StateOf(root), half, NullLogger.Instance);
        Backups.Put(root, DogEar, Changed);
        next = new Backups.Server(root);
        await next.Stop();
        check("put back: one killed as it wrote a file goes on with the others, and tells of that one", Told(next.PutBack.Current()) == "done: General failed cut, DogEar back" && Read(root, General).Contains("Den", StringComparison.Ordinal) && Read(root, DogEar) == "<PluginConfiguration/>", Told(next.PutBack.Current()));
        half.Files.RemoveAt(1);
        JsonStateFile.Write(StateOf(root), half, NullLogger.Instance);
        check("put back: ...and when that was the last, nothing waits", Told(new Backups.Server(root).PutBack.Current()) == "done: General failed cut", Told(new Backups.Server(root).PutBack.Current()));
    }

    private static async Task NotCopied(Action<string, bool, string?> check, string root)
    {
        var (server, id) = await ChangedSince(root);
        await server.PutBack.AskAsync(id, [General], null, default);
        server.Backups.StopWait = TimeSpan.Zero; // the copy of the settings as they are fails
        await server.Stop();
        check("put back: not when the settings as they are couldn't be copied first; it waits, and says so", Told(new Backups.Server(root).PutBack.Current()) == "waits missed: General waiting" && Read(root, General).Contains("Den", StringComparison.Ordinal), Told(server.PutBack.Current()));
        server = new Backups.Server(root);
        await server.Stop();
        check("put back: ...and the next stop does it", Told(server.PutBack.Current()) == "done: General back" && GeneralIsBack(root), Told(server.PutBack.Current()));

        // A drive that doesn't answer: the copy fails for it, and nothing more is asked of it.
        var stuck = Path.Combine(root, "stuck");
        if (OperatingSystem.IsWindows())
        {
            return;
        }

        (server, _) = await ChangedSince(stuck);
        using (var mkfifo = System.Diagnostics.Process.Start("mkfifo", StateOf(stuck)))
        {
            await mkfifo.WaitForExitAsync();
        }

        server.Backups.StopWait = TimeSpan.FromSeconds(0.3);
        var stop = server.Stop();
        check("put back: a stop isn't held up when what waits can't be read", await Task.WhenAny(stop, Task.Delay(5000)) == stop, null);
    }

    private static async Task Failing(Action<string, bool, string?> check, string root)
    {
        var (server, id) = await ChangedSince(root);
        await server.PutBack.AskAsync(id, [General, DogEar], null, default);
        await server.Stop(() =>
        {
            Unwritable(Path.Combine(root, General));
        });
        check("put back: a file that can't be put back is told of, and the others are back", Told(server.PutBack.Current()) == "done: General failed keep, DogEar back" && Read(root, DogEar) == "<PluginConfiguration/>" && server.Lines.Exists(l => l.StartsWith("Error: Server Control Interface: couldn't put back config/system.xml", StringComparison.Ordinal)), Told(server.PutBack.Current()) + string.Join("|", server.Lines));
    }

    // Missed by a stop, a request can wait across an update of Jellyfin, a plugin's removal or damage to the copy.
    private static async Task Overtaken(Action<string, bool, string?> check, string root)
    {
        var (server, id) = await ChangedSince(root);
        await server.PutBack.AskAsync(id, [General, DogEar], null, default);
        server = new Backups.Server(root) { Jellyfin = "12.5.0", DogEar = () => string.Empty };
        await server.Stop();
        check("put back: Jellyfin updated and the plugin removed before it was done: neither is written, and it says why", Told(server.PutBack.Current()) == "done: General failed version, DogEar failed gone" && Read(root, General).Contains("Den", StringComparison.Ordinal) && Read(root, DogEar) == Changed, Told(server.PutBack.Current()));
        server = new Backups.Server(root);
        await server.PutBack.AskAsync(id, [General], null, default);
        File.Delete(Backups.Store(root).Find(id)!.File);
        await server.Stop();
        check("put back: the copy gone meanwhile: said", Told(server.PutBack.Current()) == "done: General failed damaged", Told(server.PutBack.Current()));
    }

    // Jellyfin restores one of its own backups as it starts again (12.4's Program.cs:205-211), over what a stop puts back.
    private static async Task Restoring(Action<string, bool, string?> check, string root)
    {
        var (server, id) = await ChangedSince(root);
        server.Restores = "/backup.zip";
        await server.PutBack.AskAsync(id, [General], null, default);
        await server.Stop();
        check("put back: a stop that restores Jellyfin's own backup leaves it waiting, and the log says why", Told(server.PutBack.Current()) == "waits: General waiting" && Read(root, General).Contains("Den", StringComparison.Ordinal) && server.Lines.Exists(l => l.StartsWith("Warning: ", StringComparison.Ordinal) && l.Contains("restores", StringComparison.Ordinal)), Told(server.PutBack.Current()) + string.Join("|", server.Lines));
        server = new Backups.Server(root);
        await server.Stop();
        check("put back: ...and the next stop does it", Told(server.PutBack.Current()) == "done: General back", Told(server.PutBack.Current()));
    }

    // Once its services have stopped Jellyfin still disposes them: a task that ends then, or a plugin, can save its settings.
    private static async Task ChangedAgain(Action<string, bool, string?> check, string root)
    {
        var (server, id) = await ChangedSince(root);
        await server.PutBack.AskAsync(id, [General, Films, DogEar], null, default);
        await server.Stop();
        Backups.Put(root, DogEar, Changed);
        async Task<string> Start()
        {
            server = new Backups.Server(root);
            await server.Backups.StartAsync(default);
            await TwoCopies.Until(() => server.PutBack.Current() is not { Checked: false });
            return Told(server.PutBack.Current());
        }

        var told = await Start();
        check("put back: one written over before Jellyfin is up again is told of, the others are back", told == "done: General back, Library Films back, DogEar failed changed", told);
        Backups.Put(root, General, Backups.System12.Replace("Home", "Later", StringComparison.Ordinal));
        told = await Start();
        check("put back: ...looked at once: what is changed later is an administrator's", told == "done: General back, Library Films back, DogEar failed changed", told);

        // Jellyfin stops before the look is done (a slow drive): by then the changes are an administrator's, and the next
        // start may have a request of its own in the file.
        await server.PutBack.AskAsync(id, [General], null, default);
        await server.Stop();
        Backups.Put(root, General, Backups.System12.Replace("Home", "Later", StringComparison.Ordinal));
        var stopping = new CancellationToken(true);
        server = new Backups.Server(root, stopping);
        await server.PutBack.Started(stopping);
        check("put back: ...and not once Jellyfin stops", Told(server.PutBack.Current()) == "done: General back", Told(server.PutBack.Current()));
        await server.Stop();
        told = await Start();
        check("put back: ...nor at the start after that", told == "done: General back", told);
    }

    // Jellyfin's data on a full disk, its configuration on another: the files can be written, but not what became of them.
    private static async Task NotSaved(Action<string, bool, string?> check, string root)
    {
        var (server, id) = await ChangedSince(root);
        await server.PutBack.AskAsync(id, [General, DogEar], null, default);
        var state = StateOf(root);
        Unwritable(Path.Combine(root, General)); // so its write fails, and is logged
        server.OnLine = line =>
        {
            if (line.Contains("couldn't put back", StringComparison.Ordinal))
            {
                Unwritable(state);
            }
        };
        await server.Stop();
        check("put back: no more is written once what becomes of it can't be saved: the next stop would do it again, over newer changes", Read(root, DogEar) == Changed, string.Join("|", server.Lines));
    }

    // A file the stop's copy leaves out (over 5 MB, or not whole), or saved after it: put back over, it would be lost.
    private static async Task SetAside(Action<string, bool, string?> check, string root)
    {
        var (server, id) = await ChangedSince(root);
        var big = "<A>" + new string('x', (int)SettingsFiles.MaxSize) + "</A>";
        Backups.Put(root, DogEar, big);
        Backups.Put(root, Films, "<LibraryOptions><Ena");
        await server.PutBack.AskAsync(id, [General, Films, DogEar, "config/logging.json"], null, default);
        await server.Stop(() => Backups.Put(root, General, "<ServerConfiguration>saved as it stopped</ServerConfiguration>"));
        var aside = Path.Combine(SettingsBackupService.FolderIn(TwoCopies.PathsIn(root)), "replaced"); // private, and out of Jellyfin's reach: see FolderIn
        string At(string path) => File.Exists(Path.Combine(aside, path)) ? File.ReadAllText(Path.Combine(aside, path)) : "none";
        check("put back: what the copy made first doesn't have is set aside, and told: a file over 5 MB, one cut short, one saved since",
            At(DogEar) == big && At(Films) == "<LibraryOptions><Ena" && At(General).Contains("saved as it stopped", StringComparison.Ordinal) && At("config/logging.json") == "none"
            && string.Join(",", server.PutBack.Current()!.Files.Where(f => f.SetAside).Select(f => f.Part)) == "General,Library Films,DogEar" && Read(root, DogEar) == "<PluginConfiguration/>"
            && (OperatingSystem.IsWindows() || File.GetUnixFileMode(Path.Combine(aside, DogEar)) == (UnixFileMode.UserRead | UnixFileMode.UserWrite)), Told(server.PutBack.Current()));

        // One deleted since has nothing to set aside.
        (server, id) = await ChangedSince(Path.Combine(root, "gone"));
        await server.PutBack.AskAsync(id, [DogEar], null, default);
        File.Delete(Path.Combine(root, "gone", DogEar));
        await server.Stop();
        check("put back: a file deleted since is back", Told(server.PutBack.Current()) == "done: DogEar back" && !server.PutBack.Current()!.Files[0].SetAside && Read(Path.Combine(root, "gone"), DogEar) == "<PluginConfiguration/>", Told(server.PutBack.Current()) + string.Join("|", server.Lines));

        // One that can't be read, for now or for good, can't be kept.
        (server, id) = await ChangedSince(Path.Combine(root, "locked"));
        await server.PutBack.AskAsync(id, [DogEar], null, default);
        var locked = Path.Combine(root, "locked", DogEar);
        using (new FileStream(locked, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
        {
            await server.Stop();
        }

        check("put back: a file that can't be kept isn't written over, and told", Told(server.PutBack.Current()) == "done: DogEar failed keep" && !server.PutBack.Current()!.Files[0].SetAside && File.ReadAllText(locked) == Changed, Told(server.PutBack.Current()) + string.Join("|", server.Lines));

        // What is on disk as a write fails is what a stop killed there leaves. (A link into /proc: read, never written.)
        var killed = Path.Combine(root, "killed");
        (server, id) = await ChangedSince(killed);
        File.Delete(Path.Combine(killed, DogEar));
        File.CreateSymbolicLink(Path.Combine(killed, DogEar), "/proc/version");
        await server.PutBack.AskAsync(id, [DogEar], null, default);
        SettingsPutBackRequest? left = null;
        server.OnLine = line => left ??= line.Contains("couldn't put back", StringComparison.Ordinal) ? server.PutBack.Current() : null;
        await server.Stop();
        check("put back: a stop killed as it writes a file leaves word that the old one was set aside", OperatingSystem.IsWindows() || (Told(left) == "done: DogEar failed cut" && left!.Files[0].SetAside), Told(left) + " " + left?.Files[0].SetAside);
        check("put back: a file that can't be written is told of", OperatingSystem.IsWindows() || Told(server.PutBack.Current()) == "done: DogEar failed write", Told(server.PutBack.Current()));
    }

    private static async Task Memory(Action<string, bool, string?> check, string root)
    {
        // Jellyfin's own restart, in the same process, would run with the library's options it still has in memory.
        var cache = (System.Collections.IDictionary)typeof(MediaBrowser.Controller.Entities.CollectionFolder).GetFields(System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static).Single(f => f.Name == "_libraryOptions").GetValue(null)!;
        var (server, id) = await ChangedSince(root);
        await server.PutBack.AskAsync(id, [Films], null, default);
        cache["/films"] = new MediaBrowser.Model.Configuration.LibraryOptions();
        await server.Stop();
        check("put back: a library's options are out of Jellyfin's memory", cache.Count == 0 && !Read(root, Films).Contains("Enabled", StringComparison.Ordinal), cache.Count.ToString());

        // Written, and then the note of a later file can't be saved (from the moment the one between fails).
        var half = Path.Combine(root, "half");
        (server, _) = await ChangedSince(half);
        Backups.Put(half, Off, "<A/>");
        await server.Backups.MakeAsync(SettingsBackupManifest.Hand, null, null, default);
        Backups.Put(half, Off, "<B/>");
        Backups.Put(half, Films, "<LibraryOptions><Other/></LibraryOptions>");
        id = Backups.Store(half).List()[0].Id;
        await server.PutBack.AskAsync(id, [Films, DogEar, Off], null, default);
        Unwritable(Path.Combine(half, DogEar));
        cache["/films"] = new MediaBrowser.Model.Configuration.LibraryOptions();
        server.OnLine = line =>
        {
            if (line.Contains("couldn't put back", StringComparison.Ordinal))
            {
                Unwritable(StateOf(half));
            }
        };
        await server.Stop();
        check("put back: ...also when the rest isn't done", cache.Count == 0 && !Read(half, Films).Contains("Other", StringComparison.Ordinal) && Read(half, Off) == "<B/>", cache.Count + " " + string.Join("|", server.Lines));
    }

    private static async Task OnePartDamaged(Action<string, bool, string?> check, string root)
    {
        Backups.DataFolder(root);
        var noise = "<A>" + string.Concat(Enumerable.Range(0, 200).Select(_ => Guid.NewGuid().ToString())) + "</A>";
        Backups.Put(root, "config/encoding.xml", noise);
        var server = new Backups.Server(root);
        await server.Backups.MakeAsync(SettingsBackupManifest.Hand, null, null, default);
        var copy = Backups.Store(root).List()[0];
        var bytes = File.ReadAllBytes(copy.File);
        var name = Bytes("config/encoding.xml");
        var at = bytes.AsSpan().IndexOf(name) + name.Length; // where its compressed data begins
        bytes.AsSpan(at, 200).Fill(0xFF);
        File.WriteAllBytes(copy.File, bytes);
        var told = (await server.PutBack.ChoicesAsync(copy.Id, default))?.Parts;
        check("put back: a file damaged in the copy costs that part alone", told is not null && Told(told).StartsWith("General=, Transcoding!damaged, Logging=", StringComparison.Ordinal), told is null ? "none" : Told(told));

        // Nothing changed since: but the newest copy can't bring this back.
        await server.Backups.MakeAsync(SettingsBackupManifest.Daily, null, null, default);
        var made = Backups.Store(root).List().Count;
        await server.Backups.MakeAsync(SettingsBackupManifest.Daily, null, null, default);
        check("put back: the settings are copied again when the newest copy, of the same, is damaged; then no more", made == 2 && Backups.Store(root).List().Count == 2, made + " " + Backups.Store(root).List().Count);
    }

    private static async Task Kept(Action<string, bool, string?> check, string root)
    {
        Backups.DataFolder(root);
        var server = new Backups.Server(root);
        async Task Daily(int days)
        {
            for (var i = 0; i < days; i++)
            {
                Backups.Put(root, DogEar, "<A>" + Guid.NewGuid() + "</A>");
                await server.Backups.MakeAsync(SettingsBackupManifest.Daily, null, null, default);
            }
        }

        await Daily(1);
        var id = Backups.Store(root).List()[0].Id;
        await server.PutBack.AskAsync(id, [DogEar], null, default);
        await Daily(12);
        check("put back: the copy it waits for isn't cleaned up, however many come after", Backups.Store(root).Find(id) is not null && Backups.Store(root).List().Count == 11, Backups.Store(root).List().Count.ToString());
        server.PutBack.Forget(server.PutBack.Current()!.Id, false);
        await Daily(1);
        check("put back: cancelled, it is, as any other", server.PutBack.Current() is null && Backups.Store(root).Find(id) is null && Backups.Store(root).List().Count == 10, null);
    }

    private static async Task Endpoints(Action<string, bool, string?> check, string root)
    {
        var (server, id) = await ChangedSince(root);
        var api = server.Api(out var http);
        var parts = (await api.Parts(id)).Value;
        check("put back api: what of a copy can be put back", parts is { ServerVersion: "12.4.0", ServerVersionNow: "12.4.0" } && Told(parts.Parts) == "General~, Logging=, Scheduled tasks=, Library Films~, DogEar~" && http.Response.Headers.CacheControl == "no-store" && (await api.Parts("x")).Result is NotFoundResult, Told(parts!.Parts));
        check("put back api: a file it can't, 400; no such copy, 404", (await api.PutBack(id, ["config/x.xml"])).Result is BadRequestResult && (await api.PutBack("x", [General])).Result is NotFoundResult, null);
        var report = (await api.PutBack(id, [General])).Value;
        check("put back api: asked for, by whom, with the copies", report is { Copies.Count: 1 } && server.Lines.Exists(l => l.Contains("Admin asked to put back 1 settings files", StringComparison.Ordinal)) && Told(report.PutBack) == "waits: General waiting", Told(report?.PutBack));
        check("put back api: another meanwhile, or deleting that copy: 409", (await api.PutBack(id, [DogEar])).Result is ConflictResult && api.Delete(id) is ConflictResult, null);
        var asked = report!.PutBack!.Id;
        check("put back api: Cancel from a page that shows another request, or Dismiss while this one waits: 409, and it still waits",
            api.Forget("old", false) is ConflictResult && api.Forget(asked, true) is ConflictResult && server.PutBack.WaitsFor() == id, null);
        check("put back api: cancelled, once; then the copy can go", api.Forget(asked, false) is NoContentResult && api.Forget(asked, false) is ConflictResult && api.List().Value is { PutBack: null } && api.Delete(id) is NoContentResult, null);
    }
}
