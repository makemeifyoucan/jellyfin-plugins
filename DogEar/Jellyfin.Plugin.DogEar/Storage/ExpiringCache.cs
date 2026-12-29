using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;
using System.Linq;
using System.Threading;

namespace Jellyfin.Plugin.DogEar.Storage;

/// <summary>
/// A small in-memory cache whose entries last a set time. An entry past its time is dropped where it's found, and a sweep
/// runs while the cache holds anything, so what a scan cached doesn't stay in memory after it. Full, the cache drops its
/// oldest quarter.
/// </summary>
public sealed class ExpiringCache<TKey, TValue>
    where TKey : notnull
{
    private readonly ConcurrentDictionary<TKey, (DateTime At, TValue Value)> _entries;
    private readonly int _maxEntries;
    private readonly Timer _sweeper;
    private int _armed; // 1 while a sweep is scheduled

    public ExpiringCache(TimeSpan lifetime, int maxEntries, IEqualityComparer<TKey>? comparer = null)
    {
        Lifetime = lifetime;
        _maxEntries = maxEntries;
        _entries = new ConcurrentDictionary<TKey, (DateTime, TValue)>(comparer);
        _sweeper = new Timer(_ => Sweep(), null, Timeout.Infinite, Timeout.Infinite);
    }

    /// <summary>Gets or sets how long an entry lasts.</summary>
    public TimeSpan Lifetime { get; set; }

    /// <summary>Gets the number of entries held, expired ones not yet swept included.</summary>
    public int Count => _entries.Count;

    public bool TryGet(TKey key, [MaybeNullWhen(false)] out TValue value)
    {
        if (_entries.TryGetValue(key, out var e))
        {
            if (DateTime.UtcNow - e.At < Lifetime)
            {
                value = e.Value;
                return true;
            }

            _entries.TryRemove(new KeyValuePair<TKey, (DateTime, TValue)>(key, e)); // not a newer entry set meanwhile
        }

        value = default;
        return false;
    }

    /// <summary>Removes an entry, and tells whether it was there and still in time.</summary>
    public bool TryTake(TKey key) => _entries.TryRemove(key, out var e) && DateTime.UtcNow - e.At < Lifetime;

    /// <summary>Removes an entry, and gives its value when it was there and still in time.</summary>
    public bool TryTake(TKey key, [MaybeNullWhen(false)] out TValue value)
    {
        var taken = _entries.TryRemove(key, out var e) && DateTime.UtcNow - e.At < Lifetime;
        value = taken ? e.Value : default;
        return taken;
    }

    /// <summary>Removes an entry only when it is still in time and its value matches, and tells whether it did.</summary>
    public bool TryTake(TKey key, Func<TValue, bool> match) =>
        _entries.TryGetValue(key, out var e) && DateTime.UtcNow - e.At < Lifetime && match(e.Value)
        && _entries.TryRemove(new KeyValuePair<TKey, (DateTime, TValue)>(key, e)); // not a newer entry set meanwhile

    /// <summary>
    /// Removes an entry, and gives its value and what puts it back, for the time it had left and only while no other was set: null when
    /// there was none in time.
    /// </summary>
    public (TValue Value, Action PutBack)? SetAside(TKey key)
    {
        return _entries.TryRemove(key, out var e) && DateTime.UtcNow - e.At < Lifetime ? (e.Value, PutBack) : null;

        void PutBack()
        {
            if (_entries.TryAdd(key, e))
            {
                Arm();
            }
        }
    }

    public void Set(TKey key, TValue value)
    {
        if (_entries.Count >= _maxEntries)
        {
            RemoveExpired();
            if (_entries.Count >= _maxEntries)
            {
                foreach (var oldest in _entries.OrderBy(e => e.Value.At).Take(Math.Max(1, _maxEntries / 4)).Select(e => e.Key).ToList())
                {
                    _entries.TryRemove(oldest, out _);
                }
            }
        }

        _entries[key] = (DateTime.UtcNow, value);
        Arm();
    }

    public void Clear() => _entries.Clear();

    private void RemoveExpired()
    {
        var now = DateTime.UtcNow;
        foreach (var e in _entries)
        {
            if (now - e.Value.At >= Lifetime)
            {
                _entries.TryRemove(e);
            }
        }
    }

    private void Arm()
    {
        if (Interlocked.Exchange(ref _armed, 1) == 0)
        {
            _sweeper.Change(Lifetime, Timeout.InfiniteTimeSpan);
        }
    }

    private void Sweep()
    {
        RemoveExpired();
        Volatile.Write(ref _armed, 0);
        if (!_entries.IsEmpty)
        {
            Arm();
        }
    }
}
