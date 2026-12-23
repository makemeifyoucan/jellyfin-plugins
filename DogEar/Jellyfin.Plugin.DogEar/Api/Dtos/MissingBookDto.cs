namespace Jellyfin.Plugin.DogEar.Api;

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
