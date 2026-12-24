using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using Jellyfin.Extensions.Json;
using MediaBrowser.Model.Session;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// What a start's body says of its queue: the item it plays, that item's entry in the queue, and the queue.
/// jellyfin-web sends all three with every start (playbackmanager.js v12.4 lines 79-129, 2224, 3390). It names a queue's
/// entries once, as the queue is made (playqueuemanager.js v12.4 lines 3-9), so a move within the queue keeps their
/// names, and a new play has new ones until the page is loaded again.
/// </summary>
public sealed record QueuedPlay(Guid ItemId, string? PlaylistItemId, IReadOnlyList<QueueItem>? NowPlayingQueue)
{
    // As Jellyfin reads the body: names in any case, ids with or without dashes.
    private static readonly JsonSerializerOptions Json = new(JsonDefaults.Options) { PropertyNameCaseInsensitive = true };

    /// <summary>The queue in a start's body; null when it can't be read. Pure, for tests.</summary>
    public static QueuedPlay? OfBody(ReadOnlySpan<byte> json)
    {
        try
        {
            return JsonSerializer.Deserialize<QueuedPlay>(json, Json);
        }
        catch (Exception ex) when (ex is JsonException or FormatException) // an id that isn't one is a FormatException
        {
            return null;
        }
    }

    /// <summary>Whether that play's entry is in this one's queue, naming the same item.</summary>
    public bool Holds(QueuedPlay play) =>
        !string.IsNullOrEmpty(play.PlaylistItemId) && NowPlayingQueue is { } queue
        && queue.Any(q => q is not null && q.Id == play.ItemId && q.PlaylistItemId == play.PlaylistItemId);
}
