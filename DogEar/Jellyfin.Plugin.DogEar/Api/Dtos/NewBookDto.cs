using System;

namespace Jellyfin.Plugin.DogEar.Api;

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
