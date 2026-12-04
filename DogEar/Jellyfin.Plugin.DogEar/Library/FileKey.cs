using System;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Identifies an audio file independently of its path, so data can follow it through a rename or move.
/// Jellyfin derives item ids from the path, so a renamed folder produces brand-new items.
/// Size is the main key (audiobook files are large and practically unique); the file name breaks ties.
/// </summary>
public sealed record FileKey(long Size, string Name)
{
    public static FileKey? From(long? size, string? path)
    {
        if (size is not > 0 || string.IsNullOrEmpty(path))
        {
            return null;
        }

        return new FileKey(size.Value, System.IO.Path.GetFileName(path).ToLowerInvariant());
    }

    /// <summary>The key stored as a size and a lower-case name; null when either is missing.</summary>
    public static FileKey? Of(long? size, string? name) => size is > 0 && name is not null ? new FileKey(size.Value, name) : null;

    public bool SameFile(FileKey other) => other.Size == Size && string.Equals(other.Name, Name, StringComparison.Ordinal);
}
