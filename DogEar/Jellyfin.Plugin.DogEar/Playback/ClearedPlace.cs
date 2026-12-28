using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// A listener's place in a book as it was before a "Play from beginning" cleared it <paramref name="At"/>, as the play of
/// <paramref name="File"/> with this id started: DogEar's places in the book's files, and Jellyfin's own copies of them
/// (null: one that couldn't be read). <paramref name="Marks"/>: of the files marked finished moments before. <paramref name="Slip"/>: the Mark played just before it, if any, that a Mark
/// unplayed would have taken back.
/// </summary>
public sealed record ClearedPlace(Guid File, string PlayId, DateTime At, IReadOnlyList<KeptPlace> Places, Dictionary<Guid, FinishMark> Marks, ListeningLog.HandMark? Slip);

/// <summary>A place in a file as it was, or, with none, what had cleared it, if anything had (<see cref="ProgressStore.Keep"/>), and Jellyfin's copy.</summary>
public sealed record KeptPlace(Guid Item, TrackedPosition? Place, PlaceChange? Cleared, WatchState.Entry? Copy = null);
