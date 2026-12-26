using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>What new-in-series.json holds: per series someone has started, what Audible had listed, and what is new.</summary>
public sealed class NewInSeriesData
{
    /// <summary>Gets or sets the watched series by <see cref="NewInSeries.KeyOf"/>.</summary>
    public Dictionary<string, SeriesWatch> Series { get; set; } = new();
}

public sealed class SeriesWatch
{
    public string Series { get; set; } = string.Empty;

    public string? Author { get; set; }

    /// <summary>Gets or sets the places in the series (<see cref="SeriesEntry.NumberKey"/>) seen released: never new again.</summary>
    public List<string> Released { get; set; } = new();

    /// <summary>
    /// Gets or sets the ASIN of the Audible series <see cref="Released"/> was read from: another series' places say nothing
    /// of this one's. Null: recorded before it was kept.
    /// </summary>
    public string? AudibleSeries { get; set; }

    /// <summary>Gets or sets the books found new, shown for <see cref="NewInSeries.Shown"/>.</summary>
    public List<NewBook> New { get; set; } = new();
}

public sealed class NewBook
{
    public string Asin { get; set; } = string.Empty;

    public string Sequence { get; set; } = string.Empty;

    public decimal? Number { get; set; }

    public string Title { get; set; } = string.Empty;

    public int? Year { get; set; }

    public string? CoverUrl { get; set; }

    public DateTime FoundUtc { get; set; }

    /// <summary>Whether it is still shown as new (found less than <see cref="NewInSeries.Shown"/> ago).</summary>
    public bool ShownAt(DateTime nowUtc) => nowUtc - FoundUtc <= NewInSeries.Shown;

    public static NewBook From(SeriesEntry e, DateTime foundUtc) =>
        new() { Asin = e.Asin, Sequence = e.Sequence, Number = e.Number, Title = e.Title, Year = e.Year, CoverUrl = e.CoverUrl, FoundUtc = foundUtc };

    /// <summary>This book in a listing, by its ASIN, else (another edition) by its title as written; null: not listed.</summary>
    public SeriesEntry? In(List<SeriesEntry> listing) =>
        listing.Find(e => string.Equals(Asin, e.Asin, StringComparison.OrdinalIgnoreCase)) ?? listing.Find(e => string.Equals(Title, e.Title, StringComparison.OrdinalIgnoreCase));

    public SeriesEntry ToEntry() => new(Asin, Sequence, Number, Title, Year, false, CoverUrl);
}
