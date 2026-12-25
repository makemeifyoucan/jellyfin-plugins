using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json.Serialization;
using MediaBrowser.Common.Plugins;

namespace Jellyfin.Plugin.ServerControlInterface.Backups;

/// <summary>
/// What a copy of the settings holds, kept in its zip as settings-backup.json: when and why it was made, the versions
/// that ran, and each file with its checksum.
/// </summary>
public sealed class SettingsBackupManifest
{
    /// <summary>Made before Jellyfin installs a plugin version, whoever asked for it.</summary>
    public const string Install = "install";

    /// <summary>Made as Jellyfin begins to stop.</summary>
    public const string Stop = "stop";

    /// <summary>Made by the scheduled task.</summary>
    public const string Daily = "daily";

    /// <summary>Made as Jellyfin begins to stop, before settings are put back.</summary>
    public const string PutBack = "putback";

    /// <summary>Made by an administrator, on the page: kept until deleted there.</summary>
    public const string Hand = "hand";

    /// <summary>Uploaded by an administrator: kept until deleted, and never compared with the server's own.</summary>
    public const string Upload = "upload";

    public DateTime CreatedUtc { get; set; }

    /// <summary>Gets or sets why it was made: <see cref="Install"/>, <see cref="Stop"/>, <see cref="Daily"/>, <see cref="PutBack"/> or <see cref="Hand"/>; or <see cref="Upload"/>, whatever it was made for.</summary>
    public string Kind { get; set; } = string.Empty;

    /// <summary>Gets or sets what was about to be installed ("DogEar 0.10.1.0"), or null.</summary>
    public string? What { get; set; }

    /// <summary>Gets or sets who asked for it by hand, or uploaded it, or null (nobody, or an API key).</summary>
    public string? By { get; set; }

    public string ServerVersion { get; set; } = string.Empty;

    /// <summary>Gets or sets the plugins that ran, or null when Jellyfin's list kept changing as it was read.</summary>
    public List<SettingsBackupPlugin>? Plugins { get; set; }

    /// <summary>Gets or sets the files in the copy, by path.</summary>
    public List<SettingsBackupFile> Files { get; set; } = new();

    /// <summary>Gets or sets the settings files that are not in it, by path.</summary>
    public List<SettingsBackupLeftOut> LeftOut { get; set; } = new();
}

/// <summary>A plugin that ran when the copy was made.</summary>
public sealed class SettingsBackupPlugin
{
    public Guid Id { get; set; }

    public string Name { get; set; } = string.Empty;

    public string Version { get; set; } = string.Empty;

    /// <summary>Gets or sets its settings file's name in plugins/configurations, or null when it has none.</summary>
    public string? File { get; set; }

    /// <summary>
    /// Gets or sets the names its settings file can have when it doesn't run, and so doesn't say: named after its assembly,
    /// one of these, unless the plugin says otherwise.
    /// </summary>
    [JsonIgnore]
    public IReadOnlyList<string> Guesses { get; set; } = Array.Empty<string>();

    public static SettingsBackupPlugin Of(LocalPlugin plugin) => new()
    {
        Id = plugin.Id,
        Name = plugin.Name,
        Version = plugin.Version.ToString(),
        File = plugin.Instance?.GetPluginInfo().ConfigurationFileName,
        Guesses = plugin.Instance is null ? plugin.DllFiles.Select(d => Path.GetFileNameWithoutExtension(d) + ".xml").ToList() : Array.Empty<string>()
    };

    /// <summary>Whether a file in plugins/configurations is its settings file, as far as it is known.</summary>
    public bool Reads(string file) => Reads(file, StringComparer.OrdinalIgnoreCase);

    /// <summary>Whether that is its settings file only on a drive that ignores case: it reads it by a name in other capitals.</summary>
    public bool ReadsRecased(string file) => Reads(file) && !Reads(file, StringComparer.Ordinal);

    private bool Reads(string file, StringComparer names) => names.Equals(File, file) || Guesses.Contains(file, names);
}

/// <summary>A file in the copy.</summary>
public sealed class SettingsBackupFile
{
    /// <summary>Gets or sets its path in the zip, which is where it was under Jellyfin's data folder (<see cref="SettingsFiles"/>).</summary>
    public string Path { get; set; } = string.Empty;

    /// <summary>Gets or sets the SHA-256 of what was in it, in hex.</summary>
    public string Sha256 { get; set; } = string.Empty;

    public long Size { get; set; }
}

/// <summary>A settings file that is not in the copy.</summary>
public sealed class SettingsBackupLeftOut
{
    /// <summary>Over <see cref="SettingsFiles.MaxSize"/>.</summary>
    public const string Large = "large";

    /// <summary>It couldn't be opened, or isn't whole XML or JSON (cut off by a crash or a full disk, say).</summary>
    public const string Unreadable = "unreadable";

    public string Path { get; set; } = string.Empty;

    public string Why { get; set; } = string.Empty;
}
