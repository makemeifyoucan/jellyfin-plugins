using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.ServerControlInterface.Maintenance;

/// <summary>Maintenance mode as the pages see it.</summary>
public sealed class MaintenanceLine
{
    public bool On { get; set; }

    public string Message { get; set; } = string.Empty;

    public string Mode { get; set; } = "now";

    public DateTime? SinceUtc { get; set; }

    public string? By { get; set; }

    public DateTime? UntilUtc { get; set; }

    /// <summary>Gets or sets the devices still finishing what they played, in words.</summary>
    public List<string> Finishing { get; set; } = new();

    /// <summary>
    /// Gets or sets what a restart would undo, in words, when the last change couldn't be saved, or its save takes long
    /// (<see cref="Saving"/>); or null.
    /// </summary>
    public string? Unsaved { get; set; }

    /// <summary>Gets or sets a value indicating whether <see cref="Unsaved"/> is about a save still under way.</summary>
    public bool Saving { get; set; }

    /// <summary>Gets or sets when the change that <see cref="Unsaved"/> is about was made.</summary>
    public DateTime? UnsavedSinceUtc { get; set; }

    /// <summary>Gets or sets how many requests it refused since this start of the server.</summary>
    public long Refused { get; set; }
}
