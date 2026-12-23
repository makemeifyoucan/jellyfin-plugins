using System.Collections.Generic;

namespace Jellyfin.Plugin.DogEar.Api;

#pragma warning disable CA2227, CA1002 // DTOs

/// <summary>What DogEar can't read just now, for its settings page (admins only: it names file paths).</summary>
public sealed class DataStatusDto
{
    /// <summary>Gets or sets the settings' state: read, unavailable (can't be read for now) or broken.</summary>
    public string Settings { get; set; } = "read";

    public string? SettingsPath { get; set; }

    /// <summary>
    /// Gets or sets the data files that can't be read just now: DogEar saves nothing to them, and holds what acts outside
    /// its own files, until they read.
    /// </summary>
    public List<string> UnreadFiles { get; set; } = new();
}
