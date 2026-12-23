using System;

namespace Jellyfin.Plugin.DogEar.Api;

public sealed class BookSummaryDto
{
    public Guid Id { get; set; }

    public Guid LibraryId { get; set; }

    public string Title { get; set; } = string.Empty;

    public string? Author { get; set; }

    public string? Series { get; set; }

    public decimal? SeriesIndex { get; set; }

    public int? Year { get; set; }

    public long DurationTicks { get; set; }

    public int FileCount { get; set; }

    /// <summary>Gets or sets the item whose Primary image is the cover.</summary>
    public Guid? ImageItemId { get; set; }

    public string? ImageTag { get; set; }

    public DateTime DateAdded { get; set; }

    /// <summary>Gets or sets a value indicating whether this is the next book of a series on the Continue Listening shelf.</summary>
    public bool NextInSeries { get; set; }

    public string[] Genres { get; set; } = Array.Empty<string>();

    /// <summary>Gets or sets the narrators; only filled when the list was asked for with people=true.</summary>
    public string[]? Narrators { get; set; }

    /// <summary>Gets or sets a value indicating whether the user marked the book a favourite (Jellyfin's own flag on <see cref="Id"/>).</summary>
    public bool IsFavorite { get; set; }

    /// <summary>Gets or sets how many times the user finished the book (the book's page only; 0 elsewhere).</summary>
    public int TimesFinished { get; set; }

    public ProgressDto? Progress { get; set; }
}
