using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data.Enums;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Api;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Controller.Chapters;
using MediaBrowser.Controller.Drawing;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Session;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Play plans, remote commands to the listener's own session, and watch-state changes.
/// </summary>
public sealed partial class BookService
{
    /// <summary>
    /// Builds the queue and start point for a book.
    /// </summary>
    public PlayPlanDto BuildPlan(Book book, User user, int? chapterIndex, long? bookPositionTicks, bool fromStart)
    {
        var plan = new PlayPlanDto { BookId = book.Id, ItemIds = book.Files.Select(f => f.Id).ToArray() };
        if (fromStart)
        {
            return StartOfStory(book, plan);
        }

        if (chapterIndex is int ci)
        {
            var chapters = GetChapters(book, out _);
            if (ci >= 0 && ci < chapters.Count)
            {
                plan.StartIndex = chapters[ci].FileIndex;
                plan.StartPositionTicks = chapters[ci].StartTicks;
            }

            return plan;
        }

        if (bookPositionTicks is long bp)
        {
            long acc = 0;
            for (var i = 0; i < book.Files.Count; i++)
            {
                var rt = book.Files[i].RunTimeTicks ?? 0;
                if (bp < acc + rt || i == book.Files.Count - 1)
                {
                    plan.StartIndex = i;
                    plan.StartPositionTicks = Math.Clamp(bp - acc, 0, Math.Max(0, rt - TimeSpan.TicksPerSecond));
                    break;
                }

                acc += rt;
            }

            return plan;
        }

        var rp = GetResume(book, user);
        if (rp.IsFinished || !rp.IsStarted)
        {
            return StartOfStory(book, plan); // finished: start again
        }

        plan.StartIndex = rp.FileIndex;
        var rewind = SmartRewind.Ticks(rp.LastActivityUtc, DateTime.UtcNow);
        plan.StartPositionTicks = rp.PositionTicks > rewind ? rp.PositionTicks - rewind : 0;
        return plan;
    }

    // A book played from the beginning starts after its opening credits when credits are skipped.
    private PlayPlanDto StartOfStory(Book book, PlayPlanDto plan)
    {
        if (Plugin.Config.SkipCredits && Credits.FirstStoryChapter(GetChapters(book, out _)) is { } first)
        {
            plan.StartIndex = first.FileIndex;
            plan.StartPositionTicks = first.StartTicks;
        }

        return plan;
    }

    /// <summary>
    /// Finds the session that made the current API request.
    /// </summary>
    public SessionInfo? FindSession(Guid userId, string? deviceId)
    {
        return _sessions.Sessions
            .Where(s => s.UserId.Equals(userId) && (string.IsNullOrEmpty(deviceId) || string.Equals(s.DeviceId, deviceId, StringComparison.Ordinal)))
            .OrderByDescending(s => s.LastActivityDate)
            .FirstOrDefault();
    }

    public SessionInfo? FindSessionById(Guid userId, string sessionId)
    {
        return _sessions.Sessions.FirstOrDefault(s => s.UserId.Equals(userId) && string.Equals(s.Id, sessionId, StringComparison.Ordinal));
    }

    /// <summary>
    /// Notes that these files are about to start at a planned position, so auto-resume leaves them alone.
    /// </summary>
    public void RecordIntent(Guid userId, PlayPlanDto plan)
    {
        foreach (var id in plan.ItemIds)
        {
            _intents.Set((userId, id), true);
        }
    }

    /// <summary>
    /// Whether the server can reach the session right now. Jellyfin drops commands for a session without an open
    /// connection without saying so (common on phones after sleep or a network change).
    /// </summary>
    public static bool IsReachable(SessionInfo session) => session.SessionControllers.Any(c => c.IsSessionActive);

    public async Task SendPlanAsync(SessionInfo session, Guid userId, PlayPlanDto plan, CancellationToken ct)
    {
        if (!IsReachable(session))
        {
            plan.Error = "not-connected";
            return;
        }

        RecordIntent(userId, plan);
        await _sessions.SendPlayCommand(
            null!,
            session.Id,
            new PlayRequest
            {
                ItemIds = plan.ItemIds,
                PlayCommand = PlayCommand.PlayNow,
                StartIndex = plan.StartIndex,
                StartPositionTicks = plan.StartPositionTicks,
                ControllingUserId = userId
            },
            ct).ConfigureAwait(false);
        plan.Sent = true;
    }

    public Task SendPlaystateAsync(SessionInfo session, PlaystateCommand command, long? seekTicks, CancellationToken ct)
    {
        return _sessions.SendPlaystateCommand(
            null!,
            session.Id,
            new PlaystateRequest { Command = command, SeekPositionTicks = seekTicks },
            ct);
    }

    /// <summary>
    /// True when the plugin itself just started this item, so the auto-resume watcher should leave it alone.
    /// </summary>
    public bool ConsumeIntent(Guid userId, Guid itemId) => _intents.TryTake((userId, itemId));

    // "Play from beginning" clears the listener's place once the book really starts on their device, not when they ask:
    // a device that can't be reached, or a start that fails, leaves their place as it was. The value is the device asked
    // to play ("" when unknown: any device's start).
    private readonly Storage.ExpiringCache<(Guid User, Guid Book), string> _startOvers = new(TimeSpan.FromMinutes(2), 1000);

    /// <summary>Gets or sets how long a "Play from beginning" waits for the book to start before it lapses.</summary>
    public TimeSpan StartOverLifetime
    {
        get => _startOvers.Lifetime;
        set => _startOvers.Lifetime = value;
    }

    /// <summary>
    /// A "Play from beginning" was sent to this device: it waits for the book to start there (see
    /// <see cref="StartedPlaying"/>).
    /// </summary>
    public void AwaitStartOver(Book book, User user, string? deviceId) => _startOvers.Set((user.Id, book.Id), deviceId ?? string.Empty);

    /// <summary>Drops a "Play from beginning" still waiting: another play of the book (Resume, a chapter), or one not delivered.</summary>
    public void CancelStartOver(Book book, User user) => _startOvers.TryTake((user.Id, book.Id));

    /// <summary>
    /// A file of the book started playing for the user on this device: carries out their "Play from beginning", if one
    /// waits for it there. A start on another device (Jellyfin's own Resume elsewhere) leaves their place and the wait.
    /// </summary>
    public void StartedPlaying(Book book, User user, string? deviceId)
    {
        if (_startOvers.TryTake((user.Id, book.Id), asked => asked.Length == 0 || string.Equals(asked, deviceId, StringComparison.Ordinal)))
        {
            ResetProgress(book, user);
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
            var jellyfin = _watch.Get(user, f);
            if (tracked is { F: true } || (tracked is null && jellyfin.Played))
            {
                _store.Reopen(user.Id, f.Id, tracked?.T ?? jellyfin.LastPlayedUtc ?? DateTime.MinValue.AddDays(1), book.KeyAt(i));
            }
        }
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

    // Files marked finished moments ago, for a moment (see JustFinished).
    private readonly Storage.ExpiringCache<(Guid User, Guid File), bool> _justFinished = new(TimeSpan.FromSeconds(30), 1000);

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

    /// <summary>How soon after Mark played a Mark unplayed undoes it, finish and all (see <see cref="MarkUnplayed"/>).</summary>
    public static readonly TimeSpan MarkUndoWindow = TimeSpan.FromMinutes(10);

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

    // ------------------------------------------------------------------ watch state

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
}
