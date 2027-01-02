using System;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;
using System.IO;
using System.Threading;
using System.Xml;
using System.Xml.Serialization;
using Jellyfin.Plugin.WebClientFixes.Configuration;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes;

/// <summary>
/// Web Client Fixes: works around bugs in Jellyfin's web client (jellyfin-web, which the Android app also runs) until
/// Jellyfin fixes them. Each fix has its own switch, and after each Jellyfin upgrade the fixes Jellyfin no longer needs
/// turn themselves off (Retirement/FixRetirement.cs).
/// </summary>
/// <remarks>
/// <para>
/// The plugin reads and writes its settings file itself, with its own serializer (<see cref="SaveConfiguration"/>), and
/// never through Jellyfin's: Jellyfin keeps one serializer per type name for the whole server, so with two copies of the
/// plugin loaded (below) whichever copy asked second would fail to read the file and, failing, write over it with nothing.
/// The settings are read once, as the plugin is created; a file that can't be read (another program holding it, say)
/// gives the defaults, is left as it is and is read again a minute later, until it reads or the settings are saved (the
/// settings page has it read once more as it opens and saves).
/// </para>
/// <para>
/// Two copies of the plugin can run in one server. Jellyfin 12.4 loads plugins only as it starts (its Restart in the
/// dashboard starts it again in the same process); an install while it runs waits for that. Installing an older version
/// over a newer one, though, loads both at the next start: Jellyfin marks the newer one superseded, keeps both folders
/// because of that, and then marks it active again since nothing newer is installed. That is for one start only: as
/// each copy is created Jellyfin saves its manifest as active (PluginManager.cs:635-652), and the start after keeps the
/// newest active copy and deletes the older one's folder (PluginManager.cs:830-850; seen live in 12.4), so the older
/// version the user chose is gone after the next restart unless the newer copy's folder is deleted first. During that
/// one start both copies' services, middleware, controllers and pages are in the one server. The copy Jellyfin's plugin
/// manager gives for <see cref="PluginGuid"/>
/// (the settings page and its API use it) is the one that acts; the other stands aside (<see cref="StandsAside"/>): it
/// passes every request on untouched, its services do nothing, and it offers no page and no API. <see cref="Config"/>
/// gives that copy every switch off, which is what stands aside everything a switch gates; only what no switch gates
/// looks at <see cref="StandsAside"/> itself (the controller, the page edit's compression, the hosted services, the
/// settings page). The plugin manager gives the first copy loaded, the older one, so the newer copy, the one that ran
/// before the older version was installed, is the one that stands aside: from this version on, installing an older one
/// over it is safe.
/// </para>
/// </remarks>
public class Plugin : BasePlugin<PluginConfiguration>, IHasWebPages, IHasPluginConfiguration
{
    public const string PluginName = "Web Client Fixes";

    public static readonly Guid PluginGuid = Guid.Parse("5c06f9a1-db75-4a1f-9e8a-be7e667c082d");

    private const long ReadAgainAfterMs = 60_000;

    private static readonly PluginConfiguration Defaults = new();

    // What a copy that stands aside reads: every switch off, so nothing it might still look at acts.
    private static readonly PluginConfiguration Off = PluginConfiguration.AllOff();

    // This copy's own: Jellyfin's is shared by every copy (see the remarks).
    private static readonly XmlSerializer Serializer = new(typeof(PluginConfiguration));

    private readonly IPluginManager _plugins;
    private readonly ILogger _logger;

    // Reading the settings file again, saving, and new settings take turns.
    private readonly object _settingsLock = new();

    // 0 not known yet, 1 the copy Jellyfin runs, 2 another copy runs: known once, for as long as this server runs.
    private int _copy;

    // When the settings file last failed to read (Environment.TickCount64); 0 once it has read, or the settings are saved.
    private long _unreadAt;

    public Plugin(IApplicationPaths applicationPaths, IXmlSerializer xmlSerializer, IPluginManager pluginManager, ILogger<Plugin> logger)
        : base(applicationPaths, xmlSerializer)
    {
        _plugins = pluginManager;
        _logger = logger;
        Configuration = LoadSettings(); // before Jellyfin can ask for them: it never reads them itself
        Instance = this;
    }

    public static Plugin? Instance { get; private set; }

    /// <summary>
    /// Gets the configuration: this copy's settings; every switch off in a copy that stands aside; the defaults before
    /// the plugin is constructed (tests). Never throws: settings that can't be read give the defaults (see the remarks).
    /// </summary>
    public static PluginConfiguration Config => Instance?.Settings ?? Defaults;

    /// <summary>Gets a value indicating whether <see cref="Config"/> gives the real settings, not the defaults for a file that can't be read yet.</summary>
    public static bool SettingsRead => Instance is not { } plugin || Volatile.Read(ref plugin._unreadAt) == 0;

    /// <summary>Gets a value indicating whether this copy of the plugin stands aside for another that Jellyfin runs (see the remarks on <see cref="Plugin"/>).</summary>
    public static bool StandsAside => Instance is { } plugin && !plugin.IsCurrent;

    public override string Name => PluginName;

    public override Guid Id => PluginGuid;

    public override string Description => "Works around bugs in Jellyfin's web client and Android app until Jellyfin fixes them.";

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

    /// <summary>Whether <paramref name="self"/> is the running copy's instance; null when that can't tell: no copy, or no instance yet. Pure, for tests.</summary>
    public static bool? IsCurrentCopy(LocalPlugin? running, IPlugin self) => running?.Instance is { } instance ? ReferenceEquals(instance, self) : null;

    /// <summary>Reads a settings file that couldn't be read once more, for someone about to look at the settings.</summary>
    public static void ReadUnread() => Instance?.ReadAgain(0);

    /// <summary>
    /// Writes a file in place (it may be a link, or mounted on its own, so nothing is moved over it). When that fails, which
    /// throws, what it held is put back: a full disk has room for that again. Pure, for tests.
    /// </summary>
    public static void WriteOrKeep(string path, byte[] contents, Action<string, byte[]> write)
    {
        var existed = File.Exists(path);
        byte[]? before = null;
        try
        {
            before = existed ? File.ReadAllBytes(path) : null;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Can't be read, and may be written all the same: nothing to put back then.
        }

        try
        {
            write(path, contents);
        }
        catch (Exception failure)
        {
            try
            {
                if (before is not null)
                {
                    write(path, before);
                }
                else if (!existed)
                {
                    File.Delete(path);
                }
            }
            catch (Exception)
            {
                throw new IOException($"{path} couldn't be written, nor put back as it was: it may be cut short", failure);
            }

            throw;
        }
    }

    // A copy that stands aside offers no page: the dashboard would list both copies' pages.
    public IEnumerable<PluginPageInfo> GetPages()
    {
        if (!IsCurrent)
        {
            return Array.Empty<PluginPageInfo>();
        }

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

    // Whether this is the copy of the plugin that Jellyfin's plugin manager gives for its id. Worked out at the first look
    // once Jellyfin has created the plugins, then kept: a request costs one field read.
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
                _logger.LogWarning(
                    "Web Client Fixes {Version} stands aside: Jellyfin runs Web Client Fixes {Running} as well, as it does after an older version is installed over a newer one. That copy does the work and this one passes everything on until Jellyfin restarts. At its next start Jellyfin deletes the older copy and runs this one alone. To keep the older version instead, delete this copy's folder ({Folder}) while Jellyfin is stopped, before it starts again (the dashboard's Plugins page shows and uninstalls only the copy that runs)",
                    Version,
                    running!.Version,
                    Path.GetDirectoryName(AssemblyFilePath));
            }

            return current;
        }
    }

    // Config's settings: Configuration, read again a minute after the file couldn't be read.
    private PluginConfiguration Settings
    {
        get
        {
            if (!IsCurrent)
            {
                return Off;
            }

            var unreadAt = Volatile.Read(ref _unreadAt);
            if (unreadAt != 0 && Environment.TickCount64 - unreadAt >= ReadAgainAfterMs)
            {
                ReadAgain(ReadAgainAfterMs);
            }

            return Configuration;
        }
    }

    /// <summary>
    /// Gets the settings as Jellyfin's settings API gives them (PluginsController.cs:167-172, v12.4), to the settings page as it
    /// opens and again as it saves: a file that couldn't be read is read once more first, or the page would show the
    /// defaults, and save them over what the user had.
    /// </summary>
    BasePluginConfiguration IHasPluginConfiguration.Configuration
    {
        get
        {
            ReadAgain(0);
            return Configuration;
        }
    }

    /// <summary>
    /// Takes new settings (the settings page's save). Saved first, with this copy's own serializer: when that fails, which the
    /// page then says, nothing has changed (Jellyfin's own puts them in force before it writes them, and then tells no one).
    /// </summary>
    /// <param name="configuration">The new settings.</param>
    public override void UpdateConfiguration(BasePluginConfiguration configuration)
    {
        ArgumentNullException.ThrowIfNull(configuration);
        var settings = (PluginConfiguration)configuration;
        lock (_settingsLock)
        {
            // They are the file's now: a read of the file under way has ended, and none starts again to replace them. In
            // place before SettingsRead says so.
            SaveConfiguration(settings);
            settings.UnreadSince = null; // a caller can send back what it was given
            Configuration = settings;
            Volatile.Write(ref _unreadAt, 0);
        }

        ConfigurationChanged?.Invoke(this, configuration);
    }

    /// <summary>Saves the settings with this copy's own serializer, never Jellyfin's (see the remarks).</summary>
    /// <param name="config">The settings.</param>
    public override void SaveConfiguration(PluginConfiguration config)
    {
        // As Jellyfin writes it (indented, UTF-8), but made in full before the file is opened: settings that fail to
        // serialize leave the file as it was.
        using var buffer = new MemoryStream();
        using (var writer = new StreamWriter(buffer, null, -1, true))
        using (var xml = new XmlTextWriter(writer) { Formatting = Formatting.Indented })
        {
            Serializer.Serialize(xml, config);
        }

        lock (_settingsLock)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(ConfigurationFilePath)!);
            WriteOrKeep(ConfigurationFilePath, buffer.ToArray(), File.WriteAllBytes);
        }
    }

    // The settings as the plugin starts: the file's; the defaults if there is none yet (saved with the first change); the
    // defaults too if it can't be read, which is left as it is and read again later.
    private PluginConfiguration LoadSettings()
    {
        var path = ConfigurationFilePath;
        if (!File.Exists(path))
        {
            return new PluginConfiguration();
        }

        if (TryRead(path, out var settings, out var error))
        {
            return settings;
        }

        _unreadAt = Environment.TickCount64;
        _logger.LogError(error, "Web Client Fixes couldn't read its settings file {Path}: using the defaults until it reads (it is read again every minute, and left as it is) or the settings are saved", path);
        return new PluginConfiguration { UnreadSince = DateTime.UtcNow };
    }

    // Reads the file again if it couldn't be read, at least so long ago.
    private void ReadAgain(long afterMs)
    {
        PluginConfiguration? settings;
        lock (_settingsLock)
        {
            if (_unreadAt == 0 || Environment.TickCount64 - _unreadAt < afterMs)
            {
                return; // read or saved meanwhile, or tried just now
            }

            if (!TryRead(ConfigurationFilePath, out settings, out _))
            {
                Volatile.Write(ref _unreadAt, Environment.TickCount64);
                return;
            }

            Configuration = settings;
            Volatile.Write(ref _unreadAt, 0);
            _logger.LogInformation("Web Client Fixes read its settings file at last: its settings are in use now");
        }

        ConfigurationChanged?.Invoke(this, settings); // as a save does: retirement went by the switches it noted last (FixRetirement.OnStartup)
    }

    private static bool TryRead(string path, [NotNullWhen(true)] out PluginConfiguration? settings, out Exception? error)
    {
        try
        {
            using var stream = File.OpenRead(path);
            using var reader = XmlReader.Create(stream);
            settings = Serializer.Deserialize(reader) as PluginConfiguration;
            error = settings is null ? new InvalidDataException("The settings file holds no settings") : null;
        }
        catch (Exception ex)
        {
            settings = null;
            error = ex;
        }

        return settings is not null;
    }
}
