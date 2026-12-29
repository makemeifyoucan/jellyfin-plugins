using System;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>A place in a file as it was, or, with none, what had cleared it, if anything had (<see cref="ProgressStore.Keep"/>), and Jellyfin's copy.</summary>
public sealed record KeptPlace(Guid Item, TrackedPosition? Place, PlaceChange? Cleared, WatchState.Entry? Copy = null);
