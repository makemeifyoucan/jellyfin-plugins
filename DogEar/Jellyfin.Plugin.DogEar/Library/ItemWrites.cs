using System;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// The plugin's writes to a book's Jellyfin item (a match from the scheduled scan, new books or Identify; an admin's
/// edit or cover; an edit put back after a rename): one at a time, each made on the item as Jellyfin has it then. The
/// index's items are objects read when it was built, as every query's are (Jellyfin reads each row into a new object:
/// `Jellyfin.Server.Implementations/Item/BaseItemRepository.Querying.cs:103`), and a save writes the whole object back,
/// its image rows, provider ids and locks included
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
    /// plugin's writes running. What <paramref name="write"/> records with the plugin about it (a cover's record, the
    /// edits a match replaces) goes in the same write, so another write sees both or neither.
    /// </summary>
    public static async Task<T> RunAsync<T>(ILibraryManager library, BaseItem item, Func<BaseItem, Task<T>> write)
    {
        await Lock.WaitAsync().ConfigureAwait(false);
        try
        {
            // An item Jellyfin can't read back (removed meanwhile) is written as it was given, as before this read.
            return await write(library.RetrieveItem(item.Id) ?? item).ConfigureAwait(false);
        }
        finally
        {
            Lock.Release();
        }
    }

    /// <inheritdoc cref="RunAsync{T}"/>
    public static Task RunAsync(ILibraryManager library, BaseItem item, Func<BaseItem, Task> write) =>
        RunAsync(library, item, async current =>
        {
            await write(current).ConfigureAwait(false);
            return true;
        });
}
