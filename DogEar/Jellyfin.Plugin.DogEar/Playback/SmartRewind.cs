using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// How far to step back when a book is resumed: a little after a short pause, more after a long break,
/// so the listener picks the thread back up. Falls back to the fixed setting when smart rewind is off.
/// </summary>
public static class SmartRewind
{
    /// <summary>
    /// From how long away each rewind applies, shortest first. The page gets them with its config (Client/Config), for
    /// the rewind after a pause in its player.
    /// </summary>
    public static readonly IReadOnlyList<(int FromSeconds, int Seconds)> Steps = new[] { (0, 0), (10, 2), (60, 5), (600, 10), (3600, 20), (86400, 30) };

    /// <summary>The longest fixed rewind (<see cref="Configuration.PluginConfiguration.ResumeRewindSeconds"/>), for the page's player and the server's plans alike.</summary>
    public const int MaxFixedSeconds = 120;

    public static int Seconds(TimeSpan away, bool smart, int fixedSeconds)
    {
        if (!smart)
        {
            return Math.Clamp(fixedSeconds, 0, MaxFixedSeconds);
        }

        var seconds = 0;
        foreach (var step in Steps)
        {
            if (away.TotalSeconds >= step.FromSeconds)
            {
                seconds = step.Seconds;
            }
        }

        return seconds;
    }

    public static long Ticks(DateTime? lastActivityUtc, DateTime nowUtc)
    {
        var c = Plugin.Config;
        var away = lastActivityUtc is { } t ? nowUtc - t : TimeSpan.FromDays(1);
        return TimeSpan.FromSeconds(Seconds(away, c.SmartRewind, c.ResumeRewindSeconds)).Ticks;
    }

    /// <summary>Where a book resumes: its place, stepped back for the time since it was last played.</summary>
    public static long ResumeAt(ResumePoint resume, DateTime nowUtc) => Math.Max(0, resume.PositionTicks - Ticks(resume.LastActivityUtc, nowUtc));
}
