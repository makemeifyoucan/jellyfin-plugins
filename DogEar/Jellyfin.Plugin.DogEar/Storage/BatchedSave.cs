using System;
using System.Text.Json;
using System.Threading;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

namespace Jellyfin.Plugin.DogEar.Storage;

/// <summary>
/// Writes a store's data to its JSON file in batches rather than on every change: a change marks it dirty, and a timer
/// or <see cref="Flush"/> (playback stopping, shutdown) saves a snapshot. The snapshot is taken under the store's lock and
/// written outside it; <see cref="JsonFile.Write"/> drops an older snapshot that lands after a newer one. A write that
/// fails is tried again with the next save. Nothing is snapshotted or written while the file is unread
/// (<see cref="JsonFile.Unread"/>): the changes stay in memory, and <see cref="ReadAgainWith"/> settles them once the
/// file reads (the file's data wins) or is a fresh start (they are saved).
/// </summary>
public sealed class BatchedSave : IDisposable
{
    private readonly JsonFile _file;
    private readonly object _lock;
    private readonly Func<string> _serialize;
    private readonly Timer? _timer;
    private readonly ILogger _logger;
    private bool _dirty;
    private long _version;

    /// <param name="file">The store's file.</param>
    /// <param name="storeLock">The lock that guards the store's data; <paramref name="serialize"/> runs under it.</param>
    /// <param name="serialize">Serializes the store's data.</param>
    /// <param name="every">How often changes are saved; null to save only on <see cref="Flush"/>.</param>
    /// <param name="logger">The store's logger (none: nothing logged).</param>
    public BatchedSave(JsonFile file, object storeLock, Func<string> serialize, TimeSpan? every, ILogger? logger = null)
    {
        _file = file;
        _logger = logger ?? NullLogger.Instance;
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

            if (_file.Unread)
            {
                return false; // kept in memory (see the remarks): the file may hold everyone's data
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

    /// <summary>
    /// Reads the store's file again while it is unread (<see cref="JsonFile.ReadAgainWith"/>). Once it reads,
    /// <paramref name="swap"/> puts its data in place of the store's, under the store's lock: changes made meanwhile are
    /// dropped and logged (the file wins, R4 decision 1). Once it is a fresh start (believed missing, or broken and moved
    /// aside), the store keeps what it has and saves it at once. <paramref name="settled"/>, if given, runs after either,
    /// under the store's lock.
    /// </summary>
    public void ReadAgainWith<T>(Action<T?> swap, Action? settled = null, JsonSerializerOptions? options = null)
        where T : class
    {
        _file.ReadAgainWith<T>(
            (data, read) =>
            {
                lock (_lock)
                {
                    if (!_file.Unread)
                    {
                        return; // settled meanwhile
                    }

                    if (read)
                    {
                        swap(data);
                    }

                    if (!_file.Settle(read, _version))
                    {
                        return; // disposed meanwhile
                    }

                    settled?.Invoke();

                    if (read)
                    {
                        if (_dirty)
                        {
                            _logger.LogWarning("DogEar: {Path} reads again; changes made while it couldn't be read are dropped, the file's data kept", _file.Path);
                        }

                        _dirty = false;
                        return;
                    }

                    MarkDirty();
                }

                Flush(); // once the store's lock is let go, as every save
            },
            options);
    }

    /// <summary>Stops the timer, tries a last save, and stops reading the file again.</summary>
    public void Dispose()
    {
        _timer?.Dispose();
        Flush();
        _file.Dispose();
    }
}
