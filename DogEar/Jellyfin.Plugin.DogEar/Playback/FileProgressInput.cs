using System;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// What we know about one file of a book for one user.
/// </summary>
public sealed class FileProgressInput
{
    public long RuntimeTicks { get; set; }

    /// <summary>Gets or sets the position recorded by this plugin (exact, ignores Jellyfin's resume thresholds).</summary>
    public long? TrackedPositionTicks { get; set; }

    public bool TrackedFinished { get; set; }

    public DateTime? TrackedUpdatedUtc { get; set; }

    /// <summary>Gets or sets Jellyfin's own saved position.</summary>
    public long JellyfinPositionTicks { get; set; }

    public bool JellyfinPlayed { get; set; }

    public DateTime? JellyfinLastPlayedUtc { get; set; }
}
