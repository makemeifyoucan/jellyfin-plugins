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

    /// <summary>The match's narrators, a line each, on the folder of a book of several files: Jellyfin keeps no people for one.</summary>
    public const string Narrators = "AudiobooksNarrators";

    /// <summary>The <see cref="Narrators"/> of a match that names none: it was asked.</summary>
    public const string NoNarrators = "-";

    public const string Isbn = "ISBN";
}
