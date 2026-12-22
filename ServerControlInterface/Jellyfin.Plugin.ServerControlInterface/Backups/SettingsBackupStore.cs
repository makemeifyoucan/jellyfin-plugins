using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ServerControlInterface.Backups;

/// <summary>
/// The copies on disk: a zip each, named by when and why it was made ("settings-20261222-163012-123-daily.zip"), with
/// <see cref="SettingsBackupManifest"/> in it. The name without ".zip" is the copy's id.
/// </summary>
public sealed class SettingsBackupStore
{
    /// <summary>How many of the newest automatic copies are kept.</summary>
    public const int KeepNewest = 10;

    /// <summary>For how many months before this one the newest automatic copy of each month is kept.</summary>
    public const int KeepMonths = 12;

    private const string ManifestName = "settings-backup.json";
    private const string Prefix = "settings-";
    private const string Stamp = "yyyyMMdd-HHmmss-fff";

    private static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase, WriteIndented = true };

    private readonly ILogger _logger;

    public SettingsBackupStore(string folder, ILogger logger)
    {
        Folder = folder;
        _logger = logger;
    }

    public string Folder { get; }

    /// <summary>The copies there are, newest first, by their names alone.</summary>
    public List<Entry> List()
        => Directory.Exists(Folder)
            ? Directory.GetFiles(Folder, Prefix + "*.zip").Select(Parse).OfType<Entry>().OrderByDescending(e => e.CreatedUtc).ToList()
            : new List<Entry>();

    /// <summary>The copy with this id, or null: only one <see cref="List"/> gives, so an id is never a path.</summary>
    public Entry? Find(string id) => List().Find(e => e.Id == id);

    /// <summary>What a copy holds, or null when it can't be read (damaged, or deleted meanwhile).</summary>
    public SettingsBackupManifest? Read(Entry entry)
    {
        try
        {
            using var zip = ZipFile.OpenRead(entry.File);
            using var stream = zip.GetEntry(ManifestName)?.Open();
            var manifest = stream is null ? null : JsonSerializer.Deserialize<SettingsBackupManifest>(stream, Json);
            return manifest is { ServerVersion: not null, Files: not null, LeftOut: not null } ? manifest : null;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidDataException or JsonException)
        {
            _logger.LogDebug(ex, "Server Control Interface: couldn't read {File}", entry.File);
            return null;
        }
    }

    /// <summary>
    /// Writes a copy: the manifest and the files it lists. It can hold passwords and API keys, so only the account Jellyfin
    /// runs as can read it (Windows: whoever can read Jellyfin's data folder).
    /// </summary>
    public Entry Write(SettingsBackupManifest manifest, IReadOnlyList<(string Path, byte[] Bytes)> files)
    {
        using var buffer = new MemoryStream();
        using (var zip = new ZipArchive(buffer, ZipArchiveMode.Create, true))
        {
            Add(zip, ManifestName, JsonSerializer.SerializeToUtf8Bytes(manifest, Json));
            foreach (var (path, bytes) in files)
            {
                Add(zip, path, bytes);
            }
        }

        if (!OperatingSystem.IsWindows())
        {
            Directory.CreateDirectory(Folder, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }

        var file = Path.Combine(Folder, Prefix + manifest.CreatedUtc.ToString(Stamp, CultureInfo.InvariantCulture) + "-" + manifest.Kind + ".zip");
        AtomicFile.WritePrivate(file, buffer.ToArray());
        return Parse(file)!; // named as Parse reads it, just above
    }

    public static List<SettingsBackupFile> Describe(IEnumerable<(string Path, byte[] Bytes)> files)
        => files.Select(f => new SettingsBackupFile { Path = f.Path, Size = f.Bytes.Length, Sha256 = Convert.ToHexString(SHA256.HashData(f.Bytes)) }).ToList();

    public void Delete(Entry entry) => File.Delete(entry.File);

    /// <summary>Deletes the automatic copies <see cref="Expired"/> names. One that can't be is tried again after the next copy.</summary>
    public void Prune(DateTime nowUtc)
    {
        AtomicFile.RemoveLeftovers(Folder, Prefix + "*"); // each copy has a name of its own, so no later write finds them
        foreach (var entry in Expired(List(), nowUtc))
        {
            try
            {
                Delete(entry);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                _logger.LogWarning(ex, "Server Control Interface: couldn't delete the old settings copy {File}", entry.File);
            }
        }
    }

    /// <summary>
    /// The copies no longer kept: automatic ones, but for the newest <see cref="KeepNewest"/> and the newest of each month
    /// up to <see cref="KeepMonths"/> months back. One made by hand is kept until deleted. Pure, for tests.
    /// </summary>
    public static List<Entry> Expired(IEnumerable<Entry> copies, DateTime nowUtc)
    {
        var automatic = copies.Where(c => c.Kind != SettingsBackupManifest.Hand).OrderByDescending(c => c.CreatedUtc).ToList();
        static int Month(DateTime at) => (at.Year * 12) + at.Month;
        var monthly = automatic.Where(c => Month(nowUtc) - Month(c.CreatedUtc) <= KeepMonths).DistinctBy(c => Month(c.CreatedUtc));
        return automatic.Skip(KeepNewest).Except(monthly).ToList();
    }

    private static void Add(ZipArchive zip, string name, byte[] bytes)
    {
        using var stream = zip.CreateEntry(name).Open();
        stream.Write(bytes);
    }

    private static Entry? Parse(string file)
    {
        var id = Path.GetFileNameWithoutExtension(file);
        var kindAt = Prefix.Length + Stamp.Length + 1;
        return id.Length > kindAt && id[kindAt - 1] == '-'
            && DateTime.TryParseExact(id.AsSpan(Prefix.Length, Stamp.Length), Stamp, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var at)
                ? new Entry(id, file, at, id[kindAt..])
                : null;
    }

    /// <summary>A copy on disk, as its name tells it.</summary>
    public sealed record Entry(string Id, string File, DateTime CreatedUtc, string Kind);
}
