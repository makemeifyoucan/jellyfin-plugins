using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.ServerControlInterface.Backups;

/// <summary>
/// What an administrator asked to have put back from a copy, and what became of it: kept on disk, since it is done as
/// Jellyfin stops and told of after the next start. Also what the page shows of it.
/// </summary>
public sealed class SettingsPutBackRequest
{
    /// <summary>The last stop's copy of the settings as they were couldn't be made, so nothing was put back.</summary>
    public const string NotCopied = "copy";

    /// <summary>The last stop ended before everything was back (the server killed, or a drive that didn't answer).</summary>
    public const string CutShort = "cut";

    /// <summary>Gets or sets the copy's id.</summary>
    public string Backup { get; set; } = string.Empty;

    /// <summary>Gets or sets when that copy was made.</summary>
    public DateTime CopyUtc { get; set; }

    public DateTime AskedUtc { get; set; }

    /// <summary>Gets or sets who asked, or null (an API key).</summary>
    public string? By { get; set; }

    /// <summary>Gets or sets when a stop did it, or null while it waits for one.</summary>
    public DateTime? DoneUtc { get; set; }

    /// <summary>Gets or sets why it still waits after a stop: <see cref="NotCopied"/>, <see cref="CutShort"/>, or null when no stop came yet.</summary>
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

    /// <summary>Gets or sets its path in the copy.</summary>
    public string Path { get; set; } = string.Empty;

    /// <summary>Gets or sets the part of the settings it belongs to, as the page names it.</summary>
    public string Part { get; set; } = string.Empty;

    /// <summary>Gets or sets what became of it: <see cref="Waiting"/>, <see cref="Back"/> or <see cref="Failed"/>.</summary>
    public string State { get; set; } = Waiting;

    /// <summary>Gets or sets why it failed: <see cref="NotWritten"/>, or why it can't be put back any more (<see cref="SettingsBackupChoice.Blocked"/>).</summary>
    public string? Why { get; set; }
}
