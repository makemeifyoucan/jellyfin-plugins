using System;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Library;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Providers;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Plugs the key-free sources into Jellyfin's normal metadata pipeline for AudioBook items, so Refresh Metadata and
/// the Identify dialog work. Enable "DogEar" under the library's AudioBook metadata/image fetchers.
/// </summary>
public sealed class AudioBookProvider : IRemoteMetadataProvider<AudioBook, SongInfo>, IRemoteImageProvider, IHasOrder
{
    private readonly BookMetadataService _metadata;
    private readonly BookIndex _index;
    private readonly IHttpClientFactory _http;
    private readonly ILogger<AudioBookProvider> _logger;

    public AudioBookProvider(BookMetadataService metadata, BookIndex index, IHttpClientFactory http, ILogger<AudioBookProvider> logger)
    {
        _metadata = metadata;
        _index = index;
        _http = http;
        _logger = logger;
    }

    public string Name => Plugin.PluginName;

    public int Order => 0;

    public async Task<IEnumerable<RemoteSearchResult>> GetSearchResults(SongInfo searchInfo, CancellationToken cancellationToken)
    {
        var (title, author) = Describe(searchInfo);
        var ranked = await _metadata.SearchAsync(title, author, cancellationToken).ConfigureAwait(false);
        return ranked.Take(20).Select(c =>
        {
            var r = new RemoteSearchResult
            {
                Name = string.IsNullOrEmpty(c.Subtitle) ? c.Title : c.Title + ": " + c.Subtitle,
                ProductionYear = c.Year,
                PremiereDate = c.ReleaseDate,
                ImageUrl = c.CoverUrl,
                Overview = (c.Authors.Count > 0 ? "By " + string.Join(", ", c.Authors) + ". " : string.Empty)
                    + (c.Narrators.Count > 0 ? "Narrated by " + string.Join(", ", c.Narrators) + ". " : string.Empty)
                    + "[" + c.Source + "]",
                SearchProviderName = Name
            };
            r.SetProviderId(ProviderKeys.Match, c.MatchId);
            if (!string.IsNullOrEmpty(c.Asin))
            {
                r.SetProviderId(ProviderKeys.Audible, c.Asin);
            }

            return r;
        }).ToList();
    }

    public async Task<MetadataResult<AudioBook>> GetMetadata(SongInfo info, CancellationToken cancellationToken)
    {
        var result = new MetadataResult<AudioBook>();
        var (title, author) = Describe(info);
        if (string.IsNullOrWhiteSpace(title))
        {
            return result;
        }

        var c = await _metadata.FindBestAsync(title, author, info.ProviderIds, cancellationToken).ConfigureAwait(false);
        if (c is null)
        {
            return result;
        }

        var item = new AudioBook
        {
            Overview = c.Description,
            Genres = c.Genres.Distinct(StringComparer.OrdinalIgnoreCase).ToArray(),
            ProductionYear = c.Year,
            PremiereDate = c.ReleaseDate,
            Studios = string.IsNullOrWhiteSpace(c.Publisher) ? Array.Empty<string>() : new[] { c.Publisher },
            SeriesName = c.Series
        };

        if (Plugin.Config.UseOnlineTitles && !string.IsNullOrWhiteSpace(c.Title))
        {
            item.Name = c.Title;
        }

        BookMetadataService.SetIds(item, c);
        result.Item = item;
        result.HasMetadata = true;
        foreach (var p in BookMetadataService.BuildPeople(c))
        {
            result.AddPerson(p);
        }

        _logger.LogDebug("Matched '{Title}' to {Match} ({Score:0.00})", title, c.MatchId, c.Score);
        return result;
    }

    public bool Supports(BaseItem item) => item is AudioBook;

    public IEnumerable<ImageType> GetSupportedImages(BaseItem item) => new[] { ImageType.Primary };

    public async Task<IEnumerable<RemoteImageInfo>> GetImages(BaseItem item, CancellationToken cancellationToken)
    {
        var list = new List<RemoteImageInfo>();
        var (title, author) = Describe(item.Path, item.Name, null);
        var ids = item.ProviderIds ?? new Dictionary<string, string>();

        // One search serves both the best match and the alternatives.
        var ranked = await _metadata.SearchAsync(title, author, cancellationToken).ConfigureAwait(false);
        var best = await _metadata.FindBestAsync(title, author, ids, cancellationToken, ranked).ConfigureAwait(false);
        if (best?.CoverUrl is { } url)
        {
            list.Add(new RemoteImageInfo { ProviderName = Name, Url = url, Type = ImageType.Primary });
        }

        // Offer alternatives from the other sources too.
        foreach (var c in ranked.Where(c => c.CoverUrl is not null && c.Score >= 0.6).Take(8))
        {
            if (list.All(x => x.Url != c.CoverUrl))
            {
                list.Add(new RemoteImageInfo { ProviderName = Name + " (" + c.Source + ")", Url = c.CoverUrl!, Type = ImageType.Primary });
            }
        }

        return list;
    }

    public Task<HttpResponseMessage> GetImageResponse(string url, CancellationToken cancellationToken)
    {
        return _http.CreateClient(SourceBase.HttpClientName).GetAsync(new Uri(url), cancellationToken);
    }

    private (string Title, string? Author) Describe(SongInfo info)
    {
        var tagAuthor = info.AlbumArtists?.FirstOrDefault() ?? info.Artists?.FirstOrDefault();
        return Describe(info.Path, info.Name, tagAuthor);
    }

    private (string Title, string? Author) Describe(string? path, string? name, string? tagAuthor)
    {
        if (!string.IsNullOrEmpty(path) && _index.RootOf(path) is { } root)
        {
            var loc = BookPathParser.Parse(root, path);
            return (loc.Title, loc.Author ?? tagAuthor);
        }

        BookPathParser.ParseTitle(name ?? string.Empty, null, out var t, out _, out _);
        return (t, tagAuthor);
    }
}

/// <summary>
/// Shows the Audible ASIN in the item's metadata editor.
/// </summary>
public sealed class AudibleExternalId : IExternalId
{
    private readonly BookIndex _index;

    public AudibleExternalId(BookIndex index)
    {
        _index = index;
    }

    public string ProviderName => "Audible";

    public string Key => ProviderKeys.Audible;

    public ExternalIdMediaType? Type => ExternalIdMediaType.Book;

    // Audiobooks, and the plain folders of the plugin's audiobook libraries (multi-file books): not TV series, seasons,
    // albums or collections, which are folders too.
    public bool Supports(IHasProviderIds item) =>
        item is AudioBook || (item is BaseItem b && b.GetType() == typeof(Folder) && _index.IsManagedPath(b.Path));
}

/// <summary>
/// Adds an Audible link to matched items.
/// </summary>
public sealed class AudibleExternalUrlProvider : IExternalUrlProvider
{
    public string Name => "Audible";

    public IEnumerable<string> GetExternalUrls(BaseItem item)
    {
        if (item.TryGetProviderId(ProviderKeys.Audible, out var asin) && !string.IsNullOrWhiteSpace(asin))
        {
            yield return $"https://www.audible.{Regions.AudibleDomain}/pd/{asin}";
        }
    }
}
