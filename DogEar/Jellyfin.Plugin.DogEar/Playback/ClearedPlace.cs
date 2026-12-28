using System;
using System.Collections.Generic;
using System.Linq;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// A listener's place in a book as it was before a "Play from beginning" cleared it <paramref name="At"/>: DogEar's places in
/// its files, and Jellyfin's own copies of them, in the files' order (null: one that couldn't be read).
/// </summary>
public sealed record ClearedPlace(IReadOnlyList<KeptPlace> Places, IReadOnlyList<WatchState.Entry?> Copies, DateTime At)
{
    /// <summary>What to put back when an earlier "Play from beginning" had cleared the book: what that one did, if there was no place since.</summary>
    public ClearedPlace Over(ClearedPlace? earlier) =>
        earlier is null || Places.Any(p => p.Place is not null) || Copies.Any(c => c is { Played: true } or { PositionTicks: > 0 })
            ? this
            : earlier with { At = At };
}

/// <summary>A place in a file as it was, or, with none, what had cleared it, if anything had (<see cref="ProgressStore.Keep"/>).</summary>
public sealed record KeptPlace(Guid Item, TrackedPosition? Place, PlaceChange? Cleared);
