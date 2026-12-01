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
/// Google Books volumes API. Works without a key for low request volumes.
/// </summary>
public sealed class GoogleBooksSource : SourceBase
{
    public GoogleBooksSource(IHttpClientFactory http, ILogger<GoogleBooksSource> logger)
        : base(http, logger)
    {
    }

    public override string Name => "GoogleBooks";

    public override async Task<IReadOnlyList<BookCandidate>> SearchAsync(string title, string? author, CancellationToken ct)
    {
        var q = "intitle:" + title + (string.IsNullOrWhiteSpace(author) ? string.Empty : " inauthor:" + author);
        using var doc = await GetJsonAsync("https://www.googleapis.com/books/v1/volumes?maxResults=8&printType=books&q=" + Q(q), ct).ConfigureAwait(false);
        return doc is null ? Array.Empty<BookCandidate>() : doc.RootElement.Arr("items").Select(Parse).OfType<BookCandidate>().ToList();
    }

    public override async Task<BookCandidate?> GetAsync(string id, CancellationToken ct)
    {
        using var doc = await GetJsonAsync("https://www.googleapis.com/books/v1/volumes/" + Q(id), ct).ConfigureAwait(false);
        return doc is null ? null : Parse(doc.RootElement);
    }

    private BookCandidate? Parse(JsonElement item)
    {
        var id = item.Str("id");
        if (id is null || item.Obj("volumeInfo") is not JsonElement v || v.Str("title") is not { } title)
        {
            return null;
        }

        string? isbn = null;
        foreach (var ident in v.Arr("industryIdentifiers"))
        {
            if (ident.Str("type") == "ISBN_13" || (isbn is null && ident.Str("type") == "ISBN_10"))
            {
                isbn = ident.Str("identifier");
            }
        }

        string? cover = null;
        if (v.Obj("imageLinks") is JsonElement links)
        {
            cover = links.Str("extraLarge") ?? links.Str("large") ?? links.Str("medium") ?? links.Str("thumbnail") ?? links.Str("smallThumbnail");
            cover = cover?.Replace("http://", "https://", StringComparison.Ordinal).Replace("&edge=curl", string.Empty, StringComparison.Ordinal);
        }

        return new BookCandidate
        {
            Source = Name,
            Id = id,
            Title = title,
            Subtitle = v.Str("subtitle"),
            Authors = v.Strings("authors").ToList(),
            Publisher = v.Str("publisher"),
            Description = TextMatch.HtmlToText(v.Str("description")),
            ReleaseDate = Json.DateOf(v.Str("publishedDate")),
            Year = Json.YearOf(v.Str("publishedDate")),
            Genres = v.Strings("categories").ToList(),
            Isbn = isbn,
            Language = v.Str("language"),
            CoverUrl = cover
        };
    }
}
