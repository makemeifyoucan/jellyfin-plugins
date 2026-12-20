using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Storage;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// Numbers the start and stop requests each device sends, as they reach Jellyfin, so that auto-resume's waiting seek or
/// jump goes only if no newer start, and no stop of its own file, came from that device since its own start
/// (dogear-autoresume-wait-rewrite). Not the events: Jellyfin raises each on a task of its own
/// (MediaBrowser.Common/Events/EventHelper.cs 12.4 lines 46-62), so they come in either order; and not its now-playing
/// item, which a late report sets again (SessionManager.cs 12.4 line 430) and a transcoded play's Stop clears only once
/// its transcode has ended (PlaystateController.cs 12.4 lines 251-258, TranscodingJob.cs line 315, TranscodeManager.cs
/// lines 240-275: 1.5 s or more after it came).
/// </summary>
/// <remarks>
/// A device is Jellyfin's session key: client, device id and user (SessionManager.cs 12.4 GetSessionKey, lines 478-482),
/// compared ignoring case as Jellyfin does (lines 64-65). DeviceTurnsFilter numbers the requests as they arrive, before
/// it knows whose they are; a waiting check waits (up to LookupLimit) for those numbered before it whose sender is still
/// being looked up.
/// </remarks>
public sealed class DeviceTurns
{
    private readonly object _lock = new();

    // Each device's latest start, or stop whose item can't be read.
    private readonly ExpiringCache<string, long> _latest = new(TimeSpan.FromHours(12), 1000, StringComparer.OrdinalIgnoreCase);

    // Each device's latest stop of an item, by "key|item".
    private readonly ExpiringCache<string, long> _stops = new(TimeSpan.FromHours(12), 1000, StringComparer.OrdinalIgnoreCase);

    // The numbers whose sender is still being looked up.
    private readonly SortedSet<long> _unknown = new();

    // Each start event's number, tied to its args (StartTurnConsumer), where PlaybackMonitor reads it.
    private readonly ConditionalWeakTable<object, Turn> _ofStart = new();

    private long _sequence;

    // Completed (after the lock is left) whenever a lookup ends; a new one is made for the next.
    private TaskCompletionSource _lookupEnded = new(TaskCreationOptions.RunContinuationsAsynchronously);

    /// <summary>Gets or sets how long a waiting check waits for lookups still running before it gives up.</summary>
    public static TimeSpan LookupLimit { get; set; } = TimeSpan.FromSeconds(1);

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

    /// <summary>Records a numbered stop whose sender is known: of that item, or with none (it can't be read) of every item, as a start is.</summary>
    public void RecordStop(string key, long number, Guid? item)
    {
        lock (_lock)
        {
            if (item is { } stopped)
            {
                KeepLarger(_stops, StopKey(key, stopped), number);
            }
            else
            {
                KeepLarger(_latest, key, number);
            }
        }
    }

    /// <summary>The lookup of that number ended, whatever it found.</summary>
    public void Ended(long number)
    {
        TaskCompletionSource ended;
        lock (_lock)
        {
            _unknown.Remove(number);
            ended = _lookupEnded;
            _lookupEnded = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        }

        ended.TrySetResult();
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
                if (upTo <= turn.Number || _unknown.Count == 0 || _unknown.GetViewBetween(turn.Number + 1, upTo).Count == 0)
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
