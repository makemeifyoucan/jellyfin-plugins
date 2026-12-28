using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.Json;
using MediaBrowser.Common.Configuration;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// Time listened per book and hour, and the moments books were finished, per user, in listening.json next to
/// progress.json. Hours older than <see cref="Kept"/> are dropped; finishes are kept (a few bytes per book).
/// </summary>
public sealed class ListeningLog : IDisposable
{
    /// <summary>How long hourly totals are kept: a year, plus a month so "this time last year" still has a whole month.</summary>
    public static readonly TimeSpan Kept = TimeSpan.FromDays(400);

    private const string HourFormat = "yyyyMMddHH";

    // The furthest a listen steps back by itself, after a pause. Never more than half of the way back to its file's start
    // (Reopened): a new listen begins there.
    private static readonly long Rewind = TimeSpan.FromSeconds(SmartRewind.MaxFixedSeconds).Ticks;

    private readonly object _lock = new();
    private readonly Storage.BatchedSave _save;
    private ListeningData _data;
    private readonly Dictionary<(Guid User, Guid Book), double> _carry = new(); // parts of a second, counted with the next report
    private readonly Dictionary<(Guid User, Guid Book), HandMark> _undoable = new(); // see UndoFinish
    private string? _prunedBefore;

    public ListeningLog(IApplicationPaths paths, ILogger<ListeningLog> logger)
    {
        var file = new Storage.JsonFile(paths, "listening.json", logger);
        _data = file.Read<ListeningData>() ?? new();
        // Listening adds a little every few seconds; a minute's worth lost in a crash is nothing.
        _save = new Storage.BatchedSave(
            file,
            _lock,
            () =>
            {
                Prune(DateTime.UtcNow - Kept);
                return JsonSerializer.Serialize(_data);
            },
            TimeSpan.FromMinutes(1),
            logger);
        _save.ReadAgainWith<ListeningData>(read =>
        {
            _data = read ?? new();
            _prunedBefore = null; // the data swapped in is pruned at the next save, as at start
        });
    }

    public static string HourKey(DateTime utc) => utc.ToString(HourFormat, CultureInfo.InvariantCulture);

    public static DateTime HourOf(string key) =>
        DateTime.SpecifyKind(DateTime.ParseExact(key, HourFormat, CultureInfo.InvariantCulture), DateTimeKind.Utc);

    /// <summary>
    /// Counts the time from <paramref name="fromUtc"/> to <paramref name="toUtc"/> as listened, split over the hours it
    /// spans. <paramref name="heard"/>: how much of the book that time played (by its position; the time itself when not given).
    /// </summary>
    public void Add(Guid userId, Guid bookId, DateTime fromUtc, DateTime toUtc, Library.FileKey? firstFile = null, TimeSpan? heard = null)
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
                user.SinceFinished[bookId] = user.SinceFinished.GetValueOrDefault(bookId) + (heard is { } h ? Math.Max(0, h.TotalSeconds) : added);
            }

            MarkDirty();
        }
    }

    /// <summary>
    /// Records that the book turned finished. <paramref name="undoable"/>: marked by hand (Mark played), so Mark unplayed
    /// soon after takes it back (<see cref="UndoFinish"/>). <paramref name="from"/>: where the user was then, when the
    /// book was in progress: its file and the place in it (<see cref="Reopened"/>).
    /// </summary>
    public void Finish(Guid userId, Guid bookId, DateTime atUtc, Library.FileKey? firstFile = null, bool undoable = false, (int File, long Ticks)? from = null)
    {
        lock (_lock)
        {
            Remember(bookId, firstFile);
            var user = GetOrCreate(userId);
            if (!user.Finished.TryGetValue(bookId, out var list))
            {
                user.Finished[bookId] = list = new List<DateTime>();
            }

            list.Add(atUtc);
            list.Sort();
            user.SinceFinished.Remove(bookId, out var heardBefore);
            if (undoable)
            {
                _undoable[(userId, bookId)] = new HandMark(atUtc, heardBefore, from, false);
            }
            else
            {
                _undoable.Remove((userId, bookId));
            }

            MarkDirty();
        }
    }

    /// <summary>
    /// Takes back a finish marked by hand within <paramref name="within"/>: Mark played undone by Mark unplayed. Not once some
    /// of a new listen was heard (<see cref="Reopened"/>), nor when it is settled (<see cref="Settle"/>). What was heard
    /// before the mark, and since, counts towards the next finish again. Whether it did.
    /// </summary>
    public bool UndoFinish(Guid userId, Guid bookId, TimeSpan within)
    {
        lock (_lock)
        {
            if (!_undoable.Remove((userId, bookId), out var mark) || DateTime.UtcNow - mark.At > within
                || !_data.Users.TryGetValue(userId, out var user) || (mark.Anew && user.SinceFinished.GetValueOrDefault(bookId) > 0)
                || !user.Finished.TryGetValue(bookId, out var list) || !list.Remove(mark.At))
            {
                return false;
            }

            if (list.Count == 0)
            {
                user.Finished.Remove(bookId);
                user.SinceFinished.Remove(bookId);
            }
            else
            {
                user.SinceFinished[bookId] = mark.HeardBefore + user.SinceFinished.GetValueOrDefault(bookId);
            }

            MarkDirty();
            return true;
        }
    }

    /// <summary>
    /// A play's place makes the finished book one in progress again. Past where it was marked played by hand within
    /// <paramref name="within"/>, or a rewind short of there, that is the listen it was marked in: the mark was a slip, and
    /// its finish is taken back. Further back it is a new listen, as a finished book starts at its beginning: the finish
    /// stays. Whether it was taken back.
    /// </summary>
    public bool Reopened(Guid userId, Guid bookId, (int File, long Ticks) place, TimeSpan within)
    {
        lock (_lock)
        {
            if (!_undoable.TryGetValue((userId, bookId), out var mark))
            {
                return false;
            }

            if (mark.From is { } from && place.CompareTo((from.File, from.Ticks - Math.Min(Rewind, from.Ticks / 2))) >= 0)
            {
                return UndoFinish(userId, bookId, within);
            }

            _undoable[(userId, bookId)] = mark with { Anew = true };
            return false;
        }
    }

    /// <summary>A finish marked by hand stays from here on: the book played to its end, or was started over.</summary>
    /// <returns>The mark, if there was one, for <see cref="Unsettle"/>.</returns>
    public HandMark? Settle(Guid userId, Guid bookId)
    {
        lock (_lock)
        {
            _undoable.Remove((userId, bookId), out var mark);
            return mark;
        }
    }

    /// <summary>
    /// The start over that settled this mark wasn't heard: it can be taken back again, while it is still the book's last
    /// finish. <paramref name="anew"/>: the book was reopened meanwhile.
    /// </summary>
    public void Unsettle(Guid userId, Guid bookId, HandMark mark, bool anew)
    {
        lock (_lock)
        {
            if (_data.Users.TryGetValue(userId, out var user) && user.Finished.TryGetValue(bookId, out var list) && list.LastOrDefault() == mark.At)
            {
                _undoable.TryAdd((userId, bookId), mark with { Anew = mark.Anew || anew });
            }
        }
    }

    /// <summary>
    /// A finish marked by hand (<see cref="Finish"/>): when, how much of the book was heard before it, where the listener was
    /// then, and whether a new listen has reopened the book since.
    /// </summary>
    public sealed record HandMark(DateTime At, double HeardBefore, (int File, long Ticks)? From, bool Anew);

    /// <summary>How much of the book was heard since it last turned finished, in seconds of the book (0: never finished).</summary>
    public double ListenedSinceFinished(Guid userId, Guid bookId)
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
                SinceFinished = new Dictionary<Guid, double>(u.SinceFinished)
            };
        }
    }

    /// <summary>The books whose history can follow a rename (those with a first file remembered), of those <paramref name="include"/> picks.</summary>
    public List<(Guid Book, Library.FileKey? FirstFile)> KnownBooks(Func<Guid, bool>? include = null)
    {
        lock (_lock)
        {
            return _data.Books.Where(b => include?.Invoke(b.Key) ?? true).Select(b => (b.Key, b.Value.Key)).ToList();
        }
    }

    /// <summary>Brings the key of the file each book's history is tied to up to date (<paramref name="tiedFile"/>: as ProgressStore's).</summary>
    public void RefreshKeys(Func<Guid, Library.FileKey?, Library.FileKey?> tiedFile)
    {
        lock (_lock)
        {
            var changed = false;
            foreach (var (id, book) in _data.Books)
            {
                changed |= book.Follow(tiedFile(id, book.Key));
            }

            if (changed)
            {
                MarkDirty();
            }
        }
    }

    /// <summary>
    /// Moves everyone's history of a book to its new id (renamed, or combined into one file). A book that keeps its id
    /// with new files (each converted to another format) only takes its new first file, so the history follows it.
    /// </summary>
    public void MoveBook(Guid fromBook, Guid toBook, Library.FileKey? firstFile = null)
    {
        if (fromBook == toBook)
        {
            lock (_lock)
            {
                if (_data.Books.ContainsKey(toBook))
                {
                    Remember(toBook, firstFile);
                }
            }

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

            // What is only in memory follows too: a part of a second, and a Mark played that Mark unplayed can still undo.
            foreach (var key in _carry.Keys.Where(k => k.Book == fromBook).ToList())
            {
                _carry.Remove(key, out var part);
                _carry[(key.User, toBook)] = _carry.GetValueOrDefault((key.User, toBook)) + part;
            }

            foreach (var key in _undoable.Keys.Where(k => k.Book == fromBook).ToList())
            {
                if (_undoable.Remove(key, out var mark))
                {
                    _undoable.TryAdd((key.User, toBook), mark);
                }
            }

            if (moved)
            {
                MarkDirty();
            }
        }
    }

    public void Flush() => _save.Flush();

    public void Dispose() => _save.Dispose();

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
            var file = new BookFile();
            file.Follow(firstFile);
            _data.Books[bookId] = file;
            MarkDirty();
        }
    }

    private void MarkDirty() => _save.MarkDirty();

    private UserListening GetOrCreate(Guid userId)
    {
        if (!_data.Users.TryGetValue(userId, out var u))
        {
            _data.Users[userId] = u = new UserListening();
        }

        return u;
    }
}
