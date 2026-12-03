using System;
using System.Collections.Generic;
using System.IO;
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
/// untouched.
/// </summary>
public sealed class FixesInjectionStartupFilter : IStartupFilter
{
    public const string ScriptPath = "WebClientFixes/fixes.js";

    // The script URL's ?v=: the plugin version, which only an update changes.
    private static readonly string Version = typeof(Plugin).Assembly.GetName().Version?.ToString() ?? "1";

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

            context.Response.Headers.Remove("ETag");
            context.Response.Headers.Remove("Last-Modified");
            context.Response.ContentLength = edited.Length;
            await original.WriteAsync(edited, context.RequestAborted).ConfigureAwait(false);
        }
    }
}
