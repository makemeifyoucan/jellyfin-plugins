// ---------------- The next item, cleared by a transcoded item's late Stop, put back (dogear-bug-late-stop-copy)
// LateStopRepair as the plugin registers it, over real SessionInfo objects that a stand-in for Jellyfin's SessionManager
// changes the way 12.4 does. Standing aside is checked in TwoCopies.cs.
using Jellyfin.Plugin.DogEar;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Audio;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Session;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

static class LateStopTests
{
    private static readonly TimeSpan Limit = TimeSpan.FromMilliseconds(600);

    private static readonly AudioBook First = new() { Id = Guid.NewGuid(), Name = "first" };
    private static readonly AudioBook Next = new() { Id = Guid.NewGuid(), Name = "next" };
    private static readonly AudioBook Third = new() { Id = Guid.NewGuid(), Name = "third" };
    private static readonly Audio Song = new() { Id = Guid.NewGuid(), Name = "song" };
    private static readonly Audio OtherSong = new() { Id = Guid.NewGuid(), Name = "other song" };

    public static async Task Run(Action<string, bool, string?> check)
    {
        var services = new ServiceCollection();
        new PluginServiceRegistrator().RegisterServices(services, Fake<IServerApplicationHost>.Create((_, _) => null));
        services.AddLogging();
        using var server = services.BuildServiceProvider();
        var repair = server.GetRequiredService<LateStopRepair>();
        check("late stop: an item put back waits 30 s for a report, less than the 5 minutes of Jellyfin's idle check", repair.ReportLimit == TimeSpan.FromSeconds(30), repair.ReportLimit.ToString());
        repair.ReportLimit = Limit;
        Session New() => new(server, typeof(LateStopRepair));
        PutBack(check, New);
        LeftAlone(check, New);
        await TakenAway(check, New);
    }

    // ---------------- what is put back
    private static void PutBack(Action<string, bool, string?> check, Func<Session> newSession)
    {
        foreach (var (before, next, what) in new (BaseItem, BaseItem, string)[] { (First, Next, "a book after a book"), (Song, Next, "a book after a song"), (First, Song, "a song after a book") })
        {
            foreach (var id in new[] { "b", null })
            {
                var s = newSession();
                s.Start(before, "a");
                s.Start(next, id, position: 70);
                var (shown, state) = (s.Info.NowPlayingItem, s.Info.PlayState);
                s.Stop(before, "a");
                check($"late stop: {what} is put back as it was, its play {(id is null ? "without an id" : "with an id")}",
                    s.Info.NowPlayingItem == shown && shown.Id == next.Id && s.Info.PlayState == state && state.PositionTicks == 70 && s.Info.FullNowPlayingItem == next
                    && s.Info.PlaylistItemId == "entry of " + next.Name, s.Shows);
            }
        }

        var paused = newSession();
        paused.Start(First, "a");
        paused.Start(Next, "b");
        paused.Report(Next, "b", position: 90, paused: true);
        paused.Stop(First, "a");
        check("late stop: a pause reported before the late Stop is kept", paused.Shows == "next at 90 paused", paused.Shows);

        var pausing = newSession();
        pausing.Start(First, "a");
        pausing.Start(Next, "b");
        pausing.Report(Next, "b", position: 95, paused: true, beforeConsumers: () => pausing.Stop(First, "a"));
        check("late stop: a pause whose report isn't done yet is kept", pausing.Shows == "next at 95 paused", pausing.Shows);

        // A report handled right after the late Stop cleared the session, before the Stop's consumers: Jellyfin made a new state.
        var again = newSession();
        again.Start(First, "a");
        again.Start(Song, "s");
        again.Start(Next, "b");
        again.Stop(First, "a", beforeConsumers: () => again.Report(Next, "b", position: 80));
        again.Report(Next, "b", position: 85);
        again.Stop(Song, "s");
        check("late stop: put back after a second late Stop, with what the last report said", again.Shows == "next at 85", again.Shows);

        var two = newSession();
        two.Start(First, "a");
        two.Start(Song, "s");
        two.Start(Next, "b");
        two.Stop(First, "a");
        var afterOne = two.Shows;
        two.Stop(Song, "s");
        check("late stop: put back after each of two late Stops", afterOne == "next at 0" && two.Shows == "next at 0", $"{afterOne}, {two.Shows}");

        void Back(string what, string item, Action<Session> play)
        {
            var s = newSession();
            play(s);
            check("late stop: put back " + what, s.Shows == item + " at 0", s.Shows);
        }

        Back("when a Stop of a third item without a play id came before the Start", "next", s => { s.Start(First, "a"); s.Stop(Third, null); s.Start(Next, null); s.Stop(First, "a"); });
        Back("when it is the item before again, in a play of its own", "first", s => { s.Start(First, "a"); s.Start(Next, "b"); s.Stop(First, "a"); s.Start(First, "a2"); s.Stop(Next, "b"); });
        Back("when an earlier play of it had been stopped before its Start", "next", s => { s.Start(First, "a"); s.Stop(Next, null); s.Start(Next, null); s.Start(First, "a2"); s.Start(Next, null); s.Stop(First, "a2"); });
        Back("when it plays again after it ran out, which jellyfin-web stops twice", "next", s => { s.Start(Next, null); s.Stop(Next, null); s.Stop(Next, null); s.Start(First, "a"); s.Start(Next, null); s.Stop(First, "a"); });

        Back("and stays as it starts again, though a Stop like that Start's own was kept from before", "next", s => { s.Start(Next, null); s.Start(First, "a"); s.Stop(Next, null); s.Start(Next, "b"); s.Stop(First, "a"); s.Start(Next, null); });

        Back("when it is a third item, whose Start wasn't done yet", "third", s => { s.Start(First, "a"); s.Start(Next, "b"); s.Start(Third, "c", beforeConsumers: () => s.Stop(First, "a")); });

        // One of Jellyfin's 1 s ticks for the item before, under way as the next one started: it shows that item, until the
        // next item's own tick.
        var tick = newSession();
        tick.Start(First, "a");
        tick.Start(Next, "b", position: 30);
        tick.Report(First, "a", position: 20, automated: true);
        tick.Report(Next, "b", position: 31, automated: true);
        tick.Stop(First, "a");
        check("late stop: put back after a last tick of the item before", tick.Shows == "next at 31", tick.Shows);

        // Jellyfin showed the next item, then a late Stop cleared it before Jellyfin told the consumers of its Start
        // (dogear-bug-server-review-0-10-1-low, point 5): put back at whichever event comes last, from what the Start's holds.
        foreach (var (before, next) in new (BaseItem, BaseItem)[] { (First, Next), (Song, Next), (First, Song) })
        {
            foreach (var stopFirst in new[] { true, false })
            {
                var s = newSession();
                s.Start(before, "a");
                s.Start(next, "b", position: 70, beforeConsumers: () =>
                {
                    s.Clear(before);
                    if (stopFirst) { s.Stopped(before, "a"); }
                });
                if (!stopFirst) { s.Stopped(before, "a"); }
                check($"late stop: {next.Name} after {before.Name}, cleared before its Start was done, is put back, the {(stopFirst ? "Stop" : "Start")}'s event first",
                    s.Shows == next.Name + " at 70" && s.Info.FullNowPlayingItem == next && s.Info.PlayState is { CanSeek: true, MediaSourceId: "source" }, s.Shows);
                s.Report(next, "b", position: 80);
                s.Stop(Third, "c");
                check("late stop: ...and again after another late Stop, with what a report said", s.Shows == next.Name + " at 80", s.Shows);
                s.Stop(next, "b");
                check("late stop: ...and not after its own Stop", s.Shows == "nothing", s.Shows);
            }
        }

        var (one, other) = (newSession(), newSession());
        one.Start(First, "a");
        other.Start(Third, "c");
        one.Start(Next, "b");
        other.Stop(Third, "c");
        one.Stop(First, "a");
        check("late stop: each session gets back its own item", one.Shows == "next at 0" && other.Shows == "nothing", $"{one.Shows}, {other.Shows}");
    }

    // ---------------- what stays as Jellyfin leaves it
    private static void LeftAlone(Action<string, bool, string?> check, Func<Session> newSession)
    {
        void Nothing(string what, Action<Session> play)
        {
            var s = newSession();
            play(s);
            check("late stop: nothing is put back " + what, s.Shows == "nothing" && s.Info.PlayState is not null, s.Shows);
        }

        Nothing("after a song's late Stop when a song plays (Web Client Fixes' part)", s => { s.Start(Song, "a"); s.Start(OtherSong, "b"); s.Stop(Song, "a"); });
        Nothing("at an item's own Stop", s => { s.Start(First, "a"); s.Start(Next, "b"); s.Stop(Next, "b"); });
        Nothing("at an item's own Stop without a play id", s => { s.Start(First, "a"); s.Start(Next, null); s.Stop(Next, null); });
        Nothing("at an item's own Stop when its play id changed on the way", s => { s.Start(First, "a"); s.Start(Next, "b"); s.Stop(Next, "b2"); });
        Nothing("when a Stop has the play id of what plays, for another item", s => { s.Start(First, "a"); s.Start(Next, "a"); s.Stop(First, "a"); });
        Nothing("when the same item plays again", s => { s.Start(First, "a"); s.Start(First, "b"); s.Stop(First, "a"); });
        Nothing("when the next item was stopped before the late Stop", s => { s.Start(First, "a"); s.Start(Next, "b"); s.Stop(Next, "b"); s.Stop(First, "a"); });
        Nothing("when the next item's Stop was handled before its Start", s => { s.Start(First, "a"); s.Stop(Next, "b"); s.Start(Next, "b"); s.Stop(First, "a"); });
        Nothing("when that Stop had no play id", s => { s.Start(First, "a"); s.Stop(Next, null); s.Start(Next, null); s.Stop(First, "a"); });
        Nothing("when it had none, nor had a play of the item just before", s => { s.Start(Next, null); s.Stop(Next, null); s.Start(First, "a"); s.Stop(Next, null); s.Start(Next, null); s.Stop(First, "a"); });
        Nothing("when neither it nor the item before had a play id", s => { s.Start(Song, "s"); s.Start(First, null); s.Stop(Next, null); s.Start(Next, null); s.Stop(Song, "s"); });
        Nothing("when another late Stop came between that Stop and its Start", s => { s.Start(First, "a"); s.Start(Third, "c"); s.Stop(Next, "b"); s.Stop(First, "a"); s.Start(Next, "b"); s.Stop(Third, "c"); });
        Nothing("when the next two items' Stops were each handled before their Starts", s => { s.Start(First, "a"); s.Stop(Next, "b"); s.Start(Next, "b"); s.Stop(Third, "c"); s.Start(Third, "c"); s.Stop(First, "a"); });
        Nothing("when the item skipped after one that ran out was stopped before its Start", s => { s.Start(First, "a"); s.Stop(First, "a"); s.Stop(Next, "b"); s.Start(Next, "b"); s.Stop(First, "a"); });
        Nothing("when the last tick was one of the item before, which wrote its place over the next one's", s => { s.Start(First, "a"); s.Start(Next, "b"); s.Report(First, "a", automated: true); s.Stop(First, "a"); });
        Nothing("once such a tick, still being handled as the late Stop came, is done", s => { s.Start(First, "a"); s.Start(Next, "b"); s.Report(First, "a", automated: true, beforeConsumers: () => s.Stop(First, "a")); });
        Nothing("after the app's own report of another item, even once a tick shows the item that started again", s => { s.Start(First, "a"); s.Start(Next, "b"); s.Report(Third, "c"); s.Report(Next, "b", automated: true); s.Stop(First, "a"); });
        Nothing("when a late report came before such a Stop", s => { s.Start(First, "a"); s.Start(Next, "b"); s.Report(First, "a"); s.Stop(Third, "c"); s.Start(Third, "c"); s.Stop(First, "a"); });
        Nothing("when a report of a third item isn't done yet", s => { s.Start(First, "a"); s.Start(Next, "b"); s.Report(Third, "c", beforeConsumers: () => s.Stop(First, "a")); });
        Nothing("at a Stop without a play id (Jellyfin's idle check)", s => { s.Start(Next, "b"); s.Stop(First, null); });
        Nothing("when another item was reported since the Start", s => { s.Start(First, "a"); s.Start(Next, "b"); s.Report(Third, "c"); s.Stop(First, "a"); });
        Nothing("at a Stop of an item that had no Start", s => { s.Start(First, "a"); s.Report(Next, "b"); s.Stop(Next, "b"); });
        Nothing("when nothing had started", s => s.Stop(First, "a"));
        Nothing("when the item that started isn't in the library", s => { s.Start(First, "a"); s.Start(Next, "b"); s.Start(null, "c"); s.Stop(First, "a"); });
        Nothing("when a song's late Stop came before a song's Start was done", s => { s.Start(Song, "a"); s.Start(OtherSong, "b", beforeConsumers: () => s.Stop(Song, "a")); });
        Nothing("when a Stop with the play id of what starts did", s => { s.Start(First, "a"); s.Start(Next, "b", beforeConsumers: () => s.Stop(First, "b")); });
        Nothing("when a Stop without a play id did (Jellyfin's idle check)", s => { s.Start(First, "a"); s.Start(Next, "b", beforeConsumers: () => s.Stop(First, null)); });
        Nothing("when the item's own Stop did, after a late one", s => { s.Start(First, "a"); s.Start(Next, "b", beforeConsumers: () => { s.Stop(First, "a"); s.Stop(Next, "b"); }); });
        Nothing("when that Stop had no play id", s => { s.Start(First, "a"); s.Start(Next, null, beforeConsumers: () => { s.Stop(First, "a"); s.Stop(Next, null); }); });
        Nothing("when only its own Stop, not done yet, cleared it: the one before had stopped in time", s => { s.Start(First, "a"); s.Stop(First, "a"); s.Start(Next, null, beforeConsumers: () => s.Clear(Next)); });
        Nothing("at the item's own Stop, not done yet as a late one was", s => { s.Start(First, "a"); s.Start(Next, null, beforeConsumers: () => { s.Stop(First, "a"); s.Clear(Next); }); s.Stopped(Next, null); });

        Nothing("when only its own Stop, which nothing tells apart from a later play's, came before its Start was done, and another late Stop after", s => { s.Start(First, "a"); s.Stop(First, "a"); s.Start(Next, null, beforeConsumers: () => s.Stop(Next, null)); s.Stop(First, "a"); });
        Nothing("when two Starts were handled at once, and the session showed the other", s => { s.Start(First, "a"); s.Start(Next, "b", beforeConsumers: () => s.Start(Third, "c")); s.Stop(First, "a"); });

        var next = newSession();
        next.Start(First, "a");
        next.Start(Next, "b");
        next.Stop(First, "a", beforeConsumers: () => next.Start(Third, "c"));
        check("late stop: an item that started since the session was cleared stays", next.Shows == "third at 0", next.Shows);

        var starting = newSession();
        starting.Start(First, "a");
        starting.Start(Next, "b");
        starting.Stop(First, "a", beforeConsumers: () => starting.Update(Third, 0, false, true)); // its consumers come later
        check("late stop: so does one whose Start isn't done yet", starting.Shows == "third at 0", starting.Shows);

        // One of Jellyfin's ticks, under way as the Stop came, shows the item again.
        var ticked = newSession();
        ticked.Start(Next, "b");
        var shown = ticked.Info.NowPlayingItem;
        ticked.Stop(Next, "b", beforeConsumers: () => ticked.Info.NowPlayingItem = shown);
        check("late stop: at an item's own Stop, only what was put back is taken away", ticked.Shows == "next at 0", ticked.Shows);

        // The late Stop comes between Jellyfin's clearing for the next item's own Stop and that Stop's consumers.
        var both = newSession();
        both.Start(First, "a");
        both.Start(Next, "b");
        var between = string.Empty;
        both.Stop(Next, "b", beforeConsumers: () => { both.Stop(First, "a"); between = both.Shows; });
        check("late stop: put back while the item's own Stop is being handled, it is taken away again at that Stop", between == "next at 0" && both.Shows == "nothing", $"{between}, {both.Shows}");
    }

    // ---------------- without a report from the app
    private static async Task TakenAway(Action<string, bool, string?> check, Func<Session> newSession)
    {
        Session Cleared(Action<Session>? beforeConsumers = null)
        {
            var s = newSession();
            s.Start(First, "a");
            s.Start(Next, "b", position: 60);
            s.Stop(First, "a", beforeConsumers: () => beforeConsumers?.Invoke(s));
            return s;
        }

        var (gone, ticking, reported, pausedLater, restarted, other, twice, revived) = (Cleared(), Cleared(), Cleared(), Cleared(), Cleared(), Cleared(), Cleared(), Cleared());
        var during = Cleared(s => s.Report(Next, "b", position: 66)); // reported again as the session was just cleared: not put back
        ticking.Report(Next, "b", position: 61, automated: true);
        reported.Report(Next, "b", position: 62);
        pausedLater.Report(Next, "b", position: 63, paused: true);
        restarted.Start(Next, "b2");

        // The late Stop handled between Jellyfin's part of the same item's next Start and that Start's consumers.
        var restarting = newSession();
        restarting.Start(First, "a");
        restarting.Start(Next, "b");
        restarting.Start(Next, "b2", beforeConsumers: () => restarting.Stop(First, "a"));
        var whileRestarting = restarting.Shows;

        // The same between the parts of another item's Start: what is put back then is known from the Start's event alone.
        var early = newSession();
        early.Start(First, "a");
        early.Start(Next, "b", beforeConsumers: () => early.Stop(First, "a"));
        var earlyFirst = early.Shows;
        other.Start(Third, "c");
        revived.Info.NowPlayingItem = new BaseItemDto { Id = Next.Id, Name = Next.Name }; // Jellyfin's own, not what was put back
        var atFirst = gone.Shows;
        await Task.Delay(Limit / 2);
        twice.Report(Next, "b", position: 64);
        twice.Stop(Song, "s"); // a second late Stop: put back again, with a wait of its own
        await Task.Delay((Limit / 2) + TimeSpan.FromMilliseconds(60));
        var twiceThen = twice.Shows;
        SpinWait.SpinUntil(() => gone.Shows == "nothing" && ticking.Shows == "nothing" && twice.Shows == "nothing" && restarting.Shows == "nothing" && early.Shows == "nothing", 3000);
        check("late stop: an item put back whose app sends no report is taken away again", atFirst == "next at 60" && gone.Shows == "nothing" && gone.Info.PlayState.PositionTicks is null && gone.Info.FullNowPlayingItem is null, $"{atFirst}, {gone.Shows}");
        check("late stop: so is one put back as it was starting again", whileRestarting == "next at 0" && restarting.Shows == "nothing", $"{whileRestarting}, {restarting.Shows}");
        check("late stop: so is one cleared before its Start was done", earlyFirst == "next at 0" && early.Shows == "nothing", $"{earlyFirst}, {early.Shows}");
        check("late stop: Jellyfin's own ticks between reports aren't a report", ticking.Shows == "nothing", ticking.Shows);
        check("late stop: put back twice, it waits for a report from the second time on", twiceThen == "next at 64" && twice.Shows == "nothing", $"{twiceThen}, {twice.Shows}");
        check("late stop: an item its app reported again stays", reported.Shows == "next at 62" && pausedLater.Shows == "next at 63 paused" && during.Shows == "next at 66", $"{reported.Shows}, {pausedLater.Shows}, {during.Shows}");
        check("late stop: an item started since stays, the same one too", restarted.Shows == "next at 0" && other.Shows == "third at 0", $"{restarted.Shows}, {other.Shows}");
        check("late stop: only what was put back is taken away", revived.Shows.StartsWith("next", StringComparison.Ordinal), revived.Shows);
        gone.Report(Next, "b", position: 65);
        check("late stop: a report after that shows the item again, as Jellyfin does", gone.Shows == "next at 65", gone.Shows);
    }

    // A session and one copy's consumers on a server. Each method does to it what Jellyfin's of the same kind does
    // (SessionManager.cs 12.4: UpdateNowPlayingItem lines 382-460, RemoveNowPlayingItem 466-478, OnPlaybackStart
    // 765-826, OnPlaybackStopped 1062-1174), then awaits them.
    internal sealed class Session(IServiceProvider server, Type consumers)
    {
        public SessionInfo Info { get; } = new(Fake<ISessionManager>.Create((_, _) => null), NullLogger.Instance) { Id = "late", DeviceId = "dev-late", DeviceName = "Late" };

        public string Shows => Info.NowPlayingItem is { } item ? $"{item.Name} at {Info.PlayState.PositionTicks ?? 0}{(Info.PlayState.IsPaused ? " paused" : string.Empty)}" : "nothing";

        public void Start(BaseItem? item, string? id, long position = 0, Action? beforeConsumers = null)
        {
            Update(item, position, false, true);
            var shown = Info.NowPlayingItem;
            beforeConsumers?.Invoke();
            Publish(new PlaybackStartEventArgs { Session = Info, Item = item, MediaInfo = shown, MediaSourceId = "source", PlaybackPositionTicks = position, PlaySessionId = id });
        }

        public void Report(BaseItem item, string? id, long position = 0, bool paused = false, bool automated = false, Action? beforeConsumers = null)
        {
            Update(item, position, paused, !automated);
            beforeConsumers?.Invoke();
            Publish(new PlaybackProgressEventArgs { Session = Info, Item = item, PlaySessionId = id, IsAutomated = automated });
        }

        public void Stop(BaseItem item, string? id, Action? beforeConsumers = null)
        {
            Clear(item);
            beforeConsumers?.Invoke();
            Stopped(item, id);
        }

        /// <summary>A Stop's first part: Jellyfin clears the session.</summary>
        public void Clear(BaseItem item)
        {
            Info.PlaylistItemId = "entry of " + item.Name;
            Info.NowPlayingItem = null;
            Info.FullNowPlayingItem = null;
            Info.PlayState = new PlayerStateInfo();
        }

        /// <summary>Its second: Jellyfin tells the consumers.</summary>
        public void Stopped(BaseItem item, string? id) => Publish(new PlaybackStopEventArgs { Session = Info, Item = item, PlaySessionId = id });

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
            foreach (var consumer in server.GetServices<IEventConsumer<T>>().Where(c => c.GetType() == consumers))
            {
                consumer.OnEvent(args).GetAwaiter().GetResult();
            }
        }
    }
}
