using Jellyfin.Plugin.HomeLoadProbe.Storage;
using Jellyfin.Plugin.HomeLoadProbe.Web;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Plugins;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Plugin.HomeLoadProbe;

public sealed class PluginServiceRegistrator : IPluginServiceRegistrator
{
    public void RegisterServices(IServiceCollection serviceCollection, IServerApplicationHost applicationHost)
    {
        serviceCollection.AddSingleton<SampleStore>();
        serviceCollection.AddTransient<IStartupFilter, ProbeInjectionStartupFilter>();
    }
}
