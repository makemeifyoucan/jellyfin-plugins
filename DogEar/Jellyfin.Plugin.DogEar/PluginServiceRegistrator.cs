using Jellyfin.Plugin.DogEar.Combine;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Metadata;
using Jellyfin.Plugin.DogEar.Playback;
using Jellyfin.Plugin.DogEar.Web;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Plugins;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Plugin.DogEar;

/// <summary>
/// Registers the plugin's services with the server.
/// </summary>
public sealed class PluginServiceRegistrator : IPluginServiceRegistrator
{
    public void RegisterServices(IServiceCollection serviceCollection, IServerApplicationHost applicationHost)
    {
        serviceCollection.AddSingleton<BookOverrides>();
        serviceCollection.AddSingleton<BookIndex>();
        serviceCollection.AddSingleton<ProgressStore>();
        serviceCollection.AddSingleton<ListeningLog>();
        serviceCollection.AddSingleton<WatchState>();
        serviceCollection.AddSingleton<BookService>();

        serviceCollection.AddSingleton<AudibleSource>();
        serviceCollection.AddSingleton<ITunesSource>();
        serviceCollection.AddSingleton<OpenLibrarySource>();
        serviceCollection.AddSingleton<GoogleBooksSource>();
        serviceCollection.AddSingleton<CoverDownloader>();
        serviceCollection.AddSingleton<BookMetadataService>();
        serviceCollection.AddSingleton<ScanState>();
        serviceCollection.AddSingleton<BookProcessor>();
        serviceCollection.AddSingleton<SeriesLookup>();
        serviceCollection.AddSingleton<NewInSeries>();
        serviceCollection.AddSingleton<LibraryHealth>();
        serviceCollection.AddSingleton<FolderListing>();
        serviceCollection.AddSingleton<M4bCombiner>();
        serviceCollection.AddHostedService(sp => sp.GetRequiredService<M4bCombiner>());

        serviceCollection.AddSingleton<DeviceTurns>();
        serviceCollection.AddTransient<IStartupFilter, DeviceTurnsFilter>();
        serviceCollection.AddScoped<IEventConsumer<PlaybackStartEventArgs>, StartTurnConsumer>();
        var sentPlace = new SentPlace();
        serviceCollection.Configure<MvcOptions>(options => options.Filters.Add(sentPlace));
        serviceCollection.AddSingleton<IEventConsumer<PlaybackStartEventArgs>>(sentPlace);
        serviceCollection.AddSingleton<IEventConsumer<PlaybackProgressEventArgs>>(sentPlace);
        serviceCollection.AddSingleton<LateStopRepair>();
        serviceCollection.AddSingleton<IEventConsumer<PlaybackStartEventArgs>>(sp => sp.GetRequiredService<LateStopRepair>());
        serviceCollection.AddSingleton<IEventConsumer<PlaybackProgressEventArgs>>(sp => sp.GetRequiredService<LateStopRepair>());
        serviceCollection.AddSingleton<IEventConsumer<PlaybackStopEventArgs>>(sp => sp.GetRequiredService<LateStopRepair>());
        serviceCollection.AddHostedService<PlaybackMonitor>();
        serviceCollection.AddSingleton<LibraryIntegration>();
        serviceCollection.AddHostedService(sp => sp.GetRequiredService<LibraryIntegration>());
        LatestRows.AddTo(serviceCollection);
        serviceCollection.AddSingleton<RenameTracker>();
        serviceCollection.AddHostedService(sp => sp.GetRequiredService<RenameTracker>());
        serviceCollection.AddSingleton<NewBookWatcher>();
        serviceCollection.AddHostedService(sp => sp.GetRequiredService<NewBookWatcher>());
        serviceCollection.AddTransient<IStartupFilter, WebClientInjectionStartupFilter>();
        serviceCollection.AddTransient<IStartupFilter, ClientFilesAtStart>();
        serviceCollection.AddHostedService<WebFilePreparation>();
    }
}
