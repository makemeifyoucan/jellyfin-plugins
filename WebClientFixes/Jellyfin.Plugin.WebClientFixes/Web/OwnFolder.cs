using System;
using System.IO;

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

    /// <summary>Whether a folder is one of these.</summary>
    /// <param name="folder">The folder.</param>
    /// <param name="name">What it would be for.</param>
    /// <returns>Whether it is.</returns>
    public static bool Is(string folder, string name)
        => Path.TrimEndingDirectorySeparator(folder).EndsWith(Path.DirectorySeparatorChar + Path.Combine(Above, name), StringComparison.Ordinal);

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
}
