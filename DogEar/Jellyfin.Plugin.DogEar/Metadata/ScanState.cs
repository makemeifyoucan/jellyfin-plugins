using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Threading;
using MediaBrowser.Common.Configuration;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Remembers work that found nothing, so scans don't repeat it: books no source could match (retried after
/// <see cref="RetryAfter"/>, or at once when their title or author changes) and files already checked for chapter
/// side-cars (checked again when the file or its folder changes). Without this every library scan would search the
/// web again for every unmatched book. Kept in plugins/configurations/Audiobooks/scan-state.json.
/// </summary>
public sealed class ScanState : IDisposable
{
    public static TimeSpan RetryAfter { get; set; } = TimeSpan.FromDays(7);

    private readonly object _lock = new();
    private readonly Storage.JsonFile _file;
    private readonly Timer _saveTimer;
    private Data _data;
    private bool _dirty;
    private long _version;

    public ScanState(IApplicationPaths paths, ILogger<ScanState> logger)
    {
        _file = new Storage.JsonFile(paths, "scan-state.json", logger);
        _data = _file.Read<Data>() ?? new Data();
        _data.Tried = new Dictionary<string, DateTime>(_data.Tried ?? new(), StringComparer.Ordinal);
        _data.Chapters ??= new();
        _saveTimer = new Timer(_ => Flush(), null, TimeSpan.FromSeconds(30), TimeSpan.FromSeconds(30));
    }

    /// <summary>True when this exact book (key, title and author) was tried without result within the retry period.</summary>
    public bool TriedRecently(string bookKey)
    {
        lock (_lock)
        {
            return _data.Tried.TryGetValue(bookKey, out var when) && DateTime.UtcNow - when < RetryAfter;
        }
    }

    public void MarkTried(string bookKey, bool complete)
    {
        lock (_lock)
        {
            if (complete)
            {
                if (_data.Tried.Remove(bookKey))
                {
                    MarkDirty();
                }
            }
            else
            {
                _data.Tried[bookKey] = DateTime.UtcNow;
                MarkDirty();
            }
        }
    }

    /// <summary>True when the file was already checked for chapters in this state (same stamp).</summary>
    public bool ChaptersChecked(Guid fileId, string stamp)
    {
        lock (_lock)
        {
            return _data.Chapters.TryGetValue(fileId, out var s) && s == stamp;
        }
    }

    public void MarkChaptersChecked(Guid fileId, string stamp)
    {
        lock (_lock)
        {
            if (!_data.Chapters.TryGetValue(fileId, out var s) || s != stamp)
            {
                _data.Chapters[fileId] = stamp;
                MarkDirty();
            }
        }
    }

    /// <summary>
    /// Forgets books and files that are no longer in the library, so the file doesn't grow forever. Run after a full
    /// pass over the library.
    /// </summary>
    public int Prune(ICollection<string> bookKeys, ICollection<Guid> fileIds)
    {
        lock (_lock)
        {
            var removed = 0;
            foreach (var key in _data.Tried.Keys.Where(k => !bookKeys.Contains(k[..Math.Max(0, k.IndexOf('|', StringComparison.Ordinal))])).ToList())
            {
                removed += _data.Tried.Remove(key) ? 1 : 0;
            }

            foreach (var id in _data.Chapters.Keys.Where(id => !fileIds.Contains(id)).ToList())
            {
                removed += _data.Chapters.Remove(id) ? 1 : 0;
            }

            if (removed > 0)
            {
                MarkDirty();
            }

            return removed;
        }
    }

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

            json = JsonSerializer.Serialize(_data);
            version = _version;
            _dirty = false;
        }

        if (!_file.Write(json, version))
        {
            lock (_lock)
            {
                _dirty = true;
            }
        }
    }

    public void Dispose()
    {
        _saveTimer.Dispose();
        Flush();
    }

    private void MarkDirty()
    {
        _dirty = true;
        _version++;
    }

    private sealed class Data
    {
        public Dictionary<string, DateTime> Tried { get; set; } = new(StringComparer.Ordinal);

        public Dictionary<Guid, string> Chapters { get; set; } = new();
    }
}
