using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Xml;
using System.Xml.Linq;
using System.Xml.Serialization;
using MediaBrowser.Model.Configuration;

namespace Jellyfin.Plugin.ServerControlInterface.Backups;

/// <summary>What of a copy can be put back, and what is then written. Pure, for tests.</summary>
public static class SettingsPutBackRules
{
    private const string OptionsFile = "/options.xml";

    // This plugin's own settings, read without that check (Plugin.LoadSettings).
    private static readonly string Own = SettingsFiles.PluginsPrefix + typeof(Plugin).Assembly.GetName().Name + ".xml";

    private const string General = SettingsFiles.ConfigPrefix + "system.xml";
    private const string Transcoding = SettingsFiles.ConfigPrefix + "encoding.xml";
    private const string Ffmpeg = "EncoderAppPath";
    private const string FoundAt = "EncoderAppPathDisplay"; // MediaEncoder.cs:212-215 in 12.4

    /// <summary>
    /// The parts of a copy, each with why it can't be put back or whether it would change anything. Of a library, only its
    /// options.
    /// </summary>
    /// <param name="copy">What the copy says it holds.</param>
    /// <param name="then">What is in it, by path; a file whose checksum isn't the copy's is not there.</param>
    /// <param name="now">The server now.</param>
    public static List<SettingsBackupChoice> Choices(SettingsBackupManifest copy, IReadOnlyDictionary<string, byte[]> then, SettingsNow now)
    {
        var plugins = now.Plugins.Concat(copy.Plugins ?? new()).ToList(); // a file goes by the plugin that reads it now

        // The parts of Jellyfin's own settings that have files now which the copy doesn't.
        var added = now.Files.Keys.Except(copy.Files.Select(f => f.Path))
            .Where(f => f.StartsWith(SettingsFiles.ConfigPrefix, StringComparison.Ordinal) && !SettingsParts.IsRecased(f))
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
                    OtherFolders = g.Key.Blocked is null ? g.SelectMany(f => OtherFolders(f.Path, then[f.Path], now)).ToList() : [],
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

    /// <summary>What is written where a copy's file goes: the file as copied, but with the folders the server uses today (<see cref="FoldersIn"/>).</summary>
    public static byte[] Content(string path, byte[] then, SettingsNow now)
    {
        if (FoldersIn(path).Length == 0)
        {
            return then;
        }

        var options = Load(then);
        Folders(path, options.Root!).Remove(); // a copy's file is whole XML, which has a root
        options.Root!.Add(FoldersNow(path, now));
        using var stream = new MemoryStream();
        using (var writer = XmlWriter.Create(stream, new XmlWriterSettings { Encoding = new UTF8Encoding(false), Indent = true, CheckCharacters = false }))
        {
            options.Save(writer);
        }

        return stream.ToArray();
    }

    // The elements of a file that name folders on this server. Of Jellyfin's own, those it makes as it starts, or doesn't
    // start when it can't, or when one holds another (12.4's BaseConfigurationManager.cs:228-231, ServerConfigurationManager.cs:74-80,
    // Program.cs:199, BaseApplicationPaths.cs:129-145): the dashboard tries a new one first, a file put back wouldn't be. Nor
    // does it start without the ffmpeg chosen (ApplicationHost.cs:429-434), and where it found one it writes itself (FoundAt).
    private static string[] FoldersIn(string path) => path switch
    {
        General => ["CachePath", "MetadataPath"],
        Transcoding => ["TranscodingTempPath", Ffmpeg, FoundAt],
        _ => IsLibrary(path) ? ["PathInfos"] : []
    };

    // As its .mblink files name them: that is where Jellyfin takes them from (12.4's LibraryManager.cs:4006-4025 adds the ones
    // missing here), and its options file now may be the one that was lost.
    private static XElement LibraryFolders(string path, SettingsNow now)
    {
        var library = path[..(path.LastIndexOf('/') + 1)];
        return new XElement("PathInfos", now.Files.Where(f => f.Key.StartsWith(library, StringComparison.Ordinal) && f.Key.EndsWith(".mblink", StringComparison.OrdinalIgnoreCase))
            .OrderBy(f => f.Key, StringComparer.Ordinal)
            .Select(f => new XElement("MediaPathInfo", new XElement("Path", new StreamReader(new MemoryStream(f.Value)).ReadToEnd()))));
    }

    private static IEnumerable<XElement> Folders(string path, XElement root) => root.Elements().Where(e => FoldersIn(path).Contains(e.Name.LocalName));

    // The folders a file names, as the server uses them now. With the file lost, none of Jellyfin's own (their defaults work),
    // but the ffmpeg chosen: there may be no other.
    private static IEnumerable<XElement> FoldersNow(string path, SettingsNow now)
        => IsLibrary(path) ? [LibraryFolders(path, now)]
            : now.Files.TryGetValue(path, out var bytes) ? Folders(path, Load(bytes).Root!) // whole XML, as above
            : path == Transcoding && !string.IsNullOrEmpty(now.Ffmpeg) ? [new XElement(Ffmpeg, now.Ffmpeg)] : [];

    // The folders of Jellyfin's own (and the ffmpeg chosen) that a copy's file names where the server uses others now.
    private static IEnumerable<string> OtherFolders(string path, byte[] then, SettingsNow now)
    {
        if (IsLibrary(path) || FoldersIn(path).Length == 0)
        {
            return [];
        }

        var today = FoldersNow(path, now).ToList();
        return Folders(path, Load(then).Root!).Where(f => f.Name != FoundAt && !string.IsNullOrWhiteSpace(f.Value) && f.Value != today.Find(t => t.Name == f.Name)?.Value).Select(f => f.Value);
    }

    /// <summary>Why a file of a copy can't be put back (<see cref="SettingsBackupChoice.Blocked"/>), or null when it can.</summary>
    public static string? Blocked(string path, SettingsBackupManifest copy, IReadOnlyDictionary<string, byte[]> then, SettingsNow now)
    {
        // Exact names alone, on Windows too, where any other case is the same file: the rules below go by them, and elsewhere
        // nothing would read what was put back. A plugin that is turned off doesn't say its file's name, and isn't held to one.
        var plugin = IsPlugin(path) ? Installed(path, copy, now) : null;
        if (SettingsParts.IsRecased(path) || OnlyRecased(path, now) || (plugin?.File is { } read && SettingsFiles.PluginsPrefix + read != path))
        {
            return SettingsBackupChoice.Recased;
        }

        if (path is SettingsFiles.ConfigPrefix + "database.xml" or SettingsFiles.ConfigPrefix + "migrations.xml")
        {
            // Jellyfin 12.4 doesn't start with a migrations.xml whose steps its database has already
            // (JellyfinMigrationService.cs:144-168).
            return SettingsBackupChoice.Never;
        }

        if (IsPlugin(path) ? plugin is null : IsLibrary(path) && !now.Libraries.Contains(path.Split('/')[^2]))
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

        if (path.EndsWith(".xml", StringComparison.OrdinalIgnoreCase) && path != Own && !JellyfinReads(bytes))
        {
            return SettingsBackupChoice.Unread;
        }

        if (path != General)
        {
            return null;
        }

        return SetupFinished(bytes) switch
        {
            null => SettingsBackupChoice.Unread,
            false => SettingsBackupChoice.BeforeSetup,
            true => null
        };
    }

    // Whether the server has one of Jellyfin's own files under a name in another case alone: on Windows that is the one in use.
    private static bool OnlyRecased(string path, SettingsNow now)
        => !now.Files.ContainsKey(path) && now.Files.Keys.Any(f => SettingsParts.IsRecased(f) && string.Equals(f, path, StringComparison.OrdinalIgnoreCase));

    /// <summary>Whether the server has a file as it is in a copy, but for the folders that stay (<see cref="FoldersIn"/>).</summary>
    public static bool Same(string path, byte[] then, SettingsNow now)
    {
        if (!now.Files.TryGetValue(path, out var bytes))
        {
            return false;
        }

        return bytes.AsSpan().SequenceEqual(then) || (FoldersIn(path).Length > 0 && XNode.DeepEquals(WithoutFolders(path, then), WithoutFolders(path, bytes)));
    }

    // Also without the space between elements: a value that is a space stays one.
    private static XElement WithoutFolders(string path, byte[] bytes)
    {
        var root = Load(bytes).Root!; // whole XML, as above
        root.DescendantsAndSelf().Where(e => e.HasElements).SelectMany(e => e.Nodes().OfType<XText>()).Remove();
        Folders(path, root).Remove();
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

    // Whether Jellyfin can read a whole XML file: not with a control character in it, which it saves all the same (12.4's
    // MyXmlSerializer.cs:46-53). Its settings, and any plugin's, then start from their defaults (ConfigurationHelper.cs:27-37).
    private static bool JellyfinReads(byte[] bytes) => SettingsFiles.ReadsToEnd(bytes, new XmlReaderSettings());

    // Whether General settings say the first setup was finished, read as Jellyfin reads them (12.4's MyXmlSerializer.cs); null
    // when it can't, and would start from its defaults, where it wasn't.
    private static bool? SetupFinished(byte[] bytes)
    {
        try
        {
            using var reader = XmlReader.Create(new MemoryStream(bytes));
            return (new XmlSerializer(typeof(ServerConfiguration)).Deserialize(reader) as ServerConfiguration)?.IsStartupWizardCompleted;
        }
        catch (InvalidOperationException)
        {
            return null;
        }
    }

    // As SettingsFiles.IsWhole reads it.
    private static XDocument Load(byte[] bytes)
    {
        using var reader = XmlReader.Create(new MemoryStream(bytes), SettingsFiles.Xml);
        return XDocument.Load(reader);
    }
}
