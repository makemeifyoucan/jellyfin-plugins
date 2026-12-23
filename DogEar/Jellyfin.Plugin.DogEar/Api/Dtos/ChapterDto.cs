using System;

namespace Jellyfin.Plugin.DogEar.Api;

public sealed class ChapterDto
{
    public int Index { get; set; }

    public string Title { get; set; } = string.Empty;

    public int FileIndex { get; set; }

    public Guid ItemId { get; set; }

    /// <summary>Gets or sets the start inside its file.</summary>
    public long StartTicks { get; set; }

    /// <summary>Gets or sets the start from the beginning of the book.</summary>
    public long BookStartTicks { get; set; }

    public long DurationTicks { get; set; }

    /// <summary>Gets or sets a value indicating whether this is an opening or end credits chapter.</summary>
    public bool IsCredits { get; set; }
}
