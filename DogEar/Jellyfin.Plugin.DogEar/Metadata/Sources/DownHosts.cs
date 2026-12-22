using System;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// The hosts (the sources' and their covers') that have stopped answering: two requests in a row, five minutes apart at
/// most, waited out <see cref="SourceBase.RequestTimeout"/>. They aren't asked for five minutes after the last one, so a
/// scan doesn't wait that long again for each book. Two, as a single slow answer says little, and the books passed over
/// aren't asked for again until the next day's run (<see cref="BookProcessor"/>). An answer of any kind clears a host, and
/// so does whatever is to ask again (<see cref="AskAgain"/>): an admin's search or pick, and the scheduled run.
/// </summary>
public static class DownHosts
{
    private static readonly Storage.ExpiringCache<string, int> TimedOut = new(TimeSpan.FromMinutes(5), 1000, StringComparer.OrdinalIgnoreCase);

    /// <summary>Whether the address's host isn't to be asked now.</summary>
    public static bool Has(string url) => TimedOut.TryGet(HostOf(url), out var times) && times >= 2;

    /// <summary>Notes that a request to the address timed out.</summary>
    public static void AddTimeout(string url)
    {
        var host = HostOf(url);
        TimedOut.Set(host, TimedOut.TryGet(host, out var times) ? times + 1 : 1);
    }

    /// <summary>Notes that the address's host answered, whatever it said.</summary>
    public static void Answered(string url) => TimedOut.TryTake(HostOf(url));

    /// <summary>Has every host asked again.</summary>
    public static void AskAgain() => TimedOut.Clear();

    private static string HostOf(string url) => Uri.TryCreate(url, UriKind.Absolute, out var uri) ? uri.Host : url;
}
