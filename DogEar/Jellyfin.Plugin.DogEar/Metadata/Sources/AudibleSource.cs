using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Net.Http;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Audible's public catalog search (no login) plus Audnexus (community mirror of Audible data, no key) for detail.
/// </summary>
public sealed partial class AudibleSource : SourceBase
{
    private const string ProductGroups = "response_groups=contributors,product_desc,media,product_attrs,series,category_ladders&image_sizes=500,1024";

    public AudibleSource(IHttpClientFactory http, ILogger<AudibleSource> logger)
        : base(http, logger)
    {
    }

    public override string Name => "Audible";

    public override bool KeepsToAuthor => true;

    private static string Region => Regions.Code;

    private static string CatalogUrl => $"https://api.audible.{Regions.AudibleDomain}/1.0/catalog/products";

    [GeneratedRegex(@"^(B0[0-9A-Z]{8}|[0-9]{9}[0-9X])$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    public static partial Regex AsinRegex();

    [GeneratedRegex(@"\.\d+|\d+(?:\.\d+)?", RegexOptions.CultureInvariant)]
    private static partial Regex SequenceRegex();

    public override async Task<IReadOnlyList<BookCandidate>> SearchAsync(string title, string? author, CancellationToken ct)
    {
        var results = new List<BookCandidate>();
        if (AsinRegex().IsMatch(title.Trim()))
        {
            var byAsin = await GetAsync(title.Trim().ToUpperInvariant(), ct).ConfigureAwait(false);
            if (byAsin is not null)
            {
                results.Add(byAsin);
            }

            return results;
        }

        var url = CatalogUrl + "?num_results=10&products_sort_by=Relevance&" + ProductGroups
            + "&title=" + Q(title) + (string.IsNullOrWhiteSpace(author) ? string.Empty : "&author=" + Q(author));
        using var doc = await GetJsonAsync(url, ct).ConfigureAwait(false);
        if (doc is null)
        {
            return results;
        }

        foreach (var p in doc.RootElement.Arr("products"))
        {
            if (FromCatalog(p) is { } c)
            {
                results.Add(c);
            }
        }

        return results;
    }

    public override async Task<BookCandidate?> GetAsync(string id, CancellationToken ct)
    {
        SourceUnavailableException? down = null;
        try
        {
            using var doc = await GetJsonAsync($"https://api.audnex.us/books/{Q(id.ToUpperInvariant())}?region={Region}", ct).ConfigureAwait(false);
            if (doc?.RootElement is { } record && record.Str("asin") is { } asin)
            {
                return FromAudnexus(record, asin);
            }
        }
        catch (SourceUnavailableException ex)
        {
            down = ex;
        }

        // Audnexus doesn't know the book, or is down: Audible's own record of it. Never a search, which would come back
        // here for an ASIN (it once did, and looped forever). With Audnexus down, Audible not knowing the book isn't an
        // answer: Audnexus may.
        return await GetFromCatalogAsync(id, ct).ConfigureAwait(false) ?? (down is null ? null : throw down);
    }

    // A book's record as Audnexus returns it.
    private BookCandidate FromAudnexus(JsonElement r, string asin)
    {
        var c = new BookCandidate
        {
            Source = Name,
            Id = asin,
            Asin = asin,
            Title = r.Str("title") ?? string.Empty,
            Subtitle = r.Str("subtitle"),
            Authors = r.Names("authors"),
            Narrators = r.Names("narrators"),
            Publisher = r.Str("publisherName"),
            Description = TextMatch.HtmlToText(r.Str("summary") ?? r.Str("description")),
            ReleaseDate = Json.DateOf(r.Str("releaseDate")),
            Year = Json.YearOf(r.Str("releaseDate")),
            CoverUrl = r.Str("image"),
            Isbn = r.Str("isbn"),
            Language = r.Str("language"),
            DurationMinutes = r.Int("runtimeLengthMin")
        };

        foreach (var g in r.Arr("genres"))
        {
            if (g.Str("type") == "genre" && g.Str("name") is { } name && !c.Genres.Contains(name))
            {
                c.Genres.Add(name);
            }
        }

        if (r.Obj("seriesPrimary") is JsonElement sp)
        {
            c.Series = sp.Str("name");
            c.SeriesIndex = CleanSequence(sp.Str("position"));
        }

        return c;
    }

    /// <summary>
    /// Audible's chapter list for an ASIN (Audnexus). Times in ms.
    /// </summary>
    public async Task<IReadOnlyList<(long StartMs, string Title)>> GetChaptersAsync(string asin, CancellationToken ct)
    {
        var list = new List<(long, string)>();
        using var doc = await GetJsonAsync($"https://api.audnex.us/books/{Q(asin.ToUpperInvariant())}/chapters?region={Region}", ct).ConfigureAwait(false);
        if (doc is null)
        {
            return list;
        }

        foreach (var ch in doc.RootElement.Arr("chapters"))
        {
            if (ch.TryGetProperty("startOffsetMs", out var s) && s.TryGetInt64(out var ms))
            {
                list.Add((ms, ch.Str("title") ?? "Chapter " + (list.Count + 1).ToString(CultureInfo.InvariantCulture)));
            }
        }

        return list;
    }

    private async Task<BookCandidate?> GetFromCatalogAsync(string asin, CancellationToken ct)
    {
        using var doc = await GetJsonAsync($"{CatalogUrl}/{Q(asin.Trim().ToUpperInvariant())}?{ProductGroups}", ct).ConfigureAwait(false);
        return doc?.RootElement.Obj("product") is JsonElement p ? FromCatalog(p) : null;
    }

    // One product as the catalog returns it, in a search or on its own.
    private BookCandidate? FromCatalog(JsonElement p)
    {
        var asin = p.Str("asin");
        var title = p.Str("title");
        if (string.IsNullOrEmpty(asin) || string.IsNullOrEmpty(title))
        {
            return null;
        }

        var c = new BookCandidate
        {
            Source = Name,
            Id = asin,
            Asin = asin,
            Title = title,
            Subtitle = p.Str("subtitle"),
            Authors = p.Names("authors"),
            Narrators = p.Names("narrators"),
            Publisher = p.Str("publisher_name"),
            ReleaseDate = Json.DateOf(p.Str("release_date") ?? p.Str("issue_date")),
            Year = Json.YearOf(p.Str("release_date") ?? p.Str("issue_date")),
            DurationMinutes = p.Int("runtime_length_min"),
            Language = p.Str("language"),
            Description = TextMatch.HtmlToText(p.Str("publisher_summary") ?? p.Str("merchandising_summary"))
        };

        var series = p.Arr("series").FirstOrDefault();
        if (series.ValueKind == JsonValueKind.Object)
        {
            c.Series = series.Str("title");
            c.SeriesIndex = CleanSequence(series.Str("sequence"));
        }

        if (p.Obj("product_images") is JsonElement imgs)
        {
            c.CoverUrl = imgs.Str("1024") ?? imgs.Str("500");
        }

        foreach (var ladder in p.Arr("category_ladders"))
        {
            foreach (var rung in ladder.Arr("ladder"))
            {
                if (rung.Str("name") is { } g && !c.Genres.Contains(g))
                {
                    c.Genres.Add(g);
                }
            }
        }

        return c;
    }

    private static string? CleanSequence(string? seq)
    {
        if (string.IsNullOrWhiteSpace(seq))
        {
            return null;
        }

        var m = SequenceRegex().Match(seq);
        return m.Success ? m.Value : seq;
    }
}
