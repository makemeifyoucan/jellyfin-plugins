using System;
using System.Collections.Generic;
using System.IO;
using System.Threading;
using System.Xml.Serialization;
using Jellyfin.Plugin.WebClientFixes.Configuration;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes;

/// <summary>
/// Web Client Fixes: works around bugs in Jellyfin's web client (jellyfin-web, which the Android app also runs) until
/// Jellyfin fixes them. Each fix has its own switch, and after each Jellyfin upgrade the fixes Jellyfin no longer needs
/// turn themselves off (Retirement/FixRetirement.cs).
/// </summary>
/// <remarks>
/// Two copies of the plugin can run in one server. Jellyfin 12.4 loads plugins only as it starts (its Restart in the
/// dashboard starts it again in the same process); an install while it runs waits for that. Installing an older version
/// over a newer one, though, loads both at the next start: Jellyfin marks the newer one superseded, keeps both folders
/// because of that, and then marks it active again since nothing newer is installed. Both copies' services, middleware
/// and controllers are then in the one server. The copy Jellyfin's plugin manager gives for <see cref="PluginGuid"/>
/// (the settings page and its API use it) is the one that acts; the other stands aside (<see cref="StandsAside"/>):
/// it passes every request on untouched, its services do nothing, and it never asks Jellyfin for its settings, which
/// Jellyfin would read with the first copy's serializer (it keeps one per type name) and, failing, write over the
/// settings file with nothing. The plugin manager gives the first copy loaded, the older one, so the newer copy, the one
/// that ran before the older version was installed, is the one that stands aside: from this version on, installing an
/// older one over it is safe.
/// </remarks>
public class Plugin : BasePlugin<PluginConfiguration>, IHasWebPages
{
    public const string PluginName = "Web Client Fixes";

    public static readonly Guid PluginGuid = Guid.Parse("5c06f9a1-db75-4a1f-9e8a-be7e667c082d");

    private static readonly PluginConfiguration Defaults = new();

    // What a copy that stands aside reads: every switch off, so nothing it might still look at acts.
    private static readonly PluginConfiguration Off = PluginConfiguration.AllOff();

    private readonly IPluginManager? _plugins;
    private readonly ILogger? _logger;

    // 0 not known yet, 1 the copy Jellyfin runs, 2 another copy runs: known once, for as long as this server runs.
    private int _copy;

    // The settings as this copy read them itself, after Jellyfin couldn't; dropped when they are saved.
    private PluginConfiguration? _fallback;
    private int _loadFailed;

    public Plugin(IApplicationPaths applicationPaths, IXmlSerializer xmlSerializer, IPluginManager pluginManager, ILogger<Plugin> logger)
        : base(applicationPaths, xmlSerializer)
    {
        _plugins = pluginManager;
        _logger = logger;
        Instance = this;
        ConfigurationChanged += (_, _) => _fallback = null; // saved: Jellyfin has them again
    }

    public static Plugin? Instance { get; private set; }

    /// <summary>
    /// Gets the configuration: this copy's settings; every switch off in a copy that stands aside; the defaults before
    /// the plugin is constructed (tests). Never throws: settings Jellyfin can't read are read here once, else the defaults.
    /// </summary>
    public static PluginConfiguration Config => Instance?.Settings ?? Defaults;

    /// <summary>Gets a value indicating whether this copy of the plugin stands aside for another that Jellyfin runs (see the remarks on <see cref="Plugin"/>).</summary>
    public static bool StandsAside => Instance is { } plugin && !plugin.IsCurrent;

    public override string Name => PluginName;

    public override Guid Id => PluginGuid;

    public override string Description => "Works around bugs in Jellyfin's web client and Android app until Jellyfin fixes them.";

    /// <summary>
    /// Gets a value indicating whether this is the copy of the plugin that Jellyfin's plugin manager gives for its id.
    /// Worked out at the first look once Jellyfin has created the plugins, then kept: a request costs one field read.
    /// </summary>
    public bool IsCurrent
    {
        get
        {
            var known = Volatile.Read(ref _copy);
            if (known != 0)
            {
                return known == 1;
            }

            var current = IsCurrentCopy(_plugins, this);
            if (current is null)
            {
                return true; // can't tell yet: act, as a plugin alone does
            }

            if (Interlocked.CompareExchange(ref _copy, current.Value ? 1 : 2, 0) == 0 && !current.Value)
            {
                _logger?.LogWarning(
                    "Web Client Fixes {Version} stands aside: Jellyfin runs Web Client Fixes {Running} as well, as it does after an older version is installed over a newer one. That copy does the work and this one passes everything on. Jellyfin keeps loading both until one is removed: to run one copy, uninstall the other in the dashboard's Plugins, or install the newer version again, then restart Jellyfin",
                    Version,
                    RunningVersion(_plugins));
            }

            return current.Value;
        }
    }

    /// <summary>
    /// Whether <paramref name="self"/> is the plugin instance Jellyfin's plugin manager gives for <see cref="PluginGuid"/>
    /// (the first loaded copy, as Jellyfin's own settings API finds it); null when it can't tell: no plugin manager, no
    /// loaded copy, or its list changing as it is read (an install). Pure, for tests.
    /// </summary>
    public static bool? IsCurrentCopy(IPluginManager? plugins, IPlugin self)
    {
        try
        {
            return plugins?.GetPlugin(PluginGuid)?.Instance is { } running ? ReferenceEquals(running, self) : null;
        }
        catch (Exception)
        {
            return null; // read again at the next look
        }
    }

    public IEnumerable<PluginPageInfo> GetPages()
    {
        return new[]
        {
            new PluginPageInfo
            {
                Name = PluginName,
                DisplayName = "Web Client Fixes",
                EmbeddedResourcePath = GetType().Namespace + ".Configuration.configPage.html",
                EnableInMainMenu = true,
                MenuSection = "server",
                MenuIcon = "build"
            }
        };
    }

    private static string? RunningVersion(IPluginManager? plugins)
    {
        try
        {
            return plugins?.GetPlugin(PluginGuid)?.Version.ToString();
        }
        catch (Exception)
        {
            return null;
        }
    }

    // Config's settings. A copy that stands aside never asks Jellyfin for them (see the remarks on Plugin).
    private PluginConfiguration Settings
    {
        get
        {
            if (!IsCurrent)
            {
                return Off;
            }

            if (_fallback is { } fallback)
            {
                return fallback;
            }

            try
            {
                return Configuration;
            }
            catch (Exception ex)
            {
                // Jellyfin couldn't read them (with two copies loaded: another copy's settings type), and asking again would
                // fail again on every request, writing the file each time: read here once, until the settings are saved.
                var read = ReadSettingsFile();
                fallback = read ?? new PluginConfiguration();
                _fallback = fallback;
                if (Interlocked.Exchange(ref _loadFailed, 1) == 0)
                {
                    _logger?.LogError(ex, "Web Client Fixes: Jellyfin couldn't read the settings; using {What} until they are saved", read is null ? "the defaults" : "the settings file as the plugin reads it");
                }

                return fallback;
            }
        }
    }

    // The settings file read with this copy's own serializer; null if it can't be read.
    private PluginConfiguration? ReadSettingsFile()
    {
        try
        {
            using var stream = File.OpenRead(ConfigurationFilePath);
            return new XmlSerializer(typeof(PluginConfiguration)).Deserialize(stream) as PluginConfiguration;
        }
        catch (Exception)
        {
            return null;
        }
    }
}
