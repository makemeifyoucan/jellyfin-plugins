using System;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Controller;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.ResponseCompression;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Net.Http.Headers;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// While any fix is switched on, adds the fixes script to jellyfin-web's index.html as it is served (nothing on disk
/// changes, and the Android app, which loads the same page, gets it too). All off or retired: index.html passes through
/// untouched. The edited page goes out as Jellyfin's own would: compressed by Jellyfin's response compression as the
/// device asks, with an ETag, and as a 304 to a device that has it already.
/// </summary>
public sealed class FixesInjectionStartupFilter : IStartupFilter
{
    public const string ScriptPath = "WebClientFixes/fixes.js";

    // The script URL's ?v=: the plugin version, which only an update changes.
    internal static readonly string Version = typeof(Plugin).Assembly.GetName().Version?.ToString() ?? "1";

    private readonly IServerApplicationHost _host;
    private readonly ILogger<FixesInjectionStartupFilter> _logger;

    public FixesInjectionStartupFilter(IServerApplicationHost host, ILogger<FixesInjectionStartupFilter> logger)
    {
        _host = host;
        _logger = logger;
    }

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next)
    {
        return app =>
        {
            // Only for the page, worked out once a request. Jellyfin's own response compression (its providers and options)
            // goes around the edit: the edit takes the device's Accept-Encoding off to get the plain page, and puts it back
            // before writing the edited one. Inside a plugin that took it off already (DogEar, Home Load Probe,
            // Server Control Interface), it has nothing to put back: that plugin decides. A copy of this plugin that stands aside for another Jellyfin runs
            // leaves the page to that one, untouched.
            var compress = app.ApplicationServices.GetService<IResponseCompressionProvider>() is not null;
            app.UseWhen(context => IsIndex(context.Request) && !Plugin.StandsAside, page =>
            {
                if (compress)
                {
                    page.UseResponseCompression();
                }

                page.Use(InjectAsync);
            });
            next(app);
        };
    }

    /// <summary>
    /// Puts the script first among the page's scripts in &lt;head&gt;: deferred scripts run in page order, so its hooks
    /// are in place before jellyfin-web starts. The fixes ride in data attributes: data-f to repair, data-c to repair
    /// while checking whether Jellyfin still needs them, data-w to watch for their bugs with the fix off. The URL carries
    /// only the version, so devices keep one cached copy per plugin version whatever the switches; with
    /// <paramref name="starting"/>, a copy no device keeps, and the version beside it. Pure, for tests.
    /// </summary>
    public static string Inject(string html, string version, ScriptModes modes, bool starting = false)
    {
        if (html.Contains(ScriptPath, StringComparison.Ordinal))
        {
            return html;
        }

        // Relative to /web/ so it works with any BaseUrl and behind a reverse proxy path. Fix ids are [a-z-] only.
        var address = starting ? $"src=\"../{ScriptPath}\" data-v=\"{version}\"" : $"src=\"../{ScriptPath}?v={version}\"";
        var tag = $"<script defer {address} data-f=\"{string.Join(',', modes.Fix)}\""
            + (modes.Check.Count > 0 ? $" data-c=\"{string.Join(',', modes.Check)}\"" : string.Empty)
            + (modes.Watch.Count > 0 ? $" data-w=\"{string.Join(',', modes.Watch)}\"" : string.Empty)
            + "></script>";
        var headEnd = html.IndexOf("</head>", StringComparison.OrdinalIgnoreCase);
        var firstScript = html.IndexOf("<script", StringComparison.OrdinalIgnoreCase);
        var idx = firstScript >= 0 && (headEnd < 0 || firstScript < headEnd) ? firstScript : headEnd;

        if (idx < 0)
        {
            idx = html.LastIndexOf("</body>", StringComparison.OrdinalIgnoreCase);
        }

        return idx < 0 ? html + tag : html.Insert(idx, tag);
    }

    /// <summary>
    /// The edited page's ETag, from its bytes, so it changes exactly when the page does. Weak: Jellyfin's compression sends
    /// the same page as Brotli, gzip or plain under it, and a strong tag would have to differ between those. Pure, for tests.
    /// </summary>
    public static string EntityTag(byte[] page) => "W/\"wcf-" + Convert.ToHexStringLower(SHA256.HashData(page), 0, 8) + "\"";

    /// <summary>
    /// Whether an If-None-Match header names the ETag: "*", or a list of tags compared weakly (a W/ prefix doesn't
    /// count), as RFC 9110 has it for GET. A header that isn't a valid list matches nothing, so the page goes out in
    /// full. Pure, for tests.
    /// </summary>
    public static bool NoneMatchHas(string ifNoneMatch, string etag)
    {
        var page = EntityTagHeaderValue.Parse(etag);
        return EntityTagHeaderValue.TryParseStrictList(new[] { ifNoneMatch }, out var tags)
            && tags.Any(tag => tag.Equals(EntityTagHeaderValue.Any) || tag.Compare(page, useStrongComparison: false));
    }

    private static bool IsIndex(HttpRequest request)
    {
        if (!HttpMethods.IsGet(request.Method))
        {
            return false;
        }

        var path = (request.PathBase + request.Path).Value ?? string.Empty;
        return path.EndsWith("/web/", StringComparison.OrdinalIgnoreCase) || path.EndsWith("/web/index.html", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>What the script runs now: as retirement has it, or every fix switched on before retirement exists.</summary>
    public static ScriptModes CurrentModes()
    {
        var config = Plugin.Config;
        return FixRetirement.Current?.Modes(config) ?? ScriptModes.AllFix(config.EnabledFixes());
    }

    // The page only (IsIndex).
    private async Task InjectAsync(HttpContext context, RequestDelegate next)
    {
        ScriptModes? modes = null;
        try
        {
            modes = CurrentModes();
        }
        catch (Exception ex)
        {
            // The page loads as Jellyfin serves it rather than failing.
            _logger.LogError(ex, "Web Client Fixes: could not work out which fixes to add to {Path}", context.Request.Path);
        }

        if (modes is null || !modes.Any)
        {
            await next(context).ConfigureAwait(false);
            return;
        }

        // The plain, full body is needed to edit it. What the device asked for is answered on the edited page: its
        // If-None-Match below, its Accept-Encoding by Jellyfin's compression around this. A plugin wrapping this one the
        // same way (DogEar, Home Load Probe, Server Control Interface) has taken these off already: then the page goes to
        // it plain and in full.
        var acceptEncoding = context.Request.Headers.AcceptEncoding;
        var ifNoneMatch = context.Request.Headers.IfNoneMatch.ToString();
        context.Request.Headers.Remove("Accept-Encoding");
        context.Request.Headers.Remove("If-None-Match");
        context.Request.Headers.Remove("If-Modified-Since");

        // A part of the unedited file would be no part of the edited page: the whole page goes out (RFC 9110 lets a
        // server ignore Range). The other preconditions would be judged against the unedited file too: the edited page
        // has no Last-Modified, and its tag is its own.
        context.Request.Headers.Remove("Range");
        context.Request.Headers.Remove("If-Range");
        context.Request.Headers.Remove("If-Match");
        context.Request.Headers.Remove("If-Unmodified-Since");

        var original = context.Response.Body;
        var buffer = new MemoryStream();
        await using (buffer.ConfigureAwait(false))
        {
            context.Response.Body = buffer;
            try
            {
                // Errors of the rest of the pipeline are its own: they pass through untouched (a 500 stays a 500).
                await next(context).ConfigureAwait(false);
            }
            finally
            {
                context.Response.Body = original;
                if (acceptEncoding.Count > 0)
                {
                    context.Request.Headers.AcceptEncoding = acceptEncoding;
                }
            }

            byte[]? edited = null;
            try
            {
                if (context.Response.StatusCode == StatusCodes.Status200OK
                    && (context.Response.ContentType ?? string.Empty).Contains("text/html", StringComparison.OrdinalIgnoreCase)
                    && string.IsNullOrEmpty(context.Response.Headers.ContentEncoding))
                {
                    var text = Encoding.UTF8.GetString(buffer.GetBuffer(), 0, (int)buffer.Length);
                    // While Jellyfin starts, by an address without the version: a device that has kept the script would ask for none, not
                    // wait for Jellyfin with it (ScriptAtStart), and find the server unavailable.
                    edited = Encoding.UTF8.GetBytes(Inject(text, Version, modes, starting: !_host.CoreStartupHasCompleted));
                }
            }
            catch (Exception ex)
            {
                // Only our own edit failed: the page goes out as Jellyfin made it.
                _logger.LogError(ex, "Web Client Fixes: failed to add its script to {Path}", context.Request.Path);
                edited = null;
            }

            if (edited is null)
            {
                buffer.Position = 0;
                await buffer.CopyToAsync(original, context.RequestAborted).ConfigureAwait(false);
                return;
            }

            // Jellyfin's Cache-Control (no-cache) stays: devices ask on every load, and get a 304 while the page is the
            // one they have.
            var headers = context.Response.Headers;
            var etag = EntityTag(edited);
            headers.Remove("Last-Modified");
            headers.Remove("Accept-Ranges"); // static files' own: the edited page is sent whole
            headers.ETag = etag;
            if (!headers.GetCommaSeparatedValues("Vary").Contains("Accept-Encoding", StringComparer.OrdinalIgnoreCase))
            {
                headers.Append("Vary", "Accept-Encoding");
            }

            if (NoneMatchHas(ifNoneMatch, etag))
            {
                context.Response.StatusCode = StatusCodes.Status304NotModified;
                context.Response.ContentLength = null;
                context.Response.ContentType = null;
                return;
            }

            context.Response.ContentLength = edited.Length; // dropped by Jellyfin's compression if it compresses
            await original.WriteAsync(edited, context.RequestAborted).ConfigureAwait(false);
        }
    }
}
