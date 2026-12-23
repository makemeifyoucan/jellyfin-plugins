using System;
using System.Collections.Generic;
using System.Threading.Tasks;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// late-stop's order of each sign-in's Starts and Stops (<see cref="LateStopFilter"/>, which says what the order is
/// for and how long a request waits): who arrived when, who has which place, which turn a request waits for, and the
/// Stops whose transcode is still being ended. It waits for nothing itself and calls nothing of Jellyfin's.
/// </summary>
internal sealed class LateStopOrder
{
    private readonly object _lock = new();

    // Each sign-in with a Start or a Stop in flight, or a Stop's transcode still being ended that no Start has
    // counted. A sign-in's Turns is changed under _lock too.
    private readonly Dictionary<string, Turns> _turns = new(StringComparer.OrdinalIgnoreCase); // under _lock

    // The request has arrived: its sign-in's order, and when the request that arrived before it has its place.
    public (Turns Turns, Task ArrivedBefore) Arrive(string key, Task placed)
    {
        lock (_lock)
        {
            if (!_turns.TryGetValue(key, out var turns))
            {
                _turns[key] = turns = new Turns();
            }

            turns.Requests++;
            var arrivedBefore = turns.Placed;
            turns.Placed = placed;
            return (turns, arrivedBefore);
        }
    }

    // The request's place in its sign-in's order, and the turn to wait for (null: none). It is ordered, and waits for
    // the turn before it, when it is a transcoded Stop or an ordered request ahead of it isn't handled yet (so none
    // takes a place ahead of one that still waits; each still goes on at its own limit). Any other request waits for
    // nothing, as without the fix, but a transcoded Stop behind it still waits for it: its turn ends only when it and
    // the turns before it have.
    public (Task? Before, long Place) TakePlace(Turns turns, Task mine, bool transcoded)
    {
        lock (_lock)
        {
            var before = turns.Last;
            var ordered = transcoded || turns.Ordered > 0;
            if (ordered)
            {
                turns.Ordered++;
            }

            turns.Last = ordered || before.IsCompleted ? mine : Task.WhenAll(before, mine);
            return (ordered ? before : null, turns.Next++);
        }
    }

    // The Stop's transcode is still being ended: kept for the next Start to count.
    public void Keep(Turns turns, EndedStop ended)
    {
        lock (_lock)
        {
            (turns.Stops ??= new List<EndedStop>()).Add(ended);
        }
    }

    // Jellyfin has handled an ordered request.
    public void Handled(Turns turns)
    {
        lock (_lock)
        {
            turns.Ordered--;
        }
    }

    // Stepped in, at a Start's turn: each Stop ahead of it that Jellyfin has handled and whose files are still there
    // (Jellyfin would have handled that Stop after the Start). Each is counted once, by the first Start behind it. A
    // Stop the Start didn't wait out isn't: it clears the Start when it is handled at last.
    public int TakeStopsAhead(Turns turns, long place)
    {
        lock (_lock)
        {
            return turns.Stops?.RemoveAll(s => s.Place < place && s.Handled && !s.Ending.IsCompleted) ?? 0;
        }
    }

    // The request is done: its Stop is no longer kept, and neither is its sign-in's order once nothing is left of it.
    public void Leave(string key, Turns turns, EndedStop? ended)
    {
        lock (_lock)
        {
            if (ended is not null)
            {
                turns.Stops?.Remove(ended);
            }

            // Not by its last turn's end: a turn that waited for nothing ends a moment after its request has.
            if (--turns.Requests == 0)
            {
                _turns.Remove(key);
            }
        }
    }

    // A sign-in's order. Last: the turn of its latest Start or Stop, done once Jellyfin has handled it.
    public sealed class Turns
    {
        public Task Last { get; set; } = Task.CompletedTask;

        // Done once its latest Start or Stop to arrive has its place.
        public Task Placed { get; set; } = Task.CompletedTask;

        // The place its next Start or Stop takes.
        public long Next { get; set; }

        // Its Starts and Stops that aren't done: a Stop is done once its transcode's files are gone.
        public int Requests { get; set; }

        // Its ordered requests that Jellyfin hasn't handled yet: while there is one, its requests wait their turn.
        public int Ordered { get; set; }

        // Its Stops whose transcode the fix is still ending, and that no Start has counted.
        public List<EndedStop>? Stops { get; set; }
    }

    // A Stop whose transcode the fix ends. Place: its place in its sign-in's order. Ending: done when the files are
    // gone. Handled: Jellyfin has handled it.
    public sealed class EndedStop(long place, Task ending)
    {
        public volatile bool Handled;

        public long Place { get; } = place;

        public Task Ending { get; } = ending;
    }
}
