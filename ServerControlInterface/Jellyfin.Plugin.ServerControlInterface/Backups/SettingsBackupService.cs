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
/// newest one isn't made. A copy that fails holds up neither an install nor a stop.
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
    private Task _stopCopy = Task.CompletedTask;

    public SettingsBackupService(IServerApplicationPaths paths, IServerApplicationHost host, IPluginManager plugins, IHostApplicationLifetime lifetime, ILogger<SettingsBackupService> logger)
    {
        _paths = paths;
        _host = host;
        _plugins = plugins;
        _lifetime = lifetime;
        _logger = logger;
        _store = new SettingsBackupStore(FolderIn(paths), logger);
    }

    /// <summary>Gets or sets how long a stop gives its copy: Docker kills a container 10 seconds after asking it to stop. Set by tests alone.</summary>
    public TimeSpan StopWait { get; set; } = TimeSpan.FromSeconds(5);

    /// <summary>Gets or sets how long a plugin install waits for its copy. Set by tests alone.</summary>
    public TimeSpan InstallWait { get; set; } = TimeSpan.FromSeconds(10);

    /// <summary>
    /// Where the copies are. Not beside the plugin's other files: Jellyfin 12.4 can delete plugins/configurations as it
    /// starts (it takes it for an old version of a plugin when the data folder's path has an underscore: jellyfin #17699).
    /// </summary>
    public static string FolderIn(IServerApplicationPaths paths) => Path.Combine(paths.DataPath, "ServerControlInterface", "settings-backups");

    public Task StartAsync(CancellationToken cancellationToken)
    {
        // Begun with the stop, and waited for in StopAsync: waiting here would hold back everything else that hears of the
        // stop (Jellyfin's word to its clients, RestartService's note of when it was).
        _lifetime.ApplicationStopping.Register(() => _stopCopy = TryAsync(SettingsBackupManifest.Stop, null, StopWait));
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken) => _stopCopy;

    public void Dispose() => _turn.Dispose();

    /// <summary>
    /// Before a plugin version is installed, whoever asked: Jellyfin's installer waits for this before it downloads it
    /// (12.4's InstallationManager.cs:322).
    /// </summary>
    public Task OnEvent(PluginInstallingEventArgs eventArgs)
        => TryAsync(SettingsBackupManifest.Install, eventArgs.Argument.Name + " " + eventArgs.Argument.Version, InstallWait);

    /// <summary>
    /// Copies the settings now. Returns whether it made a copy: an automatic one that would hold the same as the newest
    /// isn't made, and none is where another copy of the plugin runs (see the remarks on <see cref="Plugin"/>): that one
    /// makes them. Throws when it can't.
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

        await _turn.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var (files, leftOut) = await SettingsFiles.ReadAsync(_paths, cancellationToken).ConfigureAwait(false);
            if (files.Count == 0)
            {
                throw new InvalidOperationException("No settings file was found in " + _paths.ConfigurationDirectoryPath);
            }

            var newest = _store.List().FirstOrDefault();
            var now = DateTime.UtcNow;
            var manifest = new SettingsBackupManifest
            {
                // After the newest, should the clock have gone back: the copies' order is the order they were made in.
                CreatedUtc = newest is not null && newest.CreatedUtc >= now ? newest.CreatedUtc.AddMilliseconds(1) : now,
                Kind = kind,
                What = what,
                By = by,
                ServerVersion = _host.ApplicationVersionString,
                Plugins = Running(),
                Files = SettingsBackupStore.Describe(files),
                LeftOut = leftOut
            };
            if (kind != SettingsBackupManifest.Hand && newest is not null && _store.Read(newest) is { } last && SettingsParts.Same(last, manifest))
            {
                return false;
            }

            var made = _store.Write(manifest, files);
            _logger.LogInformation("Server Control Interface: copied the settings ({Count} files) to {File}", files.Count, made.File);
            _store.Prune(now);
            return true;
        }
        finally
        {
            _turn.Release();
        }
    }

    /// <summary>The copies, each with what changed since the one before it that can be read.</summary>
    public SettingsBackupsReport Report()
    {
        var report = new SettingsBackupsReport { Folder = _store.Folder };
        SettingsBackupManifest? before = null;
        foreach (var entry in Enumerable.Reverse(_store.List()))
        {
            var line = new SettingsBackupLine { Id = entry.Id, CreatedUtc = entry.CreatedUtc, Kind = entry.Kind, Size = SizeOf(entry.File) };
            if (_store.Read(entry) is { } manifest)
            {
                line.What = manifest.What;
                line.By = manifest.By;
                line.ServerVersion = manifest.ServerVersion;
                line.LeftOut = manifest.LeftOut;
                if (before is not null)
                {
                    line.Changed = SettingsParts.Changed(before, manifest);
                    line.Versions = SettingsParts.Versions(before, manifest);
                }

                before = manifest;
            }

            report.Copies.Add(line);
        }

        report.Copies.Reverse();
        return report;
    }

    /// <summary>A copy's zip, or null when there is none with this id.</summary>
    public string? FileOf(string id) => _store.Find(id)?.File;

    /// <summary>Deletes a copy; false when there is none with this id.</summary>
    public bool Delete(string id)
    {
        if (_store.Find(id) is not { } entry)
        {
            return false;
        }

        _store.Delete(entry);
        return true;
    }

    // The copy, for at most this long: what waits for it goes on, and a failure is only logged.
    private async Task TryAsync(string kind, string? what, TimeSpan wait)
    {
        try
        {
            using var giveUp = new CancellationTokenSource(wait);
            // Two limits: the token ends a copy between files, and WaitAsync leaves one stuck in a drive that doesn't answer.
            await Task.Run(() => MakeAsync(kind, what, null, giveUp.Token), CancellationToken.None).WaitAsync(wait).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Server Control Interface: couldn't copy the settings ({Kind})", kind);
        }
    }

    // The plugins Jellyfin runs, or null while its list keeps changing (an install).
    private List<SettingsBackupPlugin>? Running()
        => Plugin.Installed(_plugins)?
            .Where(p => p.Instance is not null)
            .Select(p => new SettingsBackupPlugin { Id = p.Id, Name = p.Name, Version = p.Version.ToString(), File = p.Instance!.GetPluginInfo().ConfigurationFileName }) // checked just above
            .ToList();

    private static long SizeOf(string file)
    {
        try
        {
            return new FileInfo(file).Length;
        }
        catch (IOException)
        {
            return 0; // deleted meanwhile
        }
    }
}
