using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Api;
using Jellyfin.Plugin.DogEar.Library;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Books of a series that aren't in the library, from Audible's series listing. Needs one book of the series to be
/// matched to Audible (it has an ASIN); answers are cached by the shared response cache.
/// </summary>
public sealed class SeriesLookup
{
    /// <summary>
    /// Gets or sets how long a series listing is kept. It changes when a new book is announced, so half a day is fine;
    /// the books you own are compared fresh on every request. Each listing costs Audible at least three calls.
    /// </summary>
    public static TimeSpan ListingLifetime { get; set; } = TimeSpan.FromHours(12);
    private readonly ConcurrentDictionary<string, (DateTime At, IReadOnlyList<SeriesEntry> Entries)> _listings = new(StringComparer.OrdinalIgnoreCase);
    private readonly AudibleSource _audible;
    private readonly BookService _books;
    private readonly ILogger<SeriesLookup> _logger;

    public SeriesLookup(AudibleSource audible, BookService books, ILogger<SeriesLookup> logger)
    {
        _audible = audible;
        _books = books;
        _logger = logger;
    }

    public async Task<List<MissingBookDto>> MissingAsync(User user, string series, string? author, CancellationToken ct)
    {
        var owned = _books.GetSeriesBooks(user, series, string.IsNullOrEmpty(author) ? null : author);
        var owns = Owns(owned);
        return (await ListingAsync(owned, series, ct).ConfigureAwait(false))
            .Where(e => !owns(e))
            .Select(e => new MissingBookDto { Sequence = e.Sequence, Title = e.Title, Asin = e.Asin, Year = e.Year, Upcoming = e.Upcoming })
            .ToList();
    }

    /// <summary>
    /// The series' Audible listing, found through any of its books matched to Audible (none: empty). Kept for 12 hours;
    /// Audible not answering gives an empty listing, asked again next time.
    /// </summary>
    public async Task<IReadOnlyList<SeriesEntry>> ListingAsync(IReadOnlyCollection<Book> books, string series, CancellationToken ct)
    {
        // Any matched book leads to the same listing; the smallest ASIN keeps the cache key stable.
        var asin = AsinsOf(books).Min(StringComparer.Ordinal);
        if (asin is null)
        {
            return Array.Empty<SeriesEntry>();
        }

        var cacheKey = Regions.Code + "|" + asin + "|" + series;
        if (_listings.TryGetValue(cacheKey, out var hit) && DateTime.UtcNow - hit.At < ListingLifetime)
        {
            return hit.Entries;
        }

        IReadOnlyList<SeriesEntry> entries;
        try
        {
            entries = await _audible.GetSeriesAsync(asin, series, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogDebug(ex, "Series lookup failed for {Series}", series);
            return Array.Empty<SeriesEntry>();
        }

        if (entries.Count > 0)
        {
            if (_listings.Count > 500)
            {
                _listings.Clear();
            }

            _listings[cacheKey] = (DateTime.UtcNow, entries);
        }

        return entries;
    }

    /// <summary>Whether an entry is one of these books: the same ASIN, number or title.</summary>
    public static Func<SeriesEntry, bool> Owns(IReadOnlyCollection<Book> books)
    {
        var asins = AsinsOf(books);
        var numbers = books.Where(b => b.SeriesIndex is not null).Select(b => b.SeriesIndex!.Value).ToHashSet();
        var titles = books.Select(b => TextMatch.Normalise(b.Title)).ToHashSet(StringComparer.Ordinal);
        return e => asins.Contains(e.Asin.ToUpperInvariant()) || (e.Number is { } n && numbers.Contains(n)) || titles.Contains(TextMatch.Normalise(e.Title));
    }

    private static HashSet<string> AsinsOf(IEnumerable<Book> books) =>
        books.Select(b => b.Representative.GetProviderId(ProviderKeys.Audible)).Where(a => !string.IsNullOrEmpty(a)).Select(a => a!.ToUpperInvariant()).ToHashSet();
}
