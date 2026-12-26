using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;

namespace Jellyfin.Plugin.ServerControlInterface.Backups;

/// <summary>The settings files as an administrator knows them, and what differs between two copies. Pure, for tests.</summary>
public static class SettingsParts
{
    // As the dashboard names its pages, in its order.
    private static readonly (string Name, string[] Files)[] ServerParts =
    {
        ("General", ["system.xml"]),
        ("Branding", ["branding.xml"]),
        ("Transcoding", ["encoding.xml"]),
        ("Networking", ["network.xml"]),
        ("Metadata", ["metadata.xml"]),
        ("NFO", ["xbmcmetadata.xml"]),
        ("Live TV", ["livetv.xml"]),
        ("Database engine", ["database.xml"]),
        ("Logging", ["logging.json", "logging.default.json"])
    };

    /// <summary>The names of Jellyfin's own files.</summary>
    internal static readonly string[] ServerFiles = ServerParts.SelectMany(p => p.Files).Append("migrations.xml").ToArray();

    /// <summary>
    /// Whether a file has the name of one of Jellyfin's own, but in another case (config/Encoding.xml): Jellyfin never reads
    /// it, or, in a copy made by 0.5.0.0 or before on a drive that ignores case (Windows), it was Jellyfin's file, under a
    /// name the rules for putting back don't know.
    /// </summary>
    public static bool IsRecased(string path)
        => ServerFiles.Select(f => SettingsFiles.ConfigPrefix + f)
            .Any(f => f != path && string.Equals(f, path, StringComparison.OrdinalIgnoreCase));

    /// <summary>The name of the part a file belongs to, and where it goes in a list: Jellyfin's settings, tasks, libraries, plugins.</summary>
    internal static (int Order, string Name) Of(string path, List<SettingsBackupPlugin> plugins)
    {
        var file = path[(path.LastIndexOf('/') + 1)..];
        if (path.StartsWith(SettingsFiles.TasksPrefix, StringComparison.Ordinal))
        {
            return (200, "Scheduled tasks");
        }

        if (path.StartsWith(SettingsFiles.ConfigPrefix, StringComparison.Ordinal))
        {
            var known = Array.FindIndex(ServerParts, p => p.Files.Contains(file, StringComparer.OrdinalIgnoreCase));
            return known >= 0 ? (known, ServerParts[known].Name) : (100, file);
        }

        if (path.StartsWith(SettingsFiles.LibrariesPrefix, StringComparison.Ordinal))
        {
            return (300, "Library " + path[SettingsFiles.LibrariesPrefix.Length..].Split('/')[0]);
        }

        var plugin = plugins.Find(p => p.Reads(file));
        if (plugin is not null)
        {
            return (400, plugin.Name);
        }

        // A plugin that no longer runs: its file is named after its assembly.
        const string Usual = "Jellyfin.Plugin.";
        var name = Path.GetFileNameWithoutExtension(file);
        return (400, name.StartsWith(Usual, StringComparison.OrdinalIgnoreCase) && name.Length > Usual.Length ? name[Usual.Length..] : name);
    }

    /// <summary>
    /// The parts whose files differ in the later copy: changed, added or gone. A file it left out isn't told of: what was in
    /// it isn't known.
    /// </summary>
    public static List<string> Changed(SettingsBackupManifest earlier, SettingsBackupManifest later)
    {
        var unknown = later.LeftOut.Select(l => l.Path).ToHashSet(StringComparer.Ordinal);
        var before = earlier.Files.ToDictionary(f => f.Path, f => f.Sha256, StringComparer.Ordinal);
        var after = later.Files.ToDictionary(f => f.Path, f => f.Sha256, StringComparer.Ordinal);
        var plugins = (later.Plugins ?? new()).Concat(earlier.Plugins ?? new()).ToList();
        return before.Keys.Union(after.Keys)
            .Where(p => !unknown.Contains(p) && before.GetValueOrDefault(p) != after.GetValueOrDefault(p))
            .Select(p => Of(p, plugins))
            .OrderBy(p => p.Order).ThenBy(p => p.Name, StringComparer.CurrentCultureIgnoreCase)
            .Select(p => p.Name)
            .Distinct()
            .ToList();
    }

    /// <summary>What the copy after <paramref name="copy"/> is compared with: that copy, with each file it left out as the ones before it last had it.</summary>
    public static SettingsBackupManifest Known(SettingsBackupManifest? before, SettingsBackupManifest copy)
    {
        var leftOut = copy.LeftOut.Select(l => l.Path).ToHashSet(StringComparer.Ordinal);
        return new SettingsBackupManifest
        {
            ServerVersion = copy.ServerVersion,
            Plugins = copy.Plugins ?? before?.Plugins,
            Files = copy.Files.Concat((before?.Files ?? new()).Where(f => leftOut.Contains(f.Path))).ToList()
        };
    }

    /// <summary>What ran in another version in the later copy, was new in it, or had gone: Jellyfin first, then plugins by name.</summary>
    public static List<SettingsVersionChange> Versions(SettingsBackupManifest earlier, SettingsBackupManifest later)
    {
        var changes = new List<SettingsVersionChange>();
        if (earlier.ServerVersion != later.ServerVersion)
        {
            changes.Add(new SettingsVersionChange { Name = "Jellyfin", From = earlier.ServerVersion, To = later.ServerVersion });
        }

        if (earlier.Plugins is null || later.Plugins is null)
        {
            return changes;
        }

        foreach (var id in later.Plugins.Concat(earlier.Plugins).OrderBy(p => p.Name, StringComparer.CurrentCultureIgnoreCase).Select(p => p.Id).Distinct())
        {
            var from = earlier.Plugins.Find(p => p.Id == id);
            var to = later.Plugins.Find(p => p.Id == id);
            if (from?.Version != to?.Version)
            {
                changes.Add(new SettingsVersionChange { Name = (to ?? from)!.Name, From = from?.Version, To = to?.Version }); // the id is one of theirs
            }
        }

        return changes;
    }

    /// <summary>Whether two copies hold the same: every file, what was left out, and the versions that ran (unless one doesn't know its plugins).</summary>
    public static bool Same(SettingsBackupManifest one, SettingsBackupManifest other)
        => one.Files.Select(f => (f.Path, f.Sha256)).ToHashSet().SetEquals(other.Files.Select(f => (f.Path, f.Sha256)))
            && one.LeftOut.Select(l => (l.Path, l.Why)).ToHashSet().SetEquals(other.LeftOut.Select(l => (l.Path, l.Why)))
            && Versions(one, other).Count == 0;
}
