using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// One book of an Audible series.
/// </summary>
public sealed record SeriesEntry(string Asin, string Sequence, decimal? Number, string Title, int? Year, bool Upcoming);

/// <summary>
/// Series listings from Audible's public catalog: the book's series record, its child books, then their titles.
/// A series lists every edition (US, UK, placeholders for unreleased books), so entries are reduced to one per number.
/// </summary>
public sealed partial class AudibleSource
{
    public async Task<IReadOnlyList<SeriesEntry>> GetSeriesAsync(string bookAsin, string? seriesName, CancellationToken ct)
    {
        var host = CatalogUrl;
        string? seriesAsin = null;
        using (var doc = await GetJsonAsync($"{host}/{Q(bookAsin.ToUpperInvariant())}?response_groups=series", ct).ConfigureAwait(false))
        {
            if (doc?.RootElement.Obj("product") is not JsonElement product)
            {
                return Array.Empty<SeriesEntry>();
            }

            var all = product.Arr("series").ToList();
            var wanted = TextMatch.Normalise(seriesName ?? string.Empty);
            var pick = all.FirstOrDefault(s => wanted.Length > 0 && TextMatch.Normalise(s.Str("title") ?? string.Empty) == wanted);
            if (pick.ValueKind != JsonValueKind.Object)
            {
                pick = all.FirstOrDefault(s => !string.IsNullOrEmpty(s.Str("sequence")));
            }

            seriesAsin = pick.ValueKind == JsonValueKind.Object ? pick.Str("asin") : null;
        }

        if (string.IsNullOrEmpty(seriesAsin))
        {
            return Array.Empty<SeriesEntry>();
        }

        var children = new List<(string Asin, string Sequence, int Sort, bool Placeholder)>();
        using (var doc = await GetJsonAsync($"{host}/{Q(seriesAsin)}?response_groups=relationships", ct).ConfigureAwait(false))
        {
            if (doc?.RootElement.Obj("product") is not JsonElement product)
            {
                return Array.Empty<SeriesEntry>();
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
        }

        // One entry per number: a released edition first, then the first in Audible's order.
        var chosen = children
            .GroupBy(c => Number(c.Sequence)?.ToString(CultureInfo.InvariantCulture) ?? c.Sequence)
            .Select(g => g.OrderBy(c => c.Placeholder).ThenBy(c => c.Sort).First())
            .ToList();
        if (chosen.Count == 0)
        {
            return Array.Empty<SeriesEntry>();
        }

        var titles = new Dictionary<string, (string Title, int? Year)>(StringComparer.OrdinalIgnoreCase);
        foreach (var batch in chosen.Select(c => c.Asin).Chunk(40))
        {
            using var doc = await GetJsonAsync($"{host}?asins={string.Join(',', batch.Select(Q))}&response_groups=product_attrs", ct).ConfigureAwait(false);
            foreach (var p in doc?.RootElement.Arr("products") ?? Enumerable.Empty<JsonElement>())
            {
                if (p.Str("asin") is { } a)
                {
                    var date = p.Str("release_date") ?? p.Str("publication_datetime");
                    int? year = date is { Length: >= 4 } && int.TryParse(date.AsSpan(0, 4), NumberStyles.Integer, CultureInfo.InvariantCulture, out var y) ? y : null;
                    titles[a] = (p.Str("title") ?? string.Empty, year);
                }
            }
        }

        return chosen
            .Select(c =>
            {
                titles.TryGetValue(c.Asin, out var t);
                var upcoming = c.Placeholder || (t.Year is int yr && yr > DateTime.UtcNow.Year);
                return new SeriesEntry(c.Asin, c.Sequence, Number(c.Sequence), string.IsNullOrWhiteSpace(t.Title) ? "Book " + c.Sequence : t.Title, t.Year, upcoming);
            })
            .OrderBy(e => e.Number ?? decimal.MaxValue)
            .ToList();
    }

    public static decimal? Number(string? sequence) =>
        decimal.TryParse(CleanSequence(sequence), NumberStyles.Number, CultureInfo.InvariantCulture, out var n) ? n : null;
}
