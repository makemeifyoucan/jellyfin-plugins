using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Security.Cryptography;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace Jellyfin.Plugin.ServerControlInterface.Backups;

/// <summary>
/// An uploaded copy of the settings, checked as strictly as if anyone could have made it: the rest of the plugin trusts
/// what is in a copy, because the server wrote it. That it is whole says nothing of who made it. Pure, for tests.
/// </summary>
public static class SettingsBackupUpload
{
    /// <summary>The largest zip taken. As the page sends it (base64) it is under the 30,000,000 bytes Jellyfin's web server takes.</summary>
    public const int MaxZip = 20 * 1024 * 1024;

    /// <summary>The most files taken.</summary>
    public const int MaxFiles = 2000;

    /// <summary>The most taken of what is in them, together.</summary>
    public const int MaxUnpacked = 100 * 1024 * 1024;

    /// <summary>The zip in a request's body, sent as base64; null when it is over <see cref="MaxZip"/>. Throws a <see cref="FormatException"/> for a body that isn't base64.</summary>
    public static async Task<byte[]?> ReceiveAsync(Stream body, CancellationToken cancellationToken)
    {
        using var transform = new FromBase64Transform();
        var bytes = new CryptoStream(body, transform, CryptoStreamMode.Read, true);
        await using (bytes.ConfigureAwait(false))
        {
            return await ReadAsync(bytes, MaxZip, cancellationToken).ConfigureAwait(false);
        }
    }

    /// <summary>What an uploaded zip says it holds and the files in it, or why it isn't taken.</summary>
    public static (SettingsBackupManifest? Manifest, List<(string Path, byte[] Bytes)> Files, SettingsUploadRefusal? Refusal) Read(byte[] bytes)
    {
        var files = new List<(string Path, byte[] Bytes)>();
        (SettingsBackupManifest?, List<(string Path, byte[] Bytes)>, SettingsUploadRefusal?) Refused(string why, string? path = null)
            => (null, files, new SettingsUploadRefusal { Why = why, Path = path });
        try
        {
            using var zip = new ZipArchive(new MemoryStream(bytes, false));
            if (zip.Entries.Count > MaxFiles + 1)
            {
                return Refused(SettingsUploadRefusal.Large);
            }

            var entries = zip.Entries.ToLookup(e => e.FullName, StringComparer.Ordinal);
            if (entries[SettingsBackupStore.ManifestName].ToList() is not [var list] || ListIn(list) is not { } manifest)
            {
                return Refused(SettingsUploadRefusal.Other);
            }

            manifest.CreatedUtc = manifest.CreatedUtc.ToUniversalTime(); // as the plugin writes it, whatever offset this one has
            var left = MaxUnpacked;
            foreach (var file in manifest.Files)
            {
                if (entries[file.Path].ToList() is not [var packed] || Unpack(packed) is not { } content || content.Length != file.Size
                    || SettingsBackupStore.Checksum(content) != file.Sha256 || !SettingsFiles.IsWhole(Path.GetExtension(file.Path), content))
                {
                    return Refused(SettingsUploadRefusal.Damaged, file.Path);
                }

                left -= content.Length;
                if (left < 0)
                {
                    return Refused(SettingsUploadRefusal.Large);
                }

                files.Add((file.Path, content));
            }

            var listed = manifest.Files.Select(f => f.Path).Append(SettingsBackupStore.ManifestName).ToHashSet(StringComparer.Ordinal);
            return zip.Entries.FirstOrDefault(e => !listed.Contains(e.FullName)) is { } added ? Refused(SettingsUploadRefusal.Damaged, added.FullName) : (manifest, files, null);
        }
        catch (InvalidDataException)
        {
            return Refused(SettingsUploadRefusal.Other); // not a zip, or not to its end
        }
    }

    // The copy's list, or null when it isn't one the plugin could have written: what reads the copies takes it as it is.
    private static SettingsBackupManifest? ListIn(ZipArchiveEntry entry)
    {
        try
        {
            return Unpack(entry) is { } bytes && JsonSerializer.Deserialize<SettingsBackupManifest>(bytes, SettingsBackupStore.Json) is { } manifest && IsList(manifest) ? manifest : null;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static bool IsList(SettingsBackupManifest list)
    {
        // Null where the plugin's code says it can't be: JSON can.
        static bool Said(string? text) => !string.IsNullOrEmpty(text);
        return list.CreatedUtc != default && Said(list.ServerVersion)
            && list.Files is { Count: > 0 } files && files.TrueForAll(f => f is not null && Said(f.Path) && SettingsFiles.IsName(f.Path)) && files.DistinctBy(f => f.Path, StringComparer.Ordinal).Count() == files.Count
            && list.LeftOut is { } leftOut && leftOut.TrueForAll(l => l is not null && Said(l.Path) && Said(l.Why))
            && (list.Plugins is null || list.Plugins.TrueForAll(p => p is not null && Said(p.Name) && Said(p.Version)));
    }

    // What is in an entry, or null when it can't be unpacked or is over a settings file's limit: read no further, whatever
    // size the zip gives it.
    private static byte[]? Unpack(ZipArchiveEntry entry)
    {
        try
        {
            using var stream = entry.Open();
            return ReadAsync(stream, (int)SettingsFiles.MaxSize, CancellationToken.None).GetAwaiter().GetResult();
        }
        catch (InvalidDataException)
        {
            return null;
        }
    }

    private static async Task<byte[]?> ReadAsync(Stream stream, int most, CancellationToken cancellationToken)
    {
        using var bytes = new MemoryStream();
        var buffer = new byte[81920];
        int read;
        while ((read = await stream.ReadAsync(buffer, cancellationToken).ConfigureAwait(false)) > 0)
        {
            if (bytes.Length + read > most)
            {
                return null;
            }

            bytes.Write(buffer, 0, read);
        }

        return bytes.ToArray();
    }
}
