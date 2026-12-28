using System;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Controller;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Hosting;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// Keeps a page opened while Jellyfin starts from running without the fixes. Jellyfin 12.4 sends jellyfin-web's own files
/// as soon as it listens (Startup.cs 214), but refuses everything after them with 503 until its start-up tasks are done
/// (ServerStartupMessageMiddleware.cs 40-49; ApplicationHost.cs 418-438), 2 to 3 s in the cloud container. A page opened
/// then got index.html and a 503 for the script it names, and a browser never asks for a script again: no fix ran until
/// the page was reloaded.
/// So a request for the script waits here, outside Jellyfin's 503, until Jellyfin is ready. The script is deferred and
/// comes before jellyfin-web's own (<see cref="FixesInjectionStartupFilter.Inject"/>), so the page waits with it, showing
/// Jellyfin's logo, and a fast device no longer ends on jellyfin-web's "Server Unavailable" page, which it stays on until
/// a reload. A device that has the script already doesn't ask for it.
/// </summary>
public sealed class ScriptAtStart : IStartupFilter
{
    private static readonly TimeSpan Look = TimeSpan.FromMilliseconds(100);

    private readonly IServerApplicationHost _host;
    private readonly IHostApplicationLifetime _lifetime;

    public ScriptAtStart(IServerApplicationHost host, IHostApplicationLifetime lifetime)
    {
        _host = host;
        _lifetime = lifetime;
    }

    /// <summary>Gets or sets how long a request waits for Jellyfin to be ready: then Jellyfin answers it as it would. Settable for the tests.</summary>
    public TimeSpan ReadyWait { get; set; } = TimeSpan.FromSeconds(30);

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next)
    {
        return app =>
        {
            // Asked of every request: once Jellyfin is ready, that one check is all.
            app.Use((context, rest) => !_host.CoreStartupHasCompleted && IsScript(context.Request) && !Plugin.StandsAside
                ? WaitAsync(context, rest)
                : rest(context));
            next(app);
        };
    }

    // With any base URL: Jellyfin takes it off the path only further on.
    private static bool IsScript(HttpRequest request) => HttpMethods.IsGet(request.Method)
        && request.Path.Value?.EndsWith("/" + FixesInjectionStartupFilter.ScriptPath, StringComparison.OrdinalIgnoreCase) == true;

    // The wait ends too when the device has gone or Jellyfin stops again.
    private async Task WaitAsync(HttpContext context, RequestDelegate rest)
    {
        using var enough = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted, _lifetime.ApplicationStopping);
        enough.CancelAfter(ReadyWait);
        while (!_host.CoreStartupHasCompleted && !enough.IsCancellationRequested)
        {
            await Task.Delay(Look, CancellationToken.None).ConfigureAwait(false);
        }

        await rest(context).ConfigureAwait(false);
    }
}
