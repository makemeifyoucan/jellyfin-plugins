using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Claims;
using System.Threading;
using System.Threading.Tasks;
using Emby.Naming.Audio;
using Emby.Naming.Common;
using Emby.Naming.Video;
using Jellyfin.Data.Enums;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.IO;
using MediaBrowser.Controller.Library;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// delete-folder, on the server alone (jellyfin #18919). Deleting a video deletes the folder it is in, with everything
/// in it and below, when Jellyfin found no other video beside it: Video.GetDeletePaths (MediaBrowser.Controller/Entities/
/// Video.cs 727-742, Jellyfin 12.4) gives that folder unless the video is IsInMixedFolder, which the scan sets by the
/// videos of that folder alone (MovieResolver.cs 287, 488), and LibraryManager.DeleteItem (585-593) deletes it. Videos and
/// photos in its subfolders, photos beside it and the film's other versions go too. Seen live on 12.4 with no plugin.
/// Here, an MVC action filter on the two actions apps delete with (LibraryController.DeleteItem and DeleteItems, put
/// there by <see cref="Register"/>): where the folder holds something that isn't the video's, the video is marked
/// IsInMixedFolder for the delete, on the item the library keeps in memory, which the action takes from there too.
/// Jellyfin then deletes the file and what is named after it (BaseItem.GetDeletePaths, 2632-2652), as it does for one of
/// several videos in a folder. A folder of the video's own goes whole, as before.
/// What is the video's: what Jellyfin deletes with it from a folder it shares; its parts, artwork, subtitles and sound as
/// Jellyfin knows them. In a library of films, shows or music videos, also its extras and samples,
/// and all that is neither video nor audio (a release's notes). In any other, and one of no one type (where Jellyfin takes
/// a home video for a film), the folder is taken as personal: any other file keeps it. In doubt, or where the folder can't
/// be read, it is kept.
/// Jellyfin's own record of such a folder, the video's parent, isn't enough: a photo beside a video doesn't show in it in a
/// library of no one type. Left as it is: a disc's folder (one with a VIDEO_TS or BDMV in it), which Jellyfin takes for the
/// video itself, and deletes marked or not; and a delete that isn't an app's (a timer's old recordings, RecordingsManager.cs
/// 713-720, 752-761).
/// Not checked after an upgrade: a Jellyfin that fixed it gives no folder here, and nothing is done.
/// </summary>
public sealed class DeleteFolderFilter : IAsyncActionFilter, IDisposable
{
    public const string FixId = "delete-folder";

    // Every file, hidden ones and links too; a folder that can't be read is an error.
    private static readonly EnumerationOptions Everything = new() { RecurseSubdirectories = true, AttributesToSkip = 0, IgnoreInaccessible = false };

    // One delete at a time: the mark is on the item every request shares, and one refused takes its own off again.
    private readonly SemaphoreSlim _turn = new(1);
    private readonly ILibraryManager _library;
    private readonly NamingOptions _naming;
    private readonly IPathManager _paths;
    private readonly FixLog _log;
    private readonly ILogger<DeleteFolderFilter> _logger;

    public DeleteFolderFilter(ILibraryManager library, NamingOptions naming, IPathManager paths, FixLog log, ILogger<DeleteFolderFilter> logger)
    {
        _library = library;
        _naming = naming;
        _paths = paths;
        _log = log;
        _logger = logger;
    }

    /// <summary>Puts the filter on Jellyfin's two delete actions alone, so other actions don't pay for it.</summary>
    /// <param name="options">The MVC options, as the plugin's services configure them.</param>
    public static void Register(MvcOptions options)
    {
        options.Conventions.Add(new OnAction<DeleteFolderFilter>("Library", "DeleteItem"));
        options.Conventions.Add(new OnAction<DeleteFolderFilter>("Library", "DeleteItems"));
    }

    public void Dispose() => _turn.Dispose();

    public async Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        // DeleteItem's itemId, or DeleteItems' ids; none with the fix off.
        Guid[] ids = !Plugin.Config.FixDeleteFolder || FixRetirement.ModeNow(FixId) is null ? []
            : [.. context.ActionArguments.Values.SelectMany(v => v switch { Guid id => [id], Guid[] several => several, _ => Array.Empty<Guid>() })];
        if (ids.Length == 0)
        {
            await next().ConfigureAwait(false);
            return;
        }

        await _turn.WaitAsync().ConfigureAwait(false);
        try
        {
            var marked = await Delete(ids, next).ConfigureAwait(false);
            var user = context.HttpContext.User;
            foreach (var video in marked)
            {
                if (Path.Exists(video.Path))
                {
                    video.IsInMixedFolder = false; // not deleted (not allowed to, say): as the scan had it
                }
                else
                {
                    _log.Record(FixId, user.FindFirstValue(Claims.Device), user.FindFirstValue(Claims.Client), "deleted a video alone, and kept the other files in its folder");
                }
            }
        }
        finally
        {
            _turn.Release();
        }
    }

    // Runs the action with the videos marked that need it, and returns them. Each is looked at first, and again as its turn
    // comes: what is in its folder by then counts, and the library forgets items as it takes in others (LibraryManager.cs
    // 181), a mark with them. Not as its turn comes alone: another plugin's listener that throws keeps the event from this one.
    private async Task<IEnumerable<Video>> Delete(Guid[] ids, ActionExecutionDelegate next)
    {
        var marked = new Dictionary<Guid, Video>();
        void Look(Guid id)
        {
            if (_library.GetItemById(id) is not Video video)
            {
                return;
            }

            if (marked.Remove(id, out var before))
            {
                before.IsInMixedFolder = false;
            }

            if (TakesOthers(video))
            {
                video.IsInMixedFolder = true;
                marked[id] = video;
            }
        }

        // Raised at the end of each delete, before the action asks for the next item.
        void OnRemoved(object? sender, ItemChangeEventArgs e)
        {
            var at = Array.IndexOf(ids, e.Item.Id);
            if (at >= 0 && at + 1 < ids.Length)
            {
                Look(ids[at + 1]);
            }
        }

        foreach (var id in Enumerable.Reverse(ids)) // the first, whose turn comes first, last
        {
            Look(id);
        }

        _library.ItemRemoved += OnRemoved;
        try
        {
            await next().ConfigureAwait(false);
        }
        finally
        {
            _library.ItemRemoved -= OnRemoved;
        }

        return marked.Values;
    }

    // Whether deleting the video would delete its folder, and something in it that isn't the video's.
    private bool TakesOthers(Video video)
    {
        try
        {
            return !video.IsInMixedFolder && video.IsFileProtocol && video.GetDeletePaths().FirstOrDefault() is { IsDirectory: true, FullName: var folder }
                && folder != video.Path && Directory.Exists(folder) && HoldsOthers(folder, video);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not look through the folder of a video being deleted; the folder is kept");
            return true;
        }
    }

    private bool HoldsOthers(string folder, Video video)
    {
        string[] own =
        [
            // What Jellyfin deletes with the video from a folder it shares: files (Video.cs 741), and its trickplay images there.
            .. new Video { Path = video.Path, IsInMixedFolder = true }.GetDeletePaths().Select(p => p.FullName),
            .. _paths.GetExtractedDataPaths(video),
            .. video.AdditionalParts, // of a film on several discs, each disc's folder
            .. video.AudioFiles,
            .. video.SubtitleFiles,
            .. video.ImageInfos.Select(i => i.Path),
            Path.Combine(folder, "movie.nfo"),
        ];
        var personal = _library.GetContentType(video) is not (CollectionType.movies or CollectionType.tvshows or CollectionType.musicvideos);
        return Directory.EnumerateFiles(folder, "*", Everything).Any(file => !IsSystems(file) && !Array.Exists(own, p => IsOrIsIn(file, p))
            && (personal || (IsMedia(file) && !(video.ExtraType is null && IsExtra(folder, file)))));
    }

    private static bool IsOrIsIn(string file, string path) => path.Length > 0 && file.StartsWith(path, StringComparison.Ordinal)
        && (file.Length == path.Length || file[path.Length] == Path.DirectorySeparatorChar);

    // As the scan tells them, .strm (a video elsewhere, by its address) and disc images included.
    private bool IsMedia(string file) => VideoResolver.IsVideoFile(file, _naming) || AudioFileParser.IsAudioFile(file, _naming);

    // An extra or a sample, where the scan looks for a film's: in its folder, or in one of extras right below (LibraryManager.cs
    // 3453-3480); an extra has none itself. By name, not from the library, which forgets a film's extras once one of its versions is deleted.
    private bool IsExtra(string folder, string file)
        => Path.GetDirectoryName(Path.GetRelativePath(folder, file)) is { } below && (below.Length == 0 || _naming.AllExtrasTypesFolderNames.ContainsKey(below))
            && ExtraRuleResolver.GetExtraInfo(file, _naming, folder).ExtraType is not null;

    // What a Mac, Windows and a Synology leave in folders. Not ILibraryManager.IgnoreFile: it takes in what the user hid from
    // Jellyfin too.
    private static bool IsSystems(string file)
        => Path.GetFileName(file) is ".DS_Store" or "Thumbs.db" or "desktop.ini"
            || Path.GetFileName(file).StartsWith("._", StringComparison.Ordinal)
            || file.Contains("/@eaDir/", StringComparison.Ordinal);
}
