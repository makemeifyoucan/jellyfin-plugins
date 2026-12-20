// ---------------- Requests arriving at Jellyfin, for the auto-resume tests
// Program.cs's tests meet the numbering of start and stop requests (dogear-autoresume-wait-rewrite) only here: each
// start or stop request a test stands for "arrives" through these helpers, in the order the requests came, before or
// apart from its event. On a version without that numbering they do nothing, or what that version does, so the same
// Program.cs runs on both (DogEar's CLAUDE.md, A test on the old code).
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Session;
using Microsoft.Extensions.Logging;

static class Arrivals
{
    /// <summary>A start request reaching Jellyfin, its sender looked up at once: gives the start's args its number.</summary>
    public static void Arrive(SessionInfo session, User user, PlaybackStartEventArgs start)
    {
    }

    /// <summary>A stop request of that item reaching Jellyfin (null: one whose item can't be read).</summary>
    public static void ArriveStop(SessionInfo session, User user, Guid? itemId)
    {
    }

    /// <summary>A start with no request (a plugin's own call), numbered as its event is published.</summary>
    public static void RaisedAlone(PlaybackStartEventArgs start)
    {
    }

    /// <summary>A stop request reaching Jellyfin whose sender is still being looked up, until End.</summary>
    public static Lookup Begin(SessionInfo session, User user) => new();

    /// <summary>Sets how long a waiting seek or jump waits for such a lookup.</summary>
    public static void SetLookupLimit(TimeSpan limit)
    {
    }

    /// <summary>The monitor, as the server builds it.</summary>
    public static PlaybackMonitor Monitor(ISessionManager sessions, BookService books, ProgressStore store, ILogger<PlaybackMonitor> logger) =>
        new(sessions, books, store, logger);

    /// <summary>The numbering's own tests (TurnTests.cs).</summary>
    public static void UnitTests(Action<string, bool, string?> check)
    {
    }

    public sealed class Lookup
    {
        /// <summary>The lookup ends: a stop of that item (null: of every item).</summary>
        public void End(Guid? itemId)
        {
        }
    }
}
