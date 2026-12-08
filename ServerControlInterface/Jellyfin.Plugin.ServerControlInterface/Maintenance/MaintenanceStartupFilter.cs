using System;
using System.Collections.Concurrent;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using MediaBrowser.Common.Net;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Net;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ServerControlInterface.Maintenance;

/// <summary>
/// While maintenance mode is on, refuses everyone but administrators, the way Jellyfin refuses a user outside the
/// hours their parental access schedule allows: 403 with X-Application-Error-Code ParentalControl, which
/// jellyfin-web answers with "Access is currently restricted" and its sign-in page (the plugin's page script shows the
/// maintenance screen over it, and returns to the page afterwards: nobody is signed out). A non-administrator's
/// sign-in gets a plain 403: "You are not authorized to access the server at this time". With maintenance off, each
/// request costs one check of a flag.
/// </summary>
public sealed class MaintenanceStartupFilter : IStartupFilter
{
    public const string MarkHeader = "X-Sci-Maintenance";

    private static readonly TimeSpan CacheFor = TimeSpan.FromSeconds(30);

    private readonly MaintenanceService _maintenance;
    private readonly IServerConfigurationManager _config;
    private readonly ILogger<MaintenanceStartupFilter> _logger;
    private readonly ConcurrentDictionary<string, (DateTime At, Who? Who)> _who = new();

    // Set once a sign-in is remembered, cleared with the cache: while maintenance is off, a request reads this flag
    // rather than ask the cache whether it is empty (ConcurrentDictionary.IsEmpty takes every lock when it is).
    private volatile bool _remembers;

    public MaintenanceStartupFilter(MaintenanceService maintenance, IServerConfigurationManager config, ILogger<MaintenanceStartupFilter> logger)
    {
        _maintenance = maintenance;
        _config = config;
        _logger = logger;
    }

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next)
    {
        return app =>
        {
            app.Use((context, rest) => Plugin.StandsAside || !_maintenance.IsOn ? Off(context, rest) : CheckAsync(context, rest)); // see the remarks on Plugin
            next(app);
        };
    }

    /// <summary>The token the request carries, in any of the places Jellyfin reads it from, or null for none.</summary>
    public static string? TokenKey(IHeaderDictionary headers, IQueryCollection query)
    {
        var key = string.Join('|', headers.Authorization.ToString(), headers["X-Emby-Authorization"].ToString(), headers["X-Emby-Token"].ToString(),
            headers["X-MediaBrowser-Token"].ToString(), query["ApiKey"].ToString(), query["api_key"].ToString());
        return key.Replace("|", string.Empty, StringComparison.Ordinal).Length == 0 ? null : key;
    }

    // Off, the sign-ins remembered are forgotten: on again, each is looked up afresh.
    private Task Off(HttpContext context, RequestDelegate rest)
    {
        if (_remembers)
        {
            _remembers = false;
            _who.Clear();
        }

        return rest(context);
    }

    private async Task CheckAsync(HttpContext context, RequestDelegate rest)
    {
        try
        {
            var request = context.Request;
            var path = MaintenanceRules.Relative((request.PathBase + request.Path).Value ?? "/", _config.GetNetworkConfiguration().BaseUrl);
            if (MaintenanceRules.AlwaysOpen(request.Method, path))
            {
                await rest(context).ConfigureAwait(false);
                return;
            }

            if (MaintenanceRules.IsSignIn(request.Method, path))
            {
                var name = await UserNameAsync(request).ConfigureAwait(false);
                var user = string.IsNullOrEmpty(name) ? null : context.RequestServices.GetRequiredService<IUserManager>().GetUserByName(name);
                if (user is not null && !MaintenanceService.IsAdministrator(user))
                {
                    await RefuseAsync(context, false).ConfigureAwait(false);
                    return;
                }

                await rest(context).ConfigureAwait(false);
                return;
            }

            var key = TokenKey(request.Headers, request.Query);
            var who = key is null ? null : await WhoAsync(context, key).ConfigureAwait(false);
            if (_maintenance.Passes(who is not null, who?.Privileged == true, who?.DeviceId))
            {
                await rest(context).ConfigureAwait(false);
                return;
            }

            await RefuseAsync(context, true).ConfigureAwait(false);
        }
        catch (Exception ex) when (!context.Response.HasStarted)
        {
            // Our own check failed: Jellyfin answers as it would without the plugin.
            _logger.LogError(ex, "Server Control Interface: maintenance check failed for {Path}", context.Request.Path);
            await rest(context).ConfigureAwait(false);
        }
    }

    private async Task<Who?> WhoAsync(HttpContext context, string key)
    {
        var now = DateTime.UtcNow;
        if (_who.TryGetValue(key, out var hit) && now - hit.At < CacheFor)
        {
            return hit.Who;
        }

        Who? who = null;
        try
        {
            var info = await context.RequestServices.GetRequiredService<IAuthorizationContext>().GetAuthorizationInfo(context).ConfigureAwait(false);
            if (info.IsAuthenticated)
            {
                who = new Who(info.IsApiKey || MaintenanceService.IsAdministrator(info.User), info.DeviceId);
            }
        }
        catch (Exception ex)
        {
            // A token Jellyfin won't take: it answers the request itself.
            _logger.LogDebug(ex, "Server Control Interface: couldn't read the request's sign-in");
        }

        if (_who.Count > 5000)
        {
            _who.Clear();
        }

        _who[key] = (now, who);
        _remembers = true;
        return who;
    }

    private static async Task<string?> UserNameAsync(HttpRequest request)
    {
        request.EnableBuffering();
        try
        {
            using var doc = await JsonDocument.ParseAsync(request.Body).ConfigureAwait(false);
            foreach (var p in doc.RootElement.EnumerateObject())
            {
                if (p.Name.Equals("Username", StringComparison.OrdinalIgnoreCase) && p.Value.ValueKind == JsonValueKind.String)
                {
                    return p.Value.GetString();
                }
            }

            return null;
        }
        catch (JsonException)
        {
            return null;
        }
        finally
        {
            request.Body.Position = 0;
        }
    }

    private async Task RefuseAsync(HttpContext context, bool signedIn)
    {
        _maintenance.CountRefused();
        var response = context.Response;
        response.StatusCode = StatusCodes.Status403Forbidden;
        response.ContentType = "text/plain; charset=utf-8";
        response.Headers.CacheControl = "no-store";
        response.Headers[MarkHeader] = "1";
        if (signedIn)
        {
            response.Headers["X-Application-Error-Code"] = "ParentalControl";
        }

        response.Headers.AccessControlExposeHeaders = "X-Application-Error-Code, " + MarkHeader;
        var line = _maintenance.PublicLine();
        await response.WriteAsync(line.Message ?? MaintenanceRules.DefaultMessage, Encoding.UTF8, context.RequestAborted).ConfigureAwait(false);
    }

    private sealed record Who(bool Privileged, string? DeviceId);
}
