using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.WebClientFixes.Api;

/// <summary>applied.json: the counts, kept across restarts.</summary>
public sealed class AppliedData
{
    /// <summary>Gets or sets when the counts began (the first report).</summary>
    public DateTime? Since { get; set; }

    public Dictionary<string, AppliedEntry> Fixes { get; set; } = new();
}

/// <summary>One fix in applied.json.</summary>
public sealed class AppliedEntry
{
    /// <summary>Gets or sets the times it stepped in, in all.</summary>
    public int Count { get; set; }

    /// <summary>Gets or sets the Jellyfin version <see cref="VersionCount"/> counts on.</summary>
    public string? Version { get; set; }

    /// <summary>Gets or sets the times it stepped in on <see cref="Version"/>.</summary>
    public int VersionCount { get; set; }

    /// <summary>Gets or sets the first report on <see cref="Version"/>.</summary>
    public DateTime? VersionSince { get; set; }

    public DateTime? LastUtc { get; set; }

    public string? Device { get; set; }

    public string? Client { get; set; }

    public string? Detail { get; set; }
}
