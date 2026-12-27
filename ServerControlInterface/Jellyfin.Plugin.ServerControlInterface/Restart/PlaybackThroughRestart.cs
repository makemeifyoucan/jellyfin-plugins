using System;
using System.Collections.Generic;
using System.Linq;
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
public sealed class PlaybackThroughRestart : IStartupFilter, IHostedService, IDisposable
{
    private static readonly TimeSpan Look = TimeSpan.FromMilliseconds(100);
    private static readonly TimeSpan Sweep = TimeSpan.FromMilliseconds(250);

    private readonly IServerApplicationHost _host;
    private readonly IServerConfigurationManager _config;
    private readonly IHostApplicationLifetime _lifetime;
    private readonly ILogger<PlaybackThroughRestart> _logger;
    private readonly HashSet<HttpContext> _sending = new(); // its own lock: a context in it is still its request's
    private Timer? _timer;
    private string? _baseUrl; // as Jellyfin takes it, once, as it starts (MaintenanceStartupFilter)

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
            _baseUrl = _config.GetNetworkConfiguration().BaseUrl;
            app.Use((context, rest) =>
            {
                var kind = PlaybackRequests.Of(context.Request, _baseUrl);
                return kind == PlaybackRequest.None || Plugin.StandsAside ? rest(context) : PassAsync(context, rest, kind); // see the remarks on Plugin
            });
            next(app);
        };
    }

    public Task StartAsync(CancellationToken cancellationToken)
    {
        // Again and again until the host has stopped waiting: a file being opened as the stop begins is sent only after it.
        _lifetime.ApplicationStopping.Register(() => _timer = new Timer(_ => EndFiles(), null, TimeSpan.Zero, Sweep));
        return Task.CompletedTask;
    }

    // After the host's wait: plugins' services are registered before Kestrel's, so they stop after it.
    public Task StopAsync(CancellationToken cancellationToken)
    {
        Timers.Stop(_timer);
        return Task.CompletedTask;
    }

    public void Dispose() => _timer?.Dispose();

    private async Task PassAsync(HttpContext context, RequestDelegate rest, PlaybackRequest kind)
    {
        if (kind != PlaybackRequest.Download && !_host.CoreStartupHasCompleted)
        {
            await ReadyAsync(context.RequestAborted).ConfigureAwait(false);
        }

        if (kind == PlaybackRequest.Info)
        {
            await rest(context).ConfigureAwait(false);
            return;
        }

        lock (_sending)
        {
            _sending.Add(context);
        }

        try
        {
            await rest(context).ConfigureAwait(false);
        }
        finally
        {
            lock (_sending)
            {
                _sending.Remove(context);
            }
        }
    }

    // Ends too when the player has gone or Jellyfin stops again: Jellyfin then answers as it would.
    private async Task ReadyAsync(CancellationToken gone)
    {
        var until = Environment.TickCount64 + (long)ReadyWait.TotalMilliseconds;
        while (!_host.CoreStartupHasCompleted && Environment.TickCount64 < until && !gone.IsCancellationRequested && !_lifetime.ApplicationStopping.IsCancellationRequested)
        {
            await Task.Delay(Look, CancellationToken.None).ConfigureAwait(false);
        }
    }

    private void EndFiles()
    {
        try
        {
            var ended = 0;
            lock (_sending)
            {
                // A copy: ending one can take it off the list at once, on this thread.
                foreach (var context in _sending.ToArray())
                {
                    if (CanBeResumed(context.Response) && !context.RequestAborted.IsCancellationRequested)
                    {
                        context.Abort();
                        ended++;
                    }
                }
            }

            if (ended > 0)
            {
                _logger.LogInformation("Server Control Interface: ended {Count} file(s) being sent, so that Jellyfin stops without waiting for them", ended);
            }
        }
        catch (Exception ex)
        {
            // The host then waits as it would without the plugin.
            _logger.LogError(ex, "Server Control Interface: couldn't end the files being sent");
        }
    }

    // A file sent as it is says that it takes a range; a conversion says "none" (12.4's FileStreamResponseHelpers.cs).
    // Once an answer has begun, its headers no longer change, so another thread can read them.
    private static bool CanBeResumed(HttpResponse response) => response.HasStarted && response.Headers.AcceptRanges == "bytes";
}
