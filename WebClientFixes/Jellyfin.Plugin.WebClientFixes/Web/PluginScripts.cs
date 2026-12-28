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

    // How many requests for one thing that only might be a script wait at once, for one device: a browser has six connections
    // to a server, and a page that asks a plugin something every few seconds would fill them all.
    private const int MaybesAtOnce = 3;

    private readonly List<(string? Address, string Device, string? Path, string? Name)> _maybes = []; // under its own lock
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
        : IsScriptOrStyle(httpContext.Request) ? WaitAsync(httpContext)
        : MightBeScript(httpContext.Request) ? WaitAsMaybeAsync(httpContext)
        : Task.CompletedTask;

    // One of Jellyfin's own sends plugins' files too: whatever a plugin lists with its pages, by the name asked for
    // (DashboardController.cs 73-95).
    private static bool IsPlugins(Endpoint endpoint) => endpoint.Metadata.GetMetadata<ControllerActionDescriptor>() is { } action
        && (!Jellyfins.Contains(action.ControllerTypeInfo.Assembly.GetName().Name) || action.ActionName == "GetDashboardConfigurationPage");

    // By its ending, by what the browser says it is for (W3C Fetch Metadata, over https), or by a style's Accept.
    private static bool IsScriptOrStyle(HttpRequest request) => HasEnding(request.Path.Value) || HasEnding(request.Query["name"])
        || request.Headers["Sec-Fetch-Dest"].ToString() is "script" or "style"
        || request.Headers.Accept.ToString().StartsWith("text/css", StringComparison.OrdinalIgnoreCase);

    // Over http, a script's Accept says that anything will do, and nothing names the page (12.4's index.html 14 has the browser
    // leave that out). A page's own request (fetch) that carries no sign-in looks the same, and can wait as well, but for
    // Server Control Interface's, which asks how the start goes. A player asks for a range.
    private static bool MightBeScript(HttpRequest request) => request.Headers.Accept.ToString() == "*/*"
        && !request.Headers.ContainsKey("Sec-Fetch-Dest")
        && !request.Headers.ContainsKey("Range")
        && !SignIns.Any(request.Headers.ContainsKey)
        && !request.Path.StartsWithSegments("/ServerControlInterface");

    private static bool HasEnding(string? name) => name is not null
        && (name.EndsWith(".js", StringComparison.OrdinalIgnoreCase) || name.EndsWith(".mjs", StringComparison.OrdinalIgnoreCase) || name.EndsWith(".css", StringComparison.OrdinalIgnoreCase));

    private static bool IsScriptOrStyleType(string? type) => type is not null
        && (type.Contains("javascript", StringComparison.OrdinalIgnoreCase) || type.Contains("css", StringComparison.OrdinalIgnoreCase));

    private async Task WaitAsMaybeAsync(HttpContext context)
    {
        var request = context.Request;
        var maybe = (context.Connection.RemoteIpAddress?.ToString(), request.Headers.UserAgent.ToString(), request.Path.Value, (string?)request.Query["name"]);
        lock (_maybes)
        {
            if (_maybes.Count(m => m == maybe) >= MaybesAtOnce)
            {
                return;
            }

            _maybes.Add(maybe);
        }

        try
        {
            await WaitAsync(context).ConfigureAwait(false);
        }
        finally
        {
            lock (_maybes)
            {
                _maybes.Remove(maybe);
            }
        }
    }

    // However long the start: nobody but the plugin can send its file, and it can't before.
    private async Task WaitAsync(HttpContext context)
    {
        await ScriptAtStart.ReadyAsync(_host, _lifetime, context, Timeout.InfiniteTimeSpan).ConfigureAwait(false);

        // Counted once the plugin sends a script or a style: a name that ends in .js may not exist, and a page's own request
        // waits too. No device is named; the address only spaces the counts.
        var address = context.Connection.RemoteIpAddress?.ToString();
        context.Response.OnStarting(() =>
        {
            var response = context.Response;
            if (response.StatusCode == StatusCodes.Status304NotModified // the device has kept it: no type is named
                || (response.StatusCode < StatusCodes.Status400BadRequest && IsScriptOrStyleType(response.ContentType)))
            {
                _log.RecordSpaced(FixId, address, null, null, null, CountEvery);
            }

            return Task.CompletedTask;
        });
    }
}
