using System;
using System.Collections.Generic;
using System.Linq;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using Book = Jellyfin.Plugin.DogEar.Library.Book;
using User = Jellyfin.Database.Implementations.Entities.User;

namespace Jellyfin.Plugin.DogEar.Playback;

// Stops: whether one ends its file, and those that come late, after the next start or a report of the play they end.
public sealed partial class PlaybackMonitor
{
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

        // A client's failed start (Failed; without it, a Stop with no position counts as a completion: SessionManager.cs
        // v12.4 lines 1176-1199): no place to record. Recorded at the place before, it would be a new listen of a finished
        // book.
        if (e.PlaybackPositionTicks is null && !e.PlayedToCompletion)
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
                    PutBackChanged(user, e.Item);
                    continue; // Jellyfin's idle Stop after a late report (_plays)
                }

                CountListening(e, user, ref book, stoppedAt, paused: true, stopped: true);
            }

            if (StopOfPlayBefore(e, user, ref book))
            {
                continue; // the play before a "Play from beginning" here, stopped late: its place was cleared
            }

            var prior = _store.Get(user.Id, e.Item.Id);
            if (MovedOnSince(e, user, ref book))
            {
                PutBackChanged(user, e.Item);
                continue;
            }

            var finished = StoppedAtEnd(e, ref book);
            if (!finished && _books.JustFinished(user.Id, e.Item.Id))
            {
                _books.PutBackJellyfinCopy(user, e.Item);
                continue; // the stop that follows Mark played or the player's finish (skipped end credits, Start now in Up next)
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

            if (!finished && ticks < StartedAtBeginningTicks && prior is { P: > 0 } && prior.P > ticks)
            {
                // Stopped almost immediately after a resume: keep the earlier position.
                continue;
            }

            SetProgress(user, e.Item.Id, ref book, finished ? runtime : ticks, finished);
            NoteStopPlace(e, user, prior);
        }

        return true;
    }

    // Whether a Stop only repeats the place its play last gave, and the book was changed since: by another device's play, or
    // by hand (Mark played or unplayed, a place set). It is no place then, nor its file's end. Jellyfin's idle check raises
    // one 5-10 min after an app died (SessionManager.cs v12.4 lines 639-662), and an app that sat paused sends one as it
    // closes. A play that went on unheard (no network, the file already loaded) stops at another place, and counts.
    private bool MovedOnSince(PlaybackStopEventArgs e, User user, ref Book? book)
    {
        if (!OnlyRepeats(e, user, out var last))
        {
            return false;
        }

        if (_store.ClearedAt(user.Id, e.Item.Id) > last.At)
        {
            return true;
        }

        book ??= _books.Index.FindByAnyId(e.Item.Id);
        return book is not null && _store.Get(user.Id, book.Files.Select(f => f.Id).ToList()).Any(p => p?.T > last.At);
    }

    // Whether a report only repeats the place its play last gave, and another device played the book since: it was left
    // paused here, where jellyfin-web goes on reporting every 10 s (playbackmanager.js v12.4 lines 3343-3351). Unlike a
    // Stop, such a report still undoes a change made by hand: Mark played on a book open here is undone by its next reports
    // (the user's decision, dogear-mark-played-playing-undone).
    private bool PlayedElsewhereSince(PlaybackProgressEventArgs e, User user, ref Book? book)
    {
        if (!OnlyRepeats(e, user, out var last))
        {
            return false;
        }

        book ??= _books.Index.FindByAnyId(e.Item.Id);
        foreach (var file in book?.Files ?? [])
        {
            if (_playedOn.TryGet((user.Id, file.Id), out var on) && on.Session != e.Session.Id && on.At > last.At)
            {
                _playedOn.Set((user.Id, file.Id), on); // both kept as long as these reports come
                _lastPlaces.Set((user.Id, e.Session.Id), last);
                return true;
            }
        }

        return false;
    }

    // Whether a report or Stop is at the very place its device's play last gave, or gives none as it did. The session keeps
    // it too, as the app sent it (its idle Stop's place), until it ends; the report's event can hold a place Jellyfin's 1 s
    // tick put there as it was handled (SessionManager.cs v12.4 lines 448, 661, 947).
    private bool OnlyRepeats(PlaybackProgressEventArgs e, User user, out LastPlace last)
    {
        last = default;
        return e.Session is { } session && _lastPlaces.TryGet((user.Id, session.Id), out last)
            && last.Item == e.Item.Id && (e.PlaybackPositionTicks == last.Ticks || e.PlaybackPositionTicks == session.LastPlaybackCheckInPositionTicks);
    }

    // Jellyfin's copy after a report or Stop that isn't the place, the book's having changed since.
    private void PutBackChanged(User user, BaseItem item) =>
        _books.PutBackJellyfinCopy(user, item, startedOver: _store.ClearedAt(user.Id, item.Id) is not null, notLatest: true);

    // Notes the device a file's place was recorded from, when that changed it: a paused player's reports don't.
    private void NotePlayedOn(User user, Guid itemId, string session, TrackedPosition? before, long ticks)
    {
        if (before?.P != ticks)
        {
            _playedOn.Set((user.Id, itemId), new PlayedOn(session, DateTime.UtcNow));
        }
    }

    // Notes a recorded Stop, which is no one else's change to the book: also the late one of a transcoded file, recorded
    // after its device's next start (PlaystateController.cs v12.4 lines 251-258).
    private void NoteStopPlace(PlaybackStopEventArgs e, User user, TrackedPosition? before)
    {
        if (e.Session is not { } session)
        {
            return;
        }

        NotePlayedOn(user, e.Item.Id, session.Id, before, e.PlaybackPositionTicks ?? 0);
        if (_lastPlaces.TryGet((user.Id, session.Id), out var last))
        {
            _lastPlaces.Set((user.Id, session.Id), last with { At = DateTime.UtcNow });
        }
    }

    // Whether a Stop is of the play before a "Play from beginning" in this session, handled after it (_startedOver).
    private bool StopOfPlayBefore(PlaybackStopEventArgs e, User user, ref Book? book)
    {
        if (_startedOver.Count > 0 && e.Session is { } session && (book ??= _books.Index.FindByAnyId(e.Item.Id)) is { } stoppedBook
            && _startedOver.TryGet((user.Id, session.Id, stoppedBook.Id), out var startOver) && startOver.OfPlayBefore(e.PlaySessionId))
        {
            // With the play before's id not known, this may be the new play's own Stop: after a stream change no report
            // told of, or in another file stopped as it loads, which reports no start (playbackmanager.js v12.4 lines
            // 2768-2770, 3571). Nothing tells the two apart, so Jellyfin's copy, maybe the listener's place, is left.
            // Known limit: if it was the play before's, its place is back where the plugin has no record of the file.
            if (startOver.Before is not null)
            {
                _books.PutBackJellyfinCopy(user, e.Item, startedOver: true);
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
            || (runtime > 0 && (ticks >= runtime - Math.Min(StopAtEndTicks, runtime / 5) || (e.PlayedToCompletion && ticks >= runtime - LastFileEndTicks && IsLastFile(book ??= _books.Index.FindByAnyId(e.Item.Id), e.Item.Id))));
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

    private readonly record struct Play(DateTime StartedAt, bool CarriedId, Stop? Stopped);

    private readonly record struct Stop(long Ticks, DateTime At, string PlayId);

    private readonly record struct LastPlace(Guid Item, long? Ticks, DateTime At);

    private readonly record struct PlayedOn(string Session, DateTime At);

    // A device's play session id from a start or report, when it has one and it changed (_playIds). Under _lateStop.
    private void NotePlayId((Guid User, string Session) key, string? id)
    {
        if (string.IsNullOrEmpty(id))
        {
            return;
        }

        if (!_playIds.TryGet(key, out var ids) || !string.Equals(ids.Latest, id, StringComparison.Ordinal))
        {
            _playIds.Set(key, new PlayIds(id, ids?.Latest));
        }
    }

    // A device's latest play session id and the one before it (_playIds). Before: the play before a start with this id,
    // the latest unless that is the start's own (its first report came first), then the one before it.
    private sealed record PlayIds(string Latest, string? Previous)
    {
        public string? Before(string? start) => string.Equals(Latest, start, StringComparison.Ordinal) ? Previous : Latest;
    }

    // A "Play from beginning" carried out: the play session id the device's play before it last carried (Before, from
    // PlayIds.Before, never the start's own: null when not seen), and the ids the new play has carried
    // (its start's, its reports'): a stream change, as at a seek in a transcode, takes a new one (playbackmanager.js v12.4
    // line 1672, MediaInfoHelper.cs v12.4 line 132). A late Stop always carries one (PlaystateController.cs v12.4 lines
    // 252-255). A Stop is the play before's when it carries Before, and may be, with Before not known, when it carries an
    // id the new play never did (kept only then). Used under _lateStop.
    private sealed class StartOver
    {
        private readonly HashSet<string> _new = new(StringComparer.Ordinal);

        public StartOver(string? before, string? start)
        {
            Before = before;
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
}
