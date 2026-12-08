using System;
using System.Collections.Generic;
using System.IO;
using System.Threading;
using System.Xml;
using System.Xml.Serialization;
using Jellyfin.Plugin.HomeLoadProbe.Configuration;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.HomeLoadProbe;

/// <summary>
/// Home Load Probe: while switched on, every device that opens the web client (browsers and the Android app, which
/// loads the same page) times how long its home screen takes to load and reports it here. Separate from the plugins it
/// measures, so it keeps measuring with them switched off.
/// </summary>
/// <remarks>
/// <para>
/// Two copies of the plugin can run in one server. Jellyfin 12.4 loads plugins only as it starts; an install while it
/// runs waits for a restart. Installing an older version over a newer one, though, loads both at the next start:
/// Jellyfin marks the newer one superseded (Emby.Server.Implementations/Plugins/PluginManager.cs:943-961), keeps its
/// folder because of that, and then marks it active again since nothing newer is installed (PluginManager.cs:679-694),
/// saved to its manifest as the plugin is created (PluginManager.cs:635-652). Both copies' middleware, controllers and
/// pages are then in the one server, for that start only: the restart after it keeps the newest active copy and
/// deletes the older one's folder (PluginManager.cs:830-850; seen live). The copy Jellyfin's plugin manager gives
/// for <see cref="PluginGuid"/> (the settings page and its API use it; PluginManager.cs:310, the first with an instance)
/// is the one that acts; the other stands aside (<see cref="StandsAside"/>): <see cref="Config"/> gives it the probe switched off, so its
/// page edit passes every page on untouched, its controller answers nothing (<see cref="Api.CurrentCopyAttribute"/>),
/// so its sample store is never made, and it offers no page. Plugins load oldest first (PluginManager.cs:810), so the plugin
/// manager gives the older copy, and the newer copy, the one that ran before the older version was installed, is the one that stands aside: from
/// this version on, installing an older one over it is safe.
/// </para>
/// <para>
/// The plugin reads and writes its settings file itself, with its own serializer (<see cref="SaveConfiguration"/>), and
/// never through Jellyfin's: Jellyfin keeps one serializer per type name for the whole server
/// (Emby.Server.Implementations/Serialization/MyXmlSerializer.cs:20-24), so with two copies loaded whichever copy asked
/// second would fail to read the file (an InvalidCastException; before this version, on every request the server
/// answered) and, failing, write over it with nothing (MediaBrowser.Common/Plugins/BasePluginOfT.cs:184-197, a file
/// opened with FileMode.Create at MyXmlSerializer.cs:74). The settings are read once, as the plugin is
/// created; a file that can't be read gives the defaults (the probe off), logged once, and is left as it is until the
/// settings are saved.
/// </para>
/// </remarks>
public class Plugin : BasePlugin<PluginConfiguration>, IHasWebPages
{
    public const string PluginName = "Home Load Probe";

    public static readonly Guid PluginGuid = Guid.Parse("32e8a48d-49a8-4202-bf80-2a6b94545b6a");

    private static readonly PluginConfiguration Defaults = new();

    // What a copy that stands aside reads: the probe off, whatever the defaults are (kept apart from those the tests change).
    private static readonly PluginConfiguration Off = new() { Enabled = false };

    // This copy's own: Jellyfin's is shared by every copy (see the remarks).
    private static readonly XmlSerializer Serializer = new(typeof(PluginConfiguration));

    private readonly IPluginManager _plugins;
    private readonly ILogger _logger;

    // Saves take turns, as Jellyfin's own do (BasePluginOfT.cs:145), and each sets the settings and writes them in one turn.
    private readonly object _saveLock = new();

    // 0 not known yet, 1 the copy Jellyfin runs, 2 another copy runs: known once, for as long as this server runs.
    private int _copy;

    public Plugin(IApplicationPaths applicationPaths, IXmlSerializer xmlSerializer, IPluginManager pluginManager, ILogger<Plugin> logger)
        : base(applicationPaths, xmlSerializer)
    {
        _plugins = pluginManager;
        _logger = logger;
        // Never throws: a copy whose constructor throws gets no instance (PluginManager.cs:658-672), and with no instance it
        // would act beside the copy that runs (StandsAside is false), its routes clashing with that copy's.
        Configuration = LoadSettings(); // before Jellyfin can ask for them: it never reads them itself
        Instance = this;
    }

    public static Plugin? Instance { get; private set; }

    /// <summary>
    /// Gets the configuration: this copy's settings; the probe off in a copy that stands aside; the defaults before the
    /// plugin is constructed (tests). Never throws (see the remarks).
    /// </summary>
    public static PluginConfiguration Config => Instance is not { } plugin ? Defaults : plugin.IsCurrent ? plugin.Configuration : Off;

    /// <summary>Gets a value indicating whether this copy of the plugin stands aside for another that Jellyfin runs (see the remarks on <see cref="Plugin"/>).</summary>
    public static bool StandsAside => Instance is { } plugin && !plugin.IsCurrent;

    public override string Name => PluginName;

    public override Guid Id => PluginGuid;

    public override string Description => "Times how long the home screen takes to load on each device, with and without other plugins.";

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
                    "Home Load Probe {Version} stands aside: Jellyfin runs Home Load Probe {Running} as well, as it does after an older version is installed over a newer one. That copy does the work and this one passes everything on. At its next restart Jellyfin deletes the older copy and runs this one alone. To keep the older version instead, delete this copy's folder ({Folder}) while Jellyfin is stopped, before it starts again",
                    Version,
                    running!.Version,
                    Path.GetDirectoryName(AssemblyFilePath));
            }

            return current;
        }
    }

    /// <summary>
    /// The plugin Jellyfin's plugin manager gives for <see cref="PluginGuid"/> (the first loaded copy, as Jellyfin's own
    /// settings API finds it); null while its list changes as it is read (an install). Public for tests.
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
                DisplayName = "Home Load Probe",
                EmbeddedResourcePath = GetType().Namespace + ".Configuration.configPage.html",
                EnableInMainMenu = true,
                MenuSection = "server",
                MenuIcon = "speed"
            }
        };
    }

    /// <summary>Takes new settings (the settings page's save): set and saved in one turn, so two saves at once can't leave the server on one and the file on the other.</summary>
    /// <param name="configuration">The new settings.</param>
    public override void UpdateConfiguration(BasePluginConfiguration configuration)
    {
        // Jellyfin's sets Configuration outside its save lock (BasePluginOfT.cs:163-168): two saves at once could leave
        // the server on one and the file on the other.
        lock (_saveLock)
        {
            base.UpdateConfiguration(configuration);
        }
    }

    /// <summary>Saves the settings with this copy's own serializer, never Jellyfin's (see the remarks).</summary>
    /// <param name="config">The settings.</param>
    public override void SaveConfiguration(PluginConfiguration config)
    {
        lock (_saveLock)
        {
            // As Jellyfin writes it (indented, UTF-8), but made in full before the file is opened: settings that fail to
            // serialize leave the file as it was. Written in place, as Jellyfin writes it: a settings file kept elsewhere
            // through a link, or mounted on its own into a container, stays where it is.
            using var buffer = new MemoryStream();
            using (var writer = new StreamWriter(buffer, null, -1, true))
            using (var xml = new XmlTextWriter(writer) { Formatting = Formatting.Indented })
            {
                Serializer.Serialize(xml, config);
            }

            Directory.CreateDirectory(Path.GetDirectoryName(ConfigurationFilePath)!);
            File.WriteAllBytes(ConfigurationFilePath, buffer.ToArray());
        }
    }

    // The settings as the plugin starts: the file's; the defaults if there is none yet (saved with the first change); the
    // defaults too if it can't be read, which is left as it is.
    private PluginConfiguration LoadSettings()
    {
        var path = ConfigurationFilePath;
        if (!File.Exists(path))
        {
            return new PluginConfiguration();
        }

        try
        {
            using var stream = File.OpenRead(path);
            using var reader = XmlReader.Create(stream);
            if (Serializer.Deserialize(reader) is PluginConfiguration settings)
            {
                return settings;
            }

            throw new InvalidDataException("The settings file holds no settings");
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Home Load Probe couldn't read its settings file {Path}: the probe stays off until the settings are saved (the file is left as it is until then)", path);
            return new PluginConfiguration();
        }
    }
}
