using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>What listening.json holds.</summary>
public sealed class ListeningData
{
    public Dictionary<Guid, UserListening> Users { get; set; } = new();

    /// <summary>Gets or sets each book's first file, so its history can follow it through a rename (as bookmarks do).</summary>
    public Dictionary<Guid, BookFile> Books { get; set; } = new();
}

/// <summary>One user's listening history.</summary>
public sealed class UserListening
{
    /// <summary>Gets or sets the seconds listened per UTC hour ("yyyyMMddHH") and book: hours, so a day can be counted in the
    /// listener's own time zone.</summary>
    public Dictionary<string, Dictionary<Guid, int>> Hours { get; set; } = new();

    /// <summary>Gets or sets when each book turned finished (UTC), oldest first.</summary>
    public Dictionary<Guid, List<DateTime>> Finished { get; set; } = new();

    /// <summary>
    /// Gets or sets how much of each finished book was heard since it last turned finished: seconds of the book (at 2×,
    /// a minute listened is two), so a listen again counts the same at any speed.
    /// </summary>
    public Dictionary<Guid, double> SinceFinished { get; set; } = new();
}

/// <summary>A book's first file, by size and lower-case name (see <see cref="Library.FileKey"/>).</summary>
public sealed class BookFile : FileBound
{
}
