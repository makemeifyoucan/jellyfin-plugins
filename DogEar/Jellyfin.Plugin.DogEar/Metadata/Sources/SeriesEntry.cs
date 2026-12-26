using System.Globalization;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// One book of an Audible series (<paramref name="AudibleSeries"/>: that series' ASIN).
/// </summary>
public sealed record SeriesEntry(string Asin, string Sequence, decimal? Number, string Title, int? Year, bool Upcoming, string? CoverUrl = null, string? AudibleSeries = null)
{
    /// <summary>Gets the key of the entry's place in the series: its number, else its sequence text ("1-3").</summary>
    public string NumberKey => KeyOf(Number, Sequence);

    /// <summary>The key of a place in a series: its number, else its sequence text.</summary>
    internal static string KeyOf(decimal? number, string sequence) => number?.ToString(CultureInfo.InvariantCulture) ?? sequence;
}
