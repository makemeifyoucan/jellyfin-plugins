using System;
using System.IO;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>Folder paths compared as Jellyfin stores them: ordinal, with or without a trailing separator.</summary>
public static class PathUtil
{
    /// <summary>The folder with one trailing separator, so a prefix test can't match a sibling ("Book 1" in "Book 10").</summary>
    public static string WithSeparator(string folder) => folder.TrimEnd('/', '\\') + Path.DirectorySeparatorChar;

    /// <summary>Whether <paramref name="path"/> starts inside <paramref name="folder"/>.</summary>
    public static bool IsUnder(string path, string folder) => path.StartsWith(WithSeparator(folder), StringComparison.Ordinal);

    /// <summary>Whether the two name the same folder, a trailing separator aside.</summary>
    public static bool Same(string a, string b) => string.Equals(a.TrimEnd('/', '\\'), b.TrimEnd('/', '\\'), StringComparison.Ordinal);
}
