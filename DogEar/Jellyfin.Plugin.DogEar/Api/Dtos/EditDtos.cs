using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.DogEar.Api;

#pragma warning disable CA2227, CA1002 // DTOs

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
