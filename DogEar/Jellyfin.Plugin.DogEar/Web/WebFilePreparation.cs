using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Api;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Web;

/// <summary>
/// Compresses DogEar's scripts and styles in the background as the server starts, so the first device to open Jellyfin
/// after a restart doesn't wait for it (about 0.4 s for audiobooks.js on a cloud machine, longer on a small server).
/// </summary>
public sealed class WebFilePreparation : IHostedService
{
    private readonly IHostApplicationLifetime _lifetime;
    private readonly ILogger<WebFilePreparation> _logger;

    public WebFilePreparation(IHostApplicationLifetime lifetime, ILogger<WebFilePreparation> logger)
    {
        _lifetime = lifetime;
        _logger = logger;
    }

    public Task StartAsync(CancellationToken cancellationToken)
    {
        // Once every hosted service has started and Jellyfin listens. Jellyfin 12.4 then still checks ffmpeg
        // (ApplicationHost.cs line 429) before it answers any request for the scripts (ServerStartupMessageMiddleware.cs
        // line 40; they wait for it in ClientFilesAtStart): time enough. Begun sooner, it held the start up more on a server
        // with one core (about 0.7 s instead of 0.3 s; with four cores, neither does).
        _lifetime.ApplicationStarted.Register(() => _ = Task.Run(Prepare, CancellationToken.None));
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    private void Prepare()
    {
        // No page asks for the files while the player isn't added (switched on later, the first request compresses them),
        // nor asks this copy while another copy of the plugin runs (see the remarks on Plugin).
        if (Plugin.StandsAside || !Plugin.Config.InjectWebClient)
        {
            return;
        }

        ClientController.PrepareFiles(_logger);
    }
}
