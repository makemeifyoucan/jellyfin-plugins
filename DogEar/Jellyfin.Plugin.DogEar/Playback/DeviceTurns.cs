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
/// Numbers the start and stop requests each device sends, as they reach Jellyfin, so that auto-resume's waiting seek or
/// jump goes only if no newer start, and no stop of its own file, came from that device since its own start
/// (dogear-autoresume-wait-rewrite). Not the events: Jellyfin raises each on a task of its own
/// (MediaBrowser.Common/Events/EventHelper.cs 12.4 lines 46-62), so they come in either order; and not its now-playing
/// item, which a late report sets again (SessionManager.cs 12.4 line 430) and a transcoded play's Stop clears only once
/// its transcode has ended (PlaystateController.cs 12.4 lines 251-258, TranscodingJob.cs line 315, TranscodeManager.cs
/// lines 240-275: 1.5 s or more after it came). It also tells whether a start is a move within the queue its device was
/// playing from (Played).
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

    // Each device's latest start, the queue's entry it played, and when a stop of that item came since (none, or the app
    // opened after it: null), for the next start's MovedFrom (Played). Kept for days, as a book can be left paused.
    private readonly ExpiringCache<string, (long Number, QueueItem? Entry, DateTime? StoppedAt)> _played = new(TimeSpan.FromDays(7), 1000, StringComparer.OrdinalIgnoreCase);

    // The numbers whose lookup hasn't ended, and the sender of those whose sender is known (a stop whose body is read).
    private readonly SortedSet<long> _unknown = new();
    private readonly Dictionary<long, string> _senders = new();

    // Each start event's number, tied to its args (StartTurnConsumer), where PlaybackMonitor reads it.
    private readonly ConditionalWeakTable<object, Turn> _ofStart = new();

    private long _sequence;

    // Completed (after the lock is left) as a lookup ends or names its sender; a new one is made for the next.
    private TaskCompletionSource _lookupEnded = new(TaskCreationOptions.RunContinuationsAsynchronously);

    /// <summary>Gets or sets how long a waiting check waits for lookups still running before it gives up.</summary>
    public static TimeSpan LookupLimit { get; set; } = TimeSpan.FromSeconds(1);

    /// <summary>
    /// Gets or sets how long after the stop of the item before it a start can still be a move within the queue:
    /// jellyfin-web sends that stop as it moves, then the start once the new item plays (playbackmanager.js v12.4 lines
    /// 3617-3652), on a slow connection some seconds later.
    /// </summary>
    public static TimeSpan MoveLimit { get; set; } = TimeSpan.FromSeconds(15);

    /// <summary>The key Jellyfin gives the device's session.</summary>
    public static string KeyOf(string? client, string? deviceId, Guid userId) =>
        client + deviceId + userId.ToString("N", CultureInfo.InvariantCulture);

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

    /// <summary>The next number, for a start with no request numbered: stored at once as the device's latest.</summary>
    public Turn Alone(string key)
    {
        lock (_lock)
        {
            var turn = new Turn(key, ++_sequence);
            KeepLarger(_latest, key, turn.Number);
            Played(key, turn.Number, null);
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
    /// Records what a numbered start plays (null: not known), and tells the item it moved from: the one its device's start
    /// before it played, when that play's entry is in this one's queue and its stop came just before. Null for any other
    /// start. The entry's name alone doesn't tell: a row of a Jellyfin playlist has the same one at each play
    /// (PlaylistsController.cs v12.4 line 559), and each page of a browser names its entries from the same first number
    /// (playqueuemanager.js v12.4 line 3).
    /// </summary>
    public Guid? Played(string key, long number, QueuedPlay? play)
    {
        lock (_lock)
        {
            var known = _played.TryGet(key, out var last);
            if (known && last.Number > number)
            {
                return null; // overtaken by a newer start: nothing is resumed for it
            }

            _played.Set(key, (number, play?.Entry, null));
            return known && last.Entry is { } before && DateTime.UtcNow - last.StoppedAt < MoveLimit
                && play?.NowPlayingQueue?.Contains(before) == true ? before.Id : null;
        }
    }

    /// <summary>
    /// The app on that device was opened (its page loaded): a play stopped before that isn't moved on from. One still
    /// under way is another page's, and can be.
    /// </summary>
    public void Opened(string key)
    {
        lock (_lock)
        {
            if (_played.TryGet(key, out var last) && last.StoppedAt is not null)
            {
                _played.Set(key, last with { StoppedAt = null });
            }
        }
    }

    /// <summary>Records a numbered stop whose sender is known: of that item, or with none (it can't be read) of every item, as a start is.</summary>
    public void RecordStop(string key, long number, Guid? item)
    {
        lock (_lock)
        {
            if (item is { } stopped)
            {
                KeepLarger(_stops, StopKey(key, stopped), number);
                if (_played.TryGet(key, out var last) && last.Number < number && last.Entry?.Id == stopped)
                {
                    _played.Set(key, last with { StoppedAt = DateTime.UtcNow });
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

        Task? limit = null; // one timer for the whole wait, made only if it waits
        while (true)
        {
            Task ended;
            lock (_lock)
            {
                if (upTo <= turn.Number || !WaitsFor(turn, upTo))
                {
                    return IsLive(turn, itemId);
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

    // Under _lock. Whether a lookup numbered after that start, up to upTo, could still be its device's: its sender not
    // known yet, or known to be that device.
    private bool WaitsFor(Turn turn, long upTo)
    {
        if (_unknown.Count == 0)
        {
            return false;
        }

        foreach (var number in _unknown.GetViewBetween(turn.Number + 1, upTo))
        {
            if (!_senders.TryGetValue(number, out var sender) || string.Equals(sender, turn.Key, StringComparison.OrdinalIgnoreCase))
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
