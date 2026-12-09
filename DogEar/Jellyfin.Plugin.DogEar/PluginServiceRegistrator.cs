using System;
using Jellyfin.Data.Events.Users;
using Jellyfin.Plugin.DogEar.Combine;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Metadata;
using Jellyfin.Plugin.DogEar.Playback;
using Jellyfin.Plugin.DogEar.Web;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Plugins;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Plugin.DogEar;

/// <summary>
/// Registers the plugin's services with the server.
/// </summary>
public sealed class PluginServiceRegistrator : IPluginServiceRegistrator
{
    public void RegisterServices(IServiceCollection serviceCollection, IServerApplicationHost applicationHost)
    {
        // The plugin's own name and version (not Jellyfin's), and a cap on answers: metadata replies are tens of
        // kilobytes and covers a few megabytes, so anything far larger is a broken or hostile reply. With two copies
        // loaded (see the remarks on Plugin) both configure this one named client, and each client made runs both
        // copies' set-ups: only the copy that runs sets it up, or every lookup would send two User-Agents and Accepts.
        var version = typeof(Plugin).Assembly.GetName().Version?.ToString(3) ?? "1.0.0";
        serviceCollection.AddHttpClient(SourceBase.HttpClientName, c =>
        {
            if (Plugin.StandsAside)
            {
                return;
            }

            c.Timeout = TimeSpan.FromSeconds(15);
            c.MaxResponseContentBufferSize = 16 * 1024 * 1024;
            c.DefaultRequestHeaders.UserAgent.ParseAdd("Jellyfin-DogEar-Plugin/" + version);
            c.DefaultRequestHeaders.Accept.ParseAdd("application/json");
        });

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
        serviceCollection.AddSingleton<M4bCombiner>();
        serviceCollection.AddHostedService(sp => sp.GetRequiredService<M4bCombiner>());

        serviceCollection.AddHostedService<PlaybackMonitor>();
        serviceCollection.AddSingleton<LibraryIntegration>();
        serviceCollection.AddHostedService(sp => sp.GetRequiredService<LibraryIntegration>());
        serviceCollection.AddScoped<IEventConsumer<UserCreatedEventArgs>, NewUserConsumer>();
        serviceCollection.AddSingleton<RenameTracker>();
        serviceCollection.AddHostedService(sp => sp.GetRequiredService<RenameTracker>());
        serviceCollection.AddSingleton<NewBookWatcher>();
        serviceCollection.AddHostedService(sp => sp.GetRequiredService<NewBookWatcher>());
        serviceCollection.AddTransient<IStartupFilter, WebClientInjectionStartupFilter>();
    }
}
