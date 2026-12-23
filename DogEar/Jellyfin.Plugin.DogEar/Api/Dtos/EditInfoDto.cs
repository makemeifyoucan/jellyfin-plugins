using System;

namespace Jellyfin.Plugin.DogEar.Api;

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
