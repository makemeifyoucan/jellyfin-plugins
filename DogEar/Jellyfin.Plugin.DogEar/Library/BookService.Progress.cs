using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Recording where a user is in a book: a file's progress from playback, finishes, Mark played and unplayed, and a place
/// set by hand. Jellyfin's own played flag and position are kept in step, so its pages and other apps agree.
/// </summary>
public sealed partial class BookService
{
    /// <summary>How soon after Mark played a Mark unplayed undoes it, finish and all (see <see cref="MarkUnplayed"/>).</summary>
    public static readonly TimeSpan MarkUndoWindow = TimeSpan.FromMinutes(10);

    // The furthest a listen steps back by itself, after a pause.
    private static readonly long LongestRewindTicks = TimeSpan.FromSeconds(SmartRewind.MaxFixedSeconds).Ticks;

    // Files marked finished moments ago, for a moment (see JustFinished): when, and the play that counts since (PlayedAgain,
    // PlaysOnAs). Room for the longest books, of over 1,000 files.
    private readonly Storage.ExpiringCache<(Guid User, Guid File), FinishMark> _justFinished = new(TimeSpan.FromSeconds(30), 20_000);

    /// <summary>
    /// Records where the user is in one file of a book (playback, a stop, the queue moving on): a new listen of a finished
    /// book when the file wasn't in progress (see <see cref="ListeningAgain"/>), and the book's finish when this file
    /// turning finished finishes the book. <paramref name="playedOn"/>: the device that played it. <paramref name="heardUtc"/>:
    /// when, also for the same place again, which otherwise keeps its time. <paramref name="page"/>: the device's page that
    /// played it, when its play names one.
    /// </summary>
    public void SetFileProgress(Book? book, User user, Guid fileId, long ticks, bool finished, string? playedOn = null, DateTime? heardUtc = null, string? page = null)
    {
        var key = book is not null ? book.KeyAt(book.IndexOf(fileId)) : _index.KeyOf(fileId);
        var prior = _store.Get(user.Id, fileId);
        if (!finished && prior is not { F: false })
        {
            ListeningAgain(book ?? _index.FindByAnyId(fileId), user, fileId, ticks);
        }

        var turnedFinished = finished && prior is not { F: true } ? book : null;
        var before = turnedFinished is null ? null : GetResume(turnedFinished, user);
        _store.Set(user.Id, fileId, ticks, finished, key, heardUtc, playedOn, page);
        if (turnedFinished is not null && before is not null)
        {
            NoteFinished(turnedFinished, user, before);
        }

        if (finished && book?.IsLastFile(fileId) == true)
        {
            _listening.Settle(user.Id, book.Id);
        }
    }

    /// <summary>
    /// A position short of the end is about to be recorded in a file that wasn't in progress. If the book is
    /// finished, this is a new listen, and the files after this one were finished on the last listen, not this one: they
    /// stop counting as finished, keeping when they were heard. Otherwise, at the end of each file of the new listen,
    /// that file and every file after it would be finished, so the book would read as finished: off Continue Listening,
    /// and the next Play would start it over. A book not finished (going back to an earlier part) is left as it is.
    /// </summary>
    private void ListeningAgain(Book? book, User user, Guid fileId, long ticks)
    {
        var at = book?.IndexOf(fileId) ?? -1;
        if (book is null || at < 0)
        {
            return;
        }

        var inputs = FileInputs(book, user);
        var resume = ResumeCalculator.Calculate(inputs);
        if (!resume.IsFinished)
        {
            return;
        }

        // Marked played by a slip as it played, and its player put the place back: the same listen goes on, and the finish goes
        // with the mark (as in audiobookshelf, which clears its finish then: MediaProgress.js, applyProgressUpdate).
        var sameListen = _listening.Reopened(user.Id, book.Id, (at, ticks), MarkUndoWindow);

        // Finished before finishes were recorded (a one-file book too): that listen counts, so this one makes it twice
        // when it ends.
        if (!sameListen && _listening.TimesFinished(user.Id, book.Id) == 0)
        {
            _listening.Finish(user.Id, book.Id, resume.LastActivityUtc ?? DateTime.UtcNow, book.KeyAt(0));
        }

        // Finished as the book's progress counts it (ResumeCalculator).
        for (var i = at + 1; i < book.Files.Count; i++)
        {
            ResumeCalculator.Effective(inputs[i], out _, out var finished, out var heard);
            if (finished && heard is { } time) // a finished file always has one
            {
                _store.Reopen(user.Id, book.Files[i].Id, time, book.KeyAt(i));
            }
        }
    }

    /// <summary>
    /// Records a finish when the book is finished now and wasn't before the change the caller just made (playback reaching
    /// the end, Mark played, "listened up to here" on the last chapter). A book finished before counts again only once at
    /// least half of it was heard since (at any speed): replaying its end, or Mark unplayed and played, isn't another
    /// listen. <paramref name="before"/>: the book's progress before that change. <paramref name="byHand"/>: marked rather
    /// than played, so Mark unplayed soon after takes it back.
    /// </summary>
    private void NoteFinished(Book book, User user, ResumePoint before, bool byHand = false)
    {
        if (before.IsFinished || !GetResume(book, user).IsFinished)
        {
            return;
        }

        if (_listening.TimesFinished(user.Id, book.Id) > 0
            && _listening.ListenedSinceFinished(user.Id, book.Id) * TimeSpan.TicksPerSecond < book.DurationTicks / 2)
        {
            return;
        }

        _listening.Finish(user.Id, book.Id, DateTime.UtcNow, book.KeyAt(0), undoable: byHand, from: byHand && before.IsInProgress ? SameListenFrom(book, before) : null);
    }

    // The earliest place where the listen that is here goes on: a rewind back, into the file before too, but nearer to here
    // than to where a new listen begins (after the opening credits, when those are skipped).
    private (int File, long Ticks) SameListenFrom(Book book, ResumePoint here)
    {
        var begins = StartOfStory(book, NewPlan(book));
        var heard = here.BookPositionTicks - book.StartOf(begins.StartIndex) - begins.StartPositionTicks;
        var back = Math.Min(LongestRewindTicks, Math.Max(0, heard) / 2);
        return back <= here.PositionTicks ? (here.FileIndex, here.PositionTicks - back) : book.Locate(here.BookPositionTicks - back);
    }

    /// <summary>Marks every file of the book played. <paramref name="byHand"/>: Mark played, which an early Mark unplayed takes back; false when the player played the book to its end.</summary>
    public void MarkFinished(Book book, User user, bool byHand = true)
    {
        var before = GetResume(book, user);
        for (var i = 0; i < book.Files.Count; i++)
        {
            var f = book.Files[i];
            _justFinished.Set((user.Id, f.Id), new FinishMark());
            _store.Set(user.Id, f.Id, f.RunTimeTicks ?? 0, true, book.KeyAt(i));
            SaveWatched(user, f, true, 0, DateTime.UtcNow, UserDataSaveReason.TogglePlayed);
        }

        NoteFinished(book, user, before, byHand);
        if (!byHand)
        {
            _listening.Settle(user.Id, book.Id);
        }
    }

    /// <summary>Gets or sets how long after Mark played Jellyfin's reports can't reopen the book (see <see cref="JustFinished"/>).</summary>
    public TimeSpan JustFinishedLifetime
    {
        get => _justFinished.Lifetime;
        set => _justFinished.Lifetime = value;
    }

    /// <summary>
    /// Whether the file was marked finished moments ago: Mark played, a place set after it (<see cref="SetPosition"/>), or
    /// the player ending the book (at its skipped end credits, or Start now in Up next) and then stopping it or starting
    /// the next book. Jellyfin's reports for the file that follow (its stop, a last progress report) carry the position
    /// from before the finish, short of the end, and are not a new listen: they mustn't reopen the book. The file started
    /// again meanwhile counts at once by its play session id, <paramref name="playId"/>, when the listener went to it since
    /// (<see cref="PlayedAgain"/>, <see cref="PlaysOnAs"/>), else once the time is up: a start alone doesn't tell the
    /// listener's own from the queue of a device that was playing the book, nor its reports from the late Stop of the play
    /// before it. Jellyfin saves them on the session's own copy of the file, read before the finish, so its played mark is
    /// lost (UserDataManager.cs v12.4 lines 369-377, SessionManager.cs lines 973, 998, 1184, 1201) and is put back
    /// (<see cref="PutBackJellyfinCopy"/>). Not once the finish was taken back: Jellyfin's own Mark unplayed removes the
    /// finished record (WatchState).
    /// </summary>
    public bool JustFinished(Guid userId, Guid fileId, string? playId = null) => _justFinished.TryGet((userId, fileId), out var mark)
        && DateTime.UtcNow - mark.At < _justFinished.Lifetime // kept from then, also when put back (PutBackCleared)
        && _store.Get(userId, fileId) is { } record
        && (mark.Play is null ? record.F : mark.Play != playId);

    /// <summary>Gets a value indicating whether any file was marked finished moments ago: with none, there is nothing to play again.</summary>
    public bool AnyJustFinished => _justFinished.Count > 0;

    /// <summary>
    /// The listener went to the file, <paramref name="at"/> that time, in this play of it. Marked finished moments ago, and
    /// before that, they went back to it: this play counts, and still no other.
    /// </summary>
    public void PlayedAgain(Guid userId, Guid fileId, string? playId, DateTime at)
    {
        if (!string.IsNullOrEmpty(playId) && _justFinished.TryGet((userId, fileId), out var mark) && at > mark.At)
        {
            mark.Play = playId;
        }
    }

    /// <summary>
    /// A report's play session id, or a Stop's: the play the file had on the device can go on under it, once a seek or a failed
    /// load had it converted anew (playbackmanager.js v12.4 lines 1672, 3512-3529), and counts as before
    /// (<see cref="PlayedAgain"/>). Only a report tells an id that <paramref name="isNew"/>: a Stop with one can be the late one
    /// of the play before.
    /// </summary>
    public void PlaysOnAs(Guid userId, Guid fileId, string? deviceId, string? playId, long ticks, bool isNew)
    {
        if (!string.IsNullOrEmpty(playId) && Unheard.GoesOnAs(userId, deviceId, fileId, playId, ticks, isNew, PlaybackMonitor.ListeningClock()) is { } before
            && _justFinished.TryGet((userId, fileId), out var mark) && mark.Play == before)
        {
            mark.Play = playId;
        }
    }

    /// <summary>
    /// Mark unplayed: the book's progress cleared. Right after a Mark played, before a play reopened the book
    /// (<see cref="ListeningAgain"/>), that finish is taken back too: it was a slip, not a listen.
    /// </summary>
    /// <returns>Whether all of it was cleared (<see cref="ResetProgress"/>).</returns>
    public bool MarkUnplayed(Book book, User user)
    {
        _listening.UndoFinish(user.Id, book.Id, MarkUndoWindow);
        return ResetProgress(book, user);
    }

    /// <summary>
    /// Whether a book isn't finished, or not any more. Not one whose place was cleared here and has none since, though
    /// Jellyfin has a copy left: a Mark unplayed that couldn't clear them all (<see cref="ResetProgress"/>) can be tried
    /// again.
    /// </summary>
    public bool StartedAgain(Book book, User user)
        => !GetResume(book, user).IsFinished && !book.Files.All(f => _store.Cleared(user.Id, f.Id));

    /// <summary>Clears the book's progress.</summary>
    /// <returns>
    /// Whether Jellyfin's copies were cleared too: one it couldn't save (its database busy) is the file's place again, now
    /// that DogEar has none.
    /// </returns>
    public bool ResetProgress(Book book, User user)
    {
        _store.Remove(user.Id, book.Files.Select(f => f.Id));
        var all = true;
        foreach (var f in book.Files)
        {
            _justFinished.TryTake((user.Id, f.Id)); // its reports count again at once
            all &= ClearWatched(user, f);
        }

        return all;
    }

    /// <summary>
    /// Sets where the user is in a book without playing it: earlier files become listened, later ones unlistened, and
    /// Jellyfin's reports for those count at once (see <see cref="JustFinished"/>). Short of the end of a book finished
    /// by a Mark played moments ago, that finish is taken back as <see cref="MarkUnplayed"/> does: the way to undo the
    /// slip and keep the place. A file Jellyfin hasn't measured has no length to be part-way in: it is listened when the
    /// place is past it, not when it is at its start (the end of the file before: also where the page's "listened up to
    /// here" on that one's last chapter puts it), so the book goes on there. With no file measured no place can be told,
    /// and nothing changes.
    /// </summary>
    /// <returns>
    /// Whether the place was set. All but: a later file's copy of Jellyfin's couldn't be cleared (its database busy), and
    /// counts as heard (<see cref="ResetProgress"/>).
    /// </returns>
    public PlaceSet SetPosition(Book book, User user, long bookPositionTicks)
    {
        var total = book.DurationTicks;
        if (total <= 0)
        {
            return PlaceSet.NoLength;
        }

        var cleared = true;
        var before = GetResume(book, user);
        bookPositionTicks = Math.Clamp(bookPositionTicks, 0, total);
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
            if (bookPositionTicks >= acc + rt && bookPositionTicks > acc)
            {
                _justFinished.Set((user.Id, f.Id), new FinishMark()); // another device's Stop in it mustn't take the place back
                _store.Set(user.Id, f.Id, rt, true, book.KeyAt(i));
                SaveWatched(user, f, true, 0, now.AddSeconds(-(book.Files.Count - i)), UserDataSaveReason.TogglePlayed);
            }
            else if (bookPositionTicks > acc)
            {
                // Heard now, and after the files before it, even when it already holds this position (the same place set
                // again after part of an earlier file was heard): Set keeps an unchanged entry's old time, and the
                // book would then resume after the earlier file stamped above, at this file's start.
                _justFinished.TryTake((user.Id, f.Id));
                _store.Set(user.Id, f.Id, bookPositionTicks - acc, false, book.KeyAt(i), DateTime.UtcNow);
                SaveWatched(user, f, false, bookPositionTicks - acc, now, UserDataSaveReason.PlaybackProgress);
            }
            else
            {
                _justFinished.TryTake((user.Id, f.Id));
                _store.Remove(user.Id, new[] { f.Id });
                cleared &= ClearWatched(user, f);
            }

            acc += rt;
        }

        if (!before.IsFinished)
        {
            NoteFinished(book, user, before, byHand: true);
        }
        else if (!GetResume(book, user).IsFinished)
        {
            _listening.UndoFinish(user.Id, book.Id, MarkUndoWindow);
        }

        return cleared ? PlaceSet.Yes : PlaceSet.AllBut;
    }

    // Jellyfin's own played flag and position for a file, so its pages and other apps agree with the book.
    private void SaveWatched(User user, BaseItem file, bool played, long position, DateTime? lastPlayed, UserDataSaveReason reason) =>
        SaveCopy(user, file, reason, ud =>
        {
            ud.Played = played;
            ud.PlaybackPositionTicks = position;
            ud.LastPlayedDate = lastPlayed;
            return true;
        });

    // Jellyfin's copy of a user's place in a file, changed (change returns whether there is anything to save). One that
    // can't be read or saved (Jellyfin's database busy) is logged, and false returned: thrown, it left the rest of the
    // book's files as they were, the other listeners' share of a report undone and its request failed (SessionManager.cs
    // v12.4 line 961). With a record of DogEar's, that is what counts.
    private bool SaveCopy(User user, BaseItem file, UserDataSaveReason reason, Func<UserItemData, bool> change)
    {
        try
        {
            if (LiveUserData(user, file, out var live) is { } ud && change(ud))
            {
                _userData.SaveUserData(user, live, ud, reason, CancellationToken.None);
            }

            return true;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "DogEar couldn't save Jellyfin's own place in {Path}", file.Path);
            return false;
        }
    }

    /// <summary>Whether Jellyfin has the file marked played for the user; false when that can't be read.</summary>
    public bool PlayedInJellyfin(User user, BaseItem file) => CopyInJellyfin(user, file) is { Played: true };

    /// <summary>
    /// A report or Stop that isn't the place: of the play before a "Play from beginning", handled after the start that
    /// cleared the place, of a file just finished (<see cref="JustFinished"/>), of a play already stopped, or at a play's
    /// old place, the book having moved on since. Jellyfin saved its position first (SessionManager.cs v12.4 lines 934,
    /// 981-984, 1187-1199), so its copy is put back to the plugin's record, as WatchSync.Push writes one: a finished file
    /// at 0, a time not known (a sentinel of ResumeCalculator's) dating nothing. With no record, the copy of a place that
    /// was cleared is cleared too; any other keeps its position, which may be the only one there is, but no date, so that
    /// it isn't the book's latest place. Jellyfin's played mark stays, from an earlier listen, unless
    /// <paramref name="dropMark"/>: a start over took it off, or this very Stop put it there (one with no position, or in
    /// a book's last 5 minutes: SessionManager.cs line 1197, UserDataManager.cs lines 503-508). Saved as a progress: a toggle
    /// to unplayed would make WatchState drop a record set since. The record is read last, after Jellyfin's copy, so a Mark
    /// played or unplayed, or a place set, while that copy is read isn't written over. Known limit: one landing between the
    /// record's read and the save (no I/O there) is, until the next save.
    /// With <paramref name="keepPlayed"/> (a report or Stop so near a file's start that Jellyfin moved neither its mark
    /// nor its date: SessionManager.cs lines 852-855, 981-985), a file played in Jellyfin alone is left as it is: that date
    /// tells which file was heard last. Known limit: with MinAudiobookResume set to 0, Jellyfin does move it.
    /// </summary>
    public void PutBackJellyfinCopy(User user, BaseItem file, bool dropMark = false, bool keepPlayed = false) =>
        SaveCopy(user, file, UserDataSaveReason.PlaybackProgress, ud =>
        {
            var record = _store.Get(user.Id, file.Id);
            var finished = record is { F: true };
            var cleared = record is null && _store.Cleared(user.Id, file.Id);
            if (keepPlayed && record is null && !cleared && ud.Played && !dropMark)
            {
                return false;
            }

            ud.Played = finished || (ud.Played && !dropMark && !cleared);
            ud.PlaybackPositionTicks = finished || cleared ? 0 : record?.P ?? ud.PlaybackPositionTicks;
            ud.LastPlayedDate = ResumeCalculator.Known(record?.T);
            return true;
        });

    /// <summary>
    /// Puts Jellyfin's copy back after a play nobody heard anything of (<see cref="UnheardPlays"/>): to the plugin's record
    /// or, for a file with none, to <paramref name="before"/>, what Jellyfin had when the play was asked for. Not once the
    /// place was cleared by hand since: the copy goes too, then. <paramref name="dropMark"/>: as for
    /// <see cref="PutBackJellyfinCopy"/>.
    /// </summary>
    /// <returns>False, with nothing done, when nobody knows what was there.</returns>
    public bool PutBackUnheard(User user, BaseItem file, WatchState.Entry? before, bool dropMark)
    {
        if (_store.Get(user.Id, file.Id) is not null || _store.Cleared(user.Id, file.Id))
        {
            PutBackJellyfinCopy(user, file, dropMark);
            return true;
        }

        if (before is not { } copy)
        {
            return false;
        }

        PutBackCopy(user, file, copy);
        return true;
    }

    /// <summary>
    /// Puts back the place a "Play from beginning" cleared as this play of the file started, nobody having heard anything of
    /// it, in DogEar and in Jellyfin. Not in a file that has a place since, or was changed by hand.
    /// </summary>
    /// <returns>Whether it was that play that cleared it.</returns>
    public bool PutBackCleared(Book book, User user, Guid fileId, string? playId)
    {
        var key = (user.Id, book.Id);
        if (!_clearedPlaces.TryGet(key, out var cleared) || !IsOf(cleared, fileId, playId) || !_clearedPlaces.TryTake(key, c => c == cleared))
        {
            return false;
        }

        var files = book.Files.ToDictionary(f => f.Id);
        var heardSince = false;
        foreach (var kept in cleared.Places)
        {
            if (!files.TryGetValue(kept.Item, out var file))
            {
                continue;
            }

            if (!_store.PutBack(user.Id, kept, cleared.At))
            {
                heardSince = true;
                continue;
            }

            if (cleared.Marks.TryGetValue(kept.Item, out var mark))
            {
                _justFinished.Set((user.Id, kept.Item), mark); // marked just before: the reports of the play before still don't count
            }

            if (kept.Copy is { } copy && (copy.Played || copy.PositionTicks > 0 || copy.LastPlayedUtc is not null))
            {
                PutBackCopy(user, file, copy);
            }
        }

        if (cleared.Slip is { } slip)
        {
            _listening.Unsettle(user.Id, book.Id, slip, heardSince);
        }

        return true;
    }

    /// <summary>What a play of the file told counts: what a "Play from beginning" cleared as it started stays cleared.</summary>
    public void NoteHeard(User user, Guid fileId, UnheardPlays.Told told)
    {
        if (told.Counts && _clearedPlaces.Count > 0 && _index.FindByAnyId(fileId) is { } book)
        {
            _clearedPlaces.TryTake((user.Id, book.Id), c => IsOf(c, fileId, told.PlayId));
        }
    }

    private static bool IsOf(ClearedPlace cleared, Guid fileId, string? playId) => cleared.File == fileId && cleared.PlayId == (playId ?? string.Empty);

    // Saved as a progress: see PutBackJellyfinCopy.
    private void PutBackCopy(User user, BaseItem file, WatchState.Entry copy) =>
        SaveWatched(user, file, copy.Played, copy.PositionTicks, copy.LastPlayedUtc, UserDataSaveReason.PlaybackProgress);

    // What Jellyfin has of the user's place in a file; null when that can't be read.
    private WatchState.Entry? CopyInJellyfin(User user, BaseItem file)
    {
        try
        {
            return LiveUserData(user, file, out _) is { } ud ? new(ud.PlaybackPositionTicks, ud.Played, ud.LastPlayedDate) : null;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Could not read Jellyfin's own place in {Path}", file.Path);
            return null;
        }
    }

    // Clears Jellyfin's played flag, position and last played date, when there is something to clear.
    private bool ClearWatched(User user, BaseItem file) =>
        SaveCopy(user, file, UserDataSaveReason.TogglePlayed, ud =>
        {
            var had = ud.Played || ud.PlaybackPositionTicks > 0 || ud.LastPlayedDate.HasValue;
            ud.Played = false;
            ud.PlaybackPositionTicks = 0;
            ud.LastPlayedDate = null;
            return had;
        });

    /// <summary>
    /// The book's files Jellyfin marks played, with Jellyfin's play count and date, read from the live items (the index's
    /// copies go stale). Only files the book's progress counts as finished: a file reopened for a new listen
    /// (<see cref="ListeningAgain"/>) keeps Jellyfin's old mark, which its progress no longer counts.
    /// </summary>
    /// <param name="book">The book.</param>
    /// <param name="user">Whose marks.</param>
    /// <param name="indexOnly">Set once a read from Jellyfin fails; from then on (pass it to the next user's call too)
    /// only the index's copies are read.</param>
    public List<(int Index, int PlayCount, DateTime? LastPlayedUtc)> PlayedMarks(Book book, User user, ref bool indexOnly)
    {
        var inputs = FileInputs(book, user);
        var marks = new List<(int Index, int PlayCount, DateTime? LastPlayedUtc)>();
        for (var i = 0; i < book.Files.Count; i++)
        {
            ResumeCalculator.Effective(inputs[i], out _, out var finished, out _);
            if (!finished)
            {
                continue;
            }

            if ((TryLiveUserData(user, book, book.Files[i], ref indexOnly) ?? _userData.GetUserData(user, book.Files[i])) is { Played: true } mark)
            {
                marks.Add((i, mark.PlayCount, mark.LastPlayedDate));
            }
        }

        return marks;
    }

    // For a convert's record. A read that fails (Jellyfin's database locked: each try waits out its timeout) doesn't fail
    // the convert, which asks after its whole encode, nor is it tried again for every file and user (indexOnly). Null then,
    // and for an item gone from the library: what is known without Jellyfin stands in.
    private UserItemData? TryLiveUserData(User user, Book book, BaseItem item, ref bool indexOnly)
    {
        if (indexOnly)
        {
            return null;
        }

        try
        {
            return _library.GetItemById(item.Id) is { } live ? _userData.GetUserData(user, live) : null;
        }
        catch (Exception ex)
        {
            indexOnly = true;
            _logger.LogWarning(ex, "Could not read played marks and favourites from Jellyfin for {Book}; what DogEar holds of them is used", book.Title);
            return null;
        }
    }

    /// <summary>
    /// Jellyfin's user data for a file, read from the library's live item so a save doesn't overwrite newer fields
    /// (favourite, rating) with the copy the index took when it was built.
    /// </summary>
    private UserItemData? LiveUserData(User user, BaseItem file, out BaseItem live)
    {
        live = LiveItem(file);
        return _userData.GetUserData(user, live);
    }

    /// <summary>
    /// The library's live item for a file the index holds: Jellyfin reads a user's data from the object given
    /// (UserDataManager.cs v12.4 line 372), so the index's copy gives the data as it was when the index was built.
    /// </summary>
    public BaseItem LiveItem(BaseItem file) => _library.GetItemById(file.Id) ?? file;

    /// <summary>
    /// The item as it was saved last, or null when it is gone. GetItemById can give a folder as it was before: Jellyfin keeps
    /// folders in memory, and saving a copy, as DogEar does (ItemWrites), doesn't replace the one kept
    /// (LibraryManager.UpdateItemsAsync, `LibraryManager.cs` v12.4 lines 2660-2745).
    /// </summary>
    public BaseItem? SavedItem(Guid id) => _library.RetrieveItem(id);
}
