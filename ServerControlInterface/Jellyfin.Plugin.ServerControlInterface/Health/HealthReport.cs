using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.ServerControlInterface.Health;

public sealed class HealthReport
{
    public DateTime CheckedUtc { get; set; }

    public List<Finding> Findings { get; set; } = new();

    public int Errors { get; set; }

    public int Warnings { get; set; }

    public List<DiskLine> Disks { get; set; } = new();

    /// <summary>Gets or sets folders that weren't there (a library on a drive or share that isn't mounted).</summary>
    public List<FolderLine> Missing { get; set; } = new();

    /// <summary>Gets or sets folders that are there, whose free space the system didn't give.</summary>
    public List<FolderLine> Unmeasured { get; set; } = new();

    /// <summary>Gets or sets a value indicating whether the storage check gave up waiting (a drive that doesn't answer).</summary>
    public bool StorageTimedOut { get; set; }

    /// <summary>Gets or sets why the storage check failed, or null.</summary>
    public string? StorageError { get; set; }

    public List<TaskFailure> FailedTasks { get; set; } = new();

    /// <summary>Gets or sets the scheduled tasks whose last result couldn't be read: failed or not isn't known.</summary>
    public List<UnreadTask> UnreadTasks { get; set; } = new();

    /// <summary>Gets or sets a value indicating whether the log wasn't read in time: its drive or share is slow (LogSlow), or doesn't answer.</summary>
    public bool LogTimedOut { get; set; }

    /// <summary>Gets or sets a value indicating whether that read goes on, as its drive or share does answer: a later look has it.</summary>
    public bool LogSlow { get; set; }

    public List<LogGroup> LogErrors { get; set; } = new();

    /// <summary>Gets or sets the fatal entries read of the log's last 24 hours, counted before LogErrors is cut to the latest groups.</summary>
    public int LogFatal { get; set; }

    /// <summary>Gets or sets when the earlier look began whose read of the log this one has, or null when it has its own.</summary>
    public DateTime? LogReadUtc { get; set; }

    /// <summary>Gets or sets when the newest log entry read was written, or null when none was.</summary>
    public DateTime? LogNewestUtc { get; set; }

    public string? FfmpegPath { get; set; }

    public string? FfmpegVersion { get; set; }

    public string? HardwareAcceleration { get; set; }

    public string? ServerVersion { get; set; }

    public DateTime StartedUtc { get; set; }

    public int UncleanStarts { get; set; }

    /// <summary>Gets or sets when the newest of those starts was, or null.</summary>
    public DateTime? LastUncleanStartUtc { get; set; }

    /// <summary>Gets or sets since when maintenance mode is on, or null when off.</summary>
    public DateTime? MaintenanceSinceUtc { get; set; }

    /// <summary>Gets or sets what a restart would undo when maintenance mode's last change couldn't be saved, or isn't yet; or null.</summary>
    public string? MaintenanceUnsaved { get; set; }

    /// <summary>Gets or sets a value indicating whether that save is still under way.</summary>
    public bool MaintenanceSaving { get; set; }

    /// <summary>Gets or sets when that change was made.</summary>
    public DateTime? MaintenanceUnsavedSinceUtc { get; set; }
}

/// <summary>A sentence for the top of the health page, with how serious it is.</summary>
public sealed class Finding
{
    public Level Level { get; set; }

    /// <summary>Gets or sets the part it is about: Storage, Libraries, Plugins, Tasks, Transcoding, Restarts, Maintenance, Log.</summary>
    public string Area { get; set; } = string.Empty;

    public string Text { get; set; } = string.Empty;

    /// <summary>
    /// Gets or sets what it is about, for the dashboard's alerts: the same until it changes, so an alert dismissed stays
    /// quiet until then. Null for what isn't alerted: a restart waiting, maintenance mode being on, the log.
    /// </summary>
    public string? Key { get; set; }
}

public enum Level
{
    Ok,
    Warning,
    Error
}

/// <summary>One disk, with the folders on it.</summary>
public sealed class DiskLine
{
    public string Id { get; set; } = string.Empty;

    public string? StorageType { get; set; }

    public long FreeBytes { get; set; }

    public long TotalBytes { get; set; }

    public Level Level { get; set; }

    public List<FolderLine> Folders { get; set; } = new();
}

/// <summary>One folder Jellyfin uses, as the storage check saw it.</summary>
public sealed class FolderLine
{
    /// <summary>Gets or sets what it is: "Cache", "Transcodes", or a library's name.</summary>
    public string Label { get; set; } = string.Empty;

    public string Path { get; set; } = string.Empty;

    /// <summary>Gets or sets a value indicating whether it is one of the server's own folders (data, cache, metadata, transcodes, logs), not a library's.</summary>
    public bool Server { get; set; }

    /// <summary>Gets or sets a value indicating whether the folder was there.</summary>
    public bool Found { get; set; } = true;

    public long FreeBytes { get; set; } = -1;

    public long UsedBytes { get; set; } = -1;

    public string? DeviceId { get; set; }

    public string? StorageType { get; set; }
}

public sealed class TaskFailure
{
    public string Name { get; set; } = string.Empty;

    public DateTime EndUtc { get; set; }

    /// <summary>Gets or sets when the first of its failures in a row ended (<see cref="HealthRules.FailedTasks"/>).</summary>
    public DateTime FailingSinceUtc { get; set; }

    public string? Error { get; set; }
}

public sealed class UnreadTask
{
    public string Name { get; set; } = string.Empty;

    /// <summary>Gets or sets <see cref="TaskFailure.FailingSinceUtc"/>, if it was failing when it could last be read.</summary>
    public DateTime? FailingSinceUtc { get; set; }
}

/// <summary>Errors of one kind in the server's log.</summary>
public sealed class LogGroup
{
    /// <summary>Gets or sets the part of Jellyfin that logged it (the logger's last name: "LibraryMonitor").</summary>
    public string Source { get; set; } = string.Empty;

    /// <summary>Gets or sets the latest message of the group, cut at 400 characters.</summary>
    public string Message { get; set; } = string.Empty;

    /// <summary>Gets or sets the exception under it, when the next line names one.</summary>
    public string? Exception { get; set; }

    public int Count { get; set; }

    public DateTime LastUtc { get; set; }

    /// <summary>Gets or sets how many of its entries were fatal (a message Jellyfin logs as an error and as fatal has both).</summary>
    public int FatalCount { get; set; }

    public bool Fatal => FatalCount > 0;
}
