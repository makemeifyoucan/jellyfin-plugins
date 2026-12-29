using System;
using System.Collections.Generic;
using System.Linq;
using Jellyfin.Plugin.DogEar.Storage;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// The plays of book files nobody heard anything of: left for something else or stopped before the file loaded, or a file
/// that didn't load. They aren't the book's place (dogear-bug-unheard-pick-moves-place). jellyfin-web reports each of them
/// stopped at the very place its file was to start from (playbackmanager.js v12.4 lines 3614-3640), as it does a file
/// played to there, so that alone tells nothing. What does:
/// - the server was asked to start the file there on that device (<see cref="Asked"/>), and no start came before the Stop;
/// - or the start came, and the Stop did within <see cref="LoadTime"/> of it, still at the start's place. jellyfin-web
///   reports a file it couldn't load as started and, a moment on, stopped there (lines 2770-2779), and the Stop of a
///   converted file only comes once its conversion has ended (PlaystateController.cs v12.4 lines 251-258).
/// - or the start came, and what is told at its place within <see cref="ConversionTime"/> has another play session id: that
///   of a conversion tried after the file didn't load as it is (lines 3512-3529), which can be slow to begin.
/// The start of a play that was left can come after its Stop (seen live), and a report after both: by its play session id
/// the play stays unheard, for as long as it tells no other place.
/// A "Play from beginning" clears the book's place as its play starts, and that is back when nobody heard the play
/// (BookService.PutBackCleared).
/// </summary>
public sealed class UnheardPlays
{
    /// <summary>
    /// How long after its start a play that hasn't moved can be one that didn't load. Under the 10 s jellyfin-web reports
    /// by (playbackmanager.js v12.4 lines 3343-3351): a chapter that loaded, and is left paused at its first second, is
    /// the place from its next report on.
    /// </summary>
    public static readonly TimeSpan LoadTime = TimeSpan.FromSeconds(9);

    /// <summary>
    /// The same for one with another id since, or one told to have failed with no place: longer than a conversion takes to
    /// begin. Not without end: a seek back to the start's place in a converted file takes a new id too, and can be left paused
    /// there, and an app that tells no places can have played on. Without, for DogEar's own plays (PlaybackMonitor.PageOf):
    /// one that plays says so within half a second (seen live 28 Dec), so nobody heard one that never did.
    /// </summary>
    public static readonly TimeSpan ConversionTime = TimeSpan.FromMinutes(1);

    /// <summary>How long after its Stop a play's start can still come: an app can give all its plays one id.</summary>
    public static readonly TimeSpan LateStart = TimeSpan.FromSeconds(30);

    /// <summary>
    /// How long after its Stop a play's start, only handled late, can come once the file was asked for again. Later, it is the
    /// new play's, in an app that gives all its plays one id.
    /// </summary>
    public static readonly TimeSpan LateHandled = TimeSpan.FromSeconds(5);

    /// <summary>How long after its start a file can still be told of as picked: a slow connection swaps the two.</summary>
    public static readonly TimeSpan LateAsk = TimeSpan.FromSeconds(10);

    // How many plays of a file are kept for a device: its tabs' and those asked for one after another.
    private const int Kept = 8;

    // How many ids of a play are kept: each seek in a converted file gives it one.
    private const int KeptIds = 16;

    // Places closer than this are one: a player starts a few thousandths off the place it was given.
    private static readonly long SamePlaceTicks = TimeSpan.TicksPerSecond / 10;

    // A file's plays on a device, in the order they were asked for or started. Kept long: one that never starts counts only
    // for a Stop or a report at that very place.
    private readonly ExpiringCache<(Guid User, string Device, Guid File), List<Play>> _plays = new(TimeSpan.FromHours(12), 1000);

    // The play session id a device last told of a file it plays, and the first one of that play, which a seek in a converted
    // file gives a new one. For a play whose start came before the server did.
    private readonly ExpiringCache<(Guid User, string Device, Guid File), (string First, string Last)> _ids = new(TimeSpan.FromHours(12), 1000);

    private readonly object _lock = new();

    private enum State
    {
        Asked,
        Started,
        Left,
        Heard
    }

    /// <summary>
    /// The server was asked to start the file at this place on the device. <paramref name="copy"/>: what Jellyfin has of it
    /// now, for a file DogEar has no place for, put back when nothing is heard. <paramref name="fromStart"/>: for a "Play
    /// from beginning". <paramref name="picked"/>: for a file picked in a list, which a page tells of only as it plays it. When
    /// the file has just started there, it is that play's, and nothing waits for another.
    /// </summary>
    /// <returns>That play's id, and when it started; null: a start is to come.</returns>
    public (string Id, DateTime Since)? Asked(Guid user, string? device, Guid file, long ticks, bool fromStart, WatchState.Entry? copy, bool picked = false)
    {
        var key = KeyOf(user, device, file);
        lock (_lock)
        {
            var plays = PlaysOf(key);
            if (picked && plays.LastOrDefault() is { State: State.Started or State.Heard } its && Same(its.Ticks, ticks) && DateTime.UtcNow - its.Made < LateAsk)
            {
                return (its.Id, its.Made);
            }

            // Jellyfin dates a file as it starts (SessionManager.cs v12.4 lines 852-855): while nothing was heard since the
            // play before was asked for, what it had then is what it has.
            var before = plays.LastOrDefault() is { State: not State.Heard, Before: { } known } ? known : copy;
            Add(plays, new Play(State.Asked, string.Empty, ticks, DateTime.UtcNow, before) { FromStart = fromStart });
            return null;
        }
    }

    /// <summary>The device wasn't told to start the file there after all.</summary>
    public void NotSent(Guid user, string? device, Guid file, long ticks)
    {
        var key = KeyOf(user, device, file);
        lock (_lock)
        {
            if (_plays.TryGet(key, out var plays) && plays.FindLast(p => p.State == State.Asked && Same(p.Ticks, ticks)) is { } asked)
            {
                plays.Remove(asked);
            }
        }
    }

    /// <summary>A play of the file starts.</summary>
    public Start Started(Guid user, string? device, Guid file, string? playId, long ticks, DateTime now)
    {
        var key = KeyOf(user, device, file);
        lock (_lock)
        {
            _ids.TryGet(key, out var earlier);
            NoteId(key, playId);
            var plays = PlaysOf(key);
            // Left already, its start still to come. Not once it was asked for again since, in an app that can give that play
            // the same id (LateHandled).
            if (!string.IsNullOrEmpty(playId) && plays.FindLast(p => p.StartDue && p.Id == playId && Same(p.Ticks, ticks) && now - p.At < LateStart) is { } left
                && (OnePlays(playId) || now - left.At < LateHandled || !plays.Exists(p => p.State == State.Asked && Same(p.Ticks, ticks) && p.At > left.Over)))
            {
                left.StartDue = false;
                return new Start { Left = true, Before = left.Before };
            }

            // It is the first one asked for there, and any before that won't come: a chapter tapped as the first one loads is
            // asked for before that one's start is told. With none asked for there, its player started it elsewhere in the file.
            var waiting = plays.FindAll(p => p.State == State.Asked);
            var asks = waiting.FindAll(p => Same(p.Ticks, ticks)) is { Count: > 0 } there ? there : waiting.TakeLast(1).ToList();
            var its = asks.FirstOrDefault();
            foreach (var asked in waiting)
            {
                plays.Remove(asked);
                if (asked == its)
                {
                    break;
                }
            }

            // A "Play from beginning" there can be a later one, the first one's answer dropped by the page.
            var fromStart = asks.Exists(p => p.FromStart);
            Add(plays, new Play(State.Started, playId ?? string.Empty, ticks, now, its?.Before) { Earlier = earlier.Last });
            return new Start { AskedAt = asks.LastOrDefault()?.At, FromStart = fromStart };
        }
    }

    /// <summary>
    /// What a report tells of its play. Nobody has heard it yet at the place it was asked for with no start seen, or left;
    /// or at its start's, for as long as its file can be loading: not once it says it plays there, under its start's id.
    /// </summary>
    public Told Reported(Guid user, string? device, Guid file, string? playId, long ticks, bool paused, DateTime now)
    {
        var key = KeyOf(user, device, file);
        lock (_lock)
        {
            NoteId(key, playId);
            return _plays.TryGet(key, out var plays) && Find(plays, playId, ticks, now) is { } play
                ? Tell(play, playId, ticks, now, plays: !paused, ends: false) : default;
        }
    }

    /// <summary>
    /// What a Stop tells of the play it ends: nobody heard it when it is still where it was asked for or, for as long as its
    /// file can be loading, started. <paramref name="ticks"/>: null for a failure told with no place.
    /// </summary>
    public Told Stopped(Guid user, string? device, Guid file, string? playId, long? ticks, DateTime now)
    {
        var key = KeyOf(user, device, file);
        lock (_lock)
        {
            if (!_plays.TryGet(key, out var plays) || Find(plays, playId, ticks, now) is not { } play)
            {
                return default;
            }

            play.Over = DateTime.UtcNow;
            var told = Tell(play, playId, ticks, now, plays: false, ends: true);
            if (!told.Unheard)
            {
                return told;
            }

            var neverStarted = play.State == State.Asked;
            if (neverStarted)
            {
                play.Id = playId ?? string.Empty;
                play.Add(playId);
                play.StartDue = true;
            }

            play.State = State.Left;
            play.At = now;
            var later = plays.Skip(plays.IndexOf(play) + 1).ToList();
            return told with
            {
                NeverStarted = neverStarted && !later.Exists(p => p.State == State.Asked),
                NotFromStart = neverStarted && play.FromStart && !later.Exists(p => p.FromStart),
                PlayId = play.Id
            };
        }
    }

    /// <summary>
    /// The name of what plays the file on this device, as far as it told, in this <paramref name="page"/> of it, when given: a
    /// play DogEar's player started names its page (<see cref="PlaybackMonitor.PageOf"/>), and any other can be of any. A
    /// play's name is the first play session id it had: see <see cref="GoesUnder"/>. Null: none known.
    /// </summary>
    public string? PlayingAs(Guid user, string? device, Guid file, string? page = null)
    {
        var key = KeyOf(user, device, file);
        lock (_lock)
        {
            var started = _plays.TryGet(key, out var plays) ? plays.FindAll(p => p.State != State.Asked) : [];
            var its = page is null ? started.LastOrDefault()
                : started.FindLast(p => p.Page == page && p.Over is null) ?? started.FindLast(p => (p.Page ?? page) == page);

            // None known: its start came before the server did, and only its reports tell its id.
            return its is not null ? its.Name
                : _ids.TryGet(key, out var told) && (page is null || (PlaybackMonitor.PageOf(told.First) ?? page) == page) && PlayOf(started, told.Last) is null ? told.First : null;
        }
    }

    /// <summary>
    /// Whether what has this play session id can be the play of this name (<see cref="PlayingAs"/>): it is an id of that play,
    /// or one told first since it started that no play started with. With the file open in two tabs, nothing tells which of
    /// them a new one is of, and <see cref="GoesOnAs"/> takes the play started last: what a tab tells since is heard as ever.
    /// </summary>
    public bool GoesUnder(Guid user, string? device, Guid file, string name, string? playId)
    {
        if (playId == name)
        {
            return true;
        }

        var key = KeyOf(user, device, file);
        lock (_lock)
        {
            if (_plays.TryGet(key, out var plays) && plays.FindLastIndex(p => p.Name == name) is >= 0 and var its)
            {
                var at = PlayOf(plays, playId) is { } play ? plays.IndexOf(play) : -1;
                return at == its || (at > its && plays[at].Id != playId);
            }

            return _ids.TryGet(key, out var told) && told.Last == playId && told.First == name;
        }
    }

    /// <summary>
    /// A report has this play session id, or a Stop: the device's latest play of the file can go on under it, once a seek or a
    /// failed load had it converted anew (playbackmanager.js v12.4 lines 1672, 3512-3529), and it is that play's from then on.
    /// A play heard already can move in its file under a new one, and one not heard yet only once the report can't be the
    /// play's before (<see cref="MovedIn"/>): asked again for the next with it. Asked before <see cref="Reported"/> and
    /// <see cref="Stopped"/>. <paramref name="isNew"/>: the device hadn't told the id before, and a report does now. An id it
    /// had is another play's. So can be one only a Stop (<paramref name="stops"/>) tells again: the play's before, while
    /// that is still to stop, as a converted one told of lately is.
    /// </summary>
    public void GoesOnAs(Guid user, string? device, Guid file, string playId, long ticks, bool isNew, bool stops, DateTime now)
    {
        var key = KeyOf(user, device, file);
        lock (_lock)
        {
            if (!_plays.TryGet(key, out var plays) || plays.FindLast(p => p.State != State.Asked) is not { } play)
            {
                if (isNew && !OnePlays(playId) && _ids.TryGet(key, out var told))
                {
                    _ids.Set(key, (told.First, playId));
                }

                return;
            }

            if (PlayOf(plays, playId) is { } known)
            {
                known.LastTold = now;
                return;
            }

            if (OnePlays(playId) || !(isNew || playId == play.NotYet))
            {
                return;
            }

            // A converted file's Stop comes late, once its conversion has ended: it can be the play's before.
            var late = stops && plays.FindLast(p => p != play && p.State != State.Asked) is { Over: null, Ids: [.., var last] } before
                && !OnePlays(last) && now - before.LastTold < PlaybackMonitor.UnheardAfter;
            if (late || (play.State != State.Heard && !Same(play.Ticks, ticks) && MovedIn(plays, playId, now) is null))
            {
                play.NotYet = playId;
                return;
            }

            play.Add(playId);
            play.NotYet = null;
        }
    }

    /// <summary>Whether a play of the file started on this device, by its id as kept (<see cref="KeptId"/>), since then, by the server's own clock.</summary>
    public bool StartedSince(Guid user, string keptDevice, Guid file, DateTime at)
    {
        lock (_lock)
        {
            return _plays.TryGet((user, keptDevice, file), out var plays) && plays.Exists(p => p.State != State.Asked && p.Made >= at);
        }
    }

    // The device's latest play of the file, for a report at another place under an id that can be a seek's in it: it was heard.
    // Not under the id the device told before that play, nor moments after its start: a report of the play before can come
    // late, under an id only a seek gave that. The next one tells, 10 s on.
    private static Play? MovedIn(List<Play> plays, string? playId, DateTime now) =>
        plays.FindLast(p => p.State != State.Asked) is { State: State.Started or State.Heard } latest
        && latest.Converts(playId) && playId != latest.Earlier && now - latest.At >= LateHandled ? latest : null;

    // What a report or a Stop at this place tells of the play. Started, and still there, it can be one that didn't load.
    // Moved from there it is heard for good, and so it is when a report says it plays or a Stop ends it, and it isn't
    // unheard.
    private static Told Tell(Play play, string? playId, long? ticks, DateTime now, bool plays, bool ends)
    {
        var same = Same(play.Ticks, ticks);
        var loading = ticks is null || play.Converts(playId) ? play.CanConvert(now) : !plays && now - play.At < LoadTime;
        if (play.State != State.Heard && same && (play.State != State.Started || loading))
        {
            return new Told { Unheard = true, Before = play.Before };
        }

        if (ends || plays || !same)
        {
            play.State = State.Heard;
        }

        return new Told { PlayId = play.Id };
    }

    // The play that has, or had, this id (GoesOnAs).
    private static Play? PlayOf(List<Play> plays, string? playId) => string.IsNullOrEmpty(playId) ? null : plays.FindLast(p => p.Ids.Contains(playId));

    // An id DogEar's player makes is one play's for good: no other play's, nor a conversion's.
    private static bool OnePlays(string? playId) => PlaybackMonitor.PageOf(playId) is not null;

    // The play a report or a Stop is of: by an id of its, or for a failure with neither an id nor a place, the one going on; else
    // one started at that place, with an id of its own, whose file can be being converted; else one asked for there, not
    // started yet; else the file's latest here, as some apps send no id. Not when both have one and it is told at another
    // place: it can be the late Stop of the play before, with the id a seek in a conversion gave that (playbackmanager.js
    // v12.4 line 1672).
    private static Play? Find(List<Play> plays, string? playId, long? ticks, DateTime now) =>
        (!string.IsNullOrEmpty(playId) ? PlayOf(plays, playId)
            : ticks is null ? plays.FindLast(p => p.State is State.Started or State.Heard && p.Over is null)
            : null)
        ?? plays.FindLast(p => p.State == State.Started && p.Converts(playId) && Same(p.Ticks, ticks) && p.CanConvert(now))
        ?? plays.Find(p => p.State == State.Asked && Same(p.Ticks, ticks))
        ?? (plays.FindLast(p => p.State != State.Asked) is { } latest && (latest.Id.Length == 0 || string.IsNullOrEmpty(playId) || (latest.Converts(playId) && Same(latest.Ticks, ticks))) ? latest : null);

    /// <summary>Whether two places in a file are one, as a player starts it, or the second isn't told.</summary>
    public static bool Same(long a, long? b) => b is not { } told || Math.Abs(a - told) < SamePlaceTicks;

    private static void Add(List<Play> plays, Play play)
    {
        if (plays.Count == Kept)
        {
            plays.RemoveAt(0);
        }

        plays.Add(play);
    }

    // Made before the lock is taken: a very long device id takes a while to hash.
    private static (Guid User, string Device, Guid File) KeyOf(Guid user, string? device, Guid file) => (user, KeptId.Of(device ?? string.Empty), file);

    private void NoteId((Guid User, string Device, Guid File) key, string? playId)
    {
        if (!string.IsNullOrEmpty(playId) && !(_ids.TryGet(key, out var known) && known.Last == playId))
        {
            _ids.Set(key, (playId, playId));
        }
    }

    private List<Play> PlaysOf((Guid User, string Device, Guid File) key)
    {
        var plays = _plays.TryGet(key, out var known) ? known : [];
        _plays.Set(key, plays); // and keeps them 12 h on
        return plays;
    }

    /// <summary>What a start tells of its play.</summary>
    public readonly record struct Start
    {
        /// <summary>Gets a value indicating whether it was left already, its Stop having come first: nothing plays.</summary>
        public bool Left { get; init; }

        /// <summary>Gets what Jellyfin had of the file before a play that was left, as far as is known.</summary>
        public WatchState.Entry? Before { get; init; }

        /// <summary>
        /// Gets when the server was asked for it, last; null: it wasn't.
        /// </summary>
        public DateTime? AskedAt { get; init; }

        /// <summary>Gets a value indicating whether it was asked for as a "Play from beginning".</summary>
        public bool FromStart { get; init; }
    }

    /// <summary>What a report or a Stop tells of its play.</summary>
    public readonly record struct Told
    {
        /// <summary>Gets a value indicating whether nobody has heard anything of it: it isn't the place.</summary>
        public bool Unheard { get; init; }

        /// <summary>Gets what Jellyfin had of the file before such a play, as far as is known.</summary>
        public WatchState.Entry? Before { get; init; }

        /// <summary>Gets a value indicating whether a Stop's play never started, with none asked for later that waits for the file.</summary>
        public bool NeverStarted { get; init; }

        /// <summary>Gets a value indicating whether that play was a "Play from beginning", with no other asked for later.</summary>
        public bool NotFromStart { get; init; }

        /// <summary>Gets a value indicating whether it is of a play known here, and the place it tells is the listener's.</summary>
        public bool Counts => !Unheard && PlayId is not null;

        /// <summary>Gets, with a Stop or a place that counts, the play session id the play started with, or, never started, was stopped with; "": none known.</summary>
        public string? PlayId { get; init; }
    }

    // At: when it was asked for or, once it started or was left, that. Id: its play session id, "" when it has none or none is known.
    private sealed class Play(State state, string id, long ticks, DateTime at, WatchState.Entry? before)
    {
        public State State { get; set; } = state;

        public string Id { get; set; } = id;

        // Every id it was told to go on under (GoesOnAs), its start's first; and one that may be its, too soon to tell.
        public List<string> Ids { get; } = id.Length > 0 ? [id] : [];

        public string? NotYet { get; set; }

        public string? Name => Ids.FirstOrDefault();

        // The page that plays it, when its start's id names one: a conversion of it has an id that doesn't.
        public string? Page => PlaybackMonitor.PageOf(Id);

        public long Ticks { get; } = ticks;

        public DateTime At { get; set; } = at;

        // When a report last had an id known to be its, or it started.
        public DateTime LastTold { get; set; } = at;

        public WatchState.Entry? Before { get; } = before;

        public void Add(string? playId)
        {
            if (string.IsNullOrEmpty(playId))
            {
                return;
            }

            if (Ids.Count == KeptIds)
            {
                Ids.RemoveAt(1); // not its name
            }

            Ids.Add(playId);
        }

        // By the server's own clock, as the store dates places: when it was asked for or started, and stopped.
        public DateTime Made { get; } = DateTime.UtcNow;

        public DateTime? Over { get; set; }

        // Asked for as a "Play from beginning": what a start of it does is told by Start.FromStart.
        public bool FromStart { get; init; }

        // Whether an id can be of a conversion of it: not its start's, both known, nor DogEar's own.
        public bool Converts(string? playId) => Id.Length > 0 && !string.IsNullOrEmpty(playId) && playId != Id && !OnePlays(playId);

        // The play session id the device told of the file before this play started: a late report of that play has it.
        public string? Earlier { get; init; }

        // Whether it was left before its start was told, which is still to come. One start: a second under its id, from an app
        // that gives all its plays one, is a new play's.
        public bool StartDue { get; set; }

        // Whether a conversion of it can still be about to begin (ConversionTime).
        public bool CanConvert(DateTime now) => now - At < ConversionTime || OnePlays(Id);
    }
}
