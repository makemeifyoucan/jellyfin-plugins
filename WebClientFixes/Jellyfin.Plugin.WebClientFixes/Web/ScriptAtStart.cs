using System;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Common.Net;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Configuration;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// Keeps a page opened while Jellyfin starts from running without the fixes, or without the other plugins' scripts.
/// <para>
/// Jellyfin 12.4 sends jellyfin-web's own files as soon as it listens (Startup.cs 214), but refuses everything after them
/// with 503 until its start-up tasks are done (ServerStartupMessageMiddleware.cs 40-49; ApplicationHost.cs 418-438), 2 to
/// 3 s in the cloud container. A page opened then got index.html and a 503 for each plugin's script it names, and a
/// browser never asks for a script again: no fix ran, nor JellyEmu, say, until the page was reloaded.
/// </para>
/// <para>
/// So a request for this plugin's script waits here, outside Jellyfin's 503, until Jellyfin is ready, and past
/// <see cref="ReadyWait"/> is answered from here. The script is
/// deferred and comes before jellyfin-web's own (<see cref="FixesInjectionStartupFilter.Inject"/>), so the page waits with
/// it, showing Jellyfin's logo, and a fast device no longer ends on jellyfin-web's "Server Unavailable" page, which it
/// stays on until a reload. A device that has kept the script asks for it too: a page sent meanwhile names it by an
/// address of its own (<see cref="FixesInjectionStartupFilter"/>).
/// </para>
/// <para>
/// plugin-scripts, a fix with its own switch: so do the other plugins' scripts and styles. A stylesheet index.html links
/// keeps the page blank meanwhile, and a script that isn't deferred the rest of it; one added by a script holds up
/// nothing.
/// </para>
/// </summary>
public sealed class ScriptAtStart : IStartupFilter
{
    public const string FixId = "plugin-scripts";

    private static readonly TimeSpan Look = TimeSpan.FromMilliseconds(100);

    // Stepped in: the files of the pages an address opens during a start count once.
    private static readonly TimeSpan CountEvery = TimeSpan.FromMinutes(1);

    // Never held: jellyfin-web's own files and the API docs', which Jellyfin sends meanwhile (Startup.cs 214 and 233), and
    // those of the two plugins that answer their own, at once or once ready (DogEar's ClientFilesAtStart, Server Control
    // Interface's WaitForStart).
    private static readonly PathString[] _notHeld = ["/web", "/api-docs", "/Audiobooks", "/ServerControlInterface"];

    // Among jellyfin-web's own, but any plugin's: Jellyfin sends a file a plugin lists with its pages by the name asked for
    // (DashboardController.cs 73-95), and refuses it meanwhile.
    private static readonly PathString _pluginPage = "/web/ConfigurationPage";

    private readonly IServerApplicationHost _host;
    private readonly IServerConfigurationManager _config;
    private readonly IHostApplicationLifetime _lifetime;

    public ScriptAtStart(IServerApplicationHost host, IServerConfigurationManager config, IHostApplicationLifetime lifetime)
    {
        _host = host;
        _config = config;
        _lifetime = lifetime;
    }

    /// <summary>Gets or sets how long a request waits for Jellyfin to be ready. Settable for the tests.</summary>
    public TimeSpan ReadyWait { get; set; } = TimeSpan.FromSeconds(30);

    private static bool IsOn => Plugin.Config.FixPluginScripts && FixRetirement.ModeNow(FixId) is not null;

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next)
    {
        return app =>
        {
            PathString baseUrl = _config.GetNetworkConfiguration().BaseUrl; // as Jellyfin takes it: once, as it starts (Startup.cs 178)

            // Asked of every request: once Jellyfin is ready, that one check is all.
            app.Use((context, rest) =>
            {
                if (_host.CoreStartupHasCompleted || Plugin.StandsAside)
                {
                    return rest(context);
                }

                if (IsScript(context.Request))
                {
                    return SendOwnAsync(context, rest);
                }

                return IsOn && IsOtherPlugins(context.Request, baseUrl) ? SendOthersAsync(context, rest) : rest(context);
            });
            next(app);
        };
    }

    // With any base URL: Jellyfin takes it off the path only further on.
    private static bool IsScript(HttpRequest request) => HttpMethods.IsGet(request.Method)
        && request.Path.Value?.EndsWith("/" + FixesInjectionStartupFilter.ScriptPath, StringComparison.OrdinalIgnoreCase) == true;

    // A script or a style by its name's ending, or, where the name has none, by what the browser says it asks for:
    // Sec-Fetch-Dest over https alone (W3C Fetch Metadata), and for a style its Accept over http too (WHATWG Fetch).
    // A script's Accept is any request's, so one without an ending can't be told on a home network's http address.
    private static bool IsOtherPlugins(HttpRequest request, PathString baseUrl)
    {
        if (!HttpMethods.IsGet(request.Method) || !request.Path.StartsWithSegments(baseUrl, out var path))
        {
            return false;
        }

        var isPluginPage = path == _pluginPage;
        var name = isPluginPage ? request.Query["name"].ToString() : path.Value ?? string.Empty;
        return (name.EndsWith(".js", StringComparison.OrdinalIgnoreCase) || name.EndsWith(".css", StringComparison.OrdinalIgnoreCase)
                || request.Headers["Sec-Fetch-Dest"].ToString() is "script" or "style"
                || request.Headers.Accept.ToString().StartsWith("text/css", StringComparison.OrdinalIgnoreCase))
            && (isPluginPage || !_notHeld.Any(own => path.StartsWithSegments(own)));
    }

    // Ends too when the device has gone or Jellyfin stops again.
    private async Task ReadyAsync(HttpContext context)
    {
        using var enough = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted, _lifetime.ApplicationStopping);
        enough.CancelAfter(ReadyWait);
        while (!_host.CoreStartupHasCompleted && !enough.IsCancellationRequested)
        {
            await Task.Delay(Look, CancellationToken.None).ConfigureAwait(false);
        }
    }

    // This plugin's script needs nothing of Jellyfin's, which would still answer 503 past the wait: then it is sent from
    // here. That is ahead of Jellyfin's remote access rules, as its own web files always are (Startup.cs 214 and 238).
    private async Task SendOwnAsync(HttpContext context, RequestDelegate rest)
    {
        await ReadyAsync(context).ConfigureAwait(false);
        if (_host.CoreStartupHasCompleted || FixesController.ScriptFor(context) is not { } script)
        {
            await rest(context).ConfigureAwait(false);
            return;
        }

        context.Response.ContentType = FixesController.ScriptType;
        context.Response.ContentLength = script.Length;
        await context.Response.Body.WriteAsync(script, context.RequestAborted).ConfigureAwait(false);
    }

    // Counted only once a plugin has sent the file: anyone can ask for a name that ends in .js. Such a request carries no
    // sign-in, so no device is named; the address only spaces the counts.
    private async Task SendOthersAsync(HttpContext context, RequestDelegate rest)
    {
        await ReadyAsync(context).ConfigureAwait(false);
        await rest(context).ConfigureAwait(false);
        if (context.Response.StatusCode < StatusCodes.Status400BadRequest)
        {
            context.RequestServices.GetService<FixLog>()?.RecordSpaced(FixId, context.Connection.RemoteIpAddress?.ToString(), null, null, null, CountEvery);
        }
    }
}
