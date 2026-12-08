using System;

namespace Jellyfin.Plugin.ServerControlInterface.Restart;

/// <summary>Why and when the server last began to stop, written as it stops and read on the next start.</summary>
public sealed class StopRecord
{
    public DateTime AtUtc { get; set; }

    /// <summary>Gets or sets "restart" or "shutdown".</summary>
    public string Kind { get; set; } = "restart";

    /// <summary>Gets or sets who asked for it through this plugin, or null (Jellyfin's own button, another client, Docker).</summary>
    public string? By { get; set; }

    /// <summary>Gets or sets how it was asked for: "now", "idle", "countdown", "at", or null.</summary>
    public string? How { get; set; }
}
