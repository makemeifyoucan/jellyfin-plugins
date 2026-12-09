using MediaBrowser.Model.Plugins;

namespace Jellyfin.Plugin.ServerControlInterface.Configuration;

public class PluginConfiguration : BasePluginConfiguration
{
    /// <summary>Gets or sets a value indicating whether the dashboard's Restart button opens the plugin's dialog instead of Jellyfin's.</summary>
    public bool ReplaceRestartButton { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether administrators' pages follow a restart in a corner card.</summary>
    public bool ShowRestartCard { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the page reloads itself once the server is back.</summary>
    public bool ReloadWhenBack { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the server checks its health every few minutes and administrators' dashboard pages say when a check turns bad.</summary>
    public bool HealthAlerts { get; set; } = true;

    /// <summary>Gets or sets the minutes the dialog offers for a restart that warns viewers first.</summary>
    public int CountdownMinutes { get; set; } = 5;

    /// <summary>Gets or sets the message shown on viewers' screens before a restart (after the time left).</summary>
    public string ViewerMessage { get; set; } = "Jellyfin is restarting for maintenance and will be back in a minute or two.";
}
