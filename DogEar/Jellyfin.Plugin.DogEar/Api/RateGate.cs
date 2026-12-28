using System;
using System.Collections.Generic;
using System.Linq;
using Jellyfin.Plugin.DogEar.Playback;

namespace Jellyfin.Plugin.DogEar.Api;

/// <summary>
/// Lets one call through per user, device and interval (a device's diagnostics reports), and at most
/// <see cref="DevicesPerUser"/> of a user's devices in one: a client names its device itself, so one that gives a new
/// name each time would otherwise flood the log, and grow the list, all the same.
/// </summary>
public sealed class RateGate
{
    /// <summary>How many of a user's devices get through in one interval.</summary>
    public const int DevicesPerUser = 10;

    private readonly TimeSpan _interval;
    private readonly object _lock = new();
    private readonly Dictionary<(Guid User, string Device), DateTime> _last = new();

    public RateGate(TimeSpan interval)
    {
        _interval = interval;
    }

    public bool TryPass(Guid user, string device, DateTime nowUtc)
    {
        device = KeptId.Of(device);
        lock (_lock)
        {
            // Those of the last interval alone are kept, so the list holds a few entries per user.
            foreach (var old in _last.Where(e => nowUtc - e.Value >= _interval).Select(e => e.Key).ToList())
            {
                _last.Remove(old);
            }

            return _last.Keys.Count(k => k.User == user) < DevicesPerUser && _last.TryAdd((user, device), nowUtc);
        }
    }
}
