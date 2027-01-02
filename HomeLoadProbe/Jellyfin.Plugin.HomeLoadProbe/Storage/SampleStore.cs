using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Common.Configuration;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.HomeLoadProbe.Storage;

/// <summary>
/// The measurements, newest last, kept in samples.json in the plugin's data folder. Every save writes the whole file, to
/// a temporary one that then replaces it. A sample is on disk 2 s after it came, unless the saves wrote much lately
/// (<see cref="Allowance"/>). A stop saves what waits; a server that is killed loses it, and the Windows tray's Stop kills
/// (jellyfin-server-windows v12.4-202610261649, Jellyfin.Windows.Tray/TrayApplicationContext.cs:329-331).
/// </summary>
public sealed class SampleStore : IDisposable
{
    /// <summary>
    /// The most a sample may take, written out: a report can grow sixfold as it is (\u003C for each "&lt;").
    /// </summary>
    public const int MaxSampleBytes = 64 * 1024;

    /// <summary>
    /// The most the samples take together, in memory and in the file, whatever number is kept: the oldest go first. The
    /// default number, 1000, always fits.
    /// </summary>
    public const int MaxTotalBytes = 1024 * MaxSampleBytes;

    // A sample waits this long for its save, with those that come just after it.
    private static readonly TimeSpan Batch = TimeSpan.FromSeconds(2);

    // Saves are paid for with time (Cost), and may be this far ahead: 60 of them or 60 MB at once, whichever comes first,
    // and one or 1 MB a minute after that, but never with a longer wait than LongestWait, since a server that is killed
    // loses what waits. Home screens loaded one after another stay within it, with a file up to a few MB.
    private static readonly TimeSpan Allowance = TimeSpan.FromHours(1);

    // Between two saves, and between two tries of one that fails.
    private static readonly TimeSpan LongestWait = TimeSpan.FromMinutes(10);

    private readonly object _lock = new();
    private readonly object _writeLock = new();
    private readonly string _directory;
    private readonly ILogger<SampleStore> _logger;
    private Queue<byte[]> _samples = new(); // each one's JSON, as the file has it
    private readonly TimeProvider _time;
    private readonly ITimer _timer;
    private long _bytes;
    private bool _dirty; // a save waits, on the timer
    private volatile bool _known; // what the file holds is in _samples or was: until it has been read, or made here, it isn't written over
    private bool _keepAside; // the file holds something that isn't in _samples: the next save keeps it beside the new one
    private long? _length; // the file's, as it was last read or written here; null before that
    private int _failures; // tries in a row that failed
    private string? _failing; // what they failed at, once the log has it
    private TimeSpan _paidUntil; // the time the saves so far have used up, on Now's clock

    public SampleStore(IApplicationPaths paths, ILogger<SampleStore> logger, IHostApplicationLifetime lifetime)
        : this(Path.Combine(paths.PluginConfigurationsPath, "HomeLoadProbe"), logger)
    {
        // Dispose comes only once every open response has ended, a film playing on among them, or after .NET's 30 s
        // (HostOptions.ShutdownTimeout): Jellyfin.Server/Program.cs:258 waits for that, and :297 disposes (v12.4). That is
        // too late for whoever kills the server sooner (docker stop, after 10 s). On a thread of its own: the rest of the
        // stop waits for what is registered here.
        lifetime.ApplicationStopping.Register(() => Task.Run(Flush));
    }

    public SampleStore(string directory, ILogger<SampleStore> logger, TimeProvider? time = null)
    {
        _logger = logger;
        _time = time ?? TimeProvider.System;
        _directory = directory;
        FilePath = Path.Combine(directory, "samples.json");
        _timer = _time.CreateTimer(_ => Flush(), null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
        try
        {
            ReadFile();
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            TryAgain(ex, "read");
        }
    }

    public string FilePath { get; }

    public int Count
    {
        get
        {
            lock (_lock)
            {
                return _samples.Count;
            }
        }
    }

    // A clock that only moves on, whatever is done to the server's time.
    private TimeSpan Now => _time.GetElapsedTime(0);

    /// <summary>
    /// Keeps a sample, unless it is larger than <see cref="MaxSampleBytes"/> or can't be written (half of a surrogate
    /// pair, "\ud800", parses, but throws as it is written). It is written out here, not as the store saves: on the
    /// save's timer, a throw ended the whole server.
    /// </summary>
    /// <returns>Whether it was kept.</returns>
    public bool Add(JsonObject sample, int max)
    {
        byte[] json;
        try
        {
            json = Encoding.UTF8.GetBytes(sample.ToJsonString());
        }
        catch (InvalidOperationException)
        {
            return false;
        }

        if (json.Length > MaxSampleBytes)
        {
            return false;
        }

        lock (_lock)
        {
            _samples.Enqueue(json);
            _bytes += json.Length;
            TrimLocked(Math.Max(1, max));
            SaveSoonLocked();
        }

        return true;
    }

    /// <summary>
    /// A snapshot of the samples as one JSON array; null while the file can't be read, as it may hold more (the log says why).
    /// </summary>
    public string? ToJson()
    {
        if (!_known)
        {
            lock (_writeLock)
            {
                try
                {
                    ReadFile();
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    LogFirst(ex, "read");
                    return null;
                }
            }
        }

        byte[][] samples;
        lock (_lock)
        {
            samples = _samples.ToArray();
        }

        using var json = new MemoryStream();
        Write(json, samples);
        return Encoding.UTF8.GetString(json.GetBuffer(), 0, (int)json.Length);
    }

    /// <summary>Deletes every sample, and every file a save put aside.</summary>
    /// <returns>
    /// Whether the disk has none left either. If not, the log says why, and while the file still has the samples, so has the
    /// store.
    /// </returns>
    public bool Clear()
    {
        lock (_writeLock)
        {
            var all = DeleteBroken(); // first: on a full disk, they make room
            byte[][] deleted;
            lock (_lock)
            {
                deleted = _samples.ToArray();
            }

            try
            {
                WriteFile([], keep: false); // whatever the file holds goes, read or not
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Home Load Probe: could not clear {Path}", FilePath);
                return false;
            }

            lock (_lock)
            {
                _samples = new Queue<byte[]>(_samples.Except(deleted)); // the same arrays, not the same text: what came meanwhile stays
                _bytes = _samples.Sum(s => (long)s.Length);
                _paidUntil = TimeSpan.Zero; // a new start: only an administrator can
                _dirty = false;
                if (_samples.Count > 0)
                {
                    SaveSoonLocked();
                }
            }

            return all;
        }
    }

    // The timer, a stop and Dispose can all save, and Clear writes too. Each does so in its turn, with a snapshot taken in
    // it, so an older one never lands after a newer one, and the last save, as the server stops, waits for one under way.
    public void Flush()
    {
        lock (_writeLock)
        {
            var paidUntil = _paidUntil;
            var saving = false;
            try
            {
                ReadFile();
                byte[][] samples;
                lock (_lock)
                {
                    if (!_dirty)
                    {
                        return;
                    }

                    samples = _samples.ToArray();
                    _dirty = false;
                    saving = true;
                    _timer.Change(Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);

                    // Before the write: a sample that comes during it sets its save by this.
                    var paid = (_paidUntil > Now ? _paidUntil : Now) + Cost(_bytes);
                    var most = Now + Allowance + LongestWait;
                    _paidUntil = paid < most ? paid : most;
                }

                WriteFile(samples, keep: true);
            }
            catch (Exception ex)
            {
                lock (_lock)
                {
                    _paidUntil = paidUntil; // what failed isn't paid for: TryAgain has its own waits
                    _dirty |= saving;
                }

                TryAgain(ex, saving ? "save" : "read");
            }
        }
    }

    public void Dispose()
    {
        _timer.Dispose();
        Flush();
        if (_dirty)
        {
            _logger.LogWarning("Home Load Probe: {Path} could not be written as Jellyfin stopped: what changed since the last save is lost", FilePath);
        }
    }

    // A save is paid for with a minute for each MB it writes, and with one at least.
    private static TimeSpan Cost(long bytes) => TimeSpan.FromMinutes(Math.Max(1, bytes / (1024.0 * 1024)));

    // The samples as one JSON array.
    private static void Write(Stream to, byte[][] samples)
    {
        to.WriteByte((byte)'[');
        for (var i = 0; i < samples.Length; i++)
        {
            if (i > 0)
            {
                to.WriteByte((byte)',');
            }

            to.Write(samples[i]);
        }

        to.WriteByte((byte)']');
    }

    // A save that waits already stays as it is: the next sample never puts it off.
    private void SaveSoonLocked()
    {
        if (!_dirty)
        {
            _dirty = true;
            var wait = _paidUntil - Allowance - Now;
            _timer.Change(wait > Batch ? wait : Batch, Timeout.InfiniteTimeSpan);
        }
    }

    // Tries again by itself, as the sample may be the last for days: after a minute, then twice as long each time, up to
    // LongestWait.
    private void TryAgain(Exception ex, string what)
    {
        LogFirst(ex, what);
        lock (_lock)
        {
            _timer.Change(TimeSpan.FromMinutes(Math.Min(LongestWait.TotalMinutes, Math.Pow(2, _failures))), Timeout.InfiniteTimeSpan);
        }

        _failures++;
    }

    // Not each try: the first that fails to read, and the first that fails to save.
    private void LogFirst(Exception ex, string what)
    {
        if (_failing != what)
        {
            _failing = what;
            _logger.LogWarning(ex, "Home Load Probe: could not {What} {Path}", what, FilePath);
        }
    }

    private void ForgetFailures()
    {
        _failures = 0;
        _failing = null;
    }

    private void TrimLocked(int max)
    {
        while (_samples.Count > max || _bytes > MaxTotalBytes)
        {
            _bytes -= _samples.Dequeue().Length;
        }
    }

    // The first name beside the file that nothing has.
    private string FreeAside()
    {
        for (var number = 1; ; number++)
        {
            var aside = string.Create(CultureInfo.InvariantCulture, $"{FilePath}.{number}.broken");
            if (!Path.Exists(aside))
            {
                return aside;
            }
        }
    }

    private static void TryDelete(string path)
    {
        try
        {
            File.Delete(path);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // it stays until Clear, or until the next save writes over it
        }
    }

    // A link is left alone: whether the file it leads to is gone or only away (a disk not there yet) can't be told, and a
    // save would put a file in the link's place. The log says what to link instead.
    private void ThrowIfLink()
    {
        if (new FileInfo(FilePath).LinkTarget is { } target)
        {
            throw new IOException($"samples.json is a link, to {target}. Link its folder instead: nothing is read or saved through this one");
        }
    }

    // keep: whether an old file with more in it than the samples stays, beside the new one.
    private void WriteFile(byte[][] samples, bool keep)
    {
        ThrowIfLink();
        Directory.CreateDirectory(_directory); // deleted while the server runs, maybe
        var tmp = FilePath + ".tmp";
        var old = new FileInfo(FilePath);
        // Another length: not the one read or written here, but of a disk mounted over the folder since, or a copy put back.
        var aside = keep && old.Exists && (_keepAside || (_length is { } length && old.Length != length)) ? FreeAside() : null;
        try
        {
            File.Delete(tmp);
            long written;
            using (var file = CreateLikeTheOld(tmp))
            {
                Write(file, samples);
                written = file.Length;
                file.Flush(true); // on the disk before it replaces the old one, or a power cut could leave neither
            }

            if (aside is not null)
            {
                File.Replace(tmp, FilePath, aside);
            }
            else
            {
                File.Move(tmp, FilePath, true);
            }

            _length = written;
            _keepAside = false;
            _known = true;
            ForgetFailures();
        }
        catch
        {
            TryDelete(tmp); // up to 64 MB, on a disk that may be full
            if (aside is not null && File.Exists(FilePath))
            {
                TryDelete(aside); // a copy of what is still in its place, or each try would leave one more
            }
            else if (aside is not null && File.Exists(aside))
            {
                LogKept(aside); // Windows can stop half way: the next try finds no old file
            }

            throw;
        }

        if (aside is not null)
        {
            LogKept(aside);
        }
    }

    private void LogKept(string aside) => _logger.LogWarning("Home Load Probe: kept as {Aside}: a {Path} that couldn't be read in full, or that was put there since the last save", aside, FilePath);

    // With the permissions the old file has, from the start: it may be kept from other accounts. Its group and access list
    // can't be given to it here: in a folder of another group's, they are the folder's.
    private FileStream CreateLikeTheOld(string path)
    {
        var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write };
        if (OperatingSystem.IsWindows() || !File.Exists(FilePath))
        {
            return new FileStream(path, options);
        }

        var mode = File.GetUnixFileMode(FilePath) | UnixFileMode.UserRead | UnixFileMode.UserWrite; // or the next start can't read it
        options.UnixCreateMode = mode;
        var file = new FileStream(path, options);
        try
        {
            File.SetUnixFileMode(file.SafeFileHandle, mode); // what the system's usual limit took off
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // a disk that keeps no permissions
        }

        return file;
    }

    // Takes in what the file holds, once. A file that can't be read now (another program has it open, say) throws: it is
    // left as it is, and read before the first save. So is one that isn't there yet, should it come before that save.
    private void ReadFile()
    {
        if (_known)
        {
            return;
        }

        Directory.CreateDirectory(_directory);
        var kept = Load();
        if (_failing == "read")
        {
            ForgetFailures(); // read, or gone: another that can't be is logged
        }

        if (kept is null)
        {
            return;
        }

        lock (_lock)
        {
            _samples = new Queue<byte[]>(kept.Concat(_samples));
            _bytes = _samples.Sum(s => (long)s.Length);
            TrimLocked(int.MaxValue); // the next sample brings the number to keep
            _known = true;
            if (_keepAside)
            {
                SaveSoonLocked();
            }
        }
    }

    private bool DeleteBroken()
    {
        FileInfo[] files;
        try
        {
            files = new DirectoryInfo(_directory).GetFiles(Path.GetFileName(FilePath) + ".*.broken")
                .Where(f => f.Name.Split('.') is [_, _, var number, _] && int.TryParse(number, NumberStyles.None, CultureInfo.InvariantCulture, out _)).ToArray();
        }
        catch (DirectoryNotFoundException)
        {
            return true; // deleted while the server runs, and they with it
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _logger.LogWarning(ex, "Home Load Probe: could not look for measurements kept beside {Path}", FilePath);
            return false;
        }

        var all = true;
        foreach (var file in files)
        {
            try
            {
                file.Delete();
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                all = false;
                _logger.LogWarning(ex, "Home Load Probe: could not delete {File}", file.FullName);
            }
        }

        return all;
    }

    // The samples that can be read, up to where the file breaks off. Each one's bytes are cut out of the file as they are:
    // parsed into a document instead, a sample full of small values took 29 times its size. Null when there is no file.
    private List<byte[]>? Load()
    {
        var samples = new List<byte[]>();
        byte[] file;
        try
        {
            ThrowIfLink();
            file = File.ReadAllBytes(FilePath);
            _length = file.Length;
            if (file is [0xEF or 0xFE or 0xFF, ..])
            {
                file = Encoding.UTF8.GetBytes(File.ReadAllText(FilePath)); // a byte order mark: saved elsewhere
            }
        }
        catch (FileNotFoundException)
        {
            return null; // none yet
        }

        Exception? odd = null;
        try
        {
            // The file is one level deeper than its samples, each of which the parser took at up to 64 levels, its
            // default: at that default here, one such sample made the whole file unreadable.
            var reader = new Utf8JsonReader(file, new JsonReaderOptions { MaxDepth = 128 });
            reader.Read();
            if (reader.TokenType != JsonTokenType.StartArray)
            {
                throw new JsonException("Not a list of measurements");
            }

            while (reader.Read() && reader.TokenType != JsonTokenType.EndArray)
            {
                var start = (int)reader.TokenStartIndex;
                var isObject = reader.TokenType == JsonTokenType.StartObject;
                reader.Skip();
                if (isObject)
                {
                    samples.Add(file[start..(int)reader.BytesConsumed]);
                }
                else
                {
                    odd = new JsonException("Something else than a measurement at byte " + start.ToString(CultureInfo.InvariantCulture));
                }
            }

            reader.Read(); // throws when something follows the list
        }
        catch (JsonException ex)
        {
            odd = ex;
        }

        if (odd is not null)
        {
            _keepAside = true;
            _logger.LogWarning(odd, "Home Load Probe: only {Count} measurements could be read from {Path}; the next save keeps this file beside the new one", samples.Count, FilePath);
        }

        return samples;
    }
}
