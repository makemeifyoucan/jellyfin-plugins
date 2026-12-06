using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.DogEar.Api;

#pragma warning disable CA2227, CA1002 // DTOs

public sealed class ProgressDto
{
    public int FileIndex { get; set; }

    public long PositionTicks { get; set; }

    public long BookPositionTicks { get; set; }

    public double Percent { get; set; }

    public bool IsStarted { get; set; }

    public bool IsFinished { get; set; }

    public DateTime? LastActivityUtc { get; set; }

    public int? ChapterIndex { get; set; }
}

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

public sealed class HomeDto
{
    public List<BookSummaryDto> ContinueListening { get; set; } = new();

    public List<BookSummaryDto> RecentlyAdded { get; set; } = new();

    /// <summary>Gets or sets finished books, the most recently finished first (empty unless the row is on).</summary>
    public List<BookSummaryDto> ListenAgain { get; set; } = new();

    /// <summary>Gets or sets new books in the series the user has started, not in the library (see <see cref="Metadata.NewInSeries"/>).</summary>
    public List<NewBookDto> NewInSeries { get; set; } = new();

    /// <summary>The user's Jellyfin home section types in slot order (see <see cref="Library.HomeLayout"/>); null if unknown.</summary>
    public IReadOnlyList<string>? Sections { get; set; }
}

public sealed class FileDto
{
    public int Index { get; set; }

    public Guid ItemId { get; set; }

    public string Name { get; set; } = string.Empty;

    public long RuntimeTicks { get; set; }

    public long BookStartTicks { get; set; }
}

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

public sealed class PersonDto
{
    /// <summary>Gets or sets the person's Jellyfin item, for its page and photo (empty when unknown).</summary>
    public Guid? Id { get; set; }

    public string Name { get; set; } = string.Empty;

    public string Role { get; set; } = string.Empty;

    /// <summary>Gets or sets the photo's cache tag; null when the person has no photo.</summary>
    public string? ImageTag { get; set; }
}

public sealed class BookmarkDto
{
    public string Id { get; set; } = string.Empty;

    public int FileIndex { get; set; }

    public long PositionTicks { get; set; }

    public long BookPositionTicks { get; set; }

    public string Note { get; set; } = string.Empty;

    public DateTime CreatedUtc { get; set; }
}

public sealed class BookDetailDto
{
    public BookSummaryDto Book { get; set; } = new();

    public string? Overview { get; set; }

    public string[] Genres { get; set; } = Array.Empty<string>();

    public List<PersonDto> People { get; set; } = new();

    public List<FileDto> Files { get; set; } = new();

    public List<ChapterDto> Chapters { get; set; } = new();

    public List<BookmarkDto> Bookmarks { get; set; } = new();

    /// <summary>Gets or sets a value indicating whether chapters came from embedded markers rather than one-per-file.</summary>
    public bool HasEmbeddedChapters { get; set; }

    public Dictionary<string, string> ProviderIds { get; set; } = new();

    /// <summary>Gets or sets the next book of the series not yet finished, if any.</summary>
    public NextBookDto? NextBook { get; set; }

    /// <summary>Gets or sets how the user plays this book, on every device.</summary>
    public BookSettingsDto Settings { get; set; } = new();
}

/// <summary>
/// A user's speed and voice boost for a book, kept on the server so every device plays it the same way. Null: not set
/// (the player then uses <see cref="DefaultSpeed"/>).
/// </summary>
public sealed class BookSettingsDto
{
    public double? Speed { get; set; }

    /// <summary>Gets or sets the user's speed for books without their own.</summary>
    public double? DefaultSpeed { get; set; }

    public bool? Boost { get; set; }

    /// <summary>Gets or sets the user's last sleep timer (any book): minutes, or "chapter".</summary>
    public string? SleepTimer { get; set; }

    /// <summary>Gets or sets the hour from which starting a book also starts that timer, until 6:00 (null: off).</summary>
    public int? BedtimeHour { get; set; }
}

public sealed class NextBookDto
{
    public Guid Id { get; set; }

    public string Title { get; set; } = string.Empty;

    public decimal? SeriesIndex { get; set; }
}

public sealed class MissingBookDto
{
    public string Sequence { get; set; } = string.Empty;

    public string Title { get; set; } = string.Empty;

    public string? Asin { get; set; }

    public int? Year { get; set; }

    public bool Upcoming { get; set; }

    /// <summary>Gets or sets a value indicating whether the book came out since the series was first looked at (see <see cref="Metadata.NewInSeries"/>).</summary>
    public bool IsNew { get; set; }
}

/// <summary>A new book of a series the user is listening to, from Audible; not in the library.</summary>
public sealed class NewBookDto
{
    public string Series { get; set; } = string.Empty;

    public string? Author { get; set; }

    public string Sequence { get; set; } = string.Empty;

    public string Title { get; set; } = string.Empty;

    public string Asin { get; set; } = string.Empty;

    public int? Year { get; set; }

    /// <summary>Gets or sets Audible's cover.</summary>
    public string? CoverUrl { get; set; }

    public DateTime FoundUtc { get; set; }
}

public sealed class LocateDto
{
    public Guid LibraryId { get; set; }

    public Guid? BookId { get; set; }

    public string? Author { get; set; }

    public string? Series { get; set; }
}
