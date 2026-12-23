using System.Collections.Generic;

namespace Jellyfin.Plugin.ServerControlInterface.Backups;

/// <summary>The server as it is, as far as what can be put back depends on it.</summary>
/// <param name="ServerVersion">The Jellyfin that runs.</param>
/// <param name="Plugins">The plugins installed; one that doesn't run has no <see cref="SettingsBackupPlugin.File"/>.</param>
/// <param name="Libraries">The libraries' folders, by name.</param>
/// <param name="Files">The settings files that can be read, by their paths in a copy.</param>
public sealed record SettingsNow(string ServerVersion, List<SettingsBackupPlugin> Plugins, HashSet<string> Libraries, Dictionary<string, byte[]> Files)
{
    /// <summary>Gets the ffmpeg chosen in the settings Jellyfin runs with (none: it found its own).</summary>
    public string? Ffmpeg { get; init; }
}
