// ---------------- late-stop on the server: the next item, cleared by a transcoded item's late Stop, put back
// LateStopRepair among the listeners of a server (one instance for the three, as the plugin registers it), over real SessionInfo
// objects that a stand-in for Jellyfin's SessionManager changes the way 12.4 does. A play is named by its play
// session id (none: an item jellyfin-web plays directly).
using Jellyfin.Plugin.WebClientFixes;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using Jellyfin.Plugin.WebClientFixes.Web;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Audio;
using MediaBrowser.Controller.Entities.Movies;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.LiveTv;
using MediaBrowser.Controller.MediaEncoding;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Session;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

static class LateStopTests
{
    private static readonly TimeSpan Limit = TimeSpan.FromMilliseconds(600);

    private static readonly Audio First = new() { Id = Guid.NewGuid(), Name = "first" };
    private static readonly Audio Next = new() { Id = Guid.NewGuid(), Name = "next" };
    private static readonly Audio Third = new() { Id = Guid.NewGuid(), Name = "third" };
    private static readonly Movie Film = new() { Id = Guid.NewGuid(), Name = "film" };
    private static readonly LiveTvChannel Channel = new() { Id = Guid.NewGuid(), Name = "channel" };

    public static async Task Run(Action<string, bool, string?> check, Func<string, FixRetirement> retirement, Func<string, FixRetirement> retiredByJellyfin, Action nextDay)
    {
        var cfg = Plugin.Config;
        var retire = retirement("late-stop");
        retire.OnStartup(new Version(12, 4, 0), cfg);
        cfg.FixLateStop = true;
        using var world = new World();
        check("late-stop: an item put back waits 30 s for a report, less than the 5 minutes of Jellyfin's idle check", world.Repair.ReportLimit == TimeSpan.FromSeconds(30), world.Repair.ReportLimit.ToString());
        world.Repair.ReportLimit = Limit;
        PutBack(check, world);
        LeftAlone(check, world);
        await TakenAway(check, world);
        await BesideAnotherPlugin(check);
        Modes(check, world, retire, retiredByJellyfin, nextDay);
    }

    // ---------------- what is put back
    private static void PutBack(Action<string, bool, string?> check, World world)
    {
        var stepped = world.Stepped;
        var pairs = new (BaseItem, BaseItem, string)[] { (First, Next, "a song after a song"), (Film, Next, "a song after a film"), (First, Film, "a film after a song"), (Channel, Film, "a film after a Live TV channel"), (Film, Channel, "a Live TV channel after a film") };
        foreach (var (before, next, what) in pairs)
        {
            foreach (var id in new[] { "b", null })
            {
                var s = world.New();
                s.Start(before, "a");
                s.Start(next, id, position: 70);
                var (shown, state) = (s.Info.NowPlayingItem, s.Info.PlayState);
                s.Stop(before, "a");
                check($"late-stop: {what} is put back as it was, its play {(id is null ? "without an id" : "with an id")}",
                    s.Info.NowPlayingItem == shown && shown.Id == next.Id && s.Info.PlayState == state && state.PositionTicks == 70 && s.Info.FullNowPlayingItem == next
                    && s.Info.PlaylistItemId == "entry of " + next.Name, s.Shows);
            }
        }

        var last = world.Log.Status().Single(x => x.Id == "late-stop");
        check("late-stop: each item put back is counted as stepped in, for its device", world.Stepped == stepped + (2 * pairs.Length) && last.LastDevice == "Late", $"{world.Stepped - stepped} {last.LastDevice}");

        var paused = world.New();
        paused.Start(First, "a");
        paused.Start(Next, "b");
        paused.Report(Next, "b", position: 90, paused: true);
        paused.Stop(First, "a");
        check("late-stop: a pause reported before the late Stop is kept", paused.Shows == "next at 90 paused", paused.Shows);

        var pausing = world.New();
        pausing.Start(First, "a");
        pausing.Start(Next, "b");
        pausing.Report(Next, "b", position: 95, paused: true, beforeListeners: () => pausing.Stop(First, "a"));
        check("late-stop: a pause whose report isn't done yet is kept", pausing.Shows == "next at 95 paused", pausing.Shows);

        // A report handled right after the late Stop cleared the session, before the Stop's listeners: Jellyfin made a new state.
        var again = world.New();
        again.Start(First, "a");
        again.Start(Third, "s");
        again.Start(Next, "b");
        again.Stop(First, "a", beforeListeners: () => again.Report(Next, "b", position: 80));
        again.Report(Next, "b", position: 85);
        again.Stop(Third, "s");
        check("late-stop: put back after a second late Stop, with what the last report said", again.Shows == "next at 85", again.Shows);

        var two = world.New();
        two.Start(First, "a");
        two.Start(Third, "s");
        two.Start(Next, "b");
        two.Stop(First, "a");
        var afterOne = two.Shows;
        two.Stop(Third, "s");
        check("late-stop: put back after each of two late Stops", afterOne == "next at 0" && two.Shows == "next at 0", $"{afterOne}, {two.Shows}");

        void Back(string what, string item, Action<Session> play)
        {
            var s = world.New();
            play(s);
            check("late-stop: put back " + what, s.Shows == item + " at 0", s.Shows);
        }

        Back("when a Stop of a third item without a play id came before the Start", "next", s => { s.Start(First, "a"); s.Stop(Third, null); s.Start(Next, null); s.Stop(First, "a"); });
        Back("when it is the item before again, in a play of its own", "first", s => { s.Start(First, "a"); s.Start(Next, "b"); s.Stop(First, "a"); s.Start(First, "a2"); s.Stop(Next, "b"); });
        Back("when an earlier play of it had been stopped before its Start", "next", s => { s.Start(First, "a"); s.Stop(Next, null); s.Start(Next, null); s.Start(First, "a2"); s.Start(Next, null); s.Stop(First, "a2"); });
        Back("when it plays again after it ran out, which jellyfin-web stops twice", "next", s => { s.Start(Next, null); s.Stop(Next, null); s.Stop(Next, null); s.Start(First, "a"); s.Start(Next, null); s.Stop(First, "a"); });
        Back("after jellyfin-web's two Stops of a transcoded item that ran out, the second handled first", "next", s => { s.Start(First, "a"); s.Stop(First, "a"); s.Start(Next, "b"); s.Stop(First, "a"); });

        // Jellyfin's own tick for the item before, read just before the next item's Start and published after it
        // (the ticks run on until the Stop is handled: SessionManager.cs 1072), shows that item again for a moment.
        var tick = world.New();
        tick.Start(First, "a");
        tick.Start(Next, "b", position: 30);
        tick.Report(First, "a", position: 20, automated: true);
        tick.Report(Next, "b", position: 31, automated: true);
        tick.Stop(First, "a");
        check("late-stop: put back when one of Jellyfin's own ticks for the item before came after the Start", tick.Shows == "next at 31", tick.Shows);

        // That tick wrote the item before's position into the state the session holds. Until the item that plays is
        // reported or ticks again, what was remembered of it is no longer its own.
        var stale = world.New();
        stale.Start(First, "a");
        stale.Start(Next, "b", position: 30);
        stale.Report(First, "a", position: 20, automated: true);
        stale.Stop(First, "a");
        check("late-stop: not put back with the item before's position, when its tick was the last thing heard", stale.Shows == "nothing", stale.Shows);

        // The same tick, when the late Stop is handled between its write and its listeners: the item just put back
        // carries the item before's position, and without a report nothing else would take it away.
        var during = world.New();
        during.Start(First, "a");
        during.Start(Next, "b", position: 30);
        during.Report(First, "a", position: 20, automated: true, beforeListeners: () => during.Stop(First, "a"));
        check("late-stop: taken away again when such a tick's listeners come after the late Stop", during.Shows == "nothing", during.Shows);

        // A limit: a tick that wrote before the next item's Start did, with its listeners after the late Stop. What was
        // put back was the item's own, but a listener can't tell which wrote last, so it goes until its next report.
        var wroteFirst = world.New();
        wroteFirst.Start(First, "a");
        wroteFirst.Report(First, "a", position: 20, automated: true, beforeListeners: () => { wroteFirst.Start(Next, "b", position: 30); wroteFirst.Stop(First, "a"); });
        check("late-stop: taken away as well when the tick had written before the Start (a limit)", wroteFirst.Shows == "nothing", wroteFirst.Shows);


        // Jellyfin showed the next item, then a late Stop cleared it before Jellyfin told the listeners of its Start: put
        // back at whichever event comes last, from what the Start's holds.
        foreach (var (before, next) in new (BaseItem, BaseItem)[] { (First, Next), (Film, Next), (First, Film) })
        {
            foreach (var stopFirst in new[] { true, false })
            {
                var (s, counted) = (world.New(), world.Stepped);
                s.Start(before, "a");
                s.Start(next, "b", position: 70, beforeListeners: () =>
                {
                    s.Clear(before);
                    if (stopFirst)
                    {
                        s.Stopped(before, "a");
                    }
                });
                if (!stopFirst)
                {
                    s.Stopped(before, "a");
                }

                check($"late-stop: {next.Name} after {before.Name}, cleared before its Start was done, is put back and counted, the {(stopFirst ? "Stop" : "Start")}'s event first",
                    s.Shows == next.Name + " at 70" && s.Info.FullNowPlayingItem == next && s.Info.PlayState is { CanSeek: true, MediaSourceId: "source" } && world.Stepped == counted + 1, $"{s.Shows} {world.Stepped - counted}");
                s.Report(next, "b", position: 80);
                s.Stop(Third, "c");
                check("late-stop: ...and again after another late Stop, with what a report said", s.Shows == next.Name + " at 80", s.Shows);
                s.Stop(next, "b");
                check("late-stop: ...and not after its own Stop", s.Shows == "nothing", s.Shows);
            }
        }

        Back("when it is a third item, whose Start wasn't done yet", "third", s => { s.Start(First, "a"); s.Start(Next, "b"); s.Start(Third, "c", beforeListeners: () => s.Stop(First, "a")); });

        Back("when two items' late Stops came before its Start was done", "next", s => { s.Start(First, "a"); s.Start(Third, "s"); s.Start(Next, "b", beforeListeners: () => { s.Stop(First, "a"); s.Stop(Third, "s"); }); });
        Back("when Jellyfin's idle check stopped the item before too, after its late Stop", "next", s => { s.Start(First, "a"); s.Start(Next, "b", beforeListeners: () => { s.Stop(First, "a"); s.Stop(First, null); }); });

        // Two Starts handled at once, both cleared by the late Stop before the listeners heard of either.
        foreach (var (then, what) in new[] { (Third, "another item's"), (Next, "the same item's, sent twice") })
        {
            var s = world.New();
            s.Start(First, "a");
            s.Update(Next, 0, false, true);
            var shown = s.Info.NowPlayingItem;
            s.Start(then, "c", beforeListeners: () =>
            {
                s.Stop(First, "a");
                s.Started(Next, "b", shown, 0);
            });
            check($"late-stop: of two Starts handled at once, the last one heard is put back: {what}", s.Shows == then.Name + " at 0", s.Shows);
        }

        // A limit: the earlier of the two is heard last. Nothing Jellyfin keeps tells which was shown last, so it shows
        // until its own Stop or the next report.
        var swapped = world.New();
        swapped.Start(First, "a");
        swapped.Start(Next, "b", beforeListeners: () => { swapped.Start(Third, "c"); swapped.Stop(First, "a"); });
        var wrong = swapped.Shows;
        swapped.Stop(Next, "b");
        check("late-stop: heard the other way round, the item skipped shows until its own Stop (a limit)", wrong == "next at 0" && swapped.Shows == "nothing", $"{wrong}, {swapped.Shows}");

        var (one, other) = (world.New(), world.New());
        one.Start(First, "a");
        other.Start(Third, "c");
        one.Start(Next, "b");
        other.Stop(Third, "c");
        one.Stop(First, "a");
        check("late-stop: each session gets back its own item", one.Shows == "next at 0" && other.Shows == "nothing", $"{one.Shows}, {other.Shows}");
    }

    // ---------------- what stays as Jellyfin leaves it
    private static void LeftAlone(Action<string, bool, string?> check, World world)
    {
        void Nothing(string what, Action<Session> play)
        {
            var s = world.New();
            play(s);
            check("late-stop: nothing is put back " + what, s.Shows == "nothing" && s.Info.PlayState is not null, s.Shows);
        }

        Nothing("at an item's own Stop", s => { s.Start(First, "a"); s.Start(Next, "b"); s.Stop(Next, "b"); });
        Nothing("at an item's own Stop without a play id", s => { s.Start(First, "a"); s.Start(Next, null); s.Stop(Next, null); });
        Nothing("at an item's own Stop when its play id changed on the way", s => { s.Start(First, "a"); s.Start(Next, "b"); s.Stop(Next, "b2"); });
        Nothing("when a Stop has the play id of what plays, for another item", s => { s.Start(First, "a"); s.Start(Next, "a"); s.Stop(First, "a"); });
        Nothing("when the same item plays again", s => { s.Start(First, "a"); s.Start(First, "b"); s.Stop(First, "a"); });
        Nothing("when the item skipped after one that ran out was stopped before its Start", s => { s.Start(First, "a"); s.Stop(First, "a"); s.Stop(Next, "b"); s.Start(Next, "b"); s.Stop(First, "a"); });
        Nothing("when the next item was stopped before the late Stop", s => { s.Start(First, "a"); s.Start(Next, "b"); s.Stop(Next, "b"); s.Stop(First, "a"); });
        Nothing("when the next item's Stop was handled before its Start", s => { s.Start(First, "a"); s.Stop(Next, "b"); s.Start(Next, "b"); s.Stop(First, "a"); });
        Nothing("when that Stop had no play id", s => { s.Start(First, "a"); s.Stop(Next, null); s.Start(Next, null); s.Stop(First, "a"); });
        Nothing("when it had none, nor had a play of the item just before", s => { s.Start(Next, null); s.Stop(Next, null); s.Start(First, "a"); s.Stop(Next, null); s.Start(Next, null); s.Stop(First, "a"); });
        Nothing("when neither it nor the item before had a play id", s => { s.Start(Third, "s"); s.Start(First, null); s.Stop(Next, null); s.Start(Next, null); s.Stop(Third, "s"); });
        Nothing("when another late Stop came between that Stop and its Start", s => { s.Start(First, "a"); s.Start(Third, "c"); s.Stop(Next, "b"); s.Stop(First, "a"); s.Start(Next, "b"); s.Stop(Third, "c"); });
        Nothing("when the next two items' Stops were each handled before their Starts", s => { s.Start(First, "a"); s.Stop(Next, "b"); s.Start(Next, "b"); s.Stop(Third, "c"); s.Start(Third, "c"); s.Stop(First, "a"); });
        Nothing("when a late report came before such a Stop", s => { s.Start(First, "a"); s.Start(Next, "b"); s.Report(First, "a"); s.Stop(Third, "c"); s.Start(Third, "c"); s.Stop(First, "a"); });
        Nothing("when a report of a third item isn't done yet", s => { s.Start(First, "a"); s.Start(Next, "b"); s.Report(Third, "c", beforeListeners: () => s.Stop(First, "a")); });
        Nothing("at a Stop without a play id (Jellyfin's idle check)", s => { s.Start(Next, "b"); s.Stop(First, null); });
        Nothing("when another item was reported since the Start", s => { s.Start(First, "a"); s.Start(Next, "b"); s.Report(Third, "c"); s.Stop(First, "a"); });
        Nothing("at a Stop of an item that had no Start", s => { s.Start(First, "a"); s.Report(Next, "b"); s.Stop(Next, "b"); });
        Nothing("when nothing had started", s => s.Stop(First, "a"));
        Nothing("when the item that started isn't in the library", s => { s.Start(First, "a"); s.Start(Next, "b"); s.Start(null, "c"); s.Stop(First, "a"); });
        // Cleared before the Start was done, but not by another item's late Stop alone.
        Nothing("when a Stop with the play id of what starts came before the Start was done", s => { s.Start(First, "a"); s.Start(Next, "b", beforeListeners: () => s.Stop(First, "b")); });
        Nothing("when a Stop without a play id did (Jellyfin's idle check)", s => { s.Start(First, "a"); s.Start(Next, "b", beforeListeners: () => s.Stop(First, null)); });
        Nothing("when the item's own Stop did, after a late one", s => { s.Start(First, "a"); s.Start(Next, "b", beforeListeners: () => { s.Stop(First, "a"); s.Stop(Next, "b"); }); });
        Nothing("when that Stop had no play id", s => { s.Start(First, "a"); s.Start(Next, null, beforeListeners: () => { s.Stop(First, "a"); s.Stop(Next, null); }); });
        Nothing("when only its own Stop, not done yet, cleared it: the one before had stopped in time", s => { s.Start(First, "a"); s.Stop(First, "a"); s.Start(Next, null, beforeListeners: () => s.Clear(Next)); });
        Nothing("when its own Stop did, and then another's: after an item that ran out, nothing is followed", s => { s.Start(First, "a"); s.Stop(First, "a"); s.Start(Next, null, beforeListeners: () => { s.Stop(Next, null); s.Stop(First, "a"); }); });
        Nothing("when a Stop that names neither an item nor a play came too: it can be the item's own", s => { s.Start(First, "a"); s.Start(Next, "b", beforeListeners: () => { s.Stop(First, "a"); s.Stopped(null, null); }); });
        Nothing("at the item's own Stop, not done yet as a late one was", s => { s.Start(First, "a"); s.Start(Next, null, beforeListeners: () => { s.Stop(First, "a"); s.Clear(Next); }); s.Stopped(Next, null); });
        Nothing("when only its own Stop, which nothing tells apart from a later play's, came before its Start was done, and another late Stop after", s => { s.Start(First, "a"); s.Stop(First, "a"); s.Start(Next, null, beforeListeners: () => s.Stop(Next, null)); s.Stop(First, "a"); });
        Nothing("when two Starts were handled at once, and the session showed the other", s => { s.Start(First, "a"); s.Start(Next, "b", beforeListeners: () => s.Start(Third, "c")); s.Stop(First, "a"); });

        var next = world.New();
        next.Start(First, "a");
        next.Start(Next, "b");
        next.Stop(First, "a", beforeListeners: () => next.Start(Third, "c"));
        check("late-stop: an item that started since the session was cleared stays", next.Shows == "third at 0", next.Shows);

        var starting = world.New();
        starting.Start(First, "a");
        starting.Start(Next, "b");
        starting.Stop(First, "a", beforeListeners: () => starting.Update(Third, 0, false, true)); // its listeners come later
        check("late-stop: so does one whose Start isn't done yet", starting.Shows == "third at 0", starting.Shows);

        // One of Jellyfin's ticks, under way as the Stop came, shows the item again.
        var ticked = world.New();
        ticked.Start(Next, "b");
        var shown = ticked.Info.NowPlayingItem;
        ticked.Stop(Next, "b", beforeListeners: () => ticked.Info.NowPlayingItem = shown);
        check("late-stop: at an item's own Stop, only what was put back is taken away", ticked.Shows == "next at 0", ticked.Shows);

        // The late Stop comes between Jellyfin's clearing for the next item's own Stop and that Stop's listeners.
        var both = world.New();
        both.Start(First, "a");
        both.Start(Next, "b");
        var between = string.Empty;
        both.Stop(Next, "b", beforeListeners: () => { both.Stop(First, "a"); between = both.Shows; });
        check("late-stop: put back while the item's own Stop is being handled, it is taken away again at that Stop", between == "next at 0" && both.Shows == "nothing", $"{between}, {both.Shows}");
    }

    // ---------------- without a report from the app
    private static async Task TakenAway(Action<string, bool, string?> check, World world)
    {
        Session Cleared(Action<Session>? beforeListeners = null)
        {
            var s = world.New();
            s.Start(First, "a");
            s.Start(Next, "b", position: 60);
            s.Stop(First, "a", beforeListeners: () => beforeListeners?.Invoke(s));
            return s;
        }

        var (gone, ticking, reported, pausedLater, restarted, other, twice, revived) = (Cleared(), Cleared(), Cleared(), Cleared(), Cleared(), Cleared(), Cleared(), Cleared());
        var during = Cleared(s => s.Report(Next, "b", position: 66)); // reported again as the session was just cleared: not put back
        ticking.Report(Next, "b", position: 61, automated: true);
        reported.Report(Next, "b", position: 62);
        pausedLater.Report(Next, "b", position: 63, paused: true);
        restarted.Start(Next, "b2");
        // The late Stop handled between Jellyfin's part of a Start and its listeners: of the same item's next Start, then of
        // another item's, put back from what the Start's event holds.
        var restarting = world.New();
        restarting.Start(First, "a");
        restarting.Start(Next, "b");
        restarting.Start(Next, "b2", beforeListeners: () => restarting.Stop(First, "a"));
        var whileRestarting = restarting.Shows;
        var early = world.New();
        early.Start(First, "a");
        early.Start(Next, "b", beforeListeners: () => early.Stop(First, "a"));
        var earlyFirst = early.Shows;
        other.Start(Third, "c");
        revived.Info.NowPlayingItem = new BaseItemDto { Id = Next.Id, Name = Next.Name }; // Jellyfin's own, not what was put back
        var atFirst = gone.Shows;
        await Task.Delay(Limit / 2);
        twice.Report(Next, "b", position: 64);
        twice.Stop(Third, "s"); // a second late Stop: put back again, with a wait of its own
        await Task.Delay((Limit / 2) + TimeSpan.FromMilliseconds(60));
        var twiceThen = twice.Shows;
        SpinWait.SpinUntil(() => gone.Shows == "nothing" && ticking.Shows == "nothing" && twice.Shows == "nothing" && restarting.Shows == "nothing" && early.Shows == "nothing", 3000);
        check("late-stop: an item put back whose app sends no report is taken away again", atFirst == "next at 60" && gone.Shows == "nothing" && gone.Info.PlayState.PositionTicks is null && gone.Info.FullNowPlayingItem is null, $"{atFirst}, {gone.Shows}");
        check("late-stop: so is one put back as it was starting again", whileRestarting == "next at 0" && restarting.Shows == "nothing", $"{whileRestarting}, {restarting.Shows}");
        check("late-stop: so is one cleared before its Start was done", earlyFirst == "next at 0" && early.Shows == "nothing", $"{earlyFirst}, {early.Shows}");
        check("late-stop: Jellyfin's own ticks between reports aren't a report", ticking.Shows == "nothing", ticking.Shows);
        check("late-stop: put back twice, it waits for a report from the second time on", twiceThen == "next at 64" && twice.Shows == "nothing", $"{twiceThen}, {twice.Shows}");
        check("late-stop: an item its app reported again stays", reported.Shows == "next at 62" && pausedLater.Shows == "next at 63 paused" && during.Shows == "next at 66", $"{reported.Shows}, {pausedLater.Shows}, {during.Shows}");
        check("late-stop: an item started since stays, the same one too", restarted.Shows == "next at 0" && other.Shows == "third at 0", $"{restarted.Shows}, {other.Shows}");
        check("late-stop: only what was put back is taken away", revived.Shows.StartsWith("next", StringComparison.Ordinal), revived.Shows);
        gone.Report(Next, "b", position: 65);
        check("late-stop: a report after that shows the item again, as Jellyfin does", gone.Shows == "next at 65", gone.Shows);

        // A Stop handled before its own Start is kept for that Start for a time only, and only so many of them.
        check("late-stop: a Stop is kept 30 s for its own Start", world.Repair.KeepStopFor == TimeSpan.FromSeconds(30), world.Repair.KeepStopFor.ToString());
        world.Repair.KeepStopFor = TimeSpan.FromMilliseconds(100);
        var kept = world.New();
        kept.Start(First, "a");
        kept.Stop(Next, "b");
        await Task.Delay(150);
        kept.Start(Next, "b");
        kept.Stop(First, "a");
        world.Repair.KeepStopFor = TimeSpan.FromSeconds(30);
        check("late-stop: a Stop kept past its time isn't taken for the Start's own", kept.Shows == "next at 0", kept.Shows);
        var many = world.New();
        many.Start(First, "a");
        many.Stop(Next, "b");
        for (var i = 0; i < 16; i++)
        {
            many.Stop(Third, "other-" + i);
        }

        many.Start(Next, "b");
        many.Stop(First, "a");
        check("late-stop: past 16 kept Stops, the oldest is forgotten", many.Shows == "next at 0", many.Shows);
    }

    // ---------------- beside another plugin that puts back too (DogEar does, for books)
    private static async Task BesideAnotherPlugin(Action<string, bool, string?> check)
    {
        foreach (var otherFirst in new[] { true, false })
        {
            var order = otherFirst ? "the other plugin listens first" : "Web Client Fixes listens first";
            using var world = new World(otherFirst);
            world.Repair.ReportLimit = Limit;
            var s = world.New();
            s.Start(First, "a");
            s.Start(Next, "b", position: 40);
            var (shown, state) = (s.Info.NowPlayingItem, s.Info.PlayState);
            s.Stop(First, "a");
            check($"late-stop, {order}: the item is put back once, by the first to listen", s.Info.NowPlayingItem == shown && s.Info.PlayState == state && world.Other!.PutBack == (otherFirst ? 1 : 0) && world.Stepped == (otherFirst ? 0 : 1), $"{s.Shows}, other {world.Other.PutBack}, own {world.Stepped}");
            await Task.Delay(Limit + TimeSpan.FromMilliseconds(200));
            check($"late-stop, {order}: with no report, only the one that put it back takes it away", s.Shows == (otherFirst ? "next at 40" : "nothing"), s.Shows);

            var t = world.New();
            t.Start(First, "a");
            t.Start(Next, "b");
            var putBack = t.Info.NowPlayingItem;
            t.Stop(First, "a");
            t.Start(Third, "c", beforeListeners: () => t.Info.NowPlayingItem = putBack); // as if the Start weren't handled yet
            check($"late-stop, {order}: at another item's Start, only the one that put it back takes it away", t.Shows.StartsWith(otherFirst ? "next" : "nothing", StringComparison.Ordinal), t.Shows);
        }
    }

    // ---------------- switched off, checked, watched, retired
    private static void Modes(Action<string, bool, string?> check, World world, FixRetirement retire, Func<string, FixRetirement> retiredByJellyfin, Action nextDay)
    {
        var cfg = Plugin.Config;
        FixState State() => retire.Snapshot()["late-stop"];
        Session LateStop(string device = "Late")
        {
            var s = world.New(device);
            s.Start(First, "a");
            s.Start(Next, "b");
            s.Stop(First, "a");
            return s;
        }

        // Switched off: Jellyfin's behaviour. What was followed before isn't put back once it is on again.
        var stepped = world.Stepped;
        var across = world.New();
        across.Start(First, "a");
        across.Start(Next, "b");
        cfg.FixLateStop = false;
        var off = LateStop();
        across.Stop(Next, "b");
        across.Start(Third, "c");
        cfg.FixLateStop = true;
        across.Stop(First, "a");
        check("late-stop: switched off, nothing is put back or counted, and nothing followed before is put back once it is on again", off.Shows == "nothing" && across.Shows == "nothing" && world.Stepped == stepped, $"{off.Shows}, {across.Shows}, {world.Stepped - stepped}");
        check("late-stop: switched on again, no restart: put back", LateStop().Shows == "next at 0" && world.Stepped == stepped + 1, null);

        // Checking, after a Jellyfin upgrade. What tells nothing: an item's own Stop with no transcode listed, without a
        // play session id, or with another transcode listed for its play than at its Start.
        retire.OnStartup(new Version(12, 5, 0), cfg);
        var silent = world.New();
        silent.Start(First, "direct");
        silent.Stop(First, "direct", stopFirst: true);
        world.Transcode("unnamed");
        silent.Start(First, "unnamed");
        silent.Stop(First, null, stopFirst: true);
        world.Transcode("replaced");
        silent.Start(First, "replaced");
        world.Transcode("replaced");
        silent.Stop(First, "replaced", stopFirst: true);
        world.Transcode("ended");
        silent.Start(First, "ended");
        silent.Stop(First, "ended"); // Jellyfin 12.4's order: the transcode is ended first
        check("late-stop: checking, a Stop with no transcode listed, one without a play session id, one whose transcode isn't the one seen before and one whose transcode Jellyfin ended first record nothing", State() is { Mode: FixMode.Checking, Clean: 0 }, $"{State().Mode} {State().Clean}");

        // A Jellyfin that handles the Stop first: the transcode still listed as its listeners hear the stop.
        var clean = world.New("tv");
        world.Transcode("run-out");
        clean.Start(First, "run-out");
        clean.Stop(First, "run-out", stopFirst: true);
        clean.Stop(First, "run-out", stopFirst: true);
        check("late-stop: checking, on a Jellyfin that handles the Stop first: two Stops of one play record one clean pass and no bug", State() is { Mode: FixMode.Checking, Clean: 1 }, $"{State().Mode} {State().Clean}");
        var seenLater = world.New("phone");
        seenLater.Start(First, "later");
        world.Transcode("later");
        seenLater.Report(First, "later");
        seenLater.Stop(First, "later", stopFirst: true);
        check("late-stop: checking, a transcode first listed at a report: a clean pass too", State().Clean == 2, State().Clean.ToString());

        var errors = world.Errors.Count;
        world.Fail = true;
        var failing = world.New();
        failing.Start(First, "fails");
        world.Fail = false;
        check("late-stop: an error of its own doesn't reach Jellyfin's handling of the request, and is logged", world.Errors.Count == errors + 1 && world.Errors[^1].Contains("Late", StringComparison.Ordinal), string.Join(" | ", world.Errors.Skip(errors)));

        stepped = world.Stepped;
        var bug = LateStop("tv");
        check("late-stop: checking, an item that had to be put back is the bug (on until the next upgrade), and it is put back and counted", State().Mode == FixMode.Active && State().Reason!.Contains("on tv: Jellyfin handled an item's Stop after the next item's Start", StringComparison.Ordinal) && bug.Shows == "next at 0" && world.Stepped == stepped + 1, $"{State().Mode} {State().Reason} | {bug.Shows}");

        retire.OnStartup(new Version(12, 5, 1), cfg);
        var starting = world.New("tv");
        starting.Start(First, "a");
        starting.Start(Next, "b", beforeListeners: () => starting.Stop(First, "a"));
        check("late-stop: checking, so is one put back at its Start", State().Mode == FixMode.Active && State().Reason!.Contains("on tv: Jellyfin handled", StringComparison.Ordinal) && starting.Shows == "next at 0", $"{State().Mode} {State().Reason} | {starting.Shows}");

        // Watching (off, after clean passes on a Jellyfin that handles the Stop first).
        retire.OnStartup(new Version(12, 6, 0), cfg);
        foreach (var device in new[] { "d1", "d2", "d3", "d4", "d1" })
        {
            if (State().Clean == 4)
            {
                nextDay();
            }

            var passes = world.New(device);
            world.Transcode("clean-" + device);
            passes.Start(First, "clean-" + device);
            passes.Stop(First, "clean-" + device, stopFirst: true);
        }

        var watched = State().Mode == FixMode.Watching && retire.Modes(cfg).Watch.Contains("late-stop");
        var lookups = world.Lookups;
        var quiet = world.New();
        quiet.Start(First, "watched");
        quiet.Stop(First, "watched", stopFirst: true);
        check("late-stop: watched, an item's own Stop tells nothing, and no transcode is looked up", watched && State().Mode == FixMode.Watching && world.Lookups == lookups, $"{watched} {State().Mode} lookups {world.Lookups - lookups}");
        stepped = world.Stepped;
        var back = LateStop("tv");
        check("late-stop: watched, the bug brings the fix back on, and the item is put back and counted", State().Mode == FixMode.Active && State().Reason!.Contains("came back", StringComparison.Ordinal) && back.Shows == "next at 0" && world.Stepped == stepped + 1, $"{State().Mode} {State().Reason} | {back.Shows}");

        // Retired by a plugin release that knows the Jellyfin version with the fix.
        var retired = retiredByJellyfin("late-stop");
        stepped = world.Stepped;
        var passed = LateStop();
        check("late-stop: retired: nothing is put back, recorded or counted", retired.Snapshot()["late-stop"].Mode == FixMode.Retired && passed.Shows == "nothing" && world.Stepped == stepped, $"{retired.Snapshot()["late-stop"].Mode} {passed.Shows}");
    }

    // A server with late-stop among its listeners (one instance for the three, as the plugin registers it), the transcodes
    // Jellyfin lists there, and, with otherFirst given, another plugin's listener before or after it.
    internal sealed class World : IDisposable
    {
        private readonly ServiceProvider _server;
        private readonly Dictionary<string, TranscodingJob> _jobs = new();

        public World(bool? otherFirst = null)
        {
            var transcodes = Fake<ITranscodeManager>.Of((m, a) =>
            {
                if (m.Name != "GetTranscodingJob" || a!.Length != 1)
                {
                    return null;
                }

                Lookups++;
                return Fail ? throw new InvalidOperationException("no list") : _jobs.GetValueOrDefault((string)a[0]!);
            });
            Log = new FixLog(new ListLogger());
            var services = new ServiceCollection();
            services.AddSingleton(Log);
            services.AddSingleton(transcodes);
            services.AddSingleton<ILogger<LateStopRepair>>(new Lines<LateStopRepair>(Errors));
            if (otherFirst == true)
            {
                AddListener<OtherPlugin>(services);
            }

            AddListener<LateStopRepair>(services);
            if (otherFirst == false)
            {
                AddListener<OtherPlugin>(services);
            }

            _server = services.BuildServiceProvider();
            Repair = _server.GetRequiredService<LateStopRepair>();
            Other = otherFirst is null ? null : _server.GetRequiredService<OtherPlugin>();
        }

        public FixLog Log { get; }

        public LateStopRepair Repair { get; }

        public OtherPlugin? Other { get; }

        public List<string> Errors { get; } = new();

        public int Lookups { get; private set; }

        // Jellyfin's list of transcodes throws.
        public bool Fail { get; set; }

        public int Stepped => Log.Status().Single(x => x.Id == "late-stop").Count;

        public Session New(string device = "Late") => new(_server, this, device);

        // Jellyfin lists a transcode for the play, another one each time.
        public void Transcode(string play) => _jobs[play] = new TranscodingJob(NullLogger<TranscodingJob>.Instance) { PlaySessionId = play };

        // As TranscodeManager.KillTranscodingJobs (12.4, 224-236): off the list at once.
        public void End(string? play)
        {
            if (play is not null)
            {
                _jobs.Remove(play);
            }
        }

        public void Dispose()
        {
            Log.Dispose();
            _server.Dispose();
        }

        private static void AddListener<T>(IServiceCollection services)
            where T : class, IEventConsumer<PlaybackStartEventArgs>, IEventConsumer<PlaybackProgressEventArgs>, IEventConsumer<PlaybackStopEventArgs>
        {
            services.AddSingleton<T>();
            services.AddSingleton<IEventConsumer<PlaybackStartEventArgs>>(sp => sp.GetRequiredService<T>());
            services.AddSingleton<IEventConsumer<PlaybackProgressEventArgs>>(sp => sp.GetRequiredService<T>());
            services.AddSingleton<IEventConsumer<PlaybackStopEventArgs>>(sp => sp.GetRequiredService<T>());
        }
    }

    // A session on a server. Each method does to it what Jellyfin's of the same kind does (SessionManager.cs 12.4:
    // UpdateNowPlayingItem 382-460, RemoveNowPlayingItem 466-478, OnPlaybackStopped 1062-1174), then awaits the
    // server's listeners in their order, as EventManager does. stopFirst: a Jellyfin that handles the Stop before it
    // ends the play's transcode; otherwise the transcode is ended first, as 12.4 does.
    internal sealed class Session(IServiceProvider server, World world, string device)
    {
        public SessionInfo Info { get; } = new(Fake<ISessionManager>.Of((_, _) => null), NullLogger.Instance) { Id = "late", DeviceId = "id-" + device, DeviceName = device, Client = "Jellyfin Web" };

        public string Shows => Info.NowPlayingItem is { } item ? $"{item.Name} at {Info.PlayState.PositionTicks ?? 0}{(Info.PlayState.IsPaused ? " paused" : string.Empty)}" : "nothing";

        public void Start(BaseItem? item, string? id, long position = 0, Action? beforeListeners = null)
        {
            Update(item, position, false, true);
            var shown = Info.NowPlayingItem;
            beforeListeners?.Invoke();
            Started(item, id, shown, position);
        }

        // A Start's second part: Jellyfin tells the listeners.
        public void Started(BaseItem? item, string? id, BaseItemDto? shown, long position) =>
            Publish(new PlaybackStartEventArgs { Session = Info, Item = item, MediaInfo = shown, MediaSourceId = "source", PlaybackPositionTicks = position, PlaySessionId = id });

        public void Report(BaseItem item, string? id, long position = 0, bool paused = false, bool automated = false, Action? beforeListeners = null)
        {
            Update(item, position, paused, !automated);
            beforeListeners?.Invoke();
            Publish(new PlaybackProgressEventArgs { Session = Info, Item = item, PlaySessionId = id, IsAutomated = automated });
        }

        public void Stop(BaseItem item, string? id, Action? beforeListeners = null, bool stopFirst = false)
        {
            if (!stopFirst)
            {
                world.End(id);
            }

            Clear(item);
            beforeListeners?.Invoke();
            Stopped(item, id);
            if (stopFirst)
            {
                world.End(id);
            }
        }

        // A Stop's first part: Jellyfin clears the session.
        public void Clear(BaseItem item)
        {
            Info.PlaylistItemId = "entry of " + item.Name;
            Info.NowPlayingItem = null;
            Info.FullNowPlayingItem = null;
            Info.PlayState = new PlayerStateInfo();
        }

        // Its second: Jellyfin tells the listeners.
        public void Stopped(BaseItem? item, string? id) => Publish(new PlaybackStopEventArgs { Session = Info, Item = item, PlaySessionId = id });

        public void Update(BaseItem? item, long position, bool paused, bool fromApp)
        {
            Info.FullNowPlayingItem = item;
            Info.NowPlayingItem = item is null ? null : Info.NowPlayingItem is { } current && current.Id == item.Id ? current : new BaseItemDto { Id = item.Id, Name = item.Name, RunTimeTicks = TimeSpan.TicksPerHour };
            Info.PlayState.PositionTicks = position;
            Info.PlayState.IsPaused = paused;
            Info.PlaylistItemId = "entry of " + item?.Name;
            Info.LastPlaybackCheckIn = fromApp ? DateTime.UtcNow : Info.LastPlaybackCheckIn;
        }

        private void Publish<T>(T args)
            where T : EventArgs
        {
            foreach (var listener in server.GetServices<IEventConsumer<T>>())
            {
                listener.OnEvent(args).GetAwaiter().GetResult();
            }
        }
    }

    // Another plugin that puts back what a late Stop cleared, in the plainest way: what each session showed at its last
    // Start, when a Stop of another item leaves the session showing nothing. It takes nothing away.
    internal sealed class OtherPlugin : IEventConsumer<PlaybackStartEventArgs>, IEventConsumer<PlaybackProgressEventArgs>, IEventConsumer<PlaybackStopEventArgs>
    {
        private readonly Dictionary<SessionInfo, (BaseItem Item, BaseItemDto Shown, PlayerStateInfo State)> _started = new();

        public int PutBack { get; private set; }

        public Task OnEvent(PlaybackStartEventArgs eventArgs)
        {
            if (eventArgs is { Session: { NowPlayingItem: { } shown } session, Item: { } item })
            {
                _started[session] = (item, shown, session.PlayState);
            }

            return Task.CompletedTask;
        }

        public Task OnEvent(PlaybackProgressEventArgs eventArgs) => Task.CompletedTask;

        public Task OnEvent(PlaybackStopEventArgs eventArgs)
        {
            if (eventArgs.Session is { NowPlayingItem: null } session && _started.TryGetValue(session, out var started) && started.Item.Id != eventArgs.Item?.Id)
            {
                session.PlayState = started.State;
                session.FullNowPlayingItem = started.Item;
                session.NowPlayingItem = started.Shown;
                PutBack++;
            }

            return Task.CompletedTask;
        }
    }
}
