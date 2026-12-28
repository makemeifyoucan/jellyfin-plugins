using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Xml;
using System.Xml.Linq;
using System.Xml.Serialization;
using Jellyfin.Plugin.ServerControlInterface.Configuration;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ServerControlInterface;

/// <summary>
/// Server Control Interface: admin control of the server from the dashboard. A Restart dialog in place of Jellyfin's, a
/// corner card that follows every restart, and pages of its own: Sessions, Server health, Server log, Updates, Settings backups; and maintenance mode.
/// </summary>
/// <remarks>
/// <para>
/// Two copies of the plugin can run in one server. Jellyfin 12.4 loads plugins only as it starts (its Restart in the
/// dashboard starts it again in the same process). Installing an older version over a newer one, though, loads both at
/// the next start: Jellyfin marks the newer one superseded, keeps both folders because of that, and then marks it active
/// again since nothing newer is installed. Both copies' hosted services, middleware, controllers and pages are then in the
/// one server: two maintenance gates, two restart schedulers (a scheduled restart could fire twice), the same routes twice.
/// The copy Jellyfin's plugin manager gives for <see cref="PluginGuid"/> (its settings API uses it too) is the one that
/// acts; the other stands aside (<see cref="StandsAside"/>): its middleware passes every request on, its hosted services
/// do nothing, it writes no file, and it offers no page and no API. The plugin manager gives the first copy loaded, the
/// older one, so the newer copy stands aside: from this version on, installing an older one over it is safe.
/// </para>
/// <para>
/// The plugin reads and writes its settings file itself, with its own serializer, never through Jellyfin's: Jellyfin keeps
/// one serializer per type name for the whole server, so with two copies loaded whichever asked second would fail to read
/// the file and, failing, write over it with the defaults. The settings are read once, as the plugin is created; a file
/// that can't be read gives the defaults, is left as it is, and is replaced only when the settings are saved.
/// </para>
/// </remarks>
public class Plugin : BasePlugin<PluginConfiguration>, IHasWebPages
{
    public const string PluginName = "Server Control Interface";

    public static readonly Guid PluginGuid = Guid.Parse("cbf53e64-2d62-4883-9b0c-d1e8e0991e94");

    private static readonly PluginConfiguration Defaults = new();

    // This copy's own: Jellyfin's is shared by every copy (see the remarks).
    private static readonly XmlSerializer Serializer = new(typeof(PluginConfiguration));

    private readonly IPluginManager _plugins;
    private readonly ILogger _logger;

    // Saves in this copy take turns, from serializing to the write: none writes over another half-way. A save from the
    // settings page sets the settings and writes them in one turn (UpdateConfiguration).
    private readonly object _saveLock = new();

    // 0 not known yet, 1 the copy Jellyfin runs, 2 another copy runs: known once, for as long as this server runs.
    private int _copy;

    public Plugin(IApplicationPaths applicationPaths, IXmlSerializer xmlSerializer, IPluginManager pluginManager, ILogger<Plugin> logger)
        : base(applicationPaths, xmlSerializer)
    {
        _plugins = pluginManager;
        _logger = logger;
        Configuration = LoadSettings(); // before Jellyfin can ask for them: it never reads them itself then
        Instance = this;
    }

    public static Plugin? Instance { get; private set; }

    /// <summary>Gets the configuration, or the defaults before the plugin is constructed (tests). Never throws (see the remarks).</summary>
    public static PluginConfiguration Config => Instance?.Configuration ?? Defaults;

    /// <summary>Gets a value indicating whether this copy of the plugin stands aside for another that Jellyfin runs (see the remarks).</summary>
    public static bool StandsAside => Instance is { } plugin && !plugin.IsCurrent;

    /// <summary>The folder of the plugin's own state files (maintenance.json and more: <see cref="JsonStateFile"/>), beside its settings file.</summary>
    public static string StateFolder(IApplicationPaths paths) => Path.Combine(paths.PluginConfigurationsPath, "ServerControlInterface");

    public override string Name => PluginName;

    public override Guid Id => PluginGuid;

    public override string Description => "Restart Jellyfin when it suits you, and know when it's back.";

    // Whether this is the copy Jellyfin's plugin manager gives for its id. Worked out at the first look once Jellyfin has
    // created the plugins, then kept: a request costs one field read.
    private bool IsCurrent
    {
        get
        {
            var known = Volatile.Read(ref _copy);
            if (known != 0)
            {
                return known == 1;
            }

            var running = RunningCopy(_plugins);
            if (IsCurrentCopy(running, this) is not { } current)
            {
                return true; // can't tell yet: act, as a plugin alone does
            }

            if (Interlocked.CompareExchange(ref _copy, current ? 1 : 2, 0) == 0 && !current)
            {
                // Both load for this start only: loading a copy saves its manifest as active, its version being its
                // assembly's as after any install (Jellyfin 12.4's
                // Emby.Server.Implementations/Plugins/PluginManager.cs:635-652), and the next start keeps the newest
                // active copy and deletes the older one's folder (812-850). The dashboard's Plugins page shows only the
                // copy that runs (one card per plugin, the first: jellyfin-web 12.4's
                // src/apps/dashboard/features/plugins/api/pluginInfo.ts:8-25), so keeping the older version is done by
                // hand.
                var own = OwnVersion();
                var (newer, folder) = own >= running!.Version ? (own, Path.GetDirectoryName(AssemblyFilePath)) : (running.Version, running.Path);
                _logger.LogWarning(
                    "Server Control Interface {Version} stands aside: Jellyfin runs Server Control Interface {Running} as well, as it does after an older version is installed over a newer one. That copy does the work and this one passes everything on. At its next start Jellyfin deletes the older copy and runs {Newer} alone. To keep the older version instead, stop Jellyfin and delete the newer copy's folder ({Folder}) before it starts again: the dashboard's Plugins page shows only the copy that runs",
                    own,
                    running.Version,
                    newer,
                    folder);
            }

            return current;
        }
    }

    // This copy's version as Jellyfin lists it (its folder's manifest), which its assembly's version may not match.
    private Version OwnVersion()
    {
        try
        {
            return _plugins.Plugins.FirstOrDefault(p => ReferenceEquals(p.Instance, this))?.Version ?? Version;
        }
        catch (Exception)
        {
            return Version;
        }
    }

    /// <summary>
    /// The plugin Jellyfin's plugin manager gives for <see cref="PluginGuid"/> (the first loaded copy, as Jellyfin's own
    /// settings API finds it); null while its list changes as it is read (an install). Pure, for tests.
    /// </summary>
    public static LocalPlugin? RunningCopy(IPluginManager plugins)
    {
        try
        {
            return plugins.GetPlugin(PluginGuid);
        }
        catch (Exception)
        {
            return null; // read again at the next look
        }
    }

    /// <summary>
    /// A copy of Jellyfin's plugin list, or null while the list keeps changing as it is read (not an empty list: what
    /// is stored must not take it for "no plugins"). Jellyfin's plugin manager hands out its own plain list
    /// (PluginManager.Plugins), which an install or removal changes while other threads read it: reading it then
    /// throws ("Collection was modified"). Pure, for tests.
    /// </summary>
    public static IReadOnlyList<LocalPlugin>? Installed(IPluginManager plugins)
    {
        for (var tries = 0; tries < 3; tries++)
        {
            try
            {
                // Through its enumerator, which throws on a change, not ToList (whose CopyTo doesn't notice one).
                var copy = new List<LocalPlugin>();
                foreach (var plugin in plugins.Plugins)
                {
                    copy.Add(plugin);
                }

                return copy;
            }
            catch (Exception)
            {
                // changed as it was read: again
            }
        }

        return null;
    }

    /// <summary>Whether <paramref name="self"/> is the running copy's instance; null when that can't tell: no copy, or no instance yet. Pure, for tests.</summary>
    public static bool? IsCurrentCopy(LocalPlugin? running, IPlugin self) => running?.Instance is { } instance ? ReferenceEquals(instance, self) : null;

    // A copy that stands aside offers no page: the dashboard would list both copies' pages.
    public IEnumerable<PluginPageInfo> GetPages()
    {
        if (!IsCurrent)
        {
            return Array.Empty<PluginPageInfo>();
        }

        PluginPageInfo Page(string name, string title, string file, string icon) => new()
        {
            Name = name,
            DisplayName = title,
            EmbeddedResourcePath = GetType().Namespace + ".Configuration." + file,
            EnableInMainMenu = true,
            MenuSection = "server",
            MenuIcon = icon
        };

        // The page script puts those named ServerControl… beneath Dashboard in the sidebar (sci.js, MENU and MENU_PAGES).
        return new[]
        {
            Page(PluginName, PluginName, "configPage.html", "settings_power"),
            Page("ServerControlSessions", "Sessions", "sessionsPage.html", "cast_connected"),
            Page("ServerControlHealth", "Server health", "healthPage.html", "monitor_heart"),
            Page("ServerControlLog", "Server log", "logPage.html", "receipt_long"),
            Page("ServerControlUpdates", "Updates", "updatesPage.html", "system_update_alt"),
            Page("ServerControlBackups", "Settings backups", "backupsPage.html", "settings_backup_restore")
        };
    }

    /// <summary>Takes new settings (the settings page's save): set and saved in one turn, so the file holds what runs.</summary>
    /// <param name="configuration">The new settings.</param>
    public override void UpdateConfiguration(BasePluginConfiguration configuration)
    {
        // Jellyfin's UpdateConfiguration sets Configuration outside its save lock, then saves
        // (MediaBrowser.Common/Plugins/BasePluginOfT.cs:163-169): two saves at once could leave the server on one and
        // the file on the other, and so would a save that fails, unless the settings that ran go back.
        lock (_saveLock)
        {
            var previous = Configuration;
            try
            {
                base.UpdateConfiguration(configuration);
            }
            catch
            {
                Configuration = previous;
                throw;
            }
        }
    }

    /// <summary>Saves the settings with this copy's own serializer, never Jellyfin's (see the remarks).</summary>
    /// <param name="config">The settings.</param>
    public override void SaveConfiguration(PluginConfiguration config)
    {
        lock (_saveLock)
        {
            // As Jellyfin writes it (indented, UTF-8), but made in full before the file is opened: settings that fail
            // to serialize leave the file as it was. Written aside and moved over, so a save cut off (a full disk, a
            // power cut) leaves the old file whole, beside the file a link points to, so a settings file kept elsewhere
            // through a link stays a link; in place only where that can't be done (AtomicFile.WriteSettings), so one
            // mounted on its own into a container is saved.
            using var buffer = new MemoryStream();
            using (var writer = new StreamWriter(buffer, null, -1, true))
            using (var xml = new XmlTextWriter(writer) { Formatting = Formatting.Indented })
            {
                Serializer.Serialize(xml, config);
            }

            AtomicFile.WriteSettings(ConfigurationFilePath, buffer.ToArray());
        }
    }

    // The settings as the plugin starts: the file's; the defaults if there is none yet (saved with the first change), or if
    // it can't be read (left as it is).
    private PluginConfiguration LoadSettings()
    {
        var path = ConfigurationFilePath;
        if (!File.Exists(path))
        {
            return new PluginConfiguration();
        }

        try
        {
            // A control character in the message for viewers (pasted from elsewhere) is saved as a character reference that
            // XML 1.0 doesn't allow: read without that check, or a save the page said worked would lose every setting at
            // the next start.
            using var stream = File.OpenRead(path);
            using var reader = XmlReader.Create(stream, new XmlReaderSettings { CheckCharacters = false });
            var file = XDocument.Load(reader);
            var settings = Serializer.Deserialize(file.CreateReader()) as PluginConfiguration ?? throw new InvalidDataException("The settings file holds no settings");

            // Saved before the health alerts (0.1.0.0) with the dialog and the card both off, nothing was added to the page:
            // the alerts, which add the script, stay off rather than add it to every device unasked.
            if (file.Root?.Element(nameof(PluginConfiguration.HealthAlerts)) is null && !settings.ReplaceRestartButton && !settings.ShowRestartCard)
            {
                settings.HealthAlerts = false;
            }

            return settings;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Server Control Interface couldn't read its settings file {Path}: using the defaults until the settings are saved (the file is left as it is)", path);
            return new PluginConfiguration();
        }
    }
}
