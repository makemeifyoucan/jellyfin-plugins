using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.Json;
using System.Threading;
using MediaBrowser.Common.Configuration;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>One user's listening history.</summary>
public sealed class UserListening
{
    /// <summary>Gets or sets the seconds listened per UTC hour ("yyyyMMddHH") and book: hours, so a day can be counted in the
    /// listener's own time zone.</summary>
    public Dictionary<string, Dictionary<Guid, int>> Hours { get; set; } = new();

    /// <summary>Gets or sets when each book turned finished (UTC), oldest first.</summary>
    public Dictionary<Guid, List<DateTime>> Finished { get; set; } = new();

    /// <summary>Gets or sets the seconds listened to each finished book since it last turned finished.</summary>
    public Dictionary<Guid, long> SinceFinished { get; set; } = new();
}

/// <summary>What listening.json holds.</summary>
public sealed class ListeningData
{
    public Dictionary<Guid, UserListening> Users { get; set; } = new();

    /// <summary>Gets or sets each book's first file, so its history can follow it through a rename (as bookmarks do).</summary>
    public Dictionary<Guid, BookFile> Books { get; set; } = new();
}

/// <summary>A book's first file, by size and lower-case name (see <see cref="Library.FileKey"/>).</summary>
public sealed class BookFile
{
    public long? S { get; set; }

    public string? N { get; set; }

    public Library.FileKey? Key => S is > 0 && N is not null ? new Library.FileKey(S.Value, N) : null;
}

/// <summary>
/// Time listened per book and hour, and the moments books were finished, per user, in listening.json next to
/// progress.json. Hours older than <see cref="Kept"/> are dropped; finishes are kept (a few bytes per book).
/// </summary>
public sealed class ListeningLog : IDisposable
{
    /// <summary>How long hourly totals are kept: a year, plus a month so "this time last year" still has a whole month.</summary>
    public static readonly TimeSpan Kept = TimeSpan.FromDays(400);

    private const string HourFormat = "yyyyMMddHH";
    private static readonly JsonSerializerOptions JsonOptions = new() { WriteIndented = false };

    private readonly object _lock = new();
    private readonly Storage.JsonFile _file;
    private readonly Timer _saveTimer;
    private readonly ListeningData _data;
    private readonly Dictionary<(Guid User, Guid Book), double> _carry = new(); // parts of a second, counted with the next report
    private string? _prunedBefore;
    private bool _dirty;
    private long _version;

    public ListeningLog(IApplicationPaths paths, ILogger<ListeningLog> logger)
    {
        _file = new Storage.JsonFile(paths, "listening.json", logger);
        _data = _file.Read<ListeningData>(JsonOptions) ?? new();
        // Listening adds a little every few seconds; a minute's worth lost in a crash is nothing.
        _saveTimer = new Timer(_ => Flush(), null, TimeSpan.FromMinutes(1), TimeSpan.FromMinutes(1));
    }

    public static string HourKey(DateTime utc) => utc.ToString(HourFormat, CultureInfo.InvariantCulture);

    public static DateTime HourOf(string key) =>
        DateTime.SpecifyKind(DateTime.ParseExact(key, HourFormat, CultureInfo.InvariantCulture), DateTimeKind.Utc);

    /// <summary>Counts the time from <paramref name="fromUtc"/> to <paramref name="toUtc"/> as listened, split over the hours it spans.</summary>
    public void Add(Guid userId, Guid bookId, DateTime fromUtc, DateTime toUtc, Library.FileKey? firstFile = null)
    {
        if (toUtc <= fromUtc)
        {
            return;
        }

        lock (_lock)
        {
            Remember(bookId, firstFile);
            var user = GetOrCreate(userId);
            var hours = user.Hours;
            var carry = _carry.GetValueOrDefault((userId, bookId));
            var added = 0L;
            for (var start = fromUtc; start < toUtc;)
            {
                var hour = new DateTime(start.Year, start.Month, start.Day, start.Hour, 0, 0, DateTimeKind.Utc);
                var end = hour.AddHours(1) < toUtc ? hour.AddHours(1) : toUtc;
                // Whole seconds; the rest goes with the next piece (reports a fraction of a second apart add up).
                var exact = (end - start).TotalSeconds + carry;
                var seconds = (int)exact;
                carry = exact - seconds;
                added += seconds;
                if (seconds > 0)
                {
                    var key = HourKey(hour);
                    if (!hours.TryGetValue(key, out var books))
                    {
                        hours[key] = books = new Dictionary<Guid, int>();
                    }

                    AddCapped(books, bookId, seconds);
                }

                start = end;
            }

            _carry[(userId, bookId)] = carry;
            if (user.Finished.ContainsKey(bookId))
            {
                user.SinceFinished[bookId] = user.SinceFinished.GetValueOrDefault(bookId) + added;
            }

            MarkDirty();
        }
    }

    /// <summary>Records that the book turned finished.</summary>
    public void Finish(Guid userId, Guid bookId, DateTime atUtc, Library.FileKey? firstFile = null)
    {
        lock (_lock)
        {
            Remember(bookId, firstFile);
            var finished = GetOrCreate(userId).Finished;
            if (!finished.TryGetValue(bookId, out var list))
            {
                finished[bookId] = list = new List<DateTime>();
            }

            list.Add(atUtc);
            list.Sort();
            GetOrCreate(userId).SinceFinished.Remove(bookId);
            MarkDirty();
        }
    }

    /// <summary>The seconds listened to the book since it last turned finished (0: never finished).</summary>
    public long ListenedSinceFinished(Guid userId, Guid bookId)
    {
        lock (_lock)
        {
            return _data.Users.TryGetValue(userId, out var u) ? u.SinceFinished.GetValueOrDefault(bookId) : 0;
        }
    }

    public int TimesFinished(Guid userId, Guid bookId)
    {
        lock (_lock)
        {
            return _data.Users.TryGetValue(userId, out var u) && u.Finished.TryGetValue(bookId, out var list) ? list.Count : 0;
        }
    }

    /// <summary>A copy of the user's history.</summary>
    public UserListening Snapshot(Guid userId)
    {
        lock (_lock)
        {
            if (!_data.Users.TryGetValue(userId, out var u))
            {
                return new UserListening();
            }

            return new UserListening
            {
                Hours = u.Hours.ToDictionary(h => h.Key, h => new Dictionary<Guid, int>(h.Value)),
                Finished = u.Finished.ToDictionary(f => f.Key, f => f.Value.ToList()),
                SinceFinished = new Dictionary<Guid, long>(u.SinceFinished)
            };
        }
    }

    /// <summary>The books whose history can follow a rename: those with a first file remembered.</summary>
    public List<(Guid Book, Library.FileKey? FirstFile)> KnownBooks()
    {
        lock (_lock)
        {
            return _data.Books.Select(b => (b.Key, b.Value.Key)).ToList();
        }
    }

    /// <summary>Moves everyone's history of a book to its new id (renamed, or combined into one file).</summary>
    public void MoveBook(Guid fromBook, Guid toBook, Library.FileKey? firstFile = null)
    {
        if (fromBook == toBook)
        {
            return;
        }

        lock (_lock)
        {
            var moved = _data.Books.Remove(fromBook);
            Remember(toBook, firstFile);
            foreach (var u in _data.Users.Values)
            {
                foreach (var books in u.Hours.Values)
                {
                    if (books.Remove(fromBook, out var s))
                    {
                        AddCapped(books, toBook, s);
                        moved = true;
                    }
                }

                if (u.Finished.Remove(fromBook, out var list))
                {
                    u.Finished[toBook] = (u.Finished.TryGetValue(toBook, out var had) ? had.Concat(list) : list).OrderBy(d => d).ToList();
                    moved = true;
                }

                if (u.SinceFinished.Remove(fromBook, out var since))
                {
                    u.SinceFinished[toBook] = u.SinceFinished.GetValueOrDefault(toBook) + since;
                }
            }

            if (moved)
            {
                MarkDirty();
            }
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

            Prune(DateTime.UtcNow - Kept);
            json = JsonSerializer.Serialize(_data, JsonOptions);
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

    // An hour holds at most an hour of a book.
    private static void AddCapped(Dictionary<Guid, int> books, Guid bookId, int seconds) =>
        books[bookId] = Math.Min(3600, books.GetValueOrDefault(bookId) + seconds);

    // Keys sort as their hours do, so older ones compare lower. Hours only expire as the clock passes one, so once an
    // hour is enough. A book with no history left forgets its first file.
    private void Prune(DateTime before)
    {
        var oldest = HourKey(before);
        if (oldest == _prunedBefore)
        {
            return;
        }

        _prunedBefore = oldest;
        foreach (var u in _data.Users.Values)
        {
            foreach (var key in u.Hours.Keys.Where(k => string.CompareOrdinal(k, oldest) < 0).ToList())
            {
                u.Hours.Remove(key);
            }
        }

        var known = _data.Users.Values.SelectMany(u => u.Hours.Values.SelectMany(h => h.Keys).Concat(u.Finished.Keys)).ToHashSet();
        foreach (var id in _data.Books.Keys.Where(id => !known.Contains(id)).ToList())
        {
            _data.Books.Remove(id);
        }
    }

    private void Remember(Guid bookId, Library.FileKey? firstFile)
    {
        if (firstFile is not null && !(_data.Books.TryGetValue(bookId, out var k) && k.Key == firstFile))
        {
            _data.Books[bookId] = new BookFile { S = firstFile.Size, N = firstFile.Name };
            MarkDirty();
        }
    }

    private void MarkDirty()
    {
        _dirty = true;
        _version++;
    }

    private UserListening GetOrCreate(Guid userId)
    {
        if (!_data.Users.TryGetValue(userId, out var u))
        {
            _data.Users[userId] = u = new UserListening();
        }

        return u;
    }
}
