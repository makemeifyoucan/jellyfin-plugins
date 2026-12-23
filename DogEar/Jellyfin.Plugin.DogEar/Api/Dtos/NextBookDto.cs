using System;

namespace Jellyfin.Plugin.DogEar.Api;

public sealed class NextBookDto
{
    public Guid Id { get; set; }

    public string Title { get; set; } = string.Empty;

    public decimal? SeriesIndex { get; set; }
}
