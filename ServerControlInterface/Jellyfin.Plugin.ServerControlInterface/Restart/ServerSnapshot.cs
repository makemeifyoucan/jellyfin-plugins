using System;
using System.Collections.Generic;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Plugins;

namespace Jellyfin.Plugin.ServerControlInterface.Restart;

public sealed class ServerSnapshot
{
    public string BootId { get; set; } = string.Empty;

    public DateTime StartedUtc { get; set; }

    public DateTime? ReadyUtc { get; set; }

    public bool InContainer { get; set; }

    public bool PendingRestart { get; set; }

    public List<PluginLine> WaitingPlugins { get; set; } = new();

    public List<PluginLine> FailedPlugins { get; set; } = new();

    public List<StreamLine> Streams { get; set; } = new();

    /// <summary>Gets or sets the scheduled tasks running, and the Live TV recordings under way.</summary>
    public List<TaskLine> Tasks { get; set; } = new();

    public PlanLine? Plan { get; set; }

    public double? TypicalSeconds { get; set; }

    public List<HistoryLine> History { get; set; } = new();

    /// <summary>Gets or sets the minutes the Restart dialog offers for a restart that warns viewers first.</summary>
    public int CountdownMinutes { get; set; }

    /// <summary>Gets or sets the message the dialog offers for viewers' screens.</summary>
    public string ViewerMessage { get; set; } = string.Empty;

    /// <summary>Gets or sets maintenance mode (filled in by the controller).</summary>
    public Maintenance.MaintenanceLine? Maintenance { get; set; }

    /// <summary>
    /// Gets or sets what the health checks found to tell administrators, or null with the alerts off and before the
    /// first check since Jellyfin started (filled in by the controller).
    /// </summary>
    public List<AlertLine>? Alerts { get; set; }
}

/// <summary>A health finding the dashboard's pages tell administrators about.</summary>
public sealed class AlertLine
{
    /// <summary>Gets or sets what it is about: the same until it changes (a dismissed alert stays quiet until then).</summary>
    public string Key { get; set; } = string.Empty;

    /// <summary>Gets or sets a value indicating whether it is a problem, not just a thing to look at.</summary>
    public bool Problem { get; set; }

    public string Text { get; set; } = string.Empty;
}

public sealed class PluginLine
{
    public string Name { get; set; } = string.Empty;

    public string Version { get; set; } = string.Empty;

    /// <summary>Gets or sets Jellyfin's status: Restart (installed, updated, turned on or off), Deleted (removed), Malfunctioned, NotSupported.</summary>
    public string Status { get; set; } = string.Empty;

    /// <summary>
    /// The plugin's status as Jellyfin's own API gives it (12.4's MediaBrowser.Common/Plugins/LocalPlugin.cs:119): one just
    /// installed, updated, turned on or turned off is waiting for a restart. Jellyfin keeps that in memory only
    /// (RestartRequired, Emby.Server.Implementations/Plugins/PluginManager.cs:949-966); the manifest never says it. A version
    /// installed and then replaced before the restart keeps the mark, but it won't load: superseded, as its manifest says.
    /// </summary>
    public static PluginStatus StatusOf(LocalPlugin plugin)
        => plugin.RestartRequired && (plugin.Manifest.Status is PluginStatus.Active or PluginStatus.Disabled) ? PluginStatus.Restart : plugin.Manifest.Status;

    /// <summary>Whether Jellyfin waits for a restart to load or unload the plugin, or to remove it.</summary>
    public static bool IsWaiting(PluginStatus status) => status is PluginStatus.Restart or PluginStatus.Deleted;

    /// <summary>The same of an installed plugin, whose manifest alone doesn't say (<see cref="StatusOf"/>).</summary>
    public static bool IsWaiting(LocalPlugin plugin) => IsWaiting(StatusOf(plugin));

    /// <summary>Whether the plugin failed to load, or isn't made for this Jellyfin version.</summary>
    public static bool IsFailed(PluginStatus status) => status is PluginStatus.Malfunctioned or PluginStatus.NotSupported;

    public static PluginLine From(LocalPlugin plugin) => new() { Name = plugin.Name, Version = plugin.Version.ToString(), Status = StatusOf(plugin).ToString() };
}

public sealed class StreamLine
{
    public string? User { get; set; }

    public string? Device { get; set; }

    public string? Client { get; set; }

    public string? Title { get; set; }

    public bool Paused { get; set; }

    public bool Transcoding { get; set; }
}

public sealed class TaskLine
{
    public string Name { get; set; } = string.Empty;

    public double? Progress { get; set; }
}

public sealed class PlanLine
{
    /// <summary>Gets or sets the plan's id (<see cref="RestartPlan.Id"/>), to cancel or dismiss it and no other.</summary>
    public string Id { get; set; } = string.Empty;

    /// <summary>Gets or sets "idle", "countdown" or "at".</summary>
    public string Mode { get; set; } = string.Empty;

    public DateTime CreatedUtc { get; set; }

    public DateTime? AtUtc { get; set; }

    public DateTime? IdleSinceUtc { get; set; }

    public string? By { get; set; }

    public string Message { get; set; } = string.Empty;

    /// <summary>Gets or sets a value indicating whether its time passed without a restart: it only waits to be dismissed.</summary>
    public bool Missed { get; set; }

    public static PlanLine? From(RestartPlan? plan) => plan is null ? null : new PlanLine
    {
        Id = plan.Id,
        Mode = plan.Mode.ToString().ToLowerInvariant(),
        CreatedUtc = plan.CreatedUtc,
        AtUtc = plan.AtUtc,
        IdleSinceUtc = plan.IdleSinceUtc,
        By = plan.By,
        Message = plan.Message,
        Missed = plan.Missed
    };
}

public sealed class HistoryLine
{
    public DateTime? StoppedUtc { get; set; }

    public DateTime ReadyUtc { get; set; }

    public double? Seconds { get; set; }

    public string Kind { get; set; } = string.Empty;

    public string? By { get; set; }

    public string? How { get; set; }

    public List<string> FailedPlugins { get; set; } = new();

    public static HistoryLine From(RestartEntry e) => new()
    {
        StoppedUtc = e.StoppedUtc,
        ReadyUtc = e.ReadyUtc,
        Seconds = e.Seconds is { } s ? Math.Round(s, 1) : null,
        Kind = e.Kind,
        By = e.By,
        How = e.How,
        FailedPlugins = e.FailedPlugins
    };
}
