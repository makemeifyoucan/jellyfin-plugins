using System;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// How far to step back when a book is resumed: a little after a short pause, more after a long break,
/// so the listener picks the thread back up. Falls back to the fixed setting when smart rewind is off.
/// </summary>
public static class SmartRewind
{
    public static int Seconds(TimeSpan away, bool smart, int fixedSeconds)
    {
        if (!smart)
        {
            return Math.Max(0, fixedSeconds);
        }

        return away.TotalSeconds switch
        {
            < 10 => 0,
            < 60 => 2,
            < 600 => 5,
            < 3600 => 10,
            < 86400 => 20,
            _ => 30
        };
    }

    public static long Ticks(DateTime? lastActivityUtc, DateTime nowUtc)
    {
        var c = Plugin.Config;
        var away = lastActivityUtc is { } t ? nowUtc - t : TimeSpan.FromDays(1);
        return TimeSpan.FromSeconds(Seconds(away, c.SmartRewind, c.ResumeRewindSeconds)).Ticks;
    }
}
