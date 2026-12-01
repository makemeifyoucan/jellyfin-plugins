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
/// Apple's iTunes Search API (no key).
/// </summary>
public sealed partial class ITunesSource : SourceBase
{
    public ITunesSource(IHttpClientFactory http, ILogger<ITunesSource> logger)
        : base(http, logger)
    {
    }

    public override string Name => "iTunes";

    [GeneratedRegex(@"\s*\((un)?abridged\)\s*$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex AbridgedRegex();

    private static string Country => Regions.ITunesCountry;

    public override async Task<IReadOnlyList<BookCandidate>> SearchAsync(string title, string? author, CancellationToken ct)
    {
        var term = string.IsNullOrWhiteSpace(author) ? title : title + " " + author;
        using var doc = await GetJsonAsync($"https://itunes.apple.com/search?media=audiobook&entity=audiobook&limit=10&country={Country}&term={Q(term)}", ct).ConfigureAwait(false);
        return doc is null ? Array.Empty<BookCandidate>() : doc.RootElement.Arr("results").Select(Parse).OfType<BookCandidate>().ToList();
    }

    public override async Task<BookCandidate?> GetAsync(string id, CancellationToken ct)
    {
        using var doc = await GetJsonAsync($"https://itunes.apple.com/lookup?id={Q(id)}&entity=audiobook&country={Country}", ct).ConfigureAwait(false);
        return doc is null ? null : doc.RootElement.Arr("results").Select(Parse).OfType<BookCandidate>().FirstOrDefault();
    }

    private BookCandidate? Parse(JsonElement r)
    {
        var id = r.Str("collectionId");
        var title = r.Str("collectionName");
        if (id is null || title is null)
        {
            return null;
        }

        var art = r.Str("artworkUrl100") ?? r.Str("artworkUrl60");
        return new BookCandidate
        {
            Source = Name,
            Id = id,
            Title = AbridgedRegex().Replace(title, string.Empty),
            Authors = (r.Str("artistName") ?? string.Empty).Split(new[] { " & ", ", " }, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).ToList(),
            Description = TextMatch.HtmlToText(r.Str("description")),
            ReleaseDate = Json.DateOf(r.Str("releaseDate")),
            Year = Json.YearOf(r.Str("releaseDate")),
            Genres = r.Str("primaryGenreName") is { } g ? new List<string> { g } : new List<string>(),
            CoverUrl = art?.Replace("100x100bb", "1000x1000bb", StringComparison.Ordinal).Replace("60x60bb", "1000x1000bb", StringComparison.Ordinal)
        };
    }
}
