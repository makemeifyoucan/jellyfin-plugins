using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using Jellyfin.Extensions.Json;
using MediaBrowser.Model.Session;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// What a start's or a stop's body says: the item it plays, that item's entry in the queue, and the queue. jellyfin-web
/// sends all three (playbackmanager.js v12.4 lines 79-129, 2224, 3390). It names a queue's entries once, as the queue is
/// made (playqueuemanager.js v12.4 lines 3-9), so a move within the queue keeps their names (a new play can have the same
/// ones: DeviceTurns.Moved).
/// </summary>
public sealed record QueuedPlay(Guid ItemId, string? PlaylistItemId, IReadOnlyList<QueueItem>? NowPlayingQueue)
{
    // As Jellyfin reads the body: names in any case, ids with or without dashes.
    private static readonly JsonSerializerOptions Json = new(JsonDefaults.Options) { PropertyNameCaseInsensitive = true };

    /// <summary>Gets the item; null for an empty id, which Jellyfin takes for no item (SessionManager.cs 12.4 line 1086), yet still clears the play.</summary>
    public Guid? Item => ItemId == Guid.Empty ? null : ItemId;

    /// <summary>Gets the item's own entry in the queue; null when the client names none.</summary>
    public QueueItem? Entry => string.IsNullOrEmpty(PlaylistItemId) ? null : new QueueItem { Id = ItemId, PlaylistItemId = PlaylistItemId };

    /// <summary>The same, its queue cut down to one entry, the first, of each of those items: no longer than they are many.</summary>
    public QueuedPlay OneOfEach(IReadOnlySet<Guid> items) =>
        this with { NowPlayingQueue = NowPlayingQueue?.Where(entry => entry is not null && items.Contains(entry.Id)).DistinctBy(entry => entry.Id).ToArray() };

    /// <summary>What the body says, its entries' names as kept (KeptId); null when it can't be read. Pure, for tests.</summary>
    public static QueuedPlay? OfBody(ReadOnlySpan<byte> json)
    {
        try
        {
            if (JsonSerializer.Deserialize<QueuedPlay>(json, Json) is not { } play)
            {
                return null;
            }

            foreach (var entry in play.NowPlayingQueue ?? [])
            {
                if (entry is not null)
                {
                    entry.PlaylistItemId = KeptId.Of(entry.PlaylistItemId);
                }
            }

            return play with { PlaylistItemId = KeptId.Of(play.PlaylistItemId) };
        }
        catch (Exception ex) when (ex is JsonException or FormatException) // an id that isn't one is a FormatException
        {
            return null;
        }
    }
}
