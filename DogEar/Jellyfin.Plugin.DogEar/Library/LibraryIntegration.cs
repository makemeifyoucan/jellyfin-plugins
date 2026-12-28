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
/// Has the settings follow the libraries Jellyfin has now (<see cref="LibraryFollow"/>): a renamed library has a new id.
/// Then takes the audiobook libraries out of the users' "exclude from latest" lists (Settings › Home) again, where versions
/// up to 0.12 put them to keep them out of Jellyfin's Recently Added: that kept them out of its Continue Listening too.
/// <see cref="LatestRows"/> does it now, and nothing is added to the lists. Only ids on record as the plugin's
/// (<see cref="PluginConfiguration.ExcludedForUsers"/>) are taken out, never a library a user excluded themselves. A user
/// whose list couldn't be saved stays on record for the next pass, and the uninstall takes out what is left.
/// </summary>
public sealed class LibraryIntegration : IHostedService
{
    private readonly IUserManager _users;
    private readonly BookIndex _index;
    private readonly ILogger<LibraryIntegration> _logger;
    private readonly SemaphoreSlim _gate = new(1, 1);

    // Set as the plugin is uninstalled: no pass runs after it (gap 4). Never cleared: Jellyfin removes the
    // plugin at its next start.
    private volatile bool _uninstalled;

    // Whether the last save of the record failed. The plugin holds the record all the same, so it looks saved: the next pass
    // saves it again.
    private bool _recordUnsaved;

    // A pass that found the library list unreadable, or couldn't save its record or the settings, runs again after RetryAfter; StopAsync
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
            return Task.CompletedTask; // another copy of the plugin runs (see the remarks on Plugin): it does this work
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
    /// Has the settings follow the libraries there are, then takes the plugin's additions out of every user's "exclude from
    /// latest" list. Not in a copy of the plugin that stands aside: it would save its own settings, as they were when it
    /// started, over the file. Nor on the defaults the plugin runs on while its settings file couldn't be read
    /// (Plugin.SettingsUnread): they have no record. Nor while DogEar holds its work (Storage.DataHold): the hold's end
    /// runs it.
    /// </summary>
    public Task ApplyAsync() =>
        Plugin.Instance is { } plugin && !Plugin.StandsAside && !plugin.SettingsUnread && !Storage.DataHold.Held
            ? ApplyAsync(() => Followed(plugin), plugin.SaveExcludedForUsers, uninstall: false)
            : Task.CompletedTask;

    // The settings, once they follow the libraries Jellyfin has now; null while the list can't be read. The pass then
    // changes nothing and runs again later: on settings that don't follow, it would take a renamed library's old id
    // off the record, and the new id, which Jellyfin put in the users' lists itself, would stay in them.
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
            _logger.LogWarning(ex, "DogEar couldn't read Jellyfin's library list: its settings stay as they are, and are checked again in {Seconds} seconds", RetryAfter.TotalSeconds);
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
            await ApplyAsync(() => plugin.Configuration, plugin.SaveExcludedForUsers, uninstall: true).ConfigureAwait(false);
            return true;
        }

        if (plugin.SettingsOnRecord() is { } onRecord)
        {
            await ApplyAsync(() => onRecord, plugin.SaveExcludedForUsers, uninstall: true).ConfigureAwait(false); // unread settings save nothing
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
    public async Task ApplyAsync(Func<PluginConfiguration?> settings, Action<UserExclusions[]> save, bool uninstall)
    {
        await _gate.WaitAsync().ConfigureAwait(false);
        try
        {
            if (!uninstall && _uninstalled)
            {
                return; // a pass that waited on the gate during the uninstall, or came after it
            }

            if (settings() is not { } config)
            {
                return; // no settings to go by for now (Followed)
            }

            var record = (config.ExcludedForUsers ?? Array.Empty<UserExclusions>())
                .GroupBy(x => x.UserId)
                .ToDictionary(g => g.Key, g => g.SelectMany(x => x.LibraryIds ?? Array.Empty<Guid>()).ToHashSet());
            var next = new Dictionary<Guid, HashSet<Guid>>(); // what couldn't be taken out; users that are gone drop out
            foreach (var user in _users.GetUsers())
            {
                if (!record.TryGetValue(user.Id, out var added) || added.Count == 0)
                {
                    continue;
                }

                try
                {
                    await TakeOutAsync(user, added).ConfigureAwait(false);
                }
                catch (Exception ex)
                {
                    _logger.LogWarning(ex, "DogEar: could not update home settings for {User}", user.Username);
                    next[user.Id] = added;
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
        catch (Exception) when (!uninstall && _recordUnsaved)
        {
            RetryLater();
            throw;
        }
        finally
        {
            _gate.Release();
        }
    }

    // Takes what the plugin added out of one user's list.
    private async Task TakeOutAsync(User user, HashSet<Guid> added)
    {
        var userConfig = _users.GetUserDto(user).Configuration;
        var before = userConfig.LatestItemsExcludes ?? Array.Empty<Guid>();
        var after = before.Where(id => !added.Contains(id)).ToArray();
        if (after.Length < before.Length)
        {
            userConfig.LatestItemsExcludes = after;
            await _users.UpdateConfigurationAsync(user.Id, userConfig).ConfigureAwait(false);
            _logger.LogInformation("DogEar: took its audiobook libraries out of {User}'s \"exclude from latest\" list ({Before} -> {After})", user.Username, before.Length, after.Length);
        }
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
            _logger.LogError(ex, "DogEar: could not follow Jellyfin's libraries, or take its Recently Added exclusions out");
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
