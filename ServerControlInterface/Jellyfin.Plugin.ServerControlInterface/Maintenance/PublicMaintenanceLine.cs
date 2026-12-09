using System;

namespace Jellyfin.Plugin.ServerControlInterface.Maintenance;

/// <summary>What anyone may know: whether it is on, the message, and until when.</summary>
public sealed class PublicMaintenanceLine
{
    public bool On { get; set; }

    public string? Message { get; set; }

    public DateTime? UntilUtc { get; set; }
}
