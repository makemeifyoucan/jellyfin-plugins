using System;
using System.Collections.Generic;
using Jellyfin.Plugin.DogEar.Configuration;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;

namespace Jellyfin.Plugin.DogEar;

/// <summary>
/// DogEar: audiobooks for Jellyfin. Called Audiobooks until 1.8.2.0; renamed for its public release (0.5.0.0), with
/// the same id. Its routes (/Audiobooks) and data folder (plugins/configurations/Audiobooks) keep the old name.
/// </summary>
public class Plugin : BasePlugin<PluginConfiguration>, IHasWebPages
{
    public const string PluginName = "DogEar";

    public static readonly Guid PluginGuid = Guid.Parse("ef06ba72-e80c-4f01-b8f2-1394c9d9b014");

    public Plugin(IApplicationPaths applicationPaths, IXmlSerializer xmlSerializer)
        : base(applicationPaths, xmlSerializer)
    {
        Instance = this;
    }

    public static Plugin? Instance { get; private set; }

    /// <summary>The plugin's assembly version (null if it has none), read once.</summary>
    public static readonly string? AssemblyVersion = typeof(Plugin).Assembly.GetName().Version?.ToString();

    /// <summary>
    /// Raised just before Jellyfin removes the plugin, so its services can undo what they changed outside the plugin's
    /// own files (the audiobook libraries in every user's "exclude from latest" list).
    /// </summary>
    public static event EventHandler? Uninstalling;

    public override string Name => PluginName;

    public override Guid Id => PluginGuid;

    public override string Description => "Book-level resume, chapter navigation, a dedicated player and key-free metadata for audiobooks.";

    // Without a loaded plugin (tests, early startup) everyone shares one default configuration instead of a new one per read.
    private static readonly PluginConfiguration Defaults = new();

    /// <summary>Gets the configuration, falling back to defaults before the plugin is constructed (e.g. in tests).</summary>
    public static PluginConfiguration Config => Instance?.Configuration ?? Defaults;

    public override void OnUninstalling()
    {
        Uninstalling?.Invoke(this, EventArgs.Empty);
        base.OnUninstalling();
    }

    public IEnumerable<PluginPageInfo> GetPages()
    {
        // EnableInMainMenu puts the settings page in the Dashboard's side panel.
        return new[]
        {
            new PluginPageInfo
            {
                Name = PluginName,
                DisplayName = "DogEar",
                EmbeddedResourcePath = GetType().Namespace + ".Configuration.configPage.html",
                EnableInMainMenu = true,
                MenuSection = "server",
                MenuIcon = "headphones"
            }
        };
    }
}
