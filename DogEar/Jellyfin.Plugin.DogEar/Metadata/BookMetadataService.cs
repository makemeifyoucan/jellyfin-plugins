using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data.Enums;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Model.Entities;
using MetadataField = MediaBrowser.Model.Entities.MetadataField;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Searches every enabled source, ranks results against the folder-derived title and author, and applies a match.
/// </summary>
public sealed class BookMetadataService
{
    private readonly IReadOnlyDictionary<string, IBookMetadataSource> _sources;
    private readonly ILibraryManager _library;
    private readonly IProviderManager _providers;
    private readonly ILogger<BookMetadataService> _logger;

    public BookMetadataService(
        AudibleSource audible,
        ITunesSource itunes,
        OpenLibrarySource openLibrary,
        GoogleBooksSource googleBooks,
        ILibraryManager library,
        IProviderManager providers,
        ILogger<BookMetadataService> logger)
    {
        _sources = new IBookMetadataSource[] { audible, itunes, openLibrary, googleBooks }
            .ToDictionary(s => s.Name, StringComparer.OrdinalIgnoreCase);
        Audible = audible;
        _library = library;
        _providers = providers;
        _logger = logger;
    }

    public AudibleSource Audible { get; }

    private IEnumerable<IBookMetadataSource> Enabled =>
        (Plugin.Config.MetadataSources ?? Array.Empty<string>())
            .Select(n => _sources.TryGetValue(n, out var s) ? s : null)
            .OfType<IBookMetadataSource>();

    /// <summary>
    /// Searches all enabled sources and returns candidates ranked best first.
    /// </summary>
    public async Task<List<BookCandidate>> SearchAsync(string title, string? author, CancellationToken ct)
    {
        // The sources are independent, so ask them all at once: the wait is the slowest source, not the sum.
        var sources = Enabled.ToList();
        var results = await Task.WhenAll(sources.Select(async source =>
        {
            try
            {
                return await source.SearchAsync(title, author, ct).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _logger.LogDebug(ex, "{Source} search failed", source.Name);
                return Array.Empty<BookCandidate>();
            }
        })).ConfigureAwait(false);

        var all = new List<BookCandidate>();
        for (var priority = 0; priority < results.Length; priority++)
        {
            foreach (var c in results[priority])
            {
                // Tiny bias towards earlier sources so ties go to the preferred one.
                c.Score = TextMatch.Score(title, author, c.Title, c.Subtitle, c.Authors) - (priority * 0.005);
                all.Add(c);
            }
        }

        return all.OrderByDescending(c => c.Score).ToList();
    }

    /// <summary>
    /// Finds the best automatic match, or null when nothing scores above the threshold.
    /// </summary>
    /// <param name="ranked">Results of a search the caller already ran for the same title and author.</param>
    public async Task<BookCandidate?> FindBestAsync(string title, string? author, IReadOnlyDictionary<string, string>? providerIds, CancellationToken ct, IReadOnlyList<BookCandidate>? ranked = null)
    {
        if (providerIds is not null)
        {
            if (providerIds.TryGetValue(ProviderKeys.Match, out var match) && await GetByMatchIdAsync(match, ct).ConfigureAwait(false) is { } byMatch)
            {
                return byMatch;
            }

            if (providerIds.TryGetValue(ProviderKeys.Audible, out var asin) && !string.IsNullOrWhiteSpace(asin)
                && await Audible.GetAsync(asin, ct).ConfigureAwait(false) is { } byAsin)
            {
                return byAsin;
            }
        }

        ranked ??= await SearchAsync(title, author, ct).ConfigureAwait(false);
        var best = ranked.FirstOrDefault();
        if (best is null || best.Score < Plugin.Config.MatchThreshold)
        {
            _logger.LogDebug("No confident match for '{Title}' by '{Author}' (best {Score:0.00})", title, author, best?.Score ?? 0);
            return null;
        }

        // Search results can be thin; fetch the full record and keep any fields the detail lacks.
        var detail = await GetDetailAsync(best, ct).ConfigureAwait(false);
        return detail;
    }

    public async Task<BookCandidate?> GetByMatchIdAsync(string matchId, CancellationToken ct)
    {
        var idx = matchId.IndexOf(':', StringComparison.Ordinal);
        if (idx <= 0 || !_sources.TryGetValue(matchId[..idx], out var source))
        {
            return null;
        }

        try
        {
            return await source.GetAsync(matchId[(idx + 1)..], ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogDebug(ex, "Lookup {Match} failed", matchId);
            return null;
        }
    }

    public async Task<BookCandidate> GetDetailAsync(BookCandidate c, CancellationToken ct)
    {
        if (!_sources.TryGetValue(c.Source, out var source))
        {
            return c;
        }

        BookCandidate? d = null;
        try
        {
            d = await source.GetAsync(c.Id, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogDebug(ex, "Detail lookup failed for {Match}", c.MatchId);
        }

        if (d is null)
        {
            return c;
        }

        d.Score = c.Score;
        d.Title = string.IsNullOrEmpty(d.Title) ? c.Title : d.Title;
        d.Subtitle ??= c.Subtitle;
        d.Description ??= c.Description;
        d.CoverUrl ??= c.CoverUrl;
        d.Series ??= c.Series;
        d.SeriesIndex ??= c.SeriesIndex;
        d.Year ??= c.Year;
        d.ReleaseDate ??= c.ReleaseDate;
        d.Publisher ??= c.Publisher;
        d.Isbn ??= c.Isbn;
        d.DurationMinutes ??= c.DurationMinutes;
        if (d.Authors.Count == 0)
        {
            d.Authors = c.Authors;
        }

        if (d.Narrators.Count == 0)
        {
            d.Narrators = c.Narrators;
        }

        if (d.Genres.Count == 0)
        {
            d.Genres = c.Genres;
        }

        return d;
    }

    /// <summary>
    /// Copies a match onto a library item (used for multi-file book folders, which Jellyfin's provider pipeline skips).
    /// </summary>
    public async Task ApplyAsync(BaseItem item, BookCandidate c, bool overwrite, CancellationToken ct, bool explicitMatch = false)
    {
        // Automatic fetches never touch fields locked by an edit (or by the user in Jellyfin).
        // An explicit "Fix match" replaces them and unlocks them again.
        var locked = new HashSet<MetadataField>(item.LockedFields ?? Array.Empty<MetadataField>());
        if (explicitMatch)
        {
            locked.ExceptWith(new[] { MetadataField.Overview, MetadataField.Genres, MetadataField.Studios, MetadataField.Cast });
            item.LockedFields = locked.ToArray();
        }

        if (!locked.Contains(MetadataField.Overview) && (overwrite || string.IsNullOrWhiteSpace(item.Overview)))
        {
            item.Overview = c.Description ?? item.Overview;
        }

        if (!locked.Contains(MetadataField.Genres) && (overwrite || item.Genres is null || item.Genres.Length == 0))
        {
            if (c.Genres.Count > 0)
            {
                item.Genres = c.Genres.Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
            }
        }

        if (!locked.Contains(MetadataField.Studios) && (overwrite || item.Studios is null || item.Studios.Length == 0))
        {
            if (!string.IsNullOrWhiteSpace(c.Publisher))
            {
                item.Studios = new[] { c.Publisher };
            }
        }

        item.ProductionYear ??= c.Year;
        if (overwrite || item.PremiereDate is null)
        {
            item.PremiereDate = c.ReleaseDate ?? item.PremiereDate;
        }

        if (Plugin.Config.UseOnlineTitles && !string.IsNullOrWhiteSpace(c.Title) && !locked.Contains(MetadataField.Name))
        {
            item.Name = c.Title;
        }

        var keepAsin = item.GetProviderId(ProviderKeys.Audible);
        SetIds(item, c);
        if (locked.Contains(MetadataField.Name) && !string.IsNullOrEmpty(keepAsin))
        {
            item.SetProviderId(ProviderKeys.Audible, keepAsin); // an edited ASIN wins
        }

        var people = BuildPeople(c);
        if (people.Count > 0 && !locked.Contains(MetadataField.Cast))
        {
            await _library.UpdatePeopleAsync(item, people, ct).ConfigureAwait(false);
        }

        if (!string.IsNullOrEmpty(c.CoverUrl) && (overwrite || !item.HasImage(ImageType.Primary, 0)))
        {
            try
            {
                await _providers.SaveImage(item, c.CoverUrl, ImageType.Primary, null, ct).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _logger.LogWarning(ex, "Could not download cover for {Name}", item.Name);
            }
        }

        await item.UpdateToRepositoryAsync(ItemUpdateType.MetadataEdit, ct).ConfigureAwait(false);
    }

    public static void SetIds(IHasProviderIds item, BookCandidate c)
    {
        item.SetProviderId(ProviderKeys.Match, c.MatchId);
        if (!string.IsNullOrWhiteSpace(c.Asin))
        {
            item.SetProviderId(ProviderKeys.Audible, c.Asin);
        }

        if (!string.IsNullOrWhiteSpace(c.Isbn))
        {
            item.SetProviderId(ProviderKeys.Isbn, c.Isbn);
        }
    }

    public static List<PersonInfo> BuildPeople(BookCandidate c)
    {
        var people = new List<PersonInfo>();
        foreach (var a in c.Authors.Distinct(StringComparer.OrdinalIgnoreCase).Take(5))
        {
            people.Add(new PersonInfo { Name = a.Trim(), Type = PersonKind.Author });
        }

        foreach (var n in c.Narrators.Distinct(StringComparer.OrdinalIgnoreCase).Take(5))
        {
            people.Add(new PersonInfo { Name = n.Trim(), Type = PersonKind.Narrator });
        }

        return people;
    }
}
