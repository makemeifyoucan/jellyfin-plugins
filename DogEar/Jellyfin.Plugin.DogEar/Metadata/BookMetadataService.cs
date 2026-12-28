using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data.Enums;
using Jellyfin.Plugin.DogEar.Library;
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

    /// <summary>The settings a search's outcome depends on, as text: the sources, the region and the threshold.</summary>
    public static string SearchSettings => string.Join(',', Plugin.Config.MetadataSources ?? Array.Empty<string>()) + ";" + Regions.Code + ";"
        + Plugin.Config.MatchThreshold.ToString(CultureInfo.InvariantCulture);

    private IEnumerable<IBookMetadataSource> Enabled =>
        (Plugin.Config.MetadataSources ?? Array.Empty<string>())
            .Select(n => _sources.TryGetValue(n, out var s) ? s : null)
            .OfType<IBookMetadataSource>();

    /// <summary>
    /// Whether the item's library still has Jellyfin ask DogEar for its metadata, as Jellyfin tells it for a library with
    /// metadata sources set (BaseItemManager.cs v12.4 lines 40-43).
    /// </summary>
    public bool FetchesFor(BaseItem item) =>
        _library.GetLibraryOptions(item).GetTypeOptions(item.GetType().Name) is not { } options || options.MetadataFetchers.Contains(Plugin.PluginName, StringComparer.OrdinalIgnoreCase);

    /// <summary>
    /// Searches all enabled sources and returns candidates ranked best first.
    /// </summary>
    public async Task<List<BookCandidate>> SearchAsync(string title, string? author, CancellationToken ct) =>
        (await SearchAllAsync(title, author, ct).ConfigureAwait(false)).Ranked;

    // As SearchAsync, with whether every source answered.
    private async Task<(List<BookCandidate> Ranked, bool Answered)> SearchAllAsync(string title, string? author, CancellationToken ct)
    {
        var answered = true;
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
                answered = false;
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

        return (all.OrderByDescending(c => c.Score).ToList(), answered);
    }

    /// <summary>
    /// Finds the best automatic match, or null when nothing scores above the threshold. <paramref name="ranked"/> is
    /// the results of a search the caller already ran for the same title and author.
    /// </summary>
    /// <returns>The match, and whether every source asked answered: when not, a later try may find more.</returns>
    /// <exception cref="SourceUnavailableException">
    /// The book's stored match or its ASIN couldn't be asked. A search would put another edition in the place of the one an
    /// admin chose, so the book is to be left as it is. So for a source switched off in the settings too, and for a book
    /// with an ASIN alone: a choice, as nothing tells an outage of a minute from a source blocked for good, and a book left
    /// as it is can be matched in Identify, while a match replaced is lost.
    /// </exception>
    public async Task<(BookCandidate? Match, bool Answered)> FindBestAsync(string title, string? author, IReadOnlyDictionary<string, string>? providerIds, CancellationToken ct, IReadOnlyList<BookCandidate>? ranked = null)
    {
        foreach (var (source, id) in StoredIn(providerIds))
        {
            if (await source.GetAsync(id, ct).ConfigureAwait(false) is { } stored)
            {
                return (stored, true);
            }
        }

        var answered = true;
        if (ranked is null)
        {
            (ranked, answered) = await SearchAllAsync(title, author, ct).ConfigureAwait(false);
        }

        var best = ranked.FirstOrDefault(c => IsConfident(c, author));
        if (best is null)
        {
            _logger.LogDebug("No confident match for '{Title}' by '{Author}' (best {Score:0.00})", title, author, ranked.FirstOrDefault()?.Score ?? 0);
            return (null, answered);
        }

        // Search results can be thin; fetch the full record and keep any fields the detail lacks.
        var (detail, detailAnswered) = await GetDetailAsync(best, ct).ConfigureAwait(false);
        return (detail, answered && detailAnswered);
    }

    // Whether a search result is close enough to be taken for the book with nobody asked: its score, and its author, as the
    // title alone reaches the threshold for most pairs of authors.
    private bool IsConfident(BookCandidate c, string? author) => c.Score >= Plugin.Config.MatchThreshold
        && ((_sources.TryGetValue(c.Source, out var source) && source.KeepsToAuthor) || TextMatch.CanBeBy(author, c.Authors));

    // The record a stored match names; null when its source has none. Throws when it couldn't be asked.
    private async Task<BookCandidate?> RecordOfAsync(string matchId, CancellationToken ct) =>
        Split(matchId) is var (source, id) ? await source.GetAsync(id, ct).ConfigureAwait(false) : null;

    /// <summary>The record of a match picked in Identify; null when there is none or it couldn't be asked.</summary>
    public async Task<BookCandidate?> GetByMatchIdAsync(string matchId, CancellationToken ct)
    {
        try
        {
            return await RecordOfAsync(matchId, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogDebug(ex, "Lookup {Match} failed", matchId);
            return null;
        }
    }

    /// <summary>
    /// The search result that is the book's stored match (its ASIN's record only when it has no match: an earlier match's
    /// ASIN can stay on a book, naming another edition); null when the search didn't find it.
    /// </summary>
    public BookCandidate? StoredAmong(IReadOnlyList<BookCandidate> ranked, IReadOnlyDictionary<string, string>? providerIds)
    {
        var (source, id) = StoredIn(providerIds).FirstOrDefault();
        return source is null ? null : ranked.FirstOrDefault(c => c.Source == source.Name && string.Equals(c.Id, id, StringComparison.OrdinalIgnoreCase));
    }

    // The records a book's ids name: its stored match, then its ASIN unless the match is that same record. The ASIN is for
    // a match whose source answers that it has no such record any more: closer than a search by title.
    private IEnumerable<(IBookMetadataSource Source, string Id)> StoredIn(IReadOnlyDictionary<string, string>? providerIds)
    {
        var match = providerIds is not null && providerIds.TryGetValue(ProviderKeys.Match, out var matchId) ? Split(matchId) : null;
        if (match is { } stored)
        {
            yield return stored;
        }

        if (providerIds is not null && providerIds.TryGetValue(ProviderKeys.Audible, out var asin) && !string.IsNullOrWhiteSpace(asin)
            && !(match?.Source == Audible && string.Equals(match?.Id, asin, StringComparison.OrdinalIgnoreCase)))
        {
            yield return (Audible, asin);
        }
    }

    // "Audible:B0…" as the source and the id in it; null when it names none of the sources.
    private (IBookMetadataSource Source, string Id)? Split(string matchId)
    {
        var idx = matchId.IndexOf(':', StringComparison.Ordinal);
        return idx > 0 && _sources.TryGetValue(matchId[..idx], out var source) ? (source, matchId[(idx + 1)..]) : null;
    }

    // A search result's full record, or the result itself without one, and whether its source answered.
    private async Task<(BookCandidate Detail, bool Answered)> GetDetailAsync(BookCandidate c, CancellationToken ct)
    {
        if (!_sources.TryGetValue(c.Source, out var source))
        {
            return (c, true);
        }

        BookCandidate? d;
        try
        {
            d = await source.GetAsync(c.Id, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogDebug(ex, "Detail lookup failed for {Match}", c.MatchId);
            return (c, false);
        }

        if (d is null)
        {
            return (c, true);
        }

        d.Score = c.Score;
        d.FillFrom(c);
        return (d, true);
    }

    /// <summary>
    /// Copies a match onto a library item (used for multi-file book folders, which Jellyfin's provider pipeline skips).
    /// <see cref="ApplyMode.Replace"/> (Identify) replaces what the previous match brought, clearing what the new one
    /// lacks, so a wrong book's year, people, publisher, ids or description don't stay behind. The match's cover is
    /// downloaded first, then the match is written on the item as Jellyfin has it then (<see cref="ItemWrites"/>), so
    /// an edit (its locked fields, and its ASIN: <paramref name="keepAsin"/>) or a cover saved during the lookup or the
    /// download stays; whether a match saved since stays is the caller's to say (<paramref name="stillWanted"/>).
    /// <paramref name="ct"/> stops the download and the wait for the plugin's other writes; once its write starts, the
    /// match is written whole, as Identify's always is: Jellyfin saves the people before it looks at the token
    /// (`Emby.Server.Implementations/Library/LibraryManager.cs:3746-3747`), so cut off between them, the book would
    /// keep the match's people without the rest of it. <paramref name="keepCover"/>: whether the book has a cover an
    /// admin chose (uploaded or from a URL), which automatic runs leave alone; asked before the download and again when
    /// the match is written. <paramref name="keepAsin"/>: whether an admin edited the book, so automatic runs leave its
    /// ASIN as the edit set it; asked when the match is written. <paramref name="keepYear"/>: whether an admin's edit
    /// set the year (or emptied it), which automatic runs leave as it is (Jellyfin has no lock for the year:
    /// MediaBrowser.Model/Entities/MetadataField.cs v12.4); asked when the match is written. <paramref name="coverCt"/>: the cover download's
    /// token, when it isn't <paramref name="ct"/> (Identify, whose writes go on whole): cut off by it, the download
    /// stops and the match is saved without the cover. <paramref name="stillWanted"/>: whether the match is still to be
    /// written, asked first in the write on the item as Jellyfin has it then; when it isn't, nothing is written.
    /// <paramref name="saved"/>: run once the item is saved, in the same write, with the item saved and whether the
    /// cover was. <paramref name="coverUnasked"/>: run when the cover's host couldn't be asked for it, so a later try may
    /// get it (<see cref="DownloadCoverAsync"/>).
    /// </summary>
    /// <returns>Whether the match's cover was saved.</returns>
    public async Task<bool> ApplyAsync(BaseItem item, BookCandidate c, ApplyMode mode, CancellationToken ct, Func<bool>? keepCover = null, Func<bool>? keepAsin = null, CancellationToken? coverCt = null, Func<bool>? keepYear = null, Func<BaseItem, bool>? stillWanted = null, Action<BaseItem, bool>? saved = null, Action? coverUnasked = null)
    {
        bool CoverWanted(BaseItem i) => (mode != ApplyMode.Fill || !i.HasImage(ImageType.Primary, 0)) && keepCover?.Invoke() != true;
        var cover = !string.IsNullOrEmpty(c.CoverUrl) && CoverWanted(item) ? await DownloadCoverAsync(item.Name, c.CoverUrl, ct, coverCt, coverUnasked).ConfigureAwait(false) : null;
        return await ItemWrites.RunAsync(_library, item, async current =>
        {
            if (stillWanted?.Invoke(current) == false)
            {
                return false;
            }

            var locked = ApplyFields(current, c, mode, keepAsin?.Invoke() == true, keepYear?.Invoke() == true);
            var people = BuildPeople(c);
            // Fill fills only what is missing, people too: those an item has (put right by hand) stay. A one-file book has its
            // tags', which mostly name no narrator: the match's are added.
            if (mode == ApplyMode.Fill && _library.GetPeople(current) is { Count: > 0 } has)
            {
                var narrators = current is Folder || has.Any(p => p.Type == PersonKind.Narrator) ? new() : people.FindAll(p => p.Type == PersonKind.Narrator);
                people = narrators.Count > 0 ? has.Concat(narrators).ToList() : narrators;
            }

            if ((people.Count > 0 || mode == ApplyMode.Replace) && !locked.Contains(MetadataField.Cast))
            {
                await _library.UpdatePeopleAsync(current, people, CancellationToken.None).ConfigureAwait(false);
            }

            // Asked again on the item as it is now: a cover an admin set during the download stays.
            var coverSaved = cover is { } image && CoverWanted(current) && await SaveCoverAsync(current, image).ConfigureAwait(false);
            await current.UpdateToRepositoryAsync(ItemUpdateType.MetadataEdit, CancellationToken.None).ConfigureAwait(false);
            saved?.Invoke(current, coverSaved);
            return coverSaved;
        }, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Whether it isn't known yet who narrates the match of this folder: it was matched in 0.12.0.0 or earlier, which didn't
    /// keep them (<see cref="ProviderKeys.Narrators"/>). Only Audible's records have any.
    /// </summary>
    public bool LacksNarrators(BaseItem item) => !item.SupportsPeople && !item.HasProviderId(ProviderKeys.Narrators)
        && item.GetProviderId(ProviderKeys.Match) is { } match && Split(match)?.Source == Audible;

    /// <summary>
    /// Asks the record of the folder's match who narrates it, and keeps that on the folder, with nothing else of the record.
    /// Never a search: the book is matched, by an admin maybe.
    /// </summary>
    /// <returns>Whether they are known now; false when the source has no such record any more.</returns>
    /// <exception cref="SourceUnavailableException">The record couldn't be asked.</exception>
    public async Task<bool> AddNarratorsAsync(BaseItem folder, CancellationToken ct)
    {
        if (folder.GetProviderId(ProviderKeys.Match) is not { } match || await RecordOfAsync(match, ct).ConfigureAwait(false) is not { } record)
        {
            return false;
        }

        await ItemWrites.RunAsync(_library, folder, async current =>
        {
            // Not over a match picked meanwhile, nor on a book locked since.
            if (LacksNarrators(current) && current.GetProviderId(ProviderKeys.Match) == match && !current.IsLocked)
            {
                SetNarrators(current, record);
                await current.UpdateToRepositoryAsync(ItemUpdateType.MetadataEdit, CancellationToken.None).ConfigureAwait(false);
            }
        }, ct).ConfigureAwait(false);
        return true;
    }

    // The narrators of a match that names none: it was asked.
    private const string NoNarrators = "-";

    private static void SetNarrators(BaseItem folder, BookCandidate c) =>
        folder.SetProviderId(ProviderKeys.Narrators, string.Join('\n', Credited(c.Narrators)) is { Length: > 0 } names ? names : NoNarrators);

    /// <summary>The narrators of the folder's match, as kept on it; empty when it names none or they aren't known.</summary>
    public static string[] NarratorsOn(BaseItem folder) =>
        folder.GetProviderId(ProviderKeys.Narrators) is { Length: > 0 } names && names != NoNarrators ? names.Split('\n') : Array.Empty<string>();

    /// <summary>
    /// Puts a match picked in Identify on the item again, as <see cref="ApplyAsync"/> wrote it then
    /// (<see cref="ApplyMode.Replace"/>), but for its cover; the caller saves the item. <paramref name="people"/>: whether
    /// its people go on too, which an edit over the match replaces.
    /// </summary>
    internal static async Task PutPickAsync(ILibraryManager library, BaseItem item, BookCandidate c, bool people)
    {
        ApplyFields(item, c, ApplyMode.Replace, keepAsin: false, keepYear: false);
        if (people)
        {
            await library.UpdatePeopleAsync(item, BuildPeople(c), CancellationToken.None).ConfigureAwait(false);
        }
    }

    // The match's fields and ids, onto the item in memory. Returns the fields that stay locked.
    private static HashSet<MetadataField> ApplyFields(BaseItem item, BookCandidate c, ApplyMode mode, bool keepAsin, bool keepYear)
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

        // An edited year (or one an edit emptied) wins over automatic runs, as an edited ASIN does.
        var yearKept = keepYear && !replace;
        if (!yearKept && (overwrite || item.ProductionYear is null))
        {
            item.ProductionYear = Take(c.Year, item.ProductionYear);
        }

        if (!yearKept && (overwrite || item.PremiereDate is null))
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
        // Another match's narrators don't stay; the same match's do, should its answer lack them this time.
        var another = replace || !string.Equals(item.GetProviderId(ProviderKeys.Match), c.MatchId, StringComparison.OrdinalIgnoreCase);
        if (!item.SupportsPeople && (another || c.Narrators.Count > 0 || !item.HasProviderId(ProviderKeys.Narrators)))
        {
            SetNarrators(item, c);
        }

        SetIds(item, c, replace);
        if (!replace && (keepAsin || (locked.Contains(MetadataField.Name) && !string.IsNullOrEmpty(asin))))
        {
            SetOrRemove(item, ProviderKeys.Audible, asin, remove: true);
        }

        return locked;
    }

    // The match's cover, downloaded before the match is written; null when there is none to write. A download that
    // fails is no cover: the match is saved without it. unasked is run when the host gave no answer about the image: a
    // timeout, a refusal that may pass, a connection that failed.
    private async Task<(byte[] Image, string MimeType)?> DownloadCoverAsync(string name, string url, CancellationToken ct, CancellationToken? coverCt, Action? unasked)
    {
        var downloadCt = coverCt ?? ct;
        try
        {
            DownHosts.ThrowIfDown(new Uri(url).Host);
            return await _covers.DownloadAsync(url, downloadCt).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (downloadCt.IsCancellationRequested && !ct.IsCancellationRequested)
        {
            // Identify's request was cut off during the download: the match is saved without the cover, whose image
            // can't land later over a cover set since.
            _logger.LogDebug("The cover download for {Name} stopped with its request", name);
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
        {
            // The download's own timeout (CoverDownloader's) is a TaskCanceledException too, with the caller's token
            // not cancelled: the match is saved without the cover rather than not at all, or ending the scheduled scan
            // there.
            _logger.LogWarning(ex, "Could not download cover for {Name}", name);
            if (ex is OperationCanceledException || (ex is HttpRequestException { StatusCode: var status } && !(status is { } answer && SourceBase.IsAnswer(answer))))
            {
                unasked?.Invoke();
            }
        }

        return null;
    }

    // Jellyfin's write of the match's cover; one that fails leaves the cover as it was, and the match is saved.
    private async Task<bool> SaveCoverAsync(BaseItem item, (byte[] Image, string MimeType) cover)
    {
        try
        {
            await _covers.SaveAsync(item, cover).ConfigureAwait(false);
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Could not save cover for {Name}", item.Name);
            return false;
        }
    }

    /// <summary>Stores the match's ids; <paramref name="replace"/> (an explicit match) also removes ids it doesn't have.</summary>
    public static void SetIds(IHasProviderIds item, BookCandidate c, bool replace = false)
    {
        item.SetProviderId(ProviderKeys.Match, c.MatchId);
        SetOrRemove(item, ProviderKeys.Audible, c.Asin, replace);
        SetOrRemove(item, ProviderKeys.Isbn, c.Isbn, replace);
    }

    /// <summary>The ids <see cref="SetIds"/> stored on the item, those it has.</summary>
    public static Dictionary<string, string> IdsOf(IHasProviderIds item) =>
        (item.ProviderIds ?? new()).Where(p => p.Key is (ProviderKeys.Match or ProviderKeys.Audible or ProviderKeys.Isbn) && !string.IsNullOrWhiteSpace(p.Value))
            .ToDictionary(p => p.Key, p => p.Value);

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

    /// <summary>A match's authors or narrators, as they go on an item: each once, five at most.</summary>
    internal static IEnumerable<string> Credited(IEnumerable<string> names) => names.Distinct(StringComparer.OrdinalIgnoreCase).Take(5).Select(n => n.Trim());

    public static List<PersonInfo> BuildPeople(BookCandidate c)
    {
        var people = new List<PersonInfo>();
        people.AddRange(Credited(c.Authors).Select(a => new PersonInfo { Name = a, Type = PersonKind.Author }));
        people.AddRange(Credited(c.Narrators).Select(n => new PersonInfo { Name = n, Type = PersonKind.Narrator }));
        return people;
    }
}
