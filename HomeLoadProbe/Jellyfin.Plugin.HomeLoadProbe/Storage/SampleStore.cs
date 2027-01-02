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
/// a temporary one that then replaces it, so the larger it is, the longer the next save waits (<see cref="GapAfter"/>).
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

    // After a quiet time a sample is saved this soon, with those that come just after it.
    private static readonly TimeSpan Batch = TimeSpan.FromSeconds(2);

    private readonly object _lock = new();
    private readonly object _writeLock = new();
    private readonly ILogger<SampleStore> _logger;
    private readonly Queue<byte[]> _samples; // each one's JSON, as the file has it
    private readonly TimeProvider _time;
    private readonly ITimer _timer;
    private long _bytes;
    private bool _dirty;
    private bool _saveWaits; // the timer runs: only with something to save
    private long _lastSave;
    private TimeSpan _gap; // from the last save to the next; none before the first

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
        _samples = new Queue<byte[]>(Load());
        _bytes = _samples.Sum(s => (long)s.Length);
        _timer = _time.CreateTimer(_ => Flush(), null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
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

    /// <summary>
    /// How long after a save of this size the next one may come: a minute, and a minute for each MB. However often
    /// samples come, the saves then write about 1 MB a minute at most, and a save that waits is never put off by the
    /// next sample. Only a server that is killed loses what waits: a stop saves it.
    /// </summary>
    public static TimeSpan GapAfter(long bytes) => TimeSpan.FromMinutes(Math.Max(1, bytes / (1024.0 * 1024)));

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
            while (_samples.Count > Math.Max(1, max) || _bytes > MaxTotalBytes)
            {
                _bytes -= _samples.Dequeue().Length;
            }

            _dirty = true;
            if (!_saveWaits)
            {
                _saveWaits = true;
                var wait = _gap - _time.GetElapsedTime(_lastSave);
                _timer.Change(wait > Batch ? wait : Batch, Timeout.InfiniteTimeSpan);
            }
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
        }

        Flush();
    }

    // The timer, Clear and Dispose can all save. Each takes its snapshot in its turn to write, so an older one never lands
    // after a newer one, and the last save, as the server stops, waits for one still under way.
    public void Flush()
    {
        lock (_writeLock)
        {
            byte[][] samples;
            lock (_lock)
            {
                if (!_dirty)
                {
                    return;
                }

                samples = _samples.ToArray();
                _dirty = false;

                // This save takes what the timer waited for: after Clear, the next sample waits by the empty file's size.
                _timer.Change(Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
                _saveWaits = false;
                _lastSave = _time.GetTimestamp();
                _gap = GapAfter(_bytes);
            }

            try
            {
                var tmp = FilePath + ".tmp";
                using (var file = File.Create(tmp))
                {
                    Write(file, samples);
                }

                File.Move(tmp, FilePath, true);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "Home Load Probe: could not save {Path}", FilePath);
                lock (_lock)
                {
                    _dirty = true; // try again with the next save
                }
            }
        }
    }

    public void Dispose()
    {
        _timer.Dispose();
        Flush();
    }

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

    // Each sample's bytes are cut out of the file as they are. Parsed into a document instead, a sample full of small
    // values took 29 times its size.
    private List<byte[]> Load()
    {
        var samples = new List<byte[]>();
        if (!File.Exists(FilePath))
        {
            return samples;
        }

        try
        {
            ReadOnlySpan<byte> json = File.ReadAllBytes(FilePath);
            if (json is [0xEF or 0xFE or 0xFF, ..])
            {
                json = Encoding.UTF8.GetBytes(File.ReadAllText(FilePath)); // a byte order mark: saved elsewhere
            }

            // The file is one level deeper than its samples, each of which the parser took at up to 64 levels, its
            // default: at that default here, one such sample made the whole file unreadable.
            var reader = new Utf8JsonReader(json, new JsonReaderOptions { MaxDepth = 128 });
            reader.Read();
            if (reader.TokenType != JsonTokenType.StartArray)
            {
                return samples;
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
        catch (Exception ex) when (ex is JsonException or IOException)
        {
            _logger.LogWarning(ex, "Home Load Probe: {Path} is unreadable; starting fresh", FilePath);
            return new List<byte[]>();
        }
    }
}
