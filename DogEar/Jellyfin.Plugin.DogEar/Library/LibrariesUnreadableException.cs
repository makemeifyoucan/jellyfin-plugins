using System;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Jellyfin couldn't say which libraries there are (with none read before), which ones a user can open, or whether a user
/// may see a book (R4). Passed on as a failure where an empty answer would be kept or acted on: a request answers 503,
/// not a 404 that the device scripts remember as "not a book", nor an empty list. Logged at Warning where it is thrown.
/// </summary>
public sealed class LibrariesUnreadableException : Exception
{
    /// <summary>What a request answers (503).</summary>
    public const string Reason = "DogEar couldn't read Jellyfin's libraries just now; try again in a minute";

    public LibrariesUnreadableException()
        : base(Reason)
    {
    }

    public LibrariesUnreadableException(string message)
        : base(message)
    {
    }

    public LibrariesUnreadableException(string message, Exception innerException)
        : base(message, innerException)
    {
    }
}
