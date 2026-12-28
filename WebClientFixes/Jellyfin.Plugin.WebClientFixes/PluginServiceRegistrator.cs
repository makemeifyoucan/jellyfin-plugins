using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using Jellyfin.Plugin.WebClientFixes.Web;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Plugins;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes;

public sealed class PluginServiceRegistrator : IPluginServiceRegistrator
{
    public void RegisterServices(IServiceCollection serviceCollection, IServerApplicationHost applicationHost)
    {
        serviceCollection.AddSingleton(sp => new FixLog(sp.GetRequiredService<IApplicationPaths>(), sp.GetRequiredService<IServerApplicationHost>(), sp.GetRequiredService<ILogger<FixLog>>()));
        serviceCollection.AddSingleton(sp => new FixRetirement(sp.GetRequiredService<IApplicationPaths>(), sp.GetRequiredService<ILogger<FixRetirement>>()));
        serviceCollection.AddHostedService<RetirementService>();
        serviceCollection.AddTransient<IStartupFilter, FixesInjectionStartupFilter>();
        serviceCollection.AddTransient<IStartupFilter, ScriptAtStart>();
        serviceCollection.AddSingleton<MatcherPolicy, PluginScripts>(); // plugin-scripts: in Jellyfin's routing
        serviceCollection.AddTransient<IStartupFilter, ParentalRefusalStartupFilter>();
        serviceCollection.AddTransient<IStartupFilter, AppScriptCacheStartupFilter>();
        // app-script-cache's sign-ins: one instance, fed by session events, read by the startup filter's requests.
        serviceCollection.AddSingleton<AndroidSignIns>();
        serviceCollection.AddHostedService(sp => sp.GetRequiredService<AndroidSignIns>());
        serviceCollection.AddHostedService<PlayingFavoriteService>();
        // sessions-hardware: one instance (it notes what the listings in flight share), on GetSessions alone.
        serviceCollection.AddSingleton<SessionsHardwareFilter>();
        serviceCollection.Configure<MvcOptions>(SessionsHardwareFilter.Register);
        // library-add-scan: one instance (it notes the libraries added during a scan until it ends), on AddVirtualFolder alone.
        serviceCollection.AddSingleton<LibraryAddScanFilter>();
        serviceCollection.Configure<MvcOptions>(LibraryAddScanFilter.Register);
        // delete-folder: on the two actions apps delete with.
        serviceCollection.AddSingleton<DeleteFolderFilter>();
        serviceCollection.Configure<MvcOptions>(DeleteFolderFilter.Register);
        // transcode-folder: before Jellyfin's transcode manager is made, and at the two events it listens to.
        TranscodeFolder.Register(serviceCollection);
        // cache-folder: before Clean Cache Directory runs, and on the action that saves the server's settings.
        CacheFolder.Register(serviceCollection);
        // unflagged-sound: on the two actions that ask how to play a video, and between Jellyfin's MediaInfoHelper and its
        // media sources.
        serviceCollection.AddSingleton<UnflaggedSoundFilter>();
        serviceCollection.Configure<MvcOptions>(UnflaggedSoundFilter.Register);
        UnflaggedSources.Register(serviceCollection);
        // remote-sessions: before Jellyfin's own listener of the Sessions messages.
        RemoteSessions.Register(serviceCollection);
        // empty-images: before Jellyfin's image encoder and image processor.
        EmptyImages.Register(serviceCollection);
        // late-stop: one instance (it follows what each session plays), among Jellyfin's start, report and stop
        // listeners.
        serviceCollection.AddSingleton<LateStopRepair>();
        serviceCollection.AddSingleton<IEventConsumer<PlaybackStartEventArgs>>(sp => sp.GetRequiredService<LateStopRepair>());
        serviceCollection.AddSingleton<IEventConsumer<PlaybackProgressEventArgs>>(sp => sp.GetRequiredService<LateStopRepair>());
        serviceCollection.AddSingleton<IEventConsumer<PlaybackStopEventArgs>>(sp => sp.GetRequiredService<LateStopRepair>());
    }
}
