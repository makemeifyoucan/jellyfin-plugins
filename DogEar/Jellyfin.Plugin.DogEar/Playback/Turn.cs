using System;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// A start's place among its device's start and stop requests (DeviceTurns): the device's key, and its number; and the
/// item it moved from, when it is a move within the queue the device's start before it played from (else null).
/// </summary>
public sealed record Turn(string Key, long Number, Guid? MovedFrom = null);
