using System;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.ServerControlInterface.Web;
using MediaBrowser.Common.Net;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Configuration;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Hosting;

namespace Jellyfin.Plugin.ServerControlInterface.Restart;

/// <summary>
/// Has the players, and pages opened just then, wait while Jellyfin starts.
/// <para>
/// While Jellyfin starts, it refuses every request with 503 (12.4's ServerStartupMessageMiddleware.cs:46), about 3 s of a
/// restart. A browser's player gives its film up at that answer, though it asks again after a lost connection. So a
/// player's requests wait here until Jellyfin is ready.
/// </para>
/// <para>
/// So do those for the page script. Jellyfin sends jellyfin-web's own files as soon as it listens (12.4's Startup.cs:214),
/// so a page can be opened just then. It got no script, which a browser asks for only once, and a fast device found the
/// server unavailable. The script is deferred and comes before jellyfin-web's own
/// (<see cref="ScriptInjectionStartupFilter.Inject"/>): the whole page waits with it, showing Jellyfin's logo. Holding the
/// page itself would show nothing meanwhile. The script needs nothing of Jellyfin's, so it is sent from here: also in a
/// start longer than the wait, when the page finds the server unavailable but the restart card can still follow it.
/// </para>
/// </summary>
public sealed class WaitForStart : IStartupFilter
{
    private static readonly TimeSpan Look = TimeSpan.FromMilliseconds(100);

    private readonly IServerApplicationHost _host;
    private readonly IServerConfigurationManager _config;
    private readonly IHostApplicationLifetime _lifetime;

    public WaitForStart(IServerApplicationHost host, IServerConfigurationManager config, IHostApplicationLifetime lifetime)
    {
        _host = host;
        _config = config;
        _lifetime = lifetime;
    }

    /// <summary>Gets or sets how long a request waits for Jellyfin to be ready, before it goes on all the same. Set by tests alone.</summary>
    public TimeSpan ReadyWait { get; set; } = TimeSpan.FromSeconds(30);

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next)
    {
        return app =>
        {
            var baseUrl = _config.GetNetworkConfiguration().BaseUrl; // as Jellyfin takes it, once, as it starts (MaintenanceStartupFilter)

            // Asked of every request: once Jellyfin is ready, that one check is all. See the remarks on Plugin.
            app.Use((context, rest) => _host.CoreStartupHasCompleted || Plugin.StandsAside ? rest(context)
                : ScriptInjectionStartupFilter.IsScript(context.Request) ? SendScriptAsync(context, rest)
                : PlaybackRequests.Has(context.Request, baseUrl) ? PassAsync(context, rest)
                : rest(context));
            next(app);
        };
    }

    private async Task PassAsync(HttpContext context, RequestDelegate rest)
    {
        await ReadyAsync(context.RequestAborted).ConfigureAwait(false);
        await rest(context).ConfigureAwait(false);
    }

    private async Task SendScriptAsync(HttpContext context, RequestDelegate rest)
    {
        await ReadyAsync(context.RequestAborted).ConfigureAwait(false);
        if (PageScript.Answer(context) is not { } body)
        {
            await rest(context).ConfigureAwait(false);
            return;
        }

        context.Response.ContentType = PageScript.ContentType;
        context.Response.ContentLength = body.Length;
        await context.Response.Body.WriteAsync(body, context.RequestAborted).ConfigureAwait(false);
    }

    // Ends too when the device has gone or Jellyfin stops again.
    private async Task ReadyAsync(CancellationToken gone)
    {
        using var enough = CancellationTokenSource.CreateLinkedTokenSource(gone, _lifetime.ApplicationStopping);
        enough.CancelAfter(ReadyWait);
        while (!_host.CoreStartupHasCompleted && !enough.IsCancellationRequested)
        {
            await Task.Delay(Look, CancellationToken.None).ConfigureAwait(false);
        }
    }
}
