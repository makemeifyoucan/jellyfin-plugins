using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.ServerControlInterface.Backups;

/// <summary>
/// What an administrator asked to have put back from a copy, and what became of it: kept on disk, since it is done as
/// Jellyfin stops and told of after the next start. Also what the page shows of it.
/// </summary>
public sealed class SettingsPutBackRequest
{
    /// <summary>Gets or sets which request this is: a page that shows another can't cancel it.</summary>
    public string Id { get; set; } = Guid.NewGuid().ToString("N");

    /// <summary>Gets or sets the copy's id.</summary>
    public string Backup { get; set; } = string.Empty;

    /// <summary>Gets or sets when that copy was made.</summary>
    public DateTime CopyUtc { get; set; }

    /// <summary>Gets or sets when a stop did it, or null while it waits for one.</summary>
    public DateTime? DoneUtc { get; set; }

    /// <summary>
    /// Gets or sets a value indicating whether it still waits though Jellyfin has stopped since: that stop was cut short (or
    /// was a crash), or couldn't copy the settings as they were first, or restored Jellyfin's own backup. Worked out as it is read, from the request having outlived a start: what is on disk isn't used.
    /// </summary>
    public bool Missed { get; set; }

    /// <summary>Gets or sets a value indicating whether the start after it was done has looked whether the files are still as they were put back.</summary>
    public bool Checked { get; set; }

    public List<SettingsPutBackFile> Files { get; set; } = new();
}

/// <summary>A file to put back.</summary>
public sealed class SettingsPutBackFile
{
    public const string Waiting = "waiting";
    public const string Back = "back";
    public const string Failed = "failed";

    /// <summary>What is there now couldn't be kept first, so it isn't written over.</summary>
    public const string NotKept = "keep";

    /// <summary>It couldn't be written.</summary>
    public const string NotWritten = "write";

    /// <summary>Jellyfin went down as it was being written: it may be back, or not.</summary>
    public const string CutShort = "cut";

    /// <summary>It was put back, and written over before Jellyfin was up again.</summary>
    public const string ChangedAgain = "changed";

    /// <summary>Gets or sets its path in the copy.</summary>
    public string Path { get; set; } = string.Empty;

    /// <summary>Gets or sets the part of the settings it belongs to, as the page names it.</summary>
    public string Part { get; set; } = string.Empty;

    /// <summary>Gets or sets what became of it: <see cref="Waiting"/>, <see cref="Back"/> or <see cref="Failed"/>.</summary>
    public string State { get; set; } = Waiting;

    /// <summary>Gets or sets a value indicating whether what was there is kept in the copies' folder, under "replaced": the copy made first doesn't have it.</summary>
    public bool SetAside { get; set; }

    /// <summary>Gets or sets why it failed: <see cref="NotKept"/>, <see cref="NotWritten"/>, <see cref="CutShort"/>, <see cref="ChangedAgain"/>, or why it can't be put back any more (<see cref="SettingsBackupChoice.Blocked"/>).</summary>
    public string? Why { get; set; }
}
