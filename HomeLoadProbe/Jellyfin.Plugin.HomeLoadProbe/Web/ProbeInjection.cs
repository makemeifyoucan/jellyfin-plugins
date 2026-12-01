using System;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.HomeLoadProbe.Web;

/// <summary>
/// While the probe is on, adds its script to jellyfin-web's index.html as it is served (nothing on disk changes, and
/// the Android app, which loads the same page, gets it too). Off: index.html passes through untouched.
/// </summary>
public sealed class ProbeInjectionStartupFilter : IStartupFilter
{
    public const string ScriptPath = "HomeLoadProbe/probe.js";

    private readonly ILogger<ProbeInjectionStartupFilter> _logger;

    public ProbeInjectionStartupFilter(ILogger<ProbeInjectionStartupFilter> logger)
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

    /// <summary>
    /// Puts the script first among the page's scripts in &lt;head&gt;: deferred scripts run in page order, so it is
    /// watching before jellyfin-web (and any other injected plugin script) starts. Pure, for tests.
    /// </summary>
    public static string Inject(string html, string version, bool showResult = true)
    {
        if (html.Contains(ScriptPath, StringComparison.Ordinal))
        {
            return html;
        }

        // Relative to /web/ so it works with any BaseUrl and behind a reverse proxy path.
        var tag = $"<script defer src=\"../{ScriptPath}?v={version}&show={(showResult ? 1 : 0)}\"></script>";
        var headEnd = html.IndexOf("</head>", StringComparison.OrdinalIgnoreCase);
        var firstScript = html.IndexOf("<script", StringComparison.OrdinalIgnoreCase);
        var idx = firstScript >= 0 && (headEnd < 0 || firstScript < headEnd) ? firstScript : headEnd;

        if (idx < 0)
        {
            idx = html.LastIndexOf("</body>", StringComparison.OrdinalIgnoreCase);
        }

        return idx < 0 ? html + tag : html.Insert(idx, tag);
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

    private async Task InjectAsync(HttpContext context, Func<Task> next)
    {
        if (!Plugin.Config.Enabled || !IsIndex(context.Request))
        {
            await next().ConfigureAwait(false);
            return;
        }

        // The plain, full body is needed to edit it.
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
                    && (context.Response.ContentType ?? string.Empty).Contains("text/html", StringComparison.OrdinalIgnoreCase))
                {
                    var text = Encoding.UTF8.GetString(buffer.GetBuffer(), 0, (int)buffer.Length);
                    var version = typeof(Plugin).Assembly.GetName().Version?.ToString() ?? "1";
                    edited = Encoding.UTF8.GetBytes(Inject(text, version, Plugin.Config.ShowResultOnDevice));
                }
            }
            catch (Exception ex)
            {
                // Only our own edit failed: the page goes out as Jellyfin made it.
                _logger.LogError(ex, "Home Load Probe: failed to add its script to {Path}", context.Request.Path);
                edited = null;
            }

            if (edited is null)
            {
                buffer.Position = 0;
                await buffer.CopyToAsync(original, context.RequestAborted).ConfigureAwait(false);
                return;
            }

            context.Response.Headers.Remove("ETag");
            context.Response.Headers.Remove("Last-Modified");
            context.Response.ContentLength = edited.Length;
            await original.WriteAsync(edited, context.RequestAborted).ConfigureAwait(false);
        }
    }
}
