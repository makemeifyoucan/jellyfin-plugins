namespace Jellyfin.Plugin.WebClientFixes.Retirement;

/// <summary>What a device reports when it checks a fix.</summary>
public static class CheckResult
{
    /// <summary>The situation behind the bug came up, and Jellyfin handled it by itself.</summary>
    public const string Clean = "clean";

    /// <summary>The bug happened.</summary>
    public const string Bug = "bug";

    /// <summary>One look settled it: Jellyfin handles the bug by itself, so a fix one look settles (it has a <see cref="FixInfo.Waiting"/>) retires without a watch, once enough people's devices say so (<see cref="FixState.Agreed"/>).</summary>
    public const string Fixed = "fixed";

    /// <summary>
    /// A report's result as retirement takes it, or null for none it knows. A device keeps the script it loaded until
    /// its page reloads, and scripts up to 0.17.0 sent native-subtitles' look as "native" (the bug) or "jellyfin-own" (fixed).
    /// </summary>
    public static string? Read(string? result) => result switch
    {
        Clean or Bug or Fixed => result,
        "native" => Bug,
        "jellyfin-own" => Fixed,
        _ => null
    };
}
