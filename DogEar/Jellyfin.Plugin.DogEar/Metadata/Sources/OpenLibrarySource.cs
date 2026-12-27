using System;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Open Library (no key; identifies itself with a User-Agent as their policy asks).
/// </summary>
public sealed class OpenLibrarySource : SourceBase
{
    private const string Fields = "key,title,subtitle,author_name,first_publish_year,cover_i,isbn,subject,publisher";
    private const string WorksPath = "/works/";

    // A work merged more than once is followed from one to the next.
    private const int MaxRedirects = 3;

    public OpenLibrarySource(IHttpClientFactory http, ILogger<OpenLibrarySource> logger)
        : base(http, logger)
    {
    }

    public override string Name => "OpenLibrary";

    public override bool KeepsToAuthor => true;

    public override async Task<IReadOnlyList<BookCandidate>> SearchAsync(string title, string? author, CancellationToken ct)
    {
        var url = $"https://openlibrary.org/search.json?limit=8&fields={Fields}&title=" + Q(title)
            + (string.IsNullOrWhiteSpace(author) ? string.Empty : "&author=" + Q(author));
        using var doc = await GetJsonAsync(url, ct).ConfigureAwait(false);
        return doc is null ? Array.Empty<BookCandidate>() : doc.RootElement.Arr("docs").Select(FromSearch).OfType<BookCandidate>().ToList();
    }

    /// <summary>
    /// The work's record, completed from the search index: the record itself has no authors, publisher or ISBN, and a
    /// match chosen in Identify or stored on a book is read back from here. A work merged into another is answered as that
    /// one, with its id; a deleted one as no record.
    /// </summary>
    public override Task<BookCandidate?> GetAsync(string id, CancellationToken ct) => GetAsync(id, MaxRedirects, ct);

    private async Task<BookCandidate?> GetAsync(string id, int redirectsLeft, CancellationToken ct)
    {
        var indexing = IndexedAsync(id, ct);
        using var doc = await GetJsonAsync($"https://openlibrary.org/works/{Q(id)}.json", ct).ConfigureAwait(false);
        var indexed = await indexing.ConfigureAwait(false);
        if (doc is null)
        {
            return null;
        }

        // Open Library answers these 200, as records with nothing of the book in them.
        var r = doc.RootElement;
        switch (r.Obj("type")?.Str("key"))
        {
            case "/type/redirect":
                return redirectsLeft > 0 && r.Str("location") is { } to && to.StartsWith(WorksPath, StringComparison.Ordinal)
                    ? await GetAsync(to[WorksPath.Length..], redirectsLeft - 1, ct).ConfigureAwait(false)
                    : null;
            case "/type/delete":
                return null;
        }

        string? description = null;
        if (r.TryGetProperty("description", out var d))
        {
            description = d.Text() ?? d.Str("value");
        }

        var cover = r.Arr("covers").Select(c => c.ValueKind == JsonValueKind.Number && c.TryGetInt64(out var v) ? v : 0).FirstOrDefault(v => v > 0);
        var work = new BookCandidate
        {
            Source = Name,
            Id = id,
            Title = r.Str("title") ?? string.Empty,
            Subtitle = r.Str("subtitle"),
            Description = string.IsNullOrWhiteSpace(description) ? null : description,
            Year = Json.YearOf(r.Str("first_publish_date")),
            Genres = r.Strings("subjects").Take(5).ToList(),
            CoverUrl = CoverUrl(cover)
        };

        return indexed is null ? work : work.FillFrom(indexed);
    }

    // The work in the search index. Not answering costs the match only what the record itself lacks.
    private async Task<BookCandidate?> IndexedAsync(string id, CancellationToken ct)
    {
        try
        {
            using var search = await GetJsonAsync($"https://openlibrary.org/search.json?limit=1&fields={Fields}&q=key:" + Q($"\"/works/{id}\""), ct).ConfigureAwait(false);
            return search?.RootElement.Arr("docs").Select(FromSearch).FirstOrDefault(c => c?.Id == id);
        }
        catch (SourceUnavailableException ex)
        {
            Logger.LogDebug(ex, "Open Library's search index couldn't be asked for {Id}", id);
            return null;
        }
    }

    private BookCandidate? FromSearch(JsonElement d)
    {
        var key = d.Str("key");
        var t = d.Str("title");
        if (key is null || t is null)
        {
            return null;
        }

        var cover = d.Int("cover_i");
        var isbns = d.Strings("isbn").ToList();
        return new BookCandidate
        {
            Source = Name,
            Id = key.Replace(WorksPath, string.Empty, StringComparison.Ordinal),
            Title = t,
            Subtitle = d.Str("subtitle"),
            Authors = d.Strings("author_name").ToList(),
            Year = d.Int("first_publish_year"),
            Isbn = isbns.FirstOrDefault(i => i.Length == 13) ?? isbns.FirstOrDefault(),
            Publisher = d.Strings("publisher").FirstOrDefault(),
            Genres = d.Strings("subject").Take(5).ToList(),
            CoverUrl = CoverUrl(cover)
        };
    }

    private static string? CoverUrl(long? id) => id > 0 ? $"https://covers.openlibrary.org/b/id/{id}-L.jpg" : null;
}
