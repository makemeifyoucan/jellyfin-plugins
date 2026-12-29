using System;
using System.Collections.Generic;
using System.Linq;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Session;
using Book = Jellyfin.Plugin.DogEar.Library.Book;
using User = Jellyfin.Database.Implementations.Entities.User;

namespace Jellyfin.Plugin.DogEar.Playback;

// Stops: whether one ends its file, and those that come late, after the next start or a report of the play they end.
public sealed partial class PlaybackMonitor
{
    // The book's next file started right after a stop Jellyfin called complete: the queue moved on, so that file ended
    // (short of the length Jellyfin measured for it). With no such stop yet, the start is kept for one that comes late
    // (_starts, NextStarted). A start of a file itself drops a start of its next file kept that way: back in it, its
    // complete stop is a place again. Asked for (UnheardPlays) since the file before started, the listener went to it, and
    // the file before didn't end: neither is kept or used. Not when the page's word of a file picked in Jellyfin's queue
    // comes after its start: taking the finish back then lost real ones (tried).
    private void FinishPrevious(Book book, User user, SessionInfo session, Guid startedId, string? page, DateTime? askedAt)
    {
        var sessionId = session.Id;
        var at = book.IndexOf(startedId);
        TakeNextStart(book, user, sessionId, at);
        if (at <= 0)
        {
            return;
        }

        var previous = book.Files[at - 1];
        var complete = _completeStops.TryTake((user.Id, sessionId, previous.Id));
        if (askedAt is { } asked && !(_plays.TryGet((user.Id, sessionId, previous.Id), out var play) && play.StartedUtc > asked))
        {
            return;
        }

        if (!complete)
        {
            _starts.Set((user.Id, sessionId, startedId), true);
            return;
        }

        _books.SetFileProgress(book, user, previous.Id, previous.RunTimeTicks ?? 0, true, session.DeviceId, page: page);
    }

    // Whether the book's file after itemId started for the user in this session in the last LateStopWindow (_starts).
    private bool NextStarted(Book book, User user, string? sessionId, Guid itemId) =>
        sessionId is not null && TakeNextStart(book, user, sessionId, book.IndexOf(itemId));

    // Takes the start of the book's file after the one at index `at` kept in _starts for this session.
    private bool TakeNextStart(Book book, User user, string sessionId, int at) =>
        at >= 0 && at + 1 < book.Files.Count && _starts.TryTake((user.Id, sessionId, book.Files[at + 1].Id));

    private void OnPlaybackStopped(object? sender, PlaybackStopEventArgs e)
    {
        bool wrote;
        var playId = KeptId.Of(e.PlaySessionId);
        lock (_lateStop)
        {
            wrote = Stopped(e, playId);
        }

        if (wrote)
        {
            _store.Flush();
        }
    }

    // Handles a Stop under _lateStop; false when it isn't a book's, and nothing was written.
    private bool Stopped(PlaybackStopEventArgs e, string? playId)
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

        // A client's failed start (Failed; without it, a Stop with no position counts as a completion: SessionManager.cs
        // v12.4 lines 1176-1199): no place to record. Recorded at the place before, it would be a new listen of a finished
        // book. Nobody heard the play, unless it was heard before.
        Book? book = null;
        if (e.PlaybackPositionTicks is null && !e.PlayedToCompletion)
        {
            foreach (var user in e.Users)
            {
                NeverHeard(e, playId, user, ref book, marked: false);
            }

            return true;
        }

        var ticks = e.PlaybackPositionTicks ?? 0;
        var runtime = e.Item.RunTimeTicks ?? 0;
        var jumpPending = (e.Session is { } stopped && _landed.TryGet(stopped.Id, out var landed) && Covers(landed, e.Item.Id, ticks))
            || (JumpOf(e.Session) is { } jump && Covers(jump, e.Item.Id, ticks));
        foreach (var user in e.Users)
        {
            StoppedFor(e, playId, user, ref book, ticks, runtime, jumpPending);
        }

        return true;
    }

    // One user's share of a Stop of a book file (Stopped). jumpPending: it was file 1's, of a jump. Under _lateStop.
    private void StoppedFor(PlaybackStopEventArgs e, string? playId, User user, ref Book? book, long ticks, long runtime, bool jumpPending)
    {
        var last = LastPlaceOf(e, user);
        var marked = MarkedNow(e, user, last);
        if (e.PlaybackPositionTicks is long stoppedAt)
        {
            if (e.Session is { } ending && !NoteStop((user.Id, ending.Id, e.Item.Id), stoppedAt, playId))
            {
                _books.PutBackJellyfinCopy(user, e.Item, dropMark: marked);
                return; // Jellyfin's idle Stop after a late report (_plays)
            }

            if (!string.IsNullOrEmpty(playId))
            {
                _books.Unheard.GoesOnAs(user.Id, e.Session?.DeviceId, e.Item.Id, playId, stoppedAt, isNew: false, stops: true, ListeningClock());
            }

            CountListening(e, playId, user, ref book, stoppedAt, paused: true, stopped: true);
        }
        else if (IdleStopOfNoPlace(e))
        {
            _books.PutBackJellyfinCopy(user, e.Item, dropMark: marked);
            return;
        }

        // Or of the play before a "Play from beginning" here, stopped late: its place was cleared.
        if (NeverHeard(e, playId, user, ref book, marked) || StopOfPlayBefore(e, playId, user, ref book))
        {
            return;
        }

        if (MovedOnSince(e, user, ref book, last))
        {
            _books.PutBackJellyfinCopy(user, e.Item, dropMark: marked);
            return;
        }

        var finished = StoppedAtEnd(e, ref book);
        if (!finished && _books.JustFinished(user.Id, e.Item.Id, playId, e.Session?.DeviceId))
        {
            _books.PutBackJellyfinCopy(user, e.Item);
            return; // the stop that follows Mark played or the player's finish (skipped end credits, Start now in Up next)
        }

        if (!finished && e.PlayedToCompletion)
        {
            finished = CompletedIntoNext(e, user, ref book);
        }

        var unmoved = last?.Ticks == ticks; // stopped where it started: jellyfin-web reports a file it couldn't load so (below)
        var prior = _store.Get(user.Id, e.Item.Id);
        var elsewhere = !finished && StillElsewhere(book, user, e.Item, ticks, prior is not null, last)
            && (unmoved || !TakesPlace(e, user, ref book, ref prior, last));
        if (elsewhere || (!finished && jumpPending))
        {
            // As at such a report (Reported): file 1 stopped at its start while its jump is on its way or held
            // (Jellyfin's idle Stop), or a file stopped in its first seconds with the place in another.
            PutBackAwayFromPlace(user, e.Item, prior is not null, elsewhere, marked);
            return;
        }

        if (!finished && ticks < StartedAtBeginningTicks && StoppedAtBeginning(user, e.Item, ticks, prior, unmoved, marked))
        {
            return;
        }

        SetProgress(user, e, ref book, finished ? runtime : ticks, finished);
        if (HeardBefore(e, user, ref book, last) is { } heard)
        {
            _store.DateBack(user.Id, e.Item.Id, e.Session?.DeviceId, prior?.T, heard); // only now, so that a finish counted
        }
    }

    // Whether a Stop in a file's first seconds isn't its place, with Jellyfin's copy put back.
    private bool StoppedAtBeginning(User user, BaseItem file, long ticks, TrackedPosition? prior, bool unmoved, bool marked)
    {
        if (prior is { P: > 0 } && prior.P > ticks)
        {
            // Stopped almost immediately after a resume: keep the earlier position, in Jellyfin's copy too.
            _books.PutBackJellyfinCopy(user, file, dropMark: marked);
            return true;
        }

        // Stopped at a file's beginning, where it started: nothing of it was heard. jellyfin-web reports a file it couldn't
        // load as started and, a moment on, stopped there (playbackmanager.js v12.4 lines 2768-2779). One without a place
        // yet gets none: the book stays where it was.
        if (prior is null && unmoved)
        {
            _books.PutBackJellyfinCopy(user, file, dropMark: marked);
            return true;
        }

        return false;
    }

    // Whether a Stop short of the file's end that says the file was completed finishes it: the book's next file has started.
    // When it hasn't, that is noted for a start still to come (FinishPrevious).
    private bool CompletedIntoNext(PlaybackStopEventArgs e, User user, ref Book? book)
    {
        book ??= _books.Index.FindByAnyId(e.Item.Id);
        var finished = book is not null && NextStarted(book, user, e.Session?.Id, e.Item.Id);
        if (!finished && e.Session is { } completed)
        {
            _completeStops.Set((user.Id, completed.Id, e.Item.Id), true);
        }

        return finished;
    }

    // Whether a Stop ends a play nobody heard anything of (UnheardPlays), with what Jellyfin had put back, and the place a
    // "Play from beginning" cleared at its start: the book stays where it was. When nobody knows what Jellyfin had, and its
    // start cleared nothing, it counts, as any other.
    private bool NeverHeard(PlaybackStopEventArgs e, string? playId, User user, ref Book? book, bool marked)
    {
        if (e.Session is not { } session)
        {
            return false;
        }

        var ticks = e.PlaybackPositionTicks ?? (e.PlayedToCompletion ? long.MaxValue : null); // completed with no place: past any
        var told = _books.Unheard.Stopped(user.Id, session.DeviceId, e.Item.Id, playId, ticks, ListeningClock());
        _books.NoteHeard(user, e.Item.Id, told);
        if (!told.Unheard)
        {
            return false;
        }

        var cleared = false;
        if ((book ??= _books.Index.FindByAnyId(e.Item.Id)) is { } asked)
        {
            _books.DropAsked(user.Id, asked, e.Item.Id, session.DeviceId, told);
            cleared = PutBackCleared(asked, user, session, e.Item.Id, told.PlayId);
        }

        if (_books.PutBackUnheard(user, e.Item, told.Before, dropMark: marked))
        {
            return true;
        }

        if (cleared)
        {
            _books.PutBackJellyfinCopy(user, e.Item, dropMark: marked); // its place is back, but for the date its start gave it
        }

        return cleared;
    }

    // The place a "Play from beginning" cleared as this play started is back, and what the plays before it tell counts again.
    private bool PutBackCleared(Book book, User user, SessionInfo session, Guid file, string? playId)
    {
        if (!_books.PutBackCleared(book, user, file, playId))
        {
            return false;
        }

        _startedOver.TryTake((user.Id, session.Id, book.Id));
        return true;
    }

    // When what a late Stop tells was heard: just before the book's next start in this session, if one came since this
    // file's last report; null: now. A transcoded file's Stop is handled only once its transcode has ended
    // (PlaystateController.cs v12.4 lines 251-258), and dated then it would be the place over the file playing since
    // (dogear-bug-converted-pick-late-stop). Such a Stop always carries a play session id (lines 252-255). One of a file
    // played directly names its page in DogEar's player (PageOf) and isn't held back, but has an id like a transcode's in
    // Jellyfin's own (playbackmanager.js v12.4 lines 312-331), where a file stopped in another tab is dated back too
    // (dogear-limit-late-stop-dated-back).
    private DateTime? HeardBefore(PlaybackStopEventArgs e, User user, ref Book? book, LastPlace? last)
    {
        if (string.IsNullOrEmpty(e.PlaySessionId)
            || PageOf(e.PlaySessionId) is not null
            || e.Session is not { } session
            || last is not { At: var lastAt }
            || (book ??= _books.Index.FindByAnyId(e.Item.Id)) is not { } known)
        {
            return null;
        }

        var since = known.Files.Where(f => f.Id != e.Item.Id)
            .Select(f => _plays.TryGet((user.Id, session.Id, f.Id), out var play) ? play.StartedUtc : default)
            .Where(at => at > lastAt && DateTime.UtcNow - at < LateStopWindow)
            .DefaultIfEmpty().Min();
        return since == default ? null : since.AddTicks(-1);
    }

    // The place this device's play of the file last gave (_lastPlaces), or null: its page's, or the latest heard, for a
    // report or Stop that names no page (Jellyfin's idle Stop, a transcoded file, another player), and for a page none is
    // kept of, unless a report asks (LastPlaceOrStanding).
    private LastPlace? LastPlaceOf(PlaybackProgressEventArgs e, User user)
    {
        if (e.Session is not { } session || !_lastPlaces.TryGetValue((user.Id, session.Id, e.Item.Id), out var places))
        {
            return null;
        }

        var page = PageOf(e.PlaySessionId);
        var own = page is null ? -1 : places.FindIndex(p => p.Page == page);
        return places[Math.Max(own, 0)];
    }

    // The same for a report, with one made up for a play none is kept of: not heard since the server started (_lastPlaces is
    // only in memory), as a player left open sends no new start then, or in a page past the last PagesKept. Another page's
    // place doesn't stand in for it when both name theirs. It is taken to have stood where it is since its device, in that
    // page, last changed the book, as far as progress.json tells: so what it tells first isn't the place when another play
    // changed the book after that (Outdated; dogear-bug-restart-old-place-back, seen live), and is otherwise.
    // Not for a Stop: one with no start or report seen counts, as an app may send its Stop alone. jellyfin-web does for a file
    // stopped as it loads (playbackmanager.js v12.4 lines 2768-2770, 3571), which UnheardPlays tells apart.
    // Known limits (dogear-limit-first-report-after-restart): so a tab left paused, closed after a restart before its first
    // report, takes the place back, and finishes its file when it stood in its last 30 s; a place picked there before that
    // report counts only once it plays on; and the one report of an app that sends no start isn't the place once another
    // play changed the book.
    private LastPlace? LastPlaceOrStanding(PlaybackProgressEventArgs e, User user, ref Book? book)
    {
        var page = PageOf(e.PlaySessionId);
        if (LastPlaceOf(e, user) is { } last && (page is null || last.Page is null || last.Page == page))
        {
            return last;
        }

        if (e.Session is not { } session || (book ??= _books.Index.FindByAnyId(e.Item.Id)) is not { } known)
        {
            return null;
        }

        var since = _store.LastPlayedOn(user.Id, known.Files.Select(f => f.Id), session.DeviceId, page);
        return new LastPlace(e.PlaybackPositionTicks, since, MarkedEarlier(e, user) ? DateTime.UtcNow : null, null, Page: page);
    }

    // Keeps the place a play gave as its page's last (_lastPlaces), the latest heard. Under _lateStop.
    private void NotePlace((Guid User, string Session, Guid Item) key, LastPlace place)
    {
        if (!_lastPlaces.TryGetValue(key, out var places))
        {
            _lastPlaces[key] = places = new List<LastPlace>(1);
        }

        // Its page's place before, or, with every place taken, that of the page heard longest ago, makes room.
        var old = places.FindIndex(p => p.Page == place.Page);
        if (old >= 0 || places.Count == PagesKept)
        {
            places.RemoveAt(old >= 0 ? old : PagesKept - 1);
        }

        places.Insert(0, place);
    }

    /// <summary>
    /// The page a play session id names: DogEar's player makes one for each file it plays directly, "dogear-", its page,
    /// "-" and a number (player.js playSessionId), as two tabs of one browser are one device to Jellyfin, and one session
    /// (their device id is the browser's). Null for any other id (a transcode's, another player's or app's) and for none:
    /// a page is letters and digits, PageLongest at most, as it is kept (a client can send any text).
    /// </summary>
    public static string? PageOf(string? playSessionId)
    {
        const string Made = "dogear-";
        if (playSessionId is null || !playSessionId.StartsWith(Made, StringComparison.Ordinal))
        {
            return null;
        }

        var end = playSessionId.LastIndexOf('-');
        if (end - Made.Length is not (> 0 and <= PageLongest))
        {
            return null;
        }

        var page = playSessionId[Made.Length..end];
        return page.All(char.IsAsciiLetterOrDigit) ? page : null;
    }

    // Whether a Stop isn't the place, nor its file's end (Outdated), a change by hand counting too where it only repeats
    // its play's last place. Jellyfin's idle check raises such a Stop 5-10 min after an app died (SessionManager.cs v12.4
    // lines 639-662), and an app that sat paused sends one as it closes.
    private bool MovedOnSince(PlaybackStopEventArgs e, User user, ref Book? book, LastPlace? known) => Outdated(e, user, ref book, known, byHand: true);

    // Whether a report isn't the place (Outdated). Unlike a Stop, one that repeats its play's last place still undoes a
    // change made by hand: Mark played on a book open here is undone by its next reports (the user's decision,
    // dogear-limit-mark-played-playing-undone).
    private bool PlayedElsewhereSince(PlaybackProgressEventArgs e, User user, ref Book? book, LastPlace? known) => Outdated(e, user, ref book, known, byHand: false);

    // Whether what a report or a Stop tells was heard before the book was changed, as far as anyone knows, so that it isn't
    // the place:
    // - at the very place its play last gave, or with none as it gave none: the book was changed since that play's last
    //   recorded place (At), by another device's play, by one in another page of this device or, with byHand, by hand.
    //   It was left paused there, where jellyfin-web goes on reporting every 10 s (playbackmanager.js v12.4 lines
    //   3343-3351). The session keeps that place too, as the app sent it (its idle Stop's place), until it ends; the
    //   report's event can hold one Jellyfin's 1 s tick put there as it was handled (SessionManager.cs v12.4 lines 448,
    //   661, 947).
    // - at another place, of a play that said it plays when it was last heard, more than UnheardAfter ago: such a play
    //   changed the book since then (Heard). Its reports stopped coming as it lost the server, and its player went on to
    //   the end of what it had loaded, seconds or minutes, heard or not (dogear-bug-offline-report-hides-elsewhere, seen
    //   live). Jellyfin itself takes every report (SessionManager.cs v12.4 lines 929-936). A report carries no time
    //   heard, so the order the server heard the devices in decides, as it does between a device back from no network
    //   and the server in audiobookshelf, by the times both give (PlaybackSessionManager.js lines 249-251). Not after a
    //   change by hand: the play that went on undoes it, as its reports do.
    // So these are the place: what a play heard all along tells (two devices that play at once take the place in turns),
    // where one last heard paused was moved to (only its listener moves it), and where one went on to unheard while no
    // other play changed the book (it is ahead of the server). Since "last heard" is the play's last report, taken or
    // not, the one after a report that wasn't the place counts again: played on there, or a place picked.
    // Known limits (dogear-limit-back-from-no-network): a device that did play on unheard after the other one, and is
    // heard again standing still; a place picked there, paused, before the server heard of the play again, which the
    // next reports only repeat; and a client that reports less often than UnheardAfter (Jellyfin sets no interval),
    // which isn't the place while another device plays at once.
    // known: the play's last place, as LastPlaceOf tells it of a Stop, and LastPlaceOrStanding of a report.
    private bool Outdated(PlaybackProgressEventArgs e, User user, ref Book? book, LastPlace? known, bool byHand)
    {
        if (e.Session is not { } session || known is not { } last)
        {
            return false;
        }

        var repeats = e.PlaybackPositionTicks == last.Ticks || e.PlaybackPositionTicks == session.LastPlaybackCheckInPositionTicks;
        var unheard = ListeningClock() - last.Playing > UnheardAfter; // never for one last heard paused
        if (!repeats && !unheard)
        {
            return false;
        }

        book ??= _books.Index.FindByAnyId(e.Item.Id);
        return book is not null && ChangedSince(last, user, book, session, byHand && repeats, repeats ? last.At : last.Heard);
    }

    // Whether a paused report's event holds another play's place, not its player's. Jellyfin counts a session's last
    // report on by 1 s a second until the next one comes, unless that one was paused (SessionInfo.cs v12.4 lines 23,
    // 383-441). A count-on that lands as a report is handled overwrites what that report gave the session: that it is
    // paused, and its place, which the report's event then takes (SessionManager.cs v12.4 lines 447-448, 947). Two tabs
    // of one browser share the session: one plays (a book, a song) and is counted on, the other's report says paused.
    // Told by both: the session says it plays where the report says paused, and the place is whole seconds past the
    // session's last report. Not when that report was this play's own: its count-on, at its Pause, is this play's place,
    // a second off at most.
    private static bool CountedOnForOther(PlaybackProgressEventArgs e, long pos, LastPlace? last) =>
        e.IsPaused && last is { } own && e.Session is { PlayState.IsPaused: false, LastPlaybackCheckInPositionTicks: long checkedIn }
        && checkedIn != own.Ticks && pos - checkedIn is > 0 and var on && on % TimeSpan.TicksPerSecond == 0;

    // Whether the book was changed since then, by another device's play than `last`'s, by one in another page of its
    // device (when both name theirs) or, with byHand, by hand.
    private bool ChangedSince(LastPlace last, User user, Book book, SessionInfo session, bool byHand, DateTime since) =>
        _store.ChangedSince(user.Id, book.Files.Select(f => f.Id), since, session.DeviceId, byHand, last.Page);

    // Whether a Stop is Jellyfin's idle check's for a play that never gave a place: its app started the file with none and
    // was gone before its first report. Jellyfin takes such a Stop for a completion (SessionManager.cs v12.4 lines
    // 1193-1199), but nobody knows how far that play went. The check's own marks: no play session id, and more than 5
    // minutes since the app was last heard (lines 647-662). An app that reports no place at all is heard only as it starts,
    // and the check runs every 5 minutes (line 609): its own Stop at the end of a file of 5-10 minutes can come first. So a
    // file that can have played through since then, near enough to its end, counts as finished. Known limit: not one
    // played faster by such an app.
    private static bool IdleStopOfNoPlace(PlaybackStopEventArgs e) => string.IsNullOrEmpty(e.PlaySessionId)
        && e.Session is { } session && DateTime.UtcNow - session.LastPlaybackCheckIn is var unheard && unheard > IdleAfter
        && !NearEnd(unheard.Ticks, e.Item.RunTimeTicks ?? 0);

    private static bool NearEnd(long ticks, long runtime) => runtime > 0 && ticks >= runtime - Math.Min(StopAtEndTicks, runtime / 5);

    // Whether Jellyfin's played mark on a file is this very Stop's, as it called the Stop a completion.
    private bool MarkedNow(PlaybackStopEventArgs e, User user, LastPlace? last) => e.PlayedToCompletion && !MarkedBefore(e, user, last);

    // Whether Jellyfin's played mark on a file is this very report's: it marks a file played at one in its last
    // MaxAudiobookResume minutes (5 unless changed in its settings), but none in its first MinAudiobookResume, and one whose
    // length it doesn't know at every report (UserDataManager.cs v12.4 lines 491-515).
    private bool MarkedByReport(PlaybackProgressEventArgs e, User user, long pos, long runtime, LastPlace? last) =>
        MarksPlayed(pos, runtime) && !MarkedBefore(e, user, last);

    private bool MarksPlayed(long pos, long runtime) =>
        runtime <= 0 || (TimeSpan.FromTicks(pos).TotalMinutes >= _serverConfig.Configuration.MinAudiobookResume
            && (pos >= runtime || TimeSpan.FromTicks(runtime - pos).TotalMinutes < _serverConfig.Configuration.MaxAudiobookResume));

    // Whether Jellyfin's played mark on the file is from before a play whose start wasn't seen, by its first report since
    // the server started. One that marks no file by itself finds the mark as it was. After any other the file is marked
    // either way, and nothing tells by whom: the mark is taken for an earlier listen's while DogEar has a place for the
    // file. Not for one last set by hand part-way in the file, which took the mark off (SetPosition): a file marked played by
    // hand keeps its mark, also once a new listen opened it again, at 0 (Reopen). And in a file with no place the mark
    // would have it count as heard. Known limit (dogear-limit-first-report-after-restart): a mark such a play set itself
    // stays, which only Jellyfin's own pages show, and an earlier listen's is lost on a file DogEar has no place for.
    private bool MarkedEarlier(PlaybackProgressEventArgs e, User user) =>
        MarksPlayed(e.PlaybackPositionTicks ?? 0, e.Item.RunTimeTicks ?? 0)
            ? _store.Get(user.Id, e.Item.Id) is { } place && !(place is { F: false, P: > 0 } && place.C?.H > place.C?.A)
            : _books.PlayedInJellyfin(user, e.Item);

    // Whether the file was marked played as its play started, by an earlier listen, and hasn't been changed by hand since,
    // as every way to take the mark off is. Not one whose length Jellyfin doesn't know, which it marks and dates anew at
    // every report: that earlier listen's mark and date are lost (a limit), or the book's place would move there.
    private bool MarkedBefore(PlaybackProgressEventArgs e, User user, LastPlace? last) =>
        e.Item.RunTimeTicks > 0 && last?.MarkedAtStart is { } start && !_store.ChangedByHandSince(user.Id, e.Item.Id, start);

    // Whether a Stop is of the play before a "Play from beginning" in this session, handled after it (_startedOver).
    private bool StopOfPlayBefore(PlaybackStopEventArgs e, string? playId, User user, ref Book? book)
    {
        if (_startedOver.Count > 0 && e.Session is { } session && (book ??= _books.Index.FindByAnyId(e.Item.Id)) is { } stoppedBook
            && _startedOver.TryGet((user.Id, session.Id, stoppedBook.Id), out var startOver) && startOver.OfPlayBefore(playId))
        {
            // With the play before's id not known, this may be the new play's own Stop: after a stream change no report
            // told of, or in another file stopped as it loads, which reports no start (playbackmanager.js v12.4 lines
            // 2768-2770, 3571). Nothing tells the two apart, so Jellyfin's copy, maybe the listener's place, is left.
            // Known limit: if it was the play before's, its place is back where the plugin has no record of the file.
            if (startOver.BeforeKnown)
            {
                _books.PutBackJellyfinCopy(user, e.Item, dropMark: true);
            }

            return true;
        }

        return false;
    }

    // Whether a Stop leaves its file finished.
    private bool StoppedAtEnd(PlaybackStopEventArgs e, ref Book? book)
    {
        var ticks = e.PlaybackPositionTicks ?? 0;
        var runtime = e.Item.RunTimeTicks ?? 0;

        // For an audiobook, Jellyfin's PlayedToCompletion means "stopped in its last MaxAudiobookResume minutes" (5 by
        // default), not "at the end": trusted only for a stop that reports no position, or in the book's last file
        // close to its end. Another file whose length Jellyfin measured too long (VBR) ends short of it; when the
        // book's next file starts right after, it counts as finished then (OnPlaybackStart).
        return e.PlaybackPositionTicks is null
            || NearEnd(ticks, runtime)
            || (runtime > 0 && e.PlayedToCompletion && ticks >= runtime - LastFileEndTicks && (book ??= _books.Index.FindByAnyId(e.Item.Id))?.IsLastFile(e.Item.Id) == true);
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

    // StartedAt: by ListeningClock; StartedUtc: as the store dates places.
    private readonly record struct Play(DateTime StartedAt, DateTime StartedUtc, bool CarriedId, Stop? Stopped);

    private readonly record struct Stop(long Ticks, DateTime At, string PlayId);

    // MarkedAtStart: when this play started, if Jellyfin had the file marked played then (its start keeps the mark:
    // SessionManager.cs v12.4 lines 844-863). Elsewhere: whether the book's place was in another file then (PlaceElsewhere);
    // null for a file with a record. Picked: where in the file the listener picked, as a page told (BookService.NotePick),
    // until the file has a place of its own (TakesPlace). Page: the page that plays it, when its play names one (PageOf).
    // At: when a place of this play was last recorded, or it started. Playing: when its start or its last report was
    // handled, by ListeningClock, if the play said it plays then (a start tells no pause: SessionManager.cs v12.4 lines
    // 802-814); null after a report that said paused.
    private readonly record struct LastPlace(long? Ticks, DateTime At, DateTime? MarkedAtStart, bool? Elsewhere, long? Picked = null, string? Page = null, DateTime? Playing = null)
    {
        // When its start or its last report was handled, as the store dates places: At, until a report isn't recorded.
        public DateTime Heard { get; init; } = At;

        // Where in the file it started, when that was seen.
        public long? Start { get; init; }
    }

    // A device's play session id from a start or report, when it has one and it is new (_playIds): whether it was. Under
    // _lateStop.
    private bool NotePlayId((Guid User, string Session) key, string? id)
    {
        var ids = _playIds.TryGet(key, out var known) ? known : [];
        if (string.IsNullOrEmpty(id) || ids.Contains(id))
        {
            return false;
        }

        _playIds.Set(key, ids.Prepend(id).Take(PlayIdsKept).ToList());
        return true;
    }

    // A "Play from beginning" carried out: the play session ids of the device's plays before it (_before, from
    // _playIds, never the start's own: none when none was seen), and the ids the new play has carried (_new: its
    // start's, its reports'): a stream change, as at a seek in a transcode, takes a new one (playbackmanager.js v12.4
    // line 1672, MediaInfoHelper.cs v12.4 line 132). A late Stop always carries one (PlaystateController.cs v12.4 lines
    // 252-255). A Stop is the play before's when it carries one of _before; with none known, it may be when it carries
    // an id not in _new (filled only then). Used under _lateStop.
    private sealed class StartOver
    {
        private readonly HashSet<string> _before;
        private readonly HashSet<string> _new = new(StringComparer.Ordinal);

        public StartOver(IEnumerable<string> before, string? start)
        {
            _before = before.Where(id => id != start).ToHashSet(StringComparer.Ordinal);
            Carried(start);
        }

        public bool BeforeKnown => _before.Count > 0;

        public void Carried(string? id)
        {
            if (!BeforeKnown && !string.IsNullOrEmpty(id))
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
            Carried(id);
            return _before.Contains(id);
        }

        public bool OfPlayBefore(string? id) => !string.IsNullOrEmpty(id) && (BeforeKnown ? _before.Contains(id) : !_new.Contains(id));
    }
}
