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
    private static readonly long MinimumWorthResumingTicks = TimeSpan.FromSeconds(20).Ticks;

    // A stop this close to the end is the end: a VBR file's real length can fall a little short of the one measured.
    private static readonly long StopAtEndTicks = TimeSpan.FromSeconds(30).Ticks;

    // The book's last file has no next file to show it ended: a stop Jellyfin calls complete this close to its measured
    // end is the end too (VBR lengths can be off by a minute; Jellyfin's own rule is the last 5 minutes).
    private static readonly long LastFileEndTicks = TimeSpan.FromMinutes(2).Ticks;

    // Files whose stop Jellyfin called complete though their position was short of the end, for 30 s (see
    // OnPlaybackStopped and FinishPrevious).
    private readonly ExpiringCache<(Guid User, Guid Item), bool> _completeStops = new(TimeSpan.FromSeconds(30), 1000);

    // Each play session's last report, to count the time listened between it and the next (see ListeningCounter). Kept
    // a little longer than the longest gap that still counts; a session that ends without a stop simply lapses.
    private readonly ExpiringCache<(Guid User, string Session, Guid Item), Report> _reports = new(ListeningCounter.MaxGap * 2, 2000);

    // A folder's jump on its way (JumpAsync), or held while the listener has paused file 1 (HoldWhilePaused,
    // ReleaseHeldJump, DropHeldJump), by session. Meanwhile file 1's reports at its start aren't the listener's place.
    private readonly ExpiringCache<string, HeldJump> _heldJumps = new(TimeSpan.FromHours(12), 1000);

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

    /// <summary>
    /// Gets or sets how long an auto-resume's seek or jump waits for the device's connection to come back: with the wait
    /// before it, under the 10 s in which file 1's first reports don't overwrite the listener's place.
    /// </summary>
    public static TimeSpan ReconnectWait { get; set; } = TimeSpan.FromSeconds(8);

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
            _heldJumps.TryTake(playing.Id);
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
            FinishPrevious(book, u, item.Id);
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

            _ = SeekLaterAsync(session, item.Name, SmartRewind.ResumeAt(rp, DateTime.UtcNow));
        }
        else if (config.AutoResumeMultiFile && book.Files.Count > 1 && startedIndex == 0 && rp.FileIndex > 0)
        {
            // "Play" on a book folder starts at file 1; jump the queue to where the listener actually is.
            var plan = _books.BuildPlan(book, user, null, null, false);
            var jump = new HeldJump(user.Id, item.Id, false);
            _heldJumps.Set(session.Id, jump);
            _ = released ? JumpAsync(session, jump, plan, book.Title) : ReplanLaterAsync(session, jump, plan, book.Title);
        }
    }

    // The book's next file started right after a stop Jellyfin called complete: the queue moved on, so that file ended
    // (short of the length Jellyfin measured for it).
    private void FinishPrevious(Book book, User user, Guid startedId)
    {
        var at = book.IndexOf(startedId);
        if (at <= 0 || !_completeStops.TryTake((user.Id, book.Files[at - 1].Id)))
        {
            return;
        }

        var previous = book.Files[at - 1];
        _books.SetFileProgress(book, user, previous.Id, previous.RunTimeTicks ?? 0, true);
    }

    private async Task SeekLaterAsync(SessionInfo session, string? name, long ticks)
    {
        try
        {
            // Give the player a moment to load before seeking.
            await Task.Delay(SeekDelay).ConfigureAwait(false);
            if (!await WhenReachableAsync(session).ConfigureAwait(false))
            {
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

    private async Task ReplanLaterAsync(SessionInfo session, HeldJump jump, Api.PlayPlanDto plan, string title)
    {
        await Task.Delay(ReplanDelay).ConfigureAwait(false);
        await JumpAsync(session, jump, plan, title).ConfigureAwait(false);
    }

    // The jump is a new play: jellyfin-web plays it (scripts/serverNotifications.js onPlay, playbackManager.play), which
    // undid a Pause pressed during the wait (dogear-autoresume-replan-drops-pause, seen live on 12.4). Held while the
    // session's latest report says file 1 is paused (SessionManager.UpdateNowPlayingItem keeps it,
    // Emby.Server.Implementations/Session/SessionManager.cs 12.4 line 447), and worked out again once it plays: the
    // listener may have listened elsewhere meanwhile, or turned auto-resume off.
    private bool HoldWhilePaused(SessionInfo session, HeldJump jump, string title)
    {
        if (session.PlayState?.IsPaused != true || session.NowPlayingItem?.Id != jump.ItemId)
        {
            return false;
        }

        _heldJumps.Set(session.Id, jump with { Held = true });
        _logger.LogInformation("DogEar: '{Title}' paused on {Device}: its jump to the listener's place waits for Play", title, DeviceOf(session));
        return true;
    }

    private async Task JumpAsync(SessionInfo session, HeldJump jump, Api.PlayPlanDto plan, string title)
    {
        try
        {
            // Its reports still come (over HTTP) while the connection is down: something else started meanwhile (or a
            // stop past file 1's start), the jump is dropped; paused, it waits for Play.
            await WhenReachableAsync(session).ConfigureAwait(false);
            if (!_heldJumps.TryGet(session.Id, out var now) || !ReferenceEquals(now, jump))
            {
                _logger.LogInformation("DogEar: {Device} moved on from '{Title}' before its jump", DeviceOf(session), title);
                return;
            }

            if (HoldWhilePaused(session, jump, title))
            {
                return;
            }

            await _books.SendPlanAsync(session, jump.UserId, plan, CancellationToken.None).ConfigureAwait(false);
            if (plan.Sent)
            {
                _logger.LogInformation("DogEar: resumed '{Title}' at file {Index} on {Device}", title, plan.StartIndex + 1, DeviceOf(session));
            }
            else
            {
                _logger.LogInformation("DogEar: could not reach {Device} to resume '{Title}' at file {Index}", DeviceOf(session), title, plan.StartIndex + 1);
            }
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "DogEar: could not jump to resume point on {Device}", DeviceOf(session));
        }
        finally
        {
            _heldJumps.TryTake(session.Id, j => ReferenceEquals(j, jump)); // on its way no more (a hold is a new entry)
        }
    }

    // Play after a long pause can reach the server before the device's connection is back (a phone after sleep), and
    // Jellyfin drops a command for a session it can't reach (BookService.IsReachable): waits a little for it. Tells
    // whether it can be reached.
    private static async Task<bool> WhenReachableAsync(SessionInfo session)
    {
        var step = TimeSpan.FromMilliseconds(250);
        for (var waited = TimeSpan.Zero; waited < ReconnectWait; waited += step)
        {
            if (BookService.IsReachable(session))
            {
                return true;
            }

            await Task.Delay(step).ConfigureAwait(false);
        }

        return BookService.IsReachable(session);
    }

    // A held jump goes when file 1 plays again near its start (a report not paused): moved within file 1 meanwhile, the
    // listener chose their place. A play elsewhere drops it. Not on Jellyfin's own (automated) reports: its timer can
    // still hold the report from before a Pause (SessionManager.OnPlaybackProgress, 12.4 lines 919-965, restarts it
    // with the paused one only at the end).
    private void ReleaseHeldJump(PlaybackProgressEventArgs e)
    {
        // TryGet first: a lock-free look on every report, the bucket lock of a removal only when a jump is held.
        if (e.IsPaused || e.IsAutomated || e.Session is not { } session || !_heldJumps.TryGet(session.Id, out var held) || !held.Held
            || !_heldJumps.TryTake(session.Id, out var jump))
        {
            return;
        }

        if (e.Item is AudioBook item && item.Id == jump.ItemId && (e.PlaybackPositionTicks ?? 0) <= StartedAtBeginningTicks
            && UserOf(e, jump.UserId) is { } user && _books.Index.FindByAnyId(item.Id) is { } book)
        {
            Resume(session, book, user, item, true);
        }
    }

    // A stop of file 1 near its start keeps a held jump: Jellyfin's idle check reports one for a client that sent no
    // report for 5 minutes (an app in the background while paused), at its last position, and no start follows when the
    // listener plays again (Emby.Server.Implementations/Session/SessionManager.cs 12.4 CheckForIdlePlayback, lines
    // 639-662). A start drops it.
    private void DropHeldJump(PlaybackStopEventArgs e)
    {
        if (e.Session is { } session)
        {
            _heldJumps.TryTake(session.Id, jump => e.Item?.Id != jump.ItemId || (e.PlaybackPositionTicks ?? 0) > StartedAtBeginningTicks);
        }
    }

    // A folder's jump on its way or held for this file: its reports at its start aren't the listener's place, and
    // written they would hide that place from the jump worked out at Play.
    private bool JumpPending(SessionInfo? session, Guid itemId, long ticks) =>
        ticks < StartedAtBeginningTicks && session is not null && _heldJumps.TryGet(session.Id, out var jump) && jump.ItemId == itemId;

    // A loop, not a lambda: ReleaseHeldJump runs on every report, and a lambda capturing its jump would allocate there.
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
        ReleaseHeldJump(e);
        if (e.Item is not AudioBook || e.IsAutomated || e.PlaybackPositionTicks is not long pos || e.Users is null)
        {
            return;
        }

        var runtime = e.Item.RunTimeTicks ?? 0;
        Book? book = null; // looked up only when needed: listening to count, or a file finished
        var jumpPending = JumpPending(e.Session, e.Item.Id, pos);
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
        DropHeldJump(e);
        if (e.Item is not AudioBook || e.Users is null)
        {
            return;
        }

        var runtime = e.Item.RunTimeTicks ?? 0;
        Book? book = null;
        var jumpPending = JumpPending(e.Session, e.Item.Id, e.PlaybackPositionTicks ?? long.MaxValue); // Jellyfin's idle Stop (DropHeldJump)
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
                _completeStops.Set((user.Id, e.Item.Id), true);
            }

            if (!finished && (jumpPending || (pos < StartedAtBeginningTicks && prior is { P: > 0 } && prior.P > pos)))
            {
                // Stopped almost immediately after a resume: keep the earlier position.
                continue;
            }

            SetProgress(user, e.Item.Id, ref book, finished ? runtime : pos, finished);
        }

        _store.Flush();
    }

    private static bool IsLastFile(Book? book, Guid itemId) => book is not null && book.IndexOf(itemId) == book.Files.Count - 1;

    private readonly record struct Report(DateTime At, long Ticks, bool Paused);

    // A folder's jump: whose, the started file (file 1) it is for, and whether it is held (else on its way).
    private sealed record HeldJump(Guid UserId, Guid ItemId, bool Held);
}
