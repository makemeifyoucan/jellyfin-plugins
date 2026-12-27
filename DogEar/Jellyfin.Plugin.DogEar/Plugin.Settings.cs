using System;
using System.Collections.Generic;
using System.IO;
using System.Threading;
using System.Xml;
using Jellyfin.Plugin.DogEar.Configuration;
using MediaBrowser.Model.Plugins;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar;

// The settings file: read, saved, and read again while it can't be read (see the remarks on Plugin).
public partial class Plugin
{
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
            // file untouched. Jellyfin's own save has the same gap (12.4, `MyXmlSerializer.cs:72-78`).
            var path = ConfigurationFilePath;
            var copy = SavingCopy(path);
            Directory.CreateDirectory(Path.GetDirectoryName(path)!); // ! : a file's path always has a folder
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
    /// lock (`MediaBrowser.Common/Plugins/BasePluginOfT.cs:157-160`, 12.4), so a change made in between was saved, then
    /// written over with the settings from before it. Not the defaults over a file that couldn't be read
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
    /// Has the settings the plugin has now follow the Books libraries Jellyfin has (<see cref="Library.LibraryFollow"/>),
    /// and saves them when that changed them, in turn with the changes. Not while the settings are unread
    /// (<see cref="SettingsUnread"/>): the defaults know no library, and save nothing.
    /// </summary>
    /// <param name="now">Every Books library Jellyfin has.</param>
    /// <param name="others">The ids of Jellyfin's libraries of every other kind.</param>
    /// <param name="followed">Whether this call changed the settings, saved or not.</param>
    /// <returns>Whether the settings changed, now or at an earlier call whose save failed: they are saved (or it throws).</returns>
    public bool FollowLibraries(IReadOnlyList<KnownLibrary> now, IReadOnlySet<Guid> others, out bool followed)
    {
        followed = false;
        lock (_saveLock)
        {
            if (SettingsUnread)
            {
                return false;
            }

            // After a save that failed the plugin holds what was followed all the same, so the next call finds nothing
            // to follow: it saves.
            followed = Library.LibraryFollow.Follow(Configuration, now, others);
            _followUnsaved |= followed;
            if (!_followUnsaved)
            {
                return false;
            }

            SaveConfiguration(Configuration);
            _followUnsaved = false;
            return true;
        }
    }

    /// <summary>
    /// Sets and saves new settings (Jellyfin's settings API), in turn with the saves:
    /// <see cref="SaveConfiguration(PluginConfiguration)"/>. Jellyfin sets them outside its own save lock
    /// (`MediaBrowser.Common/Plugins/BasePluginOfT.cs:167-169`, 12.4, the lock at `:145`), so two changes at once could
    /// leave the file with one and the plugin with the other. Recently Added's record and the libraries last seen stay
    /// the plugin's: the settings page sends back what it read, which a pass may have changed since (a page read during
    /// a pass). Refused
    /// while the settings can't be read for now (<see cref="SettingsHeld"/>): the page shows the error. Settings of
    /// another type are refused before anything changes (Jellyfin's cast came after its settings were marked chosen).
    /// ConfigurationChanged is raised after the lock, as Jellyfin raises it after its save: a handler that saves from
    /// another thread (the Recently Added pass) doesn't wait on the lock it is raised under.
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
            settings.KnownLibraries = Configuration.KnownLibraries;

            // Settings someone chose: the file takes them, and they apply. From broken settings this ends what they held
            // (Storage.DataHold.LookupsHeld).
            Configuration = settings;
            Storage.DataHold.Change(() => _answer = SettingsAnswer.Read);
            SaveConfiguration(settings);
        }

        ConfigurationChanged?.Invoke(this, settings);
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
            Directory.CreateDirectory(Path.GetDirectoryName(path)!); // ! : a file's path always has a folder
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return Unreadable(ex, path);
        }

        var file = Storage.StoredRead.Read(path, ParseSettings, IsBroken, out var settings, out var error);
        if (file == Storage.StoredAnswer.Read)
        {
            return (settings!, SettingsAnswer.Read); // ! : Read gives a value
        }

        if (file == Storage.StoredAnswer.Unavailable)
        {
            return Unreadable(error!, path); // ! : Unavailable gives its error
        }

        var copied = Storage.StoredRead.Read(copy, ParseSettings, IsBroken, out var saved, out var copyError);
        if (copied == Storage.StoredAnswer.Unavailable)
        {
            return Unreadable(copyError!, copy); // ! : as above
        }

        if (file == Storage.StoredAnswer.Missing && before is SettingsAnswer.Unavailable)
        {
            return (new PluginConfiguration(), SettingsAnswer.MissingOnce); // read again 30 seconds later
        }

        if (copied == Storage.StoredAnswer.Read)
        {
            _logger.LogWarning(error, "DogEar couldn't read its settings file {Path}: using the settings its last save wrote beside it ({Copy}), as that save didn't finish; the next save writes them into the file", path, copy);
            return (saved!, SettingsAnswer.Read); // ! : Read gives a value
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
    // ConfigurationChanged (dogear-bug-settings-read-double-rebuild). Corrupt: the defaults stay, nothing is raised,
    // and the hold narrows to what broken settings hold. Never throws: an exception left in a timer's callback ends the
    // process.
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
