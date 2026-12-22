using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Controller;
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
    private readonly ILogger<SettingsPutBackService> _logger;
    private readonly SettingsBackupStore _store;
    private readonly string _file;
    private readonly object _lock = new(); // the request's file: read and written in one turn

    public SettingsPutBackService(IServerApplicationPaths paths, IServerApplicationHost host, IPluginManager plugins, ILogger<SettingsPutBackService> logger)
    {
        _paths = paths;
        _host = host;
        _plugins = plugins;
        _logger = logger;
        var folder = SettingsBackupService.FolderIn(paths);
        _store = new SettingsBackupStore(folder, logger);
        _file = Path.Combine(Path.GetDirectoryName(folder)!, "put-back.json"); // the folder has one above it
    }

    /// <summary>Gets or sets how long a stop gives it, once the services have stopped. Set by tests alone.</summary>
    public TimeSpan Limit { get; set; } = TimeSpan.FromSeconds(5);

    /// <summary>What waits to be put back, or what was at the last stop that did; null for neither.</summary>
    public SettingsPutBackRequest? Current()
    {
        lock (_lock)
        {
            return JsonStateFile.Read<SettingsPutBackRequest>(_file, _logger, "nothing is put back") is { Files: not null, Backup: not null } request ? request : null;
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

            _logger.LogInformation("Server Control Interface: {By} asked to put back {Count} settings files from {Backup} at the next stop", by ?? "an API key", request.Files.Count, id);
            return SettingsPutBackAnswer.Waits;
        }
    }

    /// <summary>
    /// Forgets a request, waiting or done; what is back already stays. False when another is there now, or it isn't as whoever
    /// asks last saw it (a page left open): nothing is forgotten then. Null when there is none.
    /// </summary>
    /// <param name="id">Which request.</param>
    /// <param name="done">Whether it was done when last seen.</param>
    public bool? Forget(string id, bool done)
    {
        lock (_lock)
        {
            if (Current() is not { } request)
            {
                return null;
            }

            if (request.Id != id || request.DoneUtc is not null != done)
            {
                return false;
            }

            File.Delete(_file);
            return true;
        }
    }

    /// <summary>
    /// As Jellyfin begins to stop: whether something waits. Noted as cut short from here on, for a stop that is killed at any
    /// point before <see cref="Stopped"/> has done it.
    /// </summary>
    public bool Stopping(CancellationToken cancellationToken)
    {
        lock (_lock)
        {
            if (Current() is not { DoneUtc: null } request)
            {
                return false;
            }

            cancellationToken.ThrowIfCancellationRequested(); // read too late: the stop has gone on

            request.Missed = SettingsPutBackRequest.CutShort;
            JsonStateFile.Write(_file, request, _logger);
            return true;
        }
    }

    /// <summary>
    /// Once Jellyfin's services have stopped: puts back what waits, unless the settings as they are couldn't be copied
    /// first. What isn't done in time waits for the next stop.
    /// </summary>
    public void Stopped(bool copied)
    {
        if (Plugin.StandsAside)
        {
            return;
        }

        using var giveUp = new CancellationTokenSource();
        try
        {
            // On a thread of its own, which a file on a drive that doesn't answer can hold for good.
            if (!Task.Run(() => PutBackAsync(copied, giveUp.Token)).Wait(Limit))
            {
                _logger.LogError("Server Control Interface: putting settings back took too long; the next stop goes on with it");
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Server Control Interface: couldn't put settings back; the next stop tries again");
        }
        finally
        {
            giveUp.Cancel();
        }
    }

    private async Task PutBackAsync(bool copied, CancellationToken cancellationToken)
    {
        if (Current() is not { DoneUtc: null } request)
        {
            return;
        }

        if (!copied)
        {
            request.Missed = SettingsPutBackRequest.NotCopied;
            Save(request);
            return;
        }

        if (!Save(request))
        {
            return; // nor could what becomes of the files be: the next stop would write them again, over newer changes
        }

        var now = await NowAsync(cancellationToken).ConfigureAwait(false);
        var copy = _store.Open(request.Backup);
        var saved = _store.List().FirstOrDefault() is { } newest ? _store.Read(newest) : null; // the settings as they were: the copy just made, or the same
        foreach (var file in request.Files.Where(f => f.State == SettingsPutBackFile.Waiting))
        {
            cancellationToken.ThrowIfCancellationRequested();
            // Asked again: a request a stop missed can wait across an update of Jellyfin, or a plugin's removal.
            file.Why = copy is null ? SettingsBackupChoice.Damaged : SettingsPutBackRules.Blocked(file.Path, copy.Manifest, copy.Files, now) ?? Write(file, copy.Files[file.Path], now, saved);
            file.State = file.Why is null ? SettingsPutBackFile.Back : SettingsPutBackFile.Failed;
            if (!Save(request)) // each as it is done: a stop killed here goes on after it at the next
            {
                File.Delete(_file);
                _logger.LogError("Server Control Interface: stopped putting settings back after {Path}, as what is done can't be saved", file.Path);
                return;
            }
        }

        (request.DoneUtc, request.Missed) = (DateTime.UtcNow, null);
        Save(request);
        _logger.LogInformation("Server Control Interface: put back {Back} of {Count} settings files from {Backup}", request.Files.Count(f => f.State == SettingsPutBackFile.Back), request.Files.Count, request.Backup);
    }

    // Writes a file where it goes; why not, or null when it is there.
    private string? Write(SettingsPutBackFile file, byte[] then, SettingsNow now, SettingsBackupManifest? saved)
    {
        try
        {
            var to = SettingsFiles.FileOf(_paths, file.Path);
            if (File.Exists(to) && !(now.Files.TryGetValue(file.Path, out var bytes) && saved?.Files.Find(f => f.Path == file.Path)?.Sha256 == SettingsBackupStore.Checksum(bytes)))
            {
                // The copy made first left it out (over 5 MB, or not whole), or it was saved since: writing over it would lose it.
                var aside = Path.Combine(_store.Folder, "replaced", file.Path);
                Directory.CreateDirectory(Path.GetDirectoryName(aside)!); // under the copies' folder, which only this account can read
                File.Copy(to, aside, true);
                file.SetAside = true;
            }

            AtomicFile.WriteSettings(to, SettingsPutBackRules.Content(file.Path, then, now));
            if (file.Path.StartsWith(SettingsFiles.LibrariesPrefix, StringComparison.Ordinal))
            {
                // Jellyfin keeps every library's options in a static, which its own restart doesn't clear (12.4's
                // CollectionFolder.cs:35): it would go on with the old ones, and write them back. Here and not at the end,
                // which a later file on a drive that doesn't answer can keep from coming.
                CollectionFolder.OnCollectionFolderChange();
            }

            return null;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Server Control Interface: couldn't put back {Path}", file.Path);
            return SettingsPutBackFile.NotWritten;
        }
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
        // Of a plugin with several versions on the disk, the one that runs. One that doesn't run doesn't say which its settings
        // file is: also known by its assemblies, as the file is named after its own unless the plugin says otherwise.
        var plugins = (Plugin.Installed(_plugins) ?? throw new InvalidOperationException("Jellyfin's list of plugins keeps changing"))
            .Where(p => p.Manifest.Status != PluginStatus.Deleted)
            .OrderByDescending(p => p.Instance is not null).ThenByDescending(p => p.Version)
            .DistinctBy(p => p.Id)
            .SelectMany(p => p.Instance is not null ? new[] { SettingsBackupPlugin.Of(p) } : p.DllFiles.Select(d => Off(p, d)).Prepend(SettingsBackupPlugin.Of(p)))
            .ToList();
        var (files, _) = await SettingsFiles.ReadAsync(_paths, cancellationToken).ConfigureAwait(false);
        return new SettingsNow(_host.ApplicationVersionString, plugins, SettingsFiles.Libraries(_paths).ToHashSet(StringComparer.Ordinal), files.ToDictionary(f => f.Path, f => f.Bytes, StringComparer.Ordinal));
    }

    private static SettingsBackupPlugin Off(LocalPlugin plugin, string dll)
    {
        var off = SettingsBackupPlugin.Of(plugin);
        off.File = Path.ChangeExtension(Path.GetFileName(dll), ".xml");
        return off;
    }
}
