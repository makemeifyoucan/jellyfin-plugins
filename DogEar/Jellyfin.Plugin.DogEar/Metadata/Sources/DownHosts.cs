using System;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// The hosts (the sources' and their covers') that have stopped answering: two requests in a row, five minutes apart at
/// most, waited out <see cref="SourceBase.RequestTimeout"/>. They aren't asked for five minutes after the last one, so a
/// scan doesn't wait that long again for each book. Two, as a single slow answer says little, and the books passed over
/// aren't asked for again until the next day's run (<see cref="BookProcessor"/>). An answer of any kind clears a host, and
/// so does whatever is to ask again (<see cref="AskAgain"/>): an admin's search, pick or cover address, and the scheduled run.
/// </summary>
public static class DownHosts
{
    private static readonly Storage.ExpiringCache<string, int> TimedOut = new(TimeSpan.FromMinutes(5), 1000, StringComparer.OrdinalIgnoreCase);

    /// <summary>Whether the host isn't to be asked now.</summary>
    public static bool Has(string host) => TimedOut.TryGet(host, out var times) && times >= 2;

    /// <summary>Notes that a request to the host timed out.</summary>
    public static void AddTimeout(string host) => TimedOut.Set(host, TimedOut.TryGet(host, out var times) ? times + 1 : 1);

    /// <summary>Notes that the host answered, whatever it said.</summary>
    public static void Answered(string host) => TimedOut.TryTake(host);

    /// <summary>Has every host asked again.</summary>
    public static void AskAgain() => TimedOut.Clear();
}
