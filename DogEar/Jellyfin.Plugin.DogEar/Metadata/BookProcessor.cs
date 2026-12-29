using System;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Library;
using MediaBrowser.Controller.Chapters;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;
using Book = Jellyfin.Plugin.DogEar.Library.Book;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Fills in what Jellyfin's own pipeline doesn't cover for one book: metadata and cover for multi-file book folders,
/// and chapters from .cue / chapters.txt side-cars (or Audible). Used by the scheduled task and the real-time watcher.
/// </summary>
public sealed class BookProcessor
{
    private readonly BookMetadataService _metadata;
    private readonly BookOverrides _overrides;
    private readonly IChapterManager _chapters;
    private readonly ScanState _state;
    private readonly ILogger<BookProcessor> _logger;
    private readonly SemaphoreSlim _gate = new(1, 1);

    // Work a source couldn't be asked for: a book's attempt, a file's chapters (its id and stamp). That says nothing of the
    // book, so it isn't kept in ScanState, but it is left alone until the scheduled task's next run (AskFailedAgain), a day
    // at most, or a restart: a source that is down or out of quota for days isn't asked for every book on each of Jellyfin's
    // library scans, every 12 hours (RefreshMediaLibraryTask.cs v12.4 line 52).
    private readonly Storage.ExpiringCache<string, bool> _unasked = new(TimeSpan.FromDays(1), 10_000, StringComparer.Ordinal);

    public BookProcessor(BookMetadataService metadata, BookOverrides overrides, IChapterManager chapters, ScanState state, ILogger<BookProcessor> logger)
    {
        _metadata = metadata;
        _overrides = overrides;
        _chapters = chapters;
        _state = state;
        _logger = logger;
    }

    /// <summary>Asks again, from here on, for what a source couldn't be asked for before.</summary>
    public void AskFailedAgain()
    {
        _unasked.Clear();
        DownHosts.AskAgain();
    }

    /// <summary>
    /// Processes one book. Returns true when metadata was matched and applied.
    /// </summary>
    public async Task<bool> ProcessAsync(Book book, bool overwrite, CancellationToken ct)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await FillChaptersAsync(book, ct).ConfigureAwait(false);

            var matched = await FillMetadataAsync(book, overwrite, ct).ConfigureAwait(false);
            if (matched)
            {
                await Task.Delay(250, ct).ConfigureAwait(false); // be polite to free services
            }

            return matched;
        }
        finally
        {
            _gate.Release();
        }
    }

    /// <summary>
    /// Multi-file books are plain folders, which Jellyfin's AudioBook providers never see. Single-file books are left
    /// to the normal pipeline (enable the "DogEar" fetcher on the library), but for one whose search there failed because a
    /// source couldn't be asked, or found nothing with other settings (<see cref="ScanState.SearchAgain"/>): it is looked up
    /// again here until the sources answer, and only what it lacks is filled in (and its title, with "Use online titles" on, as for any book): nothing tells what its tags gave from what was edited, or another provider's.
    /// Known limit: so a tag's genre and author stay until a refresh in Jellyfin that replaces all metadata.
    /// </summary>
    public async Task<bool> FillMetadataAsync(Book book, bool overwrite, CancellationToken ct)
    {
        var item = book.Representative;
        var settings = BookMetadataService.SearchSettings;
        // A book locked in Jellyfin since is left alone, as Jellyfin's own refresh leaves it, and one whose library has had
        // DogEar switched off.
        if (item.IsLocked || (item is not Folder && (!_state.SearchAgain(book.Key, settings, item.HasProviderId(ProviderKeys.Match)) || !_metadata.FetchesFor(item))))
        {
            return false;
        }

        overwrite &= item is Folder;

        // Decided on the index's item, which most books pass without a read of Jellyfin's; the match is written on the
        // item as Jellyfin has it then (ApplyAsync), where this is asked again, and that item tells whether it is
        // complete now.
        static bool Complete(BaseItem i) => i.HasProviderId(ProviderKeys.Match) && !string.IsNullOrWhiteSpace(i.Overview) && i.HasImage(ImageType.Primary, 0);
        if (!overwrite && Complete(item))
        {
            _state.ClearSearch(book.Key);
            return await AddNarratorsAsync(book, ct).ConfigureAwait(false);
        }

        // A book that found nothing last time is left alone for a while (unless its title or author, or the settings it is
        // searched with, changed).
        var attempt = string.Join('|', book.Key, book.Title, book.Author, settings);
        if (!overwrite && AskedLately(attempt))
        {
            return false;
        }

        var complete = Complete(item);
        var lockedMeanwhile = false;
        if (await FindMatchAsync(book, attempt, ct).ConfigureAwait(false) is not { } found)
        {
            return false;
        }

        var (c, answered) = found;
        if (c is not null)
        {
            // A cover an admin uploaded or set from a URL stays, even with "overwrite" on, and so does an ASIN an admin
            // edited: both are asked again when the match is written, so one set during the lookup or the cover's
            // download counts (the edit endpoints don't wait for the gate). So is whether the match is still wanted: it
            // was chosen from the book's match as the lookup began, so not when an Identify has chosen another since,
            // nor, in Fill mode, once the book is complete.
            var lookedUp = item.GetProviderId(ProviderKeys.Match);
            await _metadata.ApplyAsync(item, c, overwrite ? ApplyMode.Overwrite : ApplyMode.Fill, ct,
                keepCover: () => _overrides.Get(book.Key) is { HasOwnCover: true }, keepAsin: () => _overrides.Get(book.Key) is { HasItemEdits: true },
                keepYear: () => _overrides.Get(book.Key) is { Year: not null },
                stillWanted: current =>
                {
                    complete = Complete(current);
                    lockedMeanwhile = current.IsLocked;
                    return current.GetProviderId(ProviderKeys.Match) == lookedUp && (overwrite || !complete) && !lockedMeanwhile;
                },
                saved: (current, _) => complete = Complete(current),
                // The rest of the match is in, but the book isn't done: its cover is asked for again with the unasked ones.
                coverUnasked: () => answered = false).ConfigureAwait(false);
        }

        if (lockedMeanwhile)
        {
            return false; // looked up again once unlocked
        }

        NoteSearch(book, attempt, settings, matched: c is not null, done: answered || complete, complete);

        return c is not null;
    }

    // What is kept of a book's search, for the next pass: whether it is asked again, and when. done: nothing is left to ask.
    private void NoteSearch(Book book, string attempt, string settings, bool matched, bool done, bool complete)
    {
        if (done)
        {
            _state.MarkTried(attempt, complete);
            if (!matched && book.Representative is not Folder)
            {
                _state.MarkUnmatched(book.Key, settings);
            }
            else
            {
                _state.ClearSearch(book.Key);
            }
        }
        else
        {
            _unasked.Set(attempt, true);
            if (matched && book.Representative is not Folder)
            {
                _state.MarkSearchFailed(book.Key); // matched now, but not wholly: to be asked for whatever the settings
            }
        }
    }

    private bool AskedLately(string attempt) => _state.TriedRecently(attempt) || _unasked.TryGet(attempt, out _);

    // The narrators of a book that has all else, matched before they were kept. A match whose record names none, or is gone,
    // is asked for again after a while, or once the region changes.
    private async Task<bool> AddNarratorsAsync(Book book, CancellationToken ct)
    {
        if (!_metadata.LacksNarrators(book.Representative))
        {
            return false;
        }

        var attempt = string.Join('|', book.Key, "narrators", book.Representative.GetProviderId(ProviderKeys.Match), Regions.Code);
        if (AskedLately(attempt))
        {
            return false;
        }

        try
        {
            var known = await _metadata.AddNarratorsAsync(book.Representative, ct).ConfigureAwait(false);
            _state.MarkTried(attempt, known);
            return known;
        }
        catch (SourceUnavailableException ex)
        {
            _logger.LogDebug(ex, "The narrators of '{Title}' couldn't be asked for", book.Title);
            _unasked.Set(attempt, true);
            return false;
        }
    }

    // The book's best match (null: none), and whether every source answered; null when the match it has couldn't be asked.
    private async Task<(BookCandidate? Best, bool Answered)?> FindMatchAsync(Book book, string attempt, CancellationToken ct)
    {
        try
        {
            return await _metadata.FindBestAsync(book.SearchTitle, book.Author, book.Representative.ProviderIds, ct).ConfigureAwait(false);
        }
        catch (SourceUnavailableException ex)
        {
            _logger.LogDebug(ex, "The match of '{Title}' couldn't be asked; left as it is", book.Title);
            _unasked.Set(attempt, true);
            return null;
        }
    }

    public async Task FillChaptersAsync(Book book, CancellationToken ct)
    {
        // A book's files usually share one folder: read its time once. The daily scan visits every file, so the
        // in-memory "already looked" check comes before the database query for embedded chapters.
        var folderTimes = new Dictionary<string, long>(StringComparer.Ordinal);
        book.Representative.TryGetProviderId(ProviderKeys.Audible, out var bookAsin);
        var region = AskedRegion(book, bookAsin);
        var edits = EditedMarks(book);
        if (edits is not { Count: > 0 } && !Plugin.Config.ReadSidecarChapters && !Plugin.Config.UseAudibleChapters)
        {
            return;
        }

        for (var fi = 0; fi < book.Files.Count; fi++)
        {
            var file = book.Files[fi];
            if (string.IsNullOrEmpty(file.Path))
            {
                continue;
            }

            // An edited file is compared on every scan (only edited files, and only a read unless they differ): a save
            // into Jellyfin that failed, or Jellyfin reading the file's own chapters again, is put right.
            if (edits?.ContainsKey(fi) == true)
            {
                try
                {
                    KeepEditedChapters(book, fi, file);
                }
                catch (Exception ex)
                {
                    _logger.LogDebug(ex, "Could not keep the edited chapters of {Name}", file.Name);
                }

                continue;
            }

            // Already looked, and neither the file, its folder (a side-car added), its side-cars, the ASIN nor the region it is
            // asked in changed since.
            var folderTime = FolderTime(folderTimes, file.Path);
            var sidecars = SidecarTimes(file.Path, book.Files.Count == 1);
            var stamp = ChapterStamp(file, folderTime, bookAsin, region) + sidecars;
            var look = file.Id + "|" + stamp;
            string Earlier() => ChapterStamp(file, folderTime, bookAsin); // as before the region counted, and side-cars
            // A stamp from before the region counted stands while a side-car can't be read, or Audible's chapters would take
            // the place of that side-car's.
            var checkedBefore = _state.ChaptersChecked(file.Id, stamp)
                || (sidecars.Contains(ScanState.Unknown, StringComparison.Ordinal) && _state.ChaptersChecked(file.Id, Earlier() + sidecars));
            if (checkedBefore || _unasked.TryGet(look, out _))
            {
                continue;
            }

            // A version up to 0.10.0.0 looked at the file with this side-car beside it: its stamps don't name side-cars
            // (nor the region), and one added since would have moved the folder's time.
            var readByEarlier = _state.ChaptersChecked(file.Id, Earlier());
            try
            {
                await FillFileChaptersAsync(book, fi, bookAsin, readByEarlier, ct).ConfigureAwait(false);
            }
            catch (SourceUnavailableException ex)
            {
                _logger.LogDebug(ex, "Audible's chapters couldn't be asked for {Name}", file.Name);
                _unasked.Set(look, true);
                continue;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _logger.LogDebug(ex, "Could not read chapters for {Name}", file.Name);
            }

            // Marked once the look is over (a cancelled one, or one Audible couldn't be asked in, is retried; any other
            // failed one isn't repeated).
            _state.MarkChaptersChecked(file.Id, stamp);
        }
    }

    // The book's chapter edits, by file, as saved now (read again under BookOverrides.ChapterSaves where it saves).
    private Dictionary<int, IReadOnlyList<ChapterMark>>? EditedMarks(Book book) => _overrides.Get(book.Key)?.ChaptersFor(book)?.Marks;

    // An admin edited the file's chapters: no side-car or Audible read replaces them, and when Jellyfin has read the
    // file's own again (the file changed, or the book was renamed into new items) the edit goes back in. The edit is read
    // again and put back under BookOverrides.ChapterSaves: an editor's save landing meanwhile isn't overwritten.
    private void KeepEditedChapters(Book book, int fi, BaseItem file)
    {
        lock (_overrides.ChapterSaves)
        {
            if (EditedMarks(book) is not { } edits || !edits.TryGetValue(fi, out var marks))
            {
                return;
            }

            var stored = _chapters.GetChapters(file.Id);
            if (!stored.Select(c => (c.StartPositionTicks, c.Name)).SequenceEqual(marks.Select(m => (m.Start, (string?)m.Title))))
            {
                _chapters.SaveChapters(file, marks.Select(m => m.ToInfo()).ToList());
                BookService.ChaptersChanged();
                _logger.LogInformation("DogEar: put back the edited chapters of '{Name}'", file.Name);
            }
        }
    }

    private async Task FillFileChaptersAsync(Book book, int fi, string? bookAsin, bool readByEarlier, CancellationToken ct)
    {
        var file = book.Files[fi];
        IReadOnlyList<ParsedChapter> parsed = Array.Empty<ParsedChapter>();
        if (Plugin.Config.ReadSidecarChapters)
        {
            parsed = ReadSidecar(file.Path, book.Files.Count == 1, SidecarText.Decode);
        }

        var fromSidecar = parsed.Count > 1;
        var infos = ToInfos(parsed, file);
        var stored = _chapters.GetChapters(file.Id);
        // Imports are on record only since 0.10.0.0: chapters an earlier version saw beside a side-car that equals them, as it
        // read side-cars, are likely its import, so a correction of the side-car is read. They may also be the file's own
        // markers, so nothing else replaces them (dogear-limit-earlier-imports).
        if (readByEarlier && fromSidecar && stored.Count > 1
            && ScanState.SameChapters(stored, ToInfos(ReadSidecar(file.Path, book.Files.Count == 1, SidecarText.AsUtf8), file)))
        {
            _state.MarkChaptersLikeSidecar(file.Id, stored);
        }

        if (stored.Count > 1 && ScanState.SameChapters(stored, infos))
        {
            return; // nothing to save
        }

        if (!Replaceable(file, stored, fromSidecar))
        {
            return;
        }

        if (!fromSidecar && AsksAudible(book, bookAsin))
        {
            infos = ToInfos(await FromAudibleAsync(bookAsin, file.RunTimeTicks ?? 0, ct).ConfigureAwait(false), file);
        }

        if (infos.Count < 2)
        {
            return;
        }

        // Saved under BookOverrides.ChapterSaves, once no chapter edit of the file and no chapters of its own have come
        // since the read: an editor's save landing during the side-car's or Audible's read isn't overwritten.
        lock (_overrides.ChapterSaves)
        {
            if (EditedMarks(book)?.ContainsKey(fi) == true || !Replaceable(file, _chapters.GetChapters(file.Id), fromSidecar))
            {
                return;
            }

            _chapters.SaveChapters(file, infos);
            _state.MarkChaptersImported(file.Id, infos);
        }

        BookService.ChaptersChanged();
        _logger.LogInformation("DogEar: saved {Count} chapters for '{Name}'", infos.Count, file.Name);
    }

    private static List<ChapterInfo> ToInfos(IReadOnlyList<ParsedChapter> parsed, BaseItem file)
    {
        var runtime = file.RunTimeTicks ?? long.MaxValue;
        return parsed.Where(p => p.StartTicks < runtime)
            .Select(p => new ChapterInfo { StartPositionTicks = p.StartTicks, Name = p.Title })
            .ToList();
    }

    // Whether the file's chapters in Jellyfin may be replaced by imported ones: none of its own (embedded chapters win),
    // or those DogEar imported itself, which give way to a side-car corrected since. Those it likely imported give way to a
    // side-car only.
    private bool Replaceable(BaseItem file, IReadOnlyList<ChapterInfo> stored, bool bySidecar) =>
        stored.Count < 2 || _state.ChaptersImported(file.Id, stored) || (bySidecar && _state.ChaptersLikeSidecar(file.Id, stored));

    private static string ChapterStamp(BaseItem file, long folderTicks, string? asin, string region = "") =>
        string.Join(':', folderTicks, file.DateModified.Ticks, file.RunTimeTicks ?? 0, asin + region, Plugin.Config.ReadSidecarChapters, Plugin.Config.UseAudibleChapters);

    // Whether Audible is asked for the chapters of the book's file, when nothing nearer has them.
    private static bool AsksAudible(Book book, [NotNullWhen(true)] string? asin) =>
        Plugin.Config.UseAudibleChapters && book.Files.Count == 1 && !string.IsNullOrWhiteSpace(asin);

    // The region Audible is asked in, for the stamp. Left out where it isn't asked, and for the default, so those files'
    // stamps from before it counted stand, and they aren't looked at (nor Audible asked) again.
    private static string AskedRegion(Book book, string? asin) =>
        AsksAudible(book, asin) && Regions.Code != Regions.Default ? "@" + Regions.Code : string.Empty;

    private static long FolderTime(Dictionary<string, long> seen, string filePath)
    {
        var dir = Path.GetDirectoryName(filePath) ?? string.Empty;
        if (!seen.TryGetValue(dir, out var ticks))
        {
            try
            {
                ticks = dir.Length == 0 ? 0 : Directory.GetLastWriteTimeUtc(dir).Ticks;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                ticks = 0;
            }

            seen[dir] = ticks;
        }

        return ticks;
    }

    // The times of the file's side-cars, for its stamp, each after a ':'. Most editors save a corrected one in place, which
    // leaves the folder's own time as it was. Empty when it has none, so the stamps kept from before side-cars counted
    // stand, and those files aren't looked at (nor Audible asked) again.
    // Each is opened for its time, as reading it would: that follows links, and one that can't be read now (a link to a
    // mount that is down, a file being saved) is Unknown.
    private string SidecarTimes(string audioPath, bool onlyFileInBook)
    {
        var times = string.Empty;
        if (!Plugin.Config.ReadSidecarChapters)
        {
            return times;
        }

        foreach (var path in SidecarPaths(audioPath, onlyFileInBook))
        {
            var time = ScanState.Unknown;
            try
            {
                using var file = File.OpenHandle(path);
                time = File.GetLastWriteTimeUtc(file).Ticks.ToString(CultureInfo.InvariantCulture);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                _logger.LogDebug(ex, "Could not open {Path}", path);
            }

            times += ":" + time;
        }

        return times;
    }

    private async Task<IReadOnlyList<ParsedChapter>> FromAudibleAsync(string asin, long runtimeTicks, CancellationToken ct)
    {
        var chapters = await _metadata.Audible.GetChaptersAsync(asin, ct).ConfigureAwait(false);
        if (chapters.Count < 2 || runtimeTicks <= 0)
        {
            return Array.Empty<ParsedChapter>();
        }

        // Only trust Audible timings when the file is the same edition (last chapter starts well inside the file).
        var lastStart = TimeSpan.FromMilliseconds(chapters[^1].StartMs).Ticks;
        if (lastStart >= runtimeTicks || lastStart < runtimeTicks * 0.8)
        {
            _logger.LogDebug("Audible chapters for {Asin} don't fit this file's runtime; skipped", asin);
            return Array.Empty<ParsedChapter>();
        }

        return chapters.Select(c => new ParsedChapter(TimeSpan.FromMilliseconds(c.StartMs).Ticks, c.Title)).ToList();
    }

    // A file's side-cars, in the order they are tried.
    private IEnumerable<string> SidecarPaths(string audioPath, bool onlyFileInBook)
    {
        var dir = Path.GetDirectoryName(audioPath);
        if (dir is null || !Directory.Exists(dir))
        {
            return Array.Empty<string>();
        }

        var stem = Path.GetFileNameWithoutExtension(audioPath);
        var candidates = new List<string>
        {
            Path.Combine(dir, stem + ".cue"),
            Path.Combine(dir, stem + ".chapters.txt"),
            Path.Combine(dir, stem + ".txt")
        };

        if (onlyFileInBook)
        {
            candidates.Add(Path.Combine(dir, "chapters.txt"));
            try
            {
                var cues = Directory.GetFiles(dir, "*.cue");
                if (cues.Length == 1)
                {
                    candidates.Add(cues[0]);
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                _logger.LogDebug(ex, "Could not list {Folder}", dir);
            }
        }

        return candidates.Distinct().Where(File.Exists);
    }

    private IReadOnlyList<ParsedChapter> ReadSidecar(string audioPath, bool onlyFileInBook, Func<byte[], string> decode)
    {
        foreach (var path in SidecarPaths(audioPath, onlyFileInBook))
        {
            try
            {
                if (new FileInfo(path).Length > 1_000_000)
                {
                    continue;
                }

                var text = decode(File.ReadAllBytes(path));
                var parsed = path.EndsWith(".cue", StringComparison.OrdinalIgnoreCase)
                    ? ChapterFileParser.ParseCue(text)
                    : ChapterFileParser.ParseText(text);
                if (parsed.Count > 1)
                {
                    return parsed;
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                _logger.LogDebug(ex, "Could not read {Path}", path);
            }
        }

        return Array.Empty<ParsedChapter>();
    }
}
