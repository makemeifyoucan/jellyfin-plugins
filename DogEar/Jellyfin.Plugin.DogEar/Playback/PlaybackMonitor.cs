using System;
using System.Linq;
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

    public Task StartAsync(CancellationToken cancellationToken)
    {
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
        _store.Flush();
        _books.Listening.Flush();
        return Task.CompletedTask;
    }

    private void OnPlaybackProgress(object? sender, PlaybackProgressEventArgs e)
    {
        if (e.Item is not AudioBook || e.IsAutomated || e.PlaybackPositionTicks is not long pos || e.Users is null)
        {
            return;
        }

        var runtime = e.Item.RunTimeTicks ?? 0;
        Book? book = null; // looked up only when needed (listening counted, a file finished, skipped end credits)
        foreach (var user in e.Users)
        {
            // Don't let the near-zero reports at the start of a file wipe a real position (or a finished file, which a
            // client playing a book folder starts from its first file) before the auto-resume seek or jump lands. If the
            // listener really restarted, the position passes 10 s soon and is recorded from then on.
            CountListening(e, user, ref book, pos, e.IsPaused, stopped: false);
            var existing = _store.Get(user.Id, e.Item.Id);
            if (pos < StartedAtBeginningTicks && existing is not null && existing.P > MinimumWorthResumingTicks)
            {
                continue;
            }

            var finished = runtime > 0 && pos >= runtime - ResumeCalculator.EndToleranceTicks;
            if (FinishedAtSkippedCredits(user, ref book, e.Item.Id, finished ? runtime : pos))
            {
                continue;
            }

            SetProgress(user, e.Item.Id, ref book, pos, finished);
        }
    }

    private void OnPlaybackStopped(object? sender, PlaybackStopEventArgs e)
    {
        if (e.Item is not AudioBook || e.Users is null)
        {
            return;
        }

        var runtime = e.Item.RunTimeTicks ?? 0;
        Book? book = null;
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
            if (FinishedAtSkippedCredits(user, ref book, e.Item.Id, finished ? runtime : pos))
            {
                continue;
            }

            if (!finished && e.PlayedToCompletion)
            {
                _completeStops.Set((user.Id, e.Item.Id), true);
            }

            if (!finished && pos < StartedAtBeginningTicks && prior is { P: > 0 } && prior.P > pos)
            {
                // Stopped almost immediately after a resume: keep the earlier position.
                continue;
            }

            SetProgress(user, e.Item.Id, ref book, finished ? runtime : pos, finished);
        }

        _store.Flush();
    }

    private void OnPlaybackStart(object? sender, PlaybackProgressEventArgs e)
    {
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
            _reports.Set((u.Id, SessionOf(e), item.Id), new Report(DateTime.UtcNow, e.PlaybackPositionTicks ?? 0, false));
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

        var startedIndex = book.IndexOf(item.Id);
        var rp = _books.GetResume(book, user);
        if (!rp.IsStarted || rp.IsFinished || startedIndex < 0)
        {
            return;
        }

        var session = e.Session;
        var rewind = SmartRewind.Ticks(rp.LastActivityUtc, DateTime.UtcNow);

        if (rp.FileIndex == startedIndex && rp.PositionTicks > MinimumWorthResumingTicks)
        {
            if (book.Files.Count == 1 ? !config.AutoResumeSingleFile : !config.AutoResumeMultiFile)
            {
                return;
            }

            var target = Math.Max(0, rp.PositionTicks - rewind);
            _ = SeekLaterAsync(session, item.Name, target);
        }
        else if (config.AutoResumeMultiFile && book.Files.Count > 1 && startedIndex == 0 && rp.FileIndex > 0)
        {
            // "Play" on a book folder starts at file 1; jump the queue to where the listener actually is.
            var plan = _books.BuildPlan(book, user, null, null, false);
            _ = ReplanLaterAsync(session, user.Id, plan, book.Title);
        }
    }

    private static bool IsLastFile(Book? book, Guid itemId) => book is not null && book.IndexOf(itemId) == book.Files.Count - 1;

    // While credits are skipped, the book ends where its end credits start: the player marks it finished there, then
    // stops or starts the next book, and Jellyfin's stop report for the file (or a last progress report) follows. A
    // report there is the book's end (BookService.AtSkippedCredits), so it finishes the book instead of reopening it.
    private bool FinishedAtSkippedCredits(Jellyfin.Database.Implementations.Entities.User user, ref Book? book, Guid itemId, long ticks)
    {
        if (!Plugin.Config.SkipCredits)
        {
            return false; // no book lookup for every report
        }

        book ??= _books.Index.FindByAnyId(itemId);
        var at = book?.IndexOf(itemId) ?? -1;
        if (book is null || at < 0 || !_books.AtSkippedCredits(book, book.StartOf(at) + ticks))
        {
            return false;
        }

        _books.FinishFrom(book, user, at);
        return true;
    }

    private static string SessionOf(PlaybackProgressEventArgs e) => e.PlaySessionId ?? e.Session?.Id ?? e.DeviceId ?? string.Empty;

    // The time since the session's last report counts as listened when the position moved on with the clock; a stop
    // ends the session's reports.
    private void CountListening(PlaybackProgressEventArgs e, Jellyfin.Database.Implementations.Entities.User user, ref Book? book, long ticks, bool paused, bool stopped)
    {
        var key = (user.Id, SessionOf(e), e.Item.Id);
        var now = DateTime.UtcNow;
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

    private readonly record struct Report(DateTime At, long Ticks, bool Paused);

    // The book's next file started right after a stop Jellyfin called complete: the queue moved on, so that file ended
    // (short of the length Jellyfin measured for it).
    private void FinishPrevious(Book book, Jellyfin.Database.Implementations.Entities.User user, Guid startedId)
    {
        var at = book.IndexOf(startedId);
        if (at <= 0 || !_completeStops.TryTake((user.Id, book.Files[at - 1].Id)))
        {
            return;
        }

        var previous = book.Files[at - 1];
        _books.SetFileProgress(book, user, previous.Id, previous.RunTimeTicks ?? 0, true, book.KeyAt(at - 1));
    }

    // A file's progress, with the book (looked up only when the file is finished) for recording a finish.
    private void SetProgress(Jellyfin.Database.Implementations.Entities.User user, Guid itemId, ref Book? book, long ticks, bool finished)
    {
        if (finished)
        {
            book ??= _books.Index.FindByAnyId(itemId);
        }

        _books.SetFileProgress(book, user, itemId, ticks, finished, _books.Index.KeyOf(itemId));
    }

    private async Task SeekLaterAsync(SessionInfo session, string? name, long ticks)
    {
        try
        {
            // Give the player a moment to load before seeking.
            await Task.Delay(TimeSpan.FromMilliseconds(1500)).ConfigureAwait(false);
            await _books.SendPlaystateAsync(session, PlaystateCommand.Seek, ticks, CancellationToken.None).ConfigureAwait(false);
            _logger.LogInformation("DogEar: resumed '{Name}' at {Position} on {Device}", name, TimeSpan.FromTicks(ticks), session.DeviceName);
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "DogEar: could not auto-resume on {Device} (client may not accept remote control)", session.DeviceName);
        }
    }

    private async Task ReplanLaterAsync(SessionInfo session, Guid userId, Api.PlayPlanDto plan, string title)
    {
        try
        {
            await Task.Delay(TimeSpan.FromMilliseconds(800)).ConfigureAwait(false);
            await _books.SendPlanAsync(session, userId, plan, CancellationToken.None).ConfigureAwait(false);
            _logger.LogInformation("DogEar: resumed '{Title}' at file {Index} on {Device}", title, plan.StartIndex + 1, session.DeviceName);
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "DogEar: could not jump to resume point on {Device}", session.DeviceName);
        }
    }
}
