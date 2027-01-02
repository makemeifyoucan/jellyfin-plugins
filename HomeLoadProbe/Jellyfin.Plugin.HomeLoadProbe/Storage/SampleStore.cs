using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using MediaBrowser.Common.Configuration;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.HomeLoadProbe.Storage;

/// <summary>
/// The measurements, newest last, kept in samples.json in the plugin's data folder. Every save writes the whole file, to
/// a temporary one that then replaces it. A sample is on disk 2 s after it came, unless the saves wrote much lately
/// (<see cref="Allowance"/>). A stop saves what waits; a server that is killed loses it, and the Windows tray's Stop kills
/// (jellyfin-server-windows, TrayApplicationContext.cs:329-331).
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

    // A save or a read that failed is tried again after this.
    private static readonly TimeSpan Retry = TimeSpan.FromMinutes(1);

    // What the saves write is paid for with time, a minute for each MB (Cost), and they may be this far ahead: an hour's
    // worth, 60 MB, at once, and 1 MB a minute after that. Home screens loaded one after another stay well within it.
    private static readonly TimeSpan Allowance = TimeSpan.FromHours(1);

    private readonly object _lock = new();
    private readonly object _writeLock = new();
    private readonly ILogger<SampleStore> _logger;
    private readonly Queue<byte[]> _samples = new(); // each one's JSON, as the file has it
    private readonly TimeProvider _time;
    private readonly ITimer _timer;
    private long _bytes;
    private bool _dirty;
    private bool _read; // what the file held is in _samples: until then it is never written over
    private bool _failing; // the last save or read failed, and the log says so
    private bool _saveWaits; // the timer runs
    private TimeSpan _paidUntil; // the time the saves so far have used up, on Now's clock

    public SampleStore(IApplicationPaths paths, ILogger<SampleStore> logger)
        : this(Path.Combine(paths.PluginConfigurationsPath, "HomeLoadProbe"), logger)
    {
    }

    public SampleStore(string directory, ILogger<SampleStore> logger, TimeProvider? time = null)
    {
        _logger = logger;
        _time = time ?? TimeProvider.System;
        Directory.CreateDirectory(directory);
        FilePath = Path.Combine(directory, "samples.json");
        _timer = _time.CreateTimer(_ => Flush(), null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
        try
        {
            ReadFile();
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            Failed(ex, "read");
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
            _dirty = true;
            SaveAfterLocked(Batch);
        }

        return true;
    }

    /// <summary>A snapshot of the samples as one JSON array.</summary>
    public string ToJson()
    {
        byte[][] samples;
        lock (_lock)
        {
            samples = _samples.ToArray();
        }

        using var json = new MemoryStream();
        Write(json, samples);
        return Encoding.UTF8.GetString(json.GetBuffer(), 0, (int)json.Length);
    }

    public void Clear()
    {
        lock (_lock)
        {
            _samples.Clear();
            _bytes = 0;
            _dirty = true;
            _read = true; // whatever the file holds goes too
            _paidUntil = TimeSpan.Zero; // a new start: only an administrator can
        }

        Flush();
    }

    // The timer, Clear and Dispose can all save. Each takes its snapshot in its turn to write, so an older one never lands
    // after a newer one, and the last save, as the server stops, waits for one still under way.
    public void Flush()
    {
        lock (_writeLock)
        {
            try
            {
                lock (_lock)
                {
                    // This save takes what the timer waited for.
                    _timer.Change(Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
                    _saveWaits = false;
                }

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
                    _paidUntil = (_paidUntil > Now ? _paidUntil : Now) + Cost(_bytes);
                }

                WriteFile(samples);
                _failing = false;
            }
            catch (Exception ex)
            {
                Failed(ex, "save");
            }
        }
    }

    public void Dispose()
    {
        _timer.Dispose();
        Flush();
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

    // Starts the timer for a save this soon, or once the saves so far are paid for, unless one waits already: the next
    // sample never puts it off.
    private void SaveAfterLocked(TimeSpan soonest)
    {
        if (!_saveWaits)
        {
            _saveWaits = true;
            var wait = _paidUntil - Allowance - Now;
            _timer.Change(wait > soonest ? wait : soonest, Timeout.InfiniteTimeSpan);
        }
    }

    // Tried again by itself: the sample may be the last for days. Logged once, until a save works again.
    private void Failed(Exception ex, string what)
    {
        if (!_failing)
        {
            _failing = true;
            _logger.LogWarning(ex, "Home Load Probe: could not {What} {Path}; trying again until it works", what, FilePath);
        }

        lock (_lock)
        {
            _dirty = true;
            SaveAfterLocked(Retry);
        }
    }

    private void TrimLocked(int max)
    {
        while (_samples.Count > max || _bytes > MaxTotalBytes)
        {
            _bytes -= _samples.Dequeue().Length;
        }
    }

    // The file itself when samples.json is a link to it: a save would put a file in the link's place. LinkTarget is asked
    // first because ResolveLinkTarget throws when there is no file; for a link it gives one (the "!").
    private string RealPath() => new FileInfo(FilePath).LinkTarget is null ? FilePath : File.ResolveLinkTarget(FilePath, true)!.FullName;

    private void WriteFile(byte[][] samples)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(FilePath)!); // deleted while the server runs, maybe
        var path = RealPath();
        var tmp = path + ".tmp";
        try
        {
            using (var file = File.Create(tmp))
            {
                Write(file, samples);
                file.Flush(true); // on the disk before it replaces the old one, or a power cut could leave neither
            }

            File.Move(tmp, path, true);
        }
        catch
        {
            try
            {
                File.Delete(tmp); // up to 64 MB, on a disk that may be full
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                // the next save writes over it
            }

            throw;
        }
    }

    // Takes in what the file holds, once. One that can't be read now (another program has it open, say) throws: it is left
    // as it is, and read before the first save.
    private void ReadFile()
    {
        if (_read)
        {
            return;
        }

        var kept = Load();
        lock (_lock)
        {
            if (_read)
            {
                return; // cleared meanwhile
            }

            var since = _samples.ToArray();
            _samples.Clear();
            foreach (var sample in kept.Concat(since))
            {
                _samples.Enqueue(sample);
            }

            _bytes = _samples.Sum(s => (long)s.Length);
            TrimLocked(int.MaxValue);
            _read = true;
        }
    }

    // Each sample's bytes are cut out of the file as they are. Parsed into a document instead, a sample full of small
    // values took 29 times its size.
    private List<byte[]> Load()
    {
        var samples = new List<byte[]>();
        var path = RealPath();
        try
        {
            ReadOnlySpan<byte> json = File.ReadAllBytes(path);
            if (json is [0xEF or 0xFE or 0xFF, ..])
            {
                json = Encoding.UTF8.GetBytes(File.ReadAllText(path)); // a byte order mark: saved elsewhere
            }

            // The file is one level deeper than its samples, each of which the parser took at up to 64 levels, its
            // default: at that default here, one such sample made the whole file unreadable.
            var reader = new Utf8JsonReader(json, new JsonReaderOptions { MaxDepth = 128 });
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
                    samples.Add(json[start..(int)reader.BytesConsumed].ToArray());
                }
            }

            return samples;
        }
        catch (FileNotFoundException)
        {
            return samples; // none yet
        }
        catch (JsonException ex)
        {
            var aside = path + ".broken";
            File.Move(path, aside, true);
            _logger.LogWarning(ex, "Home Load Probe: {Path} holds no measurements that can be read; starting fresh, and keeping it as {Aside}", path, aside);
            return new List<byte[]>();
        }
    }
}
