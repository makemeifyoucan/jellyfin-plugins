namespace Jellyfin.Plugin.DogEar.Api;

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
