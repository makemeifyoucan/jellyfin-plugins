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
    // A series listing changes when a new book is announced, so a day-old copy is fine; the books you own are
    // compared fresh on every request. Each listing costs Audible at least three calls.
    private static readonly TimeSpan ListingLifetime = TimeSpan.FromHours(12);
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
        var asins = owned.Select(b => b.Representative.GetProviderId(ProviderKeys.Audible)).Where(a => !string.IsNullOrEmpty(a)).Select(a => a!.ToUpperInvariant()).ToHashSet();
        if (asins.Count == 0)
        {
            return new List<MissingBookDto>();
        }

        // Any owned book leads to the same listing; the smallest ASIN keeps the cache key stable.
        var asin = asins.Min(StringComparer.Ordinal)!;
        var cacheKey = Regions.Code + "|" + asin + "|" + series;
        IReadOnlyList<SeriesEntry> entries;
        if (_listings.TryGetValue(cacheKey, out var hit) && DateTime.UtcNow - hit.At < ListingLifetime)
        {
            entries = hit.Entries;
        }
        else
        {
            try
            {
                entries = await _audible.GetSeriesAsync(asin, series, ct).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _logger.LogDebug(ex, "Series lookup failed for {Series}", series);
                return new List<MissingBookDto>();
            }

            if (entries.Count > 0)
            {
                if (_listings.Count > 500)
                {
                    _listings.Clear();
                }

                _listings[cacheKey] = (DateTime.UtcNow, entries);
            }
        }

        var numbers = owned.Where(b => b.SeriesIndex is not null).Select(b => b.SeriesIndex!.Value).ToHashSet();
        var titles = owned.Select(b => TextMatch.Normalise(b.Title)).ToHashSet(StringComparer.Ordinal);
        return entries
            .Where(e => !asins.Contains(e.Asin.ToUpperInvariant())
                        && !(e.Number is { } n && numbers.Contains(n))
                        && !titles.Contains(TextMatch.Normalise(e.Title)))
            .Select(e => new MissingBookDto { Sequence = e.Sequence, Title = e.Title, Asin = e.Asin, Year = e.Year, Upcoming = e.Upcoming })
            .ToList();
    }
}
