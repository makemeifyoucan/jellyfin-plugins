using System;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Threading;
using MediaBrowser.Common.Configuration;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Storage;

/// <summary>
/// One JSON file in the plugin's data folder (plugins/configurations/Audiobooks: the plugin's name until 1.8, kept so
/// existing progress, bookmarks and edits stay where they are). Writes go to a temporary file, flushed to disk, that then
/// replaces the real one, one write at a time, so a crash or two saves racing (the timer and a playback stop) can never
/// leave a half-written or older file behind.
/// </summary>
/// <remarks>
/// Reads follow <see cref="StoredRead"/>'s rule. No file is a fresh start. A broken file is kept aside
/// (name.unreadable-time) and the store starts fresh, as before. A file that is there but can't be read for now (a
/// stalled mount, a lock, its folder out of reach) is never written over or deleted: the file is unread
/// (<see cref="Unread"/>), <see cref="Write"/> and <see cref="Delete"/> refuse, and the file is read again, 2 seconds
/// later and then every 30, until it reads; its store's callback then swaps the file's data in. Before, such a read was
/// taken as no file (File.Exists answers false on any error) or as a broken one, and the next save replaced everyone's
/// places (dogear-store-read-failure). A Missing answer after an unread one is believed only at the second in a row, 30
/// seconds later: a mount coming back can show an empty folder for a moment. A broken file that can't be moved aside
/// stays unread too, and so does one in a copy of the plugin that stands aside (<see cref="Plugin.StandsAside"/>): that
/// copy never moves a file aside or saves over one, since the running copy decides.
/// </remarks>
public sealed class JsonFile : IDisposable
{
    private readonly object _writeLock = new();
    private readonly object _timerLock = new();
    private readonly ILogger _logger;
    private long _written;
    private volatile Answer _answer;
    private Timer? _timer;
    private Action? _readAgain;
    private bool _ticking;
    private bool _tried;
    private bool _gaveUp;
    private volatile bool _disposed;
    private bool _refusalLogged;
    private DateTime _loggedAt = DateTime.MinValue;

    public JsonFile(IApplicationPaths paths, string name, ILogger logger)
    {
        _logger = logger;
        Directory = System.IO.Path.Combine(paths.PluginConfigurationsPath, "Audiobooks");
        Path = System.IO.Path.Combine(Directory, name);

        // A folder that can't be made or reached at start (a file in its place, a mount gone) used to throw from every
        // store's constructor, and with them Jellyfin's own start (dogear-data-folder-stops-start). Now the file starts
        // unread, without being opened: a file in a folder that couldn't be checked mustn't be taken as missing.
        if (!MakeFolder())
        {
            _answer = Answer.Unavailable;
        }

        DataHold.Join(this); // the hold asks it for Unread (DataHold)
    }

    // The file's last answer. Read and Fresh are set only where a store's data is set with them (Read<T>, Settle).
    private enum Answer
    {
        NotRead,
        Read,
        Fresh,         // no file (believed), or a broken one moved aside: the store started fresh
        Unavailable,
        MissingOnce,   // a first Missing after an unread answer, or at a Reread after a Read: not believed yet
        CorruptKept,   // broken, and not moved aside (it couldn't be, or this copy stands aside)
    }

    /// <summary>Gets or sets how long after the file became unread it is first read again.</summary>
    public static TimeSpan ReadAgainFirst { get; set; } = TimeSpan.FromSeconds(2);

    /// <summary>Gets or sets how often an unread file is read again after that (and always after a first Missing).</summary>
    public static TimeSpan ReadAgainEvery { get; set; } = TimeSpan.FromSeconds(30);

    public string Directory { get; }

    public string Path { get; }

    /// <summary>
    /// Gets a value indicating whether the file is there but unread: it couldn't be read for now, or it is broken and
    /// still in place. Nothing is written over it or deletes it meanwhile.
    /// </summary>
    public bool Unread => _answer is Answer.Unavailable or Answer.MissingOnce or Answer.CorruptKept;

    // Test hooks: run before a read again, and between its read of the file and the store's callback.
    internal static Action<JsonFile>? BeforeReadAgain { get; set; }

    internal static Action<JsonFile>? AfterReadAgainRead { get; set; }

    /// <summary>
    /// Reads the file: its data when it reads, otherwise null, for a fresh start or while it is unread
    /// (<see cref="Unread"/>).
    /// </summary>
    public T? Read<T>(JsonSerializerOptions? options = null)
        where T : class
    {
        var outcome = Look<T>(options, again: false, out var value);
        if (outcome != Outcome.Unread)
        {
            lock (_writeLock)
            {
                SetAnswer(outcome == Outcome.Read ? Answer.Read : Answer.Fresh);
            }
        }

        return outcome == Outcome.Read ? value : null;
    }

    /// <summary>
    /// Reads the file once more after it was read (the cleanup after a stopped change, which reads its record again when
    /// it runs late): its data when it reads; null when there is nothing (a fresh start, not read again: no record);
    /// otherwise null, with the file unread again. A Missing here is not believed at once: it is a first Missing, read
    /// again 30 seconds later.
    /// </summary>
    public T? Reread<T>(JsonSerializerOptions? options = null)
        where T : class
    {
        if (_answer == Answer.Fresh)
        {
            return null;
        }

        var outcome = Look<T>(options, again: false, out var value, missingAfterRead: true);
        if (outcome != Outcome.Unread)
        {
            lock (_writeLock)
            {
                SetAnswer(outcome == Outcome.Read ? Answer.Read : Answer.Fresh);
            }
        }

        return outcome == Outcome.Read ? value : null;
    }

    /// <summary>
    /// Reads the file again while it is unread, outside every lock, and hands each outcome that ends the spell to
    /// <paramref name="settle"/>: the file's data and true once it reads, or null and false when it is believed missing
    /// or was broken and moved aside. The callback takes its store's lock and calls <see cref="Settle"/>. A file with no
    /// callback isn't read again.
    /// </summary>
    public void ReadAgainWith<T>(Action<T?, bool> settle, JsonSerializerOptions? options = null)
        where T : class
    {
        _readAgain = () =>
        {
            var outcome = Look<T>(options, again: true, out var value);
            AfterReadAgainRead?.Invoke(this);
            if (outcome != Outcome.Unread)
            {
                settle(value, outcome == Outcome.Read);
            }
        };
        Arm();
    }

    /// <summary>
    /// Records what a read again found, under the store's lock: the file read (its data swapped in), or a fresh start.
    /// False when it was settled meanwhile, or the file disposed: the caller then changes nothing. A read raises the
    /// written version to the store's latest, so a save snapshotted before the swap is dropped when it arrives.
    /// </summary>
    public bool Settle(bool read, long version)
    {
        lock (_writeLock)
        {
            if (_disposed || !Unread)
            {
                return false;
            }

            if (read)
            {
                _written = Math.Max(_written, version);
            }

            SetAnswer(read ? Answer.Read : Answer.Fresh);
            return true;
        }
    }

    /// <summary>
    /// Writes text serialized by the caller. <paramref name="sequence"/> orders the snapshots: an older one that arrives
    /// after a newer one was written is dropped. Returns false when the write failed, or was refused while the file is
    /// unread.
    /// </summary>
    public bool Write(string json, long sequence = 0)
    {
        lock (_writeLock)
        {
            if (Refused())
            {
                return false;
            }

            if (sequence != 0 && sequence <= _written)
            {
                return true; // a newer snapshot is already on disk
            }

            try
            {
                var tmp = Path + ".tmp";
                using (var fs = new FileStream(tmp, FileMode.Create, FileAccess.Write, FileShare.None))
                {
                    var bytes = Encoding.UTF8.GetBytes(json);
                    fs.Write(bytes, 0, bytes.Length);
                    fs.Flush(true); // on disk before it replaces the real file
                }

                File.Move(tmp, Path, true);
                _written = Math.Max(_written, sequence);
                return true;
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "DogEar: could not save {Path}", Path);
                return false;
            }
        }
    }

    /// <summary>Deletes the file. Returns false when it is still there (a failure, or refused while unread).</summary>
    public bool Delete()
    {
        lock (_writeLock)
        {
            if (Refused())
            {
                return false;
            }

            try
            {
                File.Delete(Path);
                return true;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                _logger.LogWarning(ex, "DogEar: could not delete {Path}", Path);
                return false;
            }
        }
    }

    /// <summary>Stops reading the file again. A read again already under way settles nothing after this.</summary>
    public void Dispose()
    {
        lock (_writeLock)
        {
            _disposed = true;
        }

        DataHold.Leave(this);
        lock (_timerLock)
        {
            _timer?.Dispose();
            _timer = null;
        }
    }

    // Makes the data folder (each read again does, before reading); false, logged, when it can't be made or reached.
    private bool MakeFolder()
    {
        try
        {
            System.IO.Directory.CreateDirectory(Directory);
            return true;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            Unreadable(ex, "its folder can't be made or reached");
            return false;
        }
    }

    // Reads the file by the read rule. Records the answers that keep it unread; a Read or a fresh start is returned for
    // the caller to record with the store's data. A broken file is moved aside here.
    private Outcome Look<T>(JsonSerializerOptions? options, bool again, out T? value, bool missingAfterRead = false)
        where T : class
    {
        value = null;
        if (!MakeFolder())
        {
            return KeepUnread(Answer.Unavailable);
        }

        var answer = StoredRead.Read(
            Path,
            stream =>
            {
                using var reader = new StreamReader(stream, Encoding.UTF8);
                return JsonSerializer.Deserialize<T>(reader.ReadToEnd(), options);
            },
            ex => ex is JsonException,
            out value,
            out var error);
        switch (answer)
        {
            case StoredAnswer.Read:
                return Outcome.Read;
            case StoredAnswer.Missing:
                if (again && Plugin.StandsAside)
                {
                    return GiveUp(); // the running copy may have moved it aside and saved its own
                }

                // After an unread answer (or, for Reread, a Read) only a second Missing in a row is believed.
                return _answer is Answer.Unavailable or Answer.CorruptKept || (missingAfterRead && _answer == Answer.Read)
                    ? KeepUnread(Answer.MissingOnce)
                    : Outcome.Fresh;
            case StoredAnswer.Corrupt:
                return Broken(error!, again);
            default:
                Unreadable(error, "it can't be read just now");
                return KeepUnread(Answer.Unavailable);
        }
    }

    // A broken file: kept for a person to look at (everyone's positions or edits may be in there), then a fresh start.
    // Not in a copy that stands aside, and not when it can't be moved: it stays unread.
    private Outcome Broken(Exception error, bool again)
    {
        if (Plugin.StandsAside)
        {
            _logger.LogWarning(error, "DogEar: {Path} is unreadable; this copy of the plugin stands aside and leaves it to the running copy", Path);
            KeepUnread(Answer.CorruptKept);
            return again ? GiveUp() : Outcome.Unread;
        }

        var kept = Path + ".unreadable-" + DateTime.UtcNow.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture);
        try
        {
            File.Move(Path, kept, false);
            _logger.LogWarning(error, "DogEar: {Path} is unreadable; kept it as {Kept} and started fresh", Path, kept);
            return Outcome.Fresh;
        }
        catch (Exception moveEx) when (moveEx is IOException or UnauthorizedAccessException)
        {
            Unreadable(moveEx, "it is broken and can't be moved aside");
            return KeepUnread(Answer.CorruptKept);
        }
    }

    private Outcome KeepUnread(Answer answer)
    {
        lock (_writeLock)
        {
            SetAnswer(answer);
        }

        return Outcome.Unread;
    }

    // A copy that stands aside stops reading a file it can't settle on: it stays unread, and nothing is written to it.
    private Outcome GiveUp()
    {
        lock (_timerLock)
        {
            _gaveUp = true;
        }

        return Outcome.Unread;
    }

    // Under _writeLock. The change is made under the hold's lock too, which decides whether it ended the hold.
    private void SetAnswer(Answer answer)
    {
        var wasUnread = Unread;
        DataHold.Change(() => _answer = answer);
        if (Unread)
        {
            Arm();
        }
        else if (wasUnread)
        {
            _loggedAt = DateTime.MinValue;
            _refusalLogged = false;
            _logger.LogInformation("DogEar: {Path} can be used again ({Answer})", Path, answer == Answer.Read ? "read" : "started fresh");
        }
    }

    // Under _writeLock. Logged once, not at each save while it lasts.
    private bool Refused()
    {
        if (!Unread)
        {
            return false;
        }

        if (!_refusalLogged)
        {
            _refusalLogged = true;
            _logger.LogError("DogEar: not saving {Path}: the file is there but couldn't be read, and a save would write over what it holds", Path);
        }

        return true;
    }

    // The error at the first failure, then once an hour while it lasts, not at every read again.
    private void Unreadable(Exception? error, string why)
    {
        var now = DateTime.UtcNow;
        if (now - _loggedAt < TimeSpan.FromHours(1))
        {
            return;
        }

        _loggedAt = now;
        _logger.LogError(error, "DogEar can't read {Path}: {Why}. Nothing is saved over it, and it is read again until it can be", Path, why);
    }

    // Sets the timer for the next read again, while the file is unread and has a store's callback. It fires once and is
    // set again after each try, so two reads never overlap, even when one hangs on a stalled mount.
    private void Arm()
    {
        lock (_timerLock)
        {
            if (_ticking || _disposed || _gaveUp || _readAgain is null || !Unread)
            {
                return;
            }

            var due = _tried || _answer == Answer.MissingOnce ? ReadAgainEvery : ReadAgainFirst;
            _timer ??= new Timer(_ => Tick(), null, Timeout.Infinite, Timeout.Infinite);
            _timer.Change(due, Timeout.InfiniteTimeSpan);
        }
    }

    private void Tick()
    {
        lock (_timerLock)
        {
            if (_disposed || _ticking)
            {
                return;
            }

            _ticking = true;
            _tried = true;
        }

        try
        {
            BeforeReadAgain?.Invoke(this);
            if (!_disposed)
            {
                _readAgain!();
            }
        }
        catch (Exception ex)
        {
            // Left in a timer's callback, an exception ends the process.
            _logger.LogError(ex, "DogEar: reading {Path} again failed; it is tried again", Path);
        }
        finally
        {
            lock (_timerLock)
            {
                _ticking = false;
            }

            Arm();
        }
    }

    private enum Outcome
    {
        Read,
        Fresh,
        Unread,
    }
}
