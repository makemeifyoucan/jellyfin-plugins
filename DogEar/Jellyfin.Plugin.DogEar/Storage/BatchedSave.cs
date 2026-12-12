using System;
using System.Threading;

namespace Jellyfin.Plugin.DogEar.Storage;

/// <summary>
/// Writes a store's data to its JSON file in batches rather than on every change: a change marks it dirty, and a timer
/// or <see cref="Flush"/> (playback stopping, shutdown) saves a snapshot. The snapshot is taken under the store's lock and
/// written outside it; <see cref="JsonFile.Write"/> drops an older snapshot that lands after a newer one. A write that
/// fails is tried again with the next save.
/// </summary>
public sealed class BatchedSave : IDisposable
{
    private readonly JsonFile _file;
    private readonly object _lock;
    private readonly Func<string> _serialize;
    private readonly Timer? _timer;
    private bool _dirty;
    private long _version;

    /// <param name="file">The store's file.</param>
    /// <param name="storeLock">The lock that guards the store's data; <paramref name="serialize"/> runs under it.</param>
    /// <param name="serialize">Serializes the store's data.</param>
    /// <param name="every">How often changes are saved; null to save only on <see cref="Flush"/>.</param>
    public BatchedSave(JsonFile file, object storeLock, Func<string> serialize, TimeSpan? every)
    {
        _file = file;
        _lock = storeLock;
        _serialize = serialize;
        if (every is { } period)
        {
            _timer = new Timer(_ => Flush(), null, period, period);
        }
    }

    /// <summary>
    /// Gets a value indicating whether the store has changes not yet on disk: a write on its way, or a failed one,
    /// included. Read under the store's lock.
    /// </summary>
    public bool Dirty => _dirty;

    /// <summary>Notes a change to the store's data. Called under the store's lock.</summary>
    public void MarkDirty()
    {
        _dirty = true;
        _version++;
    }

    /// <summary>Writes the store's changes, if any. Returns false when the write failed (tried again with the next).</summary>
    public bool Flush()
    {
        string json;
        long version;
        lock (_lock)
        {
            if (!_dirty)
            {
                return true;
            }

            json = _serialize();
            version = _version;
        }

        // Dirty until a write of the latest changes works, so Dirty never reads clean while a write is on its way.
        if (!_file.Write(json, version))
        {
            return false;
        }

        lock (_lock)
        {
            if (_version == version)
            {
                _dirty = false;
            }
        }

        return true;
    }

    public void Dispose()
    {
        _timer?.Dispose();
        Flush();
    }
}
