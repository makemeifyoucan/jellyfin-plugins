using System;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Configuration;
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
    private Timer? _timer;
    private Plugin? _plugin;
    private bool _standsAside;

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
            _standsAside = true;
            return Task.CompletedTask;
        }

        try
        {
            _retirement.OnStartup(_host.ApplicationVersion, Plugin.Config);
        }
        catch (Exception ex)
        {
            // Retirement is a convenience: every fix then simply runs as its switch says.
            _logger.LogError(ex, "Web Client Fixes: could not check the fixes against the Jellyfin version");
        }

        _plugin = Plugin.Instance;
        if (_plugin is not null)
        {
            _plugin.ConfigurationChanged += OnConfigurationChanged;
        }

        _timer = new Timer(_ => Expire(), null, Every, Every);
        _ = Task.Run(PrepareScript);
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        if (_standsAside)
        {
            return Task.CompletedTask;
        }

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

    private void OnConfigurationChanged(object? sender, BasePluginConfiguration configuration)
    {
        try
        {
            _retirement.SwitchesChanged(configuration as PluginConfiguration ?? Plugin.Config);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not note the new settings");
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
