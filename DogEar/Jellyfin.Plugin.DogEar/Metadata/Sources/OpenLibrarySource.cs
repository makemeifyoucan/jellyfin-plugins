using System;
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
/// Open Library (no key; identifies itself with a User-Agent as their policy asks).
/// </summary>
public sealed class OpenLibrarySource : SourceBase
{
    public OpenLibrarySource(IHttpClientFactory http, ILogger<OpenLibrarySource> logger)
        : base(http, logger)
    {
    }

    public override string Name => "OpenLibrary";

    public override async Task<IReadOnlyList<BookCandidate>> SearchAsync(string title, string? author, CancellationToken ct)
    {
        var url = "https://openlibrary.org/search.json?limit=8&fields=key,title,subtitle,author_name,first_publish_year,cover_i,isbn,subject,publisher&title=" + Q(title)
            + (string.IsNullOrWhiteSpace(author) ? string.Empty : "&author=" + Q(author));
        using var doc = await GetJsonAsync(url, ct).ConfigureAwait(false);
        if (doc is null)
        {
            return Array.Empty<BookCandidate>();
        }

        var list = new List<BookCandidate>();
        foreach (var d in doc.RootElement.Arr("docs"))
        {
            var key = d.Str("key");
            var t = d.Str("title");
            if (key is null || t is null)
            {
                continue;
            }

            var cover = d.Int("cover_i");
            list.Add(new BookCandidate
            {
                Source = Name,
                Id = key.Replace("/works/", string.Empty, StringComparison.Ordinal),
                Title = t,
                Subtitle = d.Str("subtitle"),
                Authors = d.Strings("author_name").ToList(),
                Year = d.Int("first_publish_year"),
                Isbn = d.Strings("isbn").FirstOrDefault(i => i.Length == 13) ?? d.Strings("isbn").FirstOrDefault(),
                Publisher = d.Strings("publisher").FirstOrDefault(),
                Genres = d.Strings("subject").Take(5).ToList(),
                CoverUrl = cover is > 0 ? $"https://covers.openlibrary.org/b/id/{cover}-L.jpg" : null
            });
        }

        return list;
    }

    public override async Task<BookCandidate?> GetAsync(string id, CancellationToken ct)
    {
        using var doc = await GetJsonAsync($"https://openlibrary.org/works/{Q(id)}.json", ct).ConfigureAwait(false);
        if (doc is null)
        {
            return null;
        }

        var r = doc.RootElement;
        string? description = null;
        if (r.TryGetProperty("description", out var d))
        {
            description = d.ValueKind == JsonValueKind.String ? d.GetString() : d.Str("value");
        }

        var cover = r.Arr("covers").Select(c => c.ValueKind == JsonValueKind.Number && c.TryGetInt64(out var v) ? v : 0).FirstOrDefault(v => v > 0);
        return new BookCandidate
        {
            Source = Name,
            Id = id,
            Title = r.Str("title") ?? string.Empty,
            Subtitle = r.Str("subtitle"),
            Description = description,
            Year = Json.YearOf(r.Str("first_publish_date")),
            Genres = r.Strings("subjects").Take(5).ToList(),
            CoverUrl = cover > 0 ? $"https://covers.openlibrary.org/b/id/{cover}-L.jpg" : null
        };
    }
}
