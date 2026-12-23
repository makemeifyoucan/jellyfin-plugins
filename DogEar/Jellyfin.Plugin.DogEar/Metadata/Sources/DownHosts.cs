using System;
using System.Diagnostics;
using System.Threading.Tasks;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// The hosts (the sources' and their covers') that have stopped answering: two requests in a row, the second sent after
/// the first had waited out <see cref="SourceBase.RequestTimeout"/> and within five minutes of it, did so. They aren't asked
/// for five minutes after the last one, so DogEar's own scan doesn't wait that long again for each book. Two, as a single
/// slow answer says little, and the books passed over aren't asked for again until the next day's run
/// (<see cref="BookProcessor"/>). An answer of any kind clears a host, and so does whatever is to ask again
/// (<see cref="AskAgain"/>): an admin's search or pick, and the scheduled run.
/// </summary>
public static class DownHosts
{
    // How many times in a row, and when the last of them was noted (a Stopwatch timestamp).
    private static readonly Storage.ExpiringCache<string, (int Times, long Last)> TimedOut = new(TimeSpan.FromMinutes(5), 1000, StringComparer.OrdinalIgnoreCase);
    private static readonly object Counting = new();

    /// <summary>Whether the host isn't to be asked now.</summary>
    public static bool Has(string host) => TimedOut.TryGet(host, out var row) && row.Times >= 2;

    /// <summary>Ends a request to a host that isn't to be asked now, as one past the timeout ends.</summary>
    public static void ThrowIfDown(string host)
    {
        if (Has(host))
        {
            throw new TaskCanceledException($"{host} isn't asked: it has just timed out twice", new TimeoutException());
        }
    }

    /// <summary>
    /// Notes that a request to the host timed out. One sent (<paramref name="sentAt"/>, a Stopwatch timestamp) before the
    /// last was noted waited out the same silence, and doesn't count again: Open Library is asked two things at once.
    /// </summary>
    public static void AddTimeout(string host, long sentAt)
    {
        lock (Counting)
        {
            var known = TimedOut.TryGet(host, out var row);
            if (!known || sentAt >= row.Last)
            {
                TimedOut.Set(host, (known ? row.Times + 1 : 1, Stopwatch.GetTimestamp()));
            }
        }
    }

    /// <summary>Notes that the host answered, whatever it said.</summary>
    public static void Answered(string host) => TimedOut.TryTake(host);

    /// <summary>Has every host asked again.</summary>
    public static void AskAgain() => TimedOut.Clear();
}
