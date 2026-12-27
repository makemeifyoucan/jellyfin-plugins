using System;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data.Events;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Controller.MediaEncoding;
using MediaBrowser.Model.Configuration;
using MediaBrowser.Model.IO;
using MediaBrowser.Model.Tasks;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// transcode-folder, on the server alone (jellyfin #19012). Jellyfin takes every file in its transcode path (Dashboard ›
/// Playback › Transcoding) for its own, whatever folder an administrator picked: with a media folder there, or one above
/// it, the first video converted after a restart deletes all of it and all below (TranscodeManager's constructor:
/// DeleteEncodedMediaCache, MediaBrowser.MediaEncoding/Transcoding/TranscodeManager.cs 94 and 718-737, Jellyfin 12.4),
/// and Clean Transcode Directory, at each start and daily, what is over a day old (DeleteTranscodeFileTask.cs 78-124).
/// Both seen live on 12.4 with no plugin.
/// Here, before each of the two, and as the setting is saved, the folder is looked at as they list it: where it holds a file
/// that isn't named as Jellyfin names its transcodes, the setting becomes a folder of Jellyfin's own in it
/// (<see cref="Own"/>), on the disk that was picked. Both then empty only that one. Where it can't be made, the setting is
/// emptied: Jellyfin's default, in its cache folder.
/// The first is done where the server makes its one ITranscodeManager (<see cref="Register"/>), the second at
/// ITaskManager.TaskExecuting, which TaskManager raises on the task's thread before it runs it (ScheduledTaskWorker.cs 314).
/// Known limit: a folder that holds only videos or songs named like transcodes (32 hexadecimal digits) is taken for one.
/// Not checked after an upgrade: a Jellyfin that deletes only its own files looks the same before it does.
/// </summary>
public sealed partial class TranscodeFolder : IHostedService
{
    public const string FixId = "transcode-folder";

    // EncodingConfigurationStore's Key, and DeleteTranscodeFileTask's.
    private const string Settings = "encoding";
    private const string CleanTask = "DeleteTranscodeFiles";

    // The folder above the transcodes holds an empty .ignore, which keeps library scans and the library monitor out
    // (DotIgnoreIgnoreRule.cs 75-79); beside the transcodes, it would be deleted with them.
    private static readonly string _own = Path.Combine(".jellyfin", "transcodes");

    private readonly object _lock = new();
    private readonly IServerConfigurationManager _config;
    private readonly IFileSystem _files;
    private readonly ITaskManager _tasks;
    private readonly FixLog _log;
    private readonly ILogger<TranscodeFolder> _logger;

    public TranscodeFolder(IServerConfigurationManager config, IFileSystem files, ITaskManager tasks, FixLog log, ILogger<TranscodeFolder> logger)
    {
        _config = config;
        _files = files;
        _tasks = tasks;
        _log = log;
        _logger = logger;
    }

    private static bool IsOn => Plugin.Config.FixTranscodeFolder && FixRetirement.ModeNow(FixId) is not null;

    /// <summary>Adds it, and has the folder looked at before Jellyfin's transcode manager is made, which empties it.</summary>
    /// <param name="services">The server's services, Jellyfin's own already there (made by a factory once another copy of the plugin has been here).</param>
    public static void Register(IServiceCollection services)
    {
        services.AddSingleton<TranscodeFolder>();
        services.AddHostedService(sp => sp.GetRequiredService<TranscodeFolder>());
        for (var i = 0; i < services.Count; i++)
        {
            var own = services[i];
            Func<IServiceProvider, object>? make = own.ImplementationType is { } made ? sp => ActivatorUtilities.CreateInstance(sp, made) : own.ImplementationFactory;
            if (own.ServiceType == typeof(ITranscodeManager) && own.Lifetime == ServiceLifetime.Singleton && make is not null)
            {
                services[i] = ServiceDescriptor.Singleton(typeof(ITranscodeManager), sp =>
                {
                    sp.GetRequiredService<TranscodeFolder>().Look();
                    return make(sp);
                });
            }
        }
    }

    /// <summary>The folder of Jellyfin's own in a folder that holds other files.</summary>
    /// <param name="folder">The folder picked.</param>
    /// <returns>Its path.</returns>
    public static string Own(string folder) => Path.Combine(folder, _own);

    public Task StartAsync(CancellationToken cancellationToken)
    {
        if (Plugin.StandsAside)
        {
            return Task.CompletedTask; // another copy of the plugin acts
        }

        _config.NamedConfigurationUpdating += OnSaving;
        _tasks.TaskExecuting += OnTask;
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        _config.NamedConfigurationUpdating -= OnSaving;
        _tasks.TaskExecuting -= OnTask;
        return Task.CompletedTask;
    }

    // Jellyfin's name for a transcode: an MD5 or a GUID, a segment's number, and the format (StreamingHelpers.cs 378-387,
    // DynamicHlsController.cs 1589 and 1607, LiveStream.cs 79); and its marker (BaseApplicationPaths.cs 101).
    [GeneratedRegex(@"^(?:\.jellyfin-transcode|[0-9a-f]{32}(?:-?[0-9]+)?\.(?:m3u8|ts|m4s|mp4|mkv|webm|mov|avi|asf|wmv|mpg|mpeg|ogv|flv|3gp|aac|mp3|m4a|m4b|flac|ogg|oga|opus|wav|wma|ac3|eac3|vtt)(?:\.tmp)?)$")]
    private static partial Regex Transcode();

    // Raised before the setting is kept and written, with the object that will be (BaseConfigurationManager.cs 340).
    private void OnSaving(object? sender, ConfigurationUpdateEventArgs e)
    {
        if (string.Equals(e.Key, Settings, StringComparison.OrdinalIgnoreCase) && e.NewConfiguration is EncodingOptions options && IsOn)
        {
            Move(options);
        }
    }

    private void OnTask(object? sender, GenericEventArgs<IScheduledTaskWorker> e)
    {
        if (e.Argument.ScheduledTask.Key == CleanTask)
        {
            Look();
        }
    }

    // The setting as it is now, before Jellyfin empties its folder. In memory first: that is what Jellyfin reads then, even
    // where the file can't be written.
    private void Look()
    {
        if (!IsOn)
        {
            return;
        }

        var options = _config.GetEncodingOptions();
        if (Move(options))
        {
            try
            {
                _config.SaveConfiguration(Settings, options);
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Web Client Fixes: could not save the transcode path {Path}, used until the server restarts", options.TranscodingTempPath);
            }
        }
    }

    // Sets the folder of Jellyfin's own where the one set holds other files. Whether it did.
    private bool Move(EncodingOptions options)
    {
        lock (_lock)
        {
            var folder = options.TranscodingTempPath;
            if (string.IsNullOrWhiteSpace(folder) || Path.TrimEndingDirectorySeparator(folder).EndsWith(Path.DirectorySeparatorChar + _own, StringComparison.Ordinal) || !HoldsOthers(folder))
            {
                return false;
            }

            options.TranscodingTempPath = Make(folder);
            _log.Record(FixId, "the server", "Jellyfin", $"{folder} holds other files: {(options.TranscodingTempPath.Length > 0 ? options.TranscodingTempPath : "the default folder")} is used");
            return true;
        }
    }

    // Listed as Jellyfin lists what it deletes. A folder not there (a disk not mounted) holds nothing to lose; one that
    // can't be read may.
    private bool HoldsOthers(string folder)
    {
        try
        {
            return Directory.Exists(folder) && _files.GetFilePaths(folder, true).Any(f => !Transcode().IsMatch(Path.GetFileName(f)));
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not look at the transcode path {Path}", folder);
            return true;
        }
    }

    // Empty where it can't be made: Jellyfin's default.
    private string Make(string folder)
    {
        try
        {
            var own = Own(folder);
            Directory.CreateDirectory(own);
            File.Create(Path.Combine(Path.GetDirectoryName(own)!, ".ignore")).Dispose(); // Own is always two folders down
            return own;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _logger.LogError(ex, "Web Client Fixes: could not make a folder for transcodes in {Path}", folder);
            return string.Empty;
        }
    }
}
