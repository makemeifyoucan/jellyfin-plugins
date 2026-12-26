using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Events.Updates;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ServerControlInterface.Backups;

/// <summary>
/// Copies Jellyfin's settings: before each plugin install, as Jellyfin begins to stop, once a day
/// (<see cref="SettingsBackupTask"/>) and when an administrator asks. An automatic copy that would hold the same as the
/// newest one isn't made. A copy that fails holds up neither an install nor a stop. It also has <see cref="SettingsPutBackService"/>
/// put settings back, after the copy made as Jellyfin stops.
/// </summary>
public sealed class SettingsBackupService : IHostedService, IEventConsumer<PluginInstallingEventArgs>, IDisposable
{
    private readonly IServerApplicationPaths _paths;
    private readonly IServerApplicationHost _host;
    private readonly IPluginManager _plugins;
    private readonly IHostApplicationLifetime _lifetime;
    private readonly ILogger<SettingsBackupService> _logger;
    private readonly SettingsBackupStore _store;
    private readonly SemaphoreSlim _turn = new(1, 1); // one copy at a time: each is compared with the one before
    private readonly SettingsPutBackService _putBack;
    private Task<bool> _stopCopy = Task.FromResult(false);

    public SettingsBackupService(IServerApplicationPaths paths, IServerApplicationHost host, IPluginManager plugins, SettingsPutBackService putBack, IHostApplicationLifetime lifetime, ILogger<SettingsBackupService> logger)
    {
        _paths = paths;
        _host = host;
        _plugins = plugins;
        _putBack = putBack;
        _lifetime = lifetime;
        _logger = logger;
        _store = new SettingsBackupStore(FolderIn(paths), logger);
    }

    /// <summary>Gets or sets how long a stop gives its copy: Docker kills a container 10 seconds after asking it to stop. Set by tests alone.</summary>
    public TimeSpan StopWait { get; set; } = TimeSpan.FromSeconds(5);

    /// <summary>Gets or sets how long a plugin install waits for its copy. Set by tests alone.</summary>
    public TimeSpan InstallWait { get; set; } = TimeSpan.FromSeconds(10);

    /// <summary>Gets or sets how long a copy asked for by hand, or the daily one, can take: then it fails, and says so. Set by tests alone.</summary>
    public TimeSpan AskedWait { get; set; } = TimeSpan.FromMinutes(1);

    /// <summary>
    /// Where the copies are. Not beside the plugin's other files: Jellyfin 12.4 can delete plugins/configurations as it
    /// starts (it takes it for an old version of a plugin when the data folder's path has an underscore: jellyfin #17699).
    /// </summary>
    public static string FolderIn(IServerApplicationPaths paths) => Path.Combine(paths.DataPath, "ServerControlInterface", "settings-backups");

    public Task StartAsync(CancellationToken cancellationToken)
    {
        _ = _putBack.Started(_lifetime.ApplicationStopping);

        // Begun with the stop, and waited for in StopAsync: waiting here would hold back everything else that hears of the
        // stop (Jellyfin's word to its clients, RestartService's note of when it was).
        _lifetime.ApplicationStopping.Register(() => _stopCopy = TryAsync(SettingsBackupManifest.Stop, null));

        // The services have stopped by then, though not been disposed (see SettingsPutBackService.Started), and the next start hasn't begun, also in Jellyfin's own restart (12.4's
        // Program.cs:145-163): what is written here is what it reads. StopAsync has waited for the copy.
        // Not when that failed: the log says why, and the drive may not answer.
        _lifetime.ApplicationStopped.Register(() =>
        {
            if (_stopCopy is { IsCompletedSuccessfully: true, Result: true })
            {
                _putBack.Stopped();
            }
        });
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken) => _stopCopy;

    public void Dispose() => _turn.Dispose();

    /// <summary>
    /// Before a plugin version is installed, whoever asked: Jellyfin's installer waits for this before it downloads it
    /// (12.4's InstallationManager.cs:322).
    /// </summary>
    public Task OnEvent(PluginInstallingEventArgs eventArgs)
        => TryAsync(SettingsBackupManifest.Install, eventArgs.Argument.Name + " " + eventArgs.Argument.Version);

    /// <summary>
    /// Copies the settings now. Returns whether it made a copy: an automatic one that would hold the same as the newest
    /// isn't made, and none is where another copy of the plugin runs (see the remarks on <see cref="Plugin"/>): that one
    /// makes them. Throws when it can't, or not in time.
    /// </summary>
    /// <param name="kind">Why (<see cref="SettingsBackupManifest.Kind"/>).</param>
    /// <param name="what">What is about to be installed, or null.</param>
    /// <param name="by">Who asked, or null.</param>
    /// <param name="cancellationToken">Gives up the copy.</param>
    public async Task<bool> MakeAsync(string kind, string? what, string? by, CancellationToken cancellationToken)
    {
        if (Plugin.StandsAside)
        {
            return false;
        }

        var wait = kind switch
        {
            SettingsBackupManifest.Install => InstallWait,
            SettingsBackupManifest.Stop => StopWait,
            _ => AskedWait
        };

        // Late, it isn't made: it would hold the settings as they are after what it was made before.
        return await InTimeAsync(giveUp => CopyAsync(kind, what, by, giveUp), wait, cancellationToken).ConfigureAwait(false);
    }

    /// <summary>
    /// Adds an uploaded copy, once it is found to be whole: a new zip of what was checked, so nothing else in the uploaded
    /// one reaches the disk. Answers why it wasn't added, or null. Throws when it can't be written, or not in time.
    /// </summary>
    /// <param name="zip">What was uploaded.</param>
    /// <param name="by">Who uploaded it, or null.</param>
    /// <param name="cancellationToken">Gives it up.</param>
    public Task<SettingsUploadRefusal?> AddAsync(byte[] zip, string? by, CancellationToken cancellationToken)
        => InTimeAsync(giveUp => CheckAndAddAsync(zip, by, giveUp), AskedWait, cancellationToken);

    // On a thread of its own, which a file on a drive that doesn't answer can hold for good. Told to give up once it is late.
    private static async Task<T> InTimeAsync<T>(Func<CancellationToken, Task<T>> work, TimeSpan wait, CancellationToken cancellationToken)
    {
        using var giveUp = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        try
        {
            return await Task.Run(() => work(giveUp.Token), CancellationToken.None).WaitAsync(wait, cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            giveUp.Cancel();
        }
    }

    private async Task<SettingsUploadRefusal?> CheckAndAddAsync(byte[] zip, string? by, CancellationToken cancellationToken)
    {
        var (manifest, files, refusal) = SettingsBackupUpload.Read(zip); // before its turn: a stop's copy, say, needn't wait for it
        if (manifest is null)
        {
            return refusal;
        }

        manifest.Kind = SettingsBackupManifest.Upload; // whatever it says: part of the file's name
        manifest.By = by;
        await _turn.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (_store.List().Exists(e => _store.Read(e)?.CreatedUtc == manifest.CreatedUtc && Holds(e, manifest)))
            {
                return new SettingsUploadRefusal { Why = SettingsUploadRefusal.Here, CreatedUtc = manifest.CreatedUtc };
            }

            cancellationToken.ThrowIfCancellationRequested();
            var added = _store.Write(manifest, files);
            _logger.LogInformation("Server Control Interface: {By} uploaded a settings copy ({Count} files), kept as {File}", by ?? "an API key", files.Count, added);
            return null;
        }
        finally
        {
            _turn.Release();
        }
    }

    private async Task<bool> CopyAsync(string kind, string? what, string? by, CancellationToken cancellationToken)
    {
        await _turn.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var plugins = Running();
            var (files, leftOut) = await SettingsFiles.ReadAsync(_paths, plugins, cancellationToken).ConfigureAwait(false);
            if (files.Count == 0)
            {
                throw new InvalidOperationException("No settings file was found in " + _paths.ConfigurationDirectoryPath);
            }

            var manifest = new SettingsBackupManifest
            {
                CreatedUtc = DateTime.UtcNow,
                Kind = kind == SettingsBackupManifest.Stop && _putBack.WaitsFor() is not null ? SettingsBackupManifest.PutBack : kind,
                What = what,
                By = by,
                ServerVersion = _host.ApplicationVersionString,
                Plugins = plugins,
                Files = SettingsBackupStore.Describe(files),
                LeftOut = leftOut
            };

            // Nothing changed since the newest copy: no new one, unless that one is damaged.
            if (kind != SettingsBackupManifest.Hand && _store.NewestMade() is { } newest && Holds(newest, manifest))
            {
                return false;
            }

            cancellationToken.ThrowIfCancellationRequested();
            var made = _store.Write(manifest, files);
            _logger.LogInformation("Server Control Interface: copied the settings ({Count} files) to {File}", files.Count, made);
            _store.Prune(_putBack.WaitsFor());
            return true;
        }
        finally
        {
            _turn.Release();
        }
    }

    // Whether a copy here holds the same, undamaged.
    private bool Holds(SettingsBackupStore.Entry entry, SettingsBackupManifest manifest)
        => _store.Read(entry) is { } here && SettingsParts.Same(here, manifest) && _store.Open(entry.Id) is { IsWhole: true };

    /// <summary>
    /// The copies, each with what changed since the one before it that can be read. A file that one left out is compared
    /// with the last copy that has it: a plugin whose file was cut short has its defaults in the next. An uploaded copy is
    /// compared with none, nor any with it: it can be another server's.
    /// </summary>
    public SettingsBackupsReport Report()
    {
        var report = new SettingsBackupsReport { Folder = _store.Folder, PutBack = _putBack.Current() };
        SettingsBackupManifest? before = null;
        foreach (var entry in Enumerable.Reverse(_store.List()))
        {
            var line = new SettingsBackupLine { Id = entry.Id, CreatedUtc = entry.CreatedUtc, Kind = entry.Kind };
            if (_store.Read(entry) is { } manifest)
            {
                line.What = manifest.What;
                line.By = manifest.By;
                line.ServerVersion = manifest.ServerVersion;
                line.LeftOut = manifest.LeftOut;
                if (entry.Kind != SettingsBackupManifest.Upload)
                {
                    if (before is not null)
                    {
                        line.Changed = SettingsParts.Changed(before, manifest);
                        line.Versions = SettingsParts.Versions(before, manifest);
                    }

                    before = SettingsParts.Known(before, manifest);
                }
            }
            else if (!File.Exists(entry.File))
            {
                continue; // deleted meanwhile, not damaged
            }

            report.Copies.Add(line);
        }

        report.Copies.Reverse();
        return report;
    }

    /// <summary>A copy's zip, or null when there is none with this id.</summary>
    public string? FileOf(string id) => _store.Find(id)?.File;

    /// <summary>Deletes a copy, unless something waits to be put back from it.</summary>
    public Deletion Delete(string id)
    {
        if (_store.Find(id) is not { } entry)
        {
            return Deletion.NoCopy;
        }

        if (_putBack.WaitsFor() == id)
        {
            return Deletion.Waits;
        }

        _store.Delete(entry);
        return Deletion.Deleted;
    }

    // For what must go on without it: a failure is only logged. Whether the settings are copied (now, or by the newest copy).
    private async Task<bool> TryAsync(string kind, string? what)
    {
        try
        {
            await MakeAsync(kind, what, null, CancellationToken.None).ConfigureAwait(false);
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Server Control Interface: couldn't copy the settings ({Kind})", kind);
            return false;
        }
    }

    // The plugins Jellyfin runs, or null while its list keeps changing (an install).
    private List<SettingsBackupPlugin>? Running()
        => Plugin.Installed(_plugins)?
            .Where(p => p.Instance is not null)
            .Select(SettingsBackupPlugin.Of)
            .ToList();

    /// <summary>What came of deleting a copy.</summary>
    public enum Deletion
    {
        /// <summary>It is gone.</summary>
        Deleted,

        /// <summary>There is none with this id.</summary>
        NoCopy,

        /// <summary>Something waits to be put back from it.</summary>
        Waits
    }
}
