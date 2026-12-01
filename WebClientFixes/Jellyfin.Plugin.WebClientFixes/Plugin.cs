using System;
using System.Collections.Generic;
using Jellyfin.Plugin.WebClientFixes.Configuration;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;

namespace Jellyfin.Plugin.WebClientFixes;

/// <summary>
/// Web Client Fixes: works around bugs in Jellyfin's web client (jellyfin-web, which the Android app also runs) until
/// Jellyfin fixes them. Each fix has its own switch, and after each Jellyfin upgrade the fixes Jellyfin no longer needs
/// turn themselves off (Retirement/FixRetirement.cs).
/// </summary>
public class Plugin : BasePlugin<PluginConfiguration>, IHasWebPages
{
    public const string PluginName = "Web Client Fixes";

    public static readonly Guid PluginGuid = Guid.Parse("5c06f9a1-db75-4a1f-9e8a-be7e667c082d");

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

    public override string Description => "Works around bugs in Jellyfin's web client and Android app until Jellyfin fixes them.";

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
}
