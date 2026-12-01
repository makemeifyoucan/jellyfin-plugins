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

/// <summary>
/// Text a device sent, made fit for one entry of Jellyfin's log: control characters (line breaks included) become
/// spaces, so it can't start lines that look like the server's own, and the length is capped.
/// </summary>
public static class LogText
{
    public static string? Clean(string? text, int max)
    {
        if (text is null)
        {
            return null;
        }

        var s = text.Length > max ? text[..max] : text;
        return string.Create(s.Length, s, static (span, source) =>
        {
            for (var i = 0; i < source.Length; i++)
            {
                span[i] = char.IsControl(source[i]) ? ' ' : source[i];
            }
        });
    }
}
