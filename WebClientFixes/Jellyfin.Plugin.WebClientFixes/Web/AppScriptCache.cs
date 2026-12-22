using System;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Common.Extensions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Microsoft.Net.Http.Headers;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// app-script-cache, on the server alone. The Android app downloads and compiles jellyfin-web's main script afresh at
/// every start: its web view client (JellyfinWebViewClient.shouldInterceptRequest) answers index.html's request for
/// main.*.bundle.js (no "deferred" in its query) with the app's native/injectionScript.js, which adds the app's own
/// scripts and then the main script again as &lt;src&gt;?deferred=true&amp;ts=&lt;Date.now()&gt;. index.html's src carries
/// jellyfin-web's build hash already (main.jellyfin.bundle.js?&lt;hash&gt;), so the server sees
/// main.jellyfin.bundle.js?&lt;hash&gt;?deferred=true&amp;ts=&lt;time&gt;, a new URL at every start: the web view never finds
/// it in its cache, and Chromium's compiled-code cache never applies to it. The ts is left over from the app's first
/// version of the injection (jellyfin-android 249bde9e, 2021), where the time alone told the second request apart; the
/// app has looked for "deferred" since, and the build hash changes the URL whenever jellyfin-web changes.
/// Here a GET of /web/main.*.bundle.js whose query is exactly that shape gets a 302 to the same URL without &amp;ts=...:
/// deferred=true stays, so the app doesn't intercept the redirect target, and the build hash stays, so a new jellyfin-web
/// is a new URL. The target is relative (the same folder, whatever the base URL or reverse proxy path), and is served as
/// Jellyfin serves the script to browsers (its ETag and Last-Modified), so the web view keeps it and its compiled code.
/// No query without the build hash is redirected (that URL would outlive a jellyfin-web upgrade), nor any other shape:
/// browsers never send deferred=true. The switch is read on every request: off, nothing is looked at further.
/// Not checked after an upgrade: the request carries no sign-in, so nobody could answer for one saying the app no longer
/// adds ts, and an app that doesn't is left alone anyway. Stepped in counts only from an address the Android app was
/// signed in from lately, for that sign-in's device (<see cref="AndroidSignIns"/>): an invented user agent from anywhere
/// else can't name a device. It counts a device once an hour: every start of the app steps in.
/// </summary>
public sealed partial class AppScriptCacheStartupFilter : IStartupFilter
{
    public const string FixId = "app-script-cache";

    // Stepped in: a device's app starts count once in this long.
    private static readonly TimeSpan CountEvery = TimeSpan.FromHours(1);

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next)
    {
        return app =>
        {
            app.Use(Watch);
            next(app);
        };
    }

    /// <summary>
    /// Where a GET of <paramref name="path"/> (base URL included) with <paramref name="query"/> (raw, with its "?") is
    /// redirected: the main script's file name and query without its <c>&amp;ts=</c>, relative to the same folder; null for
    /// any other request. Pure, for tests.
    /// </summary>
    public static string? RedirectTarget(string path, string query)
    {
        var file = MainScript().Match(path);
        if (!file.Success)
        {
            return null;
        }

        var app = AppQuery().Match(query);
        return app.Success ? file.Groups[1].Value + "?" + app.Groups[1].Value + "?deferred=true" : null;
    }

    /// <summary>The device a user agent names: an Android web view's model, else null. It picks among the sign-ins from one address. Pure, for tests.</summary>
    public static string? DeviceName(string userAgent)
    {
        var m = AndroidModel().Match(userAgent);
        // Chrome's reduced user agent names every model "K".
        return m.Success && m.Groups[1].Value != "K" ? m.Groups[1].Value : null;
    }

    // jellyfin-web's main script, as the app's MAIN_BUNDLE_PATH_REGEX finds it, in Jellyfin's /web/ folder.
    [GeneratedRegex(@"/web/(main\.[A-Za-z0-9_.-]+\.bundle\.js)$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex MainScript();

    // index.html's ?<build hash>, then injectionScript.js's ?deferred=true&ts=<Date.now()>.
    [GeneratedRegex(@"^\?([A-Za-z0-9_-]{1,64})\?deferred=true&ts=[0-9]{1,20}$", RegexOptions.CultureInvariant)]
    private static partial Regex AppQuery();

    [GeneratedRegex(@"\(Linux; Android [^;)]*; ([^;)]+?)(?: Build/[^;)]*)?(?:; wv)?\)", RegexOptions.CultureInvariant)]
    private static partial Regex AndroidModel();

    private static Task Watch(HttpContext context, RequestDelegate next)
    {
        var request = context.Request;
        // Most of Jellyfin's API GETs have a query: only a script's path is looked at further.
        if (!Plugin.Config.FixAppScriptCache || !HttpMethods.IsGet(request.Method) || !request.QueryString.HasValue
            || request.Path.Value?.EndsWith(".bundle.js", StringComparison.OrdinalIgnoreCase) != true)
        {
            return next(context);
        }

        var path = (request.PathBase + request.Path).Value ?? string.Empty;
        var query = request.QueryString.Value ?? string.Empty;
        var target = RedirectTarget(path, query);
        if (target is null || FixRetirement.ModeNow(FixId) is null)
        {
            return next(context); // another request, or the fix is retired
        }

        if (SignedIn(context) is { } signIn)
        {
            var now = (context.RequestServices.GetService<TimeProvider>() ?? TimeProvider.System).GetUtcNow().UtcDateTime;
            context.RequestServices.GetService<FixLog>()?.RecordSpaced(FixId, signIn.DeviceId, signIn.Device, signIn.Client, "sent jellyfin-web's main script to its cached URL", CountEvery, now);
        }

        var response = context.Response;
        response.StatusCode = StatusCodes.Status302Found;
        response.Headers.Location = target;
        // The redirect itself is never kept: each start asks again, and is sent to the URL the web view keeps.
        response.Headers.CacheControl = "no-store";
        response.ContentLength = 0;
        return Task.CompletedTask;
    }

    // The Android app's recent sign-in from this request's address (see AndroidSignIns.Find); null if none.
    private static AndroidSignIns.SignIn? SignedIn(HttpContext context) => ClientAddress(context) is { } address
        ? context.RequestServices.GetService<AndroidSignIns>()?.Find(address, DeviceName(context.Request.Headers[HeaderNames.UserAgent].ToString()))
        : null;

    /// <summary>
    /// The address Jellyfin gives this request's client, as it gives a session's (GetNormalizedRemoteIP): through a reverse
    /// proxy Jellyfin knows, its forwarded headers as Jellyfin's own UseForwardedHeaders reads them later on, with its
    /// options, on a copy (every header: the proto and host ones can stop forwarding), so the request goes on as it came.
    /// Null when an X-Forwarded-For is left over: a proxy Jellyfin doesn't know stands in between, and every request
    /// through it, from anywhere, would have its address. For tests too.
    /// </summary>
    public static string? ClientAddress(HttpContext context)
    {
        var options = context.RequestServices.GetService<IOptions<ForwardedHeadersOptions>>();
        var at = context;
        if (options is not null && options.Value.ForwardedHeaders != ForwardedHeaders.None)
        {
            at = new DefaultHttpContext();
            at.Connection.RemoteIpAddress = context.Connection.RemoteIpAddress;
            foreach (var header in context.Request.Headers)
            {
                at.Request.Headers[header.Key] = header.Value;
            }

            var loggers = context.RequestServices.GetService<ILoggerFactory>() ?? NullLoggerFactory.Instance;
            new ForwardedHeadersMiddleware(_ => Task.CompletedTask, loggers, options).ApplyForwarders(at);
        }

        var forwardedFor = options?.Value.ForwardedForHeaderName ?? ForwardedHeadersDefaults.XForwardedForHeaderName;
        return at.Request.Headers.ContainsKey(forwardedFor) ? null : at.GetNormalizedRemoteIP().ToString();
    }
}
