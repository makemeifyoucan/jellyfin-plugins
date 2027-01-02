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
/// (for each thing read, those asked for before the first was given up on, about ten in two hours, then one an hour), and a share mounted anew, whose old calls
/// never return, is still read again. What a read hears on the way doesn't end the wait for others: it may be the system's
/// own copy of a folder or a file's size.
/// </summary>
public sealed class DriveReads
{
    private readonly object _lock = new();
    private readonly Dictionary<string, Thing> _things = new(); // by what is read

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
        Thing? thing;
        long began;
        lock (_lock)
        {
            if (!_things.TryGetValue(what, out thing))
            {
                _things[what] = thing = new Thing();
            }

            began = Stopwatch.GetTimestamp();
            if (thing.IsSilent)
            {
                var wait = Stopwatch.GetElapsedTime(thing.SilentSince, thing.Asked);
                if (Stopwatch.GetElapsedTime(thing.Asked, began) < (wait < Longest ? wait : Longest))
                {
                    throw new DriveSilentException();
                }
            }

            thing.Asked = began;
            thing.Reads++;
        }

        var heard = began;
        var done = Task.Factory.StartNew(() => Run(what, thing, () => work(() => Volatile.Write(ref heard, Stopwatch.GetTimestamp()))), CancellationToken.None, TaskCreationOptions.LongRunning | TaskCreationOptions.DenyChildAttach, TaskScheduler.Default);
        while (!done.IsCompleted)
        {
            var last = Volatile.Read(ref heard);
            var left = (silence ?? Silence) - Stopwatch.GetElapsedTime(last);
            if (left <= TimeSpan.Zero)
            {
                lock (_lock)
                {
                    if (!thing.IsSilent)
                    {
                        thing.SilentSince = last; // still not silent when one ended after that (this one just now, perhaps)
                    }
                }

                throw new DriveSilentException();
            }

            await ((Task)done).WaitAsync(left).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        }

        return await done.ConfigureAwait(false);
    }

    private T Run<T>(string what, Thing thing, Func<T> work)
    {
        try
        {
            return work();
        }
        finally
        {
            lock (_lock)
            {
                thing.Ended = Stopwatch.GetTimestamp();
                if (--thing.Reads == 0) // none waits on a silent drive
                {
                    _things.Remove(what);
                }
            }
        }
    }

    private sealed class Thing
    {
        // Those under way, the ones left behind too.
        public int Reads { get; set; }

        // When a read of it was last begun.
        public long Asked { get; set; }

        // When one last ended: done or failed, the drive answered.
        public long Ended { get; set; }

        // When the drive was last heard from, as one was given up on.
        public long SilentSince { get; set; }

        public bool IsSilent => SilentSince > Ended;
    }
}
