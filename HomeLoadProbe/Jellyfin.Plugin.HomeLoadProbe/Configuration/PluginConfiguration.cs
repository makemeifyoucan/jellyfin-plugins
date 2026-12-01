using MediaBrowser.Model.Plugins;

namespace Jellyfin.Plugin.HomeLoadProbe.Configuration;

public class PluginConfiguration : BasePluginConfiguration
{
    /// <summary>Gets or sets a value indicating whether devices measure their home screen loads. Off: nothing is added to the page.</summary>
    public bool Enabled { get; set; }

    /// <summary>Gets or sets a value indicating whether the device shows the result for a few seconds after each measured load.</summary>
    public bool ShowResultOnDevice { get; set; } = true;

    /// <summary>Gets or sets how many measurements are kept (oldest dropped first).</summary>
    public int MaxSamples { get; set; } = 1000;
}
