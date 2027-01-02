using System;
using System.Threading.Tasks;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ServerControlInterface;

/// <summary>
/// Saves a state to its file (<see cref="JsonStateFile"/>) aside from those who change or read it: a drive can hold a write
/// up for as long as it likes, so none is made under the owner's lock. One write at a time; one that finds the state changed
/// since is followed by another, so the file ends with the newest state, and a drive that hangs holds one thread.
/// </summary>
/// <typeparam name="T">The state as it is saved.</typeparam>
public sealed class StateFile<T>
    where T : class
{
    private readonly object _lock = new(); // can be taken under the owner's; the owner's never under it
    private readonly string _path;
    private readonly Func<T> _copy;
    private readonly ILogger _logger;
    private Task _saving = Task.CompletedTask;
    private bool _changed; // since the write under way took its copy
    private DateTime? _sinceUtc;
    private DateTime? _failedUtc;
    private T? _written;

    /// <summary>Initializes a new instance of the <see cref="StateFile{T}"/> class.</summary>
    /// <param name="path">The file.</param>
    /// <param name="written">What it holds now, or null.</param>
    /// <param name="copy">Takes a copy of the state to write, under the owner's lock.</param>
    /// <param name="logger">Told when a write fails.</param>
    public StateFile(string path, T? written, Func<T> copy, ILogger logger)
    {
        _path = path;
        _written = written;
        _copy = copy;
        _logger = logger;
    }

    /// <summary>Gets what the file holds, or null when nothing was read or written.</summary>
    public T? Written
    {
        get
        {
            lock (_lock)
            {
                return _written;
            }
        }
    }

    /// <summary>Gets since when a save is under way, or null.</summary>
    public DateTime? SavingSinceUtc
    {
        get
        {
            lock (_lock)
            {
                return _sinceUtc;
            }
        }
    }

    /// <summary>Gets when the save of the last change failed, or null. It stays while that is tried again.</summary>
    public DateTime? FailedUtc
    {
        get
        {
            lock (_lock)
            {
                return _failedUtc;
            }
        }
    }

    /// <summary>
    /// Saves the state, which has changed; under the owner's lock or not. The task ends once the state as it is now, or a
    /// newer one, has been written or couldn't be (logged, and told by <see cref="FailedUtc"/>: the task never fails).
    /// </summary>
    public Task SaveAsync()
    {
        lock (_lock)
        {
            _failedUtc = null;
            return StartAsync();
        }
    }

    /// <summary>Tries a save that failed again, once it is <paramref name="after"/> ago.</summary>
    public void Retry(TimeSpan after)
    {
        lock (_lock)
        {
            if (_failedUtc is { } failed && _sinceUtc is null && DateTime.UtcNow - failed >= after)
            {
                _ = StartAsync();
            }
        }
    }

    // Under the lock.
    private Task StartAsync()
    {
        _changed = true;
        if (_sinceUtc is null)
        {
            _sinceUtc = DateTime.UtcNow;
            _saving = Task.Run(Write);
        }

        return _saving;
    }

    private void Write()
    {
        while (true)
        {
            lock (_lock)
            {
                _changed = false;
            }

            var state = _copy();
            var written = JsonStateFile.Write(_path, state, _logger);
            lock (_lock)
            {
                _written = written ? state : _written;
                if (!_changed)
                {
                    _failedUtc = written ? null : DateTime.UtcNow;
                    _sinceUtc = null;
                    return;
                }
            }
        }
    }
}
