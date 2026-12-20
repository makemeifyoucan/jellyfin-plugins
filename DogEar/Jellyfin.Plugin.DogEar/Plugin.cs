using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Xml;
using System.Xml.Serialization;
using Jellyfin.Plugin.DogEar.Configuration;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar;

/// <summary>
/// DogEar: audiobooks for Jellyfin. Called Audiobooks until 1.8.2.0; renamed for its public release (0.5.0.0), with
/// the same id. Its routes (/Audiobooks) and data folder (plugins/configurations/Audiobooks) keep the old name.
/// </summary>
/// <remarks>
/// <para>
/// Two copies of the plugin can run in one server. Jellyfin 12.4 loads plugins only as it starts (its Restart in the
/// dashboard starts it again in the same process). Installing an older version over a newer one, though, loads both at
/// the next start: Jellyfin marks the newer one superseded, keeps both folders because of that (a superseded newest
/// version keeps the older ones: `Emby.Server.Implementations/Plugins/PluginManager.cs:829-833`), and then marks it
/// active again since nothing newer is installed (`PluginManager.cs:679-694`, UpdatePluginSupersededStatus), which it
/// saves in the newer one's manifest as it creates the plugin (`PluginManager.cs:647-652`, CreatePluginInstance). So
/// at the start after that Jellyfin deletes the older copy's folder and runs the newer one alone: two copies run for
/// one start. Both copies' services, middleware, controllers, scheduled tasks, metadata providers and pages are then in
/// the one server. The copy Jellyfin's plugin manager gives for <see cref="PluginGuid"/> (the settings page and its API
/// use it) is the one that acts; the other stands aside (<see cref="StandsAside"/>): its page edit passes every request
/// on untouched, its controllers are left out of routing, its hosted services start nothing, it doesn't follow
/// Jellyfin's user data saves, its scheduled tasks are hidden and do nothing, its metadata provider, Audible id and
/// Audible link offer nothing, and it offers no page. Each of those looks at <see cref="StandsAside"/> itself:
/// <see cref="Config"/> gives every copy the settings in the file, since settings switched off would undo things (the
/// Recently Added exclusions) rather than leave them alone. The plugin manager gives the first copy in its list with an
/// instance (`PluginManager.cs:310`), a list sorted oldest version first (`PluginManager.cs:810`), so the newer copy,
/// the one that ran before the older version was installed, is the one that stands aside: from this version on,
/// installing an older one over it is safe. Its warning says how to keep either version (delete the other copy's
/// folder while Jellyfin is stopped): the dashboard lists and uninstalls only one copy (jellyfin-web
/// `src/apps/dashboard/features/plugins/api/pluginInfo.ts:8`).
/// </para>
/// <para>
/// The plugin reads and writes its settings file itself, with its own serializer, and never through Jellyfin's:
/// Jellyfin keeps one serializer per type name for the whole server
/// (`Emby.Server.Implementations/Serialization/MyXmlSerializer.cs:20-24`), so with two copies loaded whichever copy
/// asked second failed to read the file (on every page request, which then went out without DogEar) and, failing, tried
/// to write the defaults over it (`MediaBrowser.Common/Plugins/BasePluginOfT.cs:192-196`) into a file it had opened
/// with FileMode.Create (`MyXmlSerializer.cs:74`), which left nothing in it but the XML declaration. The settings are
/// read as the plugin is created, by DogEar's read rule (Storage.StoredRead) for the file and the copy a save writes
/// beside it first (so a save that fails half-way, on a full disk, leaves a whole copy that the next start reads
/// instead). A file that can't be read for now (Unavailable) gives the defaults, refuses every save, holds what acts
/// outside DogEar's files (Storage.DataHold), and is read again until it can be, its settings then applied. A broken
/// file (Corrupt) gives the defaults and is replaced when an admin saves; meanwhile only the work that looks things up
/// on the settings waits (<see cref="SettingsUnread"/>).
/// </para>
/// </remarks>
public class Plugin : BasePlugin<PluginConfiguration>, IHasWebPages, IDisposable
{
    public const string PluginName = "DogEar";

    public static readonly Guid PluginGuid = Guid.Parse("ef06ba72-e80c-4f01-b8f2-1394c9d9b014");

    /// <summary>The plugin's assembly version (null if it has none), read once.</summary>
    public static readonly string? AssemblyVersion = typeof(Plugin).Assembly.GetName().Version?.ToString();

    // Without a loaded plugin (tests, early startup) everyone shares one default configuration instead of a new one per read.
    private static readonly PluginConfiguration Defaults = new();

    // This copy's own: Jellyfin's is shared by every copy (see the remarks).
    private static readonly XmlSerializer Serializer = new(typeof(PluginConfiguration));

    private readonly IPluginManager _plugins;
    private readonly ILogger _logger;

    // Saves and settings changes in this copy take turns, from setting or reading the settings to the end of the write:
    // none writes over another half-way, and the file ends with the settings the plugin has.
    private readonly object _saveLock = new();

    // 0 not known yet, 1 the copy Jellyfin runs, 2 another copy runs: known once, for as long as this server runs.
    private int _copy;

    // The settings' last answer: Read once settings are in use, the file's, a copy's or the defaults by the table in
    // LoadSettings. Changed under the hold's registry lock (Storage.DataHold.Change), read without a lock.
    private volatile SettingsAnswer _answer;

    // The read again while the settings can't be read for now: fires once and is set again after each try.
    private readonly object _timerLock = new();
    private Timer? _timer;
    private volatile bool _disposed;
    private DateTime _loggedUnreadable = DateTime.MinValue; // under _timerLock

    public Plugin(IApplicationPaths applicationPaths, IXmlSerializer xmlSerializer, IPluginManager pluginManager, ILogger<Plugin> logger)
        : base(applicationPaths, xmlSerializer)
    {
        _plugins = pluginManager;
        _logger = logger;
        (Configuration, _answer) = LoadSettings(null); // before Jellyfin can ask for them: it never reads them itself then
        Instance = this;
        if (SettingsHeld)
        {
            ReadAgainIn(ReadAgainFirst);
        }
    }

    private enum SettingsAnswer
    {
        Read,
        Unavailable,
        MissingOnce, // a first Missing file after Unavailable: not believed yet, and taken as Unavailable
        Corrupt,
    }

    /// <summary>Gets or sets how long after settings that can't be read for now they are read again first (tests shorten it).</summary>
    public static TimeSpan ReadAgainFirst { get; set; } = TimeSpan.FromSeconds(2);

    /// <summary>Gets or sets how long after that, and after a first Missing, they are read again each time.</summary>
    public static TimeSpan ReadAgainEvery { get; set; } = TimeSpan.FromSeconds(30);

    public static Plugin? Instance { get; private set; }

    /// <summary>
    /// Raised just before Jellyfin removes the plugin, so its services can undo what they changed outside the plugin's
    /// own files (the audiobook libraries in every user's "exclude from latest" list).
    /// </summary>
    public static event EventHandler? Uninstalling;

    public override string Name => PluginName;

    public override Guid Id => PluginGuid;

    public override string Description => "Book-level resume, chapter navigation, a dedicated player and key-free metadata for audiobooks.";

    /// <summary>
    /// Gets the configuration, falling back to defaults before the plugin is constructed (e.g. in tests). Never throws:
    /// settings that can't be read give the defaults (see the remarks).
    /// </summary>
    public static PluginConfiguration Config => Instance?.Configuration ?? Defaults;

    /// <summary>
    /// Gets a value indicating whether this copy of the plugin stands aside for another that Jellyfin runs (see the
    /// remarks).
    /// </summary>
    public static bool StandsAside => Instance is { } plugin && !plugin.IsCurrent;

    /// <summary>
    /// Gets a value indicating whether the plugin runs on the defaults because its settings file can't be read, for now or
    /// because it is broken, and no settings have been saved since. Until then the defaults stay in the plugin: nothing
    /// saves them over the file, and Recently Added's pass doesn't apply them (they keep every Books library out of every
    /// user's Recently Added, then save that over the settings the file still holds).
    /// </summary>
    public bool SettingsUnread => _answer != SettingsAnswer.Read;

    /// <summary>
    /// Gets a value indicating whether the settings can't be read for now (not broken): every save is refused, DogEar holds
    /// what acts outside its own files (Storage.DataHold), and they are read again until they can be.
    /// </summary>
    public bool SettingsHeld => _answer is SettingsAnswer.Unavailable or SettingsAnswer.MissingOnce;

    /// <summary>
    /// Gets the settings' state, for the settings page: read, unavailable (can't be read for now: <see cref="SettingsHeld"/>)
    /// or broken.
    /// </summary>
    public string SettingsState => _answer switch
    {
        SettingsAnswer.Read => "read",
        SettingsAnswer.Corrupt => "broken",
        _ => "unavailable",
    };

    /// <summary>
    /// The settings the file records, for the uninstall's removal of Recently Added's exclusions: the plugin's once read;
    /// otherwise the file read once more, by the same table (<see cref="LoadSettings"/>), since the defaults hold no record;
    /// null when they still can't be read.
    /// </summary>
    /// <returns>The settings, or null.</returns>
    public PluginConfiguration? SettingsOnRecord()
    {
        if (!SettingsUnread)
        {
            return Configuration;
        }

        var (settings, answer) = LoadSettings(_answer);
        return answer == SettingsAnswer.Read ? settings : null;
    }

    /// <summary>What a save answers while the settings can't be read for now.</summary>
    public const string SaveRefused = "DogEar can't read its settings file just now, so it won't write over it: try again in a minute";

    // Whether this is the copy of the plugin that Jellyfin's plugin manager gives for its id. Worked out at the first
    // look once Jellyfin has created the plugins, then kept: a request costs one field read.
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
                WarnStandingAside(running!);
            }

            return current;
        }
    }

    /// <summary>
    /// The plugin Jellyfin's plugin manager gives for <see cref="PluginGuid"/> (the first loaded copy, as Jellyfin's
    /// own settings API finds it); null while its list changes as it is read (an install). Pure, for tests.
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
    /// Whether <paramref name="self"/> is the running copy's instance; null when that can't tell: no copy, or no
    /// instance yet. Pure, for tests.
    /// </summary>
    public static bool? IsCurrentCopy(LocalPlugin? running, IPlugin self) => running?.Instance is { } instance ? ReferenceEquals(instance, self) : null;

    public override void OnUninstalling()
    {
        Uninstalling?.Invoke(this, EventArgs.Empty);
        base.OnUninstalling();
    }

    // A copy that stands aside offers no page: the dashboard would list both copies' pages.
    public IEnumerable<PluginPageInfo> GetPages()
    {
        if (!IsCurrent)
        {
            return Array.Empty<PluginPageInfo>();
        }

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

    /// <summary>Saves the settings with this copy's own serializer, never Jellyfin's (see the remarks).</summary>
    /// <param name="config">The settings.</param>
    public override void SaveConfiguration(PluginConfiguration config)
    {
        lock (_saveLock)
        {
            if (SettingsHeld)
            {
                throw new InvalidOperationException(SaveRefused); // the file may hold settings the plugin hasn't
            }

            // As Jellyfin writes it (indented, UTF-8), but made in full before the file is opened: settings that fail
            // to serialize leave the file as it was.
            using var buffer = new MemoryStream();
            using (var writer = new StreamWriter(buffer, null, -1, true))
            using (var xml = new XmlTextWriter(writer) { Formatting = Formatting.Indented })
            {
                Serializer.Serialize(xml, config);
            }

            // The whole new file goes beside it first (SavingCopy), so a write that fails in place (a full disk) leaves
            // the settings somewhere whole: in place, FileMode.Create empties the file before writing, which a full
            // disk then left cut short, and the next start ran on the defaults. A copy that can't be written leaves the
            // file untouched. Jellyfin's own save has the same gap (`MyXmlSerializer.cs:72-78`).
            var path = ConfigurationFilePath;
            var copy = SavingCopy(path);
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            try
            {
                WriteWhole(copy, buffer);
            }
            catch (Exception)
            {
                TryDelete(copy);
                throw;
            }

            // In place, as Jellyfin writes it: a file moved over it would replace a link, and fail on a file mounted on
            // its own (a container's settings file, say).
            WriteWhole(path, buffer);
            TryDelete(copy);
        }
    }

    /// <summary>
    /// Saves the settings the plugin has, in turn with the changes. Jellyfin's reads them before its save takes its
    /// lock (`MediaBrowser.Common/Plugins/BasePluginOfT.cs:157-160`), so a change made in between was saved, then written
    /// over with the settings from before it. Not the defaults over a file that couldn't be read
    /// (<see cref="SettingsUnread"/>).
    /// </summary>
    public override void SaveConfiguration()
    {
        lock (_saveLock)
        {
            if (!SettingsUnread)
            {
                SaveConfiguration(Configuration);
            }
        }
    }

    /// <summary>
    /// Puts Recently Added's record of the exclusions it added on the settings the plugin has now, and saves them, in
    /// turn with the changes: settings changed while its pass ran keep what the pass added on record. Not the defaults
    /// over a file that couldn't be read (<see cref="SettingsUnread"/>).
    /// </summary>
    /// <param name="record">The exclusions the plugin added, per user.</param>
    public void SaveExcludedForUsers(UserExclusions[] record)
    {
        lock (_saveLock)
        {
            Configuration.ExcludedForUsers = record;
            if (!SettingsUnread)
            {
                SaveConfiguration(Configuration);
            }
        }
    }

    /// <summary>
    /// Sets and saves new settings (Jellyfin's settings API), in turn with the saves:
    /// <see cref="SaveConfiguration(PluginConfiguration)"/>. Jellyfin sets them outside its own save lock
    /// (`MediaBrowser.Common/Plugins/BasePluginOfT.cs:167-169`, the lock at `:145`), so two changes at once could leave
    /// the file with one and the plugin with the other. Recently Added's record stays the plugin's: the settings page
    /// sends back the record it read, which a pass may have changed since (a page read during a pass). Refused while the
    /// settings can't be read for now (<see cref="SettingsHeld"/>): the page shows the error. Settings of another type
    /// are refused before anything changes (Jellyfin's cast came after its settings were marked chosen). ConfigurationChanged
    /// is raised after the lock, as Jellyfin raises it after its save: a handler that saves from another thread (the
    /// Recently Added pass) doesn't wait on the lock it is raised under.
    /// </summary>
    /// <param name="configuration">The settings.</param>
    public override void UpdateConfiguration(BasePluginConfiguration configuration)
    {
        ArgumentNullException.ThrowIfNull(configuration);
        if (configuration is not PluginConfiguration settings)
        {
            throw new InvalidCastException("These aren't DogEar's settings: " + configuration.GetType().FullName);
        }

        lock (_saveLock)
        {
            if (SettingsHeld)
            {
                throw new InvalidOperationException(SaveRefused);
            }

            settings.ExcludedForUsers = Configuration.ExcludedForUsers;

            // Settings someone chose: the file takes them, and they apply. From broken settings this ends what they held
            // (Storage.DataHold.LookupsHeld).
            Configuration = settings;
            Storage.DataHold.Change(() => _answer = SettingsAnswer.Read);
            SaveConfiguration(settings);
        }

        ConfigurationChanged?.Invoke(this, settings);
    }

    // Says once that this copy stands aside, and how to keep either version. At its next restart Jellyfin keeps the
    // newest copy of a name and deletes the others' folders (`PluginManager.cs:813-834`); of two of one version, either.
    // The copy that stands aside is the newer one as Jellyfin orders them (see the remarks), but the warning doesn't
    // count on it: following it must never delete the version someone meant to keep.
    private void WarnStandingAside(LocalPlugin running)
    {
        var own = OwnVersion();
        var folder = Path.GetDirectoryName(AssemblyFilePath);
        if (own > running.Version)
        {
            _logger.LogWarning(
                "DogEar {Version} stands aside: Jellyfin runs DogEar {Running} as well, as it does at the first start after an older version is installed over a newer one. That copy does the work and this one passes everything on. At its next restart Jellyfin deletes the older copy and runs this one alone. To keep the older version instead, delete this copy's folder ({Folder}) while Jellyfin is stopped, before it starts again",
                own,
                running.Version,
                folder);
        }
        else if (own < running.Version)
        {
            _logger.LogWarning(
                "DogEar {Version} stands aside: Jellyfin runs DogEar {Running} as well, a newer version. That copy does the work and this one passes everything on. At its next restart Jellyfin deletes this older copy and runs the newer one alone. To keep this older version instead, delete the other copy's folder ({Folder}) while Jellyfin is stopped, before it starts again",
                own,
                running.Version,
                running.Path);
        }
        else
        {
            _logger.LogWarning(
                "DogEar {Version} stands aside: Jellyfin runs another copy of the same version as well ({Running}). That copy does the work and this one passes everything on. At its next restart Jellyfin keeps one of the two and deletes the other. To choose which, delete the other's folder while Jellyfin is stopped, before it starts again: this copy's is {Folder}",
                own,
                running.Path,
                folder);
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

    /// <summary>Stops reading the settings again: a Restart disposes the old instance, which lives on in its own load context.</summary>
    public void Dispose()
    {
        Dispose(true);
        GC.SuppressFinalize(this);
    }

    /// <summary>Stops the read again (see <see cref="Dispose()"/>).</summary>
    /// <param name="disposing">Whether called from <see cref="Dispose()"/>.</param>
    protected virtual void Dispose(bool disposing)
    {
        if (!disposing)
        {
            return;
        }

        lock (_timerLock)
        {
            _disposed = true;
            _timer?.Dispose();
            _timer = null;
        }
    }

    // The settings, by the read rule (Storage.StoredRead) for the file and its .saving copy:
    //   file Read                        the file's
    //   file Missing, copy Missing/Corrupt  the defaults (a cut-off first save is logged)
    //   file Missing, copy Read          the copy's
    //   file Corrupt, copy Read          the copy's; the next save writes them into the file
    //   file Corrupt, copy Missing/Corrupt  the defaults, Corrupt
    //   file or copy Unavailable         the defaults, Unavailable (a copy may hold the only settings; a copy left behind
    //                                    never stands in for a file that is there)
    // After Unavailable (<paramref name="before"/>), a first Missing file isn't believed: Missing once, as Unavailable.
    // The settings' folder is made first, as Jellyfin's own save does (jellyfin-server v12.4
    // `MediaBrowser.Common/Plugins/BasePluginOfT.cs:146-149`): Jellyfin never makes plugins/configurations itself, so a
    // fresh server's settings answer Missing, not Unavailable. A folder that can't be made (a file or a dangling link in
    // its place) answers Unavailable.
    private (PluginConfiguration Settings, SettingsAnswer Answer) LoadSettings(SettingsAnswer? before)
    {
        var path = ConfigurationFilePath;
        var copy = SavingCopy(path);
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return Unreadable(ex, path);
        }

        var file = Storage.StoredRead.Read(path, ParseSettings, IsBroken, out var settings, out var error);
        if (file == Storage.StoredAnswer.Read)
        {
            return (settings!, SettingsAnswer.Read);
        }

        if (file == Storage.StoredAnswer.Unavailable)
        {
            return Unreadable(error!, path);
        }

        var copied = Storage.StoredRead.Read(copy, ParseSettings, IsBroken, out var saved, out var copyError);
        if (copied == Storage.StoredAnswer.Unavailable)
        {
            return Unreadable(copyError!, copy);
        }

        if (file == Storage.StoredAnswer.Missing && before is SettingsAnswer.Unavailable)
        {
            return (new PluginConfiguration(), SettingsAnswer.MissingOnce); // read again 30 seconds later
        }

        if (copied == Storage.StoredAnswer.Read)
        {
            _logger.LogWarning(error, "DogEar couldn't read its settings file {Path}: using the settings its last save wrote beside it ({Copy}), as that save didn't finish; the next save writes them into the file", path, copy);
            return (saved!, SettingsAnswer.Read);
        }

        if (file == Storage.StoredAnswer.Missing)
        {
            if (copied == Storage.StoredAnswer.Corrupt)
            {
                // No file yet, and only the cut-off copy of a first save that failed: as with no file, the defaults.
                _logger.LogWarning("DogEar's first settings save didn't finish ({Copy} can't be read): using the defaults", copy);
            }

            return (new PluginConfiguration(), SettingsAnswer.Read);
        }

        _logger.LogError(error, "DogEar couldn't read its settings file {Path}: using the defaults until the settings are saved, without saving them or changing anyone's Recently Added by them (the file is left as it is)", path);
        return (new PluginConfiguration(), SettingsAnswer.Corrupt);
    }

    // Can't be read for now: logged at the first failure, then once an hour while it lasts.
    private (PluginConfiguration Settings, SettingsAnswer Answer) Unreadable(Exception error, string path)
    {
        lock (_timerLock)
        {
            if (DateTime.UtcNow - _loggedUnreadable >= TimeSpan.FromHours(1))
            {
                _loggedUnreadable = DateTime.UtcNow;
                _logger.LogError(error, "DogEar can't read its settings file {Path} just now: it runs on the defaults, saves nothing and holds what acts outside its own files until it can, and tries again every 30 seconds", path);
            }
        }

        return (new PluginConfiguration(), SettingsAnswer.Unavailable);
    }

    // The settings read again, outside every lock (a stalled mount), then applied under the save lock while they still
    // can't be read and the plugin isn't disposed. Read: they apply, and ConfigurationChanged is raised after that lock
    // but before their answer changes, while the hold still holds its handlers' work (the index read again, Recently
    // Added's pass, new books' flush): the hold's end that the answer starts then runs it once, not once more after
    // ConfigurationChanged (dogear-settings-read-double-rebuild). Corrupt: the defaults stay, nothing is raised, and the
    // hold narrows to what broken settings hold. Never throws: an exception left in a timer's callback ends the process.
    private void ReadAgain()
    {
        try
        {
            if (_disposed || !SettingsHeld)
            {
                return;
            }

            var (settings, answer) = LoadSettings(_answer);
            if (answer == SettingsAnswer.Read)
            {
                if (!WhileHeld(() => Configuration = settings))
                {
                    return;
                }

                try
                {
                    ConfigurationChanged?.Invoke(this, settings);
                }
                catch (Exception ex)
                {
                    // Their answer still changes: a handler that throws mustn't keep the settings held.
                    _logger.LogError(ex, "A handler of DogEar's new settings failed");
                }
            }

            if (!WhileHeld(() => Storage.DataHold.Change(() => _answer = answer)))
            {
                return;
            }

            if (SettingsHeld)
            {
                ReadAgainIn(ReadAgainEvery); // after a first Missing too: two Missing answers are 30 seconds apart
                return;
            }

            lock (_timerLock)
            {
                _loggedUnreadable = DateTime.MinValue;
            }

            if (answer == SettingsAnswer.Read)
            {
                _logger.LogInformation("DogEar can read its settings again: they apply now");
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "DogEar couldn't read its settings again; it tries again later");
            ReadAgainIn(ReadAgainEvery);
        }
    }

    // Runs change under the save lock while the settings still can't be read and the plugin isn't disposed; says whether it did.
    private bool WhileHeld(Action change)
    {
        lock (_saveLock)
        {
            if (_disposed || !SettingsHeld)
            {
                return false;
            }

            change();
            return true;
        }
    }

    private void ReadAgainIn(TimeSpan due)
    {
        lock (_timerLock)
        {
            if (_disposed)
            {
                return;
            }

            _timer ??= new Timer(_ => ReadAgain(), null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
            _timer.Change(due, Timeout.InfiniteTimeSpan);
        }
    }

    private static PluginConfiguration ParseSettings(Stream stream)
    {
        using var reader = XmlReader.Create(stream);
        return Serializer.Deserialize(reader) as PluginConfiguration ?? throw new InvalidDataException("The settings file holds no settings");
    }

    // A broken file: what the XML serializer throws on its contents. Not an I/O error, which it may wrap once reading
    // (an InvalidOperationException around it) or not (from XmlReader.Create): both can't be read for now.
    private static bool IsBroken(Exception ex) =>
        ex is XmlException or InvalidDataException || (ex is InvalidOperationException && !WrapsIo(ex.InnerException));

    private static bool WrapsIo(Exception? ex) => ex is not null && (ex is IOException or UnauthorizedAccessException || WrapsIo(ex.InnerException));

    // Where a save writes the whole new file before writing it in place.
    private static string SavingCopy(string path) => path + ".saving";

    private static void WriteWhole(string path, MemoryStream buffer)
    {
        using var stream = new FileStream(path, FileMode.Create, FileAccess.Write);
        stream.Write(buffer.GetBuffer(), 0, (int)buffer.Length);
        stream.Flush(true);
    }

    private static void TryDelete(string path)
    {
        try
        {
            File.Delete(path);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // left: the next save writes it again, and a start reads it only when the file itself can't be read
        }
    }
}
