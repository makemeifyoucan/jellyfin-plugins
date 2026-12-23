namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Where a book sits in the library, derived purely from the folder layout:
/// <c>/Audiobooks/Author/Series/Book/files</c> or <c>/Audiobooks/Author/Book/files</c>.
/// </summary>
public sealed class BookLocation
{
    /// <summary>Gets or sets the folder that holds the whole book, or null when the file itself is the book.</summary>
    public string? BookFolderPath { get; set; }

    /// <summary>Gets or sets the stable key that groups files into one book.</summary>
    public string Key { get; set; } = string.Empty;

    public string? Author { get; set; }

    public string? Series { get; set; }

    public string Title { get; set; } = string.Empty;

    /// <summary>Gets or sets the position of the book inside its series (supports 1.5 etc).</summary>
    public decimal? SeriesIndex { get; set; }

    public int? Year { get; set; }
}
