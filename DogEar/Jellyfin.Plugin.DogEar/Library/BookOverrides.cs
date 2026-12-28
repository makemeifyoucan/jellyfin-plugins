using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using MediaBrowser.Common.Configuration;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Persists overrides keyed by the book's folder (or file) path, so they survive library rescans and item id changes.
/// Hands out and takes in copies, so an edit in progress never changes what is being saved on another thread. Each
/// change is written at once; one whose write fails stays in effect, is written again every
/// <see cref="RetryEvery"/> and at shutdown until a write works, and shows in <see cref="Unsaved"/> meanwhile.
/// </summary>
public sealed class BookOverrides : IDisposable
{
    /// <summary>How often a failed write is tried again.</summary>
    public static readonly TimeSpan RetryEvery = TimeSpan.FromSeconds(30);

    private readonly object _lock = new();

    /// <summary>
    /// Held from reading a book's chapter edit to saving chapters into Jellyfin, by the chapter editor
    /// (BookService.EditChapters) and the scan (BookProcessor), so neither writes chapters read before the other's save.
    /// </summary>
    public object ChapterSaves { get; } = new();

    private readonly Storage.JsonFile _file;
    private readonly Storage.BatchedSave _save;
    private readonly Dictionary<string, BookOverride> _items;
    private readonly ILogger _logger;

    public BookOverrides(IApplicationPaths paths, ILogger<BookOverrides> logger)
    {
        _logger = logger;
        _file = new Storage.JsonFile(paths, "overrides.json", logger);
        _items = new Dictionary<string, BookOverride>(_file.Read<Dictionary<string, BookOverride>>() ?? new(), StringComparer.Ordinal);
        CoverDirectory = Path.Combine(_file.Directory, "covers");
        MakeCoverDirectory();
        _save = new Storage.BatchedSave(_file, _lock, () => JsonSerializer.Serialize(_items), RetryEvery, logger);
        _save.ReadAgainWith<Dictionary<string, BookOverride>>(
            read =>
            {
                _items.Clear();
                foreach (var (key, edit) in read ?? new())
                {
                    _items[key] = edit;
                }
            },
            () => MakeCoverDirectory());
    }

    /// <summary>
    /// Gets a value indicating whether edits made are not all on disk: a write failed (a full disk, a read-only folder),
    /// and none has worked since. They apply until the server restarts, and would be lost then. Read right after an edit,
    /// it says whether that edit was saved.
    /// </summary>
    public bool Unsaved
    {
        get
        {
            lock (_lock)
            {
                return _save.Dirty;
            }
        }
    }

    /// <summary>Gets the folder for copies of uploaded covers.</summary>
    public string CoverDirectory { get; }

    /// <summary>
    /// Where the copy kept of an uploaded cover is now: in <see cref="CoverDirectory"/>, by the file name of what the
    /// book's edit keeps of it (<see cref="BookOverride.CoverFile"/>). Records of 0.11.0.0 and earlier keep the whole
    /// path it had when it was uploaded, a Windows one too, which leads nowhere once Jellyfin's data folder has moved
    /// (another container layout, a restore on another machine): only its last part is read. Jellyfin keeps its own
    /// paths under its data folder free of where that is, too (Emby.Server.Implementations/ApplicationHost.cs v12.4
    /// lines 286-304). Null for no cover kept, or one without a file name.
    /// </summary>
    public string? CoverCopy(string? kept)
    {
        var name = kept?[(kept.LastIndexOfAny(['/', '\\']) + 1)..];
        return name is null or "" or "." or ".." ? null : Path.Combine(CoverDirectory, name);
    }

    public BookOverride? Get(string key)
    {
        lock (_lock)
        {
            return _items.TryGetValue(key, out var o) ? o.Copy() : null;
        }
    }

    /// <summary>
    /// A copy of the book's edited narrators, or null. Only they are copied, not the whole edit as <see cref="Get"/> does:
    /// the book list asks for every book's.
    /// </summary>
    public string[]? GetNarrators(string key)
    {
        lock (_lock)
        {
            return _items.TryGetValue(key, out var o) ? o.Narrators?.ToArray() : null;
        }
    }

    /// <summary>
    /// What the book's record says of its item's details: all of them, while they are owed to the item
    /// (<see cref="BookOverride.OwedDetails"/>: nearly never), and whether the edit emptied the description and genres
    /// the book's files give (<see cref="BookOverride.OverviewEmptied"/>). Only these are read, as
    /// <see cref="GetNarrators"/> reads only the narrators.
    /// </summary>
    public (ItemDetails? Owed, bool OverviewEmptied, bool GenresEmptied) ItemEdit(string key)
    {
        lock (_lock)
        {
            return _items.TryGetValue(key, out var o) ? (o.OwedDetails, o.OverviewEmptied, o.GenresEmptied) : default;
        }
    }

    public void Set(string key, BookOverride value)
    {
        lock (_lock)
        {
            SetLocked(key, value);
        }
    }

    /// <summary>
    /// Reads the book's edits, changes them and saves them in one hold of the store's lock, so no other change to the
    /// book's record lands between the read and the save and is lost (a match's Pick during a chapter edit
    /// would otherwise come back). <paramref name="change"/> gets a copy, or null when the book has no edits, and returns
    /// what to save, or null to leave the record as it is; it runs under the lock, so it does no I/O and doesn't wait.
    /// Returns what was saved (the caller's own object; one left with no edits removes the book's record, as
    /// <see cref="Set"/> does, and is returned all the same), or null.
    /// </summary>
    public BookOverride? Update(string key, Func<BookOverride?, BookOverride?> change)
    {
        lock (_lock)
        {
            var next = change(_items.TryGetValue(key, out var o) ? o.Copy() : null);
            if (next is not null)
            {
                SetLocked(key, next);
            }

            return next;
        }
    }

    // Called under the lock.
    private void SetLocked(string key, BookOverride value)
    {
        if (value.IsEmpty)
        {
            _items.Remove(key);
        }
        else
        {
            _items[key] = value.Copy();
        }

        Save();
    }

    /// <summary>
    /// Brings the key of the file each edit is tied to up to date (<paramref name="tiedFile"/>, by the book's path and the
    /// key stored: RenameTracker.RefreshKeys; null: it stays), and its chapters to its files as they are now
    /// (<paramref name="chaptersNow"/>, the same way).
    /// </summary>
    /// <returns>Whether any book's edited chapters are its own again.</returns>
    public bool RefreshKeys(Func<string, FileKey?, FileKey?> tiedFile, Func<string, ChapterEdit, ChapterEdit?> chaptersNow)
    {
        lock (_lock)
        {
            var (changed, chaptersBack) = (false, false);
            foreach (var (path, o) in _items)
            {
                var stored = o.FirstFile;
                if (tiedFile(path, stored) is { } now && now != stored)
                {
                    o.TieTo(now, replace: true);
                    changed = true;
                }

                if (o.Chapters is { } chapters && chaptersNow(path, chapters) is { } edit && !edit.Files.SequenceEqual(chapters.Files))
                {
                    o.Chapters = edit;
                    changed = chaptersBack = true;
                }
            }

            if (changed)
            {
                Save();
            }

            return chaptersBack;
        }
    }

    /// <summary>Copies of the edits of the book paths <paramref name="include"/> picks.</summary>
    public List<KeyValuePair<string, BookOverride>> All(Func<string, bool>? include = null)
    {
        lock (_lock)
        {
            return _items.Where(kv => include?.Invoke(kv.Key) ?? true).Select(kv => KeyValuePair.Create(kv.Key, kv.Value.Copy())).ToList();
        }
    }

    /// <summary>
    /// Moves an override to a new book path (after the folder was renamed or moved), where its match, edit and cover are
    /// owed to the item Jellyfin has made there (<see cref="BookOverride.ItemMadeAgain"/>): noted in the same save as the
    /// move, so that a put-back that fails, or a server stopped before it, leaves them owed. A path that has its own edits
    /// keeps them, and the moved ones stay where they were; but for one that a match picked there has started
    /// (<see cref="BookOverride.StartedByPick"/>), which is given what a pick leaves of them (<see cref="BookOverride.TakeOver"/>).
    /// Returns the cover's copy that no record keeps any more, or null.
    /// </summary>
    public string? Rekey(string from, string to)
    {
        lock (_lock)
        {
            var there = _items.GetValueOrDefault(to);
            if (there is { StartedByPick: false } || !_items.Remove(from, out var o))
            {
                return null;
            }

            string? unused = null;
            if (there is null)
            {
                o.ItemMadeAgain();
                _items[to] = o;
            }
            else
            {
                unused = there.TakeOver(o);
            }

            Save();
            return unused;
        }
    }

    /// <summary>
    /// Notes, in one save, that Jellyfin has made the items of these books again, where they were
    /// (<see cref="BookOverride.ItemMadeAgain"/>). What is owed already is owed to the new item, all of it: the one it was
    /// owed to may have had the edit, and only the cover still to come. But for a match picked for a file that isn't there
    /// any more: another recording has been put in the book's folder, which is matched anew (and the match forgotten then:
    /// RenameTracker.ForgetReplacedPicksAsync), or the book has been converted, and M4bCombiner.MoveEdits is still to come.
    /// Returns whether a match is owed to any of them: the index shows its title and year.
    /// </summary>
    public bool ItemsMadeAgain(IEnumerable<Book> books)
    {
        lock (_lock)
        {
            var (changed, match) = (false, false);
            foreach (var book in books)
            {
                if (!_items.TryGetValue(book.Key, out var o))
                {
                    continue;
                }

                changed |= o.PutBackSince is not null;
                o.ItemMadeAgain(match: o.FirstFile is not { } first || book.Has(first));
                changed |= o.PutBackSince is not null;
                match |= o.OwedMatch is not null;
            }

            if (changed)
            {
                Save();
            }

            return match;
        }
    }

    /// <summary>The matches picked in Identify that the books' items should have (they aren't owed to them), by book path.</summary>
    public List<(string Key, PickedMatch Match)> PicksOnItems()
    {
        lock (_lock)
        {
            return _items.Where(kv => kv.Value is { Match: not null, OwedMatch: null }).Select(kv => (kv.Key, kv.Value.Match!)).ToList(); // ! : picked
        }
    }

    /// <summary>Forgets a match picked in Identify, unless another has been since, or it is owed to the item.</summary>
    public void ForgetPick(string key, PickedMatch match) => Update(key, o =>
    {
        if (o is null || o.OwedMatch is not null || o.Match != match)
        {
            return null;
        }

        o.Match = null;
        return o;
    });

    /// <summary>The records a pick started (<see cref="BookOverride.StartedByPick"/>), by book path, and the file each is tied to.</summary>
    public List<(string Key, FileKey? FirstFile)> StartedByPick()
    {
        lock (_lock)
        {
            return _items.Where(kv => kv.Value.StartedByPick).Select(kv => (kv.Key, kv.Value.FirstFile)).ToList();
        }
    }

    /// <summary>Notes that the books of these records a pick started had none before.</summary>
    public void NoneBefore(IEnumerable<string> keys)
    {
        lock (_lock)
        {
            var started = keys.Select(k => _items.GetValueOrDefault(k)).Where(o => o is { StartedByPick: true }).ToList();
            started.ForEach(o => o!.StartedByPick = false); // ! : matched above
            if (started.Count > 0)
            {
                Save();
            }
        }
    }

    /// <summary>Copies of the records with something owed to their books' items (<see cref="BookOverride.PutBackSince"/>), by book path.</summary>
    public List<KeyValuePair<string, BookOverride>> Owed()
    {
        lock (_lock)
        {
            return _items.Where(kv => kv.Value.PutBackSince is not null).Select(kv => KeyValuePair.Create(kv.Key, kv.Value.Copy())).ToList();
        }
    }

    /// <summary>Stops the retries, and tries a failed write once more (the server stopping).</summary>
    public void Dispose() => _save.Dispose();

    /// <summary>
    /// Makes the covers folder, at start, at each read again of the edits and before a cover is saved, so a data folder
    /// out of reach at start (dogear-bug-data-folder-stops-start) neither stops the plugin nor keeps covers out once it
    /// is back. False, logged, when it can't be made.
    /// </summary>
    public bool MakeCoverDirectory()
    {
        try
        {
            Directory.CreateDirectory(CoverDirectory);
            return true;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _logger.LogWarning(ex, "DogEar: could not make the covers folder {Folder}", CoverDirectory);
            return false;
        }
    }

    // Called under the lock, so writes happen in the order of the changes. JsonFile.Write used to have its failure
    // dropped here: the edit was answered as saved and lost at the next restart (dogear-bug-edit-save-ignored).
    private void Save()
    {
        _save.MarkDirty();
        _save.Flush();
    }
}
