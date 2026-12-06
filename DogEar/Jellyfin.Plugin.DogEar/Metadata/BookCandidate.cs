using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// A normalised search result from any metadata source.
/// </summary>
public sealed class BookCandidate
{
    public string Source { get; set; } = string.Empty;

    public string Id { get; set; } = string.Empty;

    public string Title { get; set; } = string.Empty;

    public string? Subtitle { get; set; }

    public List<string> Authors { get; set; } = new();

    public List<string> Narrators { get; set; } = new();

    public string? Series { get; set; }

    public string? SeriesIndex { get; set; }

    public string? Description { get; set; }

    public int? Year { get; set; }

    public DateTime? ReleaseDate { get; set; }

    public string? Publisher { get; set; }

    public List<string> Genres { get; set; } = new();

    public string? CoverUrl { get; set; }

    public string? Asin { get; set; }

    public string? Isbn { get; set; }

    public string? Language { get; set; }

    public int? DurationMinutes { get; set; }

    public double Score { get; set; }

    public string MatchId => Source + ":" + Id;

    /// <summary>Fills in what this record lacks from another record of the same book (a fuller or a thinner one).</summary>
    public BookCandidate FillFrom(BookCandidate other)
    {
        Title = string.IsNullOrEmpty(Title) ? other.Title : Title;
        Subtitle ??= other.Subtitle;
        Description ??= other.Description;
        CoverUrl ??= other.CoverUrl;
        Series ??= other.Series;
        SeriesIndex ??= other.SeriesIndex;
        Year ??= other.Year;
        ReleaseDate ??= other.ReleaseDate;
        Publisher ??= other.Publisher;
        Isbn ??= other.Isbn;
        DurationMinutes ??= other.DurationMinutes;
        Authors = Authors.Count == 0 ? other.Authors : Authors;
        Narrators = Narrators.Count == 0 ? other.Narrators : Narrators;
        Genres = Genres.Count == 0 ? other.Genres : Genres;
        return this;
    }
}
