using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.ServerControlInterface.Restart;

/// <summary>How a scheduled restart waits.</summary>
public enum PlanMode
{
    /// <summary>Until nothing is playing or being recorded and no scheduled task is running, for <see cref="RestartPlan.IdleFor"/>.</summary>
    Idle,

    /// <summary>A number of minutes, warning everyone first.</summary>
    Countdown,

    /// <summary>A time of day, warning everyone a few minutes before.</summary>
    At
}

/// <summary>
/// A scheduled restart, kept by the server (not the browser that asked for it) until it restarts or is cancelled.
/// Kept in memory only: any restart before it, for whatever reason, does what it was for.
/// </summary>
public sealed class RestartPlan
{
    /// <summary>How long the server must be idle before an idle restart, so a pause between two episodes doesn't count.</summary>
    public static readonly TimeSpan IdleFor = TimeSpan.FromSeconds(30);

    /// <summary>How often a plan is checked.</summary>
    public static readonly TimeSpan CheckEvery = TimeSpan.FromSeconds(5);

    /// <summary>The longest between two checks of an idle server for the time between to count: over this the computer slept.</summary>
    public static readonly TimeSpan IdleGap = 3 * CheckEvery;

    /// <summary>How long before a restart at a set time viewers are first warned.</summary>
    public static readonly TimeSpan WarnBefore = TimeSpan.FromMinutes(5);

    /// <summary>
    /// How late a restart still happens. Later than this the server slept, or its clock was set on: the time asked for is
    /// gone, and viewers weren't warned of a restart now.
    /// </summary>
    public static readonly TimeSpan LateFor = TimeSpan.FromMinutes(2);

    private readonly List<DateTime> _warnings;
    private DateTime _foundIdleUtc; // the last check that found nobody

    private RestartPlan(PlanMode mode, DateTime createdUtc, DateTime? atUtc, string message, string? by)
    {
        Mode = mode;
        CreatedUtc = createdUtc;
        AtUtc = atUtc;
        Message = message;
        By = by;
        _warnings = new List<DateTime>();
        if (atUtc is { } at)
        {
            // Now (or WarnBefore ahead of a set time), then a minute before.
            var first = mode == PlanMode.At && at - createdUtc > WarnBefore ? at - WarnBefore : createdUtc;
            _warnings.Add(first);
            if (at - TimeSpan.FromMinutes(1) > first.AddSeconds(30))
            {
                _warnings.Add(at - TimeSpan.FromMinutes(1));
            }
        }
    }

    /// <summary>Gets what tells it from any other plan, so a page cancels only the one it shows (<see cref="RestartService.Cancel"/>).</summary>
    public string Id { get; } = Guid.NewGuid().ToString("N");

    public PlanMode Mode { get; }

    /// <summary>
    /// Gets a value indicating whether its time passed without it (<see cref="PlanStep.Missed"/>). It restarts nothing any
    /// more: kept until it is dismissed or replaced, or Jellyfin restarts, to say so where it was shown.
    /// </summary>
    public bool Missed { get; private set; }

    public DateTime CreatedUtc { get; }

    /// <summary>Gets the time of the restart, or null for an idle restart.</summary>
    public DateTime? AtUtc { get; }

    public string Message { get; }

    public string? By { get; }

    /// <summary>Gets since when the server has been idle, while an idle restart waits.</summary>
    public DateTime? IdleSinceUtc { get; private set; }

    public static RestartPlan Idle(DateTime nowUtc, string? by) => new(PlanMode.Idle, nowUtc, null, string.Empty, by);

    public static RestartPlan Countdown(DateTime nowUtc, int minutes, string message, string? by)
        => new(PlanMode.Countdown, nowUtc, nowUtc.AddMinutes(Math.Clamp(minutes, 1, 24 * 60)), message, by);

    /// <summary>A restart at a time in the next 24 hours.</summary>
    public static RestartPlan At(DateTime nowUtc, DateTime atUtc, string message, string? by)
    {
        if (atUtc <= nowUtc || atUtc > nowUtc.AddDays(1))
        {
            throw new ArgumentOutOfRangeException(nameof(atUtc), "The time must be in the next 24 hours.");
        }

        return new(PlanMode.At, nowUtc, atUtc, message, by);
    }

    /// <summary>The words "in N minutes" for a warning sent at <paramref name="nowUtc"/>.</summary>
    public static string MinutesLeft(DateTime nowUtc, DateTime atUtc)
    {
        var minutes = (int)Math.Max(1, Math.Round((atUtc - nowUtc).TotalMinutes));
        return minutes == 1 ? "in 1 minute" : $"in {minutes} minutes";
    }

    /// <summary>What to do at a check. A warning due is used up by the call that returns it; nothing is left to do once it was missed.</summary>
    public PlanStep Next(DateTime nowUtc, bool anyonePlaying, bool taskRunning)
    {
        if (Missed)
        {
            return PlanStep.Wait;
        }

        if (Mode == PlanMode.Idle)
        {
            if (anyonePlaying || taskRunning)
            {
                IdleSinceUtc = null;
                return PlanStep.Wait;
            }

            if (IdleSinceUtc is null || nowUtc - _foundIdleUtc > IdleGap)
            {
                IdleSinceUtc = nowUtc;
            }

            _foundIdleUtc = nowUtc;
            return nowUtc - IdleSinceUtc >= IdleFor ? PlanStep.Restart : PlanStep.Wait;
        }

        if (nowUtc >= AtUtc)
        {
            Missed = nowUtc - AtUtc > LateFor;
            return Missed ? PlanStep.Missed : PlanStep.Restart;
        }

        // One warning for all those due: a late check doesn't send two.
        return _warnings.RemoveAll(w => w <= nowUtc) > 0 ? PlanStep.Warn : PlanStep.Wait;
    }
}
