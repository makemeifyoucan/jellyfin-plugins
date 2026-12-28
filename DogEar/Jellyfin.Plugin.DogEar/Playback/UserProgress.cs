using System;
using System.Collections.Generic;
using System.Text.Json.Serialization;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// Per-user state: one user's entry in progress.json (<see cref="ProgressStore"/>).
/// </summary>
public sealed class UserProgress
{
    public Dictionary<Guid, TrackedPosition> Items { get; set; } = new();

    /// <summary>Gets or sets bookmarks keyed by book id.</summary>
    public Dictionary<Guid, List<Bookmark>> Bookmarks { get; set; } = new();

    /// <summary>Gets or sets speed and voice boost, keyed by book id.</summary>
    public Dictionary<Guid, BookSettings> Settings { get; set; } = new();

    /// <summary>Gets or sets the speed of books the user hasn't set one for: the last speed they picked.</summary>
    public double? DefaultSpeed { get; set; }

    /// <summary>Gets or sets the sleep timer the user picked last: minutes, or "chapter" (the end of the chapter).</summary>
    public string? SleepTimer { get; set; }

    /// <summary>Gets or sets the hour from which starting a book also starts <see cref="SleepTimer"/> (until 6:00; null: off).</summary>
    public int? BedtimeHour { get; set; }
}

/// <summary>
/// Exact per-file position for one user. Jellyfin itself drops positions in the first and last few minutes of an
/// audiobook (MinAudiobookResume / MaxAudiobookResume), which loses your place in short chapter files.
/// </summary>
public sealed class TrackedPosition : FileBound
{
    public long P { get; set; }

    public bool F { get; set; }

    public DateTime T { get; set; }

    /// <summary>Gets or sets what last changed the place; null for one saved by 0.12.0.0 or earlier, and not changed since.</summary>
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public PlaceChange? C { get; set; }

    public TrackedPosition Copy() => (TrackedPosition)MemberwiseClone();
}

/// <summary>
/// What last changed a place: D (the device's id as <see cref="KeptId"/> keeps it: it outlives the device's session, which
/// ends as its connection drops) and A (when) of the last play that did, with G, that device's page when the play named one
/// (PlaybackMonitor.PageOf), all three kept when the place is changed by hand after; and H, when it was last changed by hand.
/// </summary>
public sealed record PlaceChange
{
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public string? D { get; init; }

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public DateTime A { get; init; }

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public string? G { get; init; }

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public DateTime H { get; init; }

    /// <summary>Whether the play was the device's, in that page of it: another page's only when both name theirs.</summary>
    public bool PlayedBy(string? device, string? page) => D == device && (page is null || G is null || G == page);
}

/// <summary>
/// A user-made bookmark inside a book, tied to the file it points into.
/// </summary>
public sealed class Bookmark : FileBound
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");

    public int FileIndex { get; set; }

    public long PositionTicks { get; set; }

    public string Note { get; set; } = string.Empty;

    public DateTime CreatedUtc { get; set; } = DateTime.UtcNow;

    public Bookmark Copy() => (Bookmark)MemberwiseClone();
}

/// <summary>
/// How a user plays one book, the same on every device: its speed and voice boost. Tied to the book's first file.
/// </summary>
public sealed class BookSettings : FileBound
{
    public double? Speed { get; set; }

    public bool? Boost { get; set; }

    public BookSettings Copy() => (BookSettings)MemberwiseClone();
}
