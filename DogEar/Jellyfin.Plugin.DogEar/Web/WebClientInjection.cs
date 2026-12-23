using System;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.ResponseCompression;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Primitives;
using Microsoft.Net.Http.Headers;

namespace Jellyfin.Plugin.DogEar.Web;

/// <summary>
/// Adds the player to jellyfin-web as it is served, so nothing on disk changes: it survives container rebuilds and
/// server updates, and the Android app (which loads the same page) gets it too.
/// <list type="bullet">
/// <item>index.html gets DogEar's scripts (its audio player, then the rest) and stylesheet.</item>
/// <item>config.json gets <see cref="PlayerPluginName"/> in its plugin list. jellyfin-web then constructs DogEar's audio
/// player like any of its own plugins and adds it to its players, so books play in it with jellyfin-web's queue,
/// progress reports, lock screen and remote control, and the page plays, stops and seeks on the device directly
/// instead of through the server and back over the websocket.</item>
/// </list>
/// The edited files go out as Jellyfin's own would: compressed by Jellyfin's response compression as the device asks, with
/// an ETag, and as a 304 to a device that has them already.
/// </summary>
public sealed class WebClientInjectionStartupFilter : IStartupFilter
{
    /// <summary>The name jellyfin-web looks up on <c>window</c> (see its pluginManager.loadPlugin).</summary>
    public const string PlayerPluginName = "DogEarPlayer";

    private static readonly JsonSerializerOptions Indented = new() { WriteIndented = true };

    private readonly ILogger<WebClientInjectionStartupFilter> _logger;

    public WebClientInjectionStartupFilter(ILogger<WebClientInjectionStartupFilter> logger)
    {
        _logger = logger;
    }

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next)
    {
        return app =>
        {
            // Jellyfin's own response compression (its providers and options), around the edit: the edit takes the
            // device's Accept-Encoding off to get the plain file, and puts it back before writing the edited one. Inside a
            // plugin that took it off already, it has nothing to put back: that plugin decides.
            if (app.ApplicationServices.GetService<IResponseCompressionProvider>() is not null)
            {
                app.UseWhen(context => TargetOfEdit(context.Request) != Target.None, file => file.UseResponseCompression());
            }

            app.Use(InjectAsync);
            next(app);
        };
    }

    /// <summary>
    /// Inserts the tags ahead of jellyfin-web's own scripts in &lt;head&gt;, so the player exists before jellyfin-web
    /// loads its plugins (all are deferred and run in page order). Falls back to before &lt;/head&gt; or &lt;/body&gt;.
    /// Pure, for tests.
    /// </summary>
    public static string Inject(string html, string version)
    {
        if (html.Contains("Audiobooks/Client/audiobooks.js", StringComparison.Ordinal))
        {
            return html;
        }

        // Relative to /web/ so it works with any BaseUrl and behind any reverse proxy path.
        var tags = $"<link rel=\"stylesheet\" href=\"../Audiobooks/Client/audiobooks.css?v={version}\">"
            + $"<script defer src=\"../Audiobooks/Client/player.js?v={version}\"></script>"
            + $"<script defer src=\"../Audiobooks/Client/audiobooks.js?v={version}\"></script>";
        var headEnd = html.IndexOf("</head>", StringComparison.OrdinalIgnoreCase);
        var firstScript = html.IndexOf("<script", StringComparison.OrdinalIgnoreCase);
        var idx = firstScript >= 0 && (headEnd < 0 || firstScript < headEnd) ? firstScript : headEnd;
        if (idx < 0)
        {
            idx = html.LastIndexOf("</body>", StringComparison.OrdinalIgnoreCase);
        }

        return idx < 0 ? html + tags : html.Insert(idx, tags);
    }

    /// <summary>
    /// Adds DogEar's player to config.json's plugin list. Leaves anything it can't parse as it is. Pure, for tests.
    /// </summary>
    public static string InjectConfig(string json)
    {
        try
        {
            if (JsonNode.Parse(json) is not JsonObject root)
            {
                return json;
            }

            if (root["plugins"] is not JsonArray plugins)
            {
                return json; // jellyfin-web falls back to its built-in list, which this can't extend
            }

            if (plugins.Any(p => p is JsonValue v && v.TryGetValue<string>(out var s) && s == PlayerPluginName))
            {
                return json;
            }

            plugins.Add(PlayerPluginName);
            return root.ToJsonString(Indented);
        }
        catch (JsonException)
        {
            return json;
        }
    }

    /// <summary>
    /// The edited file's ETag, from its bytes, so it changes exactly when the file does. Weak: Jellyfin's compression sends
    /// the same file as Brotli, gzip or plain under it, and a strong tag would have to differ between those. Pure, for tests.
    /// </summary>
    public static string EntityTag(byte[] file) => "W/\"dogear-" + Convert.ToHexStringLower(SHA256.HashData(file), 0, 8) + "\"";

    /// <summary>
    /// Whether an If-None-Match header names the ETag: "*", or a list of tags compared weakly (a W/ prefix doesn't
    /// count), as RFC 9110 has it for GET. A header that isn't a valid list matches nothing, so the file goes out in
    /// full. Pure, for tests.
    /// </summary>
    public static bool NoneMatchHas(string ifNoneMatch, string etag)
    {
        var file = EntityTagHeaderValue.Parse(etag);
        return EntityTagHeaderValue.TryParseStrictList(new[] { ifNoneMatch }, out var tags)
            && tags.Any(tag => tag.Equals(EntityTagHeaderValue.Any) || tag.Compare(file, useStrongComparison: false));
    }

    // The file this request edits: none while the player isn't added (Jellyfin's own compression has the files then), nor
    // in a copy of the plugin that stands aside for another Jellyfin runs, which edits them (see the remarks on Plugin).
    // Asked of every request: the switch first, then the path, and only for a file it edits which copy runs (which asks
    // Jellyfin's plugin manager until it can tell).
    private static Target TargetOfEdit(HttpRequest request)
    {
        if (!Plugin.Config.InjectWebClient)
        {
            return Target.None;
        }

        var target = TargetOf(request);
        return target == Target.None || Plugin.StandsAside ? Target.None : target;
    }

    private static Target TargetOf(HttpRequest request)
    {
        if (!HttpMethods.IsGet(request.Method))
        {
            return Target.None;
        }

        var path = (request.PathBase + request.Path).Value ?? string.Empty;
        if (path.EndsWith("/web/", StringComparison.OrdinalIgnoreCase) || path.EndsWith("/web/index.html", StringComparison.OrdinalIgnoreCase))
        {
            return Target.Index;
        }

        return path.EndsWith("/web/config.json", StringComparison.OrdinalIgnoreCase) ? Target.Config : Target.None;
    }

    private async Task InjectAsync(HttpContext context, Func<Task> next)
    {
        var target = TargetOfEdit(context.Request);
        if (target == Target.None)
        {
            await next().ConfigureAwait(false);
            return;
        }

        var (acceptEncoding, ifNoneMatch) = AskForWhole(context.Request);
        var original = context.Response.Body;
        var buffer = new MemoryStream();
        await using (buffer.ConfigureAwait(false))
        {
            context.Response.Body = buffer;
            try
            {
                // Errors of the rest of the pipeline are its own: they pass through untouched (a 500 stays a 500).
                await next().ConfigureAwait(false);
            }
            finally
            {
                context.Response.Body = original;
                if (acceptEncoding.Count > 0)
                {
                    context.Request.Headers.AcceptEncoding = acceptEncoding;
                }
            }

            var edited = Edited(context, buffer, target);
            if (edited is null)
            {
                buffer.Position = 0;
                await buffer.CopyToAsync(original, context.RequestAborted).ConfigureAwait(false);
                return;
            }

            await SendEditedAsync(context, original, edited, ifNoneMatch).ConfigureAwait(false);
        }
    }

    // Asks the rest of the pipeline for the whole, plain file, and gives what the device asked for (see InjectAsync).
    private static (StringValues AcceptEncoding, string IfNoneMatch) AskForWhole(HttpRequest request)
    {
        // The plain, full body is needed to edit it. What the device asked for is answered on the edited file: its
        // If-None-Match in SendEditedAsync, its Accept-Encoding by Jellyfin's compression around this. A plugin wrapping this one the
        // same way has taken these off already: then the file goes to it plain and in full, and it decides.
        var acceptEncoding = request.Headers.AcceptEncoding;
        var ifNoneMatch = request.Headers.IfNoneMatch.ToString();
        request.Headers.Remove("Accept-Encoding");
        request.Headers.Remove("If-None-Match");
        request.Headers.Remove("If-Modified-Since");

        // A part of the unedited file would be no part of the edited one (Jellyfin's static files answer Range with a 206
        // of the file): the whole file goes out, as RFC 9110 lets a server do. If-Unmodified-Since, which static files
        // check against the file's date: the edited file has no Last-Modified, so it is ignored (RFC 9110 13.1.4).
        // If-Match stays, as in Server Control Interface: no tag compared strongly matches the edited file's weak one, and
        // static files' 412 says so for any tag but the unedited file's own, which no device is sent ("*" passes).
        request.Headers.Remove("Range");
        request.Headers.Remove("If-Range");
        request.Headers.Remove("If-Unmodified-Since");
        return (acceptEncoding, ifNoneMatch);
    }

    // The file with DogEar added; null when it isn't one to edit after all (an error, another type), or the edit failed.
    private byte[]? Edited(HttpContext context, MemoryStream buffer, Target target)
    {
        try
        {
            var contentType = context.Response.ContentType ?? string.Empty;
            if (context.Response.StatusCode == StatusCodes.Status200OK
                && contentType.Contains(target == Target.Index ? "text/html" : "json", StringComparison.OrdinalIgnoreCase)
                && string.IsNullOrEmpty(context.Response.Headers.ContentEncoding))
            {
                var text = Encoding.UTF8.GetString(buffer.GetBuffer(), 0, (int)buffer.Length);
                var version = Plugin.AssemblyVersion ?? "1";
                return Encoding.UTF8.GetBytes(target == Target.Index ? Inject(text, version) : InjectConfig(text));
            }
        }
        catch (Exception ex)
        {
            // Only our own edit failed: the page goes out as Jellyfin made it.
            _logger.LogError(ex, "DogEar: failed to add the web player to {Path}", Api.LogText.Clean(context.Request.Path.Value, 200));
        }

        return null;
    }

    private static async Task SendEditedAsync(HttpContext context, Stream original, byte[] edited, string ifNoneMatch)
    {
        // Jellyfin's Cache-Control stays: devices ask on every load, and get a 304 while the file is the one they have.
        var headers = context.Response.Headers;
        var etag = EntityTag(edited);
        headers.Remove("Last-Modified");
        headers.Remove("Accept-Ranges");
        headers.ETag = etag;
        // Matched as a token: a header name that only holds the text (X-Accept-Encoding-Hint) isn't it.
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

    private enum Target
    {
        None,
        Index,
        Config
    }
}
