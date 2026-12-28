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

    // Jellyfin's controllers, all but one in Jellyfin.Api (TmdbController.cs 17).
    private static readonly string[] Jellyfins = ["Jellyfin.Api", "MediaBrowser.Providers"];

    // The headers that can carry a sign-in (AuthorizationContext.cs 85-110 and 235): the browser adds none for a script.
    private static readonly string[] SignIns = ["Authorization", "X-Emby-Authorization", "X-Emby-Token", "X-MediaBrowser-Token"];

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
        _host.CoreStartupHasCompleted || !IsScriptOrStyle(httpContext.Request) || !IsOn ? Task.CompletedTask : WaitAsync(httpContext);

    // One of Jellyfin's own sends plugins' files too: whatever a plugin lists with its pages, by the name asked for
    // (DashboardController.cs 73-95).
    private static bool IsPlugins(Endpoint endpoint) => endpoint.Metadata.GetMetadata<ControllerActionDescriptor>() is { } action
        && (!Jellyfins.Contains(action.ControllerTypeInfo.Assembly.GetName().Name) || action.ActionName == "GetDashboardConfigurationPage");

    private static bool IsScriptOrStyle(HttpRequest request)
    {
        if (!HttpMethods.IsGet(request.Method))
        {
            return false;
        }

        if (HasEnding(request.Path.Value) || HasEnding(request.Query["name"]))
        {
            return true;
        }

        // What the browser says it is for (W3C Fetch Metadata), over https.
        var headers = request.Headers;
        if (headers["Sec-Fetch-Dest"].ToString() is { Length: > 0 } dest)
        {
            return dest is "script" or "style";
        }

        // Over http, a style's Accept tells it.
        var accept = headers.Accept.ToString();
        if (accept.StartsWith("text/css", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        // A script's says anything will do, and index.html has the browser name no page (its referrer policy). A page's own
        // request (fetch) that carries no sign-in looks the same, and can wait as well.
        return accept == "*/*"
            && headers.UserAgent.ToString().StartsWith("Mozilla/", StringComparison.Ordinal) // a browser, no app or monitor
            && headers.Range.Count == 0 // a player's
            && !SignIns.Any(headers.ContainsKey)
            && !request.Path.StartsWithSegments("/ServerControlInterface"); // its page asks how the start goes
    }

    private static bool HasEnding(string? name) => name is not null
        && (name.EndsWith(".js", StringComparison.OrdinalIgnoreCase) || name.EndsWith(".mjs", StringComparison.OrdinalIgnoreCase) || name.EndsWith(".css", StringComparison.OrdinalIgnoreCase));

    private static bool IsScriptOrStyleType(string? type) => type is not null
        && (type.Contains("javascript", StringComparison.OrdinalIgnoreCase) || type.Contains("css", StringComparison.OrdinalIgnoreCase));

    // However long the start: nobody but the plugin can send its file, and it can't before.
    private async Task WaitAsync(HttpContext context)
    {
        await ScriptAtStart.ReadyAsync(_host, _lifetime, context, Timeout.InfiniteTimeSpan).ConfigureAwait(false);

        // Counted once the plugin sends a script or a style: a name that ends in .js may not exist, and a page's own request
        // waits too. No device is named; the address only spaces the counts.
        var address = context.Connection.RemoteIpAddress?.ToString();
        context.Response.OnStarting(() =>
        {
            if (context.Response.StatusCode < StatusCodes.Status400BadRequest && IsScriptOrStyleType(context.Response.ContentType))
            {
                _log.RecordSpaced(FixId, address, null, null, null, CountEvery);
            }

            return Task.CompletedTask;
        });
    }
}
