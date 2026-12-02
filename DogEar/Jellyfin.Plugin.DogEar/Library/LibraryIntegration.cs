using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data.Events.Users;
using Jellyfin.Plugin.DogEar.Configuration;
using MediaBrowser.Controller.Events;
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
/// </summary>
public sealed class LibraryIntegration : IHostedService
{
    private readonly IUserManager _users;
    private readonly BookIndex _index;
    private readonly ILogger<LibraryIntegration> _logger;
    private readonly SemaphoreSlim _gate = new(1, 1);

    public LibraryIntegration(IUserManager users, BookIndex index, ILogger<LibraryIntegration> logger)
    {
        _users = users;
        _index = index;
        _logger = logger;
    }

    public Task StartAsync(CancellationToken cancellationToken)
    {
        if (Plugin.Instance is { } plugin)
        {
            plugin.ConfigurationChanged += OnConfigurationChanged;
        }

        Plugin.Uninstalling += OnUninstalling;

        // Libraries may not be loaded the instant the server starts; give it a moment.
        _ = Task.Delay(TimeSpan.FromSeconds(20), cancellationToken).ContinueWith(_ => ApplyAsync(), TaskScheduler.Default);
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        if (Plugin.Instance is { } plugin)
        {
            plugin.ConfigurationChanged -= OnConfigurationChanged;
        }

        Plugin.Uninstalling -= OnUninstalling;
        return Task.CompletedTask;
    }

    /// <summary>
    /// Brings every user's "exclude from latest" list in line with the plugin setting.
    /// </summary>
    public Task ApplyAsync() =>
        Plugin.Instance is { } plugin ? ApplyAsync(plugin.Configuration, plugin.SaveConfiguration, removeAll: false) : Task.CompletedTask;

    /// <summary>
    /// Takes the plugin's additions out of every user's list again (the plugin is being uninstalled).
    /// </summary>
    public Task RemoveAllAsync() =>
        Plugin.Instance is { } plugin ? ApplyAsync(plugin.Configuration, plugin.SaveConfiguration, removeAll: true) : Task.CompletedTask;

    /// <summary>The work itself, on the given settings; <paramref name="save"/> stores them (tests pass their own).</summary>
    public async Task ApplyAsync(PluginConfiguration config, Action save, bool removeAll)
    {
        await _gate.WaitAsync().ConfigureAwait(false);
        try
        {
            var previouslyAdded = (config.ExcludedFromLatestByPlugin ?? Array.Empty<Guid>()).ToHashSet();
            var wanted = !removeAll && config.HideNativeRecentlyAdded
                ? _index.GetLibraries().Select(l => l.Id).ToHashSet()
                : new HashSet<Guid>();

            foreach (var user in _users.GetUsers().ToList())
            {
                try
                {
                    var userConfig = _users.GetUserDto(user).Configuration;
                    var excludes = (userConfig.LatestItemsExcludes ?? Array.Empty<Guid>()).ToHashSet();
                    var before = excludes.Count;
                    var changed = false;

                    // Remove what we added earlier but no longer want.
                    foreach (var id in previouslyAdded.Where(id => !wanted.Contains(id)))
                    {
                        changed |= excludes.Remove(id);
                    }

                    foreach (var id in wanted)
                    {
                        changed |= excludes.Add(id);
                    }

                    if (changed)
                    {
                        userConfig.LatestItemsExcludes = excludes.ToArray();
                        await _users.UpdateConfigurationAsync(user.Id, userConfig).ConfigureAwait(false);
                        _logger.LogInformation("DogEar: updated Recently Added exclusions for {User} ({Before} -> {After})", user.Username, before, excludes.Count);
                    }
                }
                catch (Exception ex)
                {
                    _logger.LogWarning(ex, "DogEar: could not update home settings for {User}", user.Username);
                }
            }

            if (!previouslyAdded.SetEquals(wanted))
            {
                config.ExcludedFromLatestByPlugin = wanted.ToArray();
                save();
            }
        }
        finally
        {
            _gate.Release();
        }
    }

    private void OnConfigurationChanged(object? sender, BasePluginConfiguration e)
    {
        _index.Invalidate();
        _ = ApplyAsync();
    }

    // Jellyfin's uninstall doesn't wait for anything, so this finishes before returning.
    private void OnUninstalling(object? sender, EventArgs e)
    {
        try
        {
            RemoveAllAsync().GetAwaiter().GetResult();
            _logger.LogInformation("DogEar: removed its Recently Added exclusions before being uninstalled");
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "DogEar: could not remove its Recently Added exclusions while being uninstalled");
        }
    }
}

/// <summary>
/// A user created after start-up gets the same exclusions as everyone else; otherwise they would see the audiobook
/// libraries in Jellyfin's Recently Added rows until the next restart or settings save. Applied a little after Jellyfin
/// creates the user: it raises this mid-way, and its own next steps (the password) save the user again, which could
/// undo a change made at the same moment.
/// </summary>
public sealed class NewUserConsumer : IEventConsumer<UserCreatedEventArgs>
{
    private readonly LibraryIntegration _integration;
    private readonly ILogger<NewUserConsumer> _logger;

    public NewUserConsumer(LibraryIntegration integration, ILogger<NewUserConsumer> logger)
    {
        _integration = integration;
        _logger = logger;
    }

    /// <summary>Gets or sets how long after the user is created the exclusions are applied.</summary>
    public static TimeSpan Delay { get; set; } = TimeSpan.FromSeconds(30);

    public Task OnEvent(UserCreatedEventArgs eventArgs)
    {
        _ = Task.Run(async () =>
        {
            try
            {
                await Task.Delay(Delay).ConfigureAwait(false);
                await _integration.ApplyAsync().ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "DogEar: could not update the home settings of a new user");
            }
        });
        return Task.CompletedTask;
    }
}
