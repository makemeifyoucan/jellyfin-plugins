using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using MediaBrowser.Controller.Entities;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Where a file is now that something was stored for, by its key then (size and name), for one pass of
/// <see cref="RenameTracker"/>. It goes by what this pass and the one before it saw, never by a likeness:
/// <list type="bullet">
/// <item>a file has the key now, or had it at the last pass and only its tags changed since;</item>
/// <item>a file went to another book when its own has it no longer and the other got it lately;</item>
/// <item>nothing is said of a book whose files aren't read yet as they are on disk.</item>
/// </list>
/// More than one file that fits: none does. Every match shares the wanted size, so only that size's files are compared.
/// </summary>
/// <param name="files">Every file of the index, by its item.</param>
/// <param name="lastKeys">The files as the last whole pass saw them, by item (<see cref="Remember"/>).</param>
/// <param name="reading">The books waited for since an earlier pass, and their files' sizes then, on disk and in Jellyfin.</param>
internal sealed class FilesByKey(
    Dictionary<Guid, (Book Book, int Index)> files,
    IReadOnlyDictionary<Guid, FilesByKey.Seen> lastKeys,
    Dictionary<Guid, (DateTime Since, string Sizes)> reading)
{
    private readonly Dictionary<long, List<(Guid Id, FileKey Key)>> _now = new();
    private readonly Dictionary<long, List<(Guid Id, FileKey Key)>> _before = new();
    private readonly Dictionary<Guid, bool> _beingRead = new();

    // Taken before the pass: Remember fills lastKeys as it asks Since.
    private readonly bool _firstPass = lastKeys.Count == 0;

    // The sizes each book's files had at the last pass that aren't at their items any more, once Add needs them.
    private HashSet<(Guid Book, long Size)>? _lastSizes;

    public bool IsEmpty => _now.Count == 0;

    // Once `files` has every book: what became of a book's other files says whether one is renumbered.
    public void Add(Book book)
    {
        for (var i = 0; i < book.Files.Count; i++)
        {
            if (book.KeyAt(i) is not { } key)
            {
                continue;
            }

            var id = book.Files[i].Id;
            AddTo(_now, id, key);
            if (lastKeys.TryGetValue(id, out var last) && last.Key != key && !Renumbered(book, key))
            {
                AddTo(_before, id, last.Key);
            }
        }

        LookIfChanged(book);
    }

    // ---------- where a file is now

    // A file's key as it is now; null for an item that is no file of the index.
    public FileKey? KeyOf(Guid id) => files.TryGetValue(id, out var at) ? at.Book.KeyAt(at.Index) : null;

    // The file a key stored earlier is of, in one book or in any. As it is now first: files renumbered in place
    // (01.mp3 is now the intro, 02.mp3 what 01.mp3 was) each have another file's item. But not one of the same size only,
    // which had that key at the last pass too, before a file whose tags changed since: parts of equal size are common.
    public Guid? Find(FileKey wanted, Guid? inBook = null) =>
        FindIn(_now, wanted, inBook) is not { } now ? Before(wanted, inBook)
            : Itself(now, wanted) && Before(wanted, inBook) is { } before ? before
            : now;

    private bool Itself(Guid id, FileKey wanted) => KeyOf(id) is { } key && key != wanted && Last(id)?.Key == key;

    // The file that had a key before it changed. In its own book it may be another encode of the same part; for what comes
    // from elsewhere it has to have the same sound still.
    private Guid? Before(FileKey wanted, Guid? inBook) => FindIn(_before, wanted, inBook) is Guid id && (inBook is not null || SameSound(id)) ? id : null;

    private bool SameSound(Guid id) => files[id] is var (book, index) && lastKeys[id].SameLength(book.Files[index]);

    // The file a key is of whose item is gone (renamed or moved). None in a book that is being read: a file Jellyfin has
    // there may be another by now, and what is stored there may still have to make room.
    public Guid? FindGone(FileKey wanted) => Waits(wanted) ? null : Find(wanted);

    // Whether that file is in such a book.
    public bool Waits(FileKey wanted) => Find(wanted) is Guid id && BeingRead(files[id].Book);

    // The one file of a book that has the size stored with something now, its name before others. Null: there is none, or
    // it can't be told.
    public Guid? InBook(FileKey wanted, Book book) => Find(wanted, book.Id) is Guid id && KeyOf(id)?.Size == wanted.Size ? id : null;

    // The file of that size in another book, when it went there from this one: this book has none of that size, nor that
    // file with other tags, and the other got it lately. One that was there all along is another copy's.
    public Guid? Elsewhere(FileKey wanted, Book book)
    {
        if (!_now.TryGetValue(wanted.Size, out var bucket) || bucket.Any(f => files[f.Id].Book.Id == book.Id)
            || RenameTracker.Match(bucket, wanted) is not Guid id || !CameLately(id, wanted.Size))
        {
            return null;
        }

        return Before(wanted, book.Id) is Guid was && SameSound(was) ? null : id;
    }

    // The items of a book whose file has gone to another item since the last pass, by the key it had here, and when a pass
    // last found it there.
    public IEnumerable<(int Index, FileKey Was, DateTime SeenAt)> Left(Book book)
    {
        for (var i = 0; i < book.Files.Count; i++)
        {
            if (Last(book.Files[i].Id) is var (was, _, _, _, seenAt, _) && was.Size != book.KeyAt(i)?.Size && (InBook(was, book) ?? Elsewhere(was, book)) is not null)
            {
                yield return (i, was, seenAt);
            }
        }
    }

    // ---------- what the last pass saw

    // A file as the last pass had it; null when that pass didn't. (Add and Since take one gone for longer too: its
    // disc may be back.)
    private Seen? Last(Guid id) => lastKeys.GetValueOrDefault(id) is { Listed: true } last ? last : null;

    // Whether a file that is new at its item is another one of the book, not the one that was there with other tags: one of
    // the book's files had its size at the last pass, and hasn't at its item now.
    private bool Renumbered(Book book, FileKey key) =>
        (_lastSizes ??= lastKeys.Where(k => KeyOf(k.Key)?.Size != k.Value.Key.Size).Select(k => (k.Value.Book, k.Value.Key.Size)).ToHashSet())
            .Contains((book.Id, key.Size));

    private bool CameLately(Guid id, long size) => Since(id, size) > DateTime.UtcNow - RenameTracker.Recent;

    // Since when a file of this size is at this item, as far as the passes know. One whose drive was away counts from before
    // that. What the first pass after a start finds may have been there all along: it counts as old.
    private DateTime Since(Guid id, long size)
    {
        if (lastKeys.TryGetValue(id, out var last) && last.Key.Size == size)
        {
            return last.Since;
        }

        return _firstPass ? DateTime.MinValue : DateTime.UtcNow;
    }

    // The new keys, for the next pass, as read at this time. Not of a book being read: that pass has then the same changes
    // to tell.
    public void Remember(Dictionary<Guid, Seen> keys, DateTime readAt)
    {
        // One not in the index now is not listed: only the last pass's files tell what changed. A book being read keeps
        // those too.
        foreach (var (id, last) in keys.Where(k => k.Value.Listed && !files.ContainsKey(k.Key) && !_beingRead.GetValueOrDefault(k.Value.Book)).ToList())
        {
            // One that moved is forgotten: back at its first place, it came there as any other (Since).
            if (_now.TryGetValue(last.Key.Size, out var bucket) && bucket.Any(f => CameLately(f.Id, last.Key.Size)))
            {
                keys.Remove(id);
            }
            else
            {
                keys[id] = last with { Listed = false };
            }
        }

        foreach (var (id, key) in _now.Values.SelectMany(f => f))
        {
            var (book, index) = files[id];
            var length = book.Files[index].RunTimeTicks;
            var same = keys.TryGetValue(id, out var last) && last.Listed && last.Key == key && last.Length == length && last.Book == book.Id;
            if (!SeenBeingRead(book))
            {
                keys[id] = same ? last! with { SeenAt = readAt } : new Seen(key, book.Id, length, Since(id, key.Size), readAt); // ! : same has one
            }
        }
    }

    // ---------- whether Jellyfin has read a book's files

    // Whether Jellyfin has yet to read some of a book's files as they are on disk now. It reads them one by one, and a
    // pass can come in between: files renumbered in place then look half as they were. Looked up once a pass, and only
    // for a book that changed. A file that isn't there (its drive away) says nothing. Once nothing changed for
    // ReadWithin, on disk or in Jellyfin, it is taken as it is.
    public bool BeingRead(Book book)
    {
        if (!_beingRead.TryGetValue(book.Id, out var waits))
        {
            var unlike = false;
            var now = string.Empty;
            try
            {
                var sizes = book.Files.Select(f => FileKey.SizeOnDisk(f.Path)).ToList();
                unlike = sizes.Where((size, i) => size is not null && book.KeyAt(i) is { } key && size != key.Size).Any();
                now = string.Join(' ', sizes.Select((size, i) => $"{size}/{book.KeyAt(i)?.Size}"));
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                unlike = true; // can't tell: asked again after the next change in the library
            }

            if (unlike)
            {
                waits = !reading.TryGetValue(book.Id, out var wait) || wait.Sizes != now
                    || DateTime.UtcNow - wait.Since < RenameTracker.ReadWithin;
                if (wait.Sizes != now)
                {
                    reading[book.Id] = (DateTime.UtcNow, now);
                }
            }
            else
            {
                reading.Remove(book.Id);
            }

            _beingRead[book.Id] = waits;
        }

        return waits;
    }

    // Nothing more is done with a book in this pass, as if it were being read: the next one has the same changes to tell.
    public void Hold(Book book) => _beingRead[book.Id] = true;

    // Whether what is stored for a book (from) can't go to another yet, as that one is being read: what is stored there may
    // still have to make room. Then from is held too.
    public bool WaitsFor(Book other, Book from)
    {
        if (!BeingRead(other))
        {
            return false;
        }

        Hold(from);
        return true;
    }

    // Whether a book looked up already is being read, or waits for one that is (WaitsFor); false for any other. No disk: it
    // is asked under the store's lock.
    public bool SeenBeingRead(Book book) => _beingRead.GetValueOrDefault(book.Id);

    // Looks up whether a book with a file that changed, or came to it, since the last pass is being read: the answer is
    // asked under the store's lock too (SeenBeingRead). Not a book of new files only (a new or renamed one,
    // a drive that is back, the first pass): the whole library isn't looked at on disk.
    private void LookIfChanged(Book book)
    {
        int listed = 0, same = 0;
        for (var i = 0; i < book.Files.Count; i++)
        {
            if (Last(book.Files[i].Id) is { } last)
            {
                listed++;
                same += last.Key == book.KeyAt(i) ? 1 : 0;
            }
        }

        if (listed > 0 && same < book.Files.Count)
        {
            BeingRead(book);
        }
    }

    private static void AddTo(Dictionary<long, List<(Guid Id, FileKey Key)>> bySize, Guid id, FileKey key)
    {
        if (!bySize.TryGetValue(key.Size, out var bucket))
        {
            bySize[key.Size] = bucket = new List<(Guid, FileKey)>(1);
        }

        bucket.Add((id, key));
    }

    private Guid? FindIn(Dictionary<long, List<(Guid Id, FileKey Key)>> bySize, FileKey wanted, Guid? inBook) =>
        !bySize.TryGetValue(wanted.Size, out var bucket) ? null
            : RenameTracker.Match(inBook is { } book ? bucket.Where(f => files[f.Id].Book.Id == book).ToList() : bucket, wanted);

    // A file as a pass found it: its key, its length, since when a file of that size is at its item, when a pass last found
    // it so, and whether the last pass had it.
    public sealed record Seen(FileKey Key, Guid Book, long? Length, DateTime Since, DateTime SeenAt, bool Listed = true)
    {
        // Whether the item's file is as long as it was: if its size changed, that was its tags, not another encode.
        public bool SameLength(BaseItem now) => Length is { } was && now.RunTimeTicks is { } length && Math.Abs(was - length) < TimeSpan.TicksPerSecond;
    }
}
