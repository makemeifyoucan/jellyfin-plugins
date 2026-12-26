using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Model.IO;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Has Jellyfin list a book's new files, once a job has changed them: at once (<see cref="ListAsync"/>), or when it next
/// looks at the folder (<see cref="Report"/>). Told of a change, Jellyfin waits LibraryMonitorDelay (60 s) before it looks,
/// and starts the wait again at every other change it is told of (`FileRefresher.cs` v12.4 lines 63-85). What was heard in
/// between was undone, as everyone's place moves to the new files only once they are listed
/// (dogear-bug-listening-before-rescan-undone).
/// </summary>
public sealed class FolderListing
{
    private readonly ILibraryManager _library;
    private readonly ILibraryMonitor _monitor;
    private readonly IFileSystem _fileSystem;
    private readonly ILogger<FolderListing> _logger;

    public FolderListing(ILibraryManager library, ILibraryMonitor monitor, IFileSystem fileSystem, ILogger<FolderListing> logger)
    {
        _library = library;
        _monitor = monitor;
        _fileSystem = fileSystem;
        _logger = logger;
    }

    /// <summary>
    /// Gets or sets how long Jellyfin gets to list the new files, before 2 s for each of them (tests shorten it). Each is
    /// read with ffprobe and looked up online, which a source that is down holds up: 100 files took 36 s, live.
    /// </summary>
    public static TimeSpan Limit { get; set; } = TimeSpan.FromMinutes(2);

    /// <summary>
    /// Raised as Jellyfin lists a new item, before it first reads the item (LibraryManager.CreateItems, `LibraryManager.cs`
    /// v12.4 lines 2504-2520). Ids put on it are looked up once they are saved: in a folder inside the book's, Jellyfin
    /// reads the item from its database again before that (Folder.RefreshChildMetadata, `Folder.cs` v12.4 lines 865-868).
    /// </summary>
    public event EventHandler<ItemChangeEventArgs> Added
    {
        add => _library.ItemAdded += value;
        remove => _library.ItemAdded -= value;
    }

    /// <summary>
    /// Has Jellyfin look at the book's folder now, as its own scan does (Folder.ValidateChildren): the files gone from it are
    /// taken out of the library, and the new ones (<paramref name="files"/>: all the book has) added and read. Returns once
    /// that is done, has failed or has taken too long (<see cref="Limit"/>): whether they are listed is the caller's to see.
    /// </summary>
    public async Task ListAsync(string folder, IReadOnlyList<string> files, CancellationToken ct)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(Limit + TimeSpan.FromSeconds(2 * files.Count));
        try
        {
            // Only the book's own files are read again, not what else is beside them.
            var options = new MetadataRefreshOptions(new DirectoryService(_fileSystem)) { RefreshPaths = files.ToArray() };

            // WaitAsync: while a library scan runs, the look waits its turn in one queue with it, and there Jellyfin sees that
            // it was given up only as its turn comes (`LimitedConcurrencyLibraryScheduler.cs` v12.4, ProcessItem).
            Task LookAt(Folder at, bool recursive) =>
                at.ValidateChildren(new Progress<double>(), options, recursive, allowRemoveRoot: false, limit.Token).WaitAsync(limit.Token);

            if (FolderAt(FolderAbove(folder, files)) is { } above)
            {
                await LookAt(above, recursive: false).ConfigureAwait(false);
            }

            if (FolderAt(folder) is { } own)
            {
                await LookAt(own, recursive: true).ConfigureAwait(false);
            }
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "DogEar couldn't have Jellyfin list the new files of {Folder} at once", folder);
        }
    }

    /// <summary>
    /// Tells Jellyfin a folder changed. <paramref name="newFiles"/>: the new files in it; none when its old ones came back,
    /// which Jellyfin lists where it did. A failure is only logged: the next library scan finds the files.
    /// </summary>
    public void Report(string folder, IReadOnlyList<string>? newFiles = null)
    {
        try
        {
            _monitor.ReportFileSystemChanged((newFiles is null ? null : FolderAbove(folder, newFiles)) ?? folder);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "DogEar couldn't tell Jellyfin that {Folder} changed: the next library scan finds it", folder);
        }
    }

    // The folder above, when these are one file straight in the folder. Such a folder is no folder to Jellyfin, but that file,
    // listed in the folder above (`AudioResolver.cs` v12.4 lines 170-184): found by looking there. Looked for in the book's own folder, listed until then for the several
    // files it had, it would be deleted with that folder at the next scan, and added anew.
    private static string? FolderAbove(string folder, IReadOnlyList<string> files) =>
        files.Count == 1 && PathUtil.Same(Path.GetDirectoryName(files[0]) ?? string.Empty, folder) ? Path.GetDirectoryName(folder) : null;

    // By its id: Jellyfin keeps one object for a folder, with the list of what is in it.
    private Folder? FolderAt(string? path) =>
        !string.IsNullOrEmpty(path) && _library.FindByPath(path, true) is { } found ? _library.GetItemById(found.Id) as Folder : null;
}
