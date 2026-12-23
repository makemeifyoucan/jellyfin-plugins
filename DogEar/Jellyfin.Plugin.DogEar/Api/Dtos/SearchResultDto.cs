using System;

namespace Jellyfin.Plugin.DogEar.Api;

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
