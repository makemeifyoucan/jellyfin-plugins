namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// A start's place among its device's start and stop requests (DeviceTurns): the device's key, and its number; and what it
/// says of its queue (null: nothing, or not known).
/// </summary>
public sealed record Turn(string Key, long Number, QueuedPlay? Play = null);
