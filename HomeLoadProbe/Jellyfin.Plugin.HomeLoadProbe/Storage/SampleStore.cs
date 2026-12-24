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
    private const string CouldNotSave = "Home Load Probe: could not save {Path}";

    private readonly object _lock = new();
    private readonly object _writeLock = new();
    private readonly ILogger<SampleStore> _logger;
    private readonly List<JsonObject> _samples;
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

    public void Add(JsonObject sample, int max)
    {
        lock (_lock)
        {
            _samples.Add(sample);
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
            return new JsonArray(_samples.Select(s => (JsonNode)s.DeepClone()).ToArray()).ToJsonString();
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
    // Nothing is thrown: on the timer's thread, that would end the whole server.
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

            try
            {
                json = ToJson();
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, CouldNotSave, FilePath);
                return; // still dirty: try again with the next save
            }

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
                _logger.LogWarning(ex, CouldNotSave, FilePath);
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

    private List<JsonObject> Load()
    {
        try
        {
            if (File.Exists(FilePath) && JsonNode.Parse(File.ReadAllText(FilePath)) is JsonArray array)
            {
                return array.OfType<JsonObject>().Select(o => (JsonObject)o.DeepClone()).ToList();
            }
        }
        catch (Exception ex) when (ex is JsonException or IOException)
        {
            _logger.LogWarning(ex, "Home Load Probe: {Path} is unreadable; starting fresh", FilePath);
        }

        return new List<JsonObject>();
    }
}
