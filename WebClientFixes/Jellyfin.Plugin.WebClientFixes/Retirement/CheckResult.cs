using System.Collections.Generic;

namespace Jellyfin.Plugin.WebClientFixes.Retirement;

/// <summary>What a device reports when it checks a fix.</summary>
public static class CheckResult
{
    /// <summary>The situation behind the bug came up, and Jellyfin handled it by itself.</summary>
    public const string Clean = "clean";

    /// <summary>The bug happened.</summary>
    public const string Bug = "bug";

    /// <summary>native-subtitles: Jellyfin's own "Auto" still picks the browser's renderer in Chromium.</summary>
    public const string Native = "native";

    /// <summary>native-subtitles: Jellyfin's own "Auto" now picks its subtitle element in Chromium.</summary>
    public const string JellyfinOwn = "jellyfin-own";

    public static readonly IReadOnlyList<string> All = new[] { Clean, Bug, Native, JellyfinOwn };
}
