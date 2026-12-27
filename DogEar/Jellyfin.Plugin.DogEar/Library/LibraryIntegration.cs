using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Configuration;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Plugins;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Jellyfin has no "Audiobooks" library content type (the list is fixed in the server), so the Books libraries chosen
/// in this plugin get audiobook behaviour instead. Server side, that means keeping them out of Jellyfin's own
/// "Recently Added" home rows for every user, using the same per-user setting as Settings › Home › "Exclude from latest".
/// Only ids this plugin added are ever removed again: when the setting changes, and when the plugin is uninstalled.
/// Each pass first has the settings follow the libraries Jellyfin has now (<see cref="LibraryFollow"/>): a renamed
/// library has a new id.
/// </summary>
public sealed class LibraryIntegration : IHostedService
{
    private readonly IUserManager _users;
    private readonly BookIndex _index;
    private readonly ILogger<LibraryIntegration> _logger;
    private readonly SemaphoreSlim _gate = new(1, 1);

    // Set as the plugin is uninstalled: no pass adds an exclusion after it (gap 4). Never cleared: Jellyfin removes the
    // plugin at its next start.
    private volatile bool _uninstalled;

    // Whether the last save of the record failed. The plugin holds the record all the same (a pass that took it for the
    // users' own exclusions would never take them out), so it looks saved: the next pass saves it again.
    private bool _recordUnsaved;

    // A pass that found the library list unreadable, or couldn't save its record, runs again after RetryAfter; StopAsync
    // stops it (a Restart).
    private readonly object _retryLock = new();
    private Timer? _retry;
    private volatile bool _stopped;

    // 1 while a pass a library's change asked for hasn't begun: the changes that come until then (a rename raises
    // several) are that pass's.
    private int _changePass;

    // What the books were last listed by (ListAgain); null before the first pass.
    private volatile Listing? _listedBy;

    public LibraryIntegration(IUserManager users, BookIndex index, ILogger<LibraryIntegration> logger)
    {
        _users = users;
        _index = index;
        _logger = logger;
    }

    /// <summary>Gets or sets how long after a start its pass runs: libraries may not be loaded the instant the server starts (tests shorten it).</summary>
    public static TimeSpan StartDelay { get; set; } = TimeSpan.FromSeconds(20);

    /// <summary>Gets or sets how long after a pass that couldn't read the library list, or save its record, it runs again (tests shorten it).</summary>
    public static TimeSpan RetryAfter { get; set; } = TimeSpan.FromSeconds(60);

    public Task StartAsync(CancellationToken cancellationToken)
    {
        if (Plugin.StandsAside)
        {
            return Task.CompletedTask; // another copy of the plugin runs (see the remarks on Plugin): it keeps the exclusions
        }

        if (Plugin.Instance is { } plugin)
        {
            plugin.ConfigurationChanged += OnConfigurationChanged;
        }

        Plugin.Uninstalling += OnUninstalling;
        _index.LibrariesChanged += OnLibrariesChanged;
        Storage.DataHold.Ended += OnHoldEnded;

        _ = ApplyLoggedAsync(StartDelay, cancellationToken);
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        if (Plugin.Instance is { } plugin)
        {
            plugin.ConfigurationChanged -= OnConfigurationChanged;
        }

        Plugin.Uninstalling -= OnUninstalling;
        _index.LibrariesChanged -= OnLibrariesChanged;
        Storage.DataHold.Ended -= OnHoldEnded;
        lock (_retryLock)
        {
            _stopped = true;
            _retry?.Dispose();
            _retry = null;
        }

        return Task.CompletedTask;
    }

    /// <summary>
    /// Brings every user's "exclude from latest" list in line with the plugin setting. Not in a copy of the plugin that
    /// stands aside (a new user's, say): it would save its own settings, as they were when it started, over the file.
    /// Nor on the defaults the plugin runs on while its settings file couldn't be read (Plugin.SettingsUnread): they
    /// would keep every Books library out of every user's Recently Added. Nor while DogEar holds its work
    /// (Storage.DataHold): the hold's end runs it. The settings first follow the libraries there are, in the pass's
    /// own turn.
    /// </summary>
    public Task ApplyAsync() =>
        Plugin.Instance is { } plugin && !Plugin.StandsAside && !plugin.SettingsUnread && !Storage.DataHold.Held
            ? ApplyAsync(() => Followed(plugin), plugin.SaveExcludedForUsers, removeAll: false)
            : Task.CompletedTask;

    // The settings, once they follow the libraries Jellyfin has now; null while the list can't be read. The pass then
    // changes nothing and runs again later: on settings that don't follow, it would take a renamed library's old id
    // off the record, and the new id, which Jellyfin put in the users' lists itself, would never get on it.
    private PluginConfiguration? Followed(Plugin plugin)
    {
        IReadOnlyList<KnownLibrary> now;
        IReadOnlySet<Guid> others;
        try
        {
            (now, others) = _index.LibrariesNow();
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "DogEar couldn't read Jellyfin's library list: its settings and Recently Added's exclusions stay as they are, and are checked again in {Seconds} seconds", RetryAfter.TotalSeconds);
            RetryLater();
            return null;
        }

        _listedBy ??= Listing.By(plugin.Configuration); // the first pass: nothing has changed yet
        try
        {
            if (plugin.FollowLibraries(now, others))
            {
                _logger.LogInformation("DogEar: its settings follow Jellyfin's libraries, which changed ({Libraries})", string.Join(", ", now.Select(n => n.Name)));
            }
        }
        catch (Exception)
        {
            RetryLater(); // followed, not saved: the next pass saves
            throw;
        }
        finally
        {
            ListAgain(plugin.Configuration);
        }

        return plugin.Configuration;
    }

    // Has the books listed again when the picks the plugin holds, or the libraries it knows, aren't those they were last
    // listed by, however they changed: followed to a new id, or by a save, also one that failed (the plugin holds its
    // settings all the same). The library's own event has them listed again too, but only once
    // BookIndex.MinRebuildInterval has passed.
    private void ListAgain(PluginConfiguration config)
    {
        var listing = Listing.By(config);
        if (_listedBy is not { } last || !last.Picks.SequenceEqual(listing.Picks) || !ReferenceEquals(last.Known, listing.Known))
        {
            _listedBy = listing;
            _index.Invalidate();
        }
    }

    // The picked libraries and the libraries on record. The record is compared by reference: LibraryFollow gives the
    // settings a new one only when it changed, and a save keeps the one there is (Plugin.UpdateConfiguration).
    private sealed record Listing(Guid[] Picks, KnownLibrary[] Known)
    {
        public static Listing By(PluginConfiguration config) => new(config.LibraryIds ?? Array.Empty<Guid>(), config.KnownLibraries ?? Array.Empty<KnownLibrary>());
    }

    /// <summary>
    /// Takes the plugin's additions out of every user's list again (the plugin is being uninstalled). Their record is in
    /// the settings: while those are unread the plugin holds the defaults' empty record, so the file is read once more
    /// (Plugin.SettingsOnRecord). When it still can't be read the exclusions stay, which is logged, and the uninstall goes
    /// on: refusing it would leave an admin no way to remove a DogEar whose settings can't be read.
    /// </summary>
    /// <returns>Whether the removal ran.</returns>
    public async Task<bool> RemoveAllAsync()
    {
        if (Plugin.Instance is not { } plugin)
        {
            return false;
        }

        if (!plugin.SettingsUnread)
        {
            await ApplyAsync(() => plugin.Configuration, plugin.SaveExcludedForUsers, removeAll: true).ConfigureAwait(false);
            return true;
        }

        if (plugin.SettingsOnRecord() is { } onRecord)
        {
            await ApplyAsync(() => onRecord, plugin.SaveExcludedForUsers, removeAll: true).ConfigureAwait(false); // unread settings save nothing
            return true;
        }

        _logger.LogError("DogEar can't read its settings, which record the Recently Added exclusions it added to users' home settings: they stay in users' lists after the uninstall");
        return false;
    }

    /// <summary>
    /// The work itself, on the settings as they are once it has its turn (a pass that waited for another sees what
    /// changed meanwhile); <paramref name="save"/> puts the new record on the settings as they are when it ends, which
    /// may have been changed while it ran (tests pass their own).
    /// </summary>
    public async Task ApplyAsync(Func<PluginConfiguration?> settings, Action<UserExclusions[]> save, bool removeAll)
    {
        await _gate.WaitAsync().ConfigureAwait(false);
        try
        {
            if (!removeAll && _uninstalled)
            {
                return; // a pass that waited on the gate during the uninstall, or came after it, adds nothing
            }

            if (settings() is not { } config)
            {
                return; // no settings to go by for now (Followed)
            }

            var record = (config.ExcludedForUsers ?? Array.Empty<UserExclusions>())
                .GroupBy(x => x.UserId)
                .ToDictionary(g => g.Key, g => g.SelectMany(x => x.LibraryIds ?? Array.Empty<Guid>()).ToHashSet());
            var next = new Dictionary<Guid, HashSet<Guid>>(); // the present users' additions; users that are gone drop out
            var wanted = new HashSet<Guid>();

            // Libraries Jellyfin doesn't have for now that the settings still mean (LibraryFollow): what the plugin added
            // for one stays, in the lists and on record, so that it can follow the library once it is back.
            var missing = new HashSet<Guid>();
            if (!removeAll && config.HideNativeRecentlyAdded)
            {
                // An empty list would take every exclusion out: leave them, and the record, as they are.
                if (!_index.TryGetLibraries(out var libraries))
                {
                    _logger.LogWarning("DogEar couldn't read Jellyfin's library list: Recently Added's exclusions stay as they are, and are checked again in {Seconds} seconds", RetryAfter.TotalSeconds);
                    RetryLater();
                    return;
                }

                wanted = libraries.Select(l => l.Id).ToHashSet();
                missing = (config.KnownLibraries ?? Array.Empty<KnownLibrary>()).Where(k => k is { Gone: true }).Select(k => k.Id).ToHashSet();
            }

            foreach (var user in _users.GetUsers())
            {
                try
                {
                    var added = await ApplyToAsync(user, record.TryGetValue(user.Id, out var known) ? known : new HashSet<Guid>(), wanted, missing).ConfigureAwait(false);
                    if (added.Count > 0)
                    {
                        next[user.Id] = added;
                    }
                }
                catch (Exception ex)
                {
                    _logger.LogWarning(ex, "DogEar: could not update home settings for {User}", user.Username);

                    // What the plugin added for them stays recorded: ids they don't have are dropped from the record on the
                    // next run.
                    if (record.TryGetValue(user.Id, out var known) && known.Count > 0)
                    {
                        next[user.Id] = new HashSet<Guid>(known);
                    }
                }
            }

            if (_recordUnsaved || !SameRecord(record, next))
            {
                _recordUnsaved = true;
                save(next.OrderBy(kv => kv.Key)
                    .Select(kv => new UserExclusions { UserId = kv.Key, LibraryIds = kv.Value.OrderBy(id => id).ToArray() })
                    .ToArray());
                _recordUnsaved = false;
            }
        }
        catch (Exception) when (!removeAll && _recordUnsaved)
        {
            RetryLater();
            throw;
        }
        finally
        {
            _gate.Release();
        }
    }

    // Brings one user's exclusions in line with the libraries wanted, and returns what of them the plugin added, from
    // what it had added before (known). What it added for a library that is missing stays.
    private async Task<HashSet<Guid>> ApplyToAsync(User user, HashSet<Guid> known, HashSet<Guid> wanted, HashSet<Guid> missing)
    {
        var userConfig = _users.GetUserDto(user).Configuration;
        var excludes = (userConfig.LatestItemsExcludes ?? Array.Empty<Guid>()).ToHashSet();
        var added = new HashSet<Guid>(known);
        var before = excludes.Count;
        var changed = false;

        // Take out only what the plugin added and no longer wants; a library the user excluded themselves was never the
        // plugin's to add, so it is never recorded and never removed.
        foreach (var id in added.Where(id => !wanted.Contains(id) && !missing.Contains(id)).ToList())
        {
            changed |= excludes.Remove(id);
            added.Remove(id);
        }

        foreach (var id in wanted)
        {
            if (excludes.Add(id))
            {
                added.Add(id);
                changed = true;
            }
        }

        if (changed)
        {
            userConfig.LatestItemsExcludes = excludes.ToArray();
            await _users.UpdateConfigurationAsync(user.Id, userConfig).ConfigureAwait(false);
            _logger.LogInformation("DogEar: updated Recently Added exclusions for {User} ({Before} -> {After})", user.Username, before, excludes.Count);
        }

        return added;
    }

    // Whether the saved record holds the same additions as the new one (which has no users with none).
    private static bool SameRecord(Dictionary<Guid, HashSet<Guid>> saved, Dictionary<Guid, HashSet<Guid>> next) =>
        saved.Count(kv => kv.Value.Count > 0) == next.Count && next.All(kv => saved.TryGetValue(kv.Key, out var ids) && ids.SetEquals(kv.Value));

    private void OnConfigurationChanged(object? sender, BasePluginConfiguration e)
    {
        _listedBy = e is PluginConfiguration config ? Listing.By(config) : null;
        _index.Invalidate(); // whatever changed: other settings shape the books too
        _ = ApplyLoggedAsync();
    }

    private void OnHoldEnded() => _ = ApplyLoggedAsync();

    // Raised on Jellyfin's thread, inside its change to the library: the pass runs on another.
    private void OnLibrariesChanged(object? sender, EventArgs e)
    {
        if (Interlocked.Exchange(ref _changePass, 1) == 0)
        {
            _ = Task.Run(() =>
            {
                Volatile.Write(ref _changePass, 0); // a change from here on may come after this pass read the libraries
                return ApplyLoggedAsync();
            });
        }
    }

    // A pass nothing waits for: its failure is logged here. None once the start it waits after is given up, or the plugin
    // stopped meanwhile: a Restart runs the next server in the same process (Jellyfin.Server/Program.cs v12.4 lines
    // 145-163), where this one's pass would run beside the next one's.
    private async Task ApplyLoggedAsync(TimeSpan delay = default, CancellationToken ct = default)
    {
        try
        {
            await Task.Delay(delay, ct).ConfigureAwait(false);
            if (!_stopped)
            {
                await ApplyAsync().ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "DogEar: could not bring Recently Added's exclusions in line with its settings");
        }
    }

    private void RetryLater()
    {
        lock (_retryLock)
        {
            if (_stopped)
            {
                return;
            }

            _retry ??= new Timer(_ => _ = ApplyLoggedAsync(), null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
            _retry.Change(RetryAfter, Timeout.InfiniteTimeSpan);
        }
    }

    // Jellyfin's uninstall doesn't wait for anything, so this finishes before returning.
    private void OnUninstalling(object? sender, EventArgs e)
    {
        _uninstalled = true;
        try
        {
            if (RemoveAllAsync().GetAwaiter().GetResult())
            {
                _logger.LogInformation("DogEar: removed its Recently Added exclusions before being uninstalled");
            }
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "DogEar: could not remove its Recently Added exclusions while being uninstalled");
        }
    }
}
