using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Emby.Naming.Common;
using Jellyfin.Data.Events;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Configuration;
using MediaBrowser.Model.IO;
using MediaBrowser.Model.Tasks;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// cache-folder, on the server alone (jellyfin #9785). Clean Cache Directory, daily, deletes every file over 30 days old in
/// the cache path and all below, whoever put it there (DeleteCacheFileTask.cs 78-150, Jellyfin 12.4): with a media folder
/// picked (Dashboard › General) or given to the server (JELLYFIN_CACHE_DIR, Docker's /cache), or one above it, the media
/// goes; with Jellyfin's metadata kept in it, the artwork (jellyfin #15849). Seen live on 12.4 with no plugin.
/// Here, before the task and as another path is saved, a folder that holds others' files gives way to a folder of Jellyfin's
/// own in it (<see cref="Own"/>), on the disk that was picked, and the task then cleans only that one.
/// A path being picked holds others' files where Jellyfin never used it as its cache (its marker isn't there) and anything
/// is in it. One in use can't be told so: plugins and graphics drivers keep files of any name in the cache too. It does
/// where a library, or Jellyfin's data, settings or metadata, is in it, or a video, song or book that isn't a transcode.
/// Before the task: ITaskManager.TaskExecuting, raised on the task's thread before it reads the path (ScheduledTaskWorker.cs
/// 314). Saving the settings moves the path in use (BaseConfigurationManager.cs 159-179 and 202-231). Another path is saved
/// by ConfigurationController.UpdateConfiguration alone, which this filters (ConfigurationController.cs 65).
/// Known limit: other files (photos, papers) in a folder in use as the cache, where no library has them, are still deleted.
/// Not checked after an upgrade: a Jellyfin that deletes only its own files looks the same before it does.
/// </summary>
public sealed class CacheFolder : IHostedService, IAsyncActionFilter
{
    public const string FixId = "cache-folder";

    private const string CleanTask = "DeleteCacheFiles"; // DeleteCacheFileTask's Key
    private const string Marker = ".jellyfin-cache"; // Jellyfin's, in every folder used as its cache (BaseApplicationPaths.cs 91)
    private const string OwnName = "cache"; // the folder's, in .jellyfin (OwnFolder)

    // BookResolver.cs 17.
    private static readonly string[] _books = [".azw", ".azw3", ".cb7", ".cbr", ".cbt", ".cbz", ".epub", ".mobi", ".pdf"];

    private readonly IServerConfigurationManager _config;
    private readonly ILibraryManager _library;
    private readonly IFileSystem _files;
    private readonly ITaskManager _tasks;
    private readonly HashSet<string> _media;
    private readonly FixLog _log;
    private readonly ILogger<CacheFolder> _logger;

    public CacheFolder(IServerConfigurationManager config, ILibraryManager library, IFileSystem files, ITaskManager tasks, NamingOptions naming, FixLog log, ILogger<CacheFolder> logger)
    {
        _config = config;
        _library = library;
        _files = files;
        _tasks = tasks;
        _log = log;
        _logger = logger;
        _media = new HashSet<string>([.. naming.VideoFileExtensions, .. naming.AudioFileExtensions, .. _books], StringComparer.OrdinalIgnoreCase);
        _media.Remove(".bin"); // also graphics drivers' caches, which XDG_CACHE_HOME can put here
    }

    private static bool IsOn => FixRetirement.ModeNow(FixId) is not null;

    /// <summary>Adds it: one instance, at the task's event and on the action that saves the settings.</summary>
    /// <param name="services">The server's services.</param>
    public static void Register(IServiceCollection services)
    {
        services.AddSingleton<CacheFolder>();
        services.AddHostedService(sp => sp.GetRequiredService<CacheFolder>());
        services.Configure<MvcOptions>(o => o.Conventions.Add(new OnAction<CacheFolder>("Configuration", "UpdateConfiguration")));
    }

    /// <summary>The folder of Jellyfin's own in a folder that holds other files.</summary>
    /// <param name="folder">The folder picked.</param>
    /// <returns>Its path.</returns>
    public static string Own(string folder) => OwnFolder.In(folder, OwnName);

    public Task StartAsync(CancellationToken cancellationToken)
    {
        if (!Plugin.StandsAside) // another copy of the plugin acts
        {
            _tasks.TaskExecuting += OnTask;
        }

        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        _tasks.TaskExecuting -= OnTask;
        return Task.CompletedTask;
    }

    /// <summary>The settings about to be saved: another cache path that holds others' files becomes Jellyfin's own in it.</summary>
    /// <param name="context">The action's.</param>
    /// <param name="next">The action.</param>
    /// <returns>The action's end.</returns>
    public Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        if (context.ActionArguments.Values.OfType<ServerConfiguration>().FirstOrDefault() is { CachePath: { } picked } settings
            && IsOn && !Same(picked, _config.ApplicationPaths.CachePath) && NeedsOwn(picked, IsNew(picked)))
        {
            try
            {
                settings.CachePath = OwnFolder.Make(picked, OwnName);
                Record(picked, settings.CachePath);
            }
            catch (Exception ex)
            {
                settings.CachePath = _config.Configuration.CachePath;
                _logger.LogError(ex, "Web Client Fixes: could not make a folder in the cache path {Path}, which holds other files: the cache path stays as it was", picked);
            }
        }

        return next();
    }

    private static bool Same(string path, string other) => string.Equals(Path.TrimEndingDirectorySeparator(path), Path.TrimEndingDirectorySeparator(other), StringComparison.Ordinal);

    private static bool IsNew(string folder) => !File.Exists(Path.Combine(folder, Marker));

    // Nothing may be thrown from here: TaskManager would never run the task again (ScheduledTaskWorker.cs 298-314).
    private void OnTask(object? sender, GenericEventArgs<IScheduledTaskWorker> e)
    {
        try
        {
            if (e.Argument.ScheduledTask.Key == CleanTask && IsOn && !Look())
            {
                _tasks.Cancel(e.Argument); // looked at before each file is deleted (DeleteCacheFileTask.cs 138)
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not look at the cache path before it is cleaned");
        }
    }

    // The path in use, before Jellyfin cleans it. Returns whether it may.
    private bool Look()
    {
        var picked = _config.ApplicationPaths.CachePath;
        if (!NeedsOwn(picked, false))
        {
            return true;
        }

        string own;
        try
        {
            own = OwnFolder.Make(picked, OwnName);
        }
        catch (Exception ex)
        {
            // A new one beside Jellyfin's data, as nothing else is known to be empty; Jellyfin makes it.
            own = Path.Combine(_config.ApplicationPaths.ProgramDataPath, "cache-" + Guid.NewGuid().ToString("N"));
            _logger.LogError(ex, "Web Client Fixes: could not make a folder in the cache path {Path}: the setting is now {Own}", picked, own);
        }

        try
        {
            _config.Configuration.CachePath = own;
            _config.SaveConfiguration();
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not save the cache path {Own}", own);
        }

        if (!Same(_config.ApplicationPaths.CachePath, own))
        {
            return false; // not saved, or the dashboard saved another meanwhile: looked at again the next time
        }

        Record(picked, own);
        return true;
    }

    private void Record(string picked, string own) => _log.Record(FixId, "the server", "Jellyfin", $"{picked} holds other files: {own} is used");

    // Whether the folder holds others' files, or can't be read. One not there (a disk not mounted) holds nothing to lose.
    private bool NeedsOwn(string folder, bool isNew)
    {
        if (string.IsNullOrWhiteSpace(folder) || OwnFolder.Is(folder, OwnName) || !Directory.Exists(folder))
        {
            return false;
        }

        try
        {
            return isNew
                ? _files.GetFileSystemEntryPaths(folder).Any(f => Path.GetFileName(f) != "lost+found") // a disk's own
                : HoldsOthers(folder);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not read the cache path {Path}: taken as holding other files", folder);
            return true;
        }
    }

    private bool HoldsOthers(string folder)
    {
        var paths = _config.ApplicationPaths;
        return _library.GetVirtualFolders().SelectMany(l => l.Locations)
            .Concat([paths.ProgramDataPath, paths.DataPath, paths.ConfigurationDirectoryPath, paths.InternalMetadataPath])
            .Any(p => !string.IsNullOrEmpty(p) && (Same(p, folder) || _files.ContainsSubPath(folder, p)))
            || _files.GetFilePaths(folder, true).Any(f => _media.Contains(Path.GetExtension(f)) && !TranscodeFolder.IsTranscode(Path.GetFileName(f)));
    }
}
