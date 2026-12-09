using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data.Enums;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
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
    private readonly CoverDownloader _covers;
    private readonly ILogger<BookMetadataService> _logger;

    public BookMetadataService(
        AudibleSource audible,
        ITunesSource itunes,
        OpenLibrarySource openLibrary,
        GoogleBooksSource googleBooks,
        ILibraryManager library,
        CoverDownloader covers,
        ILogger<BookMetadataService> logger)
    {
        _sources = new IBookMetadataSource[] { audible, itunes, openLibrary, googleBooks }
            .ToDictionary(s => s.Name, StringComparer.OrdinalIgnoreCase);
        Audible = audible;
        _library = library;
        _covers = covers;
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
    /// Finds the best automatic match, or null when nothing scores above the threshold. <paramref name="ranked"/> is
    /// the results of a search the caller already ran for the same title and author.
    /// </summary>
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
        d.FillFrom(c);
        return d;
    }

    /// <summary>
    /// Copies a match onto a library item (used for multi-file book folders, which Jellyfin's provider pipeline skips).
    /// <see cref="ApplyMode.Replace"/> (Identify) replaces what the previous match brought, clearing what the new one
    /// lacks, so a wrong book's year, people, publisher, ids or description don't stay behind. <paramref name="keepCover"/>:
    /// whether the book has a cover an admin chose (uploaded or from a URL), which automatic runs leave alone; asked before
    /// the cover's download and again once the image is in, so a cover set during the download stays.
    /// <paramref name="keepAsin"/>: an admin edited the book, so automatic runs leave its ASIN as the edit set it.
    /// <paramref name="coverCt"/>: the cover download's token, when it isn't <paramref name="ct"/> (Identify, whose writes
    /// go on whole): cut off by it, the download stops and the match is saved without the cover.
    /// </summary>
    /// <returns>Whether the match's cover was saved.</returns>
    public async Task<bool> ApplyAsync(BaseItem item, BookCandidate c, ApplyMode mode, CancellationToken ct, Func<bool>? keepCover = null, bool keepAsin = false, CancellationToken? coverCt = null)
    {
        var replace = mode == ApplyMode.Replace;
        var overwrite = mode != ApplyMode.Fill;
        T? Take<T>(T? match, T? current) => replace ? match : match ?? current;

        // Automatic fetches never touch fields locked by an edit (or by the user in Jellyfin).
        // An explicit "Fix match" replaces them and unlocks them again.
        var locked = new HashSet<MetadataField>(item.LockedFields ?? Array.Empty<MetadataField>());
        if (replace)
        {
            locked.ExceptWith(new[] { MetadataField.Overview, MetadataField.Genres, MetadataField.Studios, MetadataField.Cast });
            item.LockedFields = locked.ToArray();
        }

        if (!locked.Contains(MetadataField.Overview) && (overwrite || string.IsNullOrWhiteSpace(item.Overview)))
        {
            item.Overview = Take(c.Description, item.Overview);
        }

        if (!locked.Contains(MetadataField.Genres) && (overwrite || item.Genres is null || item.Genres.Length == 0))
        {
            var genres = c.Genres.Count > 0 ? c.Genres.Distinct(StringComparer.OrdinalIgnoreCase).ToArray() : null;
            item.Genres = Take(genres, item.Genres) ?? Array.Empty<string>();
        }

        if (!locked.Contains(MetadataField.Studios) && (overwrite || item.Studios is null || item.Studios.Length == 0))
        {
            var studios = string.IsNullOrWhiteSpace(c.Publisher) ? null : new[] { c.Publisher };
            item.Studios = Take(studios, item.Studios) ?? Array.Empty<string>();
        }

        if (overwrite || item.ProductionYear is null)
        {
            item.ProductionYear = Take(c.Year, item.ProductionYear);
        }

        if (overwrite || item.PremiereDate is null)
        {
            item.PremiereDate = Take(c.ReleaseDate, item.PremiereDate);
        }

        if (Plugin.Config.UseOnlineTitles && !string.IsNullOrWhiteSpace(c.Title) && !locked.Contains(MetadataField.Name))
        {
            item.Name = c.Title;
        }

        // An edited ASIN (or one an edit cleared) wins over automatic runs, not over Identify. A locked title keeps the
        // ASIN too, as it always has.
        var asin = item.GetProviderId(ProviderKeys.Audible);
        SetIds(item, c, replace);
        if (!replace && (keepAsin || (locked.Contains(MetadataField.Name) && !string.IsNullOrEmpty(asin))))
        {
            SetOrRemove(item, ProviderKeys.Audible, asin, remove: true);
        }

        var people = BuildPeople(c);
        if ((people.Count > 0 || replace) && !locked.Contains(MetadataField.Cast))
        {
            await _library.UpdatePeopleAsync(item, people, ct).ConfigureAwait(false);
        }

        var coverSaved = false;
        var downloadCt = coverCt ?? ct;
        bool CoverWanted() => (overwrite || !item.HasImage(ImageType.Primary, 0)) && keepCover?.Invoke() != true;
        if (!string.IsNullOrEmpty(c.CoverUrl) && CoverWanted())
        {
            try
            {
                coverSaved = await _covers.SaveAsync(item, c.CoverUrl, downloadCt, CoverWanted).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (downloadCt.IsCancellationRequested && !ct.IsCancellationRequested)
            {
                // Identify's request was cut off during the download: the match is saved without the cover, whose image
                // can't land later over a cover set since.
                _logger.LogDebug("The cover download for {Name} stopped with its request", item.Name);
            }
            catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
            {
                // The download's own timeout (CoverDownloader's) is a TaskCanceledException too, with the caller's token
                // not cancelled: the match is saved without the cover rather than left in memory after the people
                // (Identify), or ending the scheduled scan there.
                _logger.LogWarning(ex, "Could not download cover for {Name}", item.Name);
            }
        }

        await item.UpdateToRepositoryAsync(ItemUpdateType.MetadataEdit, ct).ConfigureAwait(false);
        return coverSaved;
    }

    /// <summary>Stores the match's ids; <paramref name="replace"/> (an explicit match) also removes ids it doesn't have.</summary>
    public static void SetIds(IHasProviderIds item, BookCandidate c, bool replace = false)
    {
        item.SetProviderId(ProviderKeys.Match, c.MatchId);
        SetOrRemove(item, ProviderKeys.Audible, c.Asin, replace);
        SetOrRemove(item, ProviderKeys.Isbn, c.Isbn, replace);
    }

    internal static void SetOrRemove(IHasProviderIds item, string key, string? value, bool remove)
    {
        if (!string.IsNullOrWhiteSpace(value))
        {
            item.SetProviderId(key, value);
        }
        else if (remove)
        {
            item.RemoveProviderId(key);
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

/// <summary>How <see cref="BookMetadataService.ApplyAsync"/> treats what an item already has.</summary>
public enum ApplyMode
{
    /// <summary>Fill in only what the item lacks (automatic runs).</summary>
    Fill,

    /// <summary>Take what the match has, keep the rest (automatic runs with "overwrite" on).</summary>
    Overwrite,

    /// <summary>Make the item the match: what it lacks is cleared, and the fields it sets are unlocked (Identify).</summary>
    Replace,
}
