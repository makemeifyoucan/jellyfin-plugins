using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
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

    private const int UninstallTries = 3;
    private static readonly TimeSpan UninstallTime = TimeSpan.FromSeconds(10); // no try begins after it

    // Whether the last save of the record failed. The plugin holds the record all the same, so it looks saved: the next pass
    // saves it again.
    private bool _recordUnsaved;

    // A pass that failed, or left something undone, runs again later; StopAsync stops it (a Restart).
    private readonly object _retryLock = new();
    private Timer? _retry;
    private int _unsavedPasses; // how many passes on end left a user's list unsaved; under _gate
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

    /// <summary>Gets or sets how long after a pass that failed, or couldn't save one user's list, it runs again (tests shorten it).</summary>
    public static TimeSpan RetryAfter { get; set; } = TimeSpan.FromSeconds(60);

    // For a user's list, longer each time, up to ten times: one that can never be saved doesn't fill the log.
    private TimeSpan UnsavedRetryAfter => RetryAfter * Math.Min(1 << Math.Min(_unsavedPasses, 4), 10);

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
    /// <returns>Whether all of them are out.</returns>
    public async Task<bool> RemoveAllAsync()
    {
        if (Plugin.Instance is not { } plugin)
        {
            return false;
        }

        if (!plugin.SettingsUnread)
        {
            return await RemoveAllAsync(plugin, () => plugin.Configuration).ConfigureAwait(false);
        }

        if (plugin.SettingsOnRecord() is { } onRecord)
        {
            return await RemoveAllAsync(plugin, () => onRecord).ConfigureAwait(false); // unread settings save nothing
        }

        _logger.LogError("DogEar can't read its settings, which record the Recently Added exclusions it added to users' home settings: they stay in users' lists after the uninstall");
        return false;
    }

    // Tried again a moment later when something couldn't be saved (Jellyfin's database busy): no pass comes after it. Not for
    // long: the dashboard waits for the uninstall.
    private async Task<bool> RemoveAllAsync(Plugin plugin, Func<PluginConfiguration> settings)
    {
        var began = Environment.TickCount64;
        for (var tries = 1; tries <= UninstallTries && Environment.TickCount64 - began < UninstallTime.TotalMilliseconds; tries++)
        {
            if (tries > 1)
            {
                await Task.Delay(TimeSpan.FromSeconds(1)).ConfigureAwait(false);
            }

            try
            {
                if (await ApplyAsync(settings, plugin.SaveExcludedForUsers, uninstall: true).ConfigureAwait(false))
                {
                    return true;
                }
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "DogEar: could not remove its Recently Added exclusions while being uninstalled");
            }
        }

        _logger.LogError("DogEar couldn't finish taking its Recently Added exclusions out of users' home settings: for each user a warning above names, an audiobook library stays out of Recently Added until it is ticked again in that user's Settings, Home");
        return false;
    }

    /// <summary>
    /// The work itself, on the settings as they are once it has its turn (a pass that waited for another sees what
    /// changed meanwhile); <paramref name="save"/> puts the new record on the settings as they are when it ends, which
    /// may have been changed while it ran (tests pass their own).
    /// </summary>
    /// <returns>Whether the pass did all of its work. If not, it runs again later, but for an uninstall's.</returns>
    public async Task<bool> ApplyAsync(Func<PluginConfiguration?> settings, Action<UserExclusions[]> save, bool uninstall)
    {
        await _gate.WaitAsync().ConfigureAwait(false);
        var done = false;
        var again = RetryAfter;
        try
        {
            if (!uninstall && _uninstalled)
            {
                return done = true; // a pass that waited on the gate during the uninstall, or came after it
            }

            if (settings() is not { } config)
            {
                return false; // no settings to go by for now (Followed)
            }

            var record = (config.ExcludedForUsers ?? Array.Empty<UserExclusions>())
                .GroupBy(x => x.UserId)
                .Select(g => (User: g.Key, Added: g.SelectMany(x => x.LibraryIds ?? Array.Empty<Guid>()).ToHashSet()))
                .Where(x => x.Added.Count > 0)
                .ToDictionary(x => x.User, x => x.Added);
            var next = new Dictionary<Guid, HashSet<Guid>>(); // what couldn't be taken out; users that are gone drop out
            foreach (var user in _users.GetUsers())
            {
                if (!record.TryGetValue(user.Id, out var added))
                {
                    continue;
                }

                try
                {
                    await TakeOutAsync(user.Id, added).ConfigureAwait(false);
                }
                catch (Exception ex)
                {
                    if (uninstall)
                    {
                        _logger.LogWarning(ex, "DogEar: could not update home settings for {User}", user.Username);
                    }
                    else
                    {
                        _logger.LogWarning(ex, "DogEar: could not update home settings for {User}: it tries again in {Seconds} seconds", user.Username, UnsavedRetryAfter.TotalSeconds);
                    }

                    next[user.Id] = added;
                }
            }

            (again, _unsavedPasses) = next.Count > 0 ? (UnsavedRetryAfter, _unsavedPasses + 1) : (RetryAfter, 0);
            if (_recordUnsaved || next.Count != record.Count)
            {
                _recordUnsaved = true;
                save(next.OrderBy(kv => kv.Key)
                    .Select(kv => new UserExclusions { UserId = kv.Key, LibraryIds = kv.Value.OrderBy(id => id).ToArray() })
                    .ToArray());
                _recordUnsaved = false;
            }

            return done = next.Count == 0;
        }
        finally
        {
            if (!done && !uninstall)
            {
                RetryLater(again); // nothing else runs a pass until a setting or a library changes
            }

            _gate.Release();
        }
    }

    // Takes what the plugin added out of one user's list.
    private async Task TakeOutAsync(Guid userId, HashSet<Guid> added)
    {
        // As they are now: the save writes all of the user's settings, and those of the users before may have taken a while.
        // Known limit: a change the user makes in the moment between this and the save is lost. Jellyfin's lock is its own.
        if (_users.GetUserById(userId) is not { } user)
        {
            return;
        }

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

    private void RetryLater(TimeSpan after)
    {
        lock (_retryLock)
        {
            if (_stopped)
            {
                return;
            }

            _retry ??= new Timer(_ => _ = ApplyLoggedAsync(), null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
            _retry.Change(after, Timeout.InfiniteTimeSpan);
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
