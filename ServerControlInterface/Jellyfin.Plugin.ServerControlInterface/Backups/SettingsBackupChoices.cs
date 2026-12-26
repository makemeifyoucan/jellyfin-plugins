using System.Collections.Generic;

namespace Jellyfin.Plugin.ServerControlInterface.Backups;

/// <summary>What of a copy can be put back now: the page's Put back form.</summary>
public sealed class SettingsBackupChoices
{
    /// <summary>Gets or sets the Jellyfin that ran when the copy was made.</summary>
    public string ServerVersion { get; set; } = string.Empty;

    /// <summary>Gets or sets the Jellyfin that runs now.</summary>
    public string ServerVersionNow { get; set; } = string.Empty;

    public List<SettingsBackupChoice> Parts { get; set; } = new();
}

/// <summary>A part of the settings in a copy: one box to tick.</summary>
public sealed class SettingsBackupChoice
{
    /// <summary>Jellyfin changed its version since: it converts its settings once per update, which an older file would undo.</summary>
    public const string OtherVersion = "version";

    /// <summary>It has to match what is on the disk (the database engine's settings, Jellyfin 10's list of conversions).</summary>
    public const string Never = "never";

    /// <summary>The library or the plugin isn't there now.</summary>
    public const string Gone = "gone";

    /// <summary>The copy is from before Jellyfin's first setup was finished: put back, the setup would open again, to anyone.</summary>
    public const string BeforeSetup = "setup";

    /// <summary>What the copy holds of it isn't what was copied.</summary>
    public const string Damaged = "damaged";

    /// <summary>Jellyfin can't read the copy's file, and would write its defaults over it.</summary>
    public const string Unread = "unread";

    /// <summary>It is named as one of Jellyfin's own (<see cref="SettingsParts.IsRecased"/>), or the one a plugin reads, but in another case; or the server has Jellyfin's own so named alone.</summary>
    public const string Recased = "case";

    public string Name { get; set; } = string.Empty;

    /// <summary>Gets or sets its files, by their paths in the copy.</summary>
    public List<string> Files { get; set; } = new();

    /// <summary>Gets or sets a value indicating whether the server has it as it is in the copy.</summary>
    public bool Same { get; set; }

    /// <summary>Gets or sets why it can't be put back, or null when it can.</summary>
    public string? Blocked { get; set; }

    /// <summary>Gets or sets a value indicating whether the server has files of it now that the copy doesn't: they stay (a task's times get a file once they are changed).</summary>
    public bool Keeps { get; set; }

    /// <summary>Gets or sets the folders (and the ffmpeg) the copy names for it where the server uses others now, which stay (<see cref="SettingsPutBackRules.Content"/>).</summary>
    public List<string> OtherFolders { get; set; } = new();

    /// <summary>Gets or sets a value indicating whether the server's address or port can change with it.</summary>
    public bool MovesServer { get; set; }

    /// <summary>Gets or sets the plugin's version when the copy was made, when another is installed now.</summary>
    public string? Version { get; set; }

    /// <summary>Gets or sets the plugin's version now, when another ran when the copy was made.</summary>
    public string? VersionNow { get; set; }
}
