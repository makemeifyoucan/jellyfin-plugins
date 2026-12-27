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
/// that isn't named as Jellyfin names its transcodes, or a folder, the setting becomes a folder of Jellyfin's own in it
/// (<see cref="Own"/>), on the disk that was picked. Both then empty only that one. Where it can't be made, or the
/// folder can't be read, the setting stays and neither delete touches the folder: the manager is made with the setting
/// empty (<see cref="Making"/>), and the task is cancelled.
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

    private readonly object _lock = new(); // one look at a time: each may make the folder and save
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

    private static bool IsOn => FixRetirement.ModeNow(FixId) is not null;

    /// <summary>Adds it, and has the folder looked at before Jellyfin's transcode manager is made, which empties it.</summary>
    /// <param name="services">The server's services, Jellyfin's own already there (made by a factory once another copy of the plugin has been here).</param>
    public static void Register(IServiceCollection services)
    {
        services.AddSingleton<TranscodeFolder>();
        services.AddHostedService(sp => sp.GetRequiredService<TranscodeFolder>());
        for (var i = 0; i < services.Count; i++)
        {
            if (services[i] is { IsKeyedService: false, Lifetime: ServiceLifetime.Singleton } own && own.ServiceType == typeof(ITranscodeManager)
                && (own.ImplementationType is { } made ? sp => ActivatorUtilities.CreateInstance(sp, made) : own.ImplementationFactory) is { } make)
            {
                services[i] = ServiceDescriptor.Singleton(typeof(ITranscodeManager), sp => sp.GetRequiredService<TranscodeFolder>().Making(() => make(sp)));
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
    // An app may ask for a format not here: it only moves the transcodes, where taking any format could lose media.
    [GeneratedRegex(@"^(?:\.jellyfin-transcode|[0-9a-f]{32}(?:-?[0-9]+)?\.(?:m3u8|ts|m4s|mp4|mkv|webm|mov|avi|asf|wmv|mpg|mpeg|ogv|flv|3gp|aac|mp3|m4a|m4b|flac|ogg|oga|opus|wav|wma|ac3|eac3|vtt|pcm|m2ts|mts|m4v|mka|mp2|adts|dts|alac|caf|amr|wv|ape)(?:\.tmp)?)$")]
    private static partial Regex Transcode();

    private static bool IsOwn(string folder) => Path.TrimEndingDirectorySeparator(folder).EndsWith(Path.DirectorySeparatorChar + _own, StringComparison.Ordinal);

    // Raised before the setting is kept and written, with the object that will be (BaseConfigurationManager.cs 340). One that
    // can't be put right is kept as picked: it is looked at again before anything is deleted.
    private void OnSaving(object? sender, ConfigurationUpdateEventArgs e)
    {
        if (string.Equals(e.Key, Settings, StringComparison.OrdinalIgnoreCase) && e.NewConfiguration is EncodingOptions options && IsOn)
        {
            lock (_lock)
            {
                Look(options);
            }
        }
    }

    // A task cancelled here deletes no file: it looks at its token before each (DeleteTranscodeFileTask.cs 112).
    private void OnTask(object? sender, GenericEventArgs<IScheduledTaskWorker> e)
    {
        if (e.Argument.ScheduledTask.Key == CleanTask && !Look())
        {
            _tasks.Cancel(e.Argument);
        }
    }

    // Makes Jellyfin's transcode manager, which empties the folder set. One that can't be put right isn't set meanwhile:
    // the manager empties Jellyfin's default instead.
    private object Making(Func<object> make)
    {
        lock (_lock)
        {
            if (Look())
            {
                return make();
            }

            var options = _config.GetEncodingOptions();
            var folder = options.TranscodingTempPath;
            options.TranscodingTempPath = string.Empty;
            try
            {
                return make();
            }
            finally
            {
                options.TranscodingTempPath = folder;
            }
        }
    }

    // The setting as it is now, put right and saved. Whether Jellyfin may empty its folder.
    private bool Look()
    {
        if (!IsOn)
        {
            return true;
        }

        lock (_lock)
        {
            EncodingOptions options;
            string? before;
            bool safe;
            do
            {
                options = _config.GetEncodingOptions();
                before = options.TranscodingTempPath;
                safe = Look(options);
            }
            while (!ReferenceEquals(options, _config.GetEncodingOptions())); // saved meanwhile: that one, or the save is undone

            if (options.TranscodingTempPath != before)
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

            return safe;
        }
    }

    // Sets Jellyfin's own folder in the one these settings have, where that holds others' files or folders. False where it
    // can't be read, or that one can't be made. A folder not there (a disk not mounted) holds nothing to lose.
    private bool Look(EncodingOptions options)
    {
        var folder = options.TranscodingTempPath;
        try
        {
            if (string.IsNullOrWhiteSpace(folder) || IsOwn(folder) || !Directory.Exists(folder) || !HoldsOthers(folder))
            {
                return true;
            }

            var own = Own(folder);
            Directory.CreateDirectory(own);
            File.Create(Path.Combine(Path.GetDirectoryName(own)!, ".ignore")).Dispose(); // Own is always two folders down
            options.TranscodingTempPath = own;
            _log.Record(FixId, "the server", "Jellyfin", $"{folder} holds other files: {own} is used");
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not look at the transcode path {Path}, or make a folder in it: nothing there is deleted", folder);
            return false;
        }
    }

    // Listed as Jellyfin lists what it deletes. It keeps no folders there, and deletes empty ones too (FileSystemHelper.cs
    // 43-64); lost+found is a disk's own.
    private bool HoldsOthers(string folder)
        => _files.GetDirectoryPaths(folder).Any(d => Path.GetFileName(d) != "lost+found")
            || _files.GetFilePaths(folder, true).Any(f => !Transcode().IsMatch(Path.GetFileName(f)));
}
