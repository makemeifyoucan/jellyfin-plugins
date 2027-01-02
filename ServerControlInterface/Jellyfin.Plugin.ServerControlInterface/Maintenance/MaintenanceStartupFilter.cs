using System;
using System.Text;
using System.Threading.Tasks;
using MediaBrowser.Common.Net;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Controller.Net;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Cors.Infrastructure;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Primitives;

namespace Jellyfin.Plugin.ServerControlInterface.Maintenance;

/// <summary>
/// While maintenance mode is on, refuses everyone but administrators, the way Jellyfin refuses a user outside the
/// hours their parental access schedule allows: 403 with X-Application-Error-Code ParentalControl, which
/// jellyfin-web answers with "Access is currently restricted" and its sign-in page (the plugin's page script shows the
/// maintenance screen over it, and returns to the page afterwards: nobody is signed out). Who asks is Jellyfin's answer,
/// asked for each request: one remembered would need a name for the request's sign-in, and Jellyfin reads that from up to
/// six places. A sign-in goes by, for <see cref="SignInFilter"/> to refuse. With maintenance off, each request costs one
/// check of a flag.
/// </summary>
public sealed class MaintenanceStartupFilter : IStartupFilter
{
    public const string MarkHeader = "X-Sci-Maintenance";

    public const string RefusalType = "text/plain; charset=utf-8";

    private readonly MaintenanceService _maintenance;
    private readonly IServerConfigurationManager _config;
    private readonly ILogger<MaintenanceStartupFilter> _logger;

    // As Jellyfin takes it, once, as it starts (12.4's Startup.cs:177): one saved since counts from the next start.
    private string? _baseUrl;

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
            _baseUrl = _config.GetNetworkConfiguration().BaseUrl;
            app.Use((context, rest) => !_maintenance.IsOn || Plugin.StandsAside ? rest(context) : CheckAsync(context, rest)); // see the remarks on Plugin
            next(app);
        };
    }

    /// <summary>Counts a refusal and marks its answer, for the page script.</summary>
    public static void MarkRefusal(HttpResponse response, MaintenanceService maintenance)
    {
        maintenance.CountRefused();
        response.Headers.CacheControl = "no-store";
        response.Headers[MarkHeader] = maintenance.Mark();
        response.Headers.AccessControlExposeHeaders = "X-Application-Error-Code, " + MarkHeader;
    }

    /// <summary>What a refusal says: the message for viewers.</summary>
    public static string RefusalText(MaintenanceService maintenance) => maintenance.PublicLine().Message ?? MaintenanceRules.DefaultMessage;

    private async Task CheckAsync(HttpContext context, RequestDelegate rest)
    {
        Answer answer;
        try
        {
            answer = await JudgeAsync(context).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            // Our own check failed: Jellyfin answers as it would without the plugin.
            _logger.LogError(ex, "Server Control Interface: maintenance check failed for {Path}", context.Request.Path);
            answer = Answer.Pass;
        }

        switch (answer)
        {
            case Answer.Refuse:
                await RefuseAsync(context).ConfigureAwait(false);
                break;
            case Answer.CannotTell:
                // Not marked: an administrator's page would show the maintenance screen.
                context.Response.Headers.CacheControl = "no-store";
                await AnswerAsync(context, StatusCodes.Status503ServiceUnavailable, "Jellyfin couldn't tell who is asking. Try again in a moment.").ConfigureAwait(false);
                break;
            default:
                // Outside the try: what the rest of the pipeline throws is Jellyfin's, and goes on up as it would without the plugin.
                await rest(context).ConfigureAwait(false);
                break;
        }
    }

    // The plugin's own checks, apart from the rest of the pipeline.
    private async Task<Answer> JudgeAsync(HttpContext context)
    {
        var request = context.Request;
        var path = MaintenanceRules.Relative(request, _baseUrl);
        if (MaintenanceRules.AlwaysOpen(request.Method, path) || MaintenanceRules.IsSignIn(request.Method, path))
        {
            return Answer.Pass;
        }

        AuthorizationInfo who;
        try
        {
            who = await WhoAsync(context).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            // A lookup that failed for now (SQLite's "database is locked" during a scan, say): a token Jellyfin doesn't know
            // doesn't throw. Jellyfin's own lookup, next, could work, and a viewer's request would be let by.
            _logger.LogWarning(ex, "Server Control Interface: couldn't tell who asks for {Path} during maintenance", request.Path);
            return Answer.CannotTell;
        }

        return _maintenance.Passes(who, request.Method, path, request.Query["PlaySessionId"]) ? Answer.Pass : Answer.Refuse;
    }

    private static async Task<AuthorizationInfo> WhoAsync(HttpContext context)
    {
        var auth = context.RequestServices.GetRequiredService<IAuthorizationContext>();
        try
        {
            return await auth.GetAuthorizationInfo(context).ConfigureAwait(false);
        }
        catch (Exception)
        {
            // Asked once more, as Jellyfin's own lookup after this one would: the time of a device's last request is
            // written once in 3 minutes, and not tried again when that fails (12.4's AuthorizationContext.cs:181-192).
            return await auth.GetAuthorizationInfo(context).ConfigureAwait(false);
        }
    }

    private Task RefuseAsync(HttpContext context)
    {
        context.Response.Headers["X-Application-Error-Code"] = "ParentalControl";
        MarkRefusal(context.Response, _maintenance);
        return AnswerAsync(context, StatusCodes.Status403Forbidden, RefusalText(_maintenance));
    }

    private async Task AnswerAsync(HttpContext context, int status, string text)
    {
        context.Response.StatusCode = status;
        context.Response.ContentType = RefusalType;
        await AllowOriginAsync(context).ConfigureAwait(false);
        await context.Response.WriteAsync(text, Encoding.UTF8, context.RequestAborted).ConfigureAwait(false);
    }

    // The refusal goes out ahead of Jellyfin's UseCors (Jellyfin.Server's Startup, after the startup filters): without
    // its headers a client on another origin (the TV apps' bundled jellyfin-web, jellyfin-vue) can't read the 403, and
    // says the server is unreachable. So Jellyfin's policy (its CorsPolicyProvider, from the server's CORS hosts) is
    // applied here as UseCors applies it.
    private async Task AllowOriginAsync(HttpContext context)
    {
        if (StringValues.IsNullOrEmpty(context.Request.Headers.Origin))
        {
            return;
        }

        try
        {
            var services = context.RequestServices;
            if (services.GetService<ICorsPolicyProvider>() is { } provider && services.GetService<ICorsService>() is { } cors
                && await provider.GetPolicyAsync(context, null).ConfigureAwait(false) is { } policy)
            {
                cors.ApplyResult(cors.EvaluatePolicy(context, policy), context.Response);
            }
        }
        catch (Exception ex)
        {
            // Refused all the same, without the headers.
            _logger.LogDebug(ex, "Server Control Interface: couldn't apply Jellyfin's CORS policy to a refusal");
        }
    }

    private enum Answer
    {
        Pass,

        // Signed in: ParentalControl, and the page script's maintenance screen.
        Refuse,

        // Jellyfin couldn't look the sign-in up.
        CannotTell
    }
}
