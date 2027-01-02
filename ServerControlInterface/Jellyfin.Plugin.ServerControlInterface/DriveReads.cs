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
    private readonly List<Read> _reads = new(); // those under way, and the shared ones done that no look has taken

    /// <summary>Gets or sets how long a drive may say nothing before it is taken as not answering. Set by tests alone.</summary>
    public TimeSpan Silence { get; set; } = TimeSpan.FromSeconds(15);

    /// <summary>Reads something for this caller alone. Throws <see cref="DriveSilentException"/> when the drive doesn't answer.</summary>
    /// <param name="what">What is read: reads of the same thing make way for each other while the drive is silent.</param>
    /// <param name="work">The read, given what to call whenever it hears from the drive.</param>
    public async Task<T> ReadAsync<T>(string what, Func<Action, T> work)
    {
        Read? read;
        lock (_lock)
        {
            read = Begin(what, work, false);
        }

        while (read is { Work.IsCompleted: false })
        {
            var left = Silence - read.Quiet;
            if (left <= TimeSpan.Zero)
            {
                break;
            }

            await read.Work.WaitAsync(left).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        }

        return read is { Work.IsCompleted: true } ? await ((Task<T>)read.Work).ConfigureAwait(false) : throw new DriveSilentException();
    }

    /// <summary>
    /// Reads something once for everyone who asks meanwhile, also for a caller after one that gave up on it. Answers the
    /// read, done or failed; or null when it isn't done in time, and whether the drive is silent rather than slow.
    /// </summary>
    /// <param name="what">What is read.</param>
    /// <param name="work">The read, given what to call whenever it hears from the drive.</param>
    /// <param name="wait">The longest this caller waits.</param>
    /// <param name="keep">
    /// How long a read that was done too late for the callers that waited is kept for the next. Not one that failed, or whose
    /// drive was silent on the way: what it has may be from before the drive was mounted anew, or cut short by its end.
    /// </param>
    public async Task<(Task<T>? Done, bool Silent)> ShareAsync<T>(string what, Func<Action, T> work, TimeSpan wait, TimeSpan keep)
    {
        var asked = Stopwatch.GetTimestamp();
        List<Read> reads;
        lock (_lock)
        {
            _reads.RemoveAll(r => r.What == what && r.Work.IsCompleted && (r.Quiet > keep || r.WasSilent || !r.Work.IsCompletedSuccessfully));
            if (!_reads.Exists(r => r.What == what && (r.Work.IsCompleted || r.Quiet < Silence)))
            {
                Begin(what, work, true);
            }

            reads = _reads.FindAll(r => r.What == what);
        }

        while (true)
        {
            if (reads.FindLast(r => r.Work.IsCompleted) is { } done)
            {
                lock (_lock)
                {
                    _reads.Remove(done);
                }

                return ((Task<T>)done.Work, false);
            }

            var left = new[] { wait - Stopwatch.GetElapsedTime(asked), Silence - reads.Min(r => r.Quiet) }.Min();
            if (left <= TimeSpan.Zero)
            {
                return (null, reads.TrueForAll(r => r.Quiet >= Silence));
            }

            await ((Task)Task.WhenAny(reads.Select(r => r.Work))).WaitAsync(left).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        }
    }

    // Under the lock. Null while the drive is silent and it isn't time to try it again.
    private Read? Begin<T>(string what, Func<Action, T> work, bool shared)
    {
        var waiting = _reads.FindAll(r => r.What == what && !r.Work.IsCompleted);
        var silent = waiting.FindAll(r => r.Quiet >= Silence);
        if (silent.Count > 0)
        {
            var last = waiting.Max(r => r.Began);
            if (Stopwatch.GetElapsedTime(last) < Stopwatch.GetElapsedTime(silent.Min(r => r.Heard), last))
            {
                return null;
            }
        }

        var read = new Read { What = what, Silence = Silence };
        T Run()
        {
            try
            {
                var result = work(read.Hear);
                lock (_lock)
                {
                    // It answers again: those still waiting on it from before (a share since mounted anew) hold up no more.
                    _reads.RemoveAll(r => r.What == what && r.Began < read.Began && r.Quiet >= Silence && !r.Work.IsCompleted);
                }

                return result;
            }
            finally
            {
                read.Hear();
                if (!shared)
                {
                    lock (_lock)
                    {
                        _reads.Remove(read);
                    }
                }
            }
        }

        read.Work = Task.Factory.StartNew(Run, CancellationToken.None, TaskCreationOptions.LongRunning | TaskCreationOptions.DenyChildAttach, TaskScheduler.Default);
        _reads.Add(read);
        return read;
    }

    private sealed class Read
    {
        private long _heard = Stopwatch.GetTimestamp();

        public required string What { get; init; }

        public required TimeSpan Silence { get; init; }

        // Whether the drive was ever silent while it read.
        public bool WasSilent { get; private set; }

        public long Began { get; } = Stopwatch.GetTimestamp();

        public Task Work { get; set; } = Task.CompletedTask;

        // When it last heard from the drive; once done, when that was.
        public long Heard => Volatile.Read(ref _heard);

        public TimeSpan Quiet => Stopwatch.GetElapsedTime(Heard);

        public void Hear()
        {
            WasSilent |= Quiet >= Silence;
            Volatile.Write(ref _heard, Stopwatch.GetTimestamp());
        }
    }
}
