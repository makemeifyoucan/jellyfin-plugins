using System;
using System.IO;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// The folder of Jellyfin's own that transcode-folder and cache-folder make in one an administrator picked, where that one
/// holds other files: .jellyfin/&lt;name&gt;. The .jellyfin above holds an empty .ignore, which keeps library scans and the
/// library monitor out (DotIgnoreIgnoreRule.cs 75-79, Jellyfin 12.4); beside Jellyfin's files, it would be deleted with them.
/// </summary>
internal static class OwnFolder
{
    private const string Above = ".jellyfin";

    /// <summary>The folder of Jellyfin's own in a folder.</summary>
    /// <param name="folder">The folder picked.</param>
    /// <param name="name">What it is for.</param>
    /// <returns>Its path.</returns>
    public static string In(string folder, string name) => Path.Combine(folder, Above, name);

    /// <summary>Whether a folder needs one in it: it holds others' files, or can't be read. One not there (a disk not mounted) holds nothing to lose.</summary>
    /// <param name="folder">The folder picked.</param>
    /// <param name="name">What it is for.</param>
    /// <param name="holdsOthers">Whether a folder holds others' files.</param>
    /// <param name="logger">Where a folder that can't be read is logged.</param>
    /// <returns>Whether it does.</returns>
    public static bool Needed(string? folder, string name, Func<string, bool> holdsOthers, ILogger logger)
    {
        if (string.IsNullOrWhiteSpace(folder) || Is(folder, name) || !Directory.Exists(folder))
        {
            return false;
        }

        try
        {
            return holdsOthers(folder);
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Web Client Fixes: could not read {Path}, picked for {Name}: taken as holding other files", folder, name);
            return true;
        }
    }

    /// <summary>Makes it, or throws.</summary>
    /// <param name="folder">The folder picked.</param>
    /// <param name="name">What it is for.</param>
    /// <returns>Its path.</returns>
    public static string Make(string folder, string name)
    {
        var own = In(folder, name);
        Directory.CreateDirectory(own);
        File.Create(Path.Combine(folder, Above, ".ignore")).Dispose();
        return own;
    }

    private static bool Is(string folder, string name)
        => Path.TrimEndingDirectorySeparator(folder).EndsWith(Path.DirectorySeparatorChar + Path.Combine(Above, name), StringComparison.Ordinal);
}
