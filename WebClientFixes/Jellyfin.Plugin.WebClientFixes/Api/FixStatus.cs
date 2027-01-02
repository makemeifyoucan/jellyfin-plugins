using System;
using Jellyfin.Plugin.WebClientFixes.Retirement;

namespace Jellyfin.Plugin.WebClientFixes.Api;

/// <summary>One fix on the settings page: when it last stepped in, and where retirement has it.</summary>
public sealed record FixStatus(string Id, bool Enabled, int Count, DateTime? LastUtc, string? LastDevice, string? LastClient, string? LastDetail)
{
    /// <summary>Gets the retirement mode: Active, Checking, Watching or Retired.</summary>
    public string Mode { get; init; } = "Active";

    public DateTime? Since { get; init; }

    /// <summary>Gets when the current check or watch ends at the latest.</summary>
    public DateTime? Until { get; init; }

    /// <summary>Gets the clean passes counted in the current check.</summary>
    public int Clean { get; init; }

    public int CleanDays { get; init; }

    /// <summary>Gets the devices the clean passes of the current check came from.</summary>
    public int CleanDevices { get; init; }

    /// <summary>Gets a value indicating whether the current check's reports still need an administrator's, or a second user's.</summary>
    public bool NeedsAgreement { get; init; }

    /// <summary>Gets the clean passes, days and devices a check needs to turn the fix off.</summary>
    public int CleanNeeded { get; init; } = FixRetirement.CleanNeeded;

    public int DaysNeeded { get; init; } = FixRetirement.DaysNeeded;

    public int DevicesNeeded { get; init; } = FixRetirement.DevicesNeeded;

    /// <summary>Gets when <see cref="FixStatus.Count"/> began counting.</summary>
    public DateTime? CountSince { get; init; }

    /// <summary>Gets the Jellyfin version <see cref="VersionCount"/> counts on: the one running.</summary>
    public string? CountVersion { get; init; }

    /// <summary>Gets the times it stepped in on the Jellyfin version running.</summary>
    public int VersionCount { get; init; }

    /// <summary>Gets the first time it stepped in on the Jellyfin version running.</summary>
    public DateTime? VersionSince { get; init; }

    public string? Reason { get; init; }

    /// <summary>Gets what the server log calls the fix (the settings page names it by its switch's label).</summary>
    public string? Name { get; init; }

    /// <summary>Gets what the check of a fix one look settles waits for (<see cref="FixInfo.Waiting"/>).</summary>
    public string? Waiting { get; init; }

    /// <summary>Gets the Jellyfin version the server runs.</summary>
    public string? JellyfinVersion { get; init; }

    /// <summary>Gets a value indicating whether automatic retirement is on.</summary>
    public bool AutoRetire { get; init; }

    /// <summary>Gets since when all fixes are off; null while they are on.</summary>
    public DateTime? AllOffSince { get; init; }

    /// <summary>Gets a value indicating whether the settings file can't be read, so that the switches have their defaults.</summary>
    public bool SettingsUnread { get; init; }

    /// <summary>Gets a value indicating whether the fix stays on while all are off (<see cref="FixInfo.ProtectsFiles"/>).</summary>
    public bool ProtectsFiles { get; init; }
}
