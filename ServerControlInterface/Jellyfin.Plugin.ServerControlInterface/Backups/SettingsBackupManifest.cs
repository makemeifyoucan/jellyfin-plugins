using System;
using System.Collections.Generic;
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

    public DateTime CreatedUtc { get; set; }

    /// <summary>Gets or sets why it was made: <see cref="Install"/>, <see cref="Stop"/>, <see cref="Daily"/>, <see cref="PutBack"/> or <see cref="Hand"/>.</summary>
    public string Kind { get; set; } = string.Empty;

    /// <summary>Gets or sets what was about to be installed ("DogEar 0.10.1.0"), or null.</summary>
    public string? What { get; set; }

    /// <summary>Gets or sets who asked for it by hand, or null (nobody, or an API key).</summary>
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

    /// <summary>One of Jellyfin's plugins; one that doesn't run doesn't say which its settings file is.</summary>
    public static SettingsBackupPlugin Of(LocalPlugin plugin)
        => new() { Id = plugin.Id, Name = plugin.Name, Version = plugin.Version.ToString(), File = plugin.Instance?.GetPluginInfo().ConfigurationFileName };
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
