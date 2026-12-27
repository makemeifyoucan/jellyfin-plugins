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
using MediaBrowser.Common.Configuration;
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
/// the cache path and all below, whoever put it there (DeleteCacheFileTask.cs 81-142, Jellyfin 12.4): with a media folder
/// picked (Dashboard › General) or given to the server (JELLYFIN_CACHE_DIR, Docker's /cache), or one above it, the media
/// goes; with Jellyfin's metadata kept in it, the artwork (jellyfin #15849). Seen live on 12.4 with no plugin.
/// Here, before the task and as another path is saved, a folder that holds others' files gives way to a folder of Jellyfin's
/// own in it (<see cref="Own"/>), on the disk that was picked, and the task then cleans only that one.
/// A path being picked does where it is in a library, whose scans would find the cache's pictures, or anything is in it, a
/// former cache's files included: Jellyfin's marker there would not say whose the rest is. One in use can't be told so:
/// plugins and graphics drivers keep files of any name in the cache too. It does where a library is in it or holds it, where
/// Jellyfin's data, settings or metadata is in it, or a video, song or book that isn't a transcode.
/// Before the task: ITaskManager.TaskExecuting, raised on the task's thread before it reads the path (ScheduledTaskWorker.cs
/// 315). Saving the settings moves the path in use (BaseConfigurationManager.cs 159-179 and 202-231). Another path is saved
/// by ConfigurationController.UpdateConfiguration alone, which this filters (ConfigurationController.cs 65).
/// Known limits: other files (photos, papers) in a folder in use as the cache, where no library has them, are still deleted,
/// as is what a link inside the cache leads to. Where Jellyfin converts into the cache path (no transcode path set), a video
/// being converted as the cache moves breaks off, once.
/// Not checked after an upgrade: a Jellyfin that deletes only its own files looks the same before it does.
/// </summary>
public sealed class CacheFolder : IHostedService, IAsyncActionFilter
{
    public const string FixId = "cache-folder";

    private const string CleanTask = "DeleteCacheFiles"; // DeleteCacheFileTask's Key
    private const string OwnName = "cache"; // the folder's, in .jellyfin (OwnFolder)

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
        _media = new HashSet<string>([.. naming.VideoFileExtensions, .. naming.AudioFileExtensions, .. DeleteFolderFilter.Books], StringComparer.OrdinalIgnoreCase);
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
    public async Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        string? moved = null;
        if (context.ActionArguments.Values.OfType<ServerConfiguration>().FirstOrDefault() is { CachePath: { } picked } settings
            && IsOn && !string.IsNullOrWhiteSpace(picked) && !OwnFolder.Same(picked, _config.ApplicationPaths.CachePath))
        {
            settings.CachePath = Allowed(picked);
            moved = settings.CachePath == Own(picked) ? picked : null;
        }

        if ((await next().ConfigureAwait(false)).Exception is null && moved is not null)
        {
            Record(moved, Own(moved));
        }
    }

    // The path to save for the one picked: that one, Jellyfin's own in it, or the setting as it was.
    private string? Allowed(string picked)
    {
        // Jellyfin takes no cache in its transcode path or below: it stops at the cache's marker there, at each conversion
        // and start (EncodingConfigurationExtensions.cs 38, BaseApplicationPaths.cs 124-145).
        if (_config.GetEncodingOptions().TranscodingTempPath is { Length: > 0 } transcodes && OwnFolder.Holds(transcodes, picked))
        {
            _logger.LogError("Web Client Fixes: {Path} is in the transcode path {Transcodes}, where Jellyfin takes no cache: the cache path stays as it was", picked, transcodes);
            return _config.Configuration.CachePath;
        }

        if (!OwnFolder.Needed(picked, OwnName, HoldsAnything, _logger))
        {
            return picked;
        }

        try
        {
            return OwnFolder.Make(picked, OwnName);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not make a folder in the cache path {Path}, which isn't Jellyfin's alone: the cache path stays as it was", picked);
            return _config.Configuration.CachePath;
        }
    }

    // Nothing may be thrown from here: TaskManager would never run the task again (ScheduledTaskWorker.cs 303-315).
    private void OnTask(object? sender, GenericEventArgs<IScheduledTaskWorker> e)
    {
        try
        {
            if (e.Argument.ScheduledTask.Key == CleanTask && IsOn && !Look())
            {
                _tasks.Cancel(e.Argument); // looked at before each file is deleted (DeleteCacheFileTask.cs 132); empty folders may still go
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
        string picked;
        string? own;
        do
        {
            picked = _config.ApplicationPaths.CachePath;
            own = OwnFolder.Needed(picked, OwnName, HoldsOthers, _logger) ? MakeFor(picked) : null;
        }
        while (picked != _config.ApplicationPaths.CachePath); // another saved meanwhile (a big or sleeping disk takes a while): that one

        if (own is null)
        {
            return true;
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

        if (_config.ApplicationPaths.CachePath != own)
        {
            return false; // not saved, or the dashboard saved another meanwhile: looked at again the next time
        }

        Record(picked, own);
        return true;
    }

    // Jellyfin's own folder in the path in use, made. Where it can't be, a new one beside Jellyfin's data, as nothing else is
    // known to be empty; Jellyfin makes that.
    private string MakeFor(string picked)
    {
        try
        {
            return OwnFolder.Make(picked, OwnName);
        }
        catch (Exception ex)
        {
            var other = Path.Combine(_config.ApplicationPaths.ProgramDataPath, "cache-" + Guid.NewGuid().ToString("N"));
            _logger.LogError(ex, "Web Client Fixes: could not make a folder in the cache path {Path}: {Own} is used", picked, other);
            return other;
        }
    }

    private void Record(string picked, string own) => _log.Record(FixId, "the server", "Jellyfin", $"{picked} holds other files: {own} is used");

    // For a path being picked: anything in it but a disk's own lost+found.
    private bool HoldsAnything(string folder) => Holds(folder, () => _files.GetFileSystemEntryPaths(folder).Any(f => Path.GetFileName(f) != "lost+found"));

    // For the path in use: media.
    private bool HoldsOthers(string folder)
        => Holds(folder, () => _files.GetFilePaths(folder, true).Any(f => _media.Contains(Path.GetExtension(f)) && !TranscodeFolder.IsTranscode(Path.GetFileName(f))));

    // In its own folder, what other files there are is Jellyfin's.
    private bool Holds(string folder, Func<bool> othersFiles)
        => HoldsKnown(folder) || (!OwnFolder.Is(folder, OwnName) && (IsInLibrary(folder) || othersFiles()));

    // A library, or Jellyfin's data, settings or metadata, is in it: looked at in its own folder too.
    private bool HoldsKnown(string folder)
    {
        var paths = _config.ApplicationPaths;
        return Libraries().Concat([paths.ProgramDataPath, paths.DataPath, paths.ConfigurationDirectoryPath, paths.InternalMetadataPath]).Any(p => OwnFolder.Holds(folder, p));
    }

    private bool IsInLibrary(string folder) => Libraries().Any(l => OwnFolder.Holds(l, folder));

    private IEnumerable<string> Libraries() => _library.GetVirtualFolders().SelectMany(l => l.Locations);
}
