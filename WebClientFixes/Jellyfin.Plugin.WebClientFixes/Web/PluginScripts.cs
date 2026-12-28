using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Controller;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Controllers;
using Microsoft.AspNetCore.Routing;
using Microsoft.AspNetCore.Routing.Matching;
using Microsoft.Extensions.Hosting;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// plugin-scripts, on the server alone: another plugin (JellyEmu, say) is missing from a page opened while Jellyfin
/// starts, until it is reloaded. Jellyfin's fault is <see cref="ScriptAtStart"/>'s: its 503 for a plugin's script, which a
/// browser asks for once.
/// <para>
/// So a script or a style of a plugin's waits until Jellyfin is ready. It waits in ASP.NET Core's routing, which Jellyfin
/// 12.4 runs just before its 503 (Startup.cs 235 and 240): there it is known which controller answers a request, so that
/// Jellyfin's own are left alone, and whatever answers before it still does, at once: Jellyfin's web files and API docs,
/// and a plugin that sends its files from a startup filter, as DogEar and Server Control Interface do meanwhile.
/// </para>
/// <para>
/// A stylesheet index.html links keeps the page blank meanwhile, and a script that isn't deferred the rest of it; one
/// added by a script, as JellyEmu's style is, holds up nothing.
/// </para>
/// </summary>
public sealed class PluginScripts : MatcherPolicy, IEndpointSelectorPolicy
{
    public const string FixId = "plugin-scripts";

    // Stepped in: the files of the pages an address opens during a start count once.
    private static readonly TimeSpan CountEvery = TimeSpan.FromMinutes(1);

    // Jellyfin 12.4's controllers, all but one in Jellyfin.Api (MediaBrowser.Providers' TmdbController.cs 18).
    private static readonly string[] Jellyfins = ["Jellyfin.Api", "MediaBrowser.Providers"];

    // The headers that can carry a sign-in (12.4, AuthorizationContext.cs 92-100 and 229-235): the browser adds none for a
    // script. One in the address tells nothing, since a script's can have it too.
    private static readonly string[] SignIns = ["Authorization", "X-Emby-Authorization", "X-Emby-Token", "X-MediaBrowser-Token"];

    // Answers nothing, for a device that has gone.
    private static readonly Endpoint Nobody = new(_ => Task.CompletedTask, EndpointMetadataCollection.Empty, "Web Client Fixes: the device has gone");

    private readonly IServerApplicationHost _host;
    private readonly IHostApplicationLifetime _lifetime;
    private readonly FixLog _log;

    public PluginScripts(IServerApplicationHost host, IHostApplicationLifetime lifetime, FixLog log)
    {
        _host = host;
        _lifetime = lifetime;
        _log = log;
    }

    /// <inheritdoc />
    public override int Order => int.MaxValue; // after those that rule endpoints out

    private static bool IsOn => Plugin.Config.FixPluginScripts && FixRetirement.ModeNow(FixId) is not null;

    /// <summary>Whether any of the endpoints is a plugin's: Jellyfin's routes never come here again.</summary>
    public bool AppliesToEndpoints(IReadOnlyList<Endpoint> endpoints) => endpoints.Any(IsPlugins);

    /// <inheritdoc />
    public Task ApplyAsync(HttpContext httpContext, CandidateSet candidates) =>
        _host.CoreStartupHasCompleted || !HttpMethods.IsGet(httpContext.Request.Method) || !IsOn ? Task.CompletedTask
        : GoesToPlugin(candidates) && CanWait(httpContext.Request) ? WaitAsync(httpContext)
        : Task.CompletedTask;

    // The best one left answers (they are in order). A plugin's route that takes any address is there beside Jellyfin's own.
    private static bool GoesToPlugin(CandidateSet candidates)
    {
        for (var i = 0; i < candidates.Count; i++)
        {
            if (candidates.IsValidCandidate(i))
            {
                return IsPlugins(candidates[i].Endpoint);
            }
        }

        return false;
    }

    // One of Jellyfin's own sends plugins' files too: whatever a plugin lists with its pages, by the name asked for
    // (DashboardController.cs 73-95).
    private static bool IsPlugins(Endpoint endpoint) => endpoint.Metadata.GetMetadata<ControllerActionDescriptor>() is { } action
        && (!Jellyfins.Contains(action.ControllerTypeInfo.Assembly.GetName().Name) || action.ActionName == "GetDashboardConfigurationPage");

    // Not when jQuery asks, which it says of requests to the page's own server (by the value: an Android web view can put its
    // app's name there). A script in HTML that it puts in the page is asked for synchronously (3.7.1, manipulation/_evalUrl.js),
    // so a wait would freeze the whole tab. An address can't tell those from getScript's for sure, so that one's file is still
    // refused where its caller didn't wait itself: one the device had kept, say, or a page's from before the start.
    private static bool CanWait(HttpRequest request) => request.Headers["X-Requested-With"] != "XMLHttpRequest"
        && (IsScriptOrStyle(request) || MightBeScript(request));

    // By its ending, by what the browser says it is for (W3C Fetch Metadata, over https or to localhost), or by a style's Accept.
    private static bool IsScriptOrStyle(HttpRequest request) => HasEnding(request.Path.Value) || HasEnding(request.Query["name"])
        || request.Headers["Sec-Fetch-Dest"].ToString() is "script" or "style"
        || request.Headers.Accept.ToString().StartsWith("text/css", StringComparison.OrdinalIgnoreCase);

    // Where the browser doesn't say (over http, or an old one), a script's Accept says that anything will do, and nothing names
    // the page (12.4's index.html 14 has the browser leave that out). A page's own request (fetch, XMLHttpRequest) that carries
    // no sign-in looks the same, and can wait as well, but for Server Control Interface's, which asks how the start goes. A page
    // that keeps asking can so fill a browser's six connections to the server, and its other requests wait too until Jellyfin is
    // ready. There is no limit on how many wait: one refused scripts, where several come from one route, or from devices behind
    // one address. A player asks for a range.
    private static bool MightBeScript(HttpRequest request) => request.Headers.Accept.ToString() == "*/*"
        && MightBeBrowser(request.Headers.UserAgent.ToString())
        && !request.Headers.ContainsKey("Sec-Fetch-Dest")
        && !request.Headers.ContainsKey("Range")
        && !SignIns.Any(request.Headers.ContainsKey)
        && !request.Path.StartsWithSegments("/ServerControlInterface");

    // Not a command line's. Anything else may be a browser: apps that show Jellyfin's pages call themselves what they like
    // ("JellyfinMediaPlayer 1.12.0 (...)": jellyfin-desktop v1.12.0, SystemComponent.cpp 217-222), and a monitor or another
    // program held for the start does less harm than a page without a plugin.
    private static bool MightBeBrowser(string agent) => agent.Length > 0
        && !agent.StartsWith("curl/", StringComparison.OrdinalIgnoreCase) && !agent.StartsWith("Wget/", StringComparison.OrdinalIgnoreCase);

    private static bool HasEnding(string? name) => name is not null
        && (name.EndsWith(".js", StringComparison.OrdinalIgnoreCase) || name.EndsWith(".mjs", StringComparison.OrdinalIgnoreCase) || name.EndsWith(".css", StringComparison.OrdinalIgnoreCase));

    private static bool IsScriptOrStyleType(string? type) => type is not null
        && (type.Contains("javascript", StringComparison.OrdinalIgnoreCase) || type.Contains("css", StringComparison.OrdinalIgnoreCase));

    // However long the start: nobody but the plugin can send its file, and it can't before.
    private async Task WaitAsync(HttpContext context)
    {
        await ScriptAtStart.ReadyAsync(_host, _lifetime, context, Timeout.InfiniteTimeSpan).ConfigureAwait(false);
        if (context.RequestAborted.IsCancellationRequested)
        {
            // With its token, Jellyfin's write of its 503 would throw, and Jellyfin log an error for each file the page had asked
            // for (12.4, ServerStartupMessageMiddleware.cs 48, ExceptionMiddleware.cs 77-81). Without it, the plugin couldn't tell
            // that the device has gone, should Jellyfin get ready just now: so routing doesn't pick the plugin's endpoint.
            context.RequestAborted = CancellationToken.None;
            context.SetEndpoint(Nobody);
            return;
        }

        // Counted once the plugin sends a script or a style: a name that ends in .js may not exist, and a page's own request
        // waits too. A 304 names no type, so one for what only might be a script isn't. No device is known; the address only
        // spaces the counts.
        var asksForOne = IsScriptOrStyle(context.Request);
        var address = context.Connection.RemoteIpAddress?.ToString();
        context.Response.OnStarting(() =>
        {
            var response = context.Response;
            if ((response.StatusCode == StatusCodes.Status304NotModified && asksForOne)
                || (response.StatusCode < StatusCodes.Status400BadRequest && IsScriptOrStyleType(response.ContentType)))
            {
                _log.RecordSpaced(FixId, address, "the server", "Jellyfin", null, CountEvery);
            }

            return Task.CompletedTask;
        });
    }
}
