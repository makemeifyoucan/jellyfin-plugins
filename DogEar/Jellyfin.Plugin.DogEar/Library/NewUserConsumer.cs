using System;
using System.Threading.Tasks;
using Jellyfin.Data.Events.Users;
using MediaBrowser.Controller.Events;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Library;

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
