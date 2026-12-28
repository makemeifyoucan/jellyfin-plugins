using System;
using System.Collections.Generic;
using Jellyfin.Plugin.ServerControlInterface.Restart;

namespace Jellyfin.Plugin.ServerControlInterface.Updates;

/// <summary>What the Updates page shows: Jellyfin's own version, and each installed plugin's.</summary>
public sealed class UpdatesReport
{
    public DateTime CheckedUtc { get; set; }

    /// <summary>Gets or sets the start the server runs (<see cref="RestartService.BootId"/>), for the page's Restart….</summary>
    public string BootId { get; set; } = string.Empty;

    public string ServerVersion { get; set; } = string.Empty;

    /// <summary>Gets or sets the newest stable Jellyfin, or null when it couldn't be read.</summary>
    public ServerRelease? NewestServer { get; set; }

    /// <summary>Gets or sets the installed plugins, by name; null while Jellyfin's list kept changing as it was read.</summary>
    public List<PluginUpdateLine>? Plugins { get; set; }

    /// <summary>Gets or sets how many repositories are turned on.</summary>
    public int Repositories { get; set; }

    /// <summary>Gets or sets the repositories that gave nothing: they couldn't be read, or list no plugin.</summary>
    public List<RepositoryLine> Unread { get; set; } = new();
}

/// <summary>A stable release of Jellyfin.</summary>
public sealed class ServerRelease
{
    /// <summary>Gets or sets its version, as Jellyfin names it: 12.4.</summary>
    public string Version { get; set; } = string.Empty;

    public DateTime? ReleasedUtc { get; set; }

    public string NotesUrl { get; set; } = string.Empty;

    /// <summary>Gets or sets a value indicating whether it is newer than the one that runs.</summary>
    public bool Newer { get; set; }

    /// <summary>Gets or sets a value indicating whether it is newer by its first number (12 to 13): plugins may need new versions.</summary>
    public bool Major { get; set; }
}

public sealed class RepositoryLine
{
    public string Name { get; set; } = string.Empty;

    public string Url { get; set; } = string.Empty;
}

/// <summary>One installed plugin, and what the repositories have for it.</summary>
public sealed class PluginUpdateLine
{
    public Guid Id { get; set; }

    public string Name { get; set; } = string.Empty;

    /// <summary>Gets or sets the version installed: after an update, the one the next restart loads.</summary>
    public string Version { get; set; } = string.Empty;

    /// <summary>Gets or sets the version that runs now, or null when none does.</summary>
    public string? Running { get; set; }

    /// <summary>Gets or sets newer versions installed too: turned off (Disabled), Malfunctioned, NotSupported, or replaced by this one (Superseded); the newest first.</summary>
    public List<PluginLine> Beside { get; set; } = new();

    /// <summary>Gets or sets the newest version not offered because a newer one is installed (Beside), or null.</summary>
    public string? Held { get; set; }

    /// <summary>
    /// Gets or sets the newest version not offered because Jellyfin can't install it (then BlockedBy), or null: its
    /// installer reads the needed Jellyfin of every version a plugin's repositories list, and fails on one it can't read
    /// (12.4's InstallationManager.cs:269-282).
    /// </summary>
    public string? Blocked { get; set; }

    /// <summary>Gets or sets the version whose needed Jellyfin can't be read, or null.</summary>
    public string? BlockedBy { get; set; }

    /// <summary>Gets or sets a value indicating whether it is turned off: an update turns it on again.</summary>
    public bool Disabled { get; set; }

    /// <summary>Gets or sets a value indicating whether a restart is needed to load, unload or remove it.</summary>
    public bool Waiting { get; set; }

    public bool Removed { get; set; }

    /// <summary>Gets or sets a value indicating whether Jellyfin is installing a version of it now.</summary>
    public bool Installing { get; set; }

    /// <summary>Gets or sets a value indicating whether Jellyfin's Update Plugins task updates it: allowed to, listed in a repository, and the task not failing on a version it can't read.</summary>
    public bool AutoUpdate { get; set; }

    /// <summary>Gets or sets a value indicating whether any repository that answered lists it.</summary>
    public bool Listed { get; set; }

    /// <summary>Gets or sets the newest version this Jellyfin can run, when it is newer than the one installed.</summary>
    public PluginVersionLine? Update { get; set; }

    /// <summary>Gets or sets a version newer than those that needs a newer Jellyfin, or null.</summary>
    public PluginVersionLine? NeedsServer { get; set; }

    /// <summary>Gets or sets what each version up to the update changed, the newest first.</summary>
    public List<VersionNotes> Notes { get; set; } = new();
}

/// <summary>A version of a plugin, as a repository lists it.</summary>
public sealed class PluginVersionLine
{
    public string Version { get; set; } = string.Empty;

    /// <summary>Gets or sets the plugin's name in the repository, which may not be the installed one's.</summary>
    public string Package { get; set; } = string.Empty;

    public DateTime? ReleasedUtc { get; set; }

    /// <summary>Gets or sets the oldest Jellyfin it runs on.</summary>
    public string? Needs { get; set; }

    /// <summary>
    /// Gets or sets the repositories that list it, for an update. Jellyfin chooses among them as it installs: its installer
    /// takes the repository asked for as one the plugin must be in, not as the one to install from (12.4's
    /// Jellyfin.Api/Controllers/PackageController.cs:119-131).
    /// </summary>
    public List<RepositoryLine> Repositories { get; set; } = new();
}

/// <summary>What one version changed, as its repository tells it.</summary>
public sealed class VersionNotes
{
    public string Version { get; set; } = string.Empty;

    public string? Changes { get; set; }
}
