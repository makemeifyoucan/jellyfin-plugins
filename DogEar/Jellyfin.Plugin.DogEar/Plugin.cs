using System;
using System.Collections.Generic;
using System.IO;
using Jellyfin.Plugin.DogEar.Configuration;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;

namespace Jellyfin.Plugin.DogEar;

/// <summary>
/// DogEar: audiobooks for Jellyfin. Called Audiobooks until 1.8.2.0; renamed for its public release (0.5.0.0), with
/// the same id, so Jellyfin sees one plugin and its routes, data and settings carry over.
/// </summary>
public class Plugin : BasePlugin<PluginConfiguration>, IHasWebPages
{
    public const string PluginName = "DogEar";

    public static readonly Guid PluginGuid = Guid.Parse("ef06ba72-e80c-4f01-b8f2-1394c9d9b014");

    /// <summary>2: card and text size default to Jellyfin's own (1.7, when the screens took on Jellyfin's look).</summary>
    public const int CurrentSettingsVersion = 2;

    public Plugin(IApplicationPaths applicationPaths, IXmlSerializer xmlSerializer)
        : base(applicationPaths, xmlSerializer)
    {
        Instance = this;
        TakeOverOldSettings(applicationPaths);
        UpgradeSettings();
    }

    // The settings file is named after the assembly: Jellyfin.Plugin.Audiobooks.xml before the rename. Copied once, before
    // the settings are first read; the old file stays (Audiobooks 1.8 still reads it if it's put back).
    private void TakeOverOldSettings(IApplicationPaths paths)
    {
        try
        {
            var old = Path.Combine(paths.PluginConfigurationsPath, "Jellyfin.Plugin.Audiobooks.xml");
            if (!File.Exists(ConfigurationFilePath) && File.Exists(old))
            {
                File.Copy(old, ConfigurationFilePath);
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Start with the defaults; the user can set them again.
        }
    }

    // Saved settings from before a version keep the user's own choices; only the old defaults move to the new ones.
    private void UpgradeSettings()
    {
        var c = Configuration;
        if (c.SettingsVersion >= CurrentSettingsVersion)
        {
            return;
        }

        if (c.SettingsVersion < 2)
        {
            // "medium" cards and "large" text were the defaults; the screens now look like Jellyfin's at its sizes.
            if (string.Equals(c.CardSize, "medium", StringComparison.OrdinalIgnoreCase) || string.Equals(c.CardSize, "small", StringComparison.OrdinalIgnoreCase))
            {
                c.CardSize = "jellyfin";
            }

            if (string.Equals(c.TextSize, "large", StringComparison.OrdinalIgnoreCase) || string.Equals(c.TextSize, "normal", StringComparison.OrdinalIgnoreCase))
            {
                c.TextSize = "jellyfin";
            }
        }

        c.SettingsVersion = CurrentSettingsVersion;
        SaveConfiguration();
    }

    public static Plugin? Instance { get; private set; }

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
