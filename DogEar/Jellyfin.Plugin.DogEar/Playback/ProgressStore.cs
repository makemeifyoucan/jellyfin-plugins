using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Common.Configuration;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// Exact per-file position for one user. Jellyfin itself drops positions in the first and last few minutes of an
/// audiobook (MinAudiobookResume / MaxAudiobookResume), which loses your place in short chapter files.
/// </summary>
public sealed class TrackedPosition
{
    public long P { get; set; }

    public bool F { get; set; }

    public DateTime T { get; set; }

    /// <summary>Gets or sets the file size, so the entry can follow the file through a rename or move.</summary>
    public long? S { get; set; }

    /// <summary>Gets or sets the lower-case file name (tie-breaker for <see cref="S"/>).</summary>
    public string? N { get; set; }

    public Library.FileKey? Key => S is > 0 && N is not null ? new Library.FileKey(S.Value, N) : null;
}

/// <summary>
/// A user-made bookmark inside a book.
/// </summary>
public sealed class Bookmark
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");

    public int FileIndex { get; set; }

    public long PositionTicks { get; set; }

    public string Note { get; set; } = string.Empty;

    public DateTime CreatedUtc { get; set; } = DateTime.UtcNow;

    /// <summary>Gets or sets the size of the file the bookmark points into (to follow renames).</summary>
    public long? S { get; set; }

    public string? N { get; set; }
}

/// <summary>
/// How a user plays one book, the same on every device: its speed and voice boost.
/// </summary>
public sealed class BookSettings
{
    public double? Speed { get; set; }

    public bool? Boost { get; set; }

    /// <summary>Gets or sets the size of the book's first file (to follow renames, like bookmarks).</summary>
    public long? S { get; set; }

    public string? N { get; set; }

    public Library.FileKey? Key => S is > 0 && N is not null ? new Library.FileKey(S.Value, N) : null;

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
/// Persists tracked positions and bookmarks to a JSON file in the plugin's data folder.
/// </summary>
public sealed class ProgressStore : IDisposable
{
    /// <summary>More than anyone sets by hand; the cap only stops a client from growing the file without end.</summary>
    public const int MaxBookmarksPerBook = 1000;

    private static readonly JsonSerializerOptions JsonOptions = new() { WriteIndented = false };

    private readonly object _lock = new();
    private readonly Storage.JsonFile _file;
    private readonly Timer _saveTimer;
    private Dictionary<Guid, UserProgress> _users;
    private bool _dirty;
    private long _version;

    public ProgressStore(IApplicationPaths paths, ILogger<ProgressStore> logger)
    {
        _file = new Storage.JsonFile(paths, "progress.json", logger);
        _users = _file.Read<Dictionary<Guid, UserProgress>>(JsonOptions) ?? new();
        // Changes are written in batches (and at once when playback stops) rather than on every progress report.
        _saveTimer = new Timer(_ => Flush(), null, TimeSpan.FromSeconds(30), TimeSpan.FromSeconds(30));
    }

    public TrackedPosition? Get(Guid userId, Guid itemId)
    {
        lock (_lock)
        {
            return _users.TryGetValue(userId, out var u) && u.Items.TryGetValue(itemId, out var p)
                ? new TrackedPosition { P = p.P, F = p.F, T = p.T, S = p.S, N = p.N }
                : null;
        }
    }

    public void Set(Guid userId, Guid itemId, long positionTicks, bool finished, Library.FileKey? key = null)
    {
        lock (_lock)
        {
            var u = GetOrCreate(userId);
            u.Items.TryGetValue(itemId, out var old);
            positionTicks = Math.Max(0, positionTicks);
            if (old is not null && old.P == positionTicks && old.F == finished && (key is null || (old.S == key.Size && old.N == key.Name)))
            {
                return; // a paused player keeps reporting the same position; nothing to save
            }

            u.Items[itemId] = new TrackedPosition
            {
                P = positionTicks,
                F = finished,
                T = DateTime.UtcNow,
                S = key?.Size ?? old?.S,
                N = key?.Name ?? old?.N
            };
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
            u.Items[itemId] = new TrackedPosition { P = 0, F = false, T = heardUtc, S = key?.Size ?? old?.S, N = key?.Name ?? old?.N };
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
                s.S = firstFile?.Size ?? s.S;
                s.N = firstFile?.Name ?? s.N;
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

    /// <summary>Copies of everyone's book settings (for re-keying after renames).</summary>
    public List<(Guid User, Guid Book, BookSettings Settings)> AllSettings()
    {
        lock (_lock)
        {
            return _users.SelectMany(u => u.Value.Settings.Select(s => (u.Key, s.Key, s.Value.Copy()))).ToList();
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
            foreach (var (id, u) in _users)
            {
                if ((userId is not null && id != userId) || !u.Settings.Remove(fromBook, out var s))
                {
                    continue;
                }

                s.S = firstFile?.Size ?? s.S;
                s.N = firstFile?.Name ?? s.N;
                if (u.Settings.TryAdd(toBook, s))
                {
                    moved++;
                }
            }

            if (moved > 0)
            {
                MarkDirty();
            }

            return moved;
        }
    }

    // ------------------------------------------------------------------ rename / move support

    /// <summary>Snapshot of every tracked position (for re-keying after renames).</summary>
    public List<(Guid User, Guid Item, TrackedPosition Position)> AllPositions()
    {
        lock (_lock)
        {
            return _users.SelectMany(u => u.Value.Items.Select(i => (u.Key, i.Key, new TrackedPosition { P = i.Value.P, F = i.Value.F, T = i.Value.T, S = i.Value.S, N = i.Value.N }))).ToList();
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

    /// <summary>Copies of every bookmark list (for re-keying after renames); changing them changes nothing stored.</summary>
    public List<(Guid User, Guid Book, List<Bookmark> Bookmarks)> AllBookmarks()
    {
        lock (_lock)
        {
            return _users.SelectMany(u => u.Value.Bookmarks.Select(b => (u.Key, b.Key, b.Value.Select(Copy).ToList()))).ToList();
        }
    }

    private static Bookmark Copy(Bookmark b) => new()
    {
        Id = b.Id,
        FileIndex = b.FileIndex,
        PositionTicks = b.PositionTicks,
        Note = b.Note,
        CreatedUtc = b.CreatedUtc,
        S = b.S,
        N = b.N
    };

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
        var bm = new Bookmark { FileIndex = fileIndex, PositionTicks = Math.Max(0, positionTicks), Note = (note ?? string.Empty).Trim(), S = key?.Size, N = key?.Name };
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

    public void Flush()
    {
        string json;
        long version;
        lock (_lock)
        {
            if (!_dirty)
            {
                return;
            }

            json = JsonSerializer.Serialize(_users, JsonOptions);
            version = _version;
            _dirty = false;
        }

        if (!_file.Write(json, version))
        {
            lock (_lock)
            {
                _dirty = true; // try again with the next save
            }
        }
    }

    public void Dispose()
    {
        _saveTimer.Dispose();
        Flush();
    }

    private void MarkDirty()
    {
        _dirty = true;
        _version++;
    }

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
