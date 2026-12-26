using System;
using System.IO;
using System.Linq;
using System.Security.Claims;
using System.Threading.Tasks;
using Emby.Naming.Audio;
using Emby.Naming.Common;
using Emby.Naming.Video;
using Jellyfin.Data.Enums;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Entities;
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
/// What is the video's: its parts, extras, artwork, subtitles and sound as Jellyfin knows them, and what is named after it.
/// In a library of films, shows or music videos, also all that is neither video nor audio (a release's notes) and a sample.
/// In any other, and one of no one type (where Jellyfin takes a home video for a film), the folder is taken as personal:
/// any other file keeps it. In doubt, or where the folder can't be read, it is kept.
/// Jellyfin's own record of such a folder, the video's parent, isn't enough: a photo beside a video doesn't show in it in a
/// library of no one type. Left as it is: a delete that isn't an app's (a timer's old recordings, RecordingsManager.cs
/// 713-720, 752-761), and one call for all that a folder holds, which leaves the folder with what is neither video nor sound.
/// Not checked after an upgrade: a Jellyfin that fixed it gives no folder here, and nothing is done.
/// </summary>
public sealed class DeleteFolderFilter : IAsyncActionFilter
{
    public const string FixId = "delete-folder";

    // Every file, hidden ones and links too; a folder that can't be read is an error.
    private static readonly EnumerationOptions Everything = new() { RecurseSubdirectories = true, AttributesToSkip = 0, IgnoreInaccessible = false };

    private readonly ILibraryManager _library;
    private readonly NamingOptions _naming;
    private readonly FixLog _log;
    private readonly ILogger<DeleteFolderFilter> _logger;

    public DeleteFolderFilter(ILibraryManager library, NamingOptions naming, FixLog log, ILogger<DeleteFolderFilter> logger)
    {
        _library = library;
        _naming = naming;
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

    public async Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        if (!Plugin.Config.FixDeleteFolder || FixRetirement.ModeNow(FixId) is null)
        {
            await next().ConfigureAwait(false);
            return;
        }

        // DeleteItem's itemId, or DeleteItems' ids.
        var ids = context.ActionArguments.Values.SelectMany(v => v switch { Guid id => [id], Guid[] several => several, _ => Array.Empty<Guid>() });
        var marked = ids.Distinct().Select(i => _library.GetItemById(i)).OfType<Video>().Where(TakesOthers).ToList();
        foreach (var video in marked)
        {
            video.IsInMixedFolder = true;
        }

        await next().ConfigureAwait(false);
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

    // Whether deleting the video would delete its folder, and something in it that isn't the video's.
    private bool TakesOthers(Video video)
    {
        try
        {
            // A disc's folder (DVD, Blu-ray) is the video itself.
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
        // Files, and of a film on several discs, each disc's folder. GetExtras gives the film's other versions too, which it
        // owns (LibraryManager.cs 2477): those have no ExtraType.
        string[] known =
        [
            video.Path,
            Path.Combine(folder, "movie.nfo"),
            .. video.AdditionalParts,
            .. video.AudioFiles,
            .. video.SubtitleFiles,
            .. video.ImageInfos.Select(i => i.Path),
            .. video.GetExtras().Where(e => e.ExtraType is not null).Select(e => e.Path),
        ];
        var own = known.Where(p => !string.IsNullOrEmpty(p)).ToList();
        var personal = _library.GetContentType(video) is not (CollectionType.movies or CollectionType.tvshows or CollectionType.musicvideos);
        var name = Path.GetFileNameWithoutExtension(video.Path);
        return Directory.EnumerateFiles(folder, "*", Everything).Any(file => !own.Exists(p => IsOrIsIn(file, p)) && !IsSystems(file)
            && (personal
                ? IsMedia(file) || !IsNamedAfter(name, Path.GetRelativePath(folder, file))
                : IsMedia(file) && ExtraRuleResolver.GetExtraInfo(file, _naming).ExtraType != ExtraType.Sample));
    }

    private static bool IsOrIsIn(string file, string path) => file.StartsWith(path, StringComparison.Ordinal)
        && (file.Length == path.Length || file[path.Length] == Path.DirectorySeparatorChar);

    // As the scan tells them, .strm (a video elsewhere, by its address) and disc images included.
    private bool IsMedia(string file) => VideoResolver.IsVideoFile(file, _naming) || AudioFileParser.IsAudioFile(file, _naming);

    // The video's own file beside it (Name.srt, Name-poster.jpg) or in a folder of its own (Name.trickplay).
    private static bool IsNamedAfter(string name, string relative)
        => relative.StartsWith(name + ".", StringComparison.OrdinalIgnoreCase) || relative.StartsWith(name + "-", StringComparison.OrdinalIgnoreCase);

    // What a Mac, Windows and a Synology leave in folders. Not ILibraryManager.IgnoreFile: it takes in what the user hid from
    // Jellyfin too.
    private static bool IsSystems(string file)
        => Path.GetFileName(file) is ".DS_Store" or "Thumbs.db" or "desktop.ini"
            || Path.GetFileName(file).StartsWith("._", StringComparison.Ordinal)
            || file.Contains("/@eaDir/", StringComparison.Ordinal);
}
