using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Xml;
using System.Xml.Linq;

namespace Jellyfin.Plugin.ServerControlInterface.Backups;

/// <summary>What of a copy can be put back, and what is then written. Pure, for tests.</summary>
public static class SettingsPutBackRules
{
    private const string OptionsFile = "/options.xml";
    private const string Folders = "PathInfos";
    private const string General = SettingsFiles.ConfigPrefix + "system.xml";

    // The folders Jellyfin makes at each start if they are missing, and doesn't start when it can't (12.4's
    // BaseConfigurationManager.cs:228-231, ServerConfigurationManager.cs:74-80, Program.cs:199). The dashboard takes only
    // one that is there, so the same here.
    private static readonly (string Path, string Element)[] NeededFolders =
    {
        (General, "CachePath"),
        (General, "MetadataPath"),
        (SettingsFiles.ConfigPrefix + "encoding.xml", "TranscodingTempPath")
    };

    /// <summary>
    /// The parts of a copy, each with why it can't be put back or whether it would change anything. Of a library, only its
    /// options: its folders are what it has today.
    /// </summary>
    /// <param name="copy">What the copy says it holds.</param>
    /// <param name="then">What is in it, by path; a file whose checksum isn't the copy's is not there.</param>
    /// <param name="now">The server now.</param>
    public static List<SettingsBackupChoice> Choices(SettingsBackupManifest copy, IReadOnlyDictionary<string, byte[]> then, SettingsNow now)
    {
        var plugins = (copy.Plugins ?? new()).Concat(now.Plugins).ToList();

        // The parts of Jellyfin's own settings that have files now which the copy doesn't.
        var added = now.Files.Keys.Except(copy.Files.Select(f => f.Path))
            .Where(f => f.StartsWith(SettingsFiles.ConfigPrefix, StringComparison.Ordinal))
            .Select(f => SettingsParts.Of(f, plugins))
            .ToHashSet();
        return copy.Files
            .Where(f => !IsLibrary(f.Path) || f.Path.EndsWith(OptionsFile, StringComparison.Ordinal))
            .Select(f => (f.Path, Part: SettingsParts.Of(f.Path, plugins), Blocked: Blocked(f.Path, copy, then, now)))
            // Two plugins can have one name: each file of theirs is a part of its own.
            .GroupBy(f => (f.Part, f.Blocked, Plugin: IsPlugin(f.Path) ? f.Path : null))
            .OrderBy(g => g.Key.Part.Order).ThenBy(g => g.Key.Part.Name, StringComparer.CurrentCultureIgnoreCase)
            .Select(g =>
            {
                var choice = new SettingsBackupChoice
                {
                    Name = g.Key.Part.Name,
                    Files = g.Select(f => f.Path).ToList(),
                    Blocked = g.Key.Blocked,
                    MovesServer = g.Any(f => f.Path == SettingsFiles.ConfigPrefix + "network.xml"),
                    Keeps = added.Contains(g.Key.Part),
                    Same = g.Key.Blocked is null && !added.Contains(g.Key.Part) && g.All(f => Same(f.Path, then[f.Path], now))
                };
                if (g.Key.Plugin is { } file && Installed(file, copy, now) is { } plugin && Ran(file, copy)?.Version is { } version && version != plugin.Version)
                {
                    (choice.Version, choice.VersionNow) = (version, plugin.Version);
                }

                return choice;
            })
            .ToList();
    }

    /// <summary>What is written where a copy's file goes: the file as copied, but a library's options with the folders it has today.</summary>
    public static byte[] Content(string path, byte[] then, SettingsNow now)
    {
        if (!IsLibrary(path))
        {
            return then;
        }

        // Its folders as its .mblink files name them: that is where Jellyfin takes them from (12.4's
        // LibraryManager.cs:4006-4025 adds the ones missing here), and its options file now may be the one that was lost.
        var library = path[..(path.LastIndexOf('/') + 1)];
        var folders = now.Files.Where(f => f.Key.StartsWith(library, StringComparison.Ordinal) && f.Key.EndsWith(".mblink", StringComparison.OrdinalIgnoreCase))
            .OrderBy(f => f.Key, StringComparer.Ordinal)
            .Select(f => new XElement("MediaPathInfo", new XElement("Path", new StreamReader(new MemoryStream(f.Value)).ReadToEnd())));
        var options = Load(then);
        options.Root!.Elements(Folders).Remove(); // a copy's file is whole XML, which has a root
        options.Root.Add(new XElement(Folders, folders));
        using var stream = new MemoryStream();
        using (var writer = XmlWriter.Create(stream, new XmlWriterSettings { Encoding = new UTF8Encoding(false), Indent = true, CheckCharacters = false }))
        {
            options.Save(writer);
        }

        return stream.ToArray();
    }

    /// <summary>Why a file of a copy can't be put back (<see cref="SettingsBackupChoice.Blocked"/>), or null when it can.</summary>
    public static string? Blocked(string path, SettingsBackupManifest copy, IReadOnlyDictionary<string, byte[]> then, SettingsNow now)
    {
        if (path is SettingsFiles.ConfigPrefix + "database.xml" or SettingsFiles.ConfigPrefix + "migrations.xml")
        {
            // Jellyfin 12.4 doesn't start with a migrations.xml whose steps its database has already
            // (JellyfinMigrationService.cs:144-168).
            return SettingsBackupChoice.Never;
        }

        if (IsPlugin(path) ? Installed(path, copy, now) is null : IsLibrary(path) && !now.Libraries.Contains(path.Split('/')[^2]))
        {
            return SettingsBackupChoice.Gone;
        }

        if (!IsPlugin(path) && copy.ServerVersion != now.ServerVersion)
        {
            return SettingsBackupChoice.OtherVersion;
        }

        if (!then.TryGetValue(path, out var bytes))
        {
            return SettingsBackupChoice.Damaged;
        }

        if (path == General && Load(bytes).Root?.Element("IsStartupWizardCompleted")?.Value != "true")
        {
            return SettingsBackupChoice.BeforeSetup;
        }

        var missing = NeededFolders.Any(f => f.Path == path && Load(bytes).Root?.Element(f.Element)?.Value is { } folder && !string.IsNullOrWhiteSpace(folder) && !now.CanWriteIn(folder));
        return missing ? SettingsBackupChoice.NoFolder : null;
    }

    private static bool Same(string path, byte[] then, SettingsNow now)
    {
        if (!now.Files.TryGetValue(path, out var bytes))
        {
            return false;
        }

        if (!IsLibrary(path))
        {
            return bytes.AsSpan().SequenceEqual(then);
        }

        return XNode.DeepEquals(Options(then), Options(bytes));
    }

    // A library's options without its folders, and without the space between elements: a value that is a space stays one.
    private static XElement? Options(byte[] bytes)
    {
        var root = Load(bytes).Root;
        root?.DescendantsAndSelf().Where(e => e.HasElements).SelectMany(e => e.Nodes().OfType<XText>()).Remove();
        root?.Elements(Folders).Remove();
        return root;
    }

    private static SettingsBackupPlugin? Ran(string path, SettingsBackupManifest copy) => copy.Plugins?.Find(p => IsFileOf(p, path));

    // The plugin installed now that reads this file. One that doesn't run doesn't say which it reads: known by the copy's.
    private static SettingsBackupPlugin? Installed(string path, SettingsBackupManifest copy, SettingsNow now)
        => now.Plugins.Find(p => IsFileOf(p, path)) ?? (Ran(path, copy) is { } ran ? now.Plugins.Find(p => p.File is null && p.Id == ran.Id) : null);

    private static bool IsFileOf(SettingsBackupPlugin plugin, string path)
        => plugin.Reads(path[SettingsFiles.PluginsPrefix.Length..]);

    private static bool IsPlugin(string path) => path.StartsWith(SettingsFiles.PluginsPrefix, StringComparison.Ordinal);

    private static bool IsLibrary(string path) => path.StartsWith(SettingsFiles.LibrariesPrefix, StringComparison.Ordinal);

    // As SettingsFiles.IsWhole reads it.
    private static XDocument Load(byte[] bytes)
    {
        using var reader = XmlReader.Create(new MemoryStream(bytes), SettingsFiles.Xml);
        return XDocument.Load(reader);
    }
}
