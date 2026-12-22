using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.ServerControlInterface.Backups;

/// <summary>
/// What an administrator asked to have put back from a copy, and what became of it: kept on disk, since it is done as
/// Jellyfin stops and told of after the next start. Also what the page shows of it.
/// </summary>
public sealed class SettingsPutBackRequest
{
    /// <summary>A stop's copy of the settings as they were couldn't be made, so nothing was put back.</summary>
    public const string NotCopied = "copy";

    /// <summary>Jellyfin has started again since it was asked for, and not everything was done (it was killed, or a drive didn't answer).</summary>
    public const string CutShort = "cut";

    /// <summary>Gets or sets which request this is: a page that shows another can't cancel it.</summary>
    public string Id { get; set; } = Guid.NewGuid().ToString("N");

    /// <summary>Gets or sets the copy's id.</summary>
    public string Backup { get; set; } = string.Empty;

    /// <summary>Gets or sets when that copy was made.</summary>
    public DateTime CopyUtc { get; set; }

    /// <summary>Gets or sets when a stop did it, or null while it waits for one.</summary>
    public DateTime? DoneUtc { get; set; }

    /// <summary>Gets or sets why it still waits after a stop: <see cref="NotCopied"/>, <see cref="CutShort"/>, or null when no stop came yet. On disk, only the first.</summary>
    public string? Missed { get; set; }

    public List<SettingsPutBackFile> Files { get; set; } = new();
}

/// <summary>A file to put back.</summary>
public sealed class SettingsPutBackFile
{
    public const string Waiting = "waiting";
    public const string Back = "back";
    public const string Failed = "failed";

    /// <summary>It couldn't be written.</summary>
    public const string NotWritten = "write";

    /// <summary>Jellyfin went down as it was being written: it may be back, or not.</summary>
    public const string CutShort = "cut";

    /// <summary>Gets or sets its path in the copy.</summary>
    public string Path { get; set; } = string.Empty;

    /// <summary>Gets or sets the part of the settings it belongs to, as the page names it.</summary>
    public string Part { get; set; } = string.Empty;

    /// <summary>Gets or sets what became of it: <see cref="Waiting"/>, <see cref="Back"/> or <see cref="Failed"/>.</summary>
    public string State { get; set; } = Waiting;

    /// <summary>Gets or sets a value indicating whether what was there is kept in the copies' folder, under "replaced": the copy made first doesn't have it.</summary>
    public bool SetAside { get; set; }

    /// <summary>Gets or sets why it failed: <see cref="NotWritten"/>, <see cref="CutShort"/>, or why it can't be put back any more (<see cref="SettingsBackupChoice.Blocked"/>).</summary>
    public string? Why { get; set; }
}
