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
/// The measurements, newest last, kept in samples.json in the plugin's data folder. Writes are batched (at most one
/// every 2 s) and go to a temporary file that then replaces the real one.
/// </summary>
public sealed class SampleStore : IDisposable
{
    /// <summary>
    /// The most a sample may take, written out: with the number kept, what bounds the memory and the file, since a report
    /// can grow sixfold as it is written (\u003C for each "&lt;").
    /// </summary>
    public const int MaxSampleBytes = 64 * 1024;

    private readonly object _lock = new();
    private readonly object _writeLock = new();
    private readonly ILogger<SampleStore> _logger;
    private readonly List<byte[]> _samples; // each one's JSON, as the file has it
    private readonly Timer _timer;
    private bool _dirty;
    private long _version;
    private long _written;

    public SampleStore(IApplicationPaths paths, ILogger<SampleStore> logger)
        : this(Path.Combine(paths.PluginConfigurationsPath, "HomeLoadProbe"), logger)
    {
    }

    public SampleStore(string directory, ILogger<SampleStore> logger)
    {
        _logger = logger;
        Directory.CreateDirectory(directory);
        FilePath = Path.Combine(directory, "samples.json");
        _samples = Load();
        _timer = new Timer(_ => Flush(), null, Timeout.Infinite, Timeout.Infinite);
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
            json = Written(sample);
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
            _samples.Add(json);
            var extra = _samples.Count - Math.Max(1, max);
            if (extra > 0)
            {
                _samples.RemoveRange(0, extra);
            }

            _dirty = true;
            _version++;
        }

        _timer.Change(2000, Timeout.Infinite);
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
            _dirty = true;
            _version++;
        }

        Flush();
    }

    // The timer and Clear can both save: one write at a time, and an older snapshot never lands after a newer one.
    public void Flush()
    {
        byte[][] samples;
        long version;
        lock (_lock)
        {
            if (!_dirty)
            {
                return;
            }

            samples = _samples.ToArray();
            version = _version;
            _dirty = false;
        }

        lock (_writeLock)
        {
            if (version <= _written)
            {
                return;
            }

            try
            {
                var tmp = FilePath + ".tmp";
                using (var file = File.Create(tmp))
                {
                    Write(file, samples);
                }

                File.Move(tmp, FilePath, true);
                _written = version;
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

    private static byte[] Written(JsonObject sample) => Encoding.UTF8.GetBytes(sample.ToJsonString());

    // The samples as one JSON array, one by one: they may come to more than a string holds.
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

    private List<byte[]> Load()
    {
        try
        {
            // The file is one level deeper than its samples, each of which the parser took at up to 64 levels, its
            // default: at that default here, one such sample made the whole file unreadable.
            var deeper = new JsonDocumentOptions { MaxDepth = 128 };
            if (File.Exists(FilePath))
            {
                using var file = File.OpenRead(FilePath);
                if (JsonNode.Parse(file, documentOptions: deeper) is JsonArray array)
                {
                    return array.OfType<JsonObject>().Select(Written).ToList();
                }
            }
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException or IOException)
        {
            _logger.LogWarning(ex, "Home Load Probe: {Path} is unreadable; starting fresh", FilePath);
        }

        return new List<byte[]>();
    }
}
