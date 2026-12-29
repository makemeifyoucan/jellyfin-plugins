using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Runtime.ExceptionServices;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data.Enums;
using Jellyfin.Plugin.DogEar.Api;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Metadata and chapter edits, and covers (admins). Edits are kept with the plugin so they survive a rename of the book.
/// </summary>
public sealed partial class BookService
{
    /// <summary>The most chapters a book's edit may have.</summary>
    public const int MaxChapters = 2000;

    /// <summary>Asked before a chapter edit is saved: why it can't be now, or null (M4bCombiner).</summary>
    public event Func<Book, string?>? ChaptersHeld;

    /// <summary>Asked before a play is planned or a match picked: whether the book's files are being changed (M4bCombiner).</summary>
    public event Func<Book, bool>? FilesHeld;

    /// <summary>Asked when Jellyfin has made a book's item again (<see cref="RecordMoves"/>).</summary>
    public event Func<Book, bool>? RecordAwaited;

    /// <summary>Whether the book's record has still to follow it to files DogEar has made (M4bCombiner.MoveEdits).</summary>
    public bool RecordMoves(Book book) => RecordAwaited?.Invoke(book) == true;

    /// <summary>Whether the book's files are being changed, the new ones not all listed and measured yet.</summary>
    public bool FilesChanging(Book book) => FilesHeld?.Invoke(book) == true;

    private const string ChaptersEditedSince = "The chapters changed while these were edited (another save, or a convert): reload the book and edit them again.";

    /// <summary>The shortest chapter an edit can make: a chapter it adds or moves is at least this far from its neighbours.</summary>
    public static readonly long MinChapterTicks = TimeSpan.FromSeconds(2).Ticks;

    /// <summary>
    /// What the edit dialog shows, and sends back whole at Save. So narrators Jellyfin can't give now (its database busy) are
    /// a failure here, not none, which Save would keep. A book of several files has the ones its page shows
    /// (<see cref="ReadNarrators"/>), and so for its description and genres, its files' where its own item has none
    /// (<see cref="OverviewOf"/>): shown as empty, they couldn't be changed or emptied, and Save kept them as none.
    /// </summary>
    public EditInfoDto GetEditInfo(Book book)
    {
        var rep = book.Representative;
        var o = _overrides.Get(book.Key);
        var owed = o?.OwedDetails; // the item has none of them yet (OverviewOf)
        return new EditInfoDto
        {
            ItemId = rep.Id,
            Title = book.Title,
            FolderTitle = book.FolderTitle,
            Author = book.Author,
            Series = book.Series,
            SeriesIndex = book.SeriesIndex,
            Year = book.Year,
            Overview = Metadata.TextMatch.PlainText(OverviewOf(book)),
            Genres = GenresOf(book),
            Publisher = owed is null ? rep.Studios?.FirstOrDefault() : owed.Publisher,
            Narrators = !rep.SupportsPeople ? ReadNarrators(book)
                : owed?.Narrators ?? NarratorsIn(_library.GetPeople(rep)), // the item's, also when changed in Jellyfin since the edit
            Asin = owed is null ? rep.GetProviderId(Metadata.ProviderKeys.Audible) : owed.Asin,
            HasOverrides = o is not null
        };
    }

    /// <summary>
    /// Saves edits: layout fields as overrides, everything else onto the Jellyfin item (locked so refreshes keep them).
    /// The whole edit is also kept with the override so it can be re-applied if a rename re-creates the item.
    /// </summary>
    public async Task EditAsync(Book book, EditRequest req, CancellationToken ct)
    {
        try
        {
            // The edit is recorded in its write, before the item is saved (ItemWrites): an Identify writing meanwhile
            // forgets the edits made before it, not this one, which is written after it; and a save Jellyfin fails
            // still leaves the edit recorded. A request cut off before its write starts saves nothing (ItemWrites).
            await SaveOrOweAsync(book, RecordParts.Edit, async item =>
            {
                await ApplyItemEditsAsync(item, book, RecordEdit(book, req)).ConfigureAwait(false);
                await item.UpdateToRepositoryAsync(ItemUpdateType.MetadataEdit, CancellationToken.None).ConfigureAwait(false);
            }, ct: ct).ConfigureAwait(false);
        }
        finally
        {
            _index.Invalidate(); // the saved edit shows in the plugin's pages even when Jellyfin couldn't save the item
        }
    }

    // Saves the edit with the plugin, so a rename or a conversion puts it back (ReapplyAsync), and returns it.
    private BookOverride RecordEdit(Book book, EditRequest req)
    {
        // The dialog showed the description as text (GetEditInfo). Not changed there, it keeps its HTML: Jellyfin's page
        // renders that, and a combine writes it to the tag.
        var description = OverviewOf(book);
        var overview = Metadata.TextMatch.FromPlainText(req.Overview, description);
        var shown = (
            Overview: !string.IsNullOrWhiteSpace(description),
            Genres: GenresOf(book).Length > 0,
            Narrators: TryNarrators(book, _library.GetPeople) is not { Length: 0 }); // not known now: taken as shown, as the dialog could read them
        BringRecord(book); // after the read above: the dialog showed the item without it

        // The fields an edit doesn't touch (cover, chapters) stay as they are, also when they change meanwhile (Update).
        return _overrides.Update(book.Key, had => Edited(had ?? new BookOverride(), book, req, overview, shown))!; // never null: Edited returns it
    }

    /// <summary>Gets or sets the books as the last pass over renamed ones left them (<see cref="RenameTracker"/>); null before the first.</summary>
    internal SeenBooks? Seen
    {
        get => _seen;
        set => _seen = value;
    }

    private volatile SeenBooks? _seen;

    /// <summary>
    /// Whether an admin's change to the book has to wait: it may be a renamed one whose record is still at its old path, and
    /// nothing tells yet, its files' tags changed too (<see cref="BringRecord"/> can't). A record the change started here would
    /// keep that one from following. So may a change to one that is where such a book was, whose record that is. Jellyfin has
    /// to read its files first, or DogEar's pass, which follows a change in the library at once, to look at them.
    /// </summary>
    public bool RecordWaits(Book book)
    {
        if (Seen is not { } seen)
        {
            return false;
        }

        if (HasRecord(book.Key))
        {
            return seen.Waiting.Contains(book.Key);
        }

        if (seen.MayBe.TryGetValue(book.Id, out var was) && was.Any(HasRecord))
        {
            return true;
        }

        if (!seen.CanHaveMoved(book.Id))
        {
            return false;
        }

        var listed = _index.GetBooks().Select(b => b.Key).ToHashSet(StringComparer.Ordinal);
        return seen.Paths.Any(path => !listed.Contains(path) && HasRecord(path)) && LeftRecord(book) is null;

        bool HasRecord(string path) => _overrides.Get(path) is not null;
    }

    // Brings the record of a renamed or moved book here from its old path, before an admin's change to the book: a record
    // the change starts here would keep that one from following (RenameTracker.MoveOverrides), its title, chapters, cover
    // and match with it.
    // Limit: while Jellyfin still lists the renamed book where it was, its record stays there (dogear-limit-edits-put-back).
    private void BringRecord(Book book)
    {
        if (_overrides.Get(book.Key) is null && LeftRecord(book) is { } path)
        {
            _overrides.Rekey(path, book.Key);
            ChaptersChanged(); // its title and chapters are the record's from now on, whatever becomes of the change
            _index.Invalidate();
        }
    }

    // The old path of a book's record. As that pass does, by the files' keys as they are now: of a book that isn't listed any
    // more and is gone from there, whose file can only be this book's. And one record: of two, it can't be told which is. Not
    // for one that was there all along, a copy of the book that went, nor the record of one that waits.
    private string? LeftRecord(Book book)
    {
        var seen = Seen;
        if (seen?.CanHaveMoved(book.Id) == false)
        {
            return null;
        }

        var books = _index.GetBooks();
        var listed = books.Select(b => b.Key).ToHashSet(StringComparer.Ordinal);
        var files = books.SelectMany(b => b.Files.Zip(b.Keys)).Where(f => f.Second is not null).Select(f => (f.First.Id, Key: f.Second!)).ToLookup(f => f.Key.Size); // ! : filtered
        var left = _overrides.All(path => !listed.Contains(path) && seen?.Waiting.Contains(path) != true)
            .Where(kv => kv.Value.FirstFile is { } first && RenameTracker.Match(files[first.Size].ToList(), first) is { } id && book.IndexOf(id) >= 0
                && RenameTracker.HasLeft(kv.Key, first, book))
            .ToList();
        return left is [var (path, _)] ? path : null;
    }

    private static BookOverride Edited(BookOverride o, Book book, EditRequest req, string? overview, (bool Overview, bool Genres, bool Narrators) shown)
    {
        // Each layout field is kept only where it differs from what the folders give, so a later rename of the author's
        // or the series' folder still shows: the edit dialog sends them all, whatever was changed. A record that pinned
        // them before is cleared at the book's next edit.
        o.Title = Changed(req.Title, book.FolderTitle);
        o.Author = Changed(req.Author, book.FolderAuthor ?? string.Empty);
        var series = req.Series?.Trim(); // "" = no series
        // A series the folders don't give is the item's own, which an edit writes: one the record keeps already stays
        // kept while the edit sends it unchanged, else a refresh of the item would take it away.
        var keptAlready = !book.SeriesFromFolders && series is not null && string.Equals(series, o.Series, StringComparison.Ordinal);
        o.Series = series is null || (!keptAlready && string.Equals(series, book.FolderSeries ?? string.Empty, StringComparison.Ordinal)) ? null : series;
        // A series of the edit's own keeps its number with it; in the folder's series, a number that differs. A number
        // the folders give, emptied, is kept as emptied (BookOverride.NoNumber), else the folders' would show again.
        o.SeriesIndex = o.Series is { Length: > 0 } || req.SeriesIndex != book.FolderSeriesIndex
            ? req.SeriesIndex ?? (book.FolderSeriesIndex is null ? null : BookOverride.NoNumber)
            : null;
        // Emptied, the year stays empty; left empty on a book without one, a year found later still shows.
        o.Year = req.Year ?? (book.Year is not null || o.Year == 0 ? 0 : null);
        o.HasItemEdits = true;
        if (o.PutBackSince is not null)
        {
            // Another edit: owed with the cover, if that still is, should Jellyfin not save this one. Under a mark of its
            // own, or the cover's put-back, under way now, would settle it unwritten.
            o.Owe(RecordParts.Edit);
        }

        o.Overview = overview;
        o.Genres = Names(req.Genres);
        // Emptied, what the book showed stays empty, and what its files give; left empty on a book that showed none, what its
        // files are given later still shows (as the year above). An item's own "" hides its files' description.
        o.OverviewEmptied = o.Overview is null && (shown.Overview || o.OverviewEmptied || FilesOverview(book, book.Files) is not null);
        o.GenresEmptied = o.Genres.Length == 0 && (shown.Genres || o.GenresEmptied);
        o.Narrators = Names(req.Narrators); // each whole: a name can hold a comma, and the dialog splits those typed
        o.NarratorsEmptied = o.Narrators.Length == 0 && (shown.Narrators || o.NarratorsEmptied);
        o.Publisher = Trimmed(req.Publisher);
        o.Asin = Trimmed(req.Asin)?.ToUpperInvariant();
        o.TieTo(book.KeyAt(0), replace: true);
        return o;
    }

    /// <summary>
    /// Gets or sets how long a match, an edit and a cover owed to a book's item (<see cref="BookOverride.PutBackSince"/>) are
    /// tried: a cover's address that is down for longer isn't asked at every change in the library for good.
    /// </summary>
    public static TimeSpan PutBackFor { get; set; } = TimeSpan.FromDays(7);

    /// <summary>
    /// Puts a picked match, a stored edit and a cover back onto a book whose Jellyfin item was re-created, e.g. after a
    /// rename. Whole once started, so it takes no token: they are written whatever happens to the caller (a cover's
    /// download ends at the sources' timeout: <see cref="Metadata.CoverDownloader"/>).
    /// What Jellyfin or the cover's address refuses is thrown, and the record's mark that they are owed stays:
    /// RenameTracker's next pass tries again. The mark is taken once Jellyfin has them, and at a try that fails after
    /// <see cref="PutBackFor"/>, which isn't thrown. It used to be one try, logged: a database busy with the scan that
    /// found the rename, or an address down just then, left Jellyfin's item without them for good
    /// (dogear-bug-edits-not-put-back, case 2).
    /// False while what is owed waits for Jellyfin to be done with the item (<see cref="OverwriteMayCome"/>): nothing is
    /// written then, or, when a scan has started during the write, it is written again after that scan.
    /// </summary>
    public async Task<bool> ReapplyAsync(Book book, BookOverride o)
    {
        if (Waits(book, o))
        {
            return false;
        }

        try
        {
            await PutBackAsync(book, o).ConfigureAwait(false);
            return Settle(book, o, now => now.NothingOwed());
        }
        catch (Exception ex) when (o.PutBackSince is { } since && DateTime.UtcNow - since >= PutBackFor)
        {
            if (!Settle(book, o, now => now.NothingOwed()))
            {
                throw;
            }

            _logger.LogWarning(ex, "DogEar: the edits of '{Title}' couldn't be put back on its item in Jellyfin since {Since:u}: it stops trying", book.Title, since);
            return true;
        }
    }

    // Whether what is owed to the book's item can't be put on it for good yet.
    private bool Waits(Book book, BookOverride o) =>
        o.PutBackSince is { } since && OverwriteMayCome(book.Representative, since);

    // Whether Jellyfin may still save an older copy of the item over what is written to it now. Its scan refreshes each
    // item from the object it made or loaded it as, and saves that whole object, at the refresh's start and at its end
    // (MediaBrowser.Providers/Manager/MetadataService.cs v12.4 lines 154-156 and 223), over what was written to the item since: a folder's items are all loaded, then refreshed one
    // after another, each after everything under the ones before it (MediaBrowser.Controller/Entities/Folder.cs lines
    // 809 and 868). Seen live on 12.4: a library of 64 books added again, the edit put back 5 s into the scan and the
    // book's folder refreshed 11 s later: the description and genres were gone, with nothing owed any more. A book that
    // Jellyfin has had for long is no safer: edited in the dialog during a scan and given a cover, its edit was gone after
    // it (dogear-bug-edit-during-scan): Jellyfin refreshes a folder whose date has changed (BaseItem.cs line 1754), as a
    // cover saved in it, or a file added, changes it. So may one come:
    // - while Jellyfin refreshes a folder above the item, which it notes from before it loads what is in the folder until
    //   all of it is refreshed (Folder.cs lines 372-397): the folder above every library while a scan reads them
    //   (LibraryManager.cs line 1499), another one for its real-time monitoring or "Refresh metadata". Not for as long
    //   as the scan runs (IsScanRunning): that includes its tasks afterwards, DogEar's own metadata run among them, which
    //   can take hours and overwrite nothing;
    // - until an item just made has been refreshed once, but only for as long as a book's files are waited for
    //   (RenameTracker.ReadWithin): a refresh that failed leaves the date unset (line 221) until the next scan.
    // Not told: a refresh of the book's own item alone, which Jellyfin doesn't note (ProviderManager.cs line 1165 on). It
    // is over in moments, but for a book of one file whose details are looked up online.
    // Nor the longer of two refreshes of the same folder at once: Jellyfin keeps one note for both, and the first to end
    // removes it (ProviderManager.cs lines 1070 and 1086). Both are limits in dogear-limit-edits-put-back.
    // Jellyfin's database busy (a folder above is read from it): one may, and the next pass asks again. A save that has
    // gone through doesn't fail for it.
    private bool OverwriteMayCome(BaseItem item, DateTime since)
    {
        try
        {
            return (item.DateLastRefreshed == DateTime.MinValue && DateTime.UtcNow - since < RenameTracker.ReadWithin)
                || item.GetParents().Any(p => _providers.GetRefreshProgress(p.Id) is not null);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "DogEar couldn't ask Jellyfin whether it is refreshing the folders above '{Name}': what is saved on it is put on it again in a minute", item.Name);
            return true;
        }
    }

    // Runs an admin's save on the item (the edit or a cover, with its record) in one write (ItemWrites). When
    // Jellyfin may save an older copy of the item over it, it is owed to the item too, and RenameTracker's pass puts it
    // on again once that is over; the book's pages show the edit from its record until then. Asked before the save and
    // after it: a scan can end or start meanwhile. (A match picked in Identify asks the same: SavePickAsync.)
    // Limit (dogear-limit-edits-put-back): what Jellyfin's own editor saves on the same part before that is over is
    // replaced by it. Nothing on the item says whether the older copy or the admin has changed it.
    // <paramref name="whenOwed"/> runs in the write once what was saved turns out to be owed, before it is marked so.
    private Task SaveOrOweAsync(Book book, RecordParts part, Func<BaseItem, Task> save, Action? whenOwed = null, CancellationToken ct = default) =>
        ItemWrites.RunAsync(_library, book.Representative, async item =>
        {
            var since = DateTime.UtcNow;
            var mayCome = OverwriteMayCome(item, since);
            await save(item).ConfigureAwait(false);
            if (mayCome || OverwriteMayCome(item, since))
            {
                whenOwed?.Invoke();
                _overrides.Update(book.Key, o =>
                {
                    o?.Owe(part);
                    return o;
                });
            }
        }, ct);

    // Takes from the book's record what is no longer owed to its item. The only place that does, so that nothing stops
    // being owed while Jellyfin may still save an older copy of the item (a scan can have started since the write): false
    // then, with nothing taken. A mark made since the caller read <paramref name="o"/> stays too (the book moved again
    // meanwhile, or more was saved during a scan), and false says that the pass has to come again for it.
    private bool Settle(Book book, BookOverride o, Action<BookOverride> change)
    {
        if (Waits(book, o))
        {
            return false;
        }

        var settled = true;
        _overrides.Update(book.Key, now =>
        {
            if (now?.PutBackSince is null || now.PutBackSince != o.PutBackSince)
            {
                settled = now?.PutBackSince is null;
                return null;
            }

            change(now);
            return now;
        });
        return settled;
    }

    // The match, the edit over it and the cover go on the item in one write with one save at its end, so a put-back that fails part way
    // has changed nothing Jellyfin tells of: an item saved raises ItemUpdated, the index is built again and
    // RenameTracker's pass, which tries what is owed, runs at once, over and over while the rest goes on failing. What
    // the write needs from outside Jellyfin (a cover's download) comes before it, as for every write (ItemWrites). Each
    // is put back as the book's record has it in the write, not as <paramref name="o"/> had it when the caller read
    // it: an edit an Identify has forgotten since, or a cover it has replaced, isn't put back over the match.
    // The match and the edit don't wait for a cover whose address gives no answer, or that can't be saved: they go on the
    // item, the record notes that they have (BookOverride.Owed), so the tries that follow for the cover write nothing until
    // they have it, and the cover's failure is thrown.
    private async Task PutBackAsync(Book book, BookOverride o)
    {
        LeaveOutText(book, o);
        (string? coverFile, string? coverUrl) = o.Owed.HasFlag(RecordParts.Cover) ? (o.CoverFile, o.CoverAddress) : (null, null);
        var copy = _overrides.CoverCopy(coverFile);
        (byte[] Image, string MimeType)? downloaded = null;
        var detailsOwed = o.DetailsOwed;
        Exception? coverFailed = null;
        if (copy is not null && !System.IO.File.Exists(copy))
        {
            copy = null;
        }

        if (coverFile is not null && copy is null && string.IsNullOrEmpty(coverUrl))
        {
            // Nothing to try again with.
            _logger.LogWarning("DogEar: the cover of '{Title}' can't be put back, as the copy kept of it ({Copy}) is gone: upload it again in the book's edit dialog", book.Title, coverFile);
        }
        else if (copy is null && !string.IsNullOrEmpty(coverUrl))
        {
            try
            {
                // A host that has just timed out twice isn't asked now (DownHosts): a later pass asks it.
                if (Uri.TryCreate(coverUrl, UriKind.Absolute, out var address))
                {
                    Metadata.DownHosts.ThrowIfDown(address.Host);
                }

                downloaded = await _covers.DownloadAsync(coverUrl, CancellationToken.None).ConfigureAwait(false);
            }
            catch (System.Net.Http.HttpRequestException ex) when (ex.StatusCode is { } status && Metadata.SourceBase.IsAnswer(status))
            {
                // The address has answered that it gives no image (not found, gone, or something that isn't one, which
                // CoverDownloader throws as not found): asked again, it would say the same.
                _logger.LogWarning(ex, "DogEar: the cover of '{Title}' can't be put back, as its address no longer gives an image: set it again in the book's edit dialog", book.Title);
            }
            catch (Exception ex) when (detailsOwed)
            {
                coverFailed = ex; // no answer: the details alone
            }
        }

        if (detailsOwed || copy is not null || downloaded is not null)
        {
            coverFailed = await WriteBackAsync(book, o, copy, downloaded).ConfigureAwait(false) ?? coverFailed;
        }

        if (coverFailed is not null)
        {
            Settle(book, o, now => now.Owed &= ~(RecordParts.Match | RecordParts.Edit));
            ExceptionDispatchInfo.Throw(coverFailed);
        }
    }

    // A copy that isn't a picture, owed to the item: 0.9.6.0 kept an uploaded cover as text (SaveCoverAsync), which shows as a
    // broken picture. The book has no cover of its own then, and gets its match's: the copy goes, and so does its name, in
    // the record and in <paramref name="o"/>, the caller's copy of it. One that can't be read now is left to the write.
    // Limit (dogear-limit-cover-kept-text-reapplied): on a book that isn't renamed it stays, until a cover is uploaded.
    private void LeaveOutText(Book book, BookOverride o)
    {
        if (!o.Owed.HasFlag(RecordParts.Cover) || o.CoverFile is not { } kept || _overrides.CoverCopy(kept) is not { } copy || !System.IO.File.Exists(copy))
        {
            return;
        }

        try
        {
            var head = new byte[64];
            using var input = System.IO.File.OpenRead(copy);
            if (Metadata.CoverDownloader.StartsAsPicture(head.AsSpan(0, input.ReadAtLeast(head, head.Length, throwOnEndOfStream: false))))
            {
                return;
            }
        }
        catch (Exception ex) when (ex is System.IO.IOException or UnauthorizedAccessException)
        {
            return; // the details mustn't wait for it, and the write that follows says why it can't be read, and is tried again
        }

        _logger.LogWarning("DogEar: the cover of '{Title}' isn't put back, as the copy kept of it ({Copy}) isn't a picture: upload it again in the book's edit dialog", book.Title, kept);
        o.CoverFile = null;
        _overrides.Update(book.Key, now =>
        {
            if (now?.CoverFile != kept)
            {
                return null; // another cover, set since
            }

            now.CoverFile = null;
            return now;
        });
        DeleteCoverCopy(kept);
    }

    // The one write of a put-back (PutBackAsync), with one save at its end. Returns why the cover couldn't be saved, when
    // there are details that go on the item without it.
    private Task<Exception?> WriteBackAsync(Book book, BookOverride o, string? copy, (byte[] Image, string MimeType)? downloaded) =>
        ItemWrites.RunAsync(_library, book.Representative, async item =>
        {
            var now = _overrides.Get(book.Key);
            ItemUpdateType? reason = null;
            if (o.OwedMatch is not null && now?.Match is { } match)
            {
                await Metadata.BookMetadataService.PutPickAsync(_library, item, match, people: !now.HasItemEdits).ConfigureAwait(false);
                reason = ItemUpdateType.MetadataEdit;
            }

            // Over the match, one saved since the caller read the record too.
            if (o.DetailsOwed && now is { HasItemEdits: true })
            {
                await ApplyItemEditsAsync(item, book, now).ConfigureAwait(false);
                reason = ItemUpdateType.MetadataEdit;
            }

            // Not over a cover set since the caller read the record, or a newer Identify's.
            var sameCover = now is not null && (now.HasOwnCover || now.CoverAddress is not null) && now.CoverId == o.CoverId;
            Exception? coverUnsaved = null;
            try
            {
                if (sameCover && (copy is not null || downloaded is not null))
                {
                    await (copy is not null ? SaveCoverCopyAsync(item, copy) : _covers.SaveAsync(item, downloaded!.Value)).ConfigureAwait(false); // ! : one of the two
                    reason = (reason ?? 0) | ItemUpdateType.ImageUpdate;
                }
            }
            catch (Exception ex) when (reason is not null)
            {
                coverUnsaved = ex;
            }

            if (reason is { } changed)
            {
                await item.UpdateToRepositoryAsync(changed, CancellationToken.None).ConfigureAwait(false);

                // Before the details are noted as no longer owed: until then the pages show them from the record, and after it
                // from the index's item, which is still the one from before this write.
                _index.Invalidate();
            }

            return coverUnsaved;
        });

    // Runs once the edit is saved with the plugin (EditAsync, ReapplyAsync), on the item as Jellyfin has it then
    // (ItemWrites), so the item gets all of it, as Jellyfin's own item edit saves it
    // (12.4, `Jellyfin.Api/Controllers/ItemUpdateController.cs:109`). A request cut off part way would stop it at the
    // people, whose save honours the token (`Emby.Server.Implementations/Library/LibraryManager.cs:3747`), with the
    // item changed in memory only and nothing locked.
    // The author and the series the edit keeps only where they differ from the folders' (Edited) are written as the book
    // shows them: the folders' (or the files' tags') when not kept, so the item keeps them. A title it doesn't keep is
    // the folder's: left alone, the item, and Jellyfin's own pages, would go on showing one an edit has emptied. Not the
    // title the book shows, which with online titles on is the item's own, the one an edit has taken back.
    // The caller saves the item, as Jellyfin's own item edit does after it (the put-back with a cover on it too).
    private async Task ApplyItemEditsAsync(BaseItem item, Book book, BookOverride o)
    {
        var title = o.Title ?? book.FolderTitle;
        var author = string.IsNullOrWhiteSpace(o.Author) ? book.FolderAuthor : o.Author;
        var series = o.Series ?? book.FolderSeries;
        var locked = new HashSet<MetadataField>(item.LockedFields ?? Array.Empty<MetadataField>());
        if (!string.IsNullOrWhiteSpace(title))
        {
            item.Name = title.Trim();
            locked.Add(MetadataField.Name);
        }

        item.Overview = o.Overview;
        locked.Add(MetadataField.Overview);
        item.Genres = o.Genres ?? Array.Empty<string>();
        locked.Add(MetadataField.Genres);
        item.Studios = o.Publisher is null ? Array.Empty<string>() : new[] { o.Publisher };
        locked.Add(MetadataField.Studios);
        item.ProductionYear = o.Year == 0 ? null : o.Year ?? item.ProductionYear;
        if (item is AudioBook ab)
        {
            ab.SeriesName = string.IsNullOrWhiteSpace(series) ? null : series;
        }

        Metadata.BookMetadataService.SetOrRemove(item, Metadata.ProviderKeys.Audible, o.Asin, remove: true);

        var people = new List<PersonInfo>();
        if (!string.IsNullOrWhiteSpace(author))
        {
            // An author the edit keeps is split at commas as typed; the folders' isn't: an author folder is often
            // "Last, First" (as TextMatch reads it), one person.
            var names = string.IsNullOrWhiteSpace(o.Author) ? SplitNames(author, ';', '&') : SplitNames(author);
            people.AddRange(names.Select(n => new PersonInfo { Name = n, Type = PersonKind.Author }));
        }

        people.AddRange((o.Narrators ?? Array.Empty<string>()).Select(n => new PersonInfo { Name = n, Type = PersonKind.Narrator }));
        await _library.UpdatePeopleAsync(item, people, CancellationToken.None).ConfigureAwait(false);
        locked.Add(MetadataField.Cast);
        item.LockedFields = locked.ToArray();
    }

    /// <summary>
    /// Saves a match picked in Identify: on the item, as <paramref name="metadata"/> writes one, and in the same write
    /// whole with the plugin, so that it goes on the item Jellyfin makes at a rename or a conversion too
    /// (<see cref="ReapplyAsync"/>). Jellyfin's new item had the match the book finds by itself, or none
    /// (dogear-bug-rename-loses-match). Saved while Jellyfin may still save an older copy of the item over it, it is owed
    /// to the item, as an edit is (<see cref="SaveOrOweAsync"/>). <paramref name="coverCt"/> stops its cover's download alone.
    /// </summary>
    public async Task SavePickAsync(Book book, Metadata.BookCandidate c, Metadata.BookMetadataService metadata, CancellationToken coverCt)
    {
        var (since, mayCome) = (DateTime.UtcNow, false);
        await metadata.ApplyAsync(
            book.Representative,
            c,
            Metadata.ApplyMode.Replace,
            CancellationToken.None,
            coverCt: coverCt,
            stillWanted: item => // asked first in the write
            {
                since = DateTime.UtcNow;
                mayCome = OverwriteMayCome(item, since);
                return true;
            },
            saved: (item, coverSaved) => RecordPick(book, c, coverSaved, mayCome || OverwriteMayCome(item, since))).ConfigureAwait(false);
        _index.Invalidate();
    }

    /// <summary>Keeps a match picked in Identify in the book's record (<see cref="BookOverride.Pick"/>).</summary>
    public void RecordPick(Book book, Metadata.BookCandidate c, bool coverSaved, bool owed)
    {
        BringRecord(book);
        string? copy = null;
        _overrides.Update(book.Key, o =>
        {
            o ??= new BookOverride();
            copy = coverSaved ? o.CoverFile : null; // the match's cover replaced it: the copy would only take up space
            o.Pick(PickedMatch.Of(c, coverSaved), owed);
            o.TieTo(book.KeyAt(0), replace: true);
            return o;
        });
        if (copy is not null)
        {
            DeleteCoverCopy(copy);
        }
    }

    /// <summary>
    /// Saves an admin's chapters for the book: the whole list, as the book page shows it. Each changed file's markers go
    /// into Jellyfin (as side-car chapters do, so every client sees them) and into the book's override, which wins over
    /// what Jellyfin, a side-car file or Audible says later and follows the book through renames. A book whose
    /// chapters are its files can only rename them (kept in the override: the titles come from the file names).
    /// Returns why the list can't be saved, or null.
    /// </summary>
    /// <param name="book">The book.</param>
    /// <param name="chapters">Its chapters from now on.</param>
    /// <param name="from">Its chapters as they were edited from: a page open since before another edit has older ones, and
    /// its list would undo that edit. Null: not told.</param>
    public string? EditChapters(Book book, IReadOnlyList<ChapterEditDto> chapters, IReadOnlyList<ChapterEditDto>? from = null)
    {
        if (ChaptersHeld?.Invoke(book) is { } held)
        {
            return held;
        }

        if (chapters.Count == 0 || chapters.Count > MaxChapters)
        {
            return "A book has between 1 and " + MaxChapters.ToString(CultureInfo.InvariantCulture) + " chapters.";
        }

        if (chapters.Any(c => c.FileIndex < 0 || c.FileIndex >= book.Files.Count))
        {
            return "A chapter is in a file the book doesn't have.";
        }

        if (Enumerable.Range(0, book.Files.Count).Any(fi => chapters.All(c => c.FileIndex != fi)))
        {
            return "Each file keeps at least one chapter.";
        }

        BringRecord(book);
        var record = _overrides.Get(book.Key); // first: a change to the record from here on is seen at the save
        var read = (Chapters: System.Text.Json.JsonSerializer.Serialize(record?.Chapters), record?.FirstFile); // before the edit changes them
        var current = GetChapters(book, out var embedded, out var unread);
        if (unread)
        {
            return ChaptersNotRead; // the files' own markers would be taken for none, and replaced
        }

        if (from is not null && !from.Select(c => (c.FileIndex, c.StartTicks, c.Title)).SequenceEqual(current.Select(c => (c.FileIndex, c.StartTicks, (string?)c.Title))))
        {
            return ChaptersEditedSince;
        }

        var edit = record?.ChaptersFor(book) ?? new ChapterEdit { Files = book.FileKeys() };

        var save = new List<(BaseItem File, IReadOnlyList<ChapterMark> Marks)>();
        var why = book.Files.Count > 1 && !embedded ? EditFileTitles(book, chapters, edit, current) : EditMarks(book, chapters, edit, current, save);
        if ((why ?? SaveChapterEdit(book, read, edit, save)) is { } refused) // saved only when the list was accepted
        {
            return refused;
        }

        ChaptersChanged();
        return null;
    }

    private static string ChapterTitle(ChapterEditDto c, int number) =>
        string.IsNullOrWhiteSpace(c.Title) ? "Chapter " + number.ToString(CultureInfo.InvariantCulture) : TextCut.Chars(c.Title.Trim(), 200);

    // A book whose chapters are its files: only their titles change. Returns why the list can't be saved, or null.
    private static string? EditFileTitles(Book book, IReadOnlyList<ChapterEditDto> chapters, ChapterEdit edit, IReadOnlyList<ChapterDto> current)
    {
        if (chapters.Count != book.Files.Count || chapters.Any(c => c.StartTicks != 0))
        {
            return "This book's chapters are its files: only their titles can change.";
        }

        // Kept: a title given now or before. An emptied one goes back to the file's own, as does one left as the file's.
        var titles = new Dictionary<int, string>();
        foreach (var c in chapters.Where(c => !string.IsNullOrWhiteSpace(c.Title)))
        {
            var title = ChapterTitle(c, 0);
            if (edit.Titles?.ContainsKey(c.FileIndex) == true || title != current[c.FileIndex].Title)
            {
                titles[c.FileIndex] = title;
            }
        }

        edit.Titles = titles;
        return null;
    }

    // Chapters at times within the files: each changed file's markers go into the edit and onto the list to save in
    // Jellyfin (<paramref name="save"/>). Returns why the list can't be saved, or null.
    private static string? EditMarks(Book book, IReadOnlyList<ChapterEditDto> chapters, ChapterEdit edit, IReadOnlyList<ChapterDto> current, List<(BaseItem File, IReadOnlyList<ChapterMark> Marks)> save)
    {
        var number = 0;
        foreach (var g in chapters.GroupBy(c => c.FileIndex).OrderBy(g => g.Key))
        {
            var file = book.Files[g.Key];
            var runtime = file.RunTimeTicks ?? 0;
            if (g.Any(c => c.StartTicks < 0 || (runtime > 0 && c.StartTicks >= runtime)))
            {
                return "A chapter starts past the end of its file.";
            }

            if (g.GroupBy(c => c.StartTicks).Any(s => s.Count() > 1))
            {
                return "Two chapters of a file can't start at the same time.";
            }

            // In time order; the file's first chapter starts at its beginning.
            var marks = g.OrderBy(c => c.StartTicks)
                .Select((c, i) => new ChapterMark { Start = i == 0 ? 0 : c.StartTicks, Title = ChapterTitle(c, ++number) })
                .ToList();
            var had = current.Where(c => c.FileIndex == g.Key).Select(c => (c.StartTicks, c.Title)).ToList();
            if (TooShort(marks, had.Select(c => c.StartTicks).ToHashSet(), runtime) is { } why)
            {
                return why;
            }

            if (!had.SequenceEqual(marks.Select(m => (m.Start, m.Title))))
            {
                (edit.Marks ??= new())[g.Key] = marks;
                save.Add((file, marks));
            }
        }

        return null;
    }

    // Saves a chapter edit built on the record as <paramref name="read"/> had it: the record, then Jellyfin's chapters of
    // the files it changes (<paramref name="save"/>). Returns why it wasn't saved, or null.
    private string? SaveChapterEdit(Book book, (string Chapters, FileKey? FirstFile) read, ChapterEdit edit, List<(BaseItem File, IReadOnlyList<ChapterMark> Marks)> save)
    {
        // Onto the record as it is now: its other fields changed since the edit's read (an Identify's RecordPick, a
        // cover) stay. The chapters are this list's, built on that read, so they are saved only if the record's chapters
        // are still the ones read: another admin's chapter save, or a convert's migration moving them to the new
        // files, landing in between was replaced, keyed to the old files (dogear-bug-chapter-save-races). The record
        // and Jellyfin's chapters are saved in one hold of BookOverrides.ChapterSaves, so two saves reach Jellyfin in
        // the record's order, and a scan's put-back or import doesn't land in between (BookProcessor).
        lock (_overrides.ChapterSaves)
        {
            var changed = false;
            _overrides.Update(book.Key, o =>
            {
                if (!SameChapters(read, o))
                {
                    changed = true;
                    return null;
                }

                o ??= new BookOverride();
                o.Chapters = edit;
                o.TieTo(book.KeyAt(0));
                return o;
            });
            if (changed)
            {
                return ChaptersEditedSince;
            }

            foreach (var (file, marks) in save)
            {
                try
                {
                    _chapters.SaveChapters(file, marks.Select(m => m.ToInfo()).ToList());
                }
                catch (Exception ex)
                {
                    // The book's override still has them: the plugin shows them, and the next scan puts them into Jellyfin
                    // (edited files are compared on every scan).
                    _logger.LogWarning(ex, "DogEar: could not save the chapters of '{Name}' in Jellyfin", file.Name);
                }
            }
        }

        return null;
    }

    // Whether the record still has the chapters an edit was built on, tied to the same first file (a migration moves the
    // tie with the chapters). A tie made since where there was none (a cover's) is the same book's.
    private static bool SameChapters((string Chapters, FileKey? FirstFile) read, BookOverride? now) =>
        read.Chapters == System.Text.Json.JsonSerializer.Serialize(now?.Chapters) && (read.FirstFile is null || read.FirstFile == now?.FirstFile);

    // A chapter the edit adds or moves (a start the file didn't have) must leave itself and the chapter before it at least
    // MinChapterTicks long. A file's own short chapters (embedded or side-car) don't stop other edits.
    private static string? TooShort(List<ChapterMark> marks, HashSet<long> hadStarts, long runtime)
    {
        for (var i = 1; i < marks.Count; i++)
        {
            if (hadStarts.Contains(marks[i].Start))
            {
                continue;
            }

            var end = i + 1 < marks.Count ? marks[i + 1].Start : runtime;
            var near = marks[i].Start - marks[i - 1].Start < MinChapterTicks ? "\"" + marks[i - 1].Title + "\""
                : end > 0 && end - marks[i].Start < MinChapterTicks ? (i + 1 < marks.Count ? "\"" + marks[i + 1].Title + "\"" : "the end of its file")
                : null;
            if (near is not null)
            {
                return "\"" + marks[i].Title + "\" would start less than 2 seconds from " + near + ".";
            }
        }

        return null;
    }

    /// <summary>
    /// Sets an uploaded cover; false (nothing changed or kept) unless it starts as a JPEG, PNG, GIF or WebP image does
    /// (<see cref="ImageExtensionOf"/>). Its type is its bytes', not the request's: a client can name an image type over
    /// any body (jellyfin-web's ApiClient sends a File given as a request's data as text: jellyfin-apiclient 1.11.0,
    /// `src/apiClient.js:103-110`).
    /// </summary>
    public async Task<bool> SaveCoverAsync(Book book, System.IO.Stream image, CancellationToken ct)
    {
        var head = new byte[12];
        var read = await image.ReadAtLeastAsync(head, head.Length, throwOnEndOfStream: false, ct).ConfigureAwait(false);
        if (ImageExtensionOf(head.AsSpan(0, read)) is not { } extension)
        {
            return false;
        }

        // Keep a copy so the cover survives a rename of the book's folder (the override stores its file name). The
        // upload is written straight there and Jellyfin reads it from there, so it is never held in memory whole.
        var copy = NewCoverCopy(extension);
        try
        {
            var output = System.IO.File.Create(copy);
            await using (output.ConfigureAwait(false))
            {
                await output.WriteAsync(head.AsMemory(0, read), ct).ConfigureAwait(false);
                await image.CopyToAsync(output, ct).ConfigureAwait(false);
            }

            await SetCoverAsync(book, copy).ConfigureAwait(false);
        }
        catch
        {
            DeleteCoverCopy(copy); // a failed or cut-off upload leaves no copy behind
            throw;
        }

        _index.Invalidate();
        return true;
    }

    /// <summary>
    /// Sets the image at the address as the cover. A request cut off before Jellyfin has the image (before it starts, or
    /// during the download) changes nothing, so an abandoned download can't land over a cover set after it.
    /// </summary>
    public async Task SaveCoverFromUrlAsync(Book book, string url, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        await SetCoverFromUrlAsync(book, url, ct).ConfigureAwait(false);
        _index.Invalidate();
    }

    /// <summary>
    /// Makes the image file (the plugin's own copy) the book's cover in Jellyfin, on the item as Jellyfin has it then
    /// (<see cref="ItemWrites"/>), with the plugin's record of the cover (by the copy's file name) in the same write: a
    /// scheduled scan that asks whether to keep an admin's cover sees both or neither. Jellyfin writes it and the item
    /// is saved whatever happens to the request, as Jellyfin's own image upload does
    /// (12.4, `Jellyfin.Api/Controllers/ImageController.cs:379-380`): Jellyfin writes the image over the cover's file
    /// (`MediaBrowser.Providers/Manager/ImageSaver.cs:293`, `:303`), so cut off part way, the book could keep a cut
    /// cover file, and cut off after it, a new cover in memory only.
    /// </summary>
    private Task SetCoverAsync(Book book, string file) =>
        WriteCoverAsync(book, item => SaveCoverCopyAsync(item, file), System.IO.Path.GetFileName(file), null);

    // The write of an admin's cover: the image (saveImage has Jellyfin write it), the item, and the plugin's record of it.
    private Task WriteCoverAsync(Book book, Func<BaseItem, Task> saveImage, string? file, string? url, Action? whenOwed = null) =>
        SaveOrOweAsync(book, RecordParts.Cover, async item =>
        {
            await saveImage(item).ConfigureAwait(false);
            await item.UpdateToRepositoryAsync(ItemUpdateType.ImageUpdate, CancellationToken.None).ConfigureAwait(false);
            RememberCover(book, file, url);
        }, whenOwed);

    // Has Jellyfin write the image file (the plugin's own copy of an uploaded cover) as the item's cover; the caller
    // saves the item.
    private async Task SaveCoverCopyAsync(BaseItem item, string file)
    {
        var input = System.IO.File.OpenRead(file);
        await using (input.ConfigureAwait(false))
        {
            await _providers.SaveImage(item, input, MimeFor(file), ImageType.Primary, null, CancellationToken.None).ConfigureAwait(false);
        }
    }

    /// <summary>
    /// Makes the image at the address the book's cover in Jellyfin. The download stops with <paramref name="ct"/>; once
    /// it is in, the image is written and the item saved whatever happens to the request, as with an upload
    /// (<see cref="SetCoverAsync"/>, <see cref="Metadata.CoverDownloader"/>), the plugin's record of the cover with them. Its
    /// host is asked even if it has just timed out: an admin waits.
    /// Owed to the item, it is kept as an upload is, and that copy is put back: the address can give another image by
    /// then, or none, and that would replace the cover the admin has seen.
    /// </summary>
    private async Task SetCoverFromUrlAsync(Book book, string url, CancellationToken ct)
    {
        var cover = await _covers.DownloadAsync(url, ct).ConfigureAwait(false);
        await WriteCoverAsync(book, item => _covers.SaveAsync(item, cover), null, url, () => RememberCover(book, KeepCoverCopy(cover.Image), url)).ConfigureAwait(false);
    }

    // The path for a new copy of a cover.
    private string NewCoverCopy(string extension)
    {
        _overrides.MakeCoverDirectory(); // its folder may have been out of reach when the plugin started
        return System.IO.Path.Combine(_overrides.CoverDirectory, Guid.NewGuid().ToString("N") + extension);
    }

    // Keeps a copy of a cover saved from an address, and gives its file name. Null for an image of a kind DogEar doesn't
    // know (ImageExtensionOf), and when the copy can't be written: the cover is saved, and its address is asked again.
    private string? KeepCoverCopy(byte[] image)
    {
        if (ImageExtensionOf(image) is not { } extension)
        {
            return null;
        }

        var copy = NewCoverCopy(extension);
        try
        {
            System.IO.File.WriteAllBytes(copy, image);
            return System.IO.Path.GetFileName(copy);
        }
        catch (Exception ex) when (ex is System.IO.IOException or UnauthorizedAccessException)
        {
            _logger.LogWarning(ex, "DogEar couldn't keep a copy of a cover saved from an address: the address is asked for it again");
            DeleteCoverCopy(copy); // cut off part way
            return null;
        }
    }

    private void RememberCover(Book book, string? file, string? url)
    {
        BringRecord(book);
        string? replaced = null;
        _overrides.Update(book.Key, o =>
        {
            o ??= new BookOverride();
            replaced = o.CoverFile != file ? o.CoverFile : null;
            o.CoverFile = file;
            o.CoverUrl = url;
            o.CoverId = Guid.NewGuid();
            o.Owed &= ~RecordParts.Cover; // the item has it
            o.TieTo(book.KeyAt(0));
            return o;
        });
        if (replaced is not null)
        {
            DeleteCoverCopy(replaced);
        }
    }

    /// <summary>Deletes a cover's copy, named as a record keeps it (<see cref="BookOverrides.CoverCopy"/>).</summary>
    private void DeleteCoverCopy(string kept)
    {
        if (_overrides.CoverCopy(kept) is not { } path)
        {
            return;
        }

        try
        {
            System.IO.File.Delete(path);
        }
        catch (Exception ex) when (ex is System.IO.IOException or UnauthorizedAccessException)
        {
            _logger.LogDebug(ex, "Could not delete the cover copy {Path}", path);
        }
    }

    /// <summary>
    /// The extension a kept cover takes from its first bytes (<see cref="MimeFor"/> gives its type back), or null when
    /// they start none of the four images a cover can be: JPEG (FF D8 FF), PNG (its eight-byte signature), GIF ("GIF87a"
    /// or "GIF89a") and WebP ("RIFF", four bytes of length, "WEBP").
    /// </summary>
    internal static string? ImageExtensionOf(ReadOnlySpan<byte> head) =>
        head.StartsWith<byte>([0xFF, 0xD8, 0xFF]) ? ".jpg"
        : head.StartsWith<byte>([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) ? ".png"
        : head.StartsWith("GIF87a"u8) || head.StartsWith("GIF89a"u8) ? ".gif"
        : head.Length >= 12 && head.StartsWith("RIFF"u8) && head[8..].StartsWith("WEBP"u8) ? ".webp"
        : null;

    internal static string MimeFor(string path) => System.IO.Path.GetExtension(path).ToLowerInvariant() switch
    {
        ".png" => "image/png",
        ".webp" => "image/webp",
        ".gif" => "image/gif",
        _ => "image/jpeg"
    };

    private static string? Changed(string? value, string original)
    {
        value = Trimmed(value);
        return string.Equals(value, original, StringComparison.Ordinal) ? null : value;
    }

    // An edited field as it is kept: trimmed, and null when left empty.
    private static string? Trimmed(string? s) => string.IsNullOrWhiteSpace(s) ? null : s.Trim();

    private static string[] Names(IEnumerable<string>? names) =>
        (names ?? Array.Empty<string>()).Select(n => n.Trim()).Where(n => n.Length > 0).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();

    private static IEnumerable<string> SplitNames(string s) => SplitNames(s, ',', ';', '&');

    private static IEnumerable<string> SplitNames(string s, params char[] at) =>
        s.Split(at, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Distinct(StringComparer.OrdinalIgnoreCase);
}
