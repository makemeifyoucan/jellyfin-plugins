using System;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// A source couldn't be asked: it timed out, refused or failed the request, or its answer couldn't be read. Not the same
/// as an answer that it doesn't know the book: nothing may be concluded from it.
/// </summary>
public sealed class SourceUnavailableException : Exception
{
    public SourceUnavailableException(string message, Exception? innerException = null)
        : base(message, innerException)
    {
    }
}
