using System;
using System.Collections.Generic;
using Jellyfin.Plugin.ServerControlInterface.Configuration;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;

namespace Jellyfin.Plugin.ServerControlInterface;

/// <summary>
/// Server Control Interface: admin control of the server from the dashboard. Its first part replaces the dashboard's
/// Restart button with a dialog (now, when nobody is watching, after warning viewers, at a set time) and follows every
/// restart in a corner card until the server is back.
/// </summary>
public class Plugin : BasePlugin<PluginConfiguration>, IHasWebPages
{
    public const string PluginName = "Server Control Interface";

    public static readonly Guid PluginGuid = Guid.Parse("cbf53e64-2d62-4883-9b0c-d1e8e0991e94");

    private static readonly PluginConfiguration Defaults = new();

    public Plugin(IApplicationPaths applicationPaths, IXmlSerializer xmlSerializer)
        : base(applicationPaths, xmlSerializer)
    {
        Instance = this;
    }

    public static Plugin? Instance { get; private set; }

    /// <summary>Gets the configuration, or the defaults before the plugin is constructed (tests).</summary>
    public static PluginConfiguration Config => Instance?.Configuration ?? Defaults;

    public override string Name => PluginName;

    public override Guid Id => PluginGuid;

    public override string Description => "Restart Jellyfin when it suits you, and know when it's back.";

    public IEnumerable<PluginPageInfo> GetPages()
    {
        return new[]
        {
            new PluginPageInfo
            {
                Name = PluginName,
                DisplayName = PluginName,
                EmbeddedResourcePath = GetType().Namespace + ".Configuration.configPage.html",
                EnableInMainMenu = true,
                MenuSection = "server",
                MenuIcon = "settings_power"
            },
            new PluginPageInfo
            {
                Name = "ServerControlSessions",
                DisplayName = "Sessions",
                EmbeddedResourcePath = GetType().Namespace + ".Configuration.sessionsPage.html",
                EnableInMainMenu = true,
                MenuSection = "server",
                MenuIcon = "cast_connected"
            },
            new PluginPageInfo
            {
                Name = "ServerControlHealth",
                DisplayName = "Server health",
                EmbeddedResourcePath = GetType().Namespace + ".Configuration.healthPage.html",
                EnableInMainMenu = true,
                MenuSection = "server",
                MenuIcon = "monitor_heart"
            },
            new PluginPageInfo
            {
                Name = "ServerControlLog",
                DisplayName = "Server log",
                EmbeddedResourcePath = GetType().Namespace + ".Configuration.logPage.html",
                EnableInMainMenu = true,
                MenuSection = "server",
                MenuIcon = "receipt_long"
            }
        };
    }
}
