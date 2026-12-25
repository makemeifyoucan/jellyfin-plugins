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
/// The copies on disk: a zip each, numbered in the order they were made and named by when and why
/// ("settings-000012-20261222-163012-daily.zip"), with <see cref="SettingsBackupManifest"/> in it. The name without ".zip"
/// is the copy's id. The number, not the time, says which is the newest: a clock can be wrong for a while.
/// </summary>
public sealed class SettingsBackupStore
{
    /// <summary>How many of the newest automatic copies are kept.</summary>
    public const int KeepNewest = 10;

    /// <summary>How many months keep their last automatic copy.</summary>
    public const int KeepMonths = 12;

    internal const string ManifestName = "settings-backup.json";
    private const string Prefix = "settings-";
    private const string Stamp = "yyyyMMdd-HHmmss";

    internal static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase, WriteIndented = true };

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
            ? Directory.GetFiles(Folder, Prefix + "*.zip").Select(Parse).OfType<Entry>().OrderByDescending(e => e.Number).ToList()
            : new List<Entry>();

    /// <summary>
    /// The newest copy this server made, or null: what its settings were last known to be. An uploaded one says nothing of
    /// that, whatever its number.
    /// </summary>
    public Entry? NewestMade() => List().Find(e => e.Kind != SettingsBackupManifest.Upload);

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

    /// <summary>The copy with this id and everything in it, or null when there is none or it can't be read.</summary>
    public Copy? Open(string id)
    {
        if (Find(id) is not { } entry || Read(entry) is not { } manifest)
        {
            return null;
        }

        try
        {
            using var zip = ZipFile.OpenRead(entry.File);
            var files = new Dictionary<string, byte[]>(StringComparer.Ordinal);
            foreach (var file in manifest.Files.Where(f => f.Size <= SettingsFiles.MaxSize))
            {
                if (Unpack(zip, file) is { } bytes)
                {
                    files[file.Path] = bytes;
                }
            }

            return new Copy(entry, manifest, files);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidDataException)
        {
            _logger.LogWarning(ex, "Server Control Interface: couldn't read {File}", entry.File);
            return null;
        }
    }

    /// <summary>
    /// Writes a copy: the manifest and the files it lists. It can hold passwords and API keys, so only the account Jellyfin
    /// runs as can read it (Windows: whoever can read Jellyfin's data folder). Returns its path.
    /// </summary>
    /// <param name="kind">Why it is here (<see cref="SettingsBackupManifest.Kind"/>). Part of the file's name, so never what an uploaded manifest says.</param>
    /// <param name="manifest">What it holds.</param>
    /// <param name="files">The files in it.</param>
    public string Write(string kind, SettingsBackupManifest manifest, IReadOnlyList<(string Path, byte[] Bytes)> files)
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

        var number = (List().FirstOrDefault()?.Number ?? 0) + 1;
        var file = Path.Combine(Folder, Prefix + number.ToString("D6", CultureInfo.InvariantCulture) + "-" + manifest.CreatedUtc.ToString(Stamp, CultureInfo.InvariantCulture) + "-" + kind + ".zip");
        AtomicFile.WritePrivate(file, buffer.ToArray());
        return file;
    }

    public static List<SettingsBackupFile> Describe(IEnumerable<(string Path, byte[] Bytes)> files)
        => files.Select(f => new SettingsBackupFile { Path = f.Path, Size = f.Bytes.Length, Sha256 = Checksum(f.Bytes) }).ToList();

    public void Delete(Entry entry) => File.Delete(entry.File);

    /// <summary>Deletes the automatic copies <see cref="Expired"/> names. One that can't be is tried again after the next copy.</summary>
    /// <param name="waiting">The copy something waits to be put back from, or null: it is kept.</param>
    public void Prune(string? waiting)
    {
        AtomicFile.RemoveLeftovers(Folder, Prefix + "*"); // each copy has a name of its own, so no later write finds them
        foreach (var entry in Expired(List()).Where(e => e.Id != waiting))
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
    /// The copies no longer kept: automatic ones, but for the newest <see cref="KeepNewest"/>, and the one dated last in each
    /// of the last <see cref="KeepMonths"/> months that have any. One made by hand, or uploaded, is kept until deleted. The time now has no
    /// part in it: a clock set back while a copy is made would have the months after it deleted. Pure, for tests.
    /// </summary>
    public static List<Entry> Expired(IEnumerable<Entry> copies)
    {
        var automatic = copies.Where(c => c.Kind is not (SettingsBackupManifest.Hand or SettingsBackupManifest.Upload)).OrderByDescending(c => c.Number).ToList();
        var monthly = automatic.OrderByDescending(c => c.CreatedUtc).DistinctBy(c => (c.CreatedUtc.Year, c.CreatedUtc.Month)).Take(KeepMonths);
        return automatic.Skip(KeepNewest).Except(monthly).ToList();
    }

    // A file of a copy, or null when it isn't what was copied: damage to it leaves the others.
    private static byte[]? Unpack(ZipArchive zip, SettingsBackupFile file)
    {
        try
        {
            if (zip.GetEntry(file.Path) is not { } packed || packed.Length != file.Size)
            {
                return null;
            }

            using var stream = packed.Open();
            var bytes = new byte[file.Size];
            stream.ReadExactly(bytes);
            return Checksum(bytes) == file.Sha256 ? bytes : null;
        }
        catch (Exception ex) when (ex is IOException or InvalidDataException)
        {
            return null;
        }
    }

    internal static string Checksum(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes));

    private static void Add(ZipArchive zip, string name, byte[] bytes)
    {
        using var stream = zip.CreateEntry(name).Open();
        stream.Write(bytes);
    }

    private static Entry? Parse(string file)
    {
        var id = Path.GetFileNameWithoutExtension(file);
        var parts = id.Split('-', 5); // settings, the number, the day, the time, the kind
        return parts.Length == 5 && int.TryParse(parts[1], NumberStyles.None, CultureInfo.InvariantCulture, out var number)
            && DateTime.TryParseExact(parts[2] + "-" + parts[3], Stamp, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var at)
                ? new Entry(id, file, number, at, parts[4])
                : null;
    }

    /// <summary>A copy on disk, as its name tells it.</summary>
    public sealed record Entry(string Id, string File, int Number, DateTime CreatedUtc, string Kind);

    /// <summary>A copy, opened.</summary>
    /// <param name="Entry">Which one.</param>
    /// <param name="Manifest">What it says it holds.</param>
    /// <param name="Files">What is in it, by path; a file that isn't what was copied is not there.</param>
    public sealed record Copy(Entry Entry, SettingsBackupManifest Manifest, IReadOnlyDictionary<string, byte[]> Files)
    {
        /// <summary>Gets a value indicating whether everything it says it holds is there, undamaged.</summary>
        public bool IsWhole => Files.Count == Manifest.Files.Count;
    }
}
