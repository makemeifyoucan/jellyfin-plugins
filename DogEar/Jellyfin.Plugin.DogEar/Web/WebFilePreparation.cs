using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Api;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Web;

/// <summary>
/// Compresses DogEar's scripts and styles as the server starts, so the first device to open Jellyfin after a restart
/// doesn't wait for it (about 0.4 s for audiobooks.js on a cloud machine, longer on a small server). In the background,
/// and only once every hosted service has started and Jellyfin listens: Jellyfin 12.4 then still checks ffmpeg
/// (ApplicationHost.cs line 429) before it answers any request for these files (ServerStartupMessageMiddleware.cs line
/// 40), which is time enough. With one core to share, the start still ends about 0.3 s later (measured; begun before
/// Jellyfin listens, 0.7 s), less than the first page then gains; with four, no later.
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

        foreach (var failure in ClientController.PrepareFiles())
        {
            _logger.LogWarning(failure, "DogEar: could not compress one of its web files at start-up; it is tried again when a device asks for it");
        }
    }
}
