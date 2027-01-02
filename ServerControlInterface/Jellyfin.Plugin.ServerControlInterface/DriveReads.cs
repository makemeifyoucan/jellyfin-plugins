using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;

namespace Jellyfin.Plugin.ServerControlInterface;

/// <summary>
/// Reads of a drive or share that may never answer (a network share gone away): nothing can end such a call, so each read
/// has a thread of its own, left behind once the drive has been silent for <see cref="Silence"/>. A slow drive isn't a
/// silent one: each read says when it hears from it (the Action it is given), and goes on for as long as it does.
/// While a read of a thing waits on a silent drive, another of the same is begun only once as long again has passed as the
/// drive had been silent when the last was: a day's silence leaves about a dozen threads, however often someone looks, and a
/// share mounted anew, whose old calls never return, is still read again.
/// </summary>
public sealed class DriveReads
{
    private readonly object _lock = new();
    private readonly List<Read> _reads = new(); // those under way

    /// <summary>Gets how long a drive may say nothing before it is taken as not answering. Set by tests alone.</summary>
    public TimeSpan Silence { get; init; } = TimeSpan.FromSeconds(15);

    /// <summary>Reads something. Throws <see cref="DriveSilentException"/> when the drive doesn't answer.</summary>
    /// <param name="what">What is read: reads of the same thing make way for each other while the drive is silent.</param>
    /// <param name="work">The read, given what to call whenever it hears from the drive. A silent drive keeps what it holds on to.</param>
    public async Task<T> ReadAsync<T>(string what, Func<Action, T> work)
    {
        var (read, done) = Begin(what, work);
        while (!done.IsCompleted)
        {
            var left = Silence - read.Quiet;
            if (left <= TimeSpan.Zero)
            {
                throw new DriveSilentException();
            }

            await ((Task)done).WaitAsync(left).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        }

        return await done.ConfigureAwait(false);
    }

    private (Read Read, Task<T> Done) Begin<T>(string what, Func<Action, T> work)
    {
        lock (_lock)
        {
            var waiting = _reads.FindAll(r => r.What == what);
            var silent = waiting.FindAll(r => r.Quiet >= Silence);
            if (silent.Count > 0)
            {
                var last = waiting.Max(r => r.Began);
                if (Stopwatch.GetElapsedTime(last) < Stopwatch.GetElapsedTime(silent.Min(r => r.Heard), last))
                {
                    throw new DriveSilentException();
                }
            }

            var read = new Read(what);
            _reads.Add(read);
            return (read, Task.Factory.StartNew(() => Run(read, work), CancellationToken.None, TaskCreationOptions.LongRunning | TaskCreationOptions.DenyChildAttach, TaskScheduler.Default));
        }
    }

    private T Run<T>(Read read, Func<Action, T> work)
    {
        try
        {
            var result = work(read.Hear);
            lock (_lock)
            {
                // It answers again: those still waiting on it from before (a share since mounted anew) hold up no more.
                _reads.RemoveAll(r => r.What == read.What && r.Began < read.Began && r.Quiet >= Silence);
            }

            return result;
        }
        finally
        {
            lock (_lock)
            {
                _reads.Remove(read);
            }
        }
    }

    private sealed class Read(string what)
    {
        private long _heard = Stopwatch.GetTimestamp();

        public string What { get; } = what;

        public long Began { get; } = Stopwatch.GetTimestamp();

        // When it last heard from the drive.
        public long Heard => Volatile.Read(ref _heard);

        public TimeSpan Quiet => Stopwatch.GetElapsedTime(Heard);

        public void Hear() => Volatile.Write(ref _heard, Stopwatch.GetTimestamp());
    }
}
