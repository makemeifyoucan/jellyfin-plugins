using System;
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
    private static readonly long MinimumWorthResumingTicks = TimeSpan.FromSeconds(20).Ticks;

    // A stop this close to the end is the end: a VBR file's real length can fall a little short of the one measured.
    private static readonly long StopAtEndTicks = TimeSpan.FromSeconds(30).Ticks;

    // The book's last file has no next file to show it ended: a stop Jellyfin calls complete this close to its measured
    // end is the end too (VBR lengths can be off by a minute; Jellyfin's own rule is the last 5 minutes).
    private static readonly long LastFileEndTicks = TimeSpan.FromMinutes(2).Ticks;

    // Files whose stop Jellyfin called complete though their position was short of the end, for LateStopWindow (see
    // OnPlaybackStopped and FinishPrevious).
    private readonly ExpiringCache<(Guid User, Guid Item), bool> _completeStops = new(LateStopWindow, 1000);

    // Book files whose start came in the last LateStopWindow, by user and session (the late stop comes from the device
    // whose queue moved on; another device's play of the same book is its own): a complete stop of the file before one
    // is handled after it when the stop waited for its transcode to end (PlaystateController.cs v12.4 lines 251-258,
    // TranscodeManager.cs 240-275: 1.5 s or more; dogear-finish-previous-late-stop), and that file is finished then, as
    // FinishPrevious would have.
    private readonly ExpiringCache<(Guid User, string Session, Guid Item), bool> _starts = new(LateStopWindow, 1000);

    // Each play session's last report, to count the time listened between it and the next (see ListeningCounter). Kept
    // a little longer than the longest gap that still counts; a session that ends without a stop simply lapses.
    private readonly ExpiringCache<(Guid User, string Session, Guid Item), Report> _reports = new(ListeningCounter.MaxGap * 2, 2000);

    // A folder's jump on its way (JumpAsync), held while the listener has paused file 1 (HoldWhilePaused, OnJumpReport,
    // DropJump), or just sent, by session (Covers).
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

    // An auto-resume's seek waiting for the player to load (SeekLaterAsync), by session: any start replaces or drops it,
    // as it does a jump. Limits (the user's choices, 2026-12-20; the rewrite is dogear-autoresume-wait-rewrite): the
    // latest start is the latest start event, and Jellyfin raises each on its own task, so a play stopped and started
    // again within the wait, its two start events swapped, still gets the first start's seek or jump; and StillPlays
    // reads the session's now-playing item, which every report sets, so a report of the book handled after its stop
    // still lets them go, and one of the item before it, handled after its start, drops them.
    private readonly ExpiringCache<string, object> _seeks = new(TimeSpan.FromMinutes(1), 1000);

    private readonly ISessionManager _sessions;
    private readonly BookService _books;
    private readonly ProgressStore _store;
    private readonly ILogger<PlaybackMonitor> _logger;

    public PlaybackMonitor(ISessionManager sessions, BookService books, ProgressStore store, ILogger<PlaybackMonitor> logger)
    {
        _sessions = sessions;
        _books = books;
        _store = store;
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
        if (e.Session is { } playing)
        {
            lock (_lateStop)
            {
                // File 1 started again: its Stop is a place again, not the late one of a jump that landed.
                _landed.TryTake(playing.Id, j => j.ItemId == e.Item?.Id);
                if (_jumps.TryTake(playing.Id, out var taken) && e.Item?.Id != taken.ItemId)
                {
                    _landed.Set(playing.Id, taken);
                }
            }

            _seeks.TryTake(playing.Id);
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
            _books.StartedPlaying(book, u, e.Session.DeviceId);
            lock (_lateStop)
            {
                FinishPrevious(book, u, e.Session.Id, item.Id);
            }

            _reports.Set((u.Id, SessionOf(e), item.Id), new Report(ListeningClock(), e.PlaybackPositionTicks ?? 0, false));
        }

        var user = e.Users[0];
        var config = Plugin.Config;
        if (!config.AutoResumeSingleFile && !config.AutoResumeMultiFile)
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

        Resume(e.Session, book, user, item, false);
    }

    // Resumes the book where the listener is, as it starts, or as file 1 plays again after the jump held (released).
    private void Resume(SessionInfo session, Book book, User user, AudioBook item, bool released)
    {
        var config = Plugin.Config;
        var startedIndex = book.IndexOf(item.Id);
        var rp = _books.GetResume(book, user);
        if (!rp.IsStarted || rp.IsFinished || startedIndex < 0)
        {
            return;
        }

        if (rp.FileIndex == startedIndex && rp.PositionTicks > MinimumWorthResumingTicks)
        {
            if (book.Files.Count == 1 ? !config.AutoResumeSingleFile : !config.AutoResumeMultiFile)
            {
                return;
            }

            var seek = new object();
            _seeks.Set(session.Id, seek);
            _ = SeekLaterAsync(session, item, seek, SmartRewind.ResumeAt(rp, DateTime.UtcNow));
        }
        else if (config.AutoResumeMultiFile && book.Files.Count > 1 && startedIndex == 0 && rp.FileIndex > 0)
        {
            // "Play" on a book folder starts at file 1; jump the queue to where the listener actually is.
            var plan = _books.BuildPlan(book, user, null, null, false);
            var jump = new PendingJump(user.Id, item.Id);
            _jumps.Set(session.Id, jump);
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
        if (!_completeStops.TryTake((user.Id, previous.Id)))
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

    private async Task SeekLaterAsync(SessionInfo session, AudioBook item, object seek, long ticks)
    {
        try
        {
            // Give the player a moment to load before seeking.
            await Task.Delay(SeekDelay).ConfigureAwait(false);
            var name = item.Name;
            // Another start meanwhile (a stop and a play again from elsewhere), or the file stopped: the seek is dropped.
            if (!_seeks.TryTake(session.Id, s => ReferenceEquals(s, seek)) || !StillPlays(session, item.Id))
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
            // Something else started meanwhile (or a stop past file 1's start), or file 1 stopped: the jump is dropped;
            // paused, it waits.
            if (!_jumps.TryGet(session.Id, out var now) || !ReferenceEquals(now, jump) || !StillPlays(session, jump.ItemId))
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
    // listener's choice, and drops it. A report of another item drops a held jump. Tells whether it released the jump:
    // that report belongs to the jump too.
    private bool OnJumpReport(PlaybackProgressEventArgs e, PendingJump jump)
    {
        if (e.IsAutomated || e.Session is not { } session)
        {
            return false;
        }

        var pos = e.PlaybackPositionTicks ?? 0;
        long pausedAt;
        lock (jump) // with HoldWhilePaused: a Play reported as the jump is held either stops the hold or releases it
        {
            if (e.Item?.Id == jump.ItemId && e.IsPaused)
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
        if (e.Item is not AudioBook item || item.Id != jump.ItemId || pausedAt > StartedAtBeginningTicks || pos < pausedAt - StepBackTicks
            || pos - pausedAt > StartedAtBeginningTicks + StepBackTicks || UserOf(e, jump.UserId) is not { } user || _books.Index.FindByAnyId(item.Id) is not { } book)
        {
            return false;
        }

        Resume(session, book, user, item, true);
        return true;
    }

    // Whether the session still plays the file an auto-resume started for, by Jellyfin's own record: set as a start or a
    // report comes, cleared as a stop does, before their events (SessionManager.cs 12.4 UpdateNowPlayingItem line 430,
    // RemoveNowPlayingItem line 1137). Not the events: Jellyfin raises each on its own task
    // (EventHelper.QueueEventIfNotNull), so a stop's can come before its start's, and an earlier play's stop after a
    // newer start's. Sent once the listener stopped, the seek would throw in jellyfin-web (its Seek names no player and
    // none plays: seen live on 12.4), and a folder's jump, a new play, would start the book again
    // (dogear-autoresume-seek-after-early-stop).
    private static bool StillPlays(SessionInfo session, Guid itemId) => session.NowPlayingItem?.Id == itemId;

    // A stop of file 1 that Covers keeps the jump: Jellyfin's idle check reports one for a client that sent no report for
    // 5 minutes (an app in the background while paused), at its last position or none, and no start follows when the
    // listener plays again (Emby.Server.Implementations/Session/SessionManager.cs 12.4 CheckForIdlePlayback, lines
    // 639-662); and the jump's own PlayNow stops file 1. A start drops it.
    private void DropJump(PlaybackStopEventArgs e, PendingJump? jump)
    {
        if (e.Session is { } session && jump is not null && !Covers(jump, e.Item?.Id, e.PlaybackPositionTicks ?? 0))
        {
            _jumps.TryTake(session.Id, j => ReferenceEquals(j, jump));
        }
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
        foreach (var user in e.Users)
        {
            CountListening(e, user, ref book, pos, e.IsPaused, stopped: false);
            if (jumpPending)
            {
                continue;
            }

            // Don't let the near-zero reports at the start of a file wipe a real position (or a finished file, which a
            // client playing a book folder starts from its first file) before the auto-resume seek or jump lands. If the
            // listener really restarted, the position passes 10 s soon and is recorded from then on.
            var existing = _store.Get(user.Id, e.Item.Id);
            if (pos < StartedAtBeginningTicks && existing is not null && existing.P > MinimumWorthResumingTicks)
            {
                continue;
            }

            var finished = ResumeCalculator.AtEnd(pos, runtime);
            if (!finished && _books.JustFinished(user.Id, e.Item.Id))
            {
                continue; // a report from before the book was marked finished
            }

            SetProgress(user, e.Item.Id, ref book, pos, finished);
        }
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
        // not the place, and it leaves that newer jump alone.
        var ticks = e.PlaybackPositionTicks ?? 0;
        var jump = JumpOf(e.Session);
        var landedCovers = e.Session is { } stopped && _landed.TryGet(stopped.Id, out var landed) && Covers(landed, e.Item?.Id, ticks);
        if (!landedCovers)
        {
            DropJump(e, jump);
        }

        if (e.Item is not AudioBook || e.Users is null)
        {
            return false;
        }

        var runtime = e.Item.RunTimeTicks ?? 0;
        Book? book = null;
        var jumpPending = landedCovers || (jump is not null && Covers(jump, e.Item.Id, ticks));
        foreach (var user in e.Users)
        {
            if (e.PlaybackPositionTicks is long stoppedAt)
            {
                CountListening(e, user, ref book, stoppedAt, paused: true, stopped: true);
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
                if (!finished)
                {
                    _completeStops.Set((user.Id, e.Item.Id), true);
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

    private static bool IsLastFile(Book? book, Guid itemId) => book is not null && book.IndexOf(itemId) == book.Files.Count - 1;

    private readonly record struct Report(DateTime At, long Ticks, bool Paused);

    // A folder's jump: whose, the started file (file 1) it is for; where the client's latest own report of that file was
    // paused (-1: not paused), whether it is held, and when it was sent (ticks, 0: not yet). Changed in place, so the
    // entry in _jumps stays the same object.
    private sealed class PendingJump(Guid userId, Guid itemId)
    {
        private long _pausedAt = -1;
        private long _sentAt;
        private volatile bool _held;

        public Guid UserId { get; } = userId;

        public Guid ItemId { get; } = itemId;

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
