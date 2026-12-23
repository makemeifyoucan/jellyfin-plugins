using System;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Common.Extensions;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// The plugin's writes to a book's Jellyfin item (a match from the scheduled scan, new books or Identify; an admin's
/// edit or cover; an edit put back after a rename): one at a time, each made on the item as Jellyfin has it then. The
/// index's items are objects read when it was built, as every query's are (Jellyfin reads each row into a new object:
/// 12.4, `Jellyfin.Server.Implementations/Item/BaseItemRepository.Querying.cs:103`), and a save writes the whole object
/// back, its image rows, provider ids and locks included
/// (`Jellyfin.Server.Implementations/Item/ItemPersistenceService.cs:350-358`, `:479-486`), so a write made on an object
/// read before another write puts back what that one changed. What a write needs from the network (a cover) is
/// downloaded before it starts: no write waits on a download, and the writes are Jellyfin's own (database rows, image
/// files). One lock for the whole plugin, as there is one database.
/// </summary>
internal static class ItemWrites
{
    private static readonly SemaphoreSlim Lock = new(1, 1);

    /// <summary>
    /// Runs <paramref name="write"/> on the item as Jellyfin has it now (read again by its id), with no other of the
    /// plugin's writes running. What <paramref name="write"/> records with the plugin about it (the edit itself, a
    /// cover's record, the edits a match replaces) goes in the same write, so another write sees both or neither.
    /// <paramref name="ct"/> stops the wait for the other writes, and a write not started yet; once started, a write
    /// goes on whole. An item Jellyfin no longer has (removed since it was read: a rename or a move) is not written,
    /// nor is <paramref name="write"/> run: saved, it would be inserted again as a new row
    /// (`Jellyfin.Server.Implementations/Item/ItemPersistenceService.cs:344-346`, 12.4), a book with its old name in
    /// the library until a library scan removes it, which a rename's bookmarks and settings wouldn't follow. The caller
    /// gets a <see cref="ResourceNotFoundException"/> then, which Jellyfin answers an API request with as a 404
    /// (`Jellyfin.Api/Middleware/ExceptionMiddleware.cs:132`); the scheduled scan, the new-book watcher and an edit put
    /// back after a rename or a conversion log it and go on.
    /// </summary>
    public static async Task<T> RunAsync<T>(ILibraryManager library, BaseItem item, Func<BaseItem, Task<T>> write, CancellationToken ct = default)
    {
        await Lock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            ct.ThrowIfCancellationRequested();
            var current = library.RetrieveItem(item.Id)
                ?? throw new ResourceNotFoundException($"'{item.Name}' is no longer in Jellyfin's library (moved or removed since it was read): nothing written");
            return await write(current).ConfigureAwait(false);
        }
        finally
        {
            Lock.Release();
        }
    }

    /// <inheritdoc cref="RunAsync{T}"/>
    public static Task RunAsync(ILibraryManager library, BaseItem item, Func<BaseItem, Task> write, CancellationToken ct = default) =>
        RunAsync(library, item, async current =>
        {
            await write(current).ConfigureAwait(false);
            return true;
        }, ct);
}
