using System;
using System.Collections.Generic;
using Jellyfin.Plugin.HomeLoadProbe.Configuration;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;

namespace Jellyfin.Plugin.HomeLoadProbe;

/// <summary>
/// Home Load Probe: while switched on, every device that opens the web client (browsers and the Android app, which
/// loads the same page) times how long its home screen takes to load and reports it here. Separate from the plugins it
/// measures, so it keeps measuring with them switched off.
/// </summary>
public class Plugin : BasePlugin<PluginConfiguration>, IHasWebPages
{
    public const string PluginName = "Home Load Probe";

    public static readonly Guid PluginGuid = Guid.Parse("32e8a48d-49a8-4202-bf80-2a6b94545b6a");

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

    public override string Description => "Times how long the home screen takes to load on each device, with and without other plugins.";

    public IEnumerable<PluginPageInfo> GetPages()
    {
        return new[]
        {
            new PluginPageInfo
            {
                Name = PluginName,
                DisplayName = "Home Load Probe",
                EmbeddedResourcePath = GetType().Namespace + ".Configuration.configPage.html",
                EnableInMainMenu = true,
                MenuSection = "server",
                MenuIcon = "speed"
            }
        };
    }
}
