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
/// The start of a play that was left can come after its Stop (seen live), and a report after both: by its play session id
/// the play stays unheard, for as long as it tells no other place.
/// </summary>
public sealed class UnheardPlays
{
    /// <summary>
    /// How long after its start a play that hasn't moved can be one that didn't load. Under the 10 s jellyfin-web reports
    /// by (playbackmanager.js v12.4 lines 3343-3351): a chapter that loaded, and is left paused at its first second, is
    /// the place from its next report on.
    /// </summary>
    public static readonly TimeSpan LoadTime = TimeSpan.FromSeconds(9);

    // How many plays of a file are kept for a device: its tabs' and those asked for one after another.
    private const int Kept = 8;

    // Places closer than this are one: a player starts a few thousandths off the place it was given.
    private static readonly long SamePlaceTicks = TimeSpan.TicksPerSecond / 10;

    // A file's plays on a device, in the order they were asked for or started. Kept long: one that never starts counts only
    // for a Stop or a report at that very place.
    private readonly ExpiringCache<(Guid User, string Device, Guid File), List<Play>> _plays = new(TimeSpan.FromHours(12), 1000);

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
    /// from beginning".
    /// </summary>
    public void Asked(Guid user, string? device, Guid file, long ticks, bool fromStart, JellyfinCopy? copy)
    {
        lock (_lock)
        {
            var plays = PlaysOf(user, device, file);

            // Jellyfin dates a file as it starts (SessionManager.cs v12.4 lines 852-855): while nothing was heard since the
            // play before was asked for, what it had then is what it has.
            var before = plays.LastOrDefault() is { State: not State.Heard, Before: { } known } ? known : copy;
            Add(plays, new Play(State.Asked, string.Empty, ticks, DateTime.UtcNow, before) { FromStart = fromStart });
        }
    }

    /// <summary>A play of the file starts.</summary>
    public Start Started(Guid user, string? device, Guid file, string? playId, long ticks, DateTime now)
    {
        lock (_lock)
        {
            var plays = PlaysOf(user, device, file);
            if (!string.IsNullOrEmpty(playId) && plays.FindLast(p => p.State == State.Left && p.Id == playId && Same(p.Ticks, ticks)) is { } left)
            {
                return new Start { Left = true, Before = left.Before };
            }

            // It is the first one asked for there, and any before that won't come: a chapter tapped as the first one loads is
            // asked for before that one's start is told. With none asked for there, its player started it elsewhere in the file.
            var waiting = plays.Where(p => p.State == State.Asked).ToList();
            var first = waiting.FindIndex(p => Same(p.Ticks, ticks));
            var its = first < 0 ? waiting.LastOrDefault() : waiting[first];
            plays.RemoveAll((first < 0 ? waiting : waiting.Take(first + 1).ToList()).Contains);
            Add(plays, new Play(State.Started, playId ?? string.Empty, ticks, now, its?.Before) { FromStart = its?.FromStart == true });
            return new Start { AskedAt = waiting.FindLast(p => first < 0 || Same(p.Ticks, ticks))?.At };
        }
    }

    /// <summary>
    /// What a report tells of its play. Nobody has heard it yet at the place it was asked for with no start seen, or left;
    /// or, paused, at its start's, as jellyfin-web tells of a file that doesn't load.
    /// </summary>
    public Told Reported(Guid user, string? device, Guid file, string? playId, long ticks, bool paused, DateTime now)
    {
        lock (_lock)
        {
            return Find(PlaysOf(user, device, file), playId, ticks) is { } play
                ? Tell(play, Same(play.Ticks, ticks) && (play.State != State.Started || (paused && now - play.At < LoadTime)), moved: !Same(play.Ticks, ticks))
                : default;
        }
    }

    /// <summary>What a Stop tells of the play it ends: nobody heard it when it is still where it was asked for or, for <see cref="LoadTime"/>, started.</summary>
    public Told Stopped(Guid user, string? device, Guid file, string? playId, long ticks, DateTime now)
    {
        lock (_lock)
        {
            var plays = PlaysOf(user, device, file);
            if (Find(plays, playId, ticks) is not { } play)
            {
                return default;
            }

            var unheard = Same(play.Ticks, ticks) && (play.State != State.Started || now - play.At < LoadTime);
            var told = Tell(play, unheard, moved: !unheard);
            if (!told.Unheard)
            {
                return told;
            }

            var waiting = plays.Where(p => p.State == State.Asked && p != play).ToList();
            told = told with { NeverStarted = play.State == State.Asked && waiting.Count == 0, NotFromStart = play.FromStart && !waiting.Any(p => p.FromStart) };
            if (play.State == State.Asked)
            {
                play.Id = playId ?? string.Empty;
            }

            play.State = State.Left;
            return told;
        }
    }

    // One heard before stays so. moved: it is heard for good, not only as this report tells.
    private static Told Tell(Play play, bool unheard, bool moved)
    {
        if (play.State == State.Heard)
        {
            return default;
        }

        if (unheard)
        {
            return new Told { Unheard = true, Before = play.Before };
        }

        var fromStart = play.FromStart;
        play.FromStart = false;
        play.State = moved ? State.Heard : play.State;
        return new Told { FromStart = fromStart };
    }

    // The play a report or a Stop is of: by its id; else one asked for at that place, not started yet; else the file's
    // latest here, as a conversion takes a new id at a seek, and when a file didn't load as it is (playbackmanager.js v12.4
    // line 1672, seen live), and some apps send none.
    private static Play? Find(List<Play> plays, string? playId, long ticks) =>
        (string.IsNullOrEmpty(playId) ? null : plays.FindLast(p => p.Id == playId))
        ?? plays.Find(p => p.State == State.Asked && Same(p.Ticks, ticks))
        ?? plays.FindLast(p => p.State != State.Asked);

    private static bool Same(long a, long b) => Math.Abs(a - b) < SamePlaceTicks;

    private static void Add(List<Play> plays, Play play)
    {
        if (plays.Count == Kept)
        {
            plays.RemoveAt(0);
        }

        plays.Add(play);
    }

    private List<Play> PlaysOf(Guid user, string? device, Guid file)
    {
        var key = (user, KeptId.Of(device ?? string.Empty), file);
        var plays = _plays.TryGet(key, out var known) ? known : [];
        _plays.Set(key, plays); // and keeps them 12 h on
        return plays;
    }

    /// <summary>What Jellyfin itself has of a user's place in a file.</summary>
    public sealed record JellyfinCopy(bool Played, long Ticks, DateTime? LastPlayed);

    /// <summary>What a start tells of its play.</summary>
    public readonly record struct Start
    {
        /// <summary>Gets a value indicating whether it was left already, its Stop having come first: nothing plays.</summary>
        public bool Left { get; init; }

        /// <summary>Gets what Jellyfin had of the file before a play that was left, as far as is known.</summary>
        public JellyfinCopy? Before { get; init; }

        /// <summary>
        /// Gets when the server was asked for it, last; null: it wasn't. A "Play from beginning" asked for waits to be heard
        /// (<see cref="Told.FromStart"/>).
        /// </summary>
        public DateTime? AskedAt { get; init; }
    }

    /// <summary>What a report or a Stop tells of its play.</summary>
    public readonly record struct Told
    {
        /// <summary>Gets a value indicating whether nobody has heard anything of it: it isn't the place.</summary>
        public bool Unheard { get; init; }

        /// <summary>Gets what Jellyfin had of the file before such a play, as far as is known.</summary>
        public JellyfinCopy? Before { get; init; }

        /// <summary>Gets a value indicating whether it is a "Play from beginning", heard now for the first time.</summary>
        public bool FromStart { get; init; }

        /// <summary>Gets a value indicating whether a Stop's play never started, with none asked for later that waits for the file.</summary>
        public bool NeverStarted { get; init; }

        /// <summary>Gets a value indicating whether a Stop's play was a "Play from beginning" nobody heard, with none asked for later.</summary>
        public bool NotFromStart { get; init; }
    }

    // At: when it was asked for or, once it started, that. Id: its play session id, "" when it has none or none is known.
    private sealed class Play(State state, string id, long ticks, DateTime at, JellyfinCopy? before)
    {
        public State State { get; set; } = state;

        public string Id { get; set; } = id;

        public long Ticks { get; } = ticks;

        public DateTime At { get; } = at;

        public JellyfinCopy? Before { get; } = before;

        public bool FromStart { get; set; }
    }
}
