using System;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Storage;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Session;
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
public sealed partial class PlaybackMonitor : IHostedService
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
    private static readonly long StopAtEndTicks = TimeSpan.FromSeconds(30).Ticks; // a fifth of a shorter file (under 2.5 min)

    // The book's last file has no next file to show it ended: a stop Jellyfin calls complete this close to its measured
    // end is the end too (VBR lengths can be off by a minute; Jellyfin's own rule is the last 5 minutes).
    private static readonly long LastFileEndTicks = TimeSpan.FromMinutes(2).Ticks;

    // How long after an app was last heard Jellyfin's idle check stops it (IdleStopOfNoPlace).
    private static readonly TimeSpan IdleAfter = TimeSpan.FromMinutes(5);

    // How long after a play was last heard playing its reports have stopped coming (Outdated): three didn't come, of
    // those jellyfin-web and Jellyfin's Android app send every 10 s (playbackmanager.js v12.4 lines 3343-3351, 3400;
    // jellyfin-android v2.7.3 Constants.kt line 109, PlayerViewModel.kt lines 327-334). The third, when it does come,
    // is handled just over 30 s after the last one heard, so the line is drawn halfway to the fourth.
    internal static readonly TimeSpan UnheardAfter = TimeSpan.FromSeconds(35);

    // How many pages' last places are kept for a file played on a device (_lastPlaces): each load of a page is a new one.
    private const int PagesKept = 8;

    // How many play session ids are kept for a device (_playIds): its tabs' plays, and the streams of a transcode's seeks.
    private const int PlayIdsKept = 8;

    // The longest page a play session id names (PageOf): the player's are 14 characters, or fewer.
    private const int PageLongest = 32;

    // Files whose stop Jellyfin called complete though their position was short of the end, for LateStopWindow, by user
    // and session: only the next file's start on that device shows its queue moved on (see OnPlaybackStopped and
    // FinishPrevious; dogear-bug-complete-stop-other-device-finishes).
    private readonly ExpiringCache<(Guid User, string Session, Guid Item), bool> _completeStops = new(LateStopWindow, 1000);

    // A "Play from beginning" carried out at a start (BookService.StartedPlaying), by user, session and book, for
    // LateStopWindow. The Stop of the play before it on that device can come after the start when it was transcoded
    // (PlaystateController.cs v12.4 lines 251-258), with a play session id of its own then (lines 252-255), and isn't the
    // place (dogear-bug-play-from-beginning-late-stop). See StartOver for which Stop is that play's. Any later start of
    // the book there drops it, and so does its own Stop when nobody heard it (NeverHeard). Changed under _lateStop.
    private readonly ExpiringCache<(Guid User, string Session, Guid Book), StartOver> _startedOver = new(LateStopWindow, 1000);

    // The play session ids each device's book plays carried last (PlayIdsKept of them, the latest first), by user and session
    // (whatever book it was), from starts and reports that have one: the plays before a "Play from beginning" (StartOver)
    // and those that go on under a new id (UnheardPlays.GoesOnAs), so kept whether or not one is under way. More than one:
    // tabs of one browser are one session, and a book open in another one goes on reporting; and the new play's first report
    // can come before its start's event (a start is raised on the thread pool, a report at once: SessionManager.cs v12.4
    // lines 826-834, 961). Written only when one is new; older than 12 h counts as not known.
    private readonly ExpiringCache<(Guid User, string Session), IReadOnlyList<string>> _playIds = new(TimeSpan.FromHours(12), 1000);

    // Book files whose start came in the last LateStopWindow, by user and session (the late stop comes from the device
    // whose queue moved on; another device's play of the same book is its own): a complete stop of the file before one
    // is handled after it when the stop waited for its transcode to end (PlaystateController.cs v12.4 lines 251-258,
    // TranscodeManager.cs 240-275: 1.5 s or more; dogear-bug-finish-previous-late-stop), and that file is finished
    // then, as FinishPrevious would have.
    private readonly ExpiringCache<(Guid User, string Session, Guid Item), bool> _starts = new(LateStopWindow, 1000);

    // Each device's play of a book file, by user and session: when it started, whether it has carried a play session
    // id, and its last Stop from the client (null: none since a report or the start); kept 12 h from its last report or
    // Stop. A report handled after its Stop restarts Jellyfin's automated reports, so its idle check raises a second Stop
    // at that report's place 5-10 min later (SessionManager.cs v12.4 lines 965, 639-662;
    // dogear-bug-idle-stop-after-late-report-moves-place): LateReport and NoteStop keep both from being the place.
    private readonly ExpiringCache<(Guid User, string Session, Guid Item), Play> _plays = new(TimeSpan.FromHours(12), 1000);

    // The place each device's play of a file last gave, by user and session: its start's or its last report's; when one
    // was last recorded; when it was last heard; and whether it said it plays then. Outdated says which report or Stop
    // isn't the place by them. By file too, and for each of the device's pages that names itself (PageOf), the
    // latest heard first: tabs of one browser are one session, and one can be left paused as another plays, the same
    // book too. Kept while the server runs, as a book can be left paused for days (when none is kept: LastPlaceOrStanding):
    // some 250 bytes a file played, and about 120 more for each further page of its last PagesKept. Under _lateStop.
    private readonly Dictionary<(Guid User, string Session, Guid Item), List<LastPlace>> _lastPlaces = new();

    // Each play session's last report, to count the time listened between it and the next (see ListeningCounter). Kept
    // a little longer than the longest gap that still counts; a session that ends without a stop simply lapses.
    private readonly ExpiringCache<(Guid User, string Session, Guid Item), Report> _reports = new(ListeningCounter.MaxGap * 2, 2000);

    // A folder's jump on its way (JumpAsync), held while the listener has paused file 1 (HoldWhilePaused, OnJumpReport),
    // or just sent, by session (Covers): it leaves at the next start's event, at its release, or when it dies or fails.
    private readonly ExpiringCache<string, PendingJump> _jumps = new(TimeSpan.FromHours(12), 1000);

    // A jump another file's start took out of _jumps, by session, for LateStopWindow: file 1's own Stop can come after
    // that start when file 1 was transcoded (its Stop waits for the transcode to end: PlaystateController.cs v12.4 lines
    // 251-258, TranscodeManager.cs 240-275), and Covers still keeps it from being the place
    // (dogear-bug-finish-previous-late-stop).
    private readonly ExpiringCache<string, PendingJump> _landed = new(LateStopWindow, 1000);

    // Held while a Stop or a report is handled, and while a start hands its jump to _landed and pairs with a complete stop
    // (FinishPrevious): Jellyfin raises each event on a task of its own (EventHelper.cs v12.4 line 24), so a late Stop
    // can be handled at the same moment as the next start, and without it neither would see the other.
    private readonly object _lateStop = new();

    private readonly ISessionManager _sessions;
    private readonly BookService _books;
    private readonly ProgressStore _store;

    // An auto-resume's seek or jump waits for the player to load, and goes only while its start is still its device's
    // latest, with no stop of its file since, counted as the requests reached Jellyfin (DeviceTurns).
    private readonly DeviceTurns _turns;
    private readonly IServerConfigurationManager _serverConfig;
    private readonly ILogger<PlaybackMonitor> _logger;

    public PlaybackMonitor(ISessionManager sessions, BookService books, ProgressStore store, DeviceTurns turns, IServerConfigurationManager serverConfig, ILogger<PlaybackMonitor> logger)
    {
        _sessions = sessions;
        _books = books;
        _store = store;
        _turns = turns;
        _serverConfig = serverConfig;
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
            NoteJumpAtStart(playing.Id, e.Item?.Id, turn);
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

        var startedAt = e.PlaybackPositionTicks ?? 0;
        BookService.Pick? pick = null; // the listener picked this very file
        var playId = KeptId.Of(e.PlaySessionId);
        var page = PageOf(e.PlaySessionId);

        // A "Play from beginning" waiting for the book to really start on this device: now its listeners' place is cleared.
        var left = false;
        foreach (var u in e.Users)
        {
            lock (_lateStop)
            {
                var started = StartedFor(e, book, u, playId, startedAt, page);
                pick ??= started.Pick;
                left |= started.Left && u == e.Users[0];
                if (started.Left)
                {
                    continue;
                }
            }

            _reports.Set((u.Id, SessionOf(e, playId), item.Id), new Report(ListeningClock(), startedAt, false));
        }

        var user = e.Users[0];
        var config = Plugin.Config;
        if (!config.AutoResumeOn())
        {
            return;
        }

        if (_books.ConsumeIntent(user.Id, item.Id, turn?.Play?.NowPlayingQueue is { Count: > 0 }) || pick?.Ticks is not null || left)
        {
            return; // started by our own player at an exact point, or left already
        }

        if (startedAt > StartedAtBeginningTicks)
        {
            return; // the client already resumed (e.g. native Resume button)
        }

        Resume(e.Session, book, user, item, turn, false, startedAt, pick is not null);
    }

    // The jumps of a session whose book file, or anything else, starts.
    private void NoteJumpAtStart(string sessionId, Guid? itemId, Turn? turn)
    {
        lock (_lateStop)
        {
            // File 1 started again: its Stop is a place again, not the late one of a jump that landed. A start that
            // reached Jellyfin before the jump's own, raised late, leaves both jumps alone.
            _landed.TryTake(sessionId, j => j.ItemId == itemId && !Older(turn, j));
            if (_jumps.TryGet(sessionId, out var taken) && !Older(turn, taken) && _jumps.TryTake(sessionId, j => ReferenceEquals(j, taken))
                && itemId != taken.ItemId)
            {
                _landed.Set(sessionId, taken);
            }
        }
    }

    // One user's share of a book file's start: the file they picked it at, if they did, and whether they had left it already.
    // Under _lateStop.
    private (BookService.Pick? Pick, bool Left) StartedFor(PlaybackProgressEventArgs e, Book book, User user, string? playId, long startedAt, string? page)
    {
        var (item, session) = (e.Item, e.Session);
        var start = _books.Unheard.Started(user.Id, session.DeviceId, item.Id, playId, startedAt, ListeningClock());
        if (start.Left)
        {
            // Told after its Stop: nothing plays. Its Stop put back what Jellyfin has dated again now (SessionManager.cs
            // v12.4 lines 852-855).
            _books.PutBackUnheard(user, item, start.Before, dropMark: false);
            return (null, true);
        }

        _startedOver.TryTake((user.Id, session.Id, book.Id));
        _plays.Set((user.Id, session.Id, item.Id), new Play(ListeningClock(), DateTime.UtcNow, !string.IsNullOrEmpty(playId), null));
        if (start.AskedAt is { } askedAt)
        {
            _books.PlayedAgain(user.Id, item.Id, playId, askedAt);
        }

        // Not at the start of another play asked for before it: that one's own is to come.
        if ((start.AskedAt is null || start.FromStart) && _books.StartedPlaying(book, user, session.DeviceId, item.Id, playId, startedAt))
        {
            _startedOver.Set((user.Id, session.Id, book.Id), new StartOver(_playIds.TryGet((user.Id, session.Id), out var ids) ? ids : [], playId));
        }

        NotePlayId((user.Id, session.Id), playId);

        FinishPrevious(book, user, session, item.Id, page, start.AskedAt);
        var played = _books.PlayedInJellyfin(user, item);
        bool? elsewhere = _store.Get(user.Id, item.Id) is null ? PlaceElsewhere(book, user, item, startedAt, played) : null;
        if (elsewhere == true && startedAt < StartedAtBeginningTicks && !played)
        {
            // Jellyfin has dated it now (SessionManager.cs v12.4 lines 852-855), which would make it the place.
            _books.PutBackJellyfinCopy(user, item);
        }

        var picked = _books.TakePick(user.Id, book, item.Id, session.DeviceId);
        NotePlace((user.Id, session.Id, item.Id), new LastPlace(e.PlaybackPositionTicks, DateTime.UtcNow, played ? DateTime.UtcNow : null, elsewhere, picked is { } p ? p.Ticks ?? startedAt : null, page, ListeningClock()) { Start = startedAt });
        return (picked, false);
    }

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
        var playId = KeptId.Of(e.PlaySessionId);
        // Under the lock a Stop is handled under, and a start clears the place for a "Play from beginning" under: one
        // handled at the same moment (each on a task of its own, EventHelper.cs v12.4 line 24) comes wholly before this
        // report's checks or wholly after its write.
        lock (_lateStop)
        {
            foreach (var user in e.Users)
            {
                Reported(e, playId, user, ref book, pos, runtime, jumpPending);
            }
        }
    }

    // One user's share of a report of a book file: the play before a start-over's, a late report, listening, the place.
    // playId: its play session id, as kept (KeptId). Under _lateStop.
    private void Reported(PlaybackProgressEventArgs e, string? playId, User user, ref Book? book, long pos, long runtime, bool jumpPending)
    {
        var itemId = e.Item.Id;
        var session = e.Session;
        if (session is not null && !string.IsNullOrEmpty(playId) && OfPlayBeforeStartOver(user, session, ref book, itemId, playId, pos))
        {
            _books.PutBackJellyfinCopy(user, e.Item, dropMark: true);
            return; // its place was cleared
        }

        var last = LastPlaceOrStanding(e, user, ref book);
        var marked = MarkedByReport(e, user, pos, runtime, last);
        if (session is not null && (LateReport((user.Id, session.Id, itemId), pos, playId) || CountedOnForOther(e, pos, last)))
        {
            // A report of a play that stopped, sent before its Stop and handled after it (_plays), or one whose event
            // holds another play's place: neither is this play's.
            _books.PutBackJellyfinCopy(user, e.Item, dropMark: marked);
            return;
        }

        var page = PageOf(e.PlaySessionId);
        DateTime? playing = e.IsPaused ? null : ListeningClock();
        if (session is not null)
        {
            // Recorded below or not, nor heard yet: the app's Stop can come there, and its device is there (Outdated).
            if (last is { } known)
            {
                NotePlace((user.Id, session.Id, itemId), known with { Ticks = pos, Heard = DateTime.UtcNow, Page = page, Playing = playing });
            }

            if (NothingHeardYet(e, session, user, playId, pos, marked))
            {
                return;
            }
        }

        CountListening(e, playId, user, ref book, pos, e.IsPaused, stopped: false);
        var playedElsewhere = PlayedElsewhereSince(e, user, ref book, last);
        var existing = _store.Get(user.Id, itemId);
        var elsewhere = StillElsewhere(book, user, e.Item, pos, existing is not null, last)
            && !TakesPlace(e, user, ref book, ref existing, last);
        if (jumpPending || elsewhere)
        {
            PutBackAwayFromPlace(user, e.Item, existing is not null, elsewhere, marked);
            return;
        }

        // Don't let the near-zero reports at the start of a file wipe a real position (or a finished file, which a
        // client playing a book folder starts from its first file) before the auto-resume seek or jump lands. If the
        // listener really restarted, the position passes 10 s soon and is recorded from then on.
        // Jellyfin has no such rule: its copy is at 0 by now (UserDataManager.cs v12.4 lines 496-500).
        if (pos < StartedAtBeginningTicks && existing is not null && (existing.F || existing.P > MinimumWorthResumingTicks))
        {
            _books.PutBackJellyfinCopy(user, e.Item, dropMark: marked);
            return;
        }

        if (playedElsewhere)
        {
            _books.PutBackJellyfinCopy(user, e.Item, dropMark: marked);
            return; // paused here all the while, or unheard as the book went on elsewhere
        }

        var finished = ResumeCalculator.AtEnd(pos, runtime);
        if (!finished && _books.JustFinished(user.Id, itemId, playId, session?.DeviceId))
        {
            _books.PutBackJellyfinCopy(user, e.Item);
            return; // a report from before the book was marked finished
        }

        SetProgress(user, e, ref book, pos, finished);
        if (session is not null)
        {
            NotePlace((user.Id, session.Id, itemId), new LastPlace(pos, DateTime.UtcNow, last?.MarkedAtStart, null, Page: page, Playing: playing) { Start = last?.Start });
        }
    }

    // Whether a report is of the play before a "Play from beginning" here, sent before its Stop and handled after the start
    // (a start's event is raised on the thread pool, a report at once: SessionManager.cs v12.4 lines 830, 961;
    // dogear-bug-start-over-late-report-of-play-before). Any other's id is noted, a play going on under a new one too.
    private bool OfPlayBeforeStartOver(User user, SessionInfo session, ref Book? book, Guid itemId, string playId, long pos)
    {
        if (_startedOver.Count > 0 && (book ??= _books.Index.FindByAnyId(itemId)) is { } playing
            && _startedOver.TryGet((user.Id, session.Id, playing.Id), out var startOver) && startOver.ReportOfPlayBefore(playId))
        {
            return true;
        }

        _books.Unheard.GoesOnAs(user.Id, session.DeviceId, itemId, playId, pos, isNew: NotePlayId((user.Id, session.Id), playId), stops: false, ListeningClock());
        return false;
    }

    // Whether nothing of a report's play was heard yet, with what Jellyfin had put back.
    private bool NothingHeardYet(PlaybackProgressEventArgs e, SessionInfo session, User user, string? playId, long pos, bool marked)
    {
        var told = _books.Unheard.Reported(user.Id, session.DeviceId, e.Item.Id, playId, pos, e.IsPaused, ListeningClock());
        _books.NoteHeard(user, e.Item.Id, told);
        return told.Unheard && _books.PutBackUnheard(user, e.Item, told.Before, dropMark: marked);
    }

    // Whether a file in its first seconds, with the book's place in another, takes the place now, as the listener picked it:
    // recorded where they picked, wherever in the file the player is yet, or at the place kept further in it, which a play
    // from a file's start never wipes (Reported). Not once the book was changed since the start, by another device's play or
    // by hand: a phone asleep reports late.
    private bool TakesPlace(PlaybackProgressEventArgs e, User user, ref Book? book, ref TrackedPosition? record, LastPlace? last)
    {
        if (last is not { } play || e.Session is not { } session || (book ??= _books.Index.FindByAnyId(e.Item.Id)) is not { } known
            || (play.Picked ?? (play.Start is { } start ? _books.TakeLatePick(user.Id, known, e.Item.Id, session.DeviceId, start)?.From : null)) is not { } picked
            || ChangedSince(play, user, known, session, byHand: true, play.At))
        {
            return false;
        }

        var place = picked < StartedAtBeginningTicks && record is { F: false } ? Math.Max(picked, record.P) : picked;
        _books.SetFileProgress(book, user, e.Item.Id, place, false, session.DeviceId, DateTime.UtcNow, PageOf(e.PlaySessionId));
        record = _store.Get(user.Id, e.Item.Id);
        return true;
    }

    // Whether the listener's place is in another file of the book than the one playing. The next file, once the one before
    // played to its end, is the place itself (ResumeCalculator). For a file with no record, told as it starts, while Jellyfin
    // still has what it had: its start changes only the date of a file not played (SessionManager.cs v12.4 lines 852-855),
    // its reports the position, and the mark of a file whose length it doesn't know (UserDataManager.cs v12.4 lines 491-515).
    // So a played file's date is its earlier listen's, and counts here, unlike where auto-resume looks for the place
    // (GetResume with a started file).
    private bool PlaceElsewhere(Book? book, User user, BaseItem file, long pos, bool played) =>
        book is { Files.Count: > 1 }
        && (played ? _books.GetResume(book, user) : _books.GetResume(book, user, file.Id, pos)) is { IsInProgress: true } place
        && place.FileIndex != book.IndexOf(file.Id);

    // Whether a report or Stop comes in a file's first 10 s with the place in another file: it isn't the place then, so that
    // Next or Previous pressed by mistake, stopped or taken back, loses nothing (dogear-bug-previous-press-takes-place). With a
    // record of the file, told now: Jellyfin's copy of it doesn't count, and the book may have been played on another device
    // since. With none, as its start told; also told now when no start was seen (a report handled before it, or a server
    // started since). Known limit: a file whose length Jellyfin doesn't know is marked played by that very report then, and
    // can be the place.
    private bool StillElsewhere(Book? book, User user, BaseItem file, long pos, bool recorded, LastPlace? last)
    {
        if (pos >= StartedAtBeginningTicks)
        {
            return false;
        }

        return !recorded && last?.Elsewhere is { } told
            ? told
            : PlaceElsewhere(book ?? _books.Index.FindByAnyId(file.Id), user, file, pos, !recorded && _books.PlayedInJellyfin(user, file));
    }

    // Puts Jellyfin's copy back at a report or Stop with the place in another file, or with a jump on its way. In the second
    // case only over a record, or to take off this play's own mark: with neither, what Jellyfin had is gone, and its date of
    // the start doesn't count (GetResume).
    private void PutBackAwayFromPlace(User user, BaseItem file, bool recorded, bool elsewhere, bool marked)
    {
        if (elsewhere || recorded || marked)
        {
            _books.PutBackJellyfinCopy(user, file, dropMark: marked, keepPlayed: true);
        }
    }

    // The time since the session's last report counts as listened when the position moved on with the clock; a stop
    // ends the session's reports.
    private void CountListening(PlaybackProgressEventArgs e, string? playId, User user, ref Book? book, long ticks, bool paused, bool stopped)
    {
        var key = (user.Id, SessionOf(e, playId), e.Item.Id);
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

    // The play whose reports these are. jellyfin-web sends no id, or an empty one, for a file it plays directly: then the
    // device's session.
    private static string SessionOf(PlaybackProgressEventArgs e, string? playId) =>
        string.IsNullOrEmpty(playId) ? e.Session?.Id ?? e.DeviceId ?? string.Empty : playId;

    // A file's progress, with the book (looked up only when the file is finished) for recording a finish.
    private void SetProgress(User user, PlaybackProgressEventArgs e, ref Book? book, long ticks, bool finished)
    {
        if (finished)
        {
            book ??= _books.Index.FindByAnyId(e.Item.Id);
        }

        _books.SetFileProgress(book, user, e.Item.Id, ticks, finished, e.Session?.DeviceId, page: PageOf(e.PlaySessionId));
    }

    private readonly record struct Report(DateTime At, long Ticks, bool Paused);
}
