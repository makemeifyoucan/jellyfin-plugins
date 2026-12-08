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
    /// Gets or sets a value indicating whether <see cref="Released"/> keys a box set by its range ("1-3"). Recorded before
    /// that, a box set was keyed by its first number, so on the next check its range key is the back catalogue, not news.
    /// </summary>
    public bool RangesKeyed { get; set; }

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

    public SeriesEntry ToEntry() => new(Asin, Sequence, Number, Title, Year, false, CoverUrl);
}
