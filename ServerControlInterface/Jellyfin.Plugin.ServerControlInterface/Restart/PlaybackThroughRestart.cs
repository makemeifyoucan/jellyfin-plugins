using System;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.ServerControlInterface.Web;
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
/// Makes a restart short while something plays, and lets the players, and pages opened meanwhile, go on after it.
/// <para>
/// As Jellyfin stops, the host waits for every answer still being sent, for up to 30 s (.NET's HostOptions.ShutdownTimeout,
/// which Jellyfin leaves as it is). Jellyfin closes its web sockets for that reason (12.4's SessionManager.cs:2275), but not
/// a film sent as it is, which its player reads only as fast as it plays. So those are ended here, when the player can ask
/// for the rest. Everything else (a conversion sent as one file, an upload, a deletion) keeps the host's wait. While
/// one of them does, the files are sent on too: Jellyfin isn't back before it ends, and takes no new request meanwhile.
/// </para>
/// <para>
/// While Jellyfin starts, it refuses every request with 503 (12.4's ServerStartupMessageMiddleware.cs:46), about 3 s of a
/// restart. A browser's player gives its film up at that answer, though it asks again after a lost connection. So a
/// player's requests wait here until Jellyfin is ready.
/// </para>
/// <para>
/// So do those for the page script. Jellyfin sends jellyfin-web's own files as soon as it listens (12.4's Startup.cs:214),
/// so a page can be opened just then. It got no script, which a browser asks for only once, and a fast device found the
/// server unavailable. The script is deferred and comes before jellyfin-web's own
/// (<see cref="ScriptInjectionStartupFilter.Inject"/>): the whole page waits with it, showing Jellyfin's logo.
/// </para>
/// </summary>
public sealed class PlaybackThroughRestart : IStartupFilter
{
    private static readonly TimeSpan Look = TimeSpan.FromMilliseconds(100);

    private readonly IServerApplicationHost _host;
    private readonly IServerConfigurationManager _config;
    private readonly IHostApplicationLifetime _lifetime;
    private readonly ILogger<PlaybackThroughRestart> _logger;
    private readonly CancellationTokenSource _filesEnd = new(); // Jellyfin stops, and the files are all that holds it up
    private int _holding = 1; // Jellyfin itself until it stops, and every request under way but the files being sent

    public PlaybackThroughRestart(IServerApplicationHost host, IServerConfigurationManager config, IHostApplicationLifetime lifetime, ILogger<PlaybackThroughRestart> logger)
    {
        _host = host;
        _config = config;
        _lifetime = lifetime;
        _logger = logger;
        _lifetime.ApplicationStopping.Register(LetGo);
    }

    /// <summary>Gets or sets how long a request waits for Jellyfin to be ready: then Jellyfin answers it as it would. Set by tests alone.</summary>
    public TimeSpan ReadyWait { get; set; } = TimeSpan.FromSeconds(30);

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next)
    {
        return app =>
        {
            var baseUrl = _config.GetNetworkConfiguration().BaseUrl; // as Jellyfin takes it, once, as it starts (MaintenanceStartupFilter)
            app.Use((context, rest) => Plugin.StandsAside ? rest(context) : PassAsync(context, rest, baseUrl)); // see the remarks on Plugin
            next(app);
        };
    }

    private async Task PassAsync(HttpContext context, RequestDelegate rest, string baseUrl)
    {
        var players = PlaybackRequests.Has(context.Request, baseUrl);
        CancellationTokenRegistration end = default;
        var holds = true;
        Interlocked.Increment(ref _holding);
        try
        {
            if (!_host.CoreStartupHasCompleted && (players || ScriptInjectionStartupFilter.IsScript(context.Request, baseUrl)))
            {
                await ReadyAsync(context.RequestAborted).ConfigureAwait(false);
            }

            if (players)
            {
                // Told apart as the answer begins, when its headers are final. Once the files are ended, Register ends it there
                // and then. An answer without a body (a HEAD's, a 416) begins only after `rest`: there is nothing to end then.
                context.Response.OnStarting(() =>
                {
                    if (holds && CanBeResumed(context.Response))
                    {
                        end = _filesEnd.Token.Register(() => End(context));
                        holds = false;
                        LetGo();
                    }

                    return Task.CompletedTask;
                });
            }

            await rest(context).ConfigureAwait(false);
        }
        finally
        {
            // Waits for an End under way: the context is another request's after this.
            await end.DisposeAsync().ConfigureAwait(false);
            if (holds)
            {
                holds = false;
                LetGo();
            }
        }
    }

    // Ends too when the device has gone or Jellyfin stops again: Jellyfin then answers as it would.
    private async Task ReadyAsync(CancellationToken gone)
    {
        using var enough = CancellationTokenSource.CreateLinkedTokenSource(gone, _lifetime.ApplicationStopping);
        enough.CancelAfter(ReadyWait);
        while (!_host.CoreStartupHasCompleted && !enough.IsCancellationRequested)
        {
            await Task.Delay(Look, CancellationToken.None).ConfigureAwait(false);
        }
    }

    // The last one to let go ends the files.
    private void LetGo()
    {
        if (Interlocked.Decrement(ref _holding) == 0)
        {
            _filesEnd.Cancel();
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
