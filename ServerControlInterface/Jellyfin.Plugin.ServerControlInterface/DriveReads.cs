using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Threading;
using System.Threading.Tasks;

namespace Jellyfin.Plugin.ServerControlInterface;

/// <summary>
/// Reads of a drive or share that may never answer (a network share gone away): nothing can end such a call, so each read
/// has a thread of its own, left behind once the drive has been silent for <see cref="Silence"/>. A slow drive isn't a
/// silent one: each read says when it hears from it (the Action it is given), and goes on for as long as it does.
/// Once a read of a thing was given up on, another of the same is begun only when as long again has passed as the drive had
/// been silent when the last was, or <see cref="Longest"/>, until one ends, however it ends. So the threads left stay few
/// (for each thing read, about ten in the first two hours, then one an hour), and a share mounted anew, whose old calls
/// never return, is still read again. What a read hears on the way doesn't end the wait for others: it may be the system's
/// own copy of a folder or a file's size.
/// </summary>
public sealed class DriveReads
{
    private readonly object _lock = new();
    private readonly Dictionary<string, (long Since, long Asked)> _silent = new(); // by thing: since when, and when last asked
    private readonly Dictionary<string, long> _ended = new(); // by thing: when a read of it last ended

    /// <summary>Gets how long a drive may say nothing before it is taken as not answering. Set by tests alone.</summary>
    public TimeSpan Silence { get; init; } = TimeSpan.FromSeconds(15);

    /// <summary>Gets the longest until a silent drive is asked again. Set by tests alone.</summary>
    public TimeSpan Longest { get; init; } = TimeSpan.FromHours(1);

    /// <summary>
    /// Reads something. Throws <see cref="DriveSilentException"/> when the drive doesn't answer. It takes no
    /// CancellationToken: nothing ends the read, and the wait for it is short.
    /// </summary>
    /// <param name="what">What is read: reads of the same thing make way for each other while the drive is silent.</param>
    /// <param name="work">The read, given what to call whenever it hears from the drive. A silent drive keeps what it holds on to.</param>
    /// <param name="silence">How long this one may hear nothing, when that isn't <see cref="Silence"/>.</param>
    public async Task<T> ReadAsync<T>(string what, Func<Action, T> work, TimeSpan? silence = null)
    {
        var began = Stopwatch.GetTimestamp();
        lock (_lock)
        {
            if (_silent.TryGetValue(what, out var silent))
            {
                var wait = Stopwatch.GetElapsedTime(silent.Since, silent.Asked);
                if (Stopwatch.GetElapsedTime(silent.Asked, began) < (wait < Longest ? wait : Longest))
                {
                    throw new DriveSilentException();
                }

                _silent[what] = (silent.Since, began);
            }
        }

        var heard = began;
        var done = Task.Factory.StartNew(() => Run(what, () => work(() => Volatile.Write(ref heard, Stopwatch.GetTimestamp()))), CancellationToken.None, TaskCreationOptions.LongRunning | TaskCreationOptions.DenyChildAttach, TaskScheduler.Default);
        while (!done.IsCompleted)
        {
            var last = Volatile.Read(ref heard);
            var left = (silence ?? Silence) - Stopwatch.GetElapsedTime(last);
            if (left <= TimeSpan.Zero)
            {
                lock (_lock)
                {
                    // Not when one ended since this began (this one just now, perhaps): the drive answers.
                    if (_ended.GetValueOrDefault(what) < began)
                    {
                        _silent.TryAdd(what, (last, began));
                    }
                }

                throw new DriveSilentException();
            }

            await ((Task)done).WaitAsync(left).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        }

        return await done.ConfigureAwait(false);
    }

    private T Run<T>(string what, Func<T> work)
    {
        try
        {
            return work();
        }
        finally
        {
            lock (_lock)
            {
                _silent.Remove(what); // done or failed, the drive answered
                _ended[what] = Stopwatch.GetTimestamp();
            }
        }
    }
}
