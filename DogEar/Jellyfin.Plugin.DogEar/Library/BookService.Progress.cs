using System;
using System.Linq;
using System.Threading;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Model.Entities;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Recording where a user is in a book: a file's progress from playback, finishes, Mark played and unplayed, and a place
/// set by hand. Jellyfin's own played flag and position are kept in step, so its pages and other apps agree.
/// </summary>
public sealed partial class BookService
{
    /// <summary>How soon after Mark played a Mark unplayed undoes it, finish and all (see <see cref="MarkUnplayed"/>).</summary>
    public static readonly TimeSpan MarkUndoWindow = TimeSpan.FromMinutes(10);

    // Files marked finished moments ago, for a moment (see JustFinished).
    private readonly Storage.ExpiringCache<(Guid User, Guid File), bool> _justFinished = new(TimeSpan.FromSeconds(30), 1000);

    /// <summary>
    /// Records where the user is in one file of a book (playback, a stop, the queue moving on): a new listen of a finished
    /// book when the file wasn't in progress (see <see cref="ListeningAgain"/>), and the book's finish when this file
    /// turning finished finishes the book.
    /// </summary>
    public void SetFileProgress(Book? book, User user, Guid fileId, long ticks, bool finished)
    {
        var key = book is not null ? book.KeyAt(book.IndexOf(fileId)) : _index.KeyOf(fileId);
        var prior = _store.Get(user.Id, fileId);
        if (!finished && prior is not { F: false })
        {
            ListeningAgain(book ?? _index.FindByAnyId(fileId), user, fileId);
        }

        var turnsFinished = finished && book is not null && prior is not { F: true };
        var wasFinished = turnsFinished && GetResume(book!, user).IsFinished;
        _store.Set(user.Id, fileId, ticks, finished, key);
        if (turnsFinished)
        {
            NoteFinished(book!, user, wasFinished);
        }
    }

    /// <summary>
    /// A position short of the end is about to be recorded in a file that wasn't in progress. If the book is
    /// finished, this is a new listen, and the files after this one were finished on the last listen, not this one: they
    /// stop counting as finished, keeping when they were heard. Otherwise, at the end of each file of the new listen,
    /// that file and every file after it would be finished, so the book would read as finished: off Continue Listening,
    /// and the next Play would start it over. A book not finished (going back to an earlier part) is left as it is.
    /// </summary>
    private void ListeningAgain(Book? book, User user, Guid fileId)
    {
        var at = book?.IndexOf(fileId) ?? -1;
        if (book is null || at < 0 || GetResume(book, user) is not { IsFinished: true } resume)
        {
            return;
        }

        // Finished before finishes were recorded (a one-file book too): that listen counts, so this one makes it twice
        // when it ends.
        if (_listening.TimesFinished(user.Id, book.Id) == 0)
        {
            _listening.Finish(user.Id, book.Id, resume.LastActivityUtc ?? DateTime.UtcNow, book.KeyAt(0));
        }

        for (var i = at + 1; i < book.Files.Count; i++)
        {
            var f = book.Files[i];
            var tracked = _store.Get(user.Id, f.Id);
            var jellyfin = tracked is null ? _watch.Get(user, f) : default;
            if (tracked is { F: true } || (tracked is null && jellyfin.Played))
            {
                _store.Reopen(user.Id, f.Id, tracked?.T ?? jellyfin.LastPlayedUtc ?? DateTime.MinValue.AddDays(1), book.KeyAt(i));
            }
        }
    }

    /// <summary>
    /// Records a finish when the book is finished now and wasn't before the change the caller just made (playback reaching
    /// the end, Mark played, "listened up to here" on the last chapter). A book finished before counts again only once at
    /// least half of it was heard since (at any speed): replaying its end, or Mark unplayed and played, isn't another
    /// listen. <paramref name="byHand"/>: marked rather than played, so Mark unplayed soon after takes it back.
    /// </summary>
    private void NoteFinished(Book book, User user, bool wasFinished, bool byHand = false)
    {
        if (wasFinished || !GetResume(book, user).IsFinished)
        {
            return;
        }

        if (_listening.TimesFinished(user.Id, book.Id) > 0
            && _listening.ListenedSinceFinished(user.Id, book.Id) * TimeSpan.TicksPerSecond < book.DurationTicks / 2)
        {
            return;
        }

        _listening.Finish(user.Id, book.Id, DateTime.UtcNow, book.KeyAt(0), undoable: byHand);
    }

    /// <summary>Marks every file of the book played. <paramref name="byHand"/>: Mark played, which an early Mark unplayed takes back; false when the player played the book to its end.</summary>
    public void MarkFinished(Book book, User user, bool byHand = true)
    {
        var wasFinished = GetResume(book, user).IsFinished;
        for (var i = 0; i < book.Files.Count; i++)
        {
            var f = book.Files[i];
            _justFinished.Set((user.Id, f.Id), true);
            _store.Set(user.Id, f.Id, f.RunTimeTicks ?? 0, true, book.KeyAt(i));
            SaveWatched(user, f, true, 0, DateTime.UtcNow, UserDataSaveReason.TogglePlayed);
        }

        NoteFinished(book, user, wasFinished, byHand);
    }

    /// <summary>Gets or sets how long after Mark played Jellyfin's reports can't reopen the book (see <see cref="JustFinished"/>).</summary>
    public TimeSpan JustFinishedLifetime
    {
        get => _justFinished.Lifetime;
        set => _justFinished.Lifetime = value;
    }

    /// <summary>
    /// Whether the file was marked finished moments ago: Mark played, or the player ending the book (at its skipped end
    /// credits, or Start now in Up next) and then stopping it or starting the next book. Jellyfin's reports for the file
    /// that follow (its stop, a last progress report) carry the position from before the finish, short of the end, and
    /// are not a new listen: they mustn't reopen the book.
    /// </summary>
    public bool JustFinished(Guid userId, Guid fileId) => _justFinished.TryGet((userId, fileId), out _);

    /// <summary>
    /// Mark unplayed: the book's progress cleared. Right after a Mark played (nothing heard since), that finish is taken
    /// back too: it was a slip, not a listen.
    /// </summary>
    public void MarkUnplayed(Book book, User user)
    {
        _listening.UndoFinish(user.Id, book.Id, MarkUndoWindow);
        ResetProgress(book, user);
    }

    public void ResetProgress(Book book, User user)
    {
        _store.Remove(user.Id, book.Files.Select(f => f.Id));
        foreach (var f in book.Files)
        {
            _justFinished.TryTake((user.Id, f.Id)); // its reports count again at once
            ClearWatched(user, f);
        }
    }

    /// <summary>
    /// Sets where the user is in a book without playing it: earlier files become listened, later ones unlistened.
    /// </summary>
    public void SetPosition(Book book, User user, long bookPositionTicks)
    {
        var wasFinished = GetResume(book, user).IsFinished;
        var total = book.DurationTicks;
        bookPositionTicks = Math.Clamp(bookPositionTicks, 0, Math.Max(0, total));
        if (AtSkippedCredits(book, bookPositionTicks))
        {
            bookPositionTicks = total; // listened up to the end credits, which are skipped: the whole book
        }

        long acc = 0;
        var now = DateTime.UtcNow;
        for (var i = 0; i < book.Files.Count; i++)
        {
            var f = book.Files[i];
            var rt = f.RunTimeTicks ?? 0;
            if (bookPositionTicks >= acc + rt && rt > 0)
            {
                _store.Set(user.Id, f.Id, rt, true, book.KeyAt(i));
                SaveWatched(user, f, true, 0, now.AddSeconds(-(book.Files.Count - i)), UserDataSaveReason.TogglePlayed);
            }
            else if (bookPositionTicks > acc)
            {
                _store.Set(user.Id, f.Id, bookPositionTicks - acc, false, book.KeyAt(i));
                SaveWatched(user, f, false, bookPositionTicks - acc, now, UserDataSaveReason.PlaybackProgress);
            }
            else
            {
                _store.Remove(user.Id, new[] { f.Id });
                ClearWatched(user, f);
            }

            acc += rt;
        }

        NoteFinished(book, user, wasFinished, byHand: true);
    }

    /// <summary>
    /// Where the book ends while credits are skipped: the start of its end credits, in book ticks; null when credits play
    /// or the book has none. The player marks the book finished there, then stops or starts the next book.
    /// </summary>
    public long? SkippedCreditsStart(Book book) =>
        Plugin.Config.SkipCredits && Credits.FirstEndCredits(GetChapters(book, out _)) is { } credits ? credits.BookStartTicks : null;

    /// <summary>
    /// Whether a position in the book (book ticks) is its end because its end credits are skipped: at their start or
    /// later, or up to <see cref="ResumeCalculator.EndToleranceTicks"/> before it.
    /// </summary>
    public bool AtSkippedCredits(Book book, long bookTicks) =>
        SkippedCreditsStart(book) is long start && bookTicks >= start - ResumeCalculator.EndToleranceTicks;

    // Jellyfin's own played flag and position for a file, so its pages and other apps agree with the book.
    private void SaveWatched(User user, BaseItem file, bool played, long position, DateTime lastPlayed, UserDataSaveReason reason)
    {
        var ud = LiveUserData(user, file, out var live);
        if (ud is null)
        {
            return;
        }

        ud.Played = played;
        ud.PlaybackPositionTicks = position;
        ud.LastPlayedDate = lastPlayed;
        _userData.SaveUserData(user, live, ud, reason, CancellationToken.None);
    }

    // Clears Jellyfin's played flag, position and last played date, when there is something to clear.
    private void ClearWatched(User user, BaseItem file)
    {
        var ud = LiveUserData(user, file, out var live);
        if (ud is not null && (ud.Played || ud.PlaybackPositionTicks > 0 || ud.LastPlayedDate.HasValue))
        {
            ud.Played = false;
            ud.PlaybackPositionTicks = 0;
            ud.LastPlayedDate = null;
            _userData.SaveUserData(user, live, ud, UserDataSaveReason.TogglePlayed, CancellationToken.None);
        }
    }

    /// <summary>
    /// Jellyfin's user data for a file, read from the library's live item so a save doesn't overwrite newer fields
    /// (favourite, rating) with the copy the index took when it was built.
    /// </summary>
    private UserItemData? LiveUserData(User user, BaseItem file, out BaseItem live)
    {
        live = _library.GetItemById(file.Id) ?? file;
        return _userData.GetUserData(user, live);
    }
}
