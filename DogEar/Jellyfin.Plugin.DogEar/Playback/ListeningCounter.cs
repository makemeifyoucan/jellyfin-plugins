using System;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// Turns a session's progress reports into time listened. The time between two reports counts when the player was
/// playing in between (the earlier report wasn't paused) and the position moved on about as far as the clock did, at any
/// speed a player offers (0.25× to 4×). A seek, a gap longer than <see cref="MaxGap"/> (the device stopped reporting) or a
/// stall counts nothing, or only what it played.
/// </summary>
public static class ListeningCounter
{
    /// <summary>Jellyfin's players report every few seconds while playing; a longer silence isn't counted.</summary>
    public static readonly TimeSpan MaxGap = TimeSpan.FromMinutes(5);

    private const int FastestSpeed = 4;
    private const int SlowestSpeedDivisor = 4; // 0.25×
    private static readonly long Slack = TimeSpan.FromSeconds(2).Ticks; // reports aren't sent at exact moments

    /// <summary>The time listened between two reports of one play session.</summary>
    public static TimeSpan Listened(DateTime previousAt, long previousTicks, bool previousPaused, DateTime at, long ticks)
    {
        var wall = (at - previousAt).Ticks;
        if (previousPaused || wall <= 0 || wall > MaxGap.Ticks)
        {
            return TimeSpan.Zero;
        }

        var moved = ticks - previousTicks;
        if (moved <= 0 || moved > (wall * FastestSpeed) + Slack)
        {
            return TimeSpan.Zero; // paused or stalled the whole time, or a seek
        }

        // Played the whole time, unless the position barely moved (buffering): then what it played, at the slowest speed.
        return TimeSpan.FromTicks(Math.Min(wall, moved * SlowestSpeedDivisor));
    }
}
