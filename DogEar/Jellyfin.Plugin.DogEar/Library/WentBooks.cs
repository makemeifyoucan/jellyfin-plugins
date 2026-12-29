using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Which book a book of an earlier pass of <see cref="RenameTracker"/> is now, and which of its files is which. A file's own
/// key (<see cref="FileKey"/>: size and name) tells nothing once its tags and its name were both changed before a scan, and a
/// copy of the book has the same one. So this goes by the whole book:
/// <list type="bullet">
/// <item>a book that is gone is one that came within a day of it, and each that came is one book's alone: of two copies, the
/// one that was there all along isn't taken for the one renamed;</item>
/// <item>they are the same book when most of its files are there, or else most of their sizes, or else when all its files' lengths are the same,
/// in the same order. New tags and a new cover leave a file's length as it was, to the microsecond (ffprobe: MP3 with and
/// without a Xing header, M4B, Opus, FLAC); another recording's or another encode's isn't;</item>
/// <item>and only once Jellyfin and the disk no longer have most of it where it was.</item>
/// </list>
/// More than one that fits: none does, and what is stored goes by the files' own keys (<see cref="FilesByKey"/>), as what is
/// stored for a book gone before the server started does. Only in memory. Not thread-safe: used under the pass's gate.
/// </summary>
/// <param name="gone">Whether Jellyfin has no such item any more; null when it can't say.</param>
internal sealed class WentBooks(Func<Guid, bool?> gone)
{
    // Lengths closer than this are the same, and one file's.
    private static readonly long SameWithin = TimeSpan.FromMilliseconds(10).Ticks;

    // The books there as the last pass saw them, by their ids.
    private readonly Dictionary<Guid, Last> _last = new();

    // The books that are gone and aren't told yet. Another book can be at the id of one that waits.
    private readonly Dictionary<Guid, Last> _missed = new();

    // The items files had, and have now, told in a pass that is made again: places may not have moved in it. Until one is whole.
    private Dictionary<Guid, Guid> _told = new();

    // ---------- this pass (Look)

    private readonly Dictionary<Guid, Book> _to = new(); // by the old id, when it isn't the book's still
    private readonly Dictionary<Guid, Last> _from = new(); // by the book it is now
    private readonly Dictionary<Guid, Guid> _files = new();
    private readonly List<(Guid Id, string Path, Book To)> _moves = new();
    private readonly HashSet<Guid> _waiting = new(); // the books that wait to be told
    private readonly Dictionary<Guid, HashSet<string>> _mayBe = new(); // the new ones they may be, not read yet, and where those were
    private readonly HashSet<Guid> _waitingFiles = new(); // the items of those that wait
    private IReadOnlyDictionary<Guid, Book> _books = new Dictionary<Guid, Book>();
    private IReadOnlyDictionary<Guid, (Book Book, int Index)> _index = new Dictionary<Guid, (Book, int)>();
    private DateTime _now;

    /// <summary>Gets a value indicating whether a book waits for Jellyfin to read the files of one it may be now.</summary>
    public bool Waits => _waiting.Count > 0;

    /// <summary>
    /// The books that are another now: their old id, their old path, and the book. One that is now where another was comes
    /// after that one: what is stored for them can't be there at once.
    /// </summary>
    public IReadOnlyList<(Guid Id, string Path, Book To)> Moves => _moves;

    /// <summary>The books seen earlier that aren't in the library, with their first file then, until it is told what became of them.</summary>
    public IEnumerable<(Guid Id, FileKey? First)> Gone => _missed.Where(b => !_books.ContainsKey(b.Key) && !_to.ContainsKey(b.Key)).Select(b => (b.Key, b.Value.Files[0].Key));

    /// <summary>
    /// Finds what became of each book of the passes before.
    /// </summary>
    /// <param name="books">Every book of the index, by its id.</param>
    /// <param name="index">Every file of the index, by its item.</param>
    /// <param name="now">When the index was read.</param>
    /// <param name="beingRead">Whether Jellyfin is still reading a book's files anew: it is asked about at the next pass.</param>
    /// <param name="converted">Whether a book's files are DogEar's own work, which moves what is stored itself (M4bCombiner).</param>
    public void Look(IReadOnlyDictionary<Guid, Book> books, IReadOnlyDictionary<Guid, (Book Book, int Index)> index, DateTime now, Func<Book, bool> beingRead, Func<Book, bool> converted)
    {
        (_books, _index, _now) = (books, index, now);
        _to.Clear();
        _from.Clear();
        _files.Clear();
        _moves.Clear();
        _waiting.Clear();
        _mayBe.Clear();
        _waitingFiles.Clear();
        foreach (var was in _last.Values.Where(w => !StillThere(w)).ToList())
        {
            // Where one waits still, what is stored by the id and the path is that one's: only its files' places go with this one.
            var went = _missed.ContainsKey(was.Id) ? was with { Id = Guid.NewGuid(), Path = string.Empty } : was;
            _missed[went.Id] = went with { Missed = now };
            _last.Remove(was.Id);
        }

        // One can be back: as it was then, not as a pass saw it since, its files not measured.
        foreach (var was in _missed.Values.Where(IsBack).ToList())
        {
            _missed.Remove(was.Id);
            _last[was.Id] = was with { Missed = now };
        }

        foreach (var was in _last.Values)
        {
            if (was.Files.Exists(f => !index.ContainsKey(f.Id)) && !converted(books[was.Id]) && !beingRead(books[was.Id]))
            {
                Take(was, books[was.Id]); // the same book, some of its files under new names
            }
        }

        Tell(_missed.Values.ToList(), beingRead, converted);
        PutInOrder();
        _waitingFiles.UnionWith(_waiting.SelectMany(id => WaitingBook(id).Files).Select(f => f.Id));
        foreach (var (old, file) in _told.Select(t => (t.Key, File(t.Value) ?? t.Value)).ToList()) // all first: the loop adds to what File reads
        {
            if (index.ContainsKey(file))
            {
                _files.TryAdd(old, file);
            }
        }
    }

    // Tells each book that is gone, or has it wait.
    private void Tell(List<Last> left, Func<Book, bool> beingRead, Func<Book, bool> converted)
    {
        // One deleted for good stays among those gone, and one added since the start among those that came: only what went
        // and came within a day of each other is compared.
        var came = left.Count == 0 ? [] : _books.Values.Where(b => Came(b) is not null).ToList();
        var (wentAt, cameAt) = (left.Select(GoneAt).ToHashSet(), came.Select(b => Came(b)!.Value).ToHashSet()); // ! : picked
        left.RemoveAll(w => !cameAt.Any(c => Near(GoneAt(w), c)));
        came.RemoveAll(b => !wentAt.Any(g => Near(g, Came(b)!.Value))); // ! : picked
        if (left.Count == 0)
        {
            return; // nearly always
        }

        TellBy(ByItems(came), left, beingRead, converted);
        var (bySizes, byLengths) = (BySizes(came), ByLengths(came));
        TellBy(bySizes, left, beingRead, converted);
        TellBy(byLengths, left, beingRead, converted);

        // One not read yet may be a book by its lengths. So may one that came file by file, the first of them a book until now:
        // that one is told first, and the next pass tells this one.
        var mayBe = came.Where(b => _from.TryGetValue(b.Id, out var from) ? Grew(from, b) : !Measured(b)).ToLookup(b => b.Files.Count);
        foreach (var was in left.Where(w => _missed.ContainsKey(w.Id) && !IsTold(w)))
        {
            foreach (var b in mayBe[was.Files.Count].Where(b => Near(was, b)))
            {
                Wait(was, b);
            }

            if (GrownFrom(was) is { } grown && !_from.ContainsKey(grown.Id) && !Measured(grown) && Near(was, grown))
            {
                Wait(was, grown);
            }
        }

        // Its file can't be told from another one of its name, and nothing more is to come: it is taken for the same, unless
        // it may be elsewhere.
        TellBy(was => GrownFrom(was) is { } grown && !bySizes(was).Concat(byLengths(was)).Any(b => b != grown) ? [grown] : [], left, beingRead, converted);
    }

    // The book that has all the files of one that is gone, where they were (Grew); null for none.
    private Book? GrownFrom(Last was) => _index.TryGetValue(was.Files[0].Id, out var at) && Grew(was, at.Book) ? at.Book : null;

    // Has a book wait to be told, the other one it may be now, and says whether it does. Not for ever, as some files are never
    // measured.
    private bool Wait(Last was, Book mayBe)
    {
        var (went, came) = (GoneAt(was), Came(mayBe) ?? DateTime.MinValue);
        if (_now - (came > went ? came : went) >= RenameTracker.ReadWithin)
        {
            return false;
        }

        _waiting.Add(was.Id);
        NoteMayBe(was, mayBe);
        return true;
    }

    private void NoteMayBe(Last was, Book mayBe)
    {
        if (!_mayBe.TryGetValue(mayBe.Id, out var paths))
        {
            _mayBe[mayBe.Id] = paths = new(StringComparer.Ordinal);
        }

        paths.Add(was.Path);
    }

    // Takes each book that is gone for the one that fits, when only one does and it fits no other as well.
    private void TellBy(Func<Last, IEnumerable<Book>> fits, List<Last> left, Func<Book, bool> beingRead, Func<Book, bool> converted)
    {
        bool IsOpen(Book book) => !_from.ContainsKey(book.Id) && !_mayBe.ContainsKey(book.Id);
        var open = left.Where(w => !IsTold(w) && !_waiting.Contains(w.Id))
            .ToDictionary(w => w, w => Likely(w, fits(w).Where(IsOpen)));
        var wantedBy = open.SelectMany(w => w.Value.Select(b => (Was: w.Key, b.Id))).ToLookup(w => w.Id, w => w.Was);

        // The one seen last first: a copy deleted earlier isn't the one renamed now.
        foreach (var was in open.Keys.OrderByDescending(GoneAt))
        {
            if (open[was].Where(IsOpen).Take(2).ToList() is not [var to]
                || wantedBy[to.Id].Any(o => o != was && GoneAt(o) == GoneAt(was) && !IsTold(o)))
            {
                continue;
            }

            var hasLeft = HasLeft(was, to);
            if (hasLeft == false)
            {
                continue;
            }

            if (hasLeft is null || beingRead(to))
            {
                Wait(was, to);
            }
            else if (converted(to))
            {
                _missed.Remove(was.Id);
            }
            else
            {
                Take(was, to);
            }
        }
    }

    // The books that move, as Moves has them: by their ids, and by their paths, by which edits are kept (a one-file book's id is
    // its file's). One that goes where a book was that waits, waits with it. Those that go round, as two that swap their names
    // do, aren't told: their files' own keys are gone by.
    private void PutInOrder()
    {
        var left = new Dictionary<Guid, Book>(_to);
        var at = left.Keys.ToLookup(id => _missed[id].Path);
        while (left.Count > 0)
        {
            var next = left.Where(m => !left.ContainsKey(m.Value.Id) && at[m.Value.Key].All(id => id == m.Key || !left.ContainsKey(id))).ToList();
            foreach (var (id, to) in next.Count > 0 ? next : left.ToList())
            {
                left.Remove(id);
                var was = _missed[id];
                if (next.Count > 0 && !_waiting.Contains(to.Id) && !WaitingAt(to.Key))
                {
                    _moves.Add((id, was.Path, to));
                    continue;
                }

                _to.Remove(id);
                _from.Remove(to.Id);
                was.Files.ForEach(f => _files.Remove(f.Id));
                if (next.Count > 0)
                {
                    _waiting.Add(id);
                    NoteMayBe(was, to);
                }
            }
        }
    }

    // ---------- what the pass asks

    /// <summary>The book an old id is now; null when it isn't told, or it is the same still.</summary>
    public Book? To(Guid id) => _to.GetValueOrDefault(id);

    /// <summary>When what is stored for a book that is gone moves among the others (<see cref="Moves"/>); last when it isn't told.</summary>
    public int Turn(Guid id) => _to.ContainsKey(id) ? _moves.FindIndex(m => m.Id == id) : int.MaxValue;

    /// <summary>The item a file has now whose old one is gone; null when it isn't told.</summary>
    public Guid? File(Guid old) => _files.TryGetValue(old, out var file) ? file : null;

    /// <summary>The same for the file of a key stored with a book's old id, and of the number it had there.</summary>
    public Guid? File(Guid book, FileKey key, int index) =>
        !_to.ContainsKey(book) ? null
            : _missed[book].Files is var files && files.ElementAtOrDefault(index) is { } file && file.Key == key ? File(file.Id)
            : FileOf(_missed[book], key);

    /// <summary>The file of a book as it is now that had this key in the book it was.</summary>
    public Guid? InBook(Guid book, FileKey key) => _from.TryGetValue(book, out var was) ? FileOf(was, key) : null;

    /// <summary>Whether a book is the one there was at its path before: the record kept for that path is its own.</summary>
    public bool WasThere(Book book) => _from.TryGetValue(book.Id, out var was) && was.Path == book.Key;

    /// <summary>Whether a new book may be one there was before, which isn't told yet as Jellyfin has yet to read its files.</summary>
    public bool MayBe(Guid id) => _mayBe.ContainsKey(id);

    /// <summary>
    /// Whether that is so of a book that is gone: what is stored for it stays where it is until then, or a part of it would
    /// go by its files' keys and lose the rest.
    /// </summary>
    public bool Waiting(Guid id) => _waiting.Contains(id);

    /// <summary>The same by the path it had.</summary>
    public bool WaitingAt(string path) => WaitingPaths.Contains(path);

    /// <summary>The paths of those that wait: the book at one now can be another.</summary>
    public IEnumerable<string> WaitingPaths => _waiting.Select(id => WaitingBook(id).Path);

    /// <summary>The same by the item of a file it had.</summary>
    public bool WaitingFile(Guid file) => _waitingFiles.Contains(file);

    /// <summary>What this pass knows, for what is asked until the next one. Once it is done (<see cref="Remember"/>).</summary>
    public SeenBooks Seen() => new(
        _last.ToDictionary(b => b.Key, b => b.Value.Since),
        _last.Values.Select(b => b.Path).ToHashSet(StringComparer.Ordinal),
        WaitingPaths.ToHashSet(StringComparer.Ordinal),
        _mayBe.ToDictionary(b => b.Key, b => (IReadOnlySet<string>)b.Value.ToHashSet(StringComparer.Ordinal)));

    /// <summary>The chapters set on the book this one was, on its files as they are now; null when they weren't its files.</summary>
    public ChapterEdit? Chapters(Book book, ChapterEdit edit)
    {
        if (!_from.TryGetValue(book.Id, out var was) || edit.For(was.Files.Select(f => f.Key).ToList()) is not { } then)
        {
            return null;
        }

        var at = was.Files.Select(f => File(f.Id) is { } id ? book.IndexOf(id) : -1).ToList();
        return at.Count == book.Files.Count && !at.Contains(-1) && at.Distinct().Count() == at.Count ? then.Moved(book.FileKeys(), at) : null;
    }

    /// <summary>Notes that what is stored for a book that is gone has moved, by its first file's key: it isn't looked for again.</summary>
    public void Forget(Guid id) => _missed.Remove(id);

    /// <summary>
    /// The books as this pass saw them, for the next one. After a pass that is made again too: what is stored for a book has
    /// moved by then, and moved again it would go from the one that is there now.
    /// </summary>
    /// <param name="beingRead">Whether Jellyfin is still reading a book's files: it stays as it was.</param>
    /// <param name="again">Whether the pass is made again.</param>
    public void Remember(Func<Book, bool> beingRead, bool again)
    {
        _told = again ? _files.Where(f => f.Key != f.Value).ToDictionary() : new();
        var first = _last.Count + _missed.Count == 0;
        foreach (var book in _books.Values.Where(b => !beingRead(b)))
        {
            // One that waits for its own files to be read stays as it was.
            if (_waiting.Contains(book.Id) && !_missed.ContainsKey(book.Id))
            {
                _last[book.Id] = _last[book.Id] with { Missed = GoneAt(_last[book.Id]) };
                continue;
            }

            // One the first pass finds may have been there all along, and one there was before is no new one, unless it only
            // got more files.
            var from = _from.GetValueOrDefault(book.Id);
            var since = first ? null : from is null ? Came(book) : from.Id == book.Id || Grew(from, book) ? from.Since : null;
            _last[book.Id] = new(book.Id, book.Key, book.Files.Select((f, i) => new LastFile(f.Id, f.Path, book.KeyAt(i), Length(f))).ToList(), since, null);
        }

        // One whose id has a book now stays only while it waits; one that is gone, until it is told.
        foreach (var id in _missed.Keys.Where(id => _books.ContainsKey(id) ? !_waiting.Contains(id) : _to.ContainsKey(id)).ToList())
        {
            _missed.Remove(id);
        }
    }

    private Last WaitingBook(Guid id) => _missed.GetValueOrDefault(id) ?? _last[id];

    // ---------- which book fits

    // Whether a book of the last pass is there still: one of its files is where it was.
    private bool StillThere(Last was) => _books.TryGetValue(was.Id, out var book) && was.Files.Exists(f => MayBeIn(book, f));

    // Whether one that was gone is back: only when a file is the same for certain. Jellyfin makes another book's files there
    // anew, and has yet to measure them.
    private bool IsBack(Last was) => _books.TryGetValue(was.Id, out var book) && was.Files.Exists(f => IsIn(book, f) == true);

    // Whether a file is in a book where it was, and not another one that has its name now: that has another size and another
    // length. Null: it can't be told, as one of the two wasn't measured.
    private static bool? IsIn(Book book, LastFile file)
    {
        var at = book.IndexOf(file.Id);
        if (at < 0)
        {
            return false;
        }

        return book.KeyAt(at)?.Size == file.Key?.Size ? true : SameLength(file, book.Files[at]);
    }

    private static bool MayBeIn(Book book, LastFile file) => IsIn(book, file) != false;

    // Whether a book is one there was with more files: a second one beside a one-file book makes its folder the book.
    private static bool Grew(Last was, Book book) => was.Id != book.Id && was.Files.TrueForAll(f => MayBeIn(book, f));

    // Whether this pass told what a book is now, or that it is the book there still.
    private bool IsTold(Last was) => _to.ContainsKey(was.Id) || _from.GetValueOrDefault(was.Id) == was;

    // When a pass first missed a book, or files of it: now, unless an earlier one did.
    private DateTime GoneAt(Last was) => was.Missed ?? _now;

    // Since when a book is where it is; null when it is one there was before, or was there at the first pass.
    private DateTime? Came(Book book) => _last.TryGetValue(book.Id, out var last) ? last.Since : _now;

    // Of the books that fit one, those that came as it went or after that; when none did, those that came just before, as a
    // pass can come between: a scan can add the new folder before it takes out the old one.
    private List<Book> Likely(Last was, IEnumerable<Book> fits)
    {
        var near = fits.Where(b => Near(was, b)).ToList();
        var since = near.Where(b => Came(b) >= GoneAt(was)).ToList();
        return since.Count > 0 ? since : near;
    }

    private bool Near(Last was, Book book) => Came(book) is { } came && Near(GoneAt(was), came);

    private static bool Near(DateTime went, DateTime came) => (went - came).Duration() < RenameTracker.Recent;

    // Those that came with most of its files where they were (Grew).
    private Func<Last, IEnumerable<Book>> ByItems(List<Book> came) =>
        was => was.Files.Where(f => _index.TryGetValue(f.Id, out var at) && IsIn(at.Book, f) == true).GroupBy(f => _index[f.Id].Book)
            .Where(b => b.Count() * 2 > was.Files.Count && came.Contains(b.Key)).Select(b => b.Key);

    // Those that came with the sizes of most of its files. Two sizes at least, for a book of several files: parts cut to one
    // length can have the same size in any book.
    private static Func<Last, IEnumerable<Book>> BySizes(List<Book> came)
    {
        var bySize = came.SelectMany(b => b.FileKeys().OfType<FileKey>().GroupBy(k => k.Size).Select(k => (Size: k.Key, Book: b, Count: k.Count())))
            .ToLookup(k => k.Size);
        return was => was.Files.Where(f => f.Key is not null).GroupBy(f => f.Key!.Size) // ! : picked
            .SelectMany(size => bySize[size.Key].Select(k => (k.Book, Count: Math.Min(k.Count, size.Count()))))
            .GroupBy(k => k.Book)
            .Where(b => b.Sum(k => k.Count) * 2 > was.Files.Count && (b.Count() > 1 || was.Files.Count == 1))
            .Select(b => b.Key);
    }

    private static Func<Last, IEnumerable<Book>> ByLengths(List<Book> came)
    {
        var byCount = came.ToLookup(b => b.Files.Count);
        return was => byCount[was.Files.Count].Where(b => SameLengths(was, b));
    }

    // All its files' lengths, in the same order; two lengths at least, for a book of several files, as for the sizes.
    private static bool SameLengths(Last was, Book book) =>
        was.Files.Count == book.Files.Count
        && was.Files.Select((f, i) => SameLength(f, book.Files[i]) == true).All(same => same)
        && (was.Files.Count == 1 || was.Files.Max(f => f.Length) - was.Files.Min(f => f.Length) > SameWithin);

    // Whether a file is as long as it was; null when it wasn't measured, then or now.
    private static bool? SameLength(LastFile was, MediaBrowser.Controller.Entities.BaseItem file) =>
        was.Length is { } then && Length(file) is { } now ? Math.Abs(then - now) < SameWithin : null;

    private static long? Length(MediaBrowser.Controller.Entities.BaseItem file) => file.RunTimeTicks is > 0 ? file.RunTimeTicks : null;

    private static bool Measured(Book book) => book.Files.All(f => Length(f) is not null);

    // Whether most of a book isn't where it was: not one whose library is left out in the settings, or whose drive is
    // away, the other a copy of it. Asked only of a book that has somewhere to go. Null: it can't be told now.
    private bool? HasLeft(Last was, Book to)
    {
        var others = was.Files.Where(f => to.IndexOf(f.Id) < 0).ToList();
        if (others.Count == 0)
        {
            return true; // they are all in it, where they were
        }

        // The book's own item first: gone, its files' are too, which are not asked for one by one then.
        if (_books.ContainsKey(was.Id) || gone(was.Id) != true)
        {
            var there = 0;
            foreach (var file in others)
            {
                if ((_index.TryGetValue(file.Id, out var at) ? !IsIn(at.Book, file) : gone(file.Id)) is not { } left)
                {
                    return null;
                }

                there += left ? 0 : 1;
            }

            if (there * 2 >= was.Files.Count)
            {
                return false;
            }
        }

        // On Windows a name that changed only its case is still there under the old one.
        var now = to.Files.Select(f => f.Path).ToHashSet(StringComparer.OrdinalIgnoreCase);
        try
        {
            if (!Directory.Exists(was.Path) && !System.IO.File.Exists(was.Path))
            {
                return true; // as a rule: its files aren't asked for one by one
            }

            return others.Count(f => !now.Contains(f.Path) && f.Key is { } key && FileKey.SizeOnDisk(f.Path) == key.Size) * 2 < was.Files.Count;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    // ---------- which file is which

    // Takes the book for the one it was. When some files can't be told and Jellyfin hasn't measured them all, it waits
    // instead: what is stored for a book moves in one pass.
    private void Take(Last was, Book to)
    {
        var files = FilesNow(was, to);
        if (files.Count < was.Files.Count && !Measured(to) && Wait(was, to))
        {
            return;
        }

        if (was.Id != to.Id)
        {
            _to[was.Id] = to;
        }

        _from[to.Id] = was;
        foreach (var (old, now) in files)
        {
            _files[old] = now;
        }
    }

    // One that is where it was with the size it had is itself, and the others go by their keys. New tags change a file's size:
    // those left over are where they were, when each of them can be. Else, when all the lengths are the same, in the same
    // order, those that are as long where they were are there, and each of the others is the first still open that is as long.
    // But where a name is of a file of another length now, the names were given out anew, as when each part gets the next
    // one's number, and tell nothing: then they go by a size no other has, and by their order.
    private static Dictionary<Guid, Guid> FilesNow(Last was, Book to)
    {
        var lengths = SameLengths(was, to);
        var anew = lengths && was.Files.Exists(f => to.IndexOf(f.Id) is >= 0 and var at && SameLength(f, to.Files[at]) == false);
        var same = anew ? [] : was.Files.Where(f => to.IndexOf(f.Id) is >= 0 and var at && f.Key is not null && to.KeyAt(at)?.Size == f.Key.Size).Select(f => f.Id).ToHashSet();
        var now = to.Files.Select((f, i) => (f.Id, Key: to.KeyAt(i))).Where(f => f.Key is not null && !same.Contains(f.Id)).Select(f => (f.Id, f.Key!)).ToList(); // ! : filtered
        var files = was.Files.Select(f => (Old: f.Id, New: same.Contains(f.Id) ? f.Id : f.Key is { } key ? (anew ? OfSize(key.Size) : RenameTracker.Match(now, key)) : null))
            .Where(f => f.New is not null).GroupBy(f => f.New!.Value).Where(f => f.Count() == 1).ToDictionary(f => f.First().Old, f => f.Key); // ! : filtered
        if (files.Count == was.Files.Count)
        {
            return files; // as a rule
        }

        var open = to.Files.Where(f => !files.ContainsValue(f.Id)).ToList();
        var left = was.Files.Where(f => !files.ContainsKey(f.Id)).ToList();
        int WhereItWas(LastFile file) => MayBeIn(to, file) ? open.FindIndex(f => f.Id == file.Id) : -1;
        var byLength = lengths && left.Exists(f => WhereItWas(f) < 0);
        if (anew)
        {
            foreach (var file in left)
            {
                TakeOpen(file, open.IndexOf(to.Files[was.Files.IndexOf(file)]));
            }
        }

        foreach (var file in left.Where(f => !files.ContainsKey(f.Id)))
        {
            TakeOpen(file, WhereItWas(file) is >= 0 and var at && (!byLength || SameLength(file, open[at]) == true) ? at : -1);
        }

        if (byLength)
        {
            foreach (var file in left.Where(f => !files.ContainsKey(f.Id)))
            {
                TakeOpen(file, open.FindIndex(f => SameLength(file, f) == true));
            }
        }

        return files;

        Guid? OfSize(long size) => now.FindAll(f => f.Item2.Size == size) is [var only] ? only.Id : null;

        void TakeOpen(LastFile file, int at)
        {
            if (at >= 0)
            {
                files[file.Id] = open[at].Id;
                open.RemoveAt(at);
            }
        }
    }

    // None for the key of two files, of the same size and name in two disc folders.
    private Guid? FileOf(Last was, FileKey key) => was.Files.FindAll(f => f.Key == key) is [var file] ? File(file.Id) : null;

    // A book as a pass saw it: where, its files, since when it is there (as Came says), and when it, or files of it that wait to
    // be read, were first missed.
    private sealed record Last(Guid Id, string Path, List<LastFile> Files, DateTime? Since, DateTime? Missed);

    private sealed record LastFile(Guid Id, string Path, FileKey? Key, long? Length);
}
