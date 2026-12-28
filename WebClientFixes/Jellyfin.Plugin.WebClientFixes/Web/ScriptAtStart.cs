using System;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.WebClientFixes.Api;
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
/// So a request for the script waits here, outside Jellyfin's 503, until Jellyfin is ready, and past
/// <see cref="ReadyWait"/> is answered from here. The script is deferred and comes before jellyfin-web's own
/// (<see cref="FixesInjectionStartupFilter.Inject"/>), so the page waits with it, showing Jellyfin's logo, and a fast
/// device no longer ends on jellyfin-web's "Server Unavailable" page, which it stays on until a reload. A device that has
/// kept the script asks for it too: a page sent meanwhile names it by an address of its own. Other plugins' scripts:
/// <see cref="PluginScripts"/>.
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

    /// <summary>Gets or sets how long a request waits for Jellyfin to be ready. Settable for the tests.</summary>
    public TimeSpan ReadyWait { get; set; } = TimeSpan.FromSeconds(30);

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next)
    {
        return app =>
        {
            // Asked of every request: once Jellyfin is ready, that one check is all.
            app.Use((context, rest) => !_host.CoreStartupHasCompleted && IsScript(context.Request) && !Plugin.StandsAside
                ? SendAsync(context, rest)
                : rest(context));
            next(app);
        };
    }

    /// <summary>Ends once Jellyfin's start-up tasks are done, the device has gone, Jellyfin stops again, or after <paramref name="most"/>.</summary>
    internal static async Task ReadyAsync(IServerApplicationHost host, IHostApplicationLifetime lifetime, HttpContext context, TimeSpan most)
    {
        using var enough = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted, lifetime.ApplicationStopping);
        enough.CancelAfter(most);
        while (!host.CoreStartupHasCompleted && !enough.IsCancellationRequested)
        {
            await Task.Delay(Look, CancellationToken.None).ConfigureAwait(false);
        }

        // Nobody is left to answer: with this token, Jellyfin's write of its 503 would throw, and it would log an error for each
        // file the page had asked for (12.4, ServerStartupMessageMiddleware.cs 48, ExceptionMiddleware.cs 77-81).
        if (!host.CoreStartupHasCompleted && context.RequestAborted.IsCancellationRequested)
        {
            context.RequestAborted = CancellationToken.None;
        }
    }

    // With any base URL: Jellyfin takes it off the path only further on.
    private static bool IsScript(HttpRequest request) => HttpMethods.IsGet(request.Method)
        && request.Path.Value?.EndsWith("/" + FixesInjectionStartupFilter.ScriptPath, StringComparison.OrdinalIgnoreCase) == true;

    // The script needs nothing of Jellyfin's, which would still answer 503 past the wait: then it is sent from here. That is
    // ahead of Jellyfin's remote access rules, as its own web files always are (Startup.cs 214 and 238).
    private async Task SendAsync(HttpContext context, RequestDelegate rest)
    {
        await ReadyAsync(_host, _lifetime, context, ReadyWait).ConfigureAwait(false);
        if (_host.CoreStartupHasCompleted || FixesController.ScriptFor(context) is not { } script)
        {
            await rest(context).ConfigureAwait(false);
            return;
        }

        context.Response.ContentType = FixesController.ScriptType;
        context.Response.ContentLength = script.Length;
        await context.Response.Body.WriteAsync(script, context.RequestAborted).ConfigureAwait(false);
    }
}
