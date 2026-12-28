using System;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Library;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Session;
using Microsoft.Extensions.Logging;
using Book = Jellyfin.Plugin.DogEar.Library.Book;
using User = Jellyfin.Database.Implementations.Entities.User;

namespace Jellyfin.Plugin.DogEar.Playback;

// Auto-resume: a book started from its beginning goes on where the listener is, by a seek in the file or a jump to
// another one.
public sealed partial class PlaybackMonitor
{
    // Whether that start reached Jellyfin before the jump's (a jump with no number, or a start with none, is not).
    private static bool Older(Turn? turn, PendingJump jump) => turn is not null && jump.Turn is not null && turn.Number < jump.Turn.Number;

    // Resumes the book where the listener is, as it starts, or as file 1 plays again after the jump held (released, with
    // the held jump's start; playedTo: how far this play has reported). Only while that start is still its device's latest
    // (checked and armed in one step, so a late, older start can't replace a newer start's jump); a start with no number
    // arms nothing.
    private void Resume(SessionInfo session, Book book, User user, AudioBook item, Turn? turn, bool released, long playedTo, bool picked = false)
    {
        if (turn is null)
        {
            return;
        }

        var config = Plugin.Config;
        var startedIndex = book.IndexOf(item.Id);
        // Jellyfin's date of the started file is this start's own, and its position up to playedTo this play's own: not a
        // place (dogear-bug-folder-jump-no-file1-record).
        var rp = _books.GetResume(book, user, item.Id, playedTo);
        if (!rp.IsStarted || rp.IsFinished || startedIndex < 0)
        {
            return;
        }

        if (rp.FileIndex == startedIndex && rp.PositionTicks > MinimumWorthResumingTicks)
        {
            var single = book.Files.Count == 1;
            if (!config.AutoResumes(single) || !_turns.IfLive(turn, item.Id))
            {
                return;
            }

            _ = SeekLaterAsync(session, item, turn, single, SmartRewind.ResumeAt(rp, DateTime.UtcNow));
        }
        else if (config.AutoResumeMultiFile && book.Files.Count > 1 && startedIndex == 0 && rp.FileIndex > 0 && !picked)
        {
            // Whether this start is a move back within its queue is asked of its whole queue now, and again at Play if the jump
            // is held, as a lookup can end late (JumpAsync). That can be hours on, and a queue is as long as the client's body:
            // the jump keeps an entry for each later file of the book. (Limit: with the book in the queue twice, a move in its
            // second copy, known only by Play.)
            var later = book.Files.Skip(1).Select(f => f.Id).ToHashSet();
            var jump = new PendingJump(user.Id, item.Id) { Turn = turn with { Play = turn.Play?.OneOfEach(later) } };
            if (!_turns.IfLive(turn, item.Id, () => _jumps.Set(session.Id, jump)))
            {
                return;
            }

            // "Play" on a book folder starts at file 1; jump the queue to where the listener actually is.
            var plan = _books.PlanAt(book, rp);
            _ = JumpAsync(session, jump, turn, plan, book, released ? TimeSpan.Zero : ReplanDelay);
        }
    }

    // The seek waits for the player to load. Sent once the listener stopped, it would throw in jellyfin-web (its Seek
    // names no player and none plays: seen live on 12.4); sent after another start, it would move that play
    // (dogear-bug-autoresume-seek-after-early-stop). So it goes only while its start is its device's latest, with no
    // stop of the file since, by the requests' arrival (DeviceTurns says why not by the events or the now-playing
    // item).
    private async Task SeekLaterAsync(SessionInfo session, AudioBook item, Turn turn, bool singleFile, long ticks)
    {
        try
        {
            await Task.Delay(SeekDelay).ConfigureAwait(false);
            var name = item.Name;
            if (!Plugin.Config.AutoResumes(singleFile) || !await _turns.IsLiveAsync(turn, item.Id).ConfigureAwait(false))
            {
                _logger.LogInformation("DogEar: {Device} stopped or moved on from '{Name}' before its resume", DeviceOf(session), name);
                return;
            }

            if (!BookService.IsReachable(session))
            {
                // Jellyfin drops a command for a session it can't reach (common on phones after sleep).
                _logger.LogInformation("DogEar: could not reach {Device} to resume '{Name}'", DeviceOf(session), name);
                return;
            }

            await _books.SendPlaystateAsync(session, PlaystateCommand.Seek, ticks, CancellationToken.None).ConfigureAwait(false);
            _logger.LogInformation("DogEar: resumed '{Name}' at {Position} on {Device}", name, TimeSpan.FromTicks(ticks), DeviceOf(session));
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "DogEar: could not auto-resume on {Device} (client may not accept remote control)", DeviceOf(session));
        }
    }

    // The jump is a new play: jellyfin-web plays it (scripts/serverNotifications.js onPlay, playbackManager.play), which
    // undid a Pause pressed during the wait (dogear-bug-autoresume-replan-drops-pause, seen live on 12.4). Held while
    // the client's own latest report of file 1 says paused (OnJumpReport): not the session's PlayState, which
    // Jellyfin's automated report from before the Pause can set back to playing
    // (MediaBrowser.Controller/Session/SessionInfo.cs 12.4, OnProgressTimerCallback). Worked out again once it plays:
    // the listener may have listened elsewhere meanwhile, or turned auto-resume off.
    private bool HoldWhilePaused(SessionInfo session, PendingJump jump, string title)
    {
        lock (jump)
        {
            if (jump.PausedAt < 0)
            {
                return false;
            }

            jump.Held = true;
        }

        _logger.LogInformation("DogEar: '{Title}' paused on {Device}: its jump to the listener's place waits for Play", title, DeviceOf(session));
        return true;
    }

    private async Task JumpAsync(SessionInfo session, PendingJump jump, Turn turn, Api.PlayPlanDto plan, Book book, TimeSpan delay)
    {
        var title = book.Title;
        try
        {
            await Task.Delay(delay).ConfigureAwait(false); // the player's moment to load, at a start
            // Previous, or file 1 picked in Jellyfin's queue, from a later file of the book: file 1 is what the listener
            // asked for (dogear-bug-native-app-previous-jumps-back). Its first 10 s aren't the place yet (StillElsewhere).
            if (await _turns.MovedAsync(turn, id => book.IndexOf(id) > 0).ConfigureAwait(false))
            {
                return;
            }

            // Something else started meanwhile, file 1 stopped, or auto-resume was turned off (as SeekLaterAsync): the
            // jump is dropped; paused, it waits. No await between this and the send, so a Pause reported during the
            // check's wait still holds it.
            if (!Plugin.Config.AutoResumes(false) || !await _turns.IsLiveAsync(turn, jump.ItemId).ConfigureAwait(false)
                || !_jumps.TryGet(session.Id, out var now) || !ReferenceEquals(now, jump))
            {
                _logger.LogInformation("DogEar: {Device} stopped or moved on from '{Title}' before its jump", DeviceOf(session), title);
                return;
            }

            if (HoldWhilePaused(session, jump, title))
            {
                return;
            }

            // Kept until the jump's start, for file 1's Stop the PlayNow brings (Covers): set first, as that Stop can come
            // before the send returns.
            jump.SentAt = DateTime.UtcNow.Ticks;
            await _books.SendPlanAsync(session, jump.UserId, plan, CancellationToken.None).ConfigureAwait(false);
            if (plan.Sent)
            {
                _logger.LogInformation("DogEar: resumed '{Title}' at file {Index} on {Device}", title, plan.StartIndex + 1, DeviceOf(session));
            }
            else
            {
                jump.SentAt = 0;
                _logger.LogInformation("DogEar: could not reach {Device} to resume '{Title}' at file {Index}", DeviceOf(session), title, plan.StartIndex + 1);
            }
        }
        catch (Exception ex)
        {
            jump.SentAt = 0;
            _logger.LogDebug(ex, "DogEar: could not jump to resume point on {Device}", DeviceOf(session));
        }
        finally
        {
            if (!jump.Held && jump.SentAt == 0)
            {
                _jumps.TryTake(session.Id, j => ReferenceEquals(j, jump));
            }
        }
    }

    // The client's own reports while a jump is on its way or held (not Jellyfin's automated ones, which can still carry
    // the report from before a Pause: SessionManager.OnPlaybackProgress, 12.4 lines 919-965). A paused report of file 1
    // notes where; the first report not paused releases a held jump when file 1 was paused within its first 10 s and
    // plays on from there (a client may first report Play 10 s later): a move within file 1 while paused was the
    // listener's choice, and drops it. A report of another item changes nothing: it may be the song's, handled late
    // (Jellyfin raises each event on its own task); a move to another item takes a start, which drops the jump. Tells
    // whether it released the jump: that report belongs to the jump too.
    private bool OnJumpReport(PlaybackProgressEventArgs e, PendingJump jump)
    {
        if (e.IsAutomated || e.Session is not { } session || e.Item?.Id != jump.ItemId)
        {
            return false;
        }

        var pos = e.PlaybackPositionTicks ?? 0;
        long pausedAt;
        lock (jump) // with HoldWhilePaused: a Play reported as the jump is held either stops the hold or releases it
        {
            if (e.IsPaused)
            {
                jump.PausedAt = pos;
                return false;
            }

            pausedAt = jump.PausedAt;
            jump.PausedAt = -1;
            if (!jump.Held)
            {
                return false;
            }
        }

        if (!_jumps.TryTake(session.Id, j => ReferenceEquals(j, jump)))
        {
            return false;
        }

        // A player may step back a little as it resumes, or first report Play with its next 10 s report (and its delay).
        if (e.Item is not AudioBook item || pausedAt > StartedAtBeginningTicks || pos < pausedAt - StepBackTicks
            || pos - pausedAt > StartedAtBeginningTicks + StepBackTicks || UserOf(e, jump.UserId) is not { } user || _books.Index.FindByAnyId(item.Id) is not { } book)
        {
            return false;
        }

        Resume(session, book, user, item, jump.Turn, true, pos);
        return true;
    }

    // Whether a report or stop of this file at this place belongs to the jump, and so isn't the listener's place: file 1
    // within its first 10 s, or anywhere for 30 s after the jump was sent (released from a pause near 0:10, its PlayNow
    // lands with file 1 past 10 s). Written, it would hide the place from the jump worked out at Play.
    private static bool Covers(PendingJump jump, Guid? itemId, long ticks) =>
        itemId == jump.ItemId && (ticks < StartedAtBeginningTicks || (jump.SentAt != 0 && DateTime.UtcNow.Ticks - jump.SentAt < SentCoverTicks));

    private PendingJump? JumpOf(SessionInfo? session) => session is not null && _jumps.TryGet(session.Id, out var jump) ? jump : null;

    // A loop, not a lambda: OnJumpReport runs on every report while a jump is there, and a capturing lambda allocates.
    private static User? UserOf(PlaybackProgressEventArgs e, Guid id)
    {
        foreach (var u in e.Users ?? [])
        {
            if (u.Id == id)
            {
                return u;
            }
        }

        return null;
    }

    // The device's name as its client sent it (Jellyfin URL-decodes it), made fit for the log (Api.LogText).
    private static string? DeviceOf(SessionInfo session) => Api.LogText.Clean(session.DeviceName, 100);

    // A folder's jump: whose, the started file (file 1) it is for; where the client's latest own report of that file was
    // paused (-1: not paused), whether it is held, when it was sent (ticks, 0: not yet), and its start's number (null: put
    // in with none, by the tests: older than any start). Changed in place, so the entry in _jumps stays the same object.
    private sealed class PendingJump(Guid userId, Guid itemId)
    {
        private long _pausedAt = -1;
        private long _sentAt;
        private volatile bool _held;

        public Guid UserId { get; } = userId;

        public Guid ItemId { get; } = itemId;

        public Turn? Turn { get; init; }

        public long PausedAt
        {
            get => Interlocked.Read(ref _pausedAt);
            set => Interlocked.Exchange(ref _pausedAt, value);
        }

        public long SentAt
        {
            get => Interlocked.Read(ref _sentAt);
            set => Interlocked.Exchange(ref _sentAt, value);
        }

        public bool Held
        {
            get => _held;
            set => _held = value;
        }
    }
}
