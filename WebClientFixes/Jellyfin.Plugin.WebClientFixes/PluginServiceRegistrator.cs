using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using Jellyfin.Plugin.WebClientFixes.Web;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Plugins;
using MediaBrowser.Controller.Session;
using Microsoft.AspNetCore.Hosting;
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
        serviceCollection.AddTransient<IStartupFilter, ParentalRefusalStartupFilter>();
        serviceCollection.AddTransient<IStartupFilter, AppScriptCacheStartupFilter>();
        // app-script-cache's sign-ins: one instance, fed by session events, read by the startup filter's requests.
        serviceCollection.AddSingleton(sp => new AndroidSignIns(sp.GetRequiredService<ISessionManager>()));
        serviceCollection.AddHostedService(sp => sp.GetRequiredService<AndroidSignIns>());
        serviceCollection.AddHostedService<PlayingFavoriteService>();
    }
}
