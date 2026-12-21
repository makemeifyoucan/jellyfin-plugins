using System;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Storage;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Session;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Book = Jellyfin.Plugin.DogEar.Library.Book;
using User = Jellyfin.Database.Implementations.Entities.User;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// Watches every playback session on the server:
/// records exact audiobook positions, and resumes books that were started from the beginning by any client
/// (native play buttons, Jellyfin playlists, the Android app, other apps that accept remote control).
/// </summary>
public sealed class PlaybackMonitor : IHostedService
{
    private static readonly long StartedAtBeginningTicks = TimeSpan.FromSeconds(10).Ticks;

    // How long a start is kept for a Stop that comes after it (_starts, _landed): longer than Jellyfin's longest wait to
    // kill a transcode before that Stop (TranscodingJob.cs v12.4 line 315: 5 s for ffmpeg to quit; TranscodeManager.cs
    // lines 240, 249-275: 1.5 s, then up to 9 retries of 0.5 s to delete its files).
    private static readonly TimeSpan LateStopWindow = TimeSpan.FromSeconds(30);
    private static readonly long SentCoverTicks = TimeSpan.FromSeconds(30).Ticks;
    private static readonly long StepBackTicks = TimeSpan.FromSeconds(5).Ticks;
    internal static readonly long MinimumWorthResumingTicks = TimeSpan.FromSeconds(20).Ticks;

    // A stop this close to the end is the end: a VBR file's real length can fall a little short of the one measured.
    private static readonly long StopAtEndTicks = TimeSpan.FromSeconds(30).Ticks;

    // The book's last file has no next file to show it ended: a stop Jellyfin calls complete this close to its measured
    // end is the end too (VBR lengths can be off by a minute; Jellyfin's own rule is the last 5 minutes).
    private static readonly long LastFileEndTicks = TimeSpan.FromMinutes(2).Ticks;

    // Files whose stop Jellyfin called complete though their position was short of the end, for LateStopWindow, by user
    // and session: only the next file's start on that device shows its queue moved on (see OnPlaybackStopped and
    // FinishPrevious; dogear-complete-stop-other-device-finishes).
    private readonly ExpiringCache<(Guid User, string Session, Guid Item), bool> _completeStops = new(LateStopWindow, 1000);

    // A "Play from beginning" carried out at a start (BookService.StartedPlaying), by user, session and book, for
    // LateStopWindow. The Stop of the play before it on that device can come after the start when it was transcoded
    // (PlaystateController.cs v12.4 lines 251-258), with a play session id of its own then (lines 252-255), and isn't the
    // place (dogear-play-from-beginning-late-stop). See StartOver for which Stop is that play's. Any later start of the
    // book there drops it. Changed under _lateStop.
    private readonly ExpiringCache<(Guid User, string Session, Guid Book), StartOver> _startedOver = new(LateStopWindow, 1000);

    // The latest play session id each device's book plays carried, and the one before it, by user and session (whatever
    // book it was), from starts and reports that have one: the play before a "Play from beginning" (StartOver.Before), so
    // kept whether or not one is under way. The one before it is that play's when the new play's first report came before
    // its start's event (a start is raised on the thread pool, a report at once: SessionManager.cs v12.4 lines 826-834,
    // 961). Written only when it changes; older than 12 h counts as not known.
    private readonly ExpiringCache<(Guid User, string Session), PlayIds> _playIds = new(TimeSpan.FromHours(12), 1000);

    // Book files whose start came in the last LateStopWindow, by user and session (the late stop comes from the device
    // whose queue moved on; another device's play of the same book is its own): a complete stop of the file before one
    // is handled after it when the stop waited for its transcode to end (PlaystateController.cs v12.4 lines 251-258,
    // TranscodeManager.cs 240-275: 1.5 s or more; dogear-finish-previous-late-stop), and that file is finished then, as
    // FinishPrevious would have.
    private readonly ExpiringCache<(Guid User, string Session, Guid Item), bool> _starts = new(LateStopWindow, 1000);

    // Each device's play of a book file, by user and session: when it started, whether it has carried a play session
    // id, and its last Stop from the client (null: none since a report or the start); kept 12 h from its last report or
    // Stop. A report handled after its Stop restarts Jellyfin's automated reports, so its idle check raises a second Stop
    // at that report's place 5-10 min later (SessionManager.cs v12.4 lines 965, 639-662;
    // dogear-idle-stop-after-late-report-moves-place): LateReport and NoteStop keep both from being the place.
    private readonly ExpiringCache<(Guid User, string Session, Guid Item), Play> _plays = new(TimeSpan.FromHours(12), 1000);

    // Each play session's last report, to count the time listened between it and the next (see ListeningCounter). Kept
    // a little longer than the longest gap that still counts; a session that ends without a stop simply lapses.
    private readonly ExpiringCache<(Guid User, string Session, Guid Item), Report> _reports = new(ListeningCounter.MaxGap * 2, 2000);

    // A folder's jump on its way (JumpAsync), held while the listener has paused file 1 (HoldWhilePaused, OnJumpReport),
    // or just sent, by session (Covers): it leaves at the next start's event, at its release, or when it dies or fails.
    private readonly ExpiringCache<string, PendingJump> _jumps = new(TimeSpan.FromHours(12), 1000);

    // A jump another file's start took out of _jumps, by session, for LateStopWindow: file 1's own Stop can come after
    // that start when file 1 was transcoded (its Stop waits for the transcode to end: PlaystateController.cs v12.4 lines
    // 251-258, TranscodeManager.cs 240-275), and Covers still keeps it from being the place
    // (dogear-finish-previous-late-stop).
    private readonly ExpiringCache<string, PendingJump> _landed = new(LateStopWindow, 1000);

    // Held while a Stop is handled, and while a start hands its jump to _landed and pairs with a complete stop
    // (FinishPrevious): Jellyfin raises each event on a task of its own (EventHelper.cs v12.4 line 24), so a late Stop
    // can be handled at the same moment as the next start, and without it neither would see the other.
    private readonly object _lateStop = new();

    private readonly ISessionManager _sessions;
    private readonly BookService _books;
    private readonly ProgressStore _store;

    // An auto-resume's seek or jump waits for the player to load, and goes only while its start is still its device's
    // latest, with no stop of its file since, counted as the requests reached Jellyfin (DeviceTurns).
    private readonly DeviceTurns _turns;
    private readonly ILogger<PlaybackMonitor> _logger;

    public PlaybackMonitor(ISessionManager sessions, BookService books, ProgressStore store, DeviceTurns turns, ILogger<PlaybackMonitor> logger)
    {
        _sessions = sessions;
        _books = books;
        _store = store;
        _turns = turns;
        _logger = logger;
    }

    /// <summary>Gets or sets how long an auto-resume waits for the player to load before it seeks.</summary>
    public static TimeSpan SeekDelay { get; set; } = TimeSpan.FromMilliseconds(1500);

    /// <summary>Gets or sets how long a folder play from file 1 waits before it jumps to the listener's file.</summary>
    public static TimeSpan ReplanDelay { get; set; } = TimeSpan.FromMilliseconds(800);

    /// <summary>Gets or sets the clock (UTC) the time between a session's reports is counted by.</summary>
    public static Func<DateTime> ListeningClock { get; set; } = () => DateTime.UtcNow;

    public Task StartAsync(CancellationToken cancellationToken)
    {
        if (Plugin.StandsAside)
        {
            return Task.CompletedTask; // another copy of the plugin runs (see the remarks on Plugin): it records the positions
        }

        _sessions.PlaybackStart += OnPlaybackStart;
        _sessions.PlaybackProgress += OnPlaybackProgress;
        _sessions.PlaybackStopped += OnPlaybackStopped;
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        _sessions.PlaybackStart -= OnPlaybackStart;
        _sessions.PlaybackProgress -= OnPlaybackProgress;
        _sessions.PlaybackStopped -= OnPlaybackStopped;
        if (Plugin.StandsAside)
        {
            return Task.CompletedTask; // the other copy saves the files: this one's copies of them are older
        }

        _store.Flush();
        _books.Listening.Flush();
        return Task.CompletedTask;
    }

    private void OnPlaybackStart(object? sender, PlaybackProgressEventArgs e)
    {
        var turn = _turns.Of(e); // null while auto-resume is off
        if (e.Session is { } playing)
        {
            lock (_lateStop)
            {
                // File 1 started again: its Stop is a place again, not the late one of a jump that landed. A start that
                // reached Jellyfin before the jump's own, raised late, leaves both jumps alone.
                _landed.TryTake(playing.Id, j => j.ItemId == e.Item?.Id && !Older(turn, j));
                if (_jumps.TryGet(playing.Id, out var taken) && !Older(turn, taken) && _jumps.TryTake(playing.Id, j => ReferenceEquals(j, taken))
                    && e.Item?.Id != taken.ItemId)
                {
                    _landed.Set(playing.Id, taken);
                }
            }
        }

        if (e.Item is not AudioBook item || e.Session is null || e.Users is null || e.Users.Count == 0)
        {
            return;
        }

        var book = _books.Index.FindByAnyId(item.Id);
        if (book is null)
        {
            return;
        }

        // A "Play from beginning" waiting for the book to really start on this device: now its listeners' place is cleared.
        foreach (var u in e.Users)
        {
            lock (_lateStop)
            {
                _startedOver.TryTake((u.Id, e.Session.Id, book.Id));
                _plays.Set((u.Id, e.Session.Id, item.Id), new Play(ListeningClock(), !string.IsNullOrEmpty(e.PlaySessionId), null));
                var before = _playIds.TryGet((u.Id, e.Session.Id), out var ids) ? ids.Before(e.PlaySessionId) : null;
                if (_books.StartedPlaying(book, u, e.Session.DeviceId))
                {
                    _startedOver.Set((u.Id, e.Session.Id, book.Id), new StartOver(before, e.PlaySessionId));
                }

                NotePlayId((u.Id, e.Session.Id), e.PlaySessionId);

                FinishPrevious(book, u, e.Session.Id, item.Id);
            }

            _reports.Set((u.Id, SessionOf(e), item.Id), new Report(ListeningClock(), e.PlaybackPositionTicks ?? 0, false));
        }

        var user = e.Users[0];
        var config = Plugin.Config;
        if (!config.AutoResumeOn())
        {
            return;
        }

        if (_books.ConsumeIntent(user.Id, item.Id))
        {
            return; // started by our own player at an exact point
        }

        if ((e.PlaybackPositionTicks ?? 0) > StartedAtBeginningTicks)
        {
            return; // the client already resumed (e.g. native Resume button)
        }

        Resume(e.Session, book, user, item, turn, false, e.PlaybackPositionTicks ?? 0);
    }

    // Whether that start reached Jellyfin before the jump's (a jump with no number, or a start with none, is not).
    private static bool Older(Turn? turn, PendingJump jump) => turn is not null && jump.Turn is not null && turn.Number < jump.Turn.Number;

    // Resumes the book where the listener is, as it starts, or as file 1 plays again after the jump held (released, with
    // the held jump's start; playedTo: how far this play has reported). Only while that start is still its device's latest (checked and armed in one step, so a
    // late, older start can't replace a newer start's jump); a start with no number arms nothing.
    private void Resume(SessionInfo session, Book book, User user, AudioBook item, Turn? turn, bool released, long playedTo)
    {
        if (turn is null)
        {
            return;
        }

        var config = Plugin.Config;
        var startedIndex = book.IndexOf(item.Id);
        // Jellyfin's date of the started file is this start's own, and its position up to playedTo this play's own: not a
        // place (dogear-folder-jump-no-file1-record).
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
        else if (config.AutoResumeMultiFile && book.Files.Count > 1 && startedIndex == 0 && rp.FileIndex > 0)
        {
            // "Play" on a book folder starts at file 1; jump the queue to where the listener actually is.
            var plan = _books.PlanAt(book, rp);
            var jump = new PendingJump(user.Id, item.Id) { Turn = turn };
            if (!_turns.IfLive(turn, item.Id, () => _jumps.Set(session.Id, jump)))
            {
                return;
            }

            _ = JumpAsync(session, jump, plan, book.Title, released ? TimeSpan.Zero : ReplanDelay);
        }
    }

    // The book's next file started right after a stop Jellyfin called complete: the queue moved on, so that file ended
    // (short of the length Jellyfin measured for it). With no such stop yet, the start is kept for one that comes late
    // (_starts, NextStarted). A start of a file itself drops a start of its next file kept that way: back in it, its
    // complete stop is a place again.
    private void FinishPrevious(Book book, User user, string sessionId, Guid startedId)
    {
        var at = book.IndexOf(startedId);
        TakeNextStart(book, user, sessionId, at);
        if (at <= 0)
        {
            return;
        }

        var previous = book.Files[at - 1];
        if (!_completeStops.TryTake((user.Id, sessionId, previous.Id)))
        {
            _starts.Set((user.Id, sessionId, startedId), true);
            return;
        }

        _books.SetFileProgress(book, user, previous.Id, previous.RunTimeTicks ?? 0, true);
    }

    // Whether the book's file after itemId started for the user in this session in the last LateStopWindow (_starts).
    private bool NextStarted(Book book, User user, string? sessionId, Guid itemId) =>
        sessionId is not null && TakeNextStart(book, user, sessionId, book.IndexOf(itemId));

    // Takes the start of the book's file after the one at index `at` kept in _starts for this session.
    private bool TakeNextStart(Book book, User user, string sessionId, int at) =>
        at >= 0 && at + 1 < book.Files.Count && _starts.TryTake((user.Id, sessionId, book.Files[at + 1].Id));

    // The seek waits for the player to load. Sent once the listener stopped, it would throw in jellyfin-web (its Seek
    // names no player and none plays: seen live on 12.4); sent after another start, it would move that play
    // (dogear-autoresume-seek-after-early-stop). So it goes only while its start is its device's latest, with no stop of
    // the file since, by the requests' arrival (DeviceTurns says why not by the events or the now-playing item).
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
    // undid a Pause pressed during the wait (dogear-autoresume-replan-drops-pause, seen live on 12.4). Held while the
    // client's own latest report of file 1 says paused (OnJumpReport): not the session's PlayState, which Jellyfin's
    // automated report from before the Pause can set back to playing (MediaBrowser.Controller/Session/SessionInfo.cs
    // 12.4, OnProgressTimerCallback). Worked out again once it plays: the listener may have listened elsewhere
    // meanwhile, or turned auto-resume off.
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

    private async Task JumpAsync(SessionInfo session, PendingJump jump, Api.PlayPlanDto plan, string title, TimeSpan delay)
    {
        try
        {
            await Task.Delay(delay).ConfigureAwait(false); // the player's moment to load, at a start
            // Something else started meanwhile, file 1 stopped, or auto-resume was turned off (as SeekLaterAsync): the
            // jump is dropped; paused, it waits. No await between this and the send, so a Pause reported during the
            // check's wait still holds it.
            if (!Plugin.Config.AutoResumes(false) || jump.Turn is not { } turn || !await _turns.IsLiveAsync(turn, jump.ItemId).ConfigureAwait(false)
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

    private void OnPlaybackProgress(object? sender, PlaybackProgressEventArgs e)
    {
        var jump = JumpOf(e.Session); // one lock-free look on every report
        var released = jump is not null && OnJumpReport(e, jump);

        if (e.Item is not AudioBook || e.IsAutomated || e.PlaybackPositionTicks is not long pos || e.Users is null)
        {
            return;
        }

        var runtime = e.Item.RunTimeTicks ?? 0;
        Book? book = null; // looked up only when needed: listening to count, or a file finished
        var jumpPending = released || (jump is not null && Covers(jump, e.Item.Id, pos)); // the jump as it was before this report
        // Checked and written under the lock a start holds as it clears the place for a "Play from beginning", so that
        // start can't come between a report's checks and its write.
        lock (_lateStop)
        {
            foreach (var user in e.Users)
            {
                Reported(e, user, ref book, pos, runtime, jumpPending);
            }
        }
    }

    // One user's share of a report of a book file: the play before a start-over's, a late report, listening, the place.
    // Under _lateStop.
    private void Reported(PlaybackProgressEventArgs e, User user, ref Book? book, long pos, long runtime, bool jumpPending)
    {
        if (!string.IsNullOrEmpty(e.PlaySessionId) && e.Session is { } playing)
        {
            if (_startedOver.Count > 0 && (book ??= _books.Index.FindByAnyId(e.Item.Id)) is { } playingBook
                && _startedOver.TryGet((user.Id, playing.Id, playingBook.Id), out var startOver) && startOver.ReportOfPlayBefore(e.PlaySessionId))
            {
                // The play before a "Play from beginning" here, reported before its Stop and handled after the start
                // (a start's event is raised on the thread pool, a report at once: SessionManager.cs v12.4 lines
                // 830, 961): its place was cleared (dogear-start-over-late-report-of-play-before).
                _books.PutBackJellyfinCopy(user, e.Item);
                return;
            }

            NotePlayId((user.Id, playing.Id), e.PlaySessionId);
        }

        if (e.Session is { } reporting && LateReport((user.Id, reporting.Id, e.Item.Id), pos, e.PlaySessionId))
        {
            return; // a report of a play that stopped, sent before its Stop and handled after it (_plays)
        }

        CountListening(e, user, ref book, pos, e.IsPaused, stopped: false);
        if (jumpPending)
        {
            return;
        }

        // Don't let the near-zero reports at the start of a file wipe a real position (or a finished file, which a
        // client playing a book folder starts from its first file) before the auto-resume seek or jump lands. If the
        // listener really restarted, the position passes 10 s soon and is recorded from then on.
        var existing = _store.Get(user.Id, e.Item.Id);
        if (pos < StartedAtBeginningTicks && existing is not null && existing.P > MinimumWorthResumingTicks)
        {
            return;
        }

        var finished = ResumeCalculator.AtEnd(pos, runtime);
        if (!finished && _books.JustFinished(user.Id, e.Item.Id))
        {
            return; // a report from before the book was marked finished
        }

        SetProgress(user, e.Item.Id, ref book, pos, finished);
    }

    // The time since the session's last report counts as listened when the position moved on with the clock; a stop
    // ends the session's reports.
    private void CountListening(PlaybackProgressEventArgs e, User user, ref Book? book, long ticks, bool paused, bool stopped)
    {
        var key = (user.Id, SessionOf(e), e.Item.Id);
        var now = ListeningClock();
        if (_reports.TryGet(key, out var last))
        {
            var listened = ListeningCounter.Listened(last.At, last.Ticks, last.Paused, now, ticks);
            if (listened > TimeSpan.Zero && (book ??= _books.Index.FindByAnyId(e.Item.Id)) is { } b)
            {
                _books.Listening.Add(user.Id, b.Id, now - listened, now, b.KeyAt(0), TimeSpan.FromTicks(ticks - last.Ticks));
            }
        }

        if (stopped)
        {
            _reports.TryTake(key);
        }
        else
        {
            _reports.Set(key, new Report(now, ticks, paused));
        }
    }

    private static string SessionOf(PlaybackProgressEventArgs e) => e.PlaySessionId ?? e.Session?.Id ?? e.DeviceId ?? string.Empty;

    // A file's progress, with the book (looked up only when the file is finished) for recording a finish.
    private void SetProgress(User user, Guid itemId, ref Book? book, long ticks, bool finished)
    {
        if (finished)
        {
            book ??= _books.Index.FindByAnyId(itemId);
        }

        _books.SetFileProgress(book, user, itemId, ticks, finished);
    }

    private void OnPlaybackStopped(object? sender, PlaybackStopEventArgs e)
    {
        bool wrote;
        lock (_lateStop)
        {
            wrote = Stopped(e);
        }

        if (wrote)
        {
            _store.Flush();
        }
    }

    // Handles a Stop under _lateStop; false when it isn't a book's, and nothing was written.
    private bool Stopped(PlaybackStopEventArgs e)
    {
        // File 1's late Stop after its jump landed (_landed) is the jump's, whatever jump the session has armed since:
        // not the place. A stop leaves the session's jump in _jumps: the stop's request, counted as it arrived
        // (DeviceTurns), kills it at its check, and Covers keeps file 1's Stop at its start from being the place, as
        // Jellyfin's idle check reports one for a client that sent no report for 5 minutes (SessionManager.cs 12.4
        // CheckForIdlePlayback, lines 639-662), with no start when the listener plays again.
        if (e.Item is not AudioBook || e.Users is null)
        {
            return false;
        }

        var ticks = e.PlaybackPositionTicks ?? 0;
        var runtime = e.Item.RunTimeTicks ?? 0;
        Book? book = null;
        var jumpPending = (e.Session is { } stopped && _landed.TryGet(stopped.Id, out var landed) && Covers(landed, e.Item.Id, ticks))
            || (JumpOf(e.Session) is { } jump && Covers(jump, e.Item.Id, ticks));
        foreach (var user in e.Users)
        {
            if (e.PlaybackPositionTicks is long stoppedAt)
            {
                if (e.Session is { } ending && !NoteStop((user.Id, ending.Id, e.Item.Id), stoppedAt, e.PlaySessionId))
                {
                    continue; // Jellyfin's idle Stop after a late report (_plays)
                }

                CountListening(e, user, ref book, stoppedAt, paused: true, stopped: true);
            }

            if (_startedOver.Count > 0 && e.Session is { } session && (book ??= _books.Index.FindByAnyId(e.Item.Id)) is { } stoppedBook
                && _startedOver.TryGet((user.Id, session.Id, stoppedBook.Id), out var startOver) && startOver.OfPlayBefore(e.PlaySessionId))
            {
                _books.PutBackJellyfinCopy(user, e.Item);
                continue; // the play before a "Play from beginning" here, stopped late: its place was cleared
            }

            var prior = _store.Get(user.Id, e.Item.Id);
            var pos = e.PlaybackPositionTicks ?? prior?.P ?? 0;

            // For an audiobook, Jellyfin's PlayedToCompletion means "stopped in its last MaxAudiobookResume minutes" (5 by
            // default), not "at the end": trusted only for a stop that reports no position, or in the book's last file
            // close to its end. Another file whose length Jellyfin measured too long (VBR) ends short of it; when the
            // book's next file starts right after, it counts as finished then (OnPlaybackStart).
            var finished = e.PlaybackPositionTicks is null
                ? e.PlayedToCompletion
                : runtime > 0 && (pos >= runtime - StopAtEndTicks || (e.PlayedToCompletion && pos >= runtime - LastFileEndTicks && IsLastFile(book ??= _books.Index.FindByAnyId(e.Item.Id), e.Item.Id)));
            if (!finished && _books.JustFinished(user.Id, e.Item.Id))
            {
                continue; // the stop that follows the player's finish (at skipped end credits, or Start now in Up next)
            }

            if (!finished && e.PlayedToCompletion)
            {
                book ??= _books.Index.FindByAnyId(e.Item.Id);
                finished = book is not null && NextStarted(book, user, e.Session?.Id, e.Item.Id);
                if (!finished && e.Session is { } completed)
                {
                    _completeStops.Set((user.Id, completed.Id, e.Item.Id), true);
                }
            }

            if (!finished && jumpPending)
            {
                continue; // file 1 stopped at its start while its jump is on its way or held (Jellyfin's idle Stop)
            }

            if (!finished && pos < StartedAtBeginningTicks && prior is { P: > 0 } && prior.P > pos)
            {
                // Stopped almost immediately after a resume: keep the earlier position.
                continue;
            }

            SetProgress(user, e.Item.Id, ref book, finished ? runtime : pos, finished);
        }

        return true;
    }

    // Whether a report is its stopped play's, sent before its Stop and handled after it: of the Stop's play session id
    // ("": none), at or short of where it stopped, within LateStopWindow of the Stop. Any other report is the play going
    // on: it clears the play's Stop. Known limits: a report later than that window counts, and so does one with the id
    // the play had before a stream change just before its Stop (a transcode's seek, playbackmanager.js v12.4 line
    // 1672): it can't be told from the new play's report after the late Stop of the play before (NoteStop).
    private bool LateReport((Guid User, string Session, Guid Item) key, long ticks, string? playId)
    {
        var id = playId ?? string.Empty;
        lock (_lateStop)
        {
            if (!_plays.TryGet(key, out var play))
            {
                return false;
            }

            if (play.Stopped is { } stop && id == stop.PlayId && ticks <= stop.Ticks && ListeningClock() - stop.At < LateStopWindow)
            {
                return true;
            }

            _plays.Set(key, play with { CarriedId = play.CarriedId || id.Length > 0, Stopped = null }); // and keeps it 12 h on

            return false;
        }
    }

    // Notes a client's Stop of a play whose start came (_plays). Jellyfin's idle Stop carries no play session id
    // (SessionManager.cs v12.4 lines 655-662) and comes at the last report's place (SessionInfo.cs line 392): a Stop with
    // no id at or short of a standing client Stop (no report of the play since but late ones) is its idle Stop after a
    // late report (false: not to count); one of a play that carried an id is never noted, as no report sent before it
    // comes after it, 5 minutes on. Nor is a Stop within LateStopWindow of the start: it may be the late Stop of the
    // play before (transcoded). Known limit: a late Stop of the play before past that window, from a client keeping one
    // play session id for both plays, is noted; for a client that sends no play session id, Jellyfin's idle Stop can't be
    // told from its own, so it is noted, and the play going on within LateStopWindow at or short of it isn't the place.
    private bool NoteStop((Guid User, string Session, Guid Item) key, long ticks, string? playId)
    {
        if (!_plays.TryGet(key, out var play))
        {
            return true;
        }

        var id = playId ?? string.Empty;
        if (id.Length == 0)
        {
            if (play.Stopped is { } stop && ticks <= stop.Ticks)
            {
                return false;
            }

            if (play.CarriedId)
            {
                return true;
            }
        }

        var now = ListeningClock();
        if (now - play.StartedAt >= LateStopWindow)
        {
            _plays.Set(key, play with { Stopped = new Stop(ticks, now, id) });
        }

        return true;
    }

    private static bool IsLastFile(Book? book, Guid itemId) => book is not null && book.IndexOf(itemId) == book.Files.Count - 1;

    private readonly record struct Report(DateTime At, long Ticks, bool Paused);

    private readonly record struct Play(DateTime StartedAt, bool CarriedId, Stop? Stopped);

    private readonly record struct Stop(long Ticks, DateTime At, string PlayId);

    // A device's play session id from a start or report, when it has one and it changed (_playIds). Under _lateStop.
    private void NotePlayId((Guid User, string Session) key, string? id)
    {
        if (string.IsNullOrEmpty(id))
        {
            return;
        }

        if (!_playIds.TryGet(key, out var ids))
        {
            _playIds.Set(key, new PlayIds(id, null));
        }
        else if (!string.Equals(ids.Latest, id, StringComparison.Ordinal))
        {
            _playIds.Set(key, new PlayIds(id, ids.Latest));
        }
    }

    // A device's latest play session id and the one before it (_playIds). Before: the play before a start with this id,
    // the latest unless that is the start's own (its first report came first), then the one before it.
    private sealed record PlayIds(string Latest, string? Previous)
    {
        public string? Before(string? start) => string.Equals(Latest, start, StringComparison.Ordinal) ? Previous : Latest;
    }

    // A "Play from beginning" carried out: the play session id the device's play before it last carried (Before: null
    // when not seen, or when it is the new play's own, a client keeping one id), and the ids the new play has carried
    // (its start's, its reports'): a stream change, as at a seek in a transcode, takes a new one (playbackmanager.js v12.4
    // line 1672, MediaInfoHelper.cs v12.4 line 132). A late Stop always carries one (PlaystateController.cs v12.4 lines
    // 252-255). A Stop is the play before's when it carries Before, or, with Before not known, an id the new play never
    // carried (kept only then). Used under _lateStop.
    private sealed class StartOver
    {
        private readonly HashSet<string> _new = new(StringComparer.Ordinal);

        public StartOver(string? before, string? start)
        {
            Before = before == start ? null : before;
            Carried(start);
        }

        public string? Before { get; }

        public void Carried(string? id)
        {
            if (Before is null && !string.IsNullOrEmpty(id))
            {
                _new.Add(id);
            }
        }

        // Whether a report is the play before's: only by its id when known (a report with an id not known yet may be the
        // new play's after a stream change), else the report is the new play's and noted as carried. Known limit, as for
        // its Stop: a client that sends no id at the start but keeps the play before's id in its reports has them skipped,
        // and Jellyfin's copy of them cleared (PutBackJellyfinCopy), for 30 s.
        public bool ReportOfPlayBefore(string id)
        {
            if (Before is not null)
            {
                return id == Before;
            }

            Carried(id);
            return false;
        }

        public bool OfPlayBefore(string? id) => Before is not null ? id == Before : !string.IsNullOrEmpty(id) && !_new.Contains(id);
    }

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
