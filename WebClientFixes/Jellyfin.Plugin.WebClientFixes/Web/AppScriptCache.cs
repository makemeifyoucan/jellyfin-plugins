using System;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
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
/// Checking: a request with ts is the bug (redirected all the same); a deferred=true request with the build hash and no
/// ts is a clean pass: an app that no longer adds ts. The fix's own redirect target has that shape too, but it always
/// follows a request with ts from the same start, whose bug ended the check (on until the next upgrade). Watching (off):
/// a request with ts brings the fix back for every device, and is redirected. Both recorded here, as a device's report
/// would be, for the device its user agent names (a script request carries no sign-in). Stepped in counts a device once
/// an hour: every start of the app steps in.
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

    /// <summary>Whether a GET of <paramref name="path"/> with <paramref name="query"/> is the app's main script without a ts: a clean pass while checking. Pure, for tests.</summary>
    public static bool IsFixedShape(string path, string query) => MainScript().IsMatch(path) && FixedQuery().IsMatch(query);

    /// <summary>The device a user agent names: an Android web view's model (as the app's own sign-in would), else null. Pure, for tests.</summary>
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

    [GeneratedRegex(@"^\?[A-Za-z0-9_-]{1,64}\?deferred=true$", RegexOptions.CultureInvariant)]
    private static partial Regex FixedQuery();

    [GeneratedRegex(@"\(Linux; Android [^;)]*; ([^;)]+?)(?: Build/[^;)]*)?(?:; wv)?\)", RegexOptions.CultureInvariant)]
    private static partial Regex AndroidModel();

    private static Task Watch(HttpContext context, Func<Task> next)
    {
        var request = context.Request;
        // Most of Jellyfin's API GETs have a query: only a script's path is looked at further.
        if (!Plugin.Config.FixAppScriptCache || !HttpMethods.IsGet(request.Method) || !request.QueryString.HasValue
            || request.Path.Value?.EndsWith(".bundle.js", StringComparison.OrdinalIgnoreCase) != true)
        {
            return next();
        }

        var path = (request.PathBase + request.Path).Value ?? string.Empty;
        var query = request.QueryString.Value ?? string.Empty;
        var target = RedirectTarget(path, query);
        if (target is null)
        {
            if (IsFixedShape(path, query) && FixRetirement.ModeOf(FixId, Plugin.Config, FixRetirement.Current) == FixMode.Checking)
            {
                var (cleanId, cleanName) = Device(request);
                FixRetirement.Current?.Record(FixId, CheckResult.Clean, cleanId, cleanName, "the Android app asked for jellyfin-web's main script without a new URL");
            }

            return next();
        }

        var mode = FixRetirement.ModeOf(FixId, Plugin.Config, FixRetirement.Current);
        if (mode is null)
        {
            return next(); // retired
        }

        var (deviceId, device) = Device(request);
        if (mode != FixMode.Active)
        {
            // Watching, this brings the fix back on, for every device and for this request.
            FixRetirement.Current?.Record(FixId, CheckResult.Bug, deviceId, device, "the Android app asked for jellyfin-web's main script with a new URL (ts=) at its start");
        }

        var now = (context.RequestServices.GetService<TimeProvider>() ?? TimeProvider.System).GetUtcNow().UtcDateTime;
        context.RequestServices.GetService<FixLog>()?.RecordSpaced(FixId, deviceId, device, "Jellyfin Android", "sent jellyfin-web's main script to its cached URL", CountEvery, now);

        var response = context.Response;
        response.StatusCode = StatusCodes.Status302Found;
        response.Headers.Location = target;
        // The redirect itself is never kept: each start asks again, and is sent to the URL the web view keeps.
        response.Headers.CacheControl = "no-store";
        response.ContentLength = 0;
        return Task.CompletedTask;
    }

    // A script request carries no sign-in: the device is its user agent (the model, as the app's sign-in names it; the
    // whole user agent, hashed, as its id, so a device's starts count apart from another's).
    private static (string Id, string? Name) Device(HttpRequest request)
    {
        var userAgent = request.Headers[HeaderNames.UserAgent].ToString();
        var id = "ua-" + Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(userAgent)), 0, 8);
        return (id, DeviceName(userAgent) ?? "an Android device");
    }
}
