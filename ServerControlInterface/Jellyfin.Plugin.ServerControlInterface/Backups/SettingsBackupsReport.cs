using System;
using System.Collections.Generic;
using Jellyfin.Plugin.ServerControlInterface.Restart;

namespace Jellyfin.Plugin.ServerControlInterface.Backups;

/// <summary>What the Settings backups page shows.</summary>
public sealed class SettingsBackupsReport
{
    /// <summary>Gets or sets the folder on the server the copies are in.</summary>
    public string Folder { get; set; } = string.Empty;

    /// <summary>Gets or sets the start the server runs (<see cref="RestartService.BootId"/>), for the page's Restart….</summary>
    public string BootId { get; set; } = string.Empty;

    /// <summary>Gets or sets how large a copy to upload can be, in bytes.</summary>
    public int MaxUpload { get; set; } = SettingsBackupUpload.MaxZip;

    /// <summary>Gets or sets the copies, newest first.</summary>
    public List<SettingsBackupLine> Copies { get; set; } = new();

    /// <summary>Gets or sets what waits to be put back, or was at the last stop that did, or null.</summary>
    public SettingsPutBackRequest? PutBack { get; set; }
}

/// <summary>One copy of the settings.</summary>
public sealed class SettingsBackupLine
{
    public string Id { get; set; } = string.Empty;

    public DateTime CreatedUtc { get; set; }

    /// <summary>Gets or sets why it was made (<see cref="SettingsBackupManifest.Kind"/>).</summary>
    public string Kind { get; set; } = string.Empty;

    public string? What { get; set; }

    /// <summary>Gets or sets who made it by hand, or uploaded it, or null.</summary>
    public string? By { get; set; }

    /// <summary>Gets or sets the Jellyfin that ran, or null when what the copy holds can't be read (a damaged zip).</summary>
    public string? ServerVersion { get; set; }

    /// <summary>Gets or sets the parts that changed since the copy before it, or null when there is none to compare with, or it was uploaded.</summary>
    public List<string>? Changed { get; set; }

    /// <summary>Gets or sets what ran in another version than in the copy before it.</summary>
    public List<SettingsVersionChange> Versions { get; set; } = new();

    /// <summary>Gets or sets the settings files that are not in it.</summary>
    public List<SettingsBackupLeftOut> LeftOut { get; set; } = new();
}

/// <summary>Jellyfin or a plugin that ran in another version, was new (no From), or had gone (no To).</summary>
public sealed class SettingsVersionChange
{
    public string Name { get; set; } = string.Empty;

    public string? From { get; set; }

    public string? To { get; set; }
}
