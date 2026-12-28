// ---------------- Ids of any length (wcf-bug-play-session-id-any-length): what late-stop keeps of play session ids and queue
// entry names, and app-script-cache of the Android app's sign-ins (playing-favorite's devices: Program.cs)
using System.Collections;
using System.Reflection;
using System.Runtime.CompilerServices;
using Jellyfin.Plugin.WebClientFixes;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using Jellyfin.Plugin.WebClientFixes.Web;
using MediaBrowser.Controller.Entities.Audio;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Dto;
using Microsoft.Extensions.Logging.Abstractions;

static class LongIdTests
{
    internal static readonly string Long = new('i', 10_000);

    public static void Run(Action<string, bool, string?> check, FixRetirement retirement)
    {
        Plugin.Config.FixLateStop = true;
        retirement.OnStartup(new Version(12, 4, 0), Plugin.Config);
        using var world = new LateStopTests.World();
        var (first, next) = (new Audio { Id = Guid.NewGuid(), Name = "first" }, new Audio { Id = Guid.NewGuid(), Name = "next" });
        var session = world.New();
        session.Start(first, Long + "a");
        session.Start(next, Long + "b");
        session.Stop(first, Long + "a");
        var kept = LongestKept(world.Repair);
        check("long play session ids: a late Stop is told from the next item's own, though the ids differ only at their end", session.Shows == "next at 0", session.Shows);
        check("long play session ids: late-stop keeps no long text of a Start or a Stop", kept is > 0 and < 100, kept.ToString());

        // A session's queue entry is named after its item here (LateStopTests.Session).
        var longNamed = new Audio { Id = Guid.NewGuid(), Name = Long };
        session.Start(longNamed, "c");
        var held = LongestKept(world.Repair);
        session.Report(next, "d");
        kept = LongestKept(world.Repair);
        check("long names of a queue's entries: late-stop lets go of one as it gives its play up", held > 10_000 && kept is > 0 and < 100, $"{held} {kept}");

        // Put back, it waits ReportLimit for its app's report: that wait holds none of the client's text once the session
        // moved on, the item's own details included, which a client can send too (PlaybackProgressInfo.cs 12.4, 24).
        foreach (var (after, what) in new[] { (first, "another item started"), (next, "the same item started again") })
        {
            var (moved, texts) = PutBackThen(world, first, next, after);
            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
            check($"long texts of an item put back: none is held once {what}", !texts.Any(text => text.IsAlive), string.Join(" ", texts.Select(text => text.IsAlive)));
            GC.KeepAlive(moved);
        }

        var signIns = new AndroidSignIns(Fake<ISessionManager>.Of((_, _) => null));
        foreach (var end in new[] { "a", "b" })
        {
            signIns.Note(new SessionInfo(Fake<ISessionManager>.Of((_, _) => null), NullLogger.Instance) { UserId = Guid.NewGuid(), DeviceId = Long + end, DeviceName = Long, Client = "Android " + Long, RemoteEndPoint = "10.0.0.1" });
        }

        kept = LongestKept(signIns);
        check("long device ids: the Android app's sign-ins keep none, nor a long name, and tell two that differ at their end apart", kept is > 0 and <= 100 && signIns.Find("10.0.0.1", null)?.DeviceId == "android@10.0.0.1", kept.ToString());
    }

    // Puts `next` back in a session after a late Stop, then starts `after`: the session, and what the client sent of `next`
    // (its details, its entry's name). A method of its own, so that nothing here holds them.
    [MethodImpl(MethodImplOptions.NoInlining)]
    private static (LateStopTests.Session Session, WeakReference[] Texts) PutBackThen(LateStopTests.World world, Audio first, Audio next, Audio after)
    {
        var session = world.New();
        var (details, entry) = (new BaseItemDto { Id = next.Id, Name = "sent" }, new string('e', 10_000));
        session.Start(first, "a");
        session.Start(next, "b", beforeListeners: () => (session.Info.NowPlayingItem, session.Info.PlaylistItemId) = (details, entry));
        session.Stop(first, "a");
        if (!ReferenceEquals(session.Info.NowPlayingItem, details) || !ReferenceEquals(session.Info.PlaylistItemId, entry))
        {
            throw new InvalidOperationException("it wasn't put back");
        }

        session.Start(after, "e", beforeListeners: () => session.Info.NowPlayingItem = new BaseItemDto { Id = after.Id, Name = after.Name });
        return (session, [new WeakReference(details), new WeakReference(entry)]);
    }

    // The longest text a service keeps in its own collections and records; what belongs to Jellyfin isn't looked into.
    internal static int LongestKept(object service) => service.GetType().GetFields(BindingFlags.Instance | BindingFlags.NonPublic)
        .Select(field => field.GetValue(service)).Where(value => value is IEnumerable)
        .Select(value => Longest(value, 0)).DefaultIfEmpty().Max();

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
        var ours = type.Assembly == typeof(Plugin).Assembly || type.Name.StartsWith("ValueTuple", StringComparison.Ordinal) || type.Name.StartsWith("KeyValuePair", StringComparison.Ordinal);
        return ours
            ? type.GetFields(BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic).Select(field => Longest(field.GetValue(value), depth + 1)).DefaultIfEmpty().Max()
            : 0;
    }
}
