using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Series listings from Audible's public catalog: the book's series record, its child books, then their titles.
/// A series lists every edition (US, UK, placeholders for unreleased books), so entries are reduced to one per number.
/// </summary>
public sealed partial class AudibleSource
{
    public async Task<IReadOnlyList<SeriesEntry>> GetSeriesAsync(string bookAsin, string? seriesName, CancellationToken ct)
    {
        var catalog = CatalogUrl; // one region's for the whole listing, should the setting change meanwhile
        var seriesAsin = await SeriesAsinAsync(catalog, bookAsin, seriesName, ct).ConfigureAwait(false);
        if (string.IsNullOrEmpty(seriesAsin))
        {
            return Array.Empty<SeriesEntry>();
        }

        // One entry per number: a released edition first, then the first in Audible's order.
        var chosen = (await ChildrenAsync(catalog, seriesAsin, ct).ConfigureAwait(false))
            .GroupBy(c => SeriesEntry.KeyOf(Number(c.Sequence), c.Sequence))
            .Select(g => g.OrderBy(c => c.Placeholder).ThenBy(c => c.Sort).First())
            .ToList();
        if (chosen.Count == 0)
        {
            return Array.Empty<SeriesEntry>();
        }

        if (await TitlesAsync(catalog, chosen.Select(c => c.Asin), ct).ConfigureAwait(false) is not { } titles)
        {
            // No titles: no listing rather than its books as released and titled "Book N", which the news check would
            // take for back catalogue (and SeriesLookup would keep); it asks again next time, as when the call fails.
            return Array.Empty<SeriesEntry>();
        }

        return chosen
            .Select(c =>
            {
                titles.TryGetValue(c.Asin, out var t);
                return new SeriesEntry(c.Asin, c.Sequence, Number(c.Sequence), string.IsNullOrWhiteSpace(t.Title) ? "Book " + c.Sequence : t.Title, t.Year, c.Placeholder || t.Future, t.Cover);
            })
            .OrderBy(e => e.Number ?? decimal.MaxValue)
            .ToList();
    }

    // The series of a book: the one of this name, or else the first it has a number in.
    private async Task<string?> SeriesAsinAsync(string catalog, string bookAsin, string? seriesName, CancellationToken ct)
    {
        using var doc = await GetJsonAsync($"{catalog}/{Q(bookAsin.ToUpperInvariant())}?response_groups=series", ct).ConfigureAwait(false);
        if (doc?.RootElement.Obj("product") is not JsonElement product)
        {
            return null;
        }

        var all = product.Arr("series").ToList();
        var wanted = TextMatch.Normalise(seriesName ?? string.Empty);
        var pick = all.FirstOrDefault(s => wanted.Length > 0 && TextMatch.Normalise(s.Str("title") ?? string.Empty) == wanted);
        if (pick.ValueKind != JsonValueKind.Object)
        {
            pick = all.FirstOrDefault(s => !string.IsNullOrEmpty(s.Str("sequence")));
        }

        return pick.ValueKind == JsonValueKind.Object ? pick.Str("asin") : null;
    }

    private async Task<List<(string Asin, string Sequence, int Sort, bool Placeholder)>> ChildrenAsync(string catalog, string seriesAsin, CancellationToken ct)
    {
        var children = new List<(string Asin, string Sequence, int Sort, bool Placeholder)>();
        using var doc = await GetJsonAsync($"{catalog}/{Q(seriesAsin)}?response_groups=relationships", ct).ConfigureAwait(false);
        if (doc?.RootElement.Obj("product") is not JsonElement product)
        {
            return children;
        }

        foreach (var r in product.Arr("relationships"))
        {
            if (r.Str("relationship_to_product") != "child" || r.Str("relationship_type") != "series" || r.Str("asin") is not { } asin)
            {
                continue;
            }

            var sequence = (r.Str("sequence") ?? string.Empty).Trim();
            if (sequence.Length == 0)
            {
                continue; // box sets and omnibus editions carry no number
            }

            _ = int.TryParse(r.Str("sort"), NumberStyles.Integer, CultureInfo.InvariantCulture, out var sort);
            children.Add((asin, sequence, sort, (r.Str("sku") ?? string.Empty).StartsWith("PL_", StringComparison.OrdinalIgnoreCase)));
        }

        return children;
    }

    // The titles, years and covers of these books, 40 to a request; null when one of the requests gave none.
    private async Task<Dictionary<string, (string Title, int? Year, bool Future, string? Cover)>?> TitlesAsync(string catalog, IEnumerable<string> asins, CancellationToken ct)
    {
        var titles = new Dictionary<string, (string Title, int? Year, bool Future, string? Cover)>(StringComparer.OrdinalIgnoreCase);
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        foreach (var batch in asins.Chunk(40))
        {
            using var doc = await GetJsonAsync($"{catalog}?asins={string.Join(',', batch.Select(Q))}&response_groups=product_attrs,media&image_sizes=500", ct).ConfigureAwait(false);
            if (doc is null)
            {
                return null;
            }

            foreach (var p in doc.RootElement.Arr("products"))
            {
                if (p.Str("asin") is { } a)
                {
                    var date = p.Str("release_date") ?? p.Str("publication_datetime");
                    var year = Json.YearOf(date);
                    // Released on the day, not the year: a book due in March isn't out on New Year's Day.
                    var future = Json.DateOf(date) is { } day ? DateOnly.FromDateTime(day) > today : year > today.Year;
                    titles[a] = (p.Str("title") ?? string.Empty, year, future, p.Obj("product_images") is JsonElement imgs ? imgs.Str("500") : null);
                }
            }
        }

        return titles;
    }

    /// <summary>The place's number ("Book 2" is 2), or null when the sequence isn't one number: a box set's "1-3" keeps its
    /// own place instead of taking book 1's.</summary>
    public static decimal? Number(string? sequence)
    {
        var numbers = SequenceRegex().Matches(sequence ?? string.Empty);
        return numbers.Count == 1 && decimal.TryParse(numbers[0].Value, NumberStyles.Number, CultureInfo.InvariantCulture, out var n) ? n : null;
    }
}
