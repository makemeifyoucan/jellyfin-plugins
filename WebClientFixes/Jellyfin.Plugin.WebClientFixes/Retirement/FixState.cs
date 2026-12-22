using System;
using System.Collections.Generic;
using System.Text.Json.Serialization;

namespace Jellyfin.Plugin.WebClientFixes.Retirement;

/// <summary>Where a fix stands. Only an upgrade of Jellyfin starts checks, and every check ends by a set date.</summary>
public enum FixMode
{
    /// <summary>On, as its switch says.</summary>
    Active,

    /// <summary>After a Jellyfin upgrade: still on, while devices report whether the bug still happens.</summary>
    Checking,

    /// <summary>Jellyfin handled the bug by itself: off, while devices watch for it until a set date.</summary>
    Watching,

    /// <summary>Off for good: nothing of it runs on devices. An admin, or a Jellyfin downgrade, brings it back.</summary>
    Retired
}

/// <summary>One fix's retirement state, kept in retirement.json.</summary>
public sealed class FixState
{
    public FixMode Mode { get; set; } = FixMode.Active;

    /// <summary>Gets or sets when the current mode began (UTC).</summary>
    public DateTime? Since { get; set; }

    /// <summary>Gets or sets when a check or watch ends at the latest (UTC).</summary>
    public DateTime? Until { get; set; }

    /// <summary>Gets or sets the Jellyfin version the current mode began on.</summary>
    public string? JellyfinVersion { get; set; }

    /// <summary>Gets or sets the first Jellyfin version found to handle the bug by itself (while watching or retired).</summary>
    public string? FixedOn { get; set; }

    /// <summary>Gets or sets the plugin's FixedIn version already applied to this fix: it retires the fix once, so an admin who turns it back on keeps it on through restarts.</summary>
    public string? FixedInApplied { get; set; }

    public int Clean { get; set; }

    /// <summary>Gets or sets the days (UTC, yyyy-MM-dd) with clean passes during the current check.</summary>
    public List<string> CleanDays { get; set; } = new();

    /// <summary>Gets or sets the last clean pass counted per device (a hash of its id): one device counts once an hour at most.</summary>
    public Dictionary<string, DateTime> LastCleanByDevice { get; set; } = new();

    /// <summary>Gets or sets a value indicating whether an administrator's device, or the server itself, said during the current check that Jellyfin handled the bug.</summary>
    public bool Trusted { get; set; }

    /// <summary>Gets or sets the other users whose devices said so during the current check (hashes of their ids; no more are added once <see cref="Agreed"/>).</summary>
    public List<string> Users { get; set; } = new();

    /// <summary>Gets a value indicating whether enough people say Jellyfin handled the bug: an administrator, or two users.</summary>
    [JsonIgnore]
    public bool Agreed => Trusted || Users.Count >= FixRetirement.UsersNeeded;

    /// <summary>Gets a value indicating whether the current check has reports that Jellyfin handled the bug, but not from enough people.</summary>
    [JsonIgnore]
    public bool NeedsAgreement => Mode == FixMode.Checking && !Agreed && (Clean > 0 || Users.Count > 0);

    /// <summary>Gets or sets why the fix is in its mode, in words for the settings page and log.</summary>
    public string? Reason { get; set; }

    public FixState Copy() => new()
    {
        Mode = Mode,
        Since = Since,
        Until = Until,
        JellyfinVersion = JellyfinVersion,
        FixedOn = FixedOn,
        FixedInApplied = FixedInApplied,
        Clean = Clean,
        CleanDays = new List<string>(CleanDays),
        LastCleanByDevice = new Dictionary<string, DateTime>(LastCleanByDevice),
        Trusted = Trusted,
        Users = new List<string>(Users),
        Reason = Reason
    };
}

/// <summary>Whose check report it is, from claims Jellyfin takes from the sign-in's token: unlike the device's, a request's header can't set them.</summary>
public sealed record Reporter(string? UserId, bool IsAdministrator);

/// <summary>retirement.json.</summary>
public sealed class RetirementData
{
    /// <summary>Gets or sets the Jellyfin version the plugin last ran on; a newer one at start-up is an upgrade.</summary>
    public string? LastJellyfinVersion { get; set; }

    public Dictionary<string, FixState> Fixes { get; set; } = new();

    /// <summary>Gets or sets the switches as last seen, to notice an admin switching a fix (or retirement) on or off.</summary>
    public Dictionary<string, bool> Switches { get; set; } = new();
}
