// ---------------- Requests arriving at Jellyfin, for the auto-resume tests
// Program.cs's tests meet the numbering of start and stop requests (dogear-bug-autoresume-wait-rewrite) only here: each
// start or stop request a test stands for "arrives" through these helpers, in the order the requests came, before or
// apart from its event. On a version without that numbering they do nothing, or what that version does, so the same
// Program.cs runs on both (DogEar's CLAUDE.md, A test on the old code).
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Session;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Abstractions;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Logging;

static class Arrivals
{
    // One numbering for every monitor the tests build, as the server has one.
    public static readonly DeviceTurns Shared = new();

    /// <summary>A start request reaching Jellyfin, its sender looked up at once: gives the start's args its number. With what it plays, if the client tells its queue.</summary>
    public static void Arrive(SessionInfo session, User user, PlaybackStartEventArgs start, QueuedPlay? play = null)
    {
        var key = KeyOf(session, user);
        var number = Shared.Arrived();
        Shared.RecordStart(key, number);
        Shared.Ended(number);
        Shared.Tie(start, new Turn(key, number, play));
    }

    /// <summary>A start request that tells its queue, as jellyfin-web does: its entries named from <paramref name="first"/> on.</summary>
    public static void ArriveInQueue(SessionInfo session, User user, PlaybackStartEventArgs start, IEnumerable<BaseItem> queue, int first = 0) =>
        Arrive(session, user, start, InQueue(start.Item!.Id, first, queue.Select(i => i.Id).ToArray()));

    /// <summary>What a start or a stop of that item says of such a queue.</summary>
    public static QueuedPlay InQueue(Guid item, int first, params Guid[] queue)
    {
        var entries = queue.Select((id, i) => new QueueItem { Id = id, PlaylistItemId = "playlistItem" + (first + i) }).ToArray();
        return new(item, entries.First(e => e.Id == item).PlaylistItemId, entries);
    }

    /// <summary>A stop request of that item reaching Jellyfin (null: one whose item can't be read).</summary>
    public static void ArriveStop(SessionInfo session, User user, Guid? itemId) => Begin(session, user).End(itemId);

    /// <summary>A report's request, whose event is raised within it (SentPlace): with the place its app sent (null: none), whatever the event holds.</summary>
    public static void Report(PlaybackProgressEventArgs report, long? sentTicks, Action raise)
    {
        var info = new PlaybackProgressInfo { ItemId = report.Item?.Id ?? Guid.Empty, PlaySessionId = report.PlaySessionId, PositionTicks = sentTicks };
        var request = new ActionExecutingContext(
            new ActionContext(new DefaultHttpContext(), new RouteData(), new ActionDescriptor()),
            [],
            new Dictionary<string, object?> { ["playbackProgressInfo"] = info },
            new object());
        var place = new SentPlace();
        place.OnActionExecutionAsync(request, async () =>
        {
            await place.OnEvent(report);
            raise();
            return new ActionExecutedContext(request, [], request.Controller);
        }).GetAwaiter().GetResult();
    }

    /// <summary>The app opened on that device: its page loaded.</summary>
    public static void Open(SessionInfo session, User user)
    {
        var number = Shared.Arrived();
        Shared.RecordOpening(KeyOf(session, user), number);
        Shared.Ended(number);
    }

    /// <summary>A start with no request (a plugin's own call), numbered as its event is published.</summary>
    public static void RaisedAlone(PlaybackStartEventArgs start) => new StartTurnConsumer(Shared).OnEvent(start).GetAwaiter().GetResult();

    /// <summary>A stop request reaching Jellyfin whose sender is still being looked up, until End.</summary>
    public static Lookup Begin(SessionInfo session, User user) => new(KeyOf(session, user), Shared.Arrived());

    /// <summary>Sets how long a waiting seek or jump waits for such a lookup.</summary>
    public static void SetLookupLimit(TimeSpan limit) => DeviceTurns.LookupLimit = limit;

    /// <summary>The monitor, as the server builds it.</summary>
    public static PlaybackMonitor Monitor(ISessionManager sessions, BookService books, ProgressStore store, ILogger<PlaybackMonitor> logger) =>
        new(sessions, books, store, Shared, MediaBrowser.Controller.Entities.BaseItem.ConfigurationManager, logger);

    /// <summary>The numbering's own tests (TurnTests.cs).</summary>
    public static void UnitTests(Action<string, bool, string?> check) => TurnTests.Run(check).GetAwaiter().GetResult();

    private static string KeyOf(SessionInfo session, User user) => DeviceTurns.KeyOf(session.Client, session.DeviceId, user.Id);

    public sealed class Lookup(string key, long number)
    {
        /// <summary>The lookup ends: a stop of that item (null: of every item).</summary>
        public void End(Guid? itemId, QueueItem? entry = null)
        {
            Shared.RecordStop(key, number, itemId, entry);
            Shared.Ended(number);
        }
    }
}
