using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Common.Configuration;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// A stored entry tied to an audio file by its size and lower-case name, so it can follow the file through a rename or
/// move (see <see cref="Library.FileKey"/>).
/// </summary>
public abstract class FileBound
{
    /// <summary>Gets or sets the file size.</summary>
    public long? S { get; set; }

    /// <summary>Gets or sets the lower-case file name (tie-breaker for <see cref="S"/>).</summary>
    public string? N { get; set; }

    [JsonIgnore]
    public Library.FileKey? Key => Library.FileKey.Of(S, N);

    /// <summary>Ties the entry to this file; null keeps the file it had.</summary>
    public void Follow(Library.FileKey? key)
    {
        if (key is not null)
        {
            S = key.Size;
            N = key.Name;
        }
    }
}

/// <summary>
/// Exact per-file position for one user. Jellyfin itself drops positions in the first and last few minutes of an
/// audiobook (MinAudiobookResume / MaxAudiobookResume), which loses your place in short chapter files.
/// </summary>
public sealed class TrackedPosition : FileBound
{
    public long P { get; set; }

    public bool F { get; set; }

    public DateTime T { get; set; }

    public TrackedPosition Copy() => (TrackedPosition)MemberwiseClone();
}

/// <summary>
/// A user-made bookmark inside a book, tied to the file it points into.
/// </summary>
public sealed class Bookmark : FileBound
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");

    public int FileIndex { get; set; }

    public long PositionTicks { get; set; }

    public string Note { get; set; } = string.Empty;

    public DateTime CreatedUtc { get; set; } = DateTime.UtcNow;

    public Bookmark Copy() => (Bookmark)MemberwiseClone();
}

/// <summary>
/// How a user plays one book, the same on every device: its speed and voice boost. Tied to the book's first file.
/// </summary>
public sealed class BookSettings : FileBound
{
    public double? Speed { get; set; }

    public bool? Boost { get; set; }

    public BookSettings Copy() => (BookSettings)MemberwiseClone();
}

/// <summary>
/// Per-user state.
/// </summary>
public sealed class UserProgress
{
    public Dictionary<Guid, TrackedPosition> Items { get; set; } = new();

    /// <summary>Gets or sets bookmarks keyed by book id.</summary>
    public Dictionary<Guid, List<Bookmark>> Bookmarks { get; set; } = new();

    /// <summary>Gets or sets speed and voice boost, keyed by book id.</summary>
    public Dictionary<Guid, BookSettings> Settings { get; set; } = new();

    /// <summary>Gets or sets the speed of books the user hasn't set one for: the last speed they picked.</summary>
    public double? DefaultSpeed { get; set; }

    /// <summary>Gets or sets the sleep timer the user picked last: minutes, or "chapter" (the end of the chapter).</summary>
    public string? SleepTimer { get; set; }

    /// <summary>Gets or sets the hour from which starting a book also starts <see cref="SleepTimer"/> (until 6:00; null: off).</summary>
    public int? BedtimeHour { get; set; }
}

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
    private Dictionary<Guid, UserProgress> _users;

    public ProgressStore(IApplicationPaths paths, ILogger<ProgressStore> logger)
    {
        var file = new Storage.JsonFile(paths, "progress.json", logger);
        _users = file.Read<Dictionary<Guid, UserProgress>>() ?? new();
        // Changes are written in batches (and at once when playback stops) rather than on every progress report.
        _save = new Storage.BatchedSave(file, _lock, () => JsonSerializer.Serialize(_users), TimeSpan.FromSeconds(30));
    }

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

    public void Set(Guid userId, Guid itemId, long positionTicks, bool finished, Library.FileKey? key = null)
    {
        lock (_lock)
        {
            var u = GetOrCreate(userId);
            u.Items.TryGetValue(itemId, out var old);
            positionTicks = Math.Max(0, positionTicks);
            if (old is not null && old.P == positionTicks && old.F == finished && (key is null || key == old.Key))
            {
                return; // a paused player keeps reporting the same position; nothing to save
            }

            var p = old?.Copy() ?? new TrackedPosition();
            p.P = positionTicks;
            p.F = finished;
            p.T = DateTime.UtcNow;
            p.Follow(key);
            u.Items[itemId] = p;
            MarkDirty();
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

    // ------------------------------------------------------------------ speed and voice boost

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

    // ------------------------------------------------------------------ rename / move support

    /// <summary>Copies of the tracked positions of the files <paramref name="include"/> picks (for re-keying after renames).</summary>
    public List<(Guid User, Guid Item, TrackedPosition Position)> AllPositions(Func<Guid, bool>? include = null)
    {
        lock (_lock)
        {
            return _users.SelectMany(u => u.Value.Items.Where(i => include?.Invoke(i.Key) ?? true).Select(i => (u.Key, i.Key, i.Value.Copy()))).ToList();
        }
    }

    /// <summary>Moves a tracked position to a new item id, unless the target already has newer data.</summary>
    public bool MovePosition(Guid userId, Guid fromItem, Guid toItem)
    {
        lock (_lock)
        {
            if (!_users.TryGetValue(userId, out var u) || !u.Items.TryGetValue(fromItem, out var entry))
            {
                return false;
            }

            u.Items.Remove(fromItem);
            if (!u.Items.TryGetValue(toItem, out var existing) || existing.T < entry.T)
            {
                u.Items[toItem] = entry;
            }

            MarkDirty();
            return true;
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
            if (!u.Bookmarks.TryGetValue(toBook, out var list))
            {
                list = new List<Bookmark>();
                u.Bookmarks[toBook] = list;
            }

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

    public void Remove(Guid userId, IEnumerable<Guid> itemIds)
    {
        lock (_lock)
        {
            if (_users.TryGetValue(userId, out var u))
            {
                var removed = false;
                foreach (var id in itemIds)
                {
                    removed |= u.Items.Remove(id);
                }

                if (removed)
                {
                    MarkDirty(); // resetting a book that was never started writes nothing
                }
            }
        }
    }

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
        var bm = new Bookmark { FileIndex = fileIndex, PositionTicks = Math.Max(0, positionTicks), Note = (note ?? string.Empty).Trim() };
        bm.Follow(key);
        if (bm.Note.Length > 500)
        {
            bm.Note = bm.Note[..500];
        }

        lock (_lock)
        {
            var u = GetOrCreate(userId);
            if (!u.Bookmarks.TryGetValue(bookId, out var list))
            {
                list = new List<Bookmark>();
                u.Bookmarks[bookId] = list;
            }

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

    public void Flush() => _save.Flush();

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
}
