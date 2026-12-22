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
    public static async Task<(List<(string Path, byte[] Bytes)> Files, List<SettingsBackupLeftOut> LeftOut)> ReadAsync(IServerApplicationPaths paths, CancellationToken cancellationToken)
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
        var cutShort = await TakeAsync(Find(paths), false).ConfigureAwait(false);
        if (cutShort.Count > 0)
        {
            await Task.Delay(Again, cancellationToken).ConfigureAwait(false);
            await TakeAsync(cutShort, true).ConfigureAwait(false);
        }

        files.Sort((a, b) => string.CompareOrdinal(a.Path, b.Path));
        leftOut.Sort((a, b) => string.CompareOrdinal(a.Path, b.Path));
        return (files, leftOut);
    }

    /// <summary>
    /// The settings files, each with its name in a copy. A folder that can't be listed is thrown: a copy without it would
    /// look whole.
    /// </summary>
    private static IEnumerable<(string Name, string File)> Find(IServerApplicationPaths paths)
    {
        var config = paths.ConfigurationDirectoryPath;
        foreach (var file in FilesIn(config, ".xml", ".json"))
        {
            yield return (ConfigPrefix + Path.GetFileName(file), file);
        }

        // Each task's triggers, JSON in a file named <task id>.js (12.4's ScheduledTaskWorker.cs:403-425).
        foreach (var file in FilesIn(Path.Combine(config, "ScheduledTasks"), ".js"))
        {
            yield return (TasksPrefix + Path.GetFileName(file), file);
        }

        // A library is a folder: its options, a .mblink file for each of its media folders and an empty file naming its
        // type (12.4's LibraryManager.AddVirtualFolder).
        var libraries = paths.DefaultUserViewsPath;
        foreach (var library in Directory.Exists(libraries) ? Directory.GetDirectories(libraries) : Array.Empty<string>())
        {
            foreach (var file in FilesIn(library, ".xml", ".mblink", ".collection"))
            {
                yield return (LibrariesPrefix + Path.GetFileName(library) + "/" + Path.GetFileName(file), file);
            }
        }

        foreach (var file in FilesIn(paths.PluginConfigurationsPath, ".xml"))
        {
            yield return (PluginsPrefix + Path.GetFileName(file), file);
        }
    }

    /// <summary>Where a copy's file goes on this server. Throws for a name no copy gives a file.</summary>
    public static string FileOf(IServerApplicationPaths paths, string name)
    {
        var (prefix, folder, depth) = name.StartsWith(TasksPrefix, StringComparison.Ordinal) ? (TasksPrefix, Path.Combine(paths.ConfigurationDirectoryPath, "ScheduledTasks"), 1)
            : name.StartsWith(ConfigPrefix, StringComparison.Ordinal) ? (ConfigPrefix, paths.ConfigurationDirectoryPath, 1)
            : name.StartsWith(LibrariesPrefix, StringComparison.Ordinal) ? (LibrariesPrefix, paths.DefaultUserViewsPath, 2)
            : name.StartsWith(PluginsPrefix, StringComparison.Ordinal) ? (PluginsPrefix, paths.PluginConfigurationsPath, 1)
            : throw new ArgumentException("Not a settings file: " + name, nameof(name));
        var rest = name[prefix.Length..].Split('/');
        if (rest.Length != depth || rest.Any(r => r is "" or "." or ".." || Path.GetFileName(r) != r))
        {
            throw new ArgumentException("Not a settings file: " + name, nameof(name));
        }

        return Path.Combine(rest.Prepend(folder).ToArray());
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
                using var reader = XmlReader.Create(new MemoryStream(bytes), Xml);
                while (reader.Read())
                {
                }
            }
            else if (string.Equals(extension, ".json", StringComparison.OrdinalIgnoreCase) || string.Equals(extension, ".js", StringComparison.OrdinalIgnoreCase))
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
        catch (Exception ex) when (ex is XmlException or JsonException)
        {
            return false;
        }
    }
}
