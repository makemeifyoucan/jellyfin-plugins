using System;
using System.Collections.Concurrent;
using System.IO;
using System.Linq;
using System.Reflection;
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
using Microsoft.AspNetCore.Mvc.Controllers;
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
/// With any item, a song or a book too, Jellyfin also deletes files whose names only begin with its own: <see cref="NamedAfter"/>
/// keeps those, here and in what is taken for the video's.
/// Not checked after an upgrade: a Jellyfin that fixed either gives no folder, or no such file, and nothing is done.
/// </summary>
public sealed class DeleteFolderFilter : IAsyncActionFilter
{
    public const string FixId = "delete-folder";

    // Every file, hidden ones and links too; a folder that can't be read is an error.
    private static readonly EnumerationOptions Everything = new() { RecurseSubdirectories = true, AttributesToSkip = 0, IgnoreInaccessible = false };

    // BookResolver.cs 17, private there.
    private static readonly string[] _books = [".azw", ".azw3", ".cb7", ".cbr", ".cbt", ".cbz", ".epub", ".mobi", ".pdf"];

    // One delete at a time in a folder: the mark is on the item every request shares, and one refused takes its own off again.
    // A small object stays for each folder something was deleted from.
    private readonly ConcurrentDictionary<string, SemaphoreSlim> _turns = new(StringComparer.Ordinal);
    private readonly Lazy<bool> _names = new(DeletingFileSystem.Install); // once: Jellyfin has set its own by the first delete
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
        // Next to the action: no other plugin's filter runs between the mark and the delete, where the library could forget the
        // item, and one on DeleteItems sees all the ids, which this one hands on one at a time.
        options.Conventions.Add(new OnAction<DeleteFolderFilter>("Library", "DeleteItem", int.MaxValue));
        options.Conventions.Add(new OnAction<DeleteFolderFilter>("Library", "DeleteItems", int.MaxValue));
    }

    public async Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        if (!Plugin.Config.FixDeleteFolder || FixRetirement.ModeNow(FixId) is null)
        {
            await next().ConfigureAwait(false);
            return;
        }

        var by = context.HttpContext.User;
        var arguments = context.ActionArguments;
        if (arguments.TryGetValue("ids", out var many) && many is Guid[] { Length: > 0 } ids)
        {
            // DeleteItems, run for one id at a time, as its own loop takes them (LibraryController.cs 424-441): the library
            // forgets items as it takes in others (LibraryManager.cs 181), and a mark set long before with them.
            foreach (var id in ids[..^1])
            {
                IActionResult? answer = null;
                await Delete(id, by, () => Task.FromResult(answer = RunFor(id, context))).ConfigureAwait(false);
                if (answer is not NoContentResult)
                {
                    context.Result = answer; // refused, or not found: Jellyfin's loop ends there too
                    return;
                }
            }

            arguments["ids"] = ids[^1..];
            await Delete(ids[^1], by, () => next()).ConfigureAwait(false);
            arguments["ids"] = ids;
        }
        else if (arguments.TryGetValue("itemId", out var one) && one is Guid id)
        {
            await Delete(id, by, () => next()).ConfigureAwait(false);
        }
        else
        {
            await next().ConfigureAwait(false);
        }
    }

    private static IActionResult RunFor(Guid id, ActionExecutingContext context)
        => (IActionResult)((ControllerActionDescriptor)context.ActionDescriptor).MethodInfo.Invoke(context.Controller, BindingFlags.DoNotWrapExceptions, null, [new[] { id }], null)!; // not async

    // Runs Jellyfin's delete of an item in its folder's turn: what two items share goes with the last, which sees the first gone.
    private async Task Delete(Guid id, ClaimsPrincipal by, Func<Task> delete)
    {
        if (_library.GetItemById(id) is not { IsFolder: false, ContainingFolderPath: { } folder })
        {
            await delete().ConfigureAwait(false);
            return;
        }

        var turn = _turns.GetOrAdd(folder, _ => new SemaphoreSlim(1));
        await turn.WaitAsync().ConfigureAwait(false);
        try
        {
            await DeleteItem(id, by, delete).ConfigureAwait(false);
        }
        finally
        {
            turn.Release();
        }
    }

    // By its own files' names, a video marked for it where its folder holds others' files.
    private async Task DeleteItem(Guid id, ClaimsPrincipal by, Func<Task> delete)
    {
        var item = _library.GetItemById(id); // asked for again after the wait, as it is now
        if (item is null or { Path: null or "" })
        {
            await delete().ConfigureAwait(false);
            return;
        }

        _ = _names.Value;
        var names = new NamedAfter(item, f => IsOther(item, f));
        var marked = false;
        try
        {
            if (item is Video)
            {
                marked = await DeleteVideo(id, names, Run).ConfigureAwait(false);
            }
            else
            {
                await Run().ConfigureAwait(false);
            }
        }
        finally
        {
            if ((marked || names.KeptSome) && !Path.Exists(item.Path))
            {
                var what = marked ? "deleted a video alone, and kept the other files in its folder" : "kept files whose names only begin with the deleted one's";
                _log.Record(FixId, by.FindFirstValue(Claims.Device), by.FindFirstValue(Claims.Client), what);
            }
        }

        async Task Run()
        {
            DeletingFileSystem.Delete(names);
            await delete().ConfigureAwait(false);
        }
    }

    // Whether a file beside an item is another item, which may have files named after it: any media, but a cue sheet, which
    // Jellyfin makes no item of (AudioResolver.cs 99-103), and beside a book any book. A video's own sound can't be told from a
    // song (MediaInfoResolver takes both as sound), so what is named after that stays, as the sound itself does.
    private bool IsOther(BaseItem item, string file) => Path.GetExtension(file).ToLowerInvariant() is var extension
        && (item is Book or AudioBook && _books.Contains(extension) || (extension != ".cue" && IsMedia(file)));

    // Whether it was marked.
    private async Task<bool> DeleteVideo(Guid id, NamedAfter names, Func<Task> delete)
    {
        var others = _library.GetItemById(id) is Video looked && TakesOthers(looked, names);
        // And after the look, which can take long: the library may have forgotten the item meanwhile (LibraryManager.cs 181), and
        // the one in memory now is the one Jellyfin deletes. Marked by a scan, it needs nothing here.
        if (!others || _library.GetItemById(id) is not Video { IsInMixedFolder: false } video)
        {
            await delete().ConfigureAwait(false);
            return false;
        }

        video.IsInMixedFolder = true;
        try
        {
            await delete().ConfigureAwait(false);
            return true;
        }
        finally
        {
            if (Path.Exists(video.Path))
            {
                video.IsInMixedFolder = false; // not deleted (not allowed to, say): as the scan had it
            }
        }
    }

    // Whether deleting the video would delete its folder, and something in it that isn't the video's. Not whether the user may
    // delete it: Jellyfin asks that after this, and a "no" here that is a "yes" there would take the folder.
    private bool TakesOthers(Video video, NamedAfter names)
    {
        try
        {
            return !video.IsInMixedFolder && video.IsFileProtocol && video.GetDeletePaths().FirstOrDefault() is { IsDirectory: true, FullName: var folder }
                && folder != video.Path && Directory.Exists(folder) && HoldsOthers(folder, video, names);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not look through the folder of a video being deleted; the folder is kept");
            return true;
        }
    }

    private bool HoldsOthers(string folder, Video video, NamedAfter names)
    {
        string[] own =
        [
            // What Jellyfin deletes with the video from a folder it shares: files (Video.cs 741), and its trickplay images there. Its sound goes
            // with the folder, and so may what is named after that.
            .. names.Own(new Video { Path = video.Path, IsInMixedFolder = true }.GetDeletePaths(), video.AudioFiles).Select(p => p.FullName),
            .. _paths.GetExtractedDataPaths(video),
            // Of a film on several discs, each disc's folder. Not what is named after a further part: Jellyfin leaves that in a
            // folder it shares, so it may be the user's.
            .. video.AdditionalParts,
            .. video.AudioFiles,
            .. video.SubtitleFiles,
            .. video.ImageInfos.Select(i => i.Path),
            Path.Combine(folder, "movie.nfo"),
        ];
        var personal = _library.GetContentType(video) is not (CollectionType.movies or CollectionType.tvshows or CollectionType.musicvideos);
        return Directory.EnumerateFiles(folder, "*", Everything).Any(file => !IsSystems(file) && !Array.Exists(own, p => IsOrIsIn(file, p))
            && (personal || (IsMedia(file) && (video.ExtraType is not null || !IsExtra(folder, file)))));
    }

    private static bool IsOrIsIn(string file, string path) => path.Length > 0 && file.StartsWith(path, StringComparison.Ordinal)
        && (file.Length == path.Length || file[path.Length] == Path.DirectorySeparatorChar);

    // As the scan tells them, .strm (a video elsewhere, by its address), disc images and .disc (a disc on a shelf) included.
    private bool IsMedia(string file) => VideoResolver.IsVideoFile(file, _naming) || VideoResolver.IsStubFile(file, _naming) || AudioFileParser.IsAudioFile(file, _naming);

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
