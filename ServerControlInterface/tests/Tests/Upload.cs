// ---------------- Uploading a settings copy
// Which zips are taken as a copy and why not (SettingsBackupUpload), what becomes of one that is (SettingsBackupService,
// SettingsBackupStore), and the endpoint. After Backups.cs, with its data folder and server. The zips are a real copy's,
// edited.
using System.IO.Compression;
using System.Text;
using System.Text.Json.Nodes;
using Jellyfin.Plugin.ServerControlInterface.Backups;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

static class Upload
{
    private const string General = "config/system.xml";
    private const string DogEar = "plugins/configurations/Jellyfin.Plugin.DogEar.xml";
    private const string ListName = "settings-backup.json";

    public static async Task Run(Action<string, bool, string?> check)
    {
        var root = Directory.CreateTempSubdirectory("sci-upload-").FullName;
        try
        {
            var copy = await Downloaded(Path.Combine(root, "old"));
            Refused(check, copy);
            Bounded(check, copy);
            await Taken(check, Path.Combine(root, "taken"), copy);
            await Kept(check, Path.Combine(root, "kept"), copy);
            await NotTheNewest(check, Path.Combine(root, "newest"), copy);
            await HereAlready(check, Path.Combine(root, "here"), copy);
            await Endpoint(check, Path.Combine(root, "api"), copy);
        }
        finally
        {
            Directory.Delete(root, true);
        }
    }

    private static void Refused(Action<string, bool, string?> check, byte[] copy)
    {
        static string Told(byte[] zip)
        {
            var (manifest, _, refusal) = SettingsBackupUpload.Read(zip);
            return manifest is null ? (refusal!.Why + " " + refusal.Path).Trim() : "taken";
        }

        void Is(string what, string expected, Action<Zip> edit)
        {
            var told = Told(Edited(copy, edit));
            check($"upload: {what}: {expected}", told == expected, told);
        }

        void List(string what, Action<JsonObject> edit) => Is(what, "other", z => edit(z.List));
        check("upload: a copy as it was downloaded is taken, and one zipped again with the same files", Told(copy) == "taken" && Told(Edited(copy, _ => { })) == "taken", Told(copy));
        check("upload: nothing, something that isn't a zip, or a copy cut short: other", Told([]) == "other" && Told("not a zip"u8.ToArray()) == "other" && Told(copy[..(copy.Length / 2)]) == "other", null);
        Is("a zip without a copy's list", "other", z => z.NoList = true);
        Is("a list that isn't JSON", "other", z => z.RawList = "{ \"files\": ["u8.ToArray());
        Is("a list that is null", "other", z => z.RawList = "null"u8.ToArray());
        Is("two lists", "other", z => z.Extra.Add((ListName, "{}"u8.ToArray())));

        // What the code that reads copies takes as given: a list with any of these would keep the page from listing any copy.
        List("a list with a null file", l => l["files"]!.AsArray().Add(null));
        List("a file without a path", l => l["files"]!.AsArray().Add(new JsonObject { ["size"] = 1 }));
        List("a file listed twice", l => l["files"]!.AsArray().Add(l["files"]![0]!.DeepClone()));
        List("no files", l => l["files"] = new JsonArray());
        List("files that are null", l => l["files"] = null);
        List("a null among those left out", l => l["leftOut"]!.AsArray().Add(null));
        List("one left out without its path", l => l["leftOut"]!.AsArray().Add(new JsonObject { ["why"] = "large" }));
        List("a null plugin", l => l["plugins"]!.AsArray().Add(null));
        List("a plugin without a version", l => l["plugins"]![0]!["version"] = null);
        List("no Jellyfin version", l => l.Remove("serverVersion"));
        List("no date", l => l.Remove("createdUtc"));
        foreach (var name in new[] { "../x.xml", "config/../x.xml", "/etc/x.xml", "config/a/b.xml", "config/run.sh", "config/x", "config/ScheduledTasks/x.xml", "root/default/x.xml", "root/default/Films/poster.jpg", "plugins/configurations/x.dll", "plugins/DogEar/x.xml", "data/jellyfin.db", "settings-backup.json" })
        {
            Is("a file no copy has, " + name, "other", z => z.Put(name, "<A/>"));
        }

        // On a drive that ignores case (Windows) these are Jellyfin's own files, which the rules for putting back know by name.
        foreach (var name in new[] { "config/System.xml", "config/Encoding.xml", "config/network.XML", "config/Database.xml", "config/MIGRATIONS.xml" })
        {
            Is("a file of Jellyfin's in another case, " + name, "other", z => z.Put(name, "<A/>"));
        }

        Is("other files in any case", "taken", z => z.Put("config/Mine.XML", "<A/>"));

        Is("a file changed", "damaged " + General, z => z.Files[General] = Encoding.UTF8.GetBytes(Backups.System12.Replace("Home", "Gone", StringComparison.Ordinal)));
        Is("a file longer than listed", "damaged " + General, z => z.Files[General] = [.. z.Files[General], (byte)' ']);
        Is("a file missing", "damaged " + DogEar, z => z.Files.Remove(DogEar));
        Is("a file twice in the zip", "damaged " + General, z => z.Extra.Add((General, z.Files[General])));
        Is("a file that isn't in the list", "damaged config/x.xml", z => z.Extra.Add(("config/x.xml", "<A/>"u8.ToArray())));
        Is("a folder of its own", "damaged config/", z => z.Extra.Add(("config/", [])));
        Is("a file that isn't whole XML, as listed", "damaged " + General, z => z.Put(General, "<A><B>"));
        Is("no plugins known, as when Jellyfin's list kept changing", "taken", z => z.List["plugins"] = null);
    }

    // A small zip can hold gigabytes: neither its list nor a file is unpacked past the limit.
    private static void Bounded(Action<string, bool, string?> check, byte[] copy)
    {
        (string Why, long Megabytes) Read(Action<Zip> edit)
        {
            var zip = Edited(copy, edit);
            var before = GC.GetTotalAllocatedBytes(true);
            var why = SettingsBackupUpload.Read(zip).Refusal?.Why ?? "taken";
            return (why, (GC.GetTotalAllocatedBytes(true) - before) >> 20);
        }

        var spaces = new byte[100 << 20];
        Array.Fill(spaces, (byte)' ');
        var list = Read(z => z.RawList = [.. "{\"serverVersion\":\""u8, .. spaces, .. "\"}"u8]);
        var file = Read(z => z.Files[General] = spaces);
        check("upload: a list, or a file, of 100 MB in a zip of 100 KB is refused without unpacking it all", list.Why == "other" && file.Why == "damaged" && Math.Max(list.Megabytes, file.Megabytes) < 40, $"{list} {file}");
        var many = Read(z => Enumerable.Range(0, SettingsBackupUpload.MaxFiles).ToList().ForEach(i => z.Put($"config/{i}.xml", "<A/>")));
        var most = Read(z => Enumerable.Range(0, SettingsBackupUpload.MaxFiles - z.Files.Count).ToList().ForEach(i => z.Put($"config/{i}.xml", "<A/>")));
        check("upload: 2,000 files are taken, more aren't", many.Why == "large" && most.Why == "taken", $"{many} {most}");
        var four = "<A>" + new string(' ', 4 << 20) + "</A>";
        var big = Read(z => Enumerable.Range(0, 26).ToList().ForEach(i => z.Put($"config/{i}.xml", four)));
        check("upload: over 100 MB unpacked isn't taken, each file being small enough", big.Why == "large", big.ToString());
    }

    private static async Task Taken(Action<string, bool, string?> check, string root, byte[] copy)
    {
        Backups.DataFolder(root);
        Backups.Put(root, General, Backups.System12.Replace("Home", "New", StringComparison.Ordinal));
        var server = new Backups.Server(root);
        await server.Backups.MakeAsync(SettingsBackupManifest.Daily, null, null, default);
        var added = await server.Backups.AddAsync(Edited(copy, z => { z.List["kind"] = "/../../../escaped"; z.List["createdUtc"] = "2026-12-01T12:00:00+02:00"; z.List["note"] = "not the plugin's"; }), "Admin", default);
        var lines = server.Backups.Report().Copies;
        check("upload: it joins the list, on top, dated when it was made (UTC), with who uploaded it, compared with none",
            added is null && lines is [{ Kind: "upload", By: "Admin", Changed: null, Versions.Count: 0, ServerVersion: "12.4.0" }, { Kind: "daily" }] && lines[0].CreatedUtc == new DateTime(2026, 12, 1, 10, 0, 0, DateTimeKind.Utc)
            && lines[0].Id == "settings-000002-20261201-100000-upload", string.Join(" ", lines.Select(l => l.Id)));
        var file = server.Backups.FileOf(lines[0].Id)!;
        var kept = new Zip(File.ReadAllBytes(file));
        check("upload: what is kept is a new zip of what was checked, in the copies' folder, whatever the list says it is", !kept.List.ContainsKey("note") && kept.Files.Count == 7 && Encoding.UTF8.GetString(kept.Files[General]) == Backups.System12
            && Directory.GetFiles(root, "*.zip", SearchOption.AllDirectories).All(f => Path.GetDirectoryName(f) == SettingsBackupService.FolderIn(TwoCopies.PathsIn(root))), null);
        check("upload: only the account Jellyfin runs as can read it", OperatingSystem.IsWindows() || File.GetUnixFileMode(file) == (UnixFileMode.UserRead | UnixFileMode.UserWrite), null);
        var asked = await server.PutBack.AskAsync(lines[0].Id, [General], null, default);
        await server.Stop();
        check("upload: put back from, as from any copy", asked == SettingsPutBackAnswer.Waits && File.ReadAllText(Path.Combine(root, General)).Contains("Home", StringComparison.Ordinal), string.Join("|", server.Lines));
    }

    private static async Task Kept(Action<string, bool, string?> check, string root, byte[] copy)
    {
        Backups.DataFolder(root);
        var server = new Backups.Server(root);
        await server.Backups.AddAsync(copy, null, default);
        for (var i = 0; i < 12; i++)
        {
            Backups.Put(root, General, $"<A>{i}</A>");
            await server.Backups.MakeAsync(SettingsBackupManifest.Daily, null, null, default);
        }

        var kinds = Backups.Store(root).List().Select(e => e.Kind).ToList();
        check("upload: kept until deleted, while the automatic copies after it are cleaned up", kinds.Count == 11 && kinds[^1] == "upload", string.Join(",", kinds));
    }

    private static async Task NotTheNewest(Action<string, bool, string?> check, string root, byte[] copy)
    {
        // The settings as they are, uploaded, aren't this server's own copy of them.
        Backups.DataFolder(root);
        var server = new Backups.Server(root);
        await server.Backups.AddAsync(copy, null, default);
        var made = await server.Backups.MakeAsync(SettingsBackupManifest.Daily, null, null, default);
        check("upload: the daily copy is made all the same when an uploaded one holds the settings as they are", made && server.Backups.Report().Copies is [{ Kind: "daily", Changed: null }, { Kind: "upload" }], null);

        // Nothing changed since the server's own copy: an uploaded one on top of it doesn't call for another, and what is put
        // back is still known to be kept.
        await server.Backups.AddAsync(Edited(copy, z => { z.List["createdUtc"] = "2026-12-01T12:00:00Z"; z.Put(General, Backups.System12.Replace("Home", "Old", StringComparison.Ordinal)); }), null, default);
        var again = await server.Backups.MakeAsync(SettingsBackupManifest.Daily, null, null, default);
        await server.PutBack.AskAsync(server.Backups.Report().Copies[0].Id, [General], null, default);
        await server.Stop();
        var file = server.PutBack.Current()!.Files[0];
        check("upload: nor does one on top call for another copy, or for what is put back over to be set aside: the server's own has it",
            !again && file is { State: "back", SetAside: false } && string.Join(",", Backups.Store(root).List().Select(e => e.Kind)) == "upload,daily,upload" && File.ReadAllText(Path.Combine(root, General)).Contains("Old", StringComparison.Ordinal),
            $"{again} {file.State} {file.SetAside} " + string.Join(",", Backups.Store(root).List().Select(e => e.Kind)));
        await server.Backups.MakeAsync(SettingsBackupManifest.Hand, null, null, default);
        check("upload: what changed is told since the server's own copy before", server.Backups.Report().Copies[0].Changed is ["General"], null);
    }

    private static async Task HereAlready(Action<string, bool, string?> check, string root, byte[] copy)
    {
        Backups.DataFolder(root);
        var server = new Backups.Server(root);
        var first = await server.Backups.AddAsync(copy, null, default);
        var second = await server.Backups.AddAsync(copy, null, default);
        var download = File.ReadAllBytes(Backups.Store(root).List()[0].File);
        var third = await server.Backups.AddAsync(download, null, default);
        check("upload: a copy that is here already isn't added again, nor is an uploaded one that was downloaded: told, with its date",
            first is null && second is { Why: "here", CreatedUtc: not null } && third is { Why: "here" } && Backups.Store(root).List().Count == 1, $"{second?.Why} {third?.Why}");
        var damaged = Backups.Store(root).List()[0].File;
        using (var zip = ZipFile.Open(damaged, ZipArchiveMode.Update))
        {
            zip.GetEntry(General)!.Delete();
        }

        check("upload: unless the one here is damaged", await server.Backups.AddAsync(copy, null, default) is null && Backups.Store(root).List().Count == 2, null);
    }

    private static async Task Endpoint(Action<string, bool, string?> check, string root, byte[] copy)
    {
        Backups.DataFolder(root);
        var server = new Backups.Server(root);
        async Task<ActionResult<SettingsBackupsReport>> Send(string body, bool length = true)
        {
            var api = server.Api(out var http);
            http.Request.Body = new MemoryStream(Encoding.ASCII.GetBytes(body));
            http.Request.ContentLength = length ? body.Length : null;
            return await api.Upload();
        }

        static string Told(ActionResult<SettingsBackupsReport> answer) => answer.Result is ObjectResult { Value: SettingsUploadRefusal refusal, StatusCode: var status } ? $"{status} {refusal.Why}" : answer.Result?.ToString() ?? "taken";
        var sent = Convert.ToBase64String(copy);
        var taken = await Send(sent);
        check("upload api: a copy, sent as base64: the copies, with its limit for the next", taken.Value is { Copies: [{ Kind: "upload", By: "Admin" }], MaxUpload: 20 * 1024 * 1024 }, Told(taken));
        var told = string.Join(", ", Told(await Send(sent)), Told(await Send("%%%")), Told(await Send(sent[..^3])), Told(await Send(string.Empty)));
        check("upload api: why not, with a 400: here already, not base64, base64 cut short, nothing", told == "400 here, 400 other, 400 other, 400 other", told);
        var most = new string('A', SettingsBackupUpload.MaxZip / 3 * 4);
        told = string.Join(", ", Told(await Send(most)), Told(await Send(most + "AAAA")), Told(await Send(most + "AAAA", false)));
        check("upload api: one byte group over the limit is a 413, its length given or not", told == "400 other, 413 large, 413 large", told);
        var stuck = Path.Combine(root, "stuck");
        Backups.DataFolder(stuck);
        Backups.Put(stuck, "data", "a file where the copies' folder would go");
        server = new Backups.Server(stuck);
        check("upload api: one that can't be written says so", (await Send(sent)).Result is ObjectResult { StatusCode: 500, Value: ProblemDetails { Detail: "The copy couldn't be added." } }, null);
    }

    // ---- helpers

    // A copy made by hand on a server of its own, as Download gives it.
    private static async Task<byte[]> Downloaded(string root)
    {
        Backups.DataFolder(root);
        await new Backups.Server(root).Backups.MakeAsync(SettingsBackupManifest.Hand, null, "Someone", default);
        return File.ReadAllBytes(Backups.Store(root).List()[0].File);
    }

    private static byte[] Edited(byte[] copy, Action<Zip> edit)
    {
        var zip = new Zip(copy);
        edit(zip);
        return zip.Bytes();
    }

    /// <summary>A copy's zip, taken apart to be edited.</summary>
    private sealed class Zip
    {
        public Zip(byte[] bytes)
        {
            using var zip = new ZipArchive(new MemoryStream(bytes));
            foreach (var entry in zip.Entries)
            {
                using var stream = entry.Open();
                using var content = new MemoryStream();
                stream.CopyTo(content);
                Files[entry.FullName] = content.ToArray();
            }

            List = JsonNode.Parse(Files[ListName])!.AsObject();
            Files.Remove(ListName);
        }

        public Dictionary<string, byte[]> Files { get; } = new();

        public List<(string Name, byte[] Bytes)> Extra { get; } = new();

        public JsonObject List { get; }

        public byte[]? RawList { get; set; }

        public bool NoList { get; set; }

        /// <summary>A file, in the list too, with its own size and checksum.</summary>
        public void Put(string name, string text)
        {
            Files[name] = Encoding.UTF8.GetBytes(text);
            var files = List["files"]!.AsArray();
            if (files.FirstOrDefault(f => (string?)f!["path"] == name) is { } old)
            {
                files.Remove(old);
            }

            var file = SettingsBackupStore.Describe([(name, Files[name])])[0];
            files.Add(new JsonObject { ["path"] = file.Path, ["size"] = file.Size, ["sha256"] = file.Sha256 });
        }

        public byte[] Bytes()
        {
            using var bytes = new MemoryStream();
            using (var zip = new ZipArchive(bytes, ZipArchiveMode.Create, true))
            {
                var list = NoList ? [] : new[] { (ListName, RawList ?? Encoding.UTF8.GetBytes(List.ToJsonString())) };
                foreach (var (name, content) in list.Concat(Files.Select(f => (f.Key, f.Value))).Concat(Extra))
                {
                    using var stream = zip.CreateEntry(name).Open();
                    stream.Write(content);
                }
            }

            return bytes.ToArray();
        }
    }
}
