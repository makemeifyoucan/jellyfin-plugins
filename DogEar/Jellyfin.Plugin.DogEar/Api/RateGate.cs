using System;
using System.Collections.Concurrent;
using System.Linq;

namespace Jellyfin.Plugin.DogEar.Api;

/// <summary>
/// Lets one call through per key and interval (a device's diagnostics reports), so no client can flood the log.
/// </summary>
public sealed class RateGate
{
    private readonly TimeSpan _interval;
    private readonly ConcurrentDictionary<string, DateTime> _last = new(StringComparer.Ordinal);

    public RateGate(TimeSpan interval)
    {
        _interval = interval;
    }

    public bool TryPass(string key, DateTime nowUtc)
    {
        if (_last.Count > 1000)
        {
            foreach (var old in _last.Where(e => nowUtc - e.Value >= _interval).Select(e => e.Key).ToList())
            {
                _last.TryRemove(old, out _);
            }
        }

        while (true)
        {
            if (_last.TryGetValue(key, out var last))
            {
                if (nowUtc - last < _interval)
                {
                    return false;
                }

                if (_last.TryUpdate(key, nowUtc, last))
                {
                    return true;
                }
            }
            else if (_last.TryAdd(key, nowUtc))
            {
                return true;
            }
        }
    }
}
