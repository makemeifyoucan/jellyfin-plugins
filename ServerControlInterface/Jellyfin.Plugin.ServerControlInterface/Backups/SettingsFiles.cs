using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using System.Xml;
using MediaBrowser.Controller;

namespace Jellyfin.Plugin.ServerControlInterface.Backups;

/// <summary>
/// The files a copy of the settings takes: Jellyfin's settings and its tasks' times, each library's folders and options,
/// and each plugin's settings file. Named by where they are: "config/", "root/default/" and "plugins/configurations/",
/// as in a data folder laid out as Jellyfin does by default, wherever this server keeps them.
/// </summary>
/// <remarks>
/// Not taken: the plugins' own folders beside their settings files (their data, of any size), and the database.
/// </remarks>
public static class SettingsFiles
{
    /// <summary>A larger file isn't settings (a plugin keeping data in its settings file): it is left out, and named.</summary>
    public const long MaxSize = 5 * 1024 * 1024;

    // Settings nest a few levels deep. Read to its end is one thing, loading it another: 100,000 levels, 700 KB, take .NET 10
    // 45 seconds (XDocument.Load, for the folders that stay).
    private const int MaxDepth = 100;

    public const string ConfigPrefix = "config/";
    public const string TasksPrefix = "config/ScheduledTasks/";
    public const string LibrariesPrefix = "root/default/";
    public const string PluginsPrefix = "plugins/configurations/";

    /// <summary>
    /// How a settings file's XML is read. Without the character check: a control character saved in a setting is a reference
    /// XML 1.0 doesn't allow, and the file is whole all the same (Plugin.LoadSettings reads its own so).
    /// </summary>
    public static readonly XmlReaderSettings Xml = new() { CheckCharacters = false, DtdProcessing = DtdProcessing.Ignore, XmlResolver = null };

    /// <summary>A file being written as it is read is read again after this.</summary>
    private static readonly TimeSpan Again = TimeSpan.FromMilliseconds(200);

    private static readonly JsonDocumentOptions Json = new() { CommentHandling = JsonCommentHandling.Skip, AllowTrailingCommas = true };

    /// <summary>Every settings file with what is in it, by path, and those left out.</summary>
    /// <param name="paths">Where the server keeps them.</param>
    /// <param name="plugins">The plugins, for the names of the files they read; null when they aren't known.</param>
    /// <param name="cancellationToken">Gives it up.</param>
    /// <param name="exists">Whether the disk has a file by this name. Given by tests alone, for a disk that ignores case.</param>
    public static async Task<(List<(string Path, byte[] Bytes)> Files, List<SettingsBackupLeftOut> LeftOut)> ReadAsync(IServerApplicationPaths paths, IEnumerable<SettingsBackupPlugin>? plugins, CancellationToken cancellationToken, Func<string, bool>? exists = null)
    {
        var files = new List<(string Path, byte[] Bytes)>();
        var leftOut = new List<SettingsBackupLeftOut>();
        async Task<List<(string Name, string File)>> TakeAsync(IEnumerable<(string Name, string File)> found, bool last)
        {
            var again = new List<(string Name, string File)>();
            foreach (var (name, file) in found)
            {
                var (bytes, why) = await ReadOneAsync(file, cancellationToken).ConfigureAwait(false);
                if (bytes is not null)
                {
                    files.Add((name, bytes));
                }
                else if (why == SettingsBackupLeftOut.Unreadable && !last)
                {
                    again.Add((name, file));
                }
                else if (why is not null)
                {
                    leftOut.Add(new SettingsBackupLeftOut { Path = name, Why = why });
                }
            }

            return again;
        }

        // Jellyfin and most plugins write a settings file in place: it is cut short while they do. Those are read again, all
        // after one wait, so a disk that has filled up and cut many short doesn't use up the time a stop gives this.
        var cutShort = await TakeAsync(Find(paths, plugins ?? [], exists ?? File.Exists), false).ConfigureAwait(false);
        if (cutShort.Count > 0)
        {
            await Task.Delay(Again, cancellationToken).ConfigureAwait(false);
            await TakeAsync(cutShort, true).ConfigureAwait(false);
        }

        files.Sort((a, b) => string.CompareOrdinal(a.Path, b.Path));
        leftOut.Sort((a, b) => string.CompareOrdinal(a.Path, b.Path));
        return (files, leftOut);
    }

    // One within another comes first.
    private static readonly Place[] Places =
    [
        // Each task's triggers, JSON in a file named <task id>.js (12.4's ScheduledTaskWorker.cs:403-425).
        new(TasksPrefix, paths => Path.Combine(paths.ConfigurationDirectoryPath, "ScheduledTasks"), 1, [".js"]),
        new(ConfigPrefix, paths => paths.ConfigurationDirectoryPath, 1, [".xml", ".json"]) { Reads = _ => SettingsParts.ServerFiles },

        // A library is a folder: its options, a .mblink file for each of its media folders and an empty file naming its
        // type (12.4's LibraryManager.AddVirtualFolder).
        new(LibrariesPrefix, paths => paths.DefaultUserViewsPath, 2, [".xml", ".mblink", ".collection"]) { Reads = _ => ["options.xml"] },
        new(PluginsPrefix, paths => paths.PluginConfigurationsPath, 1, [".xml"]) { Reads = files => files }
    ];

    /// <summary>
    /// The settings files, each with its name in a copy. A folder that can't be listed is thrown: a copy without it would
    /// look whole.
    /// </summary>
    // On a disk that ignores case (Windows), a file renamed in other capitals (System.xml) still goes by the name it is read
    // by, which is how the rest of this code knows it. Such a disk is known by having a file under a name it doesn't list.
    private static IEnumerable<(string Name, string File)> Find(IServerApplicationPaths paths, IEnumerable<SettingsBackupPlugin> plugins, Func<string, bool> exists)
    {
        var pluginFiles = plugins.Select(p => p.File).OfType<string>().ToArray();
        foreach (var place in Places)
        {
            var reads = place.Reads(pluginFiles);
            foreach (var inner in place.Depth == 1 ? [string.Empty] : Libraries(paths).Select(l => l + "/"))
            {
                var folder = Path.Combine(place.Folder(paths), inner);
                var listed = FilesIn(folder, place.Extensions).Select(f => Path.GetFileName(f)).ToArray();
                foreach (var name in listed)
                {
                    var read = Array.Find(reads, r => string.Equals(r, name, StringComparison.OrdinalIgnoreCase) && !listed.Contains(r) && exists(Path.Combine(folder, r)));
                    yield return (place.Prefix + inner + (read ?? name), Path.Combine(folder, name));
                }
            }
        }
    }

    /// <summary>The libraries, by their folders' names.</summary>
    public static IEnumerable<string> Libraries(IServerApplicationPaths paths)
        => Directory.Exists(paths.DefaultUserViewsPath) ? Directory.GetDirectories(paths.DefaultUserViewsPath).Select(d => Path.GetFileName(d)) : Array.Empty<string>();

    /// <summary>Where a copy's file goes on this server. Throws for a name no copy gives a file.</summary>
    public static string FileOf(IServerApplicationPaths paths, string name)
    {
        if (Split(name) is not var (place, names))
        {
            throw new ArgumentException("Not a settings file: " + name, nameof(name));
        }

        return Path.Combine(names.Prepend(place.Folder(paths)).ToArray());
    }

    /// <summary>Whether a copy the plugin makes can hold a file of this name.</summary>
    public static bool IsName(string name)
        => Split(name) is var (place, names) && place.Extensions.Contains(Path.GetExtension(names[^1]), StringComparer.OrdinalIgnoreCase);

    // The place a copy's name is in and the names in it, or null when it leads elsewhere.
    private static (Place Place, string[] Names)? Split(string name)
    {
        if (Array.Find(Places, p => name.StartsWith(p.Prefix, StringComparison.Ordinal)) is not { } place)
        {
            return null;
        }

        var names = name[place.Prefix.Length..].Split('/');
        return names.Length != place.Depth || names.Any(n => n is "" or "." or ".." || Path.GetFileName(n) != n) ? null : (place, names);
    }

    private static IEnumerable<string> FilesIn(string folder, params string[] extensions)
        => Directory.Exists(folder)
            ? Directory.GetFiles(folder).Where(f => extensions.Contains(Path.GetExtension(f), StringComparer.OrdinalIgnoreCase))
            : Array.Empty<string>();

    /// <summary>What is in a file, or why it is left out; neither when it has gone (a library deleted meanwhile).</summary>
    private static async Task<(byte[]? Bytes, string? Why)> ReadOneAsync(string file, CancellationToken cancellationToken)
    {
        try
        {
            // Shared with a writer: Windows would refuse a save that came while this reads the file, and the setting be lost.
            using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 4096, true);
            if (stream.Length > MaxSize)
            {
                return (null, SettingsBackupLeftOut.Large);
            }

            var bytes = new byte[stream.Length];
            await stream.ReadExactlyAsync(bytes, cancellationToken).ConfigureAwait(false);
            return IsWhole(Path.GetExtension(file), bytes) ? (bytes, null) : (null, SettingsBackupLeftOut.Unreadable);
        }
        catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException)
        {
            return (null, null);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return (null, SettingsBackupLeftOut.Unreadable);
        }
    }

    /// <summary>Whether a file is whole, by its extension: XML or JSON to its end, a .mblink with something in it; any other is as it is. Pure, for tests.</summary>
    public static bool IsWhole(string extension, byte[] bytes)
    {
        try
        {
            if (string.Equals(extension, ".xml", StringComparison.OrdinalIgnoreCase))
            {
                return ReadsToEnd(bytes, Xml);
            }

            if (string.Equals(extension, ".json", StringComparison.OrdinalIgnoreCase) || string.Equals(extension, ".js", StringComparison.OrdinalIgnoreCase))
            {
                // A file saved by an editor can start with a byte order mark, which the parser refuses.
                var start = bytes.AsSpan().StartsWith("\uFEFF"u8) ? 3 : 0;
                using var json = JsonDocument.Parse(bytes.AsMemory(start), Json);
            }
            else if (string.Equals(extension, ".mblink", StringComparison.OrdinalIgnoreCase))
            {
                return bytes.Length > 0; // the path of a library's folder, made empty and then written
            }

            return true;
        }
        catch (JsonException)
        {
            return false;
        }
    }

    /// <summary>Whether a reader with these settings reads an XML file to its end, nested no deeper than <see cref="MaxDepth"/>.</summary>
    internal static bool ReadsToEnd(byte[] bytes, XmlReaderSettings settings)
    {
        try
        {
            using var reader = XmlReader.Create(new MemoryStream(bytes), settings);
            while (reader.Read())
            {
                if (reader.Depth > MaxDepth)
                {
                    return false;
                }
            }

            return true;
        }
        catch (XmlException)
        {
            return false;
        }
    }

    /// <summary>A place settings files are in.</summary>
    /// <param name="Prefix">What its files' names in a copy start with.</param>
    /// <param name="Folder">Where it is on a server.</param>
    /// <param name="Depth">How many names follow the prefix.</param>
    /// <param name="Extensions">Its files' extensions.</param>
    private sealed record Place(string Prefix, Func<IServerApplicationPaths, string> Folder, int Depth, string[] Extensions)
    {
        /// <summary>Gets the names of the files read there, as far as they are known, given those the plugins read.</summary>
        public Func<string[], string[]> Reads { get; init; } = _ => [];
    }
}
