using System;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.WebClientFixes.Api;
using MediaBrowser.Controller;
using MediaBrowser.Model.Plugins;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes.Retirement;

/// <summary>
/// Tells retirement the Jellyfin version at start-up and when the settings change, and ends checks on time; on shutdown,
/// writes the Stepped in counts that haven't been saved yet. In a copy of the plugin that stands aside, does nothing.
/// </summary>
public sealed class RetirementService : IHostedService, IDisposable
{
    private static readonly TimeSpan Every = TimeSpan.FromHours(1);

    private readonly FixRetirement _retirement;
    private readonly FixLog _log;
    private readonly IServerApplicationHost _host;
    private readonly ILogger<RetirementService> _logger;

    // Telling retirement the settings takes turns, so the last one goes by the newest.
    private readonly object _settling = new();
    private Timer? _timer;
    private Plugin? _plugin;

    public RetirementService(FixRetirement retirement, FixLog log, IServerApplicationHost host, ILogger<RetirementService> logger)
    {
        _retirement = retirement;
        _log = log;
        _host = host;
        _logger = logger;
    }

    public Task StartAsync(CancellationToken cancellationToken)
    {
        if (Plugin.StandsAside)
        {
            // Another copy of the plugin runs (see the remarks on Plugin): it keeps the files, this one touches nothing.
            return Task.CompletedTask;
        }

        _plugin = Plugin.Instance;
        if (_plugin is not null)
        {
            _plugin.ConfigurationChanged += OnConfigurationChanged;
        }

        Start();
        _timer = new Timer(_ => Expire(), null, Every, Every);
        _ = Task.Run(PrepareScript);
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        _timer?.Change(Timeout.Infinite, Timeout.Infinite);
        try
        {
            _log.Flush();
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not save the Stepped in counts");
        }
        if (_plugin is not null)
        {
            _plugin.ConfigurationChanged -= OnConfigurationChanged;
            _plugin = null;
        }

        return Task.CompletedTask;
    }

    public void Dispose()
    {
        _timer?.Dispose();
    }

    // By the settings in force, not the event's: two changes at once can tell of theirs in either order.
    private void OnConfigurationChanged(object? sender, BasePluginConfiguration configuration) => Settle();

    private void Start() => Try(() =>
    {
        // While their file can't be read, Plugin.Config gives the defaults, which would turn on what the user turned off.
        // Asked first: the settings then got are at least that new.
        var read = Plugin.SettingsRead;
        var config = Plugin.Config;
        _retirement.OnStartup(_host.ApplicationVersion, read ? config : null);
    });

    private void Settle() => Try(() =>
    {
        if (Plugin.SettingsRead)
        {
            _retirement.SwitchesChanged(Plugin.Config);
        }
    });

    private void Try(Action tell)
    {
        try
        {
            lock (_settling)
            {
                tell();
            }
        }
        catch (Exception ex)
        {
            // Retirement is a convenience: every fix then simply runs as its switch says.
            _logger.LogError(ex, "Web Client Fixes: could not check the fixes against the Jellyfin version and the settings");
        }
    }

    private void PrepareScript()
    {
        try
        {
            FixesController.PrepareScript();
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not prepare the device script");
        }
    }

    private void Expire()
    {
        Settle(); // settings whose write failed are in force, and nothing told of them
        try
        {
            _retirement.Expire();
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not end checks that ran out");
        }
    }
}
