namespace Jellyfin.Plugin.DogEar.Storage;

/// <summary>What reading a stored file found: the four answers every read of DogEar's own files gives.</summary>
public enum StoredAnswer
{
    /// <summary>No file: opening it threw FileNotFoundException.</summary>
    Missing,

    /// <summary>The file opened and parsed.</summary>
    Read,

    /// <summary>The file opened but doesn't parse: it is there, and broken.</summary>
    Corrupt,

    /// <summary>The file is there but can't be read for now (any other error): never taken as missing or broken.</summary>
    Unavailable,
}
