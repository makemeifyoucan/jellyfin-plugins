using System;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;
using Jellyfin.Plugin.ServerControlInterface.Configuration;
using Jellyfin.Plugin.ServerControlInterface.Maintenance;
using MediaBrowser.Controller;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.ResponseCompression;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Primitives;
using Microsoft.Net.Http.Headers;

namespace Jellyfin.Plugin.ServerControlInterface.Web;

/// <summary>
/// Adds the plugin's script to jellyfin-web's index.html as it is served (nothing on disk changes, and the Android app,
/// which loads the same page, gets it too), with the settings it needs in its address. With the Restart dialog, the
/// restart card and the health alerts off, and maintenance mode off, index.html passes through untouched. The edited page goes out as
/// Jellyfin's own would: compressed by Jellyfin's response compression as the device asks, with an ETag, and as a 304 to
/// a device that has it already. After Web Client Fixes' page edit.
/// </summary>
public sealed class ScriptInjectionStartupFilter : IStartupFilter
{
    public const string ScriptPath = "ServerControlInterface/sci.js";

    /// <summary>The script URL's ?v=: the plugin version, which only an update changes.</summary>
    internal static readonly string Version = typeof(Plugin).Assembly.GetName().Version?.ToString() ?? "1";

    // The plain, full body is needed to edit it. What the device asked for is answered on the edited page: its
    // If-None-Match (SendEditedAsync), its Accept-Encoding by Jellyfin's compression around this. A plugin wrapping this
    // one the same way (DogEar, Home Load Probe) has taken these off already: then the page goes to it plain and in full.
    // A part of the unedited file would be no part of the edited page (Jellyfin's static files answer Range with a 206
    // of the file): the whole page goes out, as RFC 9110 lets a server do. If-Unmodified-Since, which static files
    // check against the file's date: the edited page has no Last-Modified, so it is ignored (RFC 9110 13.1.4).
    // If-Match stays: no tag compared strongly matches the page's weak one, and static files' 412 says so for any tag
    // but the file's own, which no device is sent ("*" passes). HEAD isn't edited (IsIndex): no Jellyfin client asks
    // for the page that way.
    private static readonly string[] AskedOfTheFile = { "Accept-Encoding", "If-None-Match", "If-Modified-Since", "If-Unmodified-Since", "Range", "If-Range" };

    private readonly ILogger<ScriptInjectionStartupFilter> _logger;
    private readonly MaintenanceService _maintenance;
    private readonly IServerApplicationHost _host;

    public ScriptInjectionStartupFilter(MaintenanceService maintenance, IServerApplicationHost host, ILogger<ScriptInjectionStartupFilter> logger)
    {
        _maintenance = maintenance;
        _host = host;
        _logger = logger;
    }

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next)
    {
        return app =>
        {
            // Only for the page, and only when it needs the script, worked out once a request. Jellyfin's own response
            // compression (its providers and options) goes around the edit: the edit takes the device's Accept-Encoding off
            // to get the plain page, and puts it back before writing the edited one. Inside a plugin that took it off
            // already (DogEar, Home Load Probe), it has nothing to put back: that plugin decides. Jellyfin registers its
            // compression; a server without it would fail to start on UseResponseCompression, so then the page goes out
            // plain. A copy that stands aside (see the remarks on Plugin) leaves the page to the copy Jellyfin runs.
            var compress = app.ApplicationServices.GetService<IResponseCompressionProvider>() is not null;
            app.UseWhen(context => IsIndex(context.Request) && !Plugin.StandsAside && Wanted(Plugin.Config, _maintenance.IsOn), page =>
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
    /// Puts the script first among the page's scripts in &lt;head&gt;: deferred scripts run in page order, so it is
    /// watching before jellyfin-web (and any other injected plugin script) starts: its hold on the Restart button and
    /// the restart request has to be in place before they are used. Without a version, no device has the address
    /// kept (Edit). Pure, for tests.
    /// </summary>
    public static string Inject(string html, string? version, PluginConfiguration config, bool maintenance = false, string? serverId = null)
    {
        if (html.Contains(ScriptPath, StringComparison.Ordinal))
        {
            return html;
        }

        // Relative to /web/ so it works with any BaseUrl and behind a reverse proxy path.
        var kept = version is null ? string.Empty : $"v={version}&";
        var tag = $"<script defer src=\"../{ScriptPath}?{kept}replace={Flag(config.ReplaceRestartButton)}&card={Flag(config.ShowRestartCard)}&reload={Flag(config.ReloadWhenBack)}&alerts={Flag(config.HealthAlerts)}{(string.IsNullOrEmpty(serverId) ? string.Empty : "&s=" + Uri.EscapeDataString(serverId))}{(maintenance ? "&m=1" : string.Empty)}\"></script>";
        var headEnd = html.IndexOf("</head>", StringComparison.OrdinalIgnoreCase);
        var firstScript = html.IndexOf("<script", StringComparison.OrdinalIgnoreCase);
        var idx = firstScript >= 0 && (headEnd < 0 || firstScript < headEnd) ? firstScript : headEnd;

        if (idx < 0)
        {
            idx = html.LastIndexOf("</body>", StringComparison.OrdinalIgnoreCase);
        }

        return idx < 0 ? html + tag : html.Insert(idx, tag);
    }

    /// <summary>Gets a value indicating whether the page needs the script at all: maintenance mode needs it for its screen, the health alerts for their card.</summary>
    public static bool Wanted(PluginConfiguration config, bool maintenance = false) => maintenance || config.ReplaceRestartButton || config.ShowRestartCard || config.HealthAlerts;

    /// <summary>Whether the request is for the script, under any BaseUrl. Pure, for tests.</summary>
    public static bool IsScript(HttpRequest request) =>
        HttpMethods.IsGet(request.Method) && (request.PathBase + request.Path).Value?.EndsWith("/" + ScriptPath, StringComparison.OrdinalIgnoreCase) == true;

    /// <summary>
    /// The edited page's ETag, from its bytes, so it changes exactly when the page does (the settings, maintenance mode
    /// and whether Jellyfin is still starting are in the script's address). Weak: Jellyfin's compression sends the same
    /// page as Brotli, gzip or plain under it, and a strong tag would have to differ between those. Pure, for tests.
    /// </summary>
    public static string EntityTag(byte[] page) => "W/\"sci-" + Convert.ToHexStringLower(SHA256.HashData(page), 0, 8) + "\"";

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

    private static int Flag(bool on) => on ? 1 : 0;

    private static bool IsIndex(HttpRequest request)
    {
        if (!HttpMethods.IsGet(request.Method))
        {
            return false;
        }

        var path = (request.PathBase + request.Path).Value ?? string.Empty;
        return path.EndsWith("/web/", StringComparison.OrdinalIgnoreCase) || path.EndsWith("/web/index.html", StringComparison.OrdinalIgnoreCase);
    }

    // The page only, when it needs the script (Configure).
    private async Task InjectAsync(HttpContext context, RequestDelegate next)
    {
        var maintenance = _maintenance.IsOn;
        var (acceptEncoding, ifNoneMatch) = TakeAsked(context.Request);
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

            var edited = Edit(context, buffer, maintenance);
            if (edited is null)
            {
                buffer.Position = 0;
                await buffer.CopyToAsync(original, context.RequestAborted).ConfigureAwait(false);
                return;
            }

            await SendEditedAsync(context, original, edited, ifNoneMatch).ConfigureAwait(false);
        }
    }

    // Takes off what the device asked of the file on disk, and returns what is answered on the edited page.
    private static (StringValues AcceptEncoding, string IfNoneMatch) TakeAsked(HttpRequest request)
    {
        var asked = (request.Headers.AcceptEncoding, request.Headers.IfNoneMatch.ToString());
        foreach (var name in AskedOfTheFile)
        {
            request.Headers.Remove(name);
        }

        return asked;
    }

    // The page edited, or null when it isn't Jellyfin's plain HTML or our own edit failed: it then goes out as Jellyfin
    // made it.
    private byte[]? Edit(HttpContext context, MemoryStream buffer, bool maintenance)
    {
        try
        {
            if (context.Response.StatusCode == StatusCodes.Status200OK
                && (context.Response.ContentType ?? string.Empty).Contains("text/html", StringComparison.OrdinalIgnoreCase)
                && string.IsNullOrEmpty(context.Response.Headers.ContentEncoding))
            {
                var text = Encoding.UTF8.GetString(buffer.GetBuffer(), 0, (int)buffer.Length);

                // Opened while Jellyfin starts, a page waits for its script until Jellyfin is ready (WaitForStart). A device
                // that has kept the script wouldn't ask for it, and would find the server unavailable: so by an address without
                // the version, which the endpoint has no device keep.
                var version = _host.CoreStartupHasCompleted ? Version : null;
                return Encoding.UTF8.GetBytes(Inject(text, version, Plugin.Config, maintenance, _host.SystemId));
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Server Control Interface: failed to add its script to {Path}", context.Request.Path);
        }

        return null;
    }

    private static async Task SendEditedAsync(HttpContext context, Stream original, byte[] edited, string ifNoneMatch)
    {
        // Jellyfin's Cache-Control (no-cache) stays: devices ask on every load, and get a 304 while the page is the
        // one they have.
        var headers = context.Response.Headers;
        var etag = EntityTag(edited);
        headers.Remove("Last-Modified");
        headers.Remove("Accept-Ranges"); // the unedited file's, from static files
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
