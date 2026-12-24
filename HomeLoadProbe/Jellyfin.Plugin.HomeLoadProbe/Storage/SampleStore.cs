using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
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
    private readonly object _lock = new();
    private readonly object _writeLock = new();
    private readonly ILogger<SampleStore> _logger;
    private readonly List<string> _samples; // each one's JSON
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
    /// Keeps a sample. It is written out here, not as the store saves: one that can't be (half of a surrogate pair,
    /// "\ud800", parses but isn't written) throws to its caller. On the save's timer that ended the whole server.
    /// </summary>
    /// <exception cref="InvalidOperationException">The sample can't be written as JSON.</exception>
    public void Add(JsonObject sample, int max)
    {
        var json = sample.ToJsonString();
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
    }

    /// <summary>A snapshot of the samples as one JSON array.</summary>
    public string ToJson()
    {
        lock (_lock)
        {
            return "[" + string.Join(',', _samples) + "]";
        }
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
        string json;
        long version;
        lock (_lock)
        {
            if (!_dirty)
            {
                return;
            }

            json = ToJson();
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
                File.WriteAllText(tmp, json);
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

    private List<string> Load()
    {
        try
        {
            // The file is one level deeper than its samples, each of which the parser took at up to 64 levels, its
            // default: at that default here, one such sample made the whole file unreadable.
            var deeper = new JsonDocumentOptions { MaxDepth = 128 };
            if (File.Exists(FilePath) && JsonNode.Parse(File.ReadAllText(FilePath), documentOptions: deeper) is JsonArray array)
            {
                return array.OfType<JsonObject>().Select(o => o.ToJsonString()).ToList();
            }
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException or IOException)
        {
            _logger.LogWarning(ex, "Home Load Probe: {Path} is unreadable; starting fresh", FilePath);
        }

        return new List<string>();
    }
}
