using System;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Common.Net;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Common.Updates;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Model.Updates;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ServerControlInterface.Updates;

/// <summary>
/// Looks for updates when the Updates page asks: Jellyfin's plugin repositories, read by Jellyfin itself, and the newest
/// stable Jellyfin on its download server. Nothing runs by itself, and nothing is installed here: the page has Jellyfin do it.
/// </summary>
public sealed class UpdatesService
{
    /// <summary>The longest a look waits: a repository that doesn't answer would otherwise hold the page.</summary>
    public static readonly TimeSpan Wait = TimeSpan.FromSeconds(15);

    /// <summary>
    /// Jellyfin's stable releases, a folder for each. Jellyfin 12.4 has no check for a newer version of itself: its
    /// HasUpdateAvailable is always false (MediaBrowser.Model/System/SystemInfo.cs).
    /// </summary>
    public const string Releases = "https://repo.jellyfin.org/files/server/linux/stable/";

    private const int MaxListing = 1024 * 1024;

    private readonly IInstallationManager _installer;
    private readonly IPluginManager _plugins;
    private readonly IServerConfigurationManager _config;
    private readonly IServerApplicationHost _host;
    private readonly IHttpClientFactory _http;
    private readonly InstallWatch _installs;
    private readonly ILogger<UpdatesService> _logger;

    public UpdatesService(
        IInstallationManager installer,
        IPluginManager plugins,
        IServerConfigurationManager config,
        IServerApplicationHost host,
        IHttpClientFactory http,
        InstallWatch installs,
        ILogger<UpdatesService> logger)
    {
        _installer = installer;
        _plugins = plugins;
        _config = config;
        _host = host;
        _http = http;
        _installs = installs;
        _logger = logger;
    }

    /// <summary>One look. A part that can't be read, or not in time, is said in the report: it never throws.</summary>
    /// <returns>The report.</returns>
    public async Task<UpdatesReport> CheckAsync()
    {
        using var limit = new CancellationTokenSource(Wait);

        var repositories = _config.Configuration.PluginRepositories.Where(r => r.Enabled && !string.IsNullOrEmpty(r.Url)).ToList();
        var reads = Task.WhenAll(repositories.Select(r => ReadAsync(r, limit.Token)));
        var newest = await NewestServerAsync(limit.Token).ConfigureAwait(false);
        var packages = await reads.ConfigureAwait(false);

        // After the repositories, which can take a while: the list as it is now. What is being installed first: Jellyfin
        // lists the new version before it says the install has ended, so one that ends in between is seen installed.
        var installing = _installs.Running();
        var installed = Plugin.Installed(_plugins);
        var lines = installed is null ? null : UpdateRules.Lines(installed, packages.SelectMany(p => p).ToList(), _host.ApplicationVersion);
        lines?.ForEach(l => l.Installing = installing.Contains(l.Id));
        return new UpdatesReport
        {
            CheckedUtc = DateTime.UtcNow,
            ServerVersion = _host.ApplicationVersionString,
            NewestServer = newest,
            Plugins = lines,
            Repositories = repositories.Count,
            Unread = repositories.Where((_, i) => packages[i].Count == 0).Select(r => new RepositoryLine { Name = r.Name ?? string.Empty, Url = r.Url! }).ToList()
        };
    }

    // One repository's plugins, with the versions that need a newer Jellyfin; none when it can't be read. Jellyfin logs
    // most failures itself and gives none; what it lets through (no answer in time, a version it can't parse) is logged here.
    private async Task<IReadOnlyList<PackageInfo>> ReadAsync(RepositoryInfo repository, CancellationToken cancellationToken)
    {
        try
        {
            var packages = await _installer.GetPackages(repository.Name ?? "Unnamed Repo", repository.Url!, false, cancellationToken).ConfigureAwait(false);
            return packages.Where(p => p?.Versions is not null).ToList();
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Couldn't read the plugin repository {Name} ({Url})", repository.Name, repository.Url);
            return Array.Empty<PackageInfo>();
        }
    }

    private async Task<ServerRelease?> NewestServerAsync(CancellationToken cancellationToken)
    {
        try
        {
            using var client = _http.CreateClient(NamedClient.Default);
            client.MaxResponseContentBufferSize = MaxListing;
            var listing = await client.GetStringAsync(new Uri(Releases), cancellationToken).ConfigureAwait(false);
            return UpdateRules.NewestServer(listing, _host.ApplicationVersion);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Couldn't read Jellyfin's newest version from {Url}", Releases);
            return null;
        }
    }
}
