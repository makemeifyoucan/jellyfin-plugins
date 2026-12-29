using System;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Api;
using MediaBrowser.Controller;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Hosting;

namespace Jellyfin.Plugin.DogEar.Web;

/// <summary>
/// Keeps a page opened while Jellyfin starts from running without DogEar.
/// <para>
/// Jellyfin 12.4 sends jellyfin-web's own files as soon as it listens (Startup.cs line 214), but refuses everything after
/// them with 503 until its start-up tasks are done (ServerStartupMessageMiddleware.cs lines 40-49; ApplicationHost.cs
/// lines 418-438), about 3 s in the cloud container. A page opened then got index.html and none of DogEar's scripts, and a
/// browser never asks for a script again. On a phone, slow enough to ask Jellyfin itself for something only once it was
/// ready, all else worked: books had no DogEar until the page was reloaded.
/// </para>
/// <para>
/// So requests for the scripts wait here, outside Jellyfin's 503, until it is ready. They are deferred and come before
/// jellyfin-web's own (<see cref="WebClientInjectionStartupFilter.Inject"/>), so the whole page waits with them, showing
/// Jellyfin's logo, and a fast device no longer finds the server unavailable either. A device that has the files already
/// asks for none.
/// </para>
/// <para>
/// The styles don't wait: a browser paints nothing, the logo neither, before a stylesheet the page links is answered.
/// They need nothing of Jellyfin's, so they are sent from here as ClientController sends them, but ahead of Jellyfin's
/// remote access rules (UseIPBasedAccessValidation), as its own web files always are (Startup.cs lines 214 and 238).
/// </para>
/// </summary>
public sealed class ClientFilesAtStart : IStartupFilter
{
    private static readonly TimeSpan Look = TimeSpan.FromMilliseconds(100);

    private readonly IServerApplicationHost _host;
    private readonly IHostApplicationLifetime _lifetime;

    public ClientFilesAtStart(IServerApplicationHost host, IHostApplicationLifetime lifetime)
    {
        _host = host;
        _lifetime = lifetime;
    }

    /// <summary>Gets or sets how long a request waits for Jellyfin to be ready: then Jellyfin answers it as it would. Set by tests alone.</summary>
    public TimeSpan ReadyWait { get; set; } = TimeSpan.FromSeconds(30);

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next)
    {
        return app =>
        {
            // Asked of every request: once Jellyfin is ready, that one check is all.
            app.Use((context, rest) => !_host.CoreStartupHasCompleted && NameOf(context.Request) is { } name && !Plugin.StandsAside
                ? AnswerAsync(context, rest, name)
                : rest(context));
            next(app);
        };
    }

    // The name of the file asked for under Client/, with any base URL; null for any other request.
    private static string? NameOf(HttpRequest request)
    {
        const string Folder = "/Audiobooks/Client/";
        var path = request.Path.Value ?? string.Empty;
        var at = HttpMethods.IsGet(request.Method) ? path.LastIndexOf(Folder, StringComparison.OrdinalIgnoreCase) : -1;
        return at >= 0 ? path[(at + Folder.Length)..].ToLowerInvariant() : null;
    }

    private async Task AnswerAsync(HttpContext context, RequestDelegate rest, string name)
    {
        if (name.EndsWith(".js", StringComparison.Ordinal))
        {
            await ReadyAsync(context.RequestAborted).ConfigureAwait(false);
        }
        else if (name.EndsWith(".css", StringComparison.Ordinal) && ClientController.Answer(context, name) is var (styles, contentType))
        {
            context.Response.ContentType = contentType;
            context.Response.ContentLength = styles.Length;
            await context.Response.Body.WriteAsync(styles, context.RequestAborted).ConfigureAwait(false);
            return;
        }

        // Anything else too: Client/Config needs Jellyfin, and audiobooks.js asks for it again by itself.
        await rest(context).ConfigureAwait(false);
    }

    // Ends too when the device has gone or Jellyfin stops again.
    private async Task ReadyAsync(CancellationToken gone)
    {
        using var enough = CancellationTokenSource.CreateLinkedTokenSource(gone, _lifetime.ApplicationStopping);
        enough.CancelAfter(ReadyWait);
        await ReadyAsync(_host, enough.Token).ConfigureAwait(false);
    }

    /// <summary>Ends once Jellyfin's start-up tasks are done, or when <paramref name="enough"/> is cancelled.</summary>
    internal static async Task ReadyAsync(IServerApplicationHost host, CancellationToken enough)
    {
        while (!host.CoreStartupHasCompleted && !enough.IsCancellationRequested)
        {
            await Task.Delay(Look, enough).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        }
    }
}
