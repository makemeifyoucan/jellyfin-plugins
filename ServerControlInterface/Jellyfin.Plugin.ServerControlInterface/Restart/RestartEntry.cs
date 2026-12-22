using System;
using System.Collections.Generic;
using System.Text.Json.Serialization;

namespace Jellyfin.Plugin.ServerControlInterface.Restart;

/// <summary>One stop and start of the server, as the plugin saw it.</summary>
public sealed class RestartEntry
{
    /// <summary>Gets or sets when the server began to stop, or null when it started without stopping cleanly.</summary>
    public DateTime? StoppedUtc { get; set; }

    public DateTime StartedUtc { get; set; }

    /// <summary>Gets or sets when the server finished starting and answered requests again.</summary>
    public DateTime ReadyUtc { get; set; }

    /// <summary>Gets or sets "restart", "shutdown" (stopped, then started again, as Docker does), "unexpected" (no clean stop: a crash or power loss) or "first" (the first start with this plugin, or since it was turned on again).</summary>
    public string Kind { get; set; } = "restart";

    public string? By { get; set; }

    public string? How { get; set; }

    /// <summary>Gets or sets the plugins that failed to load on this start ("Name version").</summary>
    public List<string> FailedPlugins { get; set; } = new();

    /// <summary>Gets the seconds from the start of the stop to ready again, or null without a clean stop.</summary>
    [JsonIgnore]
    public double? Seconds => StoppedUtc is { } stopped ? Math.Max(0, (ReadyUtc - stopped).TotalSeconds) : null;
}
