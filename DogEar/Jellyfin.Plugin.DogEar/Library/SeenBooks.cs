using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// The books as <see cref="RenameTracker"/>'s last pass left them, for a change an admin makes to one between two passes
/// (<see cref="BookService.RecordWaits"/>): which record left behind can be that book's. Never changed once made: requests
/// read it while a pass runs.
/// </summary>
/// <param name="Since">The books that were there, by their ids: since when, or null for one there all along.</param>
/// <param name="Paths">Where they were.</param>
/// <param name="Waiting">Where the books were that are gone, and wait for Jellyfin to read the files of one they may be now.</param>
/// <param name="MayBe">The books those may be, by their ids, each with where those were that it may be.</param>
internal sealed record SeenBooks(IReadOnlyDictionary<Guid, DateTime?> Since, IReadOnlySet<string> Paths, IReadOnlySet<string> Waiting, IReadOnlyDictionary<Guid, IReadOnlySet<string>> MayBe)
{
    /// <summary>Whether a book can be one that was elsewhere before: a new one, not one that was there all along beside it.</summary>
    public bool CanHaveMoved(Guid book) => !Since.TryGetValue(book, out var since) || (since is { } came && DateTime.UtcNow - came < RenameTracker.Recent);
}
