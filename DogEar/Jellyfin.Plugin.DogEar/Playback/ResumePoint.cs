using System;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// Where a user should continue a book.
/// </summary>
public sealed class ResumePoint
{
    public int FileIndex { get; set; }

    public long PositionTicks { get; set; }

    public long BookPositionTicks { get; set; }

    public long BookDurationTicks { get; set; }

    public bool IsStarted { get; set; }

    public bool IsFinished { get; set; }

    /// <summary>Gets or sets when the book was last heard: null when that isn't known (never, or played in Jellyfin without a date).</summary>
    public DateTime? LastActivityUtc { get; set; }

    /// <summary>Gets whether the book is started and not finished.</summary>
    public bool IsInProgress => IsStarted && !IsFinished;

    /// <summary>Gets whether the user has listened to the book at all.</summary>
    public bool IsListened => IsStarted || IsFinished;

    public double Percent => BookDurationTicks <= 0 ? 0 : Math.Clamp(100.0 * BookPositionTicks / BookDurationTicks, 0, 100);
}
