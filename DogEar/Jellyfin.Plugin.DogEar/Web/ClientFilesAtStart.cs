using System;
using System.Threading;
using System.Threading.Tasks;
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
            app.Use((context, rest) => !_host.CoreStartupHasCompleted && IsHeld(context.Request) && !Plugin.StandsAside
                ? WaitThenAsync(context, rest)
                : rest(context));
            next(app);
        };
    }

    // DogEar's scripts, and the styles they load, under any base URL. Not audiobooks.css: index.html links it, and a
    // browser paints nothing, Jellyfin's logo neither, before a linked stylesheet is answered. audiobooks.js moves that link
    // as it starts (loadStyles), and the browser then asks for the file again. Nor Client/Config: audiobooks.js asks for
    // that again by itself.
    private static bool IsHeld(HttpRequest request) =>
        HttpMethods.IsGet(request.Method)
        && request.Path.Value is { } path
        && path.Contains("/Audiobooks/Client/", StringComparison.OrdinalIgnoreCase)
        && (path.EndsWith(".js", StringComparison.OrdinalIgnoreCase) || path.EndsWith("/jellyfin-fallback.css", StringComparison.OrdinalIgnoreCase));

    // Ends too when the device has gone or Jellyfin stops again.
    private async Task WaitThenAsync(HttpContext context, RequestDelegate rest)
    {
        using (var enough = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted, _lifetime.ApplicationStopping))
        {
            enough.CancelAfter(ReadyWait);
            while (!_host.CoreStartupHasCompleted && !enough.IsCancellationRequested)
            {
                await Task.Delay(Look, CancellationToken.None).ConfigureAwait(false);
            }
        }

        await rest(context).ConfigureAwait(false);
    }
}
