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

/// <summary>A user's listening, worked out in their time zone (see <see cref="Playback.ListeningStats"/>).</summary>
public sealed class ListeningStatsDto
{
    public long TodaySeconds { get; set; }

    /// <summary>Gets or sets the last 7 days', today included.</summary>
    public long WeekSeconds { get; set; }

    public long MonthSeconds { get; set; }

    public long YearSeconds { get; set; }

    /// <summary>Gets or sets everything kept (about a year).</summary>
    public long TotalSeconds { get; set; }

    public int CurrentStreakDays { get; set; }

    public int LongestStreakDays { get; set; }

    /// <summary>Gets or sets the last 30 days, oldest first.</summary>
    public List<ListeningDayDto> Days { get; set; } = new();

    /// <summary>Gets or sets the books finished per year, newest year first.</summary>
    public List<FinishedYearDto> FinishedPerYear { get; set; } = new();

    /// <summary>Gets or sets this month's most listened books (still in the library), most first.</summary>
    public List<BookTimeDto> TopBooks { get; set; } = new();
}

public sealed class ListeningDayDto
{
    /// <summary>Gets or sets the day, yyyy-MM-dd.</summary>
    public string Date { get; set; } = string.Empty;

    public long Seconds { get; set; }
}

public sealed class FinishedYearDto
{
    public int Year { get; set; }

    public int Count { get; set; }
}

public sealed class BookTimeDto
{
    public BookSummaryDto Book { get; set; } = new();

    public long Seconds { get; set; }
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
/// (the player then uses <see cref="DefaultSpeed"/>, or anything this device saved before they were kept here).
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

/// <summary>One chapter of an admin's edit: its file, where it starts in the file, and its title.</summary>
public sealed class ChapterEditDto
{
    public int FileIndex { get; set; }

    public long StartTicks { get; set; }

    public string? Title { get; set; }
}

/// <summary>The book's whole chapter list after an edit (see <see cref="Library.BookService.EditChapters"/>).</summary>
public sealed class ChaptersEditRequest
{
    public List<ChapterEditDto> Chapters { get; set; } = new();
}

public sealed class HealthIssueDto
{
    /// <summary>Gets or sets the issue kind: nomatch, nocover, layout, duplicate, gap, unprobed, nochapters.</summary>
    public string Kind { get; set; } = string.Empty;

    public Guid BookId { get; set; }

    public string Title { get; set; } = string.Empty;

    public string? Author { get; set; }

    public string Detail { get; set; } = string.Empty;

    public string? Path { get; set; }
}

public sealed class CombineStatusDto
{
    /// <summary>Gets or sets one of: none, queued, running, verifying, done, failed.</summary>
    public string State { get; set; } = "none";

    public double Percent { get; set; }

    public string? Message { get; set; }

    public string? OutputPath { get; set; }

    /// <summary>Gets or sets why the book can't be combined into one file (null = it can).</summary>
    public string? CannotCombine { get; set; }

    /// <summary>Gets or sets why the book's files can't be combined or converted at all (null = they can).</summary>
    public string? CannotConvert { get; set; }

    public int FileCount { get; set; }

    /// <summary>Gets or sets the codecs of the book's files (aac, mp3, opus, …), each once; empty while a job runs.</summary>
    public string[] Codecs { get; set; } = Array.Empty<string>();

    /// <summary>Gets or sets the number of original files kept aside after an earlier combine (0 = none).</summary>
    public int OriginalFiles { get; set; }

    public long OriginalBytes { get; set; }
}

public sealed class PlayPlanDto
{
    public Guid BookId { get; set; }

    public Guid[] ItemIds { get; set; } = Array.Empty<Guid>();

    public int StartIndex { get; set; }

    public long StartPositionTicks { get; set; }

    /// <summary>Gets or sets a value indicating whether the server already sent the play command to the caller's session.</summary>
    public bool Sent { get; set; }

    public string? Error { get; set; }
}

public sealed class DiagnosticsRequest
{
    public string? Reason { get; set; }

    public string? UserAgent { get; set; }

    public string[]? Events { get; set; }
}

public sealed class NowPlayingDto
{
    public bool IsPlaying { get; set; }

    public Guid? ItemId { get; set; }

    public long PositionTicks { get; set; }

    public bool IsPaused { get; set; }

    public Guid? BookId { get; set; }

    public int FileIndex { get; set; }
}

public sealed class ClientConfigDto
{
    public int SkipBackSeconds { get; set; }

    public int SkipForwardSeconds { get; set; }

    public int ResumeRewindSeconds { get; set; }

    public int PreviousChapterThresholdSeconds { get; set; }

    public bool ShowHomeShelf { get; set; }

    public bool ShowDetailButtons { get; set; }

    public bool AlwaysShowNativeStopButton { get; set; }

    public int HomeShelfLimit { get; set; }

    /// <summary>Gets or sets the card size relative to Jellyfin's own (1 = the same).</summary>
    public double CardScale { get; set; } = 1;

    /// <summary>Gets or sets the text size relative to Jellyfin's own (1 = the same).</summary>
    public double TextScale { get; set; } = 1;

    /// <summary>Gets or sets the name of the audiobook library, when there is exactly one (for "Recently Added in …").</summary>
    public string? LibraryName { get; set; }

    public bool ShowRecentlyAddedShelf { get; set; }

    public bool ShowListenAgainShelf { get; set; }

    public bool ShowNewInSeriesShelf { get; set; }

    public bool SmartRewind { get; set; }

    public bool SkipCredits { get; set; }

    public bool AutoPlayNextInSeries { get; set; }

    public int AutoPlayCountdownSeconds { get; set; }

    public bool EnableVoiceBoost { get; set; }

    public bool NowPlayingBarChapters { get; set; }

    public bool HideNativeContinueListening { get; set; }

    public bool OpenLibrariesInBrowser { get; set; }

    public Guid[] LibraryIds { get; set; } = Array.Empty<Guid>();

    public bool IsAdmin { get; set; }

    public string Version { get; set; } = string.Empty;
}

public sealed class ControlRequest
{
    /// <summary>Gets or sets one of: Seek, Stop, Pause, Unpause, PlayPause, NextTrack, PreviousTrack.</summary>
    public string Command { get; set; } = string.Empty;

    public long? PositionTicks { get; set; }
}

/// <summary>Changes to a book's settings; what is left out (null) stays as it is.</summary>
public sealed class BookSettingsRequest
{
    public double? Speed { get; set; }

    public double? DefaultSpeed { get; set; }

    public bool? Boost { get; set; }

    /// <summary>Gets or sets the sleep timer picked (the user's, for every book): minutes, or "chapter".</summary>
    public string? SleepTimer { get; set; }

    /// <summary>Gets or sets the bedtime hour (0 to 23), or -1 to turn bedtime off.</summary>
    public int? BedtimeHour { get; set; }
}

public sealed class BookmarkRequest
{
    public int FileIndex { get; set; }

    public long PositionTicks { get; set; }

    public string? Note { get; set; }
}

public sealed class MatchRequest
{
    public string Source { get; set; } = string.Empty;

    public string Id { get; set; } = string.Empty;
}

public sealed class SearchResultDto
{
    public string Source { get; set; } = string.Empty;

    public string Id { get; set; } = string.Empty;

    public string Title { get; set; } = string.Empty;

    public string? Subtitle { get; set; }

    public string[] Authors { get; set; } = Array.Empty<string>();

    public string[] Narrators { get; set; } = Array.Empty<string>();

    public string? Series { get; set; }

    public string? SeriesIndex { get; set; }

    public int? Year { get; set; }

    public string? CoverUrl { get; set; }

    public int? DurationMinutes { get; set; }

    public double Score { get; set; }
}

public sealed class EditInfoDto
{
    public Guid ItemId { get; set; }

    public string Title { get; set; } = string.Empty;

    public string FolderTitle { get; set; } = string.Empty;

    public string? Author { get; set; }

    public string? Series { get; set; }

    public decimal? SeriesIndex { get; set; }

    public int? Year { get; set; }

    public string? Overview { get; set; }

    public string[] Genres { get; set; } = Array.Empty<string>();

    public string[] Narrators { get; set; } = Array.Empty<string>();

    public string? Publisher { get; set; }

    public string? Asin { get; set; }

    public bool HasOverrides { get; set; }
}

public sealed class EditRequest
{
    public string? Title { get; set; }

    public string? Author { get; set; }

    /// <summary>Gets or sets the series. Null keeps the folder's series; empty string removes it.</summary>
    public string? Series { get; set; }

    public decimal? SeriesIndex { get; set; }

    public int? Year { get; set; }

    public string? Overview { get; set; }

    public string[]? Genres { get; set; }

    public string[]? Narrators { get; set; }

    public string? Publisher { get; set; }

    public string? Asin { get; set; }
}

public sealed class ImageUrlRequest
{
    public string Url { get; set; } = string.Empty;
}

public sealed class PositionRequest
{
    public long BookPositionTicks { get; set; }
}

public sealed class CombineRequest
{
    /// <summary>Gets or sets a value indicating whether the files become one (the default), or each is converted on its own.</summary>
    public bool OneFile { get; set; } = true;

    /// <summary>Gets or sets the format: aac (the default), opus or mp3.</summary>
    public string? Format { get; set; }
}

public sealed class LocateDto
{
    public Guid LibraryId { get; set; }

    public Guid? BookId { get; set; }

    public string? Author { get; set; }

    public string? Series { get; set; }
}
