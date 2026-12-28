using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Storage;
using MediaBrowser.Model.Session;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// Numbers the start and stop requests each device sends, and its app's openings, as they reach Jellyfin, so that
/// auto-resume's waiting seek or jump goes only if no newer start, and no stop of its own file, came from that device
/// since its own start (dogear-bug-autoresume-wait-rewrite). Not the events: Jellyfin raises each on a task of its own
/// (MediaBrowser.Common/Events/EventHelper.cs 12.4 lines 46-62), so they come in either order; and not its now-playing
/// item, which a late report sets again (SessionManager.cs 12.4 line 430) and a transcoded play's Stop clears only once
/// its transcode has ended (PlaystateController.cs 12.4 lines 251-258, TranscodingJob.cs line 315, TranscodeManager.cs
/// lines 240-275: 1.5 s or more after it came). It also tells whether a start is a move within the queue its device was
/// playing from (Moved).
/// </summary>
/// <remarks>
/// A device is Jellyfin's session key: client, device id and user (SessionManager.cs 12.4 GetSessionKey, lines 478-482),
/// compared ignoring case as Jellyfin does (lines 64-65). DeviceTurnsFilter numbers the requests as they arrive, before
/// it knows whose they are; a waiting check waits (up to LookupLimit) for those numbered before it whose sender is still
/// being looked up, or, from its own device, whose stop's item is still being read (another device's slow upload can't
/// hold it back).
/// </remarks>
public sealed class DeviceTurns
{
    private readonly object _lock = new();

    // Each device's latest start, or stop whose item can't be read.
    private readonly ExpiringCache<string, long> _latest = new(TimeSpan.FromHours(12), 1000, StringComparer.OrdinalIgnoreCase);

    // Each device's latest stop of an item, by "key|item".
    private readonly ExpiringCache<string, long> _stops = new(TimeSpan.FromHours(12), 1000, StringComparer.OrdinalIgnoreCase);

    // The queue's entries each device's stops ended, by "key|item|name", for Moved. Kept as long as the next start can still
    // be a move within the queue: jellyfin-web sends the stop as it moves, then the start once the new item plays
    // (playbackmanager.js v12.4 lines 3617-3652, 2681-2768), on a slow connection much later. The names alone don't tell a
    // move from a new play: a row of a Jellyfin playlist has the same one at each play (PlaylistsController.cs v12.4 line
    // 559), and each page of a browser names its entries from the same first number (playqueuemanager.js v12.4 line 3).
    // Limits: such a row, or the same queue in another tab, played within that time counts as a move; a move that takes
    // longer doesn't, nor one whose stop is still being read as MovedAsync's wait ends. An app opened while auto-resume was
    // off isn't known: turned on again, a new play within that time counts as a move.
    private readonly ExpiringCache<string, long> _ended = new(TimeSpan.FromMinutes(1), 1000, StringComparer.OrdinalIgnoreCase);

    // Each device's latest openings of its app (its page loaded): a start after one doesn't move on from a
    // play stopped before it. More than the latest, as another tab can open after the start.
    private readonly ExpiringCache<string, long[]> _opened = new(TimeSpan.FromHours(12), 1000, StringComparer.OrdinalIgnoreCase);

    // The numbers whose lookup hasn't ended, and the sender of those whose sender is known (a stop whose body is read).
    private readonly SortedSet<long> _unknown = new();
    private readonly Dictionary<long, string> _senders = new();

    // The openings whose lookup hasn't ended: only MovedAsync waits for them.
    private readonly HashSet<long> _opening = new();

    // Each start event's number, tied to its args (StartTurnConsumer), where PlaybackMonitor reads it.
    private readonly ConditionalWeakTable<object, Turn> _ofStart = new();

    private long _sequence;

    // Completed (after the lock is left) as a lookup ends or names its sender; a new one is made for the next.
    private TaskCompletionSource _lookupEnded = new(TaskCreationOptions.RunContinuationsAsynchronously);

    /// <summary>Gets or sets how long a waiting check waits for lookups still running before it gives up.</summary>
    public static TimeSpan LookupLimit { get; set; } = TimeSpan.FromSeconds(1);

    /// <summary>Gets or sets how long after a stop a start can still be a move within the queue (_ended).</summary>
    public TimeSpan MoveLimit
    {
        get => _ended.Lifetime;
        set => _ended.Lifetime = value;
    }

    /// <summary>
    /// The key Jellyfin gives the device's session, its client's own text as kept (KeptId), in one case first: Jellyfin
    /// compares it ignoring case, and two hashes don't tell.
    /// </summary>
    public static string KeyOf(string? client, string? deviceId, Guid userId) =>
        KeptId.Of((client + deviceId).ToUpperInvariant()) + userId.ToString("N", CultureInfo.InvariantCulture);

    /// <summary>The next number, for a request whose sender is now looked up: Ended must follow.</summary>
    public long Arrived()
    {
        lock (_lock)
        {
            var number = ++_sequence;
            _unknown.Add(number);
            return number;
        }
    }

    /// <summary>The next number, for an app's opening: no check waits for its sender, as it says nothing of whether a start is its device's latest.</summary>
    public long Opening()
    {
        lock (_lock)
        {
            _opening.Add(++_sequence);
            return _sequence;
        }
    }

    /// <summary>The next number, for a start with no request numbered: stored at once as the device's latest.</summary>
    public Turn Alone(string key)
    {
        lock (_lock)
        {
            var turn = new Turn(key, ++_sequence);
            KeepLarger(_latest, key, turn.Number);
            return turn;
        }
    }

    /// <summary>Records a numbered start whose sender is known, as its device's latest.</summary>
    public void RecordStart(string key, long number)
    {
        lock (_lock)
        {
            KeepLarger(_latest, key, number);
        }
    }

    /// <summary>
    /// Whether that start is a move within its queue from one of those items: one its device stopped just before, with no
    /// opening of its app between the two, whose own entry is in the start's queue. False for a client that doesn't tell
    /// its queue. As known now: an opening still being looked up counts as its device's, so that the start goes to the
    /// listener's place.
    /// </summary>
    public bool Moved(Turn turn, Func<Guid, bool> from)
    {
        // Before the lock, which every start and stop request takes: a client's queue can be thousands long.
        var entries = turn.Play?.NowPlayingQueue?.Where(entry => entry is not null && from(entry.Id)).Select(entry => EntryKey(turn.Key, entry)).ToList();
        if (entries is not { Count: > 0 })
        {
            return false;
        }

        lock (_lock)
        {
            var openings = (_opened.TryGet(turn.Key, out var known) ? known : []).Concat(_opening);
            return entries.Any(entry => _ended.TryGet(entry, out var ended) && ended < turn.Number
                && !openings.Any(opened => opened > ended && opened < turn.Number));
        }
    }

    /// <summary><see cref="Moved"/>, once the lookups of the stops and openings numbered before that start have ended (up to LookupLimit).</summary>
    public async Task<bool> MovedAsync(Turn turn, Func<Guid, bool> from)
    {
        await LookedUpAsync(() => WaitsFor(turn.Key, 0, turn.Number - 1) || _opening.Any(opened => opened < turn.Number)).ConfigureAwait(false);
        return Moved(turn, from);
    }

    /// <summary>Records a numbered opening of the app whose sender is known.</summary>
    public void RecordOpening(string key, long number)
    {
        lock (_lock)
        {
            var had = _opened.TryGet(key, out var known) ? known : [];
            _opened.Set(key, [.. had.TakeLast(9), number]); // ten: more tabs than open within MoveLimit
        }
    }

    /// <summary>Records a numbered stop whose sender is known: of that item, or with none (it can't be read) of every item, as a start is; and its entry in the queue, when the client names it.</summary>
    public void RecordStop(string key, long number, Guid? item, QueueItem? entry = null)
    {
        lock (_lock)
        {
            if (item is { } stopped)
            {
                KeepLarger(_stops, StopKey(key, stopped), number);
                if (entry is not null)
                {
                    KeepLarger(_ended, EntryKey(key, entry), number);
                }
            }
            else
            {
                KeepLarger(_latest, key, number);
            }
        }
    }

    /// <summary>The sender of that number is known, its stop's item still being read: only its own device's checks wait for it.</summary>
    public void Known(long number, string key)
    {
        TaskCompletionSource told;
        lock (_lock)
        {
            _senders[number] = key;
            told = Renew();
        }

        told.TrySetResult();
    }

    /// <summary>The lookup of that number ended, whatever it found.</summary>
    public void Ended(long number)
    {
        TaskCompletionSource told;
        lock (_lock)
        {
            _unknown.Remove(number);
            _opening.Remove(number);
            _senders.Remove(number);
            told = Renew();
        }

        told.TrySetResult();
    }

    /// <summary>Ties a start event's args to its number.</summary>
    public void Tie(object startArgs, Turn turn) => _ofStart.AddOrUpdate(startArgs, turn);

    /// <summary>The number tied to a start event's args, if any.</summary>
    public Turn? Of(object startArgs) => _ofStart.TryGetValue(startArgs, out var turn) ? turn : null;

    /// <summary>Whether that start is still its device's latest, with no stop of the item since: then runs <paramref name="then"/>, in the same step.</summary>
    public bool IfLive(Turn turn, Guid itemId, Action? then = null)
    {
        lock (_lock)
        {
            if (!IsLive(turn, itemId))
            {
                return false;
            }

            then?.Invoke();
            return true;
        }
    }

    /// <summary>
    /// Whether that start is still its device's latest, with no stop of the item since, once the lookups of the requests
    /// numbered after it and before this call have ended (up to LookupLimit; past it, false). Requests that arrive while
    /// it waits aren't waited for.
    /// </summary>
    public async Task<bool> IsLiveAsync(Turn turn, Guid itemId)
    {
        long upTo;
        lock (_lock)
        {
            upTo = _sequence;
        }

        return await LookedUpAsync(() => WaitsFor(turn.Key, turn.Number + 1, upTo)).ConfigureAwait(false) && IfLive(turn, itemId);
    }

    // Waits while waits says so (asked under _lock, again as each lookup ends), up to LookupLimit: false past it.
    private async Task<bool> LookedUpAsync(Func<bool> waits)
    {
        Task? limit = null; // one timer for the whole wait, made only if it waits
        while (true)
        {
            Task ended;
            lock (_lock)
            {
                if (!waits())
                {
                    return true;
                }

                ended = _lookupEnded.Task;
            }

            limit ??= Task.Delay(LookupLimit);
            if (await Task.WhenAny(ended, limit).ConfigureAwait(false) != ended)
            {
                return false;
            }
        }
    }

    // Under _lock. Whether a start's or stop's lookup, of those numbers, could still be that device's: its sender not known
    // yet, or known to be that device.
    private bool WaitsFor(string key, long first, long last)
    {
        if (_unknown.Count == 0 || first > last)
        {
            return false;
        }

        foreach (var number in _unknown.GetViewBetween(first, last))
        {
            if (!_senders.TryGetValue(number, out var sender) || string.Equals(sender, key, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }

    // Under _lock: the signal for the checks waiting now, to complete once the lock is left, and a new one for the next.
    private TaskCompletionSource Renew()
    {
        var told = _lookupEnded;
        _lookupEnded = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        return told;
    }

    private static string StopKey(string key, Guid item) => key + "|" + item.ToString("N", CultureInfo.InvariantCulture);

    private static string EntryKey(string key, QueueItem entry) => StopKey(key, entry.Id) + "|" + entry.PlaylistItemId;

    private static void KeepLarger(ExpiringCache<string, long> numbers, string key, long number)
    {
        if (!numbers.TryGet(key, out var had) || had < number)
        {
            numbers.Set(key, number);
        }
    }

    // Under _lock. A device with no entry (dropped from the store) counts as having a newer one.
    private bool IsLive(Turn turn, Guid itemId) =>
        _latest.TryGet(turn.Key, out var latest) && latest == turn.Number
        && !(_stops.TryGet(StopKey(turn.Key, itemId), out var stopped) && stopped > turn.Number);
}
