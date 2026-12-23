using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Model.Plugins;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ServerControlInterface.Backups;

/// <summary>
/// Puts settings back from a copy. Asked for on the page, done once Jellyfin has stopped (<see cref="SettingsBackupService"/>
/// calls this): while it runs it holds its settings in memory, and would write over them. Until then nothing changes.
/// </summary>
public sealed class SettingsPutBackService
{
    private readonly IServerApplicationPaths _paths;
    private readonly IServerApplicationHost _host;
    private readonly IPluginManager _plugins;
    private readonly IServerConfigurationManager _config;
    private readonly ILogger<SettingsPutBackService> _logger;
    private readonly SettingsBackupStore _store;
    private readonly string _file;
    private readonly object _lock = new(); // the request's file: read and written in one turn
    private string? _asked; // the request made since this start: any other that waits has seen a stop, or a crash

    public SettingsPutBackService(IServerApplicationPaths paths, IServerApplicationHost host, IPluginManager plugins, IServerConfigurationManager config, ILogger<SettingsPutBackService> logger)
    {
        _paths = paths;
        _host = host;
        _plugins = plugins;
        _config = config;
        _logger = logger;
        var folder = SettingsBackupService.FolderIn(paths);
        _store = new SettingsBackupStore(folder, logger);
        _file = Path.Combine(Path.GetDirectoryName(folder)!, "put-back.json"); // the folder has one above it
    }

    /// <summary>What waits to be put back, or what was at the last stop that did; null for neither.</summary>
    public SettingsPutBackRequest? Current()
    {
        lock (_lock)
        {
            if (JsonStateFile.Read<SettingsPutBackRequest>(_file, _logger, "nothing is put back") is not { Files: not null, Backup: not null } request)
            {
                return null;
            }

            if (!request.Files.Exists(f => f.State == SettingsPutBackFile.Waiting))
            {
                request.DoneUtc ??= File.GetLastWriteTimeUtc(_file); // Jellyfin went down over the last one
            }

            request.Missed = request.DoneUtc is null && request.Id != _asked;
            return request;
        }
    }

    /// <summary>The copy something waits to be put back from, or null.</summary>
    public string? WaitsFor() => Current() is { DoneUtc: null } request ? request.Backup : null;

    /// <summary>What of a copy can be put back now, or null when there is no such copy or it can't be read.</summary>
    public async Task<SettingsBackupChoices?> ChoicesAsync(string id, CancellationToken cancellationToken)
    {
        if (_store.Open(id) is not { } copy)
        {
            return null;
        }

        var now = await NowAsync(cancellationToken).ConfigureAwait(false);
        return new SettingsBackupChoices { ServerVersion = copy.Manifest.ServerVersion, ServerVersionNow = now.ServerVersion, Parts = SettingsPutBackRules.Choices(copy.Manifest, copy.Files, now) };
    }

    /// <summary>Has these files of a copy put back at the next stop. All of them or none: one that can't be refuses the rest.</summary>
    public async Task<SettingsPutBackAnswer> AskAsync(string id, IReadOnlyCollection<string> files, string? by, CancellationToken cancellationToken)
    {
        if (await ChoicesAsync(id, cancellationToken).ConfigureAwait(false) is not { } choices || _store.Find(id) is not { } entry)
        {
            return SettingsPutBackAnswer.NoCopy;
        }

        var parts = choices.Parts.Where(p => p.Blocked is null).SelectMany(p => p.Files.Select(f => new SettingsPutBackFile { Path = f, Part = p.Name })).ToList();
        if (files.Count == 0 || !files.All(f => parts.Exists(p => p.Path == f)))
        {
            return SettingsPutBackAnswer.Refused;
        }

        lock (_lock)
        {
            if (WaitsFor() is not null)
            {
                return SettingsPutBackAnswer.AnotherWaits;
            }

            var request = new SettingsPutBackRequest { Backup = id, CopyUtc = entry.CreatedUtc, Files = parts.Where(p => files.Contains(p.Path)).ToList() };
            if (!JsonStateFile.Write(_file, request, _logger))
            {
                return SettingsPutBackAnswer.NotSaved;
            }

            _asked = request.Id;
            _logger.LogInformation("Server Control Interface: {By} asked to put back {Count} settings files from {Backup} at the next stop", by ?? "an API key", request.Files.Count, id);
            return SettingsPutBackAnswer.Waits;
        }
    }

    /// <summary>
    /// Forgets a request, waiting or done; what is back already stays. False when another is there now, or it isn't as whoever
    /// asks last saw it (a page left open): nothing is forgotten then.
    /// </summary>
    /// <param name="id">Which request.</param>
    /// <param name="done">Whether it was done when last seen.</param>
    public bool Forget(string id, bool done)
    {
        lock (_lock)
        {
            if (Current() is not { } request || request.Id != id || request.DoneUtc is not null != done)
            {
                return false;
            }

            File.Delete(_file);
            return true;
        }
    }

    /// <summary>
    /// Once Jellyfin's services have stopped, and the settings as they are have been copied: puts back what waits. What isn't done waits for the next stop. The stop waits for this however long it takes: a write
    /// left running would come under the next start. The copy just made has found the settings and the copies' drives answering.
    /// </summary>
    public void Stopped()
    {
        if (Plugin.StandsAside)
        {
            return;
        }

        try
        {
            PutBackAsync().GetAwaiter().GetResult();
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Server Control Interface: couldn't put settings back; the next stop tries again");
        }
        finally
        {
            // Jellyfin keeps every library's options in a static, which its own restart doesn't clear (12.4's
            // CollectionFolder.cs:35): it would go on with the old ones, and write them back.
            CollectionFolder.OnCollectionFolderChange();
        }
    }

    /// <summary>
    /// As Jellyfin has started: looks, once, whether what the last stop put back is still so. That stop wrote it once the
    /// services had stopped, but Jellyfin disposes them after that: a task cut off then, or a plugin, can still save its
    /// settings (12.4's ScheduledTaskWorker.cs:540-580). Not to be waited for: a drive may not answer.
    /// </summary>
    /// <param name="stopping">Cancelled as Jellyfin begins to stop.</param>
    /// <returns>The look, for tests.</returns>
    public Task Started(CancellationToken stopping) => Task.Run(async () =>
    {
        try
        {
            await CheckAsync(stopping).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Server Control Interface: couldn't look whether the settings put back are still so");
        }
    });

    private async Task CheckAsync(CancellationToken stopping)
    {
        if (Plugin.StandsAside || Current() is not { DoneUtc: not null, Checked: false } done || !done.Files.Exists(f => f.State == SettingsPutBackFile.Back) || _store.Open(done.Backup) is not { } copy)
        {
            return;
        }

        var now = await NowAsync(CancellationToken.None).ConfigureAwait(false);
        lock (_lock)
        {
            // Once Jellyfin stops, the file is that stop's, then the next start's.
            if (stopping.IsCancellationRequested || Current() is not { } request || request.Id != done.Id)
            {
                return;
            }

            foreach (var file in request.Files.Where(f => f.State == SettingsPutBackFile.Back && now.Files.ContainsKey(f.Path) && copy.Files.TryGetValue(f.Path, out var then) && !SettingsPutBackRules.Same(f.Path, then, now)))
            {
                (file.State, file.Why) = (SettingsPutBackFile.Failed, SettingsPutBackFile.ChangedAgain);
                _logger.LogWarning("Server Control Interface: {Path} was put back, but changed again before Jellyfin was up", file.Path);
            }

            request.Checked = true;
            Save(request);
        }
    }

    private async Task PutBackAsync()
    {
        if (Current() is not { } request)
        {
            return;
        }

        if (request.DoneUtc is not null)
        {
            // The look at it (Started) is over, also when this stop cut it short: what the next start finds changed can be an
            // administrator's.
            if (!request.Checked)
            {
                request.Checked = true;
                Save(request);
            }

            return;
        }

        // It would write over them as it starts again (12.4's Program.cs:205-211).
        if (!string.IsNullOrWhiteSpace(_host.RestoreBackupPath))
        {
            _logger.LogWarning("Server Control Interface: Jellyfin restores one of its own backups now, so the settings to put back wait for the next stop");
            return;
        }

        _logger.LogInformation("Server Control Interface: putting back {Count} settings files from {Backup}", request.Files.Count, request.Backup);
        var now = await NowAsync(CancellationToken.None).ConfigureAwait(false);
        var copy = _store.Open(request.Backup);
        var newest = _store.List().FirstOrDefault() is { } entry ? _store.Read(entry) : null; // the settings as they were: the copy just made, or one the same
        var kept = (newest?.Files ?? new()).Where(f => now.Files.TryGetValue(f.Path, out var bytes) && SettingsBackupStore.Checksum(bytes) == f.Sha256).Select(f => f.Path).ToHashSet(StringComparer.Ordinal);
        foreach (var file in request.Files.Where(f => f.State == SettingsPutBackFile.Waiting))
        {
            // Asked again: a request a stop missed can wait across an update of Jellyfin, or a plugin's removal.
            file.State = SettingsPutBackFile.Failed;
            file.Why = copy is null ? SettingsBackupChoice.Damaged : SettingsPutBackRules.Blocked(file.Path, copy.Manifest, copy.Files, now);
            if (file.Why is not null)
            {
                continue;
            }

            try
            {
                var to = SettingsFiles.FileOf(_paths, file.Path);
                if (!kept.Contains(file.Path))
                {
                    file.Why = SettingsPutBackFile.NotKept; // until it is
                    file.SetAside = SetAside(to, file.Path);
                }

                // Noted before it is written, and not written when that can't be saved: no stop writes a file a second time,
                // over what was changed since. What came of it is saved with the next.
                file.Why = SettingsPutBackFile.CutShort;
                if (!Save(request))
                {
                    return;
                }

                AtomicFile.WriteSettings(to, SettingsPutBackRules.Content(file.Path, copy!.Files[file.Path], now)); // no copy: said above
                (file.State, file.Why) = (SettingsPutBackFile.Back, null);
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Server Control Interface: couldn't put back {Path}", file.Path);
                file.Why = file.Why == SettingsPutBackFile.NotKept ? file.Why : SettingsPutBackFile.NotWritten;
            }
        }

        request.DoneUtc = DateTime.UtcNow;
        Save(request);
        _logger.LogInformation("Server Control Interface: put back {Back} of {Count} settings files from {Backup}", request.Files.Count(f => f.State == SettingsPutBackFile.Back), request.Files.Count, request.Backup);
    }

    // Keeps what is there now when the copy made first doesn't have it: it left it out (over 5 MB, not whole, not readable),
    // or it was saved since. Whether there was anything. What can't be kept throws, and isn't written over.
    private bool SetAside(string file, string path)
    {
        byte[] bytes;
        try
        {
            bytes = File.ReadAllBytes(file);
        }
        catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException)
        {
            return false;
        }

        AtomicFile.WritePrivate(Path.Combine(_store.Folder, "replaced", path), bytes);
        return true;
    }

    private bool Save(SettingsPutBackRequest request)
    {
        lock (_lock)
        {
            return JsonStateFile.Write(_file, request, _logger);
        }
    }

    private async Task<SettingsNow> NowAsync(CancellationToken cancellationToken)
    {
        // Of a plugin with several versions on the disk, the one that runs.
        var plugins = (Plugin.Installed(_plugins) ?? throw new InvalidOperationException("Jellyfin's list of plugins keeps changing"))
            .Where(p => p.Manifest.Status != PluginStatus.Deleted)
            .OrderByDescending(p => p.Instance is not null).ThenByDescending(p => p.Version)
            .GroupBy(p => p.Id)
            .Select(versions =>
            {
                // One updated while turned off has its assemblies listed under the version before alone, until the next start
                // (12.4's PluginManager.cs:245, 827).
                var plugin = SettingsBackupPlugin.Of(versions.First());
                if (plugin.File is null)
                {
                    plugin.Guesses = versions.SelectMany(v => SettingsBackupPlugin.Of(v).Guesses).ToList();
                }

                return plugin;
            })
            .ToList();
        var (files, _) = await SettingsFiles.ReadAsync(_paths, cancellationToken).ConfigureAwait(false);
        return new SettingsNow(_host.ApplicationVersionString, plugins, SettingsFiles.Libraries(_paths).ToHashSet(StringComparer.Ordinal), files.ToDictionary(f => f.Path, f => f.Bytes, StringComparer.Ordinal))
        {
            Ffmpeg = _config.GetEncodingOptions().EncoderAppPath
        };
    }
}
