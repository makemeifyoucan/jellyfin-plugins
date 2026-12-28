using System;
using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>One of Jellyfin's own services, made another way.</summary>
internal static class OwnService
{
    /// <summary>Has every instance of a service of Jellyfin's that it makes once made by the plugin.</summary>
    /// <typeparam name="T">The service's interface.</typeparam>
    /// <param name="services">The server's services, Jellyfin's own already there (made by a factory once another copy of the plugin has been here).</param>
    /// <param name="make">Makes it, given Jellyfin's way of making its own.</param>
    public static void Replace<T>(IServiceCollection services, Func<IServiceProvider, Func<object>, object> make)
        where T : class
    {
        for (var i = 0; i < services.Count; i++)
        {
            if (services[i] is { IsKeyedService: false, Lifetime: ServiceLifetime.Singleton } own && own.ServiceType == typeof(T)
                && (own.ImplementationType is { } type ? sp => ActivatorUtilities.CreateInstance(sp, type) : own.ImplementationFactory) is { } jellyfins)
            {
                services[i] = ServiceDescriptor.Singleton(typeof(T), sp => make(sp, () => jellyfins(sp)));
            }
        }
    }
}
