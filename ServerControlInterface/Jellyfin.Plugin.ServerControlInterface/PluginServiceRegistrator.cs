using Jellyfin.Plugin.ServerControlInterface.Backups;
using Jellyfin.Plugin.ServerControlInterface.Health;
using Jellyfin.Plugin.ServerControlInterface.Maintenance;
using Jellyfin.Plugin.ServerControlInterface.Restart;
using Jellyfin.Plugin.ServerControlInterface.Sessions;
using Jellyfin.Plugin.ServerControlInterface.Updates;
using Jellyfin.Plugin.ServerControlInterface.Web;
using MediaBrowser.Common.Updates;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Events.Updates;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Plugins;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Plugin.ServerControlInterface;

public sealed class PluginServiceRegistrator : IPluginServiceRegistrator
{
    public void RegisterServices(IServiceCollection serviceCollection, IServerApplicationHost applicationHost)
    {
        // One per server start: an in-process restart builds a new container, so a new boot id (statics would survive it).
        serviceCollection.AddSingleton<RestartService>();
        serviceCollection.AddHostedService(sp => sp.GetRequiredService<RestartService>());
        serviceCollection.AddSingleton<SessionsService>(); // keeps the last CPU sample between looks
        serviceCollection.AddSingleton<DriveReads>(); // the log page's and the health checks'
        serviceCollection.AddSingleton<HealthService>();
        serviceCollection.AddHostedService(sp => sp.GetRequiredService<HealthService>()); // the alerts' check every few minutes
        serviceCollection.AddSingleton<MaintenanceService>();
        serviceCollection.AddHostedService(sp => sp.GetRequiredService<MaintenanceService>());
        serviceCollection.AddSingleton<PlayingSignIns>();
        serviceCollection.AddSingleton<IEventConsumer<PlaybackStartEventArgs>>(sp => sp.GetRequiredService<PlayingSignIns>());
        serviceCollection.AddSingleton<IEventConsumer<PlaybackProgressEventArgs>>(sp => sp.GetRequiredService<PlayingSignIns>());
        serviceCollection.AddSingleton<SignInFilter>();
        serviceCollection.Configure<MvcOptions>(options => options.Conventions.Add(new SignInFilter.OnSignIns()));
        serviceCollection.AddSingleton<UpdatesService>();
        serviceCollection.AddSingleton<InstallWatch>();
        serviceCollection.AddSingleton<IEventConsumer<PluginInstallingEventArgs>>(sp => sp.GetRequiredService<InstallWatch>());
        serviceCollection.AddSingleton<IEventConsumer<PluginInstalledEventArgs>>(sp => sp.GetRequiredService<InstallWatch>());
        serviceCollection.AddSingleton<IEventConsumer<PluginUpdatedEventArgs>>(sp => sp.GetRequiredService<InstallWatch>());
        serviceCollection.AddSingleton<IEventConsumer<PluginInstallationCancelledEventArgs>>(sp => sp.GetRequiredService<InstallWatch>());
        serviceCollection.AddSingleton<IEventConsumer<InstallationFailedEventArgs>>(sp => sp.GetRequiredService<InstallWatch>());
        serviceCollection.AddSingleton<SettingsPutBackService>();
        serviceCollection.AddSingleton<SettingsBackupService>();
        serviceCollection.AddHostedService(sp => sp.GetRequiredService<SettingsBackupService>()); // the copy as Jellyfin stops
        serviceCollection.AddSingleton<IEventConsumer<PluginInstallingEventArgs>>(sp => sp.GetRequiredService<SettingsBackupService>());
        serviceCollection.AddSingleton<IStartupFilter, PlaybackThroughRestart>();
        serviceCollection.AddSingleton<IStartupFilter, WaitForStart>(); // before maintenance mode's: a request that waited is checked as it goes on
        serviceCollection.AddTransient<IStartupFilter, MaintenanceStartupFilter>();
        serviceCollection.AddTransient<IStartupFilter, ScriptInjectionStartupFilter>();
    }
}
