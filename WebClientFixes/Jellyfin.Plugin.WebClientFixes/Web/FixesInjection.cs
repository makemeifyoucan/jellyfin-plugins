using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// While any fix is switched on, adds the fixes script to jellyfin-web's index.html as it is served (nothing on disk
/// changes, and the Android app, which loads the same page, gets it too). All off or retired: index.html passes through
/// untouched. The edited page goes out as Jellyfin's own would: compressed where the device takes it, with an ETag, and as
/// a 304 to a device that has it already.
/// </summary>
public sealed class FixesInjectionStartupFilter : IStartupFilter
{
    public const string ScriptPath = "WebClientFixes/fixes.js";

    // The script URL's ?v=: the plugin version, which only an update changes.
    private static readonly string Version = typeof(Plugin).Assembly.GetName().Version?.ToString() ?? "1";

    // The edited page compressed, by coding and ETag: the page is the same for every device (the fixes' modes are
    // server-wide), so each copy is compressed once. A few pages' worth at most: a new page (a switch, a check starting,
    // a Jellyfin update) pushes out the oldest copy.
    private const int CachedCopies = 6;
    private static readonly object CacheLock = new();
    private static readonly Dictionary<string, byte[]> Cache = new(StringComparer.Ordinal);
    private static readonly Queue<string> CacheOrder = new();

    private readonly ILogger<FixesInjectionStartupFilter> _logger;

    public FixesInjectionStartupFilter(ILogger<FixesInjectionStartupFilter> logger)
    {
        _logger = logger;
    }

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next)
    {
        return app =>
        {
            app.Use(InjectAsync);
            next(app);
        };
    }

    /// <summary>Puts the script in the page with every fix given as one to repair.</summary>
    public static string Inject(string html, string version, IEnumerable<string> fixes) => Inject(html, version, ScriptModes.AllFix(fixes));

    /// <summary>
    /// Puts the script first among the page's scripts in &lt;head&gt;: deferred scripts run in page order, so its hooks
    /// are in place before jellyfin-web starts. The fixes ride in data attributes: data-f to repair, data-c to repair
    /// while checking whether Jellyfin still needs them, data-w to watch for their bugs with the fix off. The URL carries
    /// only the version, so devices keep one cached copy per plugin version whatever the switches. Pure, for tests.
    /// </summary>
    public static string Inject(string html, string version, ScriptModes modes)
    {
        if (html.Contains(ScriptPath, StringComparison.Ordinal))
        {
            return html;
        }

        // Relative to /web/ so it works with any BaseUrl and behind a reverse proxy path. Fix ids are [a-z-] only.
        var tag = $"<script defer src=\"../{ScriptPath}?v={version}\" data-f=\"{string.Join(',', modes.Fix)}\""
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

    /// <summary>The edited page's ETag: strong, from its bytes, so it changes exactly when the page does. Pure, for tests.</summary>
    public static string EntityTag(byte[] page) => "\"wcf-" + Convert.ToHexStringLower(SHA256.HashData(page), 0, 8) + "\"";

    /// <summary>
    /// Whether an If-None-Match header names the ETag: "*", or a list of tags compared weakly (a W/ prefix doesn't
    /// count), as RFC 9110 has it for GET. Anything else matches nothing, so the page goes out in full. Pure, for tests.
    /// </summary>
    public static bool NoneMatchHas(string ifNoneMatch, string etag)
    {
        var rest = ifNoneMatch.AsSpan();
        while (true)
        {
            rest = rest.TrimStart(" \t,");
            if (rest.IsEmpty)
            {
                return false;
            }

            if (rest[0] == '*')
            {
                return true;
            }

            if (rest.StartsWith("W/", StringComparison.Ordinal))
            {
                rest = rest[2..];
            }

            var close = rest.Length > 1 && rest[0] == '"' ? rest[1..].IndexOf('"') : -1;
            if (close < 0)
            {
                return false;
            }

            if (rest[..(close + 2)].SequenceEqual(etag))
            {
                return true;
            }

            rest = rest[(close + 2)..];
        }
    }

    /// <summary>
    /// The coding to send the page in, from the device's Accept-Encoding: "br" or "gzip", whichever it rates higher (br
    /// on a tie), or null for none: neither taken (no header, or q=0), or identity rated above both. "*" stands for gzip,
    /// which every device decodes, and br counts only by name, as for the script. Pure, for tests.
    /// </summary>
    public static string? ContentCoding(string acceptEncoding)
    {
        double br = 0, gzip = -1, star = 0, identity = -1;
        foreach (var part in acceptEncoding.Split(','))
        {
            var bits = part.Split(';');
            var q = 1.0;
            for (var i = 1; i < bits.Length; i++)
            {
                var param = bits[i].Replace(" ", string.Empty, StringComparison.Ordinal);
                if (param.StartsWith("q=", StringComparison.OrdinalIgnoreCase)
                    && double.TryParse(param.AsSpan(2), NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var value))
                {
                    q = value;
                }
            }

            switch (bits[0].Trim().ToLowerInvariant())
            {
                case "br": br = q; break;
                case "gzip" or "x-gzip": gzip = q; break;
                case "*": star = q; break;
                case "identity": identity = q; break;
            }
        }

        gzip = gzip < 0 ? star : gzip;
        var best = Math.Max(br, gzip);
        if (best <= 0 || identity > best)
        {
            return null;
        }

        return br >= gzip ? "br" : "gzip";
    }

    /// <summary>The page in a coding ("br" or "gzip"), compressed once per page (kept by its ETag) however many devices load it.</summary>
    public static byte[] Encoded(byte[] page, string etag, string coding)
    {
        var key = coding + " " + etag;
        lock (CacheLock)
        {
            if (Cache.TryGetValue(key, out var cached))
            {
                return cached;
            }
        }

        // Outside the lock: two devices at once at worst compress the same small page twice. Smallest size: a few
        // milliseconds once, for a page every device then loads on every start.
        using var output = new MemoryStream();
        using (Stream compressing = coding == "br"
            ? new BrotliStream(output, CompressionLevel.SmallestSize, true)
            : new GZipStream(output, CompressionLevel.SmallestSize, true))
        {
            compressing.Write(page, 0, page.Length);
        }

        var bytes = output.ToArray();
        lock (CacheLock)
        {
            if (Cache.TryGetValue(key, out var cached))
            {
                return cached;
            }

            if (Cache.Count >= CachedCopies)
            {
                Cache.Remove(CacheOrder.Dequeue());
            }

            Cache[key] = bytes;
            CacheOrder.Enqueue(key);
        }

        return bytes;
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

    private async Task InjectAsync(HttpContext context, Func<Task> next)
    {
        ScriptModes? modes = null;
        if (IsIndex(context.Request))
        {
            try
            {
                modes = CurrentModes();
            }
            catch (Exception ex)
            {
                // The page loads as Jellyfin serves it rather than failing.
                _logger.LogError(ex, "Web Client Fixes: could not work out which fixes to add to {Path}", context.Request.Path);
            }
        }

        if (modes is null || !modes.Any)
        {
            await next().ConfigureAwait(false);
            return;
        }

        // The plain, full body is needed to edit it. What the device asked for is answered below, on the edited page. A
        // plugin wrapping this one the same way (DogEar, Home Load Probe) has taken these off already: then the page goes
        // to it plain and in full, and the outermost one decides what the device gets.
        var acceptEncoding = context.Request.Headers.AcceptEncoding.ToString();
        var ifNoneMatch = context.Request.Headers.IfNoneMatch.ToString();
        context.Request.Headers.Remove("Accept-Encoding");
        context.Request.Headers.Remove("If-None-Match");
        context.Request.Headers.Remove("If-Modified-Since");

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
            }

            byte[]? edited = null;
            try
            {
                if (context.Response.StatusCode == StatusCodes.Status200OK
                    && (context.Response.ContentType ?? string.Empty).Contains("text/html", StringComparison.OrdinalIgnoreCase)
                    && string.IsNullOrEmpty(context.Response.Headers.ContentEncoding))
                {
                    var text = Encoding.UTF8.GetString(buffer.GetBuffer(), 0, (int)buffer.Length);
                    edited = Encoding.UTF8.GetBytes(Inject(text, Version, modes));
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
            headers.ETag = etag;
            if (!headers.Vary.ToString().Contains("Accept-Encoding", StringComparison.OrdinalIgnoreCase))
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

            var coding = ContentCoding(acceptEncoding);
            var body = coding is null ? edited : Encoded(edited, etag, coding);
            if (coding is not null)
            {
                headers.ContentEncoding = coding;
            }

            context.Response.ContentLength = body.Length;
            await original.WriteAsync(body, context.RequestAborted).ConfigureAwait(false);
        }
    }
}
