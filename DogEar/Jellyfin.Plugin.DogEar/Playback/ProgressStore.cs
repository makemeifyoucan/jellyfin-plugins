using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using MediaBrowser.Common.Configuration;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// Persists each user's tracked positions, bookmarks, per-book settings and sleep timer choices to a JSON file in the
/// plugin's data folder.
/// </summary>
public sealed class ProgressStore : IDisposable
{
    /// <summary>More than anyone sets by hand; the cap only stops a client from growing the file without end.</summary>
    public const int MaxBookmarksPerBook = 1000;

    private readonly object _lock = new();
    private readonly Storage.BatchedSave _save;
    private readonly Dictionary<Guid, UserProgress> _users;

    // What last changed each place since the server started, by user and file, under _lock (a few dozen bytes a file). Not
    // saved: it is compared with what devices gave since then (PlaybackMonitor), and a device's Play after a pause goes by
    // it (BookService.MovedElsewhere; a limit: after a restart that Play goes on from the device's own place).
    private readonly Dictionary<(Guid User, Guid Item), Change> _changes = new();

    public ProgressStore(IApplicationPaths paths, ILogger<ProgressStore> logger)
    {
        var file = new Storage.JsonFile(paths, "progress.json", logger);
        _users = file.Read<Dictionary<Guid, UserProgress>>() ?? new();
        // Changes are written in batches (and at once when playback stops) rather than on every progress report.
        _save = new Storage.BatchedSave(file, _lock, () => JsonSerializer.Serialize(_users), TimeSpan.FromSeconds(30), logger);
        _save.ReadAgainWith<Dictionary<Guid, UserProgress>>(read =>
        {
            _users.Clear();
            foreach (var (user, progress) in read ?? new())
            {
                _users[user] = progress;
            }

            _changes.Clear(); // of places the file hasn't
        });
    }

    // ------------------------------------------------------------------ positions

    public TrackedPosition? Get(Guid userId, Guid itemId)
    {
        lock (_lock)
        {
            return _users.TryGetValue(userId, out var u) && u.Items.TryGetValue(itemId, out var p)
                ? p.Copy()
                : null;
        }
    }

    /// <summary>Copies of the user's positions in these files (a book's), in their order, under one lock.</summary>
    public TrackedPosition?[] Get(Guid userId, IReadOnlyList<Guid> itemIds)
    {
        var found = new TrackedPosition?[itemIds.Count];
        lock (_lock)
        {
            if (_users.TryGetValue(userId, out var u))
            {
                for (var i = 0; i < found.Length; i++)
                {
                    found[i] = u.Items.TryGetValue(itemIds[i], out var p) ? p.Copy() : null;
                }
            }
        }

        return found;
    }

    /// <summary>
    /// Records where the user is in a file, heard now, or at <paramref name="heardUtc"/>: a place moved to a new file
    /// keeps when it was heard, so it doesn't become the latest activity. <paramref name="playedOn"/>: the device whose
    /// play gave it; null for one set by hand (see <see cref="ChangedSince"/>). <paramref name="page"/>: that device's
    /// page, when the play names one.
    /// </summary>
    public void Set(Guid userId, Guid itemId, long positionTicks, bool finished, Library.FileKey? key = null, DateTime? heardUtc = null, string? playedOn = null, string? page = null)
    {
        lock (_lock)
        {
            var u = GetOrCreate(userId);
            u.Items.TryGetValue(itemId, out var old);
            positionTicks = Math.Max(0, positionTicks);
            if (old is not null && old.P == positionTicks && old.F == finished && (key is null || key == old.Key) && (heardUtc is null || heardUtc == old.T))
            {
                return; // a paused player keeps reporting the same position; nothing to save
            }

            var p = old?.Copy() ?? new TrackedPosition();
            p.P = positionTicks;
            p.F = finished;
            p.T = heardUtc ?? DateTime.UtcNow;
            p.Follow(key);
            u.Items[itemId] = p;
            var change = _changes.GetValueOrDefault((userId, itemId));
            _changes[(userId, itemId)] = playedOn is null ? change with { ByHandAt = p.T } : change with { PlayedOn = playedOn, PlayedAt = p.T, Page = page };
            MarkDirty();
        }
    }

    /// <summary>Records a place heard at a time past, unless the file has one: a play can have set it meanwhile.</summary>
    public void SetIfNone(Guid userId, Guid itemId, long positionTicks, bool finished, Library.FileKey key, DateTime heardUtc)
    {
        lock (_lock)
        {
            if (!_users.TryGetValue(userId, out var u) || !u.Items.ContainsKey(itemId))
            {
                Set(userId, itemId, positionTicks, finished, key, heardUtc);
            }
        }
    }

    /// <summary>
    /// Whether the user's place in any of these files (a book's) was changed after <paramref name="at"/> by another
    /// device's play than <paramref name="device"/>'s, by a play in another page of that device than
    /// <paramref name="page"/> (both pages known), or, with <paramref name="byHand"/>, by hand (Mark played or unplayed, a
    /// place set).
    /// </summary>
    public bool ChangedSince(Guid userId, IEnumerable<Guid> itemIds, DateTime at, string? device, bool byHand, string? page = null)
    {
        lock (_lock)
        {
            return itemIds.Any(id => _changes.TryGetValue((userId, id), out var c)
                && ((c.PlayedAt > at && !c.PlayedBy(device, page))
                    || (byHand && c.ByHandAt > at)));
        }
    }

    /// <summary>
    /// When a play on the device, in its <paramref name="page"/> when both that and the play's are known, last changed
    /// the user's place in any of these files, as far as is known.
    /// </summary>
    public DateTime LastPlayedOn(Guid userId, IEnumerable<Guid> itemIds, string? device, string? page = null)
    {
        lock (_lock)
        {
            return itemIds.Select(id => _changes.GetValueOrDefault((userId, id)))
                .Where(c => c.PlayedBy(device, page)).Select(c => c.PlayedAt).DefaultIfEmpty().Max();
        }
    }

    /// <summary>Whether the user's place in a file was changed by hand after <paramref name="at"/>.</summary>
    public bool ChangedByHandSince(Guid userId, Guid itemId, DateTime at)
    {
        lock (_lock)
        {
            return _changes.TryGetValue((userId, itemId), out var c) && c.ByHandAt > at;
        }
    }

    /// <summary>Whether a file with no place had it cleared, rather than never recorded here or lost with the data file.</summary>
    public bool Cleared(Guid userId, Guid itemId)
    {
        lock (_lock)
        {
            return _changes.ContainsKey((userId, itemId)) && !(_users.TryGetValue(userId, out var u) && u.Items.ContainsKey(itemId));
        }
    }

    /// <summary>
    /// Takes the finished mark (and position) off a file but keeps when it was heard, so it doesn't become the latest
    /// activity: a file finished on an earlier listen of a book that is being listened to again.
    /// </summary>
    public void Reopen(Guid userId, Guid itemId, DateTime heardUtc, Library.FileKey? key = null)
    {
        lock (_lock)
        {
            var u = GetOrCreate(userId);
            u.Items.TryGetValue(itemId, out var old);
            var p = old?.Copy() ?? new TrackedPosition();
            p.P = 0;
            p.F = false;
            p.T = heardUtc;
            p.Follow(key);
            u.Items[itemId] = p;
            MarkDirty();
        }
    }

    /// <summary>
    /// Dates back the place a play on the device just gave a file, recorded since <paramref name="before"/> (its date until
    /// then). One set or cleared by hand meanwhile stays as it is.
    /// </summary>
    public void DateBack(Guid userId, Guid itemId, string? playedOn, DateTime? before, DateTime heardUtc)
    {
        lock (_lock)
        {
            if (!_users.TryGetValue(userId, out var u) || !u.Items.TryGetValue(itemId, out var old) || old.T == before
                || !_changes.TryGetValue((userId, itemId), out var change) || change.PlayedOn != playedOn || change.PlayedAt != old.T)
            {
                return;
            }

            var p = old.Copy();
            p.T = heardUtc;
            u.Items[itemId] = p;
            _changes[(userId, itemId)] = change with { PlayedAt = heardUtc };
            MarkDirty();
        }
    }

    public void Remove(Guid userId, IEnumerable<Guid> itemIds)
    {
        lock (_lock)
        {
            _users.TryGetValue(userId, out var u);
            var removed = false;
            foreach (var id in itemIds)
            {
                _changes[(userId, id)] = _changes.GetValueOrDefault((userId, id)) with { ByHandAt = DateTime.UtcNow };
                removed |= u?.Items.Remove(id) == true;
            }

            if (removed)
            {
                MarkDirty(); // resetting a book that was never started writes nothing
            }
        }
    }

    // ------------------------------------------------------------------ bookmarks

    public IReadOnlyList<Bookmark> GetBookmarks(Guid userId, Guid bookId)
    {
        lock (_lock)
        {
            return _users.TryGetValue(userId, out var u) && u.Bookmarks.TryGetValue(bookId, out var list)
                ? list.OrderBy(b => b.FileIndex).ThenBy(b => b.PositionTicks).ToList()
                : new List<Bookmark>();
        }
    }

    /// <summary>Adds a bookmark; null when the book already has <see cref="MaxBookmarksPerBook"/> of this user's.</summary>
    public Bookmark? AddBookmark(Guid userId, Guid bookId, int fileIndex, long positionTicks, string? note, Library.FileKey? key = null)
    {
        var bm = new Bookmark { FileIndex = fileIndex, PositionTicks = Math.Max(0, positionTicks), Note = Library.TextCut.Chars((note ?? string.Empty).Trim(), 500) };
        bm.Follow(key);

        lock (_lock)
        {
            var u = GetOrCreate(userId);
            var list = BookmarksIn(u, bookId);
            if (list.Count >= MaxBookmarksPerBook)
            {
                return null;
            }

            list.Add(bm);
            MarkDirty();
        }

        return bm;
    }

    public bool DeleteBookmark(Guid userId, Guid bookId, string bookmarkId)
    {
        lock (_lock)
        {
            if (_users.TryGetValue(userId, out var u) && u.Bookmarks.TryGetValue(bookId, out var list))
            {
                var removed = list.RemoveAll(b => b.Id == bookmarkId) > 0;
                if (removed)
                {
                    MarkDirty();
                }

                return removed;
            }

            return false;
        }
    }

    // ------------------------------------------------------------------ speed, voice boost and sleep timer

    /// <summary>The user's settings for a book (a copy), and their default speed.</summary>
    public (BookSettings Book, double? DefaultSpeed) GetSettings(Guid userId, Guid bookId)
    {
        lock (_lock)
        {
            return _users.TryGetValue(userId, out var u)
                ? (u.Settings.TryGetValue(bookId, out var s) ? s.Copy() : new BookSettings(), u.DefaultSpeed)
                : (new BookSettings(), null);
        }
    }

    /// <summary>Saves what was given (null leaves a setting as it is).</summary>
    public void SaveSettings(Guid userId, Guid bookId, double? speed, double? defaultSpeed, bool? boost, Library.FileKey? firstFile)
    {
        lock (_lock)
        {
            var u = GetOrCreate(userId);
            if (speed is not null || boost is not null)
            {
                var s = u.Settings.TryGetValue(bookId, out var old) ? old : new BookSettings();
                s.Speed = speed ?? s.Speed;
                s.Boost = boost ?? s.Boost;
                s.Follow(firstFile);
                u.Settings[bookId] = s;
            }

            u.DefaultSpeed = defaultSpeed ?? u.DefaultSpeed;
            MarkDirty();
        }
    }

    /// <summary>The user's last sleep timer and bedtime hour (see <see cref="UserProgress.SleepTimer"/>).</summary>
    public (string? SleepTimer, int? BedtimeHour) GetSleep(Guid userId)
    {
        lock (_lock)
        {
            return _users.TryGetValue(userId, out var u) ? (u.SleepTimer, u.BedtimeHour) : (null, null);
        }
    }

    /// <summary>Saves what was given: null leaves a setting as it is, a negative bedtime hour turns bedtime off.</summary>
    public void SaveSleep(Guid userId, string? sleepTimer, int? bedtimeHour)
    {
        lock (_lock)
        {
            var u = GetOrCreate(userId);
            u.SleepTimer = sleepTimer ?? u.SleepTimer;
            u.BedtimeHour = bedtimeHour is null ? u.BedtimeHour : bedtimeHour < 0 ? null : bedtimeHour;
            MarkDirty();
        }
    }

    // ------------------------------------------------------------------ rename / move support

    /// <summary>
    /// Brings the keys of places and book settings up to date with their files as they are now: <paramref name="file"/>
    /// gives a file's key, <paramref name="tiedFile"/> that of the file a book's settings are tied to, given the one stored
    /// (RenameTracker.RefreshKeys; null: it stays).
    /// A file's tags changed since its place was saved change its size, which a later rename is followed by.
    /// </summary>
    public void RefreshKeys(Func<Guid, Library.FileKey?> file, Func<Guid, Library.FileKey?, Library.FileKey?> tiedFile)
    {
        lock (_lock)
        {
            var changed = false;
            foreach (var u in _users.Values)
            {
                foreach (var (id, p) in u.Items)
                {
                    changed |= p.Follow(file(id));
                }

                foreach (var (id, s) in u.Settings)
                {
                    changed |= s.Follow(tiedFile(id, s.Key));
                }
            }

            if (changed)
            {
                MarkDirty();
            }
        }
    }

    /// <summary>Copies of the tracked positions <paramref name="include"/> picks, by file (for re-keying after renames).</summary>
    public List<(Guid User, Guid Item, TrackedPosition Position)> AllPositions(Func<Guid, TrackedPosition, bool>? include = null)
    {
        lock (_lock)
        {
            return _users.SelectMany(u => u.Value.Items.Where(i => include?.Invoke(i.Key, i.Value) ?? true).Select(i => (u.Key, i.Key, i.Value.Copy()))).ToList();
        }
    }

    /// <summary>
    /// Moves places to the items their files are now, all in one hold of the lock: each is taken off its old item before
    /// any is put on a new one, as files renumbered in place take each other's items. A place already there stays when it is
    /// of the same file (<paramref name="keyOf"/>: an item's file now) and heard later; one of another file gives way.
    /// One stored since with another file's key than the move was made for (Key) is the new file's own, and isn't moved.
    /// Returns the items whose place changed, those it left too.
    /// </summary>
    public IReadOnlyCollection<(Guid User, Guid Item)> MovePositions(IReadOnlyList<(Guid User, Guid From, Guid To, Library.FileKey Key)> moves, Func<Guid, Library.FileKey?> keyOf)
    {
        lock (_lock)
        {
            var touched = new HashSet<(Guid User, Guid Item)>();
            var taken = new List<(Guid User, Guid To, TrackedPosition Entry, Change? Change)>();
            foreach (var (user, from, to, key) in moves)
            {
                if (_users.TryGetValue(user, out var u) && u.Items.TryGetValue(from, out var entry) && entry.Key == key)
                {
                    u.Items.Remove(from);
                    taken.Add((user, to, entry, _changes.Remove((user, from), out var change) ? change : null));
                    touched.Add((user, from));
                }
            }

            foreach (var (user, to, entry, change) in taken)
            {
                var items = _users[user].Items;
                if (items.TryGetValue(to, out var there) && there.T >= entry.T
                    && (there.Key is not { } its || its.Size == entry.Key?.Size || its.Size == keyOf(to)?.Size))
                {
                    continue;
                }

                items[to] = entry;
                if (change is { } at)
                {
                    _changes[(user, to)] = at;
                }
                else
                {
                    _changes.Remove((user, to));
                }

                touched.Add((user, to));
            }

            if (taken.Count > 0)
            {
                MarkDirty();
            }

            return touched;
        }
    }

    /// <summary>
    /// Copies of the bookmark lists of the books <paramref name="include"/> picks (for re-keying after renames); changing
    /// them changes nothing stored.
    /// </summary>
    public List<(Guid User, Guid Book, List<Bookmark> Bookmarks)> AllBookmarks(Func<Guid, bool>? include = null)
    {
        lock (_lock)
        {
            return _users.SelectMany(u => u.Value.Bookmarks.Where(b => include?.Invoke(b.Key) ?? true).Select(b => (u.Key, b.Key, b.Value.Select(x => x.Copy()).ToList()))).ToList();
        }
    }

    /// <summary>Replaces one book's bookmarks with re-pointed ones under a (possibly new) book id.</summary>
    public void MoveBookmarks(Guid userId, Guid fromBook, Guid toBook, IEnumerable<Bookmark> bookmarks)
    {
        lock (_lock)
        {
            var u = GetOrCreate(userId);
            u.Bookmarks.Remove(fromBook);
            var list = BookmarksIn(u, toBook);

            foreach (var b in bookmarks)
            {
                if (list.All(x => x.Id != b.Id))
                {
                    list.Add(b);
                }
            }

            MarkDirty();
        }
    }

    /// <summary>
    /// Replaces one book's bookmarks, as they are now, with what <paramref name="moved"/> makes of copies of them, under a
    /// (possibly new) book id, in one hold of the lock: one added or deleted meanwhile is neither lost nor brought back.
    /// </summary>
    public void MoveBookmarks(Guid userId, Guid fromBook, Guid toBook, Func<IReadOnlyList<Bookmark>, IEnumerable<Bookmark>> moved)
    {
        lock (_lock)
        {
            if (!_users.TryGetValue(userId, out var u) || !u.Bookmarks.TryGetValue(fromBook, out var list))
            {
                return; // none left: every one was deleted since
            }

            MoveBookmarks(userId, fromBook, toBook, moved(list.Select(b => b.Copy()).ToList()).ToList());
        }
    }

    /// <summary>The users with bookmarks in a book.</summary>
    public List<Guid> UsersWithBookmarks(Guid book)
    {
        lock (_lock)
        {
            return _users.Where(u => u.Value.Bookmarks.ContainsKey(book)).Select(u => u.Key).ToList();
        }
    }

    /// <summary>
    /// Puts the keyed bookmarks on the file number <paramref name="fileOf"/> gives for their book and key (null: they
    /// stay), with that file's key as it is now, in place under the lock, and says how many moved.
    /// </summary>
    public int RepointBookmarks(Func<Guid, Library.FileKey, (int Index, Library.FileKey? Key)?> fileOf)
    {
        lock (_lock)
        {
            var moved = 0;
            var rekeyed = false;
            foreach (var (book, list) in _users.Values.SelectMany(u => u.Bookmarks))
            {
                foreach (var b in list)
                {
                    if (b.Key is not { } key || fileOf(book, key) is not { } file)
                    {
                        continue;
                    }

                    rekeyed |= b.Follow(file.Key);
                    if (file.Index != b.FileIndex)
                    {
                        b.FileIndex = file.Index;
                        moved++;
                    }
                }
            }

            if (moved > 0 || rekeyed)
            {
                MarkDirty();
            }

            return moved;
        }
    }

    /// <summary>The keyed bookmarks <paramref name="include"/> picks by their book and key, with their owners.</summary>
    public List<(Guid User, Guid Book, string Id, Library.FileKey Key)> BookmarksOf(Func<Guid, Library.FileKey, bool> include)
    {
        lock (_lock)
        {
            return _users.SelectMany(u => u.Value.Bookmarks.SelectMany(l => l.Value.Where(b => b.Key is { } key && include(l.Key, key)).Select(b => (u.Key, l.Key, b.Id, b.Key!)))).ToList(); // ! : picked
        }
    }

    /// <summary>Moves one bookmark to another book, the one its file is in now, at that file's number. False: it was deleted since.</summary>
    public bool MoveBookmark(Guid userId, Guid fromBook, string id, Guid toBook, int fileIndex, Library.FileKey? key)
    {
        lock (_lock)
        {
            if (!_users.TryGetValue(userId, out var u) || !u.Bookmarks.TryGetValue(fromBook, out var from) || from.Find(b => b.Id == id) is not { } mark)
            {
                return false;
            }

            from.Remove(mark);
            mark.FileIndex = fileIndex;
            mark.Follow(key);
            BookmarksIn(u, toBook).Add(mark);
            MarkDirty();
            return true;
        }
    }

    /// <summary>Copies of everyone's book settings, of the books <paramref name="include"/> picks (for re-keying after renames).</summary>
    public List<(Guid User, Guid Book, BookSettings Settings)> AllSettings(Func<Guid, bool>? include = null)
    {
        lock (_lock)
        {
            return _users.SelectMany(u => u.Value.Settings.Where(s => include?.Invoke(s.Key) ?? true).Select(s => (u.Key, s.Key, s.Value.Copy()))).ToList();
        }
    }

    /// <summary>
    /// Moves a book's settings to a new book id (renamed, or combined into one file), for one user or everyone; a book
    /// that already has its own keeps them.
    /// </summary>
    public int MoveSettings(Guid? userId, Guid fromBook, Guid toBook, Library.FileKey? firstFile)
    {
        lock (_lock)
        {
            var moved = 0;
            var removed = false;
            foreach (var (id, u) in _users)
            {
                if ((userId is not null && id != userId) || !u.Settings.Remove(fromBook, out var s))
                {
                    continue;
                }

                removed = true; // saved even when the new id keeps its own, so the file matches
                s.Follow(firstFile);
                if (u.Settings.TryAdd(toBook, s))
                {
                    moved++;
                }
            }

            if (removed)
            {
                MarkDirty();
            }

            return moved;
        }
    }

    public bool Flush() => _save.Flush();

    public void Dispose() => _save.Dispose();

    private void MarkDirty() => _save.MarkDirty();

    private UserProgress GetOrCreate(Guid userId)
    {
        if (!_users.TryGetValue(userId, out var u))
        {
            u = new UserProgress();
            _users[userId] = u;
        }

        return u;
    }

    private static List<Bookmark> BookmarksIn(UserProgress u, Guid book)
    {
        if (!u.Bookmarks.TryGetValue(book, out var list))
        {
            u.Bookmarks[book] = list = new List<Bookmark>();
        }

        return list;
    }

    // PlayedOn (a device's id: it outlives the device's session, which ends as its connection drops), PlayedAt: the last
    // play that changed the place; Page: that device's page, when the play named one (PlaybackMonitor.PageOf). Kept when
    // it is changed by hand after.
    private readonly record struct Change(string? PlayedOn, DateTime PlayedAt, DateTime ByHandAt, string? Page = null)
    {
        // Whether the play was the device's, in that page of it: another page's only when both name theirs.
        public bool PlayedBy(string? device, string? page) => PlayedOn == device && (page is null || Page is null || Page == page);
    }
}
