using System;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Common.Net;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Configuration;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ServerControlInterface.Restart;

/// <summary>
/// Makes a restart short while something plays, and lets the players go on after it.
/// <para>
/// As Jellyfin stops, the host waits for every answer still being sent, for up to 30 s (.NET's HostOptions.ShutdownTimeout,
/// which Jellyfin leaves as it is). Jellyfin closes its web sockets for that reason (12.4's SessionManager.cs:2275), but not
/// a film sent as it is, which its player reads only as fast as it plays. So those are ended here, when the player can ask
/// for the rest. Everything else (a conversion sent as one file, an upload, a deletion) keeps the host's wait.
/// </para>
/// <para>
/// While Jellyfin starts, it refuses every request with 503 (12.4's ServerStartupMessageMiddleware.cs:46), about 3 s of a
/// restart. A browser's player gives its film up at that answer, though it asks again after a lost connection. So a
/// player's requests wait here until Jellyfin is ready.
/// </para>
/// </summary>
public sealed class PlaybackThroughRestart : IStartupFilter
{
    private static readonly TimeSpan Look = TimeSpan.FromMilliseconds(100);

    private readonly IServerApplicationHost _host;
    private readonly IServerConfigurationManager _config;
    private readonly IHostApplicationLifetime _lifetime;
    private readonly ILogger<PlaybackThroughRestart> _logger;

    public PlaybackThroughRestart(IServerApplicationHost host, IServerConfigurationManager config, IHostApplicationLifetime lifetime, ILogger<PlaybackThroughRestart> logger)
    {
        _host = host;
        _config = config;
        _lifetime = lifetime;
        _logger = logger;
    }

    /// <summary>Gets or sets how long a player's request waits for Jellyfin to be ready: then Jellyfin answers it as it would. Set by tests alone.</summary>
    public TimeSpan ReadyWait { get; set; } = TimeSpan.FromSeconds(30);

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next)
    {
        return app =>
        {
            var baseUrl = _config.GetNetworkConfiguration().BaseUrl; // as Jellyfin takes it, once, as it starts (MaintenanceStartupFilter)
            // StandsAside: see the remarks on Plugin.
            app.Use((context, rest) => !Plugin.StandsAside && PlaybackRequests.Has(context.Request, baseUrl) ? PassAsync(context, rest) : rest(context));
            next(app);
        };
    }

    private async Task PassAsync(HttpContext context, RequestDelegate rest)
    {
        if (!_host.CoreStartupHasCompleted)
        {
            await ReadyAsync(context.RequestAborted).ConfigureAwait(false);
        }

        // As the answer begins, when its headers are final. Once Jellyfin is stopping, Register ends it there and then.
        // An answer without a body (a HEAD's, a 416) begins only after `rest`: there is nothing to end then.
        CancellationTokenRegistration stopping = default;
        var over = false;
        context.Response.OnStarting(() =>
        {
            if (!over && CanBeResumed(context.Response))
            {
                stopping = _lifetime.ApplicationStopping.Register(() => End(context));
            }

            return Task.CompletedTask;
        });
        try
        {
            await rest(context).ConfigureAwait(false);
        }
        finally
        {
            over = true;
            // Waits for an End under way: the context is another request's after this.
            await stopping.DisposeAsync().ConfigureAwait(false);
        }
    }

    // Ends too when the player has gone or Jellyfin stops again: Jellyfin then answers as it would.
    private async Task ReadyAsync(CancellationToken gone)
    {
        using var enough = CancellationTokenSource.CreateLinkedTokenSource(gone, _lifetime.ApplicationStopping);
        enough.CancelAfter(ReadyWait);
        while (!_host.CoreStartupHasCompleted && !enough.IsCancellationRequested)
        {
            await Task.Delay(Look, CancellationToken.None).ConfigureAwait(false);
        }
    }

    private void End(HttpContext context)
    {
        context.Abort();
        _logger.LogInformation("Server Control Interface: ended a file being sent, so that Jellyfin stops without waiting for it");
    }

    // A file sent as it is says that it takes a range; a conversion says "none" (12.4's FileStreamResponseHelpers.cs).
    private static bool CanBeResumed(HttpResponse response) => response.Headers.AcceptRanges == "bytes";
}
