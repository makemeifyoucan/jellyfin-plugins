using System;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Combine;
using Jellyfin.Plugin.DogEar.Library;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Providers;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Plugs the key-free sources into Jellyfin's normal metadata pipeline for AudioBook items, so Refresh Metadata and
/// the Identify dialog work. Enable "DogEar" under the library's AudioBook metadata/image fetchers. In a copy of the
/// plugin that stands aside (see the remarks on <see cref="Plugin"/>), it finds nothing and offers no images, so each
/// book is looked up once, by the other copy's. Nor while DogEar can't read its settings or data
/// (<see cref="Storage.DataHold.LookupsHeld"/>): a refresh then writes nothing through DogEar, which would look up on the
/// default sources. Nor while Jellyfin's library list can't be read, with none read before (<see cref="BookIndex.TryGetLibraries"/>):
/// a book's author and series then can't be read from its folder, and a match on the file's name could be written.
/// </summary>
public sealed class AudioBookProvider : IRemoteMetadataProvider<AudioBook, SongInfo>, IRemoteImageProvider, IHasOrder
{
    private readonly BookMetadataService _metadata;
    private readonly BookIndex _index;
    private readonly CoverDownloader _covers;
    private readonly ScanState _state;
    private readonly M4bCombiner _combiner;
    private readonly ILogger<AudioBookProvider> _logger;

    public AudioBookProvider(BookMetadataService metadata, BookIndex index, CoverDownloader covers, ScanState state, M4bCombiner combiner, ILogger<AudioBookProvider> logger)
    {
        _metadata = metadata;
        _index = index;
        _covers = covers;
        _state = state;
        _combiner = combiner;
        _logger = logger;
    }

    public string Name => Plugin.PluginName;

    public int Order => 0;

    public async Task<IEnumerable<RemoteSearchResult>> GetSearchResults(SongInfo searchInfo, CancellationToken cancellationToken)
    {
        if (Plugin.StandsAside || Storage.DataHold.LookupsHeld || !_index.TryGetLibraries(out _))
        {
            return Array.Empty<RemoteSearchResult>();
        }

        DownHosts.AskAgain(); // an admin waits for this one
        var (title, author, _) = Describe(searchInfo);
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
        if (Plugin.StandsAside || Storage.DataHold.LookupsHeld || !_index.TryGetLibraries(out _))
        {
            return result;
        }

        var (title, author, key) = Describe(info);
        if (string.IsNullOrWhiteSpace(title))
        {
            return result;
        }

        // A stored match that couldn't be asked throws, on to Jellyfin: it then keeps what the item has, and tries again at
        // its next refresh, where an empty answer to "replace all metadata" erases it (MetadataService.cs v12.4 lines
        // 188-191 and 902-906). So would a thinner one, such as the search's own copy of the match, erase what it lacks.
        // Limit: a match just picked in Jellyfin's Identify, whose ids are saved before this refresh, keeps the old match's
        // details until the next "replace all metadata" (dogear-limit-identify-outage-old-details).
        var kept = info.ProviderIds?.ContainsKey(ProviderKeys.Match) == true ? null : _combiner.MatchFor(info.Path);
        BookCandidate? c;
        bool answered;
        try
        {
            (c, answered) = await _metadata.FindBestAsync(title, author, kept ?? info.ProviderIds, cancellationToken).ConfigureAwait(false);
        }
        catch (SourceUnavailableException ex) when (kept is not null)
        {
            // A combined or converted book's new file, which has nothing to erase: it gets the match's ids now, and
            // BookProcessor its details, once the source answers.
            _logger.LogDebug(ex, "The match '{Title}' had before its files were changed couldn't be asked", title);
            result.Item = new AudioBook();
            foreach (var (name, id) in kept)
            {
                result.Item.SetProviderId(name, id);
            }

            result.HasMetadata = true;
            if (key is not null)
            {
                _state.MarkSearchFailed(key);
            }

            return result;
        }

        // Nothing found, or a match whose own record couldn't be asked, with a source that didn't answer: Jellyfin takes the
        // book as looked up all the same, so BookProcessor asks again (for a match, its record: no better match is looked
        // for), and takes the mark off, once the item has what was found: this refresh may still fail before Jellyfin saves.
        // Not thrown, which would have Jellyfin log an error and ask for every unmatched book at each of its scans while a
        // source is down.
        if (key is not null && !answered && string.IsNullOrWhiteSpace(c?.Description))
        {
            _state.MarkSearchFailed(key);
        }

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

    public bool Supports(BaseItem item) => item is AudioBook && !Plugin.StandsAside;

    public IEnumerable<ImageType> GetSupportedImages(BaseItem item) => new[] { ImageType.Primary };

    public async Task<IEnumerable<RemoteImageInfo>> GetImages(BaseItem item, CancellationToken cancellationToken)
    {
        var list = new List<RemoteImageInfo>();
        if (Storage.DataHold.LookupsHeld || !_index.TryGetLibraries(out _))
        {
            return list;
        }

        var (title, author, _) = Describe(item.Path, item.Name, null);
        var ids = item.ProviderIds ?? new Dictionary<string, string>();

        // One search serves both the best match and the alternatives.
        var ranked = await _metadata.SearchAsync(title, author, cancellationToken).ConfigureAwait(false);
        BookCandidate? best;
        try
        {
            (best, _) = await _metadata.FindBestAsync(title, author, ids, cancellationToken, ranked).ConfigureAwait(false);
        }
        catch (SourceUnavailableException ex)
        {
            // The stored match couldn't be asked. Its own cover, when the search found it, and no other: Jellyfin's automatic
            // refresh saves the first one offered, which would be another edition's. The "search for images" dialog gets the
            // same: nothing here tells the two apart. A refresh that replaces metadata and images, whose old cover Jellyfin has
            // deleted by now (MetadataService.cs v12.4 lines 112-118), leaves the book without one, until its next.
            _logger.LogDebug(ex, "The match of '{Title}' couldn't be asked; no other edition's cover is offered", title);
            best = _metadata.StoredAmong(ranked, ids);
            ranked.Clear();
        }

        if (best?.CoverUrl is { } url)
        {
            list.Add(new RemoteImageInfo { ProviderName = Name, Url = url, Type = ImageType.Primary });
        }

        // Offer alternatives from the other sources too.
        foreach (var c in ranked.Where(c => c.CoverUrl is not null && c.Score >= 0.6).Take(8))
        {
            if (list.All(x => x.Url != c.CoverUrl))
            {
                list.Add(new RemoteImageInfo { ProviderName = Name + " (" + c.Source + ")", Url = c.CoverUrl, Type = ImageType.Primary });
            }
        }

        return list;
    }

    /// <summary>
    /// Jellyfin's own image refresh downloads a cover offered above through this: as the plugin's other cover downloads,
    /// as an image, with Jellyfin's client and the sources' timeout (<see cref="CoverDownloader"/>). A timeout reaches
    /// Jellyfin as a TaskCanceledException, which its ItemImageProvider rethrows (12.4,
    /// `ItemImageProvider.cs:336-338`), as it does for every remote image provider's: the refresh then saves nothing,
    /// so a host that has just timed out twice is asked all the same, and each book waits for one that is down.
    /// </summary>
    public Task<HttpResponseMessage> GetImageResponse(string url, CancellationToken cancellationToken)
    {
        return _covers.GetImageAsync(url, cancellationToken);
    }

    private (string Title, string? Author, string? Key) Describe(SongInfo info)
    {
        var tagAuthor = info.AlbumArtists?.FirstOrDefault() ?? info.Artists?.FirstOrDefault();
        return Describe(info.Path, info.Name, tagAuthor);
    }

    // The title and author to search by, and the book's key when it is in an audiobook library.
    private (string Title, string? Author, string? Key) Describe(string? path, string? name, string? tagAuthor)
    {
        if (!string.IsNullOrEmpty(path) && _index.RootOf(path) is { } root)
        {
            var loc = BookPathParser.Parse(root, path);
            return (loc.Title, loc.Author ?? tagAuthor, loc.Key);
        }

        BookPathParser.ParseTitle(name ?? string.Empty, null, out var t, out _, out _);
        return (t, tagAuthor, null);
    }
}
