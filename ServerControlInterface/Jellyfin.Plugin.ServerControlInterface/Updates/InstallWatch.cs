using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Jellyfin.Data.Events;
using MediaBrowser.Common.Updates;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Events.Updates;
using MediaBrowser.Model.Updates;

namespace Jellyfin.Plugin.ServerControlInterface.Updates;

/// <summary>
/// The plugins Jellyfin is installing now, whoever asked: its installer says when each begins and how it ends (12.4's
/// Emby.Server.Implementations/Updates/InstallationManager.cs, InstallPackage). A second install of the same version
/// would write into the folder the first is unpacking, and the installer doesn't stop one. The page shows what this said at
/// its last check, so an install begun elsewhere since isn't stopped either.
/// </summary>
public sealed class InstallWatch :
    IEventConsumer<PluginInstallingEventArgs>,
    IEventConsumer<PluginInstalledEventArgs>,
    IEventConsumer<PluginUpdatedEventArgs>,
    IEventConsumer<PluginInstallationCancelledEventArgs>,
    IEventConsumer<InstallationFailedEventArgs>
{
    private readonly object _lock = new();
    private readonly List<Guid> _running = new(); // one entry for each install under way

    /// <summary>The plugins Jellyfin is installing a version of.</summary>
    public HashSet<Guid> Running()
    {
        lock (_lock)
        {
            return new HashSet<Guid>(_running);
        }
    }

    public Task OnEvent(PluginInstallingEventArgs eventArgs)
    {
        lock (_lock)
        {
            _running.Add(eventArgs.Argument.Id);
        }

        return Task.CompletedTask;
    }

    public Task OnEvent(PluginInstalledEventArgs eventArgs) => Ended(eventArgs);

    public Task OnEvent(PluginUpdatedEventArgs eventArgs) => Ended(eventArgs);

    public Task OnEvent(PluginInstallationCancelledEventArgs eventArgs) => Ended(eventArgs);

    public Task OnEvent(InstallationFailedEventArgs eventArgs) => Ended(eventArgs.InstallationInfo.Id);

    private Task Ended(GenericEventArgs<InstallationInfo> eventArgs) => Ended(eventArgs.Argument.Id);

    private Task Ended(Guid plugin)
    {
        lock (_lock)
        {
            _running.Remove(plugin); // one of them
        }

        return Task.CompletedTask;
    }
}
