using System.Collections.Generic;

namespace Jellyfin.Plugin.DogEar.Api;

#pragma warning disable CA2227, CA1002 // DTOs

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
