namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Provider id keys stored on items.
/// </summary>
public static class ProviderKeys
{
    /// <summary>Audible ASIN.</summary>
    public const string Audible = "Audible";

    /// <summary>"source:id" of the match this plugin chose, so a refresh re-uses it.</summary>
    public const string Match = "AudiobooksMatch";

    /// <summary>
    /// The match's narrators, on the folder of a book of several files: Jellyfin keeps no people for one. Written and read by
    /// <see cref="BookMetadataService"/> (NarratorLines, NarratorsOn).
    /// </summary>
    public const string Narrators = "AudiobooksNarrators";

    public const string Isbn = "ISBN";
}
