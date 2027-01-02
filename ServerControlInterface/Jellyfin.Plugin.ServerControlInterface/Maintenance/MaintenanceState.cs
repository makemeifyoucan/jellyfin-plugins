using System;
using System.Collections.Generic;
using System.Text.Json.Serialization;

namespace Jellyfin.Plugin.ServerControlInterface.Maintenance;

/// <summary>Maintenance mode, as kept in maintenance.json (it stays on through a restart).</summary>
public sealed class MaintenanceState
{
    public bool On { get; set; }

    /// <summary>Gets or sets the message for viewers; kept when off, as the next time's starting point.</summary>
    public string Message { get; set; } = string.Empty;

    /// <summary>Gets or sets "now" (playback stopped when it came on) or "finish" (what was playing may finish).</summary>
    public string Mode { get; set; } = "now";

    public DateTime? SinceUtc { get; set; }

    public string? By { get; set; }

    /// <summary>Gets or sets when it turns off by itself, or null.</summary>
    public DateTime? UntilUtc { get; set; }

    /// <summary>Gets or sets the devices let finish: not in the file, as a restart ends their playback.</summary>
    [JsonIgnore]
    public List<FinishingDevice> Finishing { get; set; } = new();

    /// <summary>The state as it is now, for the file to be written from while this one goes on changing.</summary>
    public MaintenanceState Copy() => (MaintenanceState)MemberwiseClone();
}

/// <summary>A device let finish what it was playing when maintenance mode came on.</summary>
public sealed class FinishingDevice
{
    public string DeviceId { get; set; } = string.Empty;

    public Guid UserId { get; set; }

    /// <summary>
    /// Gets or sets the tokens it reported this item with before maintenance mode came on, for <see cref="MaintenanceRules.Passes"/>.
    /// More than one on a Chromecast that several phones or browsers spoke to: its stream keeps the token it began with.
    /// Empty when its start hadn't come through Jellyfin yet, a moment after the item shows as playing, or came before
    /// Jellyfin itself started. It stays so: which sign-in its stream goes by isn't known then, as a later report can come
    /// with another's.
    /// </summary>
    public IReadOnlyCollection<string> Tokens { get; set; } = [];

    /// <summary>Gets or sets the id of its playback, as it last reported it then; or null.</summary>
    public string? PlaySessionId { get; set; }

    /// <summary>Gets or sets the item it may finish; another item ends its pass.</summary>
    public string ItemId { get; set; } = string.Empty;

    /// <summary>Gets or sets the words for the page: "Sam on Living room TV: Pilot".</summary>
    public string Name { get; set; } = string.Empty;

    public DateTime LastSeenUtc { get; set; }
}
