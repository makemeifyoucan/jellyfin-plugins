using System;
using System.Collections.Concurrent;
using System.Linq;
using System.Security.Claims;
using System.Threading.Tasks;
using Jellyfin.Data;
using Jellyfin.Database.Implementations.Enums;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Common.Extensions;
using MediaBrowser.Common.Net;
using MediaBrowser.Controller.Library;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Net.Http.Headers;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// parental-refusal, its part on the server (jellyfin #17740). Once a signed-in user's access schedule has ended
/// (Dashboard › Users › Parental Control), Jellyfin refuses their requests with a bare 403
/// (DefaultAuthorizationHandler: context.Fail()), though jellyfin-web signs the user out with "Access restricted, try
/// again later" only for a 403 carrying X-Application-Error-Code: ParentalControl (appRouter.onRequestFail); so its
/// pages come up empty. Here such a refusal gets that header as it goes out; the device script does the rest.
/// A refusal is the schedule's when the endpoint's authorization looks at the schedule (sign-in, which answers outside
/// the schedule with a 403 of its own, asks for none; administrator-only endpoints look at the role alone) and Jellyfin
/// would have refused: a user who isn't an administrator, whose schedule rules now out, and who isn't refused for being
/// remote without remote access, which Jellyfin checks first. The switch is read on every request, as the page injection reads it; while it is on, each
/// response costs a look at its status as it starts, and only a 403 is looked at further (the user is looked up last).
/// Checking: a schedule refusal without the code is the bug (and it is added, as always); one Jellyfin marked itself
/// is a clean pass. Watching (off): the bug brings the fix back for every device, and this refusal gets the code.
/// Both recorded here, with the device from the session's sign-in, as a device's report would be. Stepped in counts a
/// device's refusals once a minute: one refused page sends a dozen requests, and its device signs out at the first.
/// </summary>
public sealed class ParentalRefusalStartupFilter : IStartupFilter
{
    public const string FixId = "parental-refusal";
    public const string ErrorCodeHeader = "X-Application-Error-Code";
    public const string ParentalControl = "ParentalControl";

    // Jellyfin.Api's UserRoles.Administrator, the role its authentication gives administrators and API keys.
    private const string Administrator = "Administrator";

    // Stepped in: a device's refusals count once in this long (the refused requests of a page, its reloads).
    private static readonly TimeSpan CountEvery = TimeSpan.FromMinutes(1);

    private readonly ILogger<ParentalRefusalStartupFilter> _logger;
    private readonly Func<object, Task> _onStarting;

    // Whether each endpoint's authorization looks at the access schedule, worked out at its first 403.
    private readonly ConcurrentDictionary<Endpoint, bool> _asksSchedule = new();

    public ParentalRefusalStartupFilter(ILogger<ParentalRefusalStartupFilter> logger)
    {
        _logger = logger;
        _onStarting = OnStarting;
    }

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next)
    {
        return app =>
        {
            app.Use(Watch);
            next(app);
        };
    }

    private Task Watch(HttpContext context, RequestDelegate next)
    {
        // A copy of this plugin that stands aside for another Jellyfin runs passes every request on untouched.
        if (!Plugin.StandsAside && Plugin.Config.FixParentalRefusal)
        {
            // Outermost, so this runs after every other response-starting callback (CORS's, Jellyfin's own).
            context.Response.OnStarting(_onStarting, context);
        }

        return next(context);
    }

    private Task OnStarting(object state)
    {
        var context = (HttpContext)state;
        return context.Response.StatusCode == StatusCodes.Status403Forbidden ? Refused(context) : Task.CompletedTask;
    }

    private async Task Refused(HttpContext context)
    {
        try
        {
            await Answer(context).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            // The refusal goes out as Jellyfin made it.
            _logger.LogError(ex, "Web Client Fixes: could not look at a refusal of {Path}", context.Request.Path);
        }
    }

    private async Task Answer(HttpContext context)
    {
        var headers = context.Response.Headers;
        var code = headers[ErrorCodeHeader].ToString();
        if ((code.Length > 0 && code != ParentalControl) || !await AsksSchedule(context).ConfigureAwait(false))
        {
            return; // another code, someone else's to give; or an endpoint whose authorization doesn't look at the schedule
        }

        var mode = FixRetirement.ModeNow(FixId);
        if (mode is null)
        {
            return; // retired
        }

        var user = context.User;
        var deviceId = user.FindFirstValue(Claims.DeviceId);
        var device = user.FindFirstValue(Claims.Device);
        var what = context.Request.Method + " " + context.Request.Path;
        if (code.Length > 0)
        {
            if (mode == FixMode.Checking)
            {
                FixRetirement.Current?.Record(FixId, CheckResult.Clean, deviceId, device, $"Jellyfin marked a refusal of {what} {ParentalControl} itself");
            }

            return;
        }

        if (!RefusedBySchedule(context))
        {
            return;
        }

        if (mode != FixMode.Active)
        {
            // Watching, this brings the fix back on, for every device and for this refusal.
            FixRetirement.Current?.Record(FixId, CheckResult.Bug, deviceId, device, $"the access schedule refused {what} without {ErrorCodeHeader}");
        }

        headers[ErrorCodeHeader] = ParentalControl;
        if (context.Request.Headers.ContainsKey(HeaderNames.Origin))
        {
            // A web client on another origin reads the code only if the response exposes it, which Jellyfin's CORS
            // doesn't (it lets any origin in and exposes no header). Without CORS letting the origin in, this changes
            // nothing: the browser shows that client nothing of the response either way.
            headers.Append(HeaderNames.AccessControlExposeHeaders, ErrorCodeHeader);
        }

        var now = (context.RequestServices.GetService<TimeProvider>() ?? TimeProvider.System).GetUtcNow().UtcDateTime;
        context.RequestServices.GetService<FixLog>()?.RecordSpaced(FixId, deviceId, device, user.FindFirstValue(Claims.Client), what + ": the access schedule's refusal marked " + ParentalControl, CountEvery, now);
    }

    // Whether the endpoint's authorization looks at the access schedule: its policy (as ASP.NET Core combines it) has a
    // requirement whose ValidateParentalSchedule is true, Jellyfin's DefaultAuthorizationRequirement and those built on
    // it ([Authorize], the permission and SyncPlay policies). Sign-in asks for no authorization (it refuses a user
    // outside the schedule itself, and the sign-in page already says why), nor does anything anonymous; administrator-
    // only endpoints (RequiresElevation) look at the role alone, and IgnoreParentalControl (the plugin's reports) not
    // at the schedule: their refusals are their own. Worked out once an endpoint.
    private async ValueTask<bool> AsksSchedule(HttpContext context)
    {
        var endpoint = context.GetEndpoint();
        if (endpoint is null)
        {
            return false;
        }

        if (_asksSchedule.TryGetValue(endpoint, out var asks))
        {
            return asks;
        }

        var metadata = endpoint.Metadata;
        var provider = context.RequestServices.GetService<IAuthorizationPolicyProvider>();
        if (provider is not null && metadata.GetMetadata<IAllowAnonymous>() is null)
        {
            var policy = await AuthorizationPolicy.CombineAsync(provider, metadata.GetOrderedMetadata<IAuthorizeData>(), metadata.GetOrderedMetadata<AuthorizationPolicy>()).ConfigureAwait(false);
            asks = policy is not null && policy.Requirements.Any(r => r.GetType().GetProperty("ValidateParentalSchedule")?.GetValue(r) is true);
        }

        return _asksSchedule.GetOrAdd(endpoint, asks);
    }

    // As DefaultAuthorizationHandler decides it: a signed-in user who isn't an administrator (API keys count as
    // administrators), refused for being remote without remote access before their schedule is looked at.
    private static bool RefusedBySchedule(HttpContext context)
    {
        var principal = context.User;
        if (!Guid.TryParse(principal.FindFirstValue(Claims.UserId), out var id) || id == Guid.Empty || principal.IsInRole(Administrator))
        {
            return false;
        }

        var user = context.RequestServices.GetService<IUserManager>()?.GetUserById(id);
        if (user is null || user.IsParentalScheduleAllowed())
        {
            return false;
        }

        if (user.HasPermission(PermissionKind.EnableRemoteAccess))
        {
            return true;
        }

        var network = context.RequestServices.GetService<INetworkManager>();
        return network is not null && network.IsInLocalNetwork(context.GetNormalizedRemoteIP());
    }
}
