using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// The Audible marketplace chosen in the settings, and what it means for each service: Audible's domain and the
/// matching iTunes store country.
/// </summary>
public static class Regions
{
    private static readonly Dictionary<string, (string Domain, string Country)> Map = new(StringComparer.OrdinalIgnoreCase)
    {
        ["us"] = ("com", "US"),
        ["ca"] = ("ca", "CA"),
        ["uk"] = ("co.uk", "GB"),
        ["au"] = ("com.au", "AU"),
        ["fr"] = ("fr", "FR"),
        ["de"] = ("de", "DE"),
        ["jp"] = ("co.jp", "JP"),
        ["it"] = ("it", "IT"),
        ["in"] = ("in", "IN"),
        ["es"] = ("es", "ES")
    };

    public const string Default = "us";

    /// <summary>Gets the configured region code (<see cref="Default"/> when unset or unknown).</summary>
    public static string Code
    {
        get
        {
            var r = Plugin.Config.AudibleRegion;
            return r is not null && Map.ContainsKey(r) ? r.ToLowerInvariant() : Default;
        }
    }

    /// <summary>Gets Audible's domain suffix for the region, e.g. "co.uk".</summary>
    public static string AudibleDomain => Map[Code].Domain;

    /// <summary>Gets the iTunes store country for the region, e.g. "GB".</summary>
    public static string ITunesCountry => Map[Code].Country;
}
