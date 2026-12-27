// ---------------- Play session ids and queue entry names of any length (dogear-bug-play-session-id-any-length)
// What LateStopRepair and DeviceTurns keep of them; PlaybackMonitor's part is in Program.cs, among its Stops.
using System.Collections;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Text.Json;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Dto;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

static class LongIdTests
{
    public static void Run(Action<string, bool, string?> check)
    {
        var (first, next) = (new AudioBook { Id = Guid.NewGuid(), Name = "first" }, new AudioBook { Id = Guid.NewGuid(), Name = "next" });
        var start = new string('i', 10_000);

        var repair = new LateStopRepair(NullLogger<LateStopRepair>.Instance);
        using var server = new ServiceCollection().AddSingleton<IEventConsumer<PlaybackStartEventArgs>>(repair)
            .AddSingleton<IEventConsumer<PlaybackProgressEventArgs>>(repair).AddSingleton<IEventConsumer<PlaybackStopEventArgs>>(repair).BuildServiceProvider();
        var session = new LateStopTests.Session(server, typeof(LateStopRepair));
        session.Start(first, start + "a");
        session.Start(next, start + "b");
        session.Stop(first, start + "a");
        var kept = LongestKept(repair);
        check("long play session ids: a late Stop is told from the next item's own, though the ids differ only at their end", session.Shows == "next at 0", session.Shows);
        check("long play session ids: the late Stop fix keeps no long text of a start or a Stop", kept is > 0 and < 100, kept.ToString());

        // A session's queue entry is named after its item here (LateStopTests.Session).
        var longNamed = new AudioBook { Id = Guid.NewGuid(), Name = start };
        session.Start(longNamed, "c");
        var held = LongestKept(repair);
        session.Report(next, "d");
        kept = LongestKept(repair);
        check("long names of a queue's entries: the late Stop fix lets go of one as it gives its play up", held > 10_000 && kept is > 0 and < 100, $"{held} {kept}");

        // Put back, it waits ReportLimit for its app's report: that wait holds none of the client's text once the session
        // moved on, the item's own details included, which a client can send too (PlaybackProgressInfo.cs v12.4 line 24).
        foreach (var (after, what) in new[] { (first, "another item started"), (next, "the same item started again") })
        {
            var (moved, texts) = PutBackThen(server, first, next, after);
            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
            check($"long texts of an item put back: none is held once {what}", !texts.Any(text => text.IsAlive), string.Join(" ", texts.Select(text => text.IsAlive)));
            GC.KeepAlive(moved);
        }

        var turns = new DeviceTurns();
        QueuedPlay Body(string end) => QueuedPlay.OfBody(JsonSerializer.SerializeToUtf8Bytes(new { ItemId = first.Id, PlaylistItemId = start + end, NowPlayingQueue = new[] { new { first.Id, PlaylistItemId = start + end } } }))!;
        turns.RecordStop("device", 1, first.Id, Body("a").Entry);
        bool MovedWith(string end) => turns.Moved(new Turn("device", 2, Body(end)), _ => true);
        kept = LongestKept(turns);
        check("long names of a queue's entries: a move is still told by them", MovedWith("a") && !MovedWith("b"), null);
        var queued = Body("a").NowPlayingQueue![0].PlaylistItemId.Length; // a start's queue is kept with its jump (PlaybackMonitor)
        check("long names of a queue's entries: none is kept, nor in a start's queue", kept is > 0 and < 200 && queued < 100, $"{kept} {queued}");
    }

    /// <summary>The longest text a service of DogEar's keeps in its own collections and records; what belongs to Jellyfin isn't looked into.</summary>
    public static int LongestKept(object service) => service.GetType().GetFields(BindingFlags.Instance | BindingFlags.NonPublic)
        .Select(field => field.GetValue(service))
        .Where(value => value is not null && (value is IEnumerable || value.GetType().Name.StartsWith("ExpiringCache", StringComparison.Ordinal)))
        .Select(value => Longest(value, 0)).DefaultIfEmpty().Max();

    // Puts `next` back in a session after a late Stop, then starts `after`: the session, and what the client sent of `next`
    // (its details, its entry's name). A method of its own, so that nothing here holds them.
    [MethodImpl(MethodImplOptions.NoInlining)]
    private static (LateStopTests.Session Session, WeakReference[] Texts) PutBackThen(IServiceProvider server, AudioBook first, AudioBook next, AudioBook after)
    {
        var session = new LateStopTests.Session(server, typeof(LateStopRepair));
        var (details, entry) = (new BaseItemDto { Id = next.Id, Name = "sent" }, new string('e', 10_000));
        session.Start(first, "a");
        session.Start(next, "b", beforeConsumers: () => (session.Info.NowPlayingItem, session.Info.PlaylistItemId) = (details, entry));
        session.Stop(first, "a");
        if (!ReferenceEquals(session.Info.NowPlayingItem, details) || !ReferenceEquals(session.Info.PlaylistItemId, entry))
        {
            throw new InvalidOperationException("it wasn't put back");
        }

        session.Start(after, "e", beforeConsumers: () => session.Info.NowPlayingItem = new BaseItemDto { Id = after.Id, Name = after.Name });
        return (session, [new WeakReference(details), new WeakReference(entry)]);
    }

    private static int Longest(object? value, int depth)
    {
        if (value is null || depth > 12)
        {
            return 0;
        }

        if (value is string text)
        {
            return text.Length;
        }

        if (value is IEnumerable many)
        {
            return many.Cast<object?>().Select(one => Longest(one, depth + 1)).DefaultIfEmpty().Max();
        }

        var type = value.GetType();
        var ours = type.Assembly == typeof(DeviceTurns).Assembly || type.Name.StartsWith("ValueTuple", StringComparison.Ordinal) || type.Name.StartsWith("KeyValuePair", StringComparison.Ordinal);
        return ours
            ? type.GetFields(BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic).Select(field => Longest(field.GetValue(value), depth + 1)).DefaultIfEmpty().Max()
            : 0;
    }
}
