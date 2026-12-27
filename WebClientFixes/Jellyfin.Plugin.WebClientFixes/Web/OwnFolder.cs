using System;
using System.IO;
using System.Linq;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// The folder of Jellyfin's own that transcode-folder and cache-folder make in one an administrator picked, where that one
/// holds other files: .jellyfin/&lt;name&gt;. The .jellyfin above holds an empty .ignore, which keeps library scans and the
/// library monitor out (DotIgnoreIgnoreRule.cs 82-86, Jellyfin 12.4); beside Jellyfin's files, it would be deleted with them.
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
            _ = Directory.EnumerateFileSystemEntries(folder).Any(); // throws where it may not be listed: Jellyfin's own lists come back empty (ManagedFileSystem.cs 718-727)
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

    /// <summary>Whether two paths are the same folder.</summary>
    /// <param name="path">One.</param>
    /// <param name="other">The other.</param>
    /// <returns>Whether they are.</returns>
    public static bool Same(string path, string other) => string.Equals(Full(path), Full(other), Case);

    /// <summary>Whether a folder is, or holds, another. Not by IFileSystem.ContainsSubPath, which looked anywhere in the path in Jellyfin 12.0.</summary>
    /// <param name="folder">The folder; nothing (a library's unreadable link), for none.</param>
    /// <param name="other">The other; the same.</param>
    /// <returns>Whether it does.</returns>
    public static bool Holds(string? folder, string? other) => !string.IsNullOrWhiteSpace(folder) && !string.IsNullOrWhiteSpace(other) && Full(other).StartsWith(Full(folder), Case);

    private static StringComparison Case => OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;

    // Ending in one separator, so that /media doesn't hold /media2.
    private static string Full(string path)
    {
        var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
        return Path.EndsInDirectorySeparator(full) ? full : full + Path.DirectorySeparatorChar; // a disk's root keeps its own
    }

    private static bool Is(string folder, string name)
        => Full(folder).EndsWith(Path.DirectorySeparatorChar + Path.Combine(Above, name) + Path.DirectorySeparatorChar, Case);
}
