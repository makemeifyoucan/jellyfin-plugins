using System;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Small time-limited cache of raw API answers, shared by all sources, and of the addresses that answered "not found".
/// </summary>
public static class ResponseCache
{
    // At most ~300 answers of up to 256 KB (searches are typically 10-60 KB) for half an hour.
    private static readonly Storage.ExpiringCache<string, string> Entries = new(TimeSpan.FromMinutes(30), 300, StringComparer.Ordinal);

    // Addresses only, so many can be kept: a day covers the refreshes, daily scans and Identify of one book in a row.
    private static readonly Storage.ExpiringCache<string, bool> Missing = new(TimeSpan.FromDays(1), 5000, StringComparer.Ordinal);

    /// <summary>Gets or sets how long an answer is kept.</summary>
    public static TimeSpan Lifetime
    {
        get => Entries.Lifetime;
        set => Entries.Lifetime = value;
    }

    /// <summary>Gets the number of answers held.</summary>
    public static int Count => Entries.Count;

    public static string? TryGet(string url) => Entries.TryGet(url, out var text) ? text : null;

    public static void Set(string url, string text)
    {
        if (text.Length <= 256 * 1024)
        {
            Entries.Set(url, text);
        }
    }

    /// <summary>Whether the address answered "not found" within the last day.</summary>
    public static bool IsMissing(string url) => Missing.TryGet(url, out _);

    public static void SetMissing(string url) => Missing.Set(url, true);

    public static void Clear()
    {
        Entries.Clear();
        Missing.Clear();
    }
}
