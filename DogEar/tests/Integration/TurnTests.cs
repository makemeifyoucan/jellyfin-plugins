// ---------------- The numbering of start and stop requests (dogear-bug-autoresume-wait-rewrite)
// DeviceTurnsFilter's route match, its numbering of requests through a fake IAuthorizationContext, StartTurnConsumer, and
// DeviceTurns' own rules. Run through Arrivals.UnitTests; standing aside is checked in TwoCopies.cs alone.
using System.Reflection;
using System.Text;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Net;
using MediaBrowser.Controller.Session;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Route = Jellyfin.Plugin.DogEar.Playback.DeviceTurnsFilter.Route;

static class TurnTests
{
    private static readonly User Listener = new("turns", "Default", "Default");
    private static readonly Guid Book = Guid.NewGuid();
    private static readonly Guid Song = Guid.NewGuid();
    private const string Client = "Jellyfin Web";
    private const string Device = "dev-turns";

    private static string Key => DeviceTurns.KeyOf(Client, Device, Listener.Id);

    public static async Task Run(Action<string, bool, string?> check)
    {
        Routes(check);
        await Filter(check);
        Consumer(check);
        await Turns(check);
    }

    // ---------------- the route match
    private static void Routes(Action<string, bool, string?> check)
    {
        var id = Guid.NewGuid();
        string Of(string method, string path) => DeviceTurnsFilter.RouteOf(method, path, out var item) + (item is { } g ? ":" + (g == id ? "id" : g.ToString()) : string.Empty);
        var cases = new (string Method, string Path, string Want)[]
        {
            ("POST", "/Sessions/Playing", "Start"),
            ("post", "/jellyfin/sessions/PLAYING/", "Start"),
            ("POST", "/Sessions/Playing/Stopped", "StopWithBody"),
            ("POST", "/base/Sessions/Playing/stopped/", "StopWithBody"),
            ("POST", $"/PlayingItems/{id}", "Start:id"),
            ("POST", $"/Users/{Listener.Id}/PlayingItems/{id:N}", "Start:id"),
            ("DELETE", $"/PlayingItems/{id}", "Stop:id"),
            ("delete", $"/base/Users/{Listener.Id}/playingitems/{id}/", "Stop:id"),
            ("DELETE", "/PlayingItems/not-an-id", "Stop"),
            ("DELETE", $"/PlayingItems/{Guid.Empty}", "Stop"),
            ("POST", "/Sessions/Capabilities", "Opening"),
            ("POST", "/base/sessions/capabilities/FULL/", "Opening"),
            ("GET", "/Sessions/Capabilities/Full", "None"),
            ("POST", "/Capabilities/Full", "None"),
            ("POST", "/Sessions/Playing/Progress", "None"),
            ("POST", "/Sessions/Playing/Ping", "None"),
            ("POST", $"/PlayingItems/{id}/Progress", "None"),
            ("GET", "/Sessions/Playing", "None"),
            ("GET", $"/PlayingItems/{id}", "None"),
            ("POST", "/Sessions", "None"),
            ("POST", "/", "None"),
        };
        var wrong = cases.Where(c => Of(c.Method, c.Path) != c.Want).Select(c => $"{c.Method} {c.Path}: {Of(c.Method, c.Path)}").ToList();
        check("turns: the start, stop and opening routes, by method, case, base URL and trailing slash; Progress and Ping not", wrong.Count == 0, string.Join(" | ", wrong));

        var body = (string json) => QueuedPlay.OfBody(Encoding.UTF8.GetBytes(json))?.Item;
        check("turns: a stop body's ItemId, its name in any case, with or without dashes",
            body($"{{\"ItemId\":\"{id}\"}}") == id && body($"{{\"itemid\":\"{id:N}\",\"PlaySessionId\":\"\"}}") == id && body($"{{\"PositionTicks\":5,\"ITEMID\":\"{id}\"}}") == id, null);
        check("turns: a stop body that isn't JSON, has no ItemId, or an empty or unreadable one: no item",
            body("not json") is null && body("{\"PositionTicks\":5}") is null && body($"{{\"ItemId\":\"{Guid.Empty}\"}}") is null
            && body("{\"ItemId\":\"x\"}") is null && body("{\"ItemId\":5}") is null && body("[1]") is null && body(string.Empty) is null, null);
    }

    // ---------------- the filter
    // The fake's answer for each request; set per case.
    private static Func<HttpRequest, Task<AuthorizationInfo>> answer = _ => Task.FromResult(Signed());

    private static AuthorizationInfo Signed(string client = Client, string device = Device) => new() { User = Listener, Client = client, DeviceId = device };

    private static readonly IAuthorizationContext Auth = Fake<IAuthorizationContext>.Create((m, a) =>
        m.Name == "GetAuthorizationInfo" && a![0] is HttpRequest request ? answer(request) : throw new NotSupportedException(m.Name));

    // The filter's middleware ahead of a last step that reads the body whole, as Jellyfin's model binding would.
    private sealed class Pipe
    {
        public Pipe(DeviceTurns turns, IAuthorizationContext? auth)
        {
            var app = new ApplicationBuilder(new ServiceCollection().BuildServiceProvider());
            new DeviceTurnsFilter(turns, NullLogger<DeviceTurnsFilter>.Instance, auth).Configure(a => a.Run(async context =>
            {
                Reached++;
                Untouched.Add(ReferenceEquals(context.Request.Body, _sent));
                try
                {
                    using var reader = new StreamReader(context.Request.Body, leaveOpen: true);
                    Bodies.Add(await reader.ReadToEndAsync());
                }
                catch (IOException)
                {
                    Bodies.Add("(cut off)"); // Jellyfin answers it 400
                }
            }))(app);
            Run = app.Build();
        }

        public RequestDelegate Run { get; }

        public int Reached { get; private set; }

        public List<string> Bodies { get; } = new();

        // Whether each request's body reached the last step as it was sent: not buffered, so the filter didn't read it.
        public List<bool> Untouched { get; } = new();

        private Stream? _sent;

        public async Task<HttpContext> Send(string method, string path, string? body = null, Stream? stream = null)
        {
            var context = new DefaultHttpContext();
            context.Request.Method = method;
            context.Request.Path = path;
            context.Request.Body = _sent = stream ?? new OneWay(Encoding.UTF8.GetBytes(body ?? string.Empty));
            await Run(context);
            return context;
        }
    }

    private static Turn? TurnIn(HttpContext context) => context.Items.TryGetValue(DeviceTurnsFilter.ItemsKey, out var t) ? t as Turn : null;

    private static int Unknown(DeviceTurns turns) =>
        ((SortedSet<long>)typeof(DeviceTurns).GetField("_unknown", BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(turns)!).Count;

    private static long Sequence(DeviceTurns turns) => (long)typeof(DeviceTurns).GetField("_sequence", BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(turns)!;

    // A body as Kestrel gives it: read once, from the start, no seeking (so EnableBuffering wraps it).
    private class OneWay(byte[] bytes) : MemoryStream(bytes)
    {
        public override bool CanSeek => false;
    }

    // An accessor of its own: HttpContextAccessor keeps its context in an AsyncLocal every instance shares.
    private sealed class Accessor : IHttpContextAccessor
    {
        public HttpContext? HttpContext { get; set; }
    }

    // A body whose upload is slow: its first read waits until Arrive.
    private sealed class Slow(byte[] bytes) : OneWay(bytes)
    {
        private readonly TaskCompletionSource _arrived = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public void Arrive() => _arrived.TrySetResult();

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            await _arrived.Task;
            return await base.ReadAsync(buffer, cancellationToken);
        }
    }

    // A body whose upload is cut off: every read throws.
    private sealed class CutOff(byte[] bytes) : OneWay(bytes)
    {
        public override int Read(byte[] buffer, int offset, int count) => throw new IOException("upload cut off");

        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) => throw new IOException("upload cut off");

        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) => throw new IOException("upload cut off");
    }

    // After a start numbered 1 (`Alone`), a stop request: which of the book's and the song's waits it kills.
    private static async Task<(bool BookLive, bool SongLive, int Unknown, int Reached)> StopKills(string method, string path, string? body = null, Stream? stream = null)
    {
        var turns = new DeviceTurns();
        var start = turns.Alone(Key);
        var pipe = new Pipe(turns, Auth);
        await pipe.Send(method, path, body, stream);
        return (turns.IfLive(start, Book), turns.IfLive(start, Song), Unknown(turns), pipe.Reached);
    }

    private static async Task Filter(Action<string, bool, string?> check)
    {
        var config = Plugin.Config;
        answer = _ => Task.FromResult(Signed());

        // A start: numbered, stored as the key's latest, and put in Items; the request passed on.
        var turns = new DeviceTurns();
        var pipe = new Pipe(turns, Auth);
        var started = await pipe.Send("POST", "/Sessions/Playing", "{}");
        var turn = TurnIn(started);
        check("turns: a start is numbered under its device's key (client, device, user), stored as its latest and put in Items",
            turn is { Number: 1 } && turn.Key == Key && turns.IfLive(new Turn(Key.ToUpperInvariant(), 1), Book) && pipe.Reached == 1 && Unknown(turns) == 0, turn?.ToString());
        answer = _ => Task.FromResult(Signed(client: "Jellyfin Android"));
        var otherClient = await new Pipe(turns, Auth).Send("POST", "/Sessions/Playing", "{}");
        answer = _ => Task.FromResult(Signed());
        check("turns: two clients on one device are two keys", TurnIn(otherClient)?.Key == DeviceTurns.KeyOf("Jellyfin Android", Device, Listener.Id)
            && turns.IfLive(new Turn(Key, 1), Book), TurnIn(otherClient)?.ToString());

        // The number is taken before the lookup's await: the first to arrive has the smaller, whichever lookup ends first.
        turns = new DeviceTurns();
        pipe = new Pipe(turns, Auth);
        var (firstLookup, secondLookup) = (new TaskCompletionSource<AuthorizationInfo>(), new TaskCompletionSource<AuthorizationInfo>());
        var lookups = new Queue<TaskCompletionSource<AuthorizationInfo>>(new[] { firstLookup, secondLookup });
        answer = _ => lookups.Dequeue().Task;
        var first = pipe.Send("POST", "/Sessions/Playing", "{}");
        var second = pipe.Send("POST", "/Sessions/Playing", "{}");
        var whileLooking = Unknown(turns);
        secondLookup.SetResult(Signed());
        await second;
        var afterOne = Unknown(turns);
        firstLookup.SetResult(Signed());
        var firstContext = await first;
        answer = _ => Task.FromResult(Signed());
        check("turns: numbers follow arrival, taken before the lookup, each in the set being looked up until its lookup ends",
            TurnIn(firstContext)?.Number == 1 && TurnIn(second.Result)?.Number == 2 && whileLooking == 2 && afterOne == 1 && Unknown(turns) == 0
            && turns.IfLive(new Turn(Key, 2), Book) && !turns.IfLive(new Turn(Key, 1), Book), $"{whileLooking} {afterOne} {Unknown(turns)}");

        // A move within the queue: the start's body names its entry and the queue, as jellyfin-web sends them, and is read
        // whole after. `book` and `song`: the numbers the book's and the song's entries are named by.
        string StartBody(Guid item, int entry, int book, int song) =>
            $"{{\"PositionTicks\":0,\"PlaylistItemId\":\"p{entry}\",\"itemId\":\"{item:N}\",\"NowPlayingQueue\":[{{\"Id\":\"{Book:N}\",\"PlaylistItemId\":\"p{book}\"}},{{\"Id\":\"{Song:N}\",\"PlaylistItemId\":\"p{song}\"}}]}}";
        async Task<bool> Moved(string second, string client = Client, string? openedBefore = null, string? openedAfter = null, TimeSpan? limit = null, string? stop = null)
        {
            var played = new DeviceTurns();
            played.MoveLimit = limit ?? played.MoveLimit;
            var moving = new Pipe(played, Auth);
            await Open(openedBefore);

            await moving.Send("POST", "/Sessions/Playing/Stopped", stop ?? StartBody(Song, 1, 0, 1)); // a stop says the same of its queue
            await Open(openedAfter);
            answer = _ => Task.FromResult(Signed(client: client));
            var numbered = TurnIn(await moving.Send("POST", "/Sessions/Playing", second));
            answer = _ => Task.FromResult(Signed());
            return numbered is not null && moving.Bodies[^1] == second ? played.Moved(numbered, id => id == Song) : throw new InvalidOperationException("the start wasn't numbered, or its body wasn't read whole");

            async Task Open(string? app)
            {
                if (app is not null)
                {
                    answer = _ => Task.FromResult(Signed(client: app));
                    await moving.Send("POST", "/Sessions/Capabilities/Full", "{}");
                    answer = _ => Task.FromResult(Signed());
                }
            }
        }

        var back = StartBody(Book, 0, 0, 1);
        var moved = new[]
        {
            await Moved(back),
            await Moved(back, openedAfter: "Jellyfin Android"),
            await Moved(back, openedBefore: Client), // another tab, opened while this one plays
            await Moved(back.Replace("}]}", "},null]}")),
        };
        var notMoved = new[]
        {
            await Moved(StartBody(Book, 2, 2, 3)), // a new queue
            await Moved(back, openedAfter: Client),
            await Moved(back, client: "Jellyfin Android"),
            await Moved(back, limit: TimeSpan.Zero), // the same names as before, as a Jellyfin playlist's rows have at each play
            await Moved(back, stop: $"{{\"ItemId\":\"{Song}\"}}"), // a client that doesn't name the entry
            await Moved($"{{\"ItemId\":\"{Book}\"}}"),
            await Moved("{\"ItemId\":\"nope\"}"),
            await Moved("not json"),
            await Moved(string.Empty),
        };
        check("turns: a start whose queue holds the entry its device stopped just before is a move from that item; not in a new queue, from another app, once its app was opened again, long after the stop, or with a body that doesn't say or can't be read",
            moved.All(m => m) && !notMoved.Any(m => m), string.Join(" | ", moved) + " / " + string.Join(" | ", notMoved));
        turns = new DeviceTurns();
        var (songStops, bookStarts) = (Arrivals.InQueue(Song, 0, Book, Song), Arrivals.InQueue(Book, 0, Book, Song));
        turns.RecordStop(Key, 3, Book, bookStarts.Entry);
        turns.RecordStop(Key, 2, Song, songStops.Entry);
        check("turns: by arrival, whatever order the stops are read in: moved from an item stopped before the start (not only the last one), not from one stopped after it; within a minute",
            turns.Moved(new Turn(Key, 4, bookStarts), id => id == Song) && !turns.Moved(new Turn(Key, 1, bookStarts), id => id == Song)
            && !turns.Moved(new Turn(Key, 4, bookStarts), id => id == Guid.Empty) && turns.MoveLimit == TimeSpan.FromMinutes(1), null);

        turns = new DeviceTurns();
        turns.RecordStop(Key, turns.Arrived(), Song, songStops.Entry);
        var bookStart = new Turn(Key, turns.Arrived(), bookStarts);
        turns.RecordOpening(Key, turns.Arrived());
        check("turns: another tab opened just after the start leaves it a move", turns.Moved(bookStart, id => id == Song), null);

        turns = new DeviceTurns();
        turns.RecordStop(Key, turns.Arrived(), Song, songStops.Entry);
        turns.RecordOpening(Key, turns.Arrived());
        bookStart = new Turn(Key, turns.Arrived(), bookStarts);
        turns.RecordOpening(Key, turns.Arrived());
        check("turns: the app opened between the stop and the start, and another tab after it: not a move", !turns.Moved(bookStart, id => id == Song), null);

        // The page's own opening, its lookup ended only after the start's.
        turns = new DeviceTurns();
        pipe = new Pipe(turns, Auth);
        await pipe.Send("POST", "/Sessions/Playing/Stopped", StartBody(Song, 1, 0, 1));
        var openingLookup = new TaskCompletionSource<AuthorizationInfo>();
        answer = _ => openingLookup.Task;
        var opening = pipe.Send("POST", "/Sessions/Capabilities/Full", "{}");
        answer = _ => Task.FromResult(Signed());
        var played = TurnIn(await pipe.Send("POST", "/Sessions/Playing", back))!;
        var moveAsked = turns.MovedAsync(played, id => id == Song);
        var asksLater = !moveAsked.IsCompleted;
        openingLookup.SetResult(Signed());
        await opening;
        check("turns: the app opened before the start, but looked up after it: waited for, not a move", asksLater && !await moveAsked, asksLater.ToString());

        // Another device's opening, and this one's own stop, looked up after the start: a move once they are.
        turns = new DeviceTurns();
        pipe = new Pipe(turns, Auth);
        var (stopLookup, otherLookup) = (new TaskCompletionSource<AuthorizationInfo>(), new TaskCompletionSource<AuthorizationInfo>());
        answer = _ => stopLookup.Task;
        var slowStop = pipe.Send("POST", "/Sessions/Playing/Stopped", StartBody(Song, 1, 0, 1));
        answer = _ => otherLookup.Task;
        var otherOpening = pipe.Send("POST", "/Sessions/Capabilities/Full", "{}");
        answer = _ => Task.FromResult(Signed());
        played = TurnIn(await pipe.Send("POST", "/Sessions/Playing", back))!;
        moveAsked = turns.MovedAsync(played, id => id == Song);
        stopLookup.SetResult(Signed());
        await slowStop;
        asksLater = !moveAsked.IsCompleted;
        otherLookup.SetResult(Signed(device: "phone"));
        await otherOpening;
        check("turns: its stop, then another device's opening, looked up after the start: waited for, a move", asksLater && await moveAsked, asksLater.ToString());

        // One still being looked up past the limit: taken for the device's own.
        turns = new DeviceTurns();
        turns.RecordStop(Key, 1, Song, songStops.Entry);
        turns.Arrived();
        turns.Opening();
        turns.Arrived();
        DeviceTurns.LookupLimit = TimeSpan.FromMilliseconds(100);
        check("turns: an opening still being looked up past the limit: not a move", !await turns.MovedAsync(new Turn(Key, 3, bookStarts), id => id == Song), null);
        DeviceTurns.LookupLimit = TimeSpan.FromSeconds(1);

        // An opening, whoever's, says nothing of whether a start is still its device's latest.
        turns = new DeviceTurns();
        pipe = new Pipe(turns, Auth);
        var waiting = TurnIn(await pipe.Send("POST", "/Sessions/Playing", back))!;
        var slowLookup = new TaskCompletionSource<AuthorizationInfo>();
        answer = _ => slowLookup.Task;
        var slowOpening = pipe.Send("POST", "/Sessions/Capabilities/Full", "{}");
        answer = _ => Task.FromResult(Signed());
        var live = turns.IsLiveAsync(waiting, Book);
        check("turns: a waiting check doesn't wait for an app's opening still being looked up", live.IsCompletedSuccessfully && live.Result, live.Status.ToString());
        slowLookup.SetResult(Signed(device: "phone"));
        await slowOpening;

        // A stop's item, from each route's path and from the body, which the last step still reads whole.
        var stopBody = $"{{\"itemId\":\"{Book:N}\",\"PositionTicks\":10000000}}";
        var bodyPipe = new Pipe(new DeviceTurns(), Auth);
        await bodyPipe.Send("POST", "/Sessions/Playing/Stopped", stopBody);
        var paths = new[]
        {
            await StopKills("DELETE", $"/PlayingItems/{Book}"),
            await StopKills("DELETE", $"/Users/{Listener.Id}/PlayingItems/{Book}"),
            await StopKills("POST", "/Sessions/Playing/Stopped", stopBody),
            await StopKills("POST", "/Sessions/Playing/Stopped", $"{{\"ItemId\":\"{Book}\",\"PlaySessionId\":\"\"}}"),
            await StopKills("POST", "/Sessions/Playing/Stopped", $"{{\"ItemId\":\"{Book}\"}}"),
        };
        check("turns: a stop of the book, from the path or the body (an empty PlaySessionId or none), kills the book's wait alone; the body read whole after",
            paths.All(p => !p.BookLive && p.SongLive && p.Unknown == 0 && p.Reached == 1) && bodyPipe.Bodies.SequenceEqual(new[] { stopBody }),
            string.Join(" | ", paths) + " " + string.Join(",", bodyPipe.Bodies));

        // A stop whose item can't be read: of every item.
        var big = $"{{\"ItemId\":\"{Book}\",\"Pad\":\"{new string('x', DeviceTurnsFilter.MaxBody)}\"}}";
        var throwing = new CutOff(Encoding.UTF8.GetBytes(stopBody));
        var unread = new[]
        {
            await StopKills("POST", "/Sessions/Playing/Stopped", "not json"),
            await StopKills("POST", "/Sessions/Playing/Stopped", "{\"PositionTicks\":5}"),
            await StopKills("POST", "/Sessions/Playing/Stopped", $"{{\"ItemId\":\"{Guid.Empty}\"}}"),
            await StopKills("POST", "/Sessions/Playing/Stopped", "{\"ItemId\":\"nope\"}"),
            await StopKills("POST", "/Sessions/Playing/Stopped", big),
            await StopKills("DELETE", "/PlayingItems/nope"),
            await StopKills("DELETE", $"/PlayingItems/{Guid.Empty}"),
        };
        var thrown = await StopKills("POST", "/Sessions/Playing/Stopped", stream: throwing);
        check("turns: a stop body that isn't JSON, names no item, an empty or unreadable one, is past 256 KB or whose read throws, and a path's unreadable or empty item: a stop of every item",
            unread.Append(thrown).All(p => !p.BookLive && !p.SongLive && p.Unknown == 0), string.Join(" | ", unread.Append(thrown)));

        // No token or a bad one (no user): no body read, nothing stored, nothing in Items, passed on.
        answer = _ => Task.FromResult(new AuthorizationInfo());
        var noUser = await StopKills("POST", "/Sessions/Playing/Stopped", stopBody);
        var unreadPipe = new Pipe(new DeviceTurns(), Auth);
        await unreadPipe.Send("POST", "/Sessions/Playing/Stopped", stopBody);
        answer = _ => Task.FromResult(Signed());
        await unreadPipe.Send("POST", "/Sessions/Playing/Stopped", stopBody);
        answer = _ => Task.FromResult(new AuthorizationInfo());
        turns = new DeviceTurns();
        pipe = new Pipe(turns, Auth);
        var noUserStart = await pipe.Send("POST", "/Sessions/Playing", "{}");
        check("turns: a request with no user: its body unread, nothing stored or put in Items, passed on",
            noUser.BookLive && noUser.SongLive && noUser.Reached == 1 && unreadPipe.Untouched.SequenceEqual(new[] { true, false }) && TurnIn(noUserStart) is null && !turns.IfLive(new Turn(Key, 1), Book) && Unknown(turns) == 0 && pipe.Reached == 1,
            $"{noUser} {string.Join(",", unreadPipe.Untouched)}");

        // A lookup that throws: the same, logged.
        answer = _ => throw new InvalidOperationException("no database");
        turns = new DeviceTurns();
        pipe = new Pipe(turns, Auth);
        var thrownStart = await pipe.Send("POST", "/Sessions/Playing", "{}");
        var thrownStop = await StopKills("DELETE", $"/PlayingItems/{Book}");
        answer = _ => Task.FromResult(Signed());
        check("turns: a lookup that throws: nothing stored or put in Items, the number out of the set, the request passed on",
            TurnIn(thrownStart) is null && !turns.IfLive(new Turn(Key, 1), Book) && Unknown(turns) == 0 && pipe.Reached == 1 && thrownStop.BookLive && thrownStop.Reached == 1, thrownStop.ToString());

        // No IAuthorizationContext (a host that registers none): nothing numbered.
        turns = new DeviceTurns();
        pipe = new Pipe(turns, null);
        var noAuth = await pipe.Send("POST", "/Sessions/Playing", "{}");
        check("turns: with no IAuthorizationContext, nothing is numbered", TurnIn(noAuth) is null && Sequence(turns) == 0 && pipe.Reached == 1, null);

        // Both settings off: nothing at all, the lookup not even asked.
        var asked = 0;
        answer = _ => { asked++; return Task.FromResult(Signed()); };
        (config.AutoResumeSingleFile, config.AutoResumeMultiFile) = (false, false);
        turns = new DeviceTurns();
        pipe = new Pipe(turns, Auth);
        var off = await pipe.Send("POST", "/Sessions/Playing", "{}");
        await pipe.Send("POST", "/Sessions/Playing/Stopped", stopBody);
        (config.AutoResumeSingleFile, config.AutoResumeMultiFile) = (true, false);
        var oneOn = await pipe.Send("POST", "/Sessions/Playing", "{}");
        (config.AutoResumeSingleFile, config.AutoResumeMultiFile) = (true, true);
        answer = _ => Task.FromResult(Signed());
        check("turns: with both auto-resume settings off the filter does nothing (one on is enough to number)",
            TurnIn(off) is null && asked == 1 && TurnIn(oneOn)?.Number == 1 && pipe.Reached == 3 && pipe.Bodies[1].Length == stopBody.Length, $"{asked} {TurnIn(oneOn)}");

        // A stop's body still on its way, its sender known: another device's wait doesn't wait for it (a slow upload
        // there can't hold back every device's seek); the same device's waits for it, its item not yet read.
        var limit = DeviceTurns.LookupLimit;
        DeviceTurns.LookupLimit = TimeSpan.FromSeconds(5);
        async Task<bool?> WhileUploading(string client, Guid stopOf)
        {
            var turns = new DeviceTurns();
            var start = turns.Alone(Key);
            var slow = new Slow(Encoding.UTF8.GetBytes($"{{\"ItemId\":\"{stopOf}\"}}"));
            answer = _ => Task.FromResult(Signed(client: client));
            var sending = new Pipe(turns, Auth).Send("POST", "/Sessions/Playing/Stopped", stream: slow);
            await Task.Delay(50); // the lookup ended, the body still coming
            var waiting = turns.IsLiveAsync(start, Book);
            var done = await Task.WhenAny(waiting, Task.Delay(1000)) == waiting;
            slow.Arrive();
            await sending;
            answer = _ => Task.FromResult(Signed());
            await waiting.WaitAsync(TimeSpan.FromSeconds(6));
            return done ? waiting.Result : null;
        }

        var otherDevice = await WhileUploading("Jellyfin Android", Book);
        var sameDevice = await WhileUploading(Client, Book);
        DeviceTurns.LookupLimit = limit;
        check("turns: a stop's slow upload from another device doesn't hold back a wait; one from the same device does (then kills it)",
            otherDevice == true && sameDevice == null, $"{otherDevice} {sameDevice}");
    }

    // ---------------- the consumer
    private static void Consumer(Action<string, bool, string?> check)
    {
        var config = Plugin.Config;
        var sessions = Fake<ISessionManager>.Create((_, _) => null);
        PlaybackStartEventArgs Start() => new() { Session = new SessionInfo(sessions, NullLogger.Instance) { Id = "turns", Client = Client, DeviceId = Device, UserId = Listener.Id } };

        var turns = new DeviceTurns();
        var numbered = new DefaultHttpContext();
        numbered.Items[DeviceTurnsFilter.ItemsKey] = new Turn(Key, 7);
        var fromRequest = Start();
        new StartTurnConsumer(turns, new Accessor { HttpContext = numbered }).OnEvent(fromRequest);
        check("turns: the consumer gives a start the number its request was given", turns.Of(fromRequest) == new Turn(Key, 7), turns.Of(fromRequest)?.ToString());

        var (noRequest, notNumbered, noAccessor) = (Start(), Start(), Start());
        new StartTurnConsumer(turns, new Accessor()).OnEvent(noRequest);
        new StartTurnConsumer(turns, new Accessor { HttpContext = new DefaultHttpContext() }).OnEvent(notNumbered);
        new StartTurnConsumer(turns).OnEvent(noAccessor);
        check("turns: with no request, a request not numbered, or no accessor, the consumer numbers the start itself, under its session's key, as its latest",
            turns.Of(noRequest) == new Turn(Key, 1) && turns.Of(notNumbered) == new Turn(Key, 2) && turns.Of(noAccessor) == new Turn(Key, 3) && turns.IfLive(new Turn(Key, 3), Book),
            $"{turns.Of(noRequest)} {turns.Of(notNumbered)} {turns.Of(noAccessor)}");

        (config.AutoResumeSingleFile, config.AutoResumeMultiFile) = (false, false);
        var off = Start();
        new StartTurnConsumer(turns, new Accessor { HttpContext = numbered }).OnEvent(off);
        new StartTurnConsumer(turns).OnEvent(off);
        (config.AutoResumeSingleFile, config.AutoResumeMultiFile) = (true, true);
        check("turns: with both auto-resume settings off the consumer does nothing", turns.Of(off) is null && Sequence(turns) == 3, null);
    }

    // ---------------- DeviceTurns
    private static async Task Turns(Action<string, bool, string?> check)
    {
        var turns = new DeviceTurns();
        turns.RecordStart(Key, 5);
        turns.RecordStart(Key, 3);
        turns.RecordStop(Key, 9, Song);
        turns.RecordStop(Key, 4, Song);
        turns.RecordStop(Key, 4, Book);
        check("turns: the larger number kept, by key and by key and item",
            turns.IfLive(new Turn(Key, 5), Book) && !turns.IfLive(new Turn(Key, 3), Book) && !turns.IfLive(new Turn(Key, 5), Song), null);
        turns.RecordStop(Key, 6, Song);
        var otherItem = turns.IfLive(new Turn(Key, 5), Book);
        turns.RecordStop(Key, 7, Book);
        var ownItem = turns.IfLive(new Turn(Key, 5), Book);
        var withNone = new DeviceTurns();
        withNone.RecordStart(Key, 1);
        withNone.RecordStop(Key, 2, null);
        check("turns: a stop of another item doesn't kill a wait; one of its file, or of no item, does",
            otherItem && !ownItem && !withNone.IfLive(new Turn(Key, 1), Book), null);
        check("turns: a device with no entry dies", !turns.IfLive(new Turn("nobody", 1), Book), null);
        var ran = 0;
        turns = new DeviceTurns();
        turns.RecordStart(Key, 5);
        turns.RecordStop(Key, 6, Book);
        var live = turns.IfLive(new Turn(Key, 5), Song, () => ran++);
        var dead = turns.IfLive(new Turn(Key, 5), Book, () => ran++);
        check("turns: IfLive runs its step only when live", live && !dead && ran == 1, null);

        // A wait on a lookup still running: it ends (a stop of another item, then of the book), and one past the limit.
        var limit = DeviceTurns.LookupLimit;
        DeviceTurns.LookupLimit = TimeSpan.FromSeconds(5);
        turns = new DeviceTurns();
        var start = turns.Alone(Key);
        var looked = turns.Arrived();
        var waiting = turns.IsLiveAsync(start, Book);
        await Task.Delay(50);
        var waited = !waiting.IsCompleted;
        turns.RecordStop(Key, looked, Song);
        turns.Ended(looked);
        var songEnded = await waiting.WaitAsync(TimeSpan.FromSeconds(2));
        looked = turns.Arrived();
        waiting = turns.IsLiveAsync(start, Book);
        turns.RecordStop(Key, looked, Book);
        turns.Ended(looked);
        var bookEnded = await waiting.WaitAsync(TimeSpan.FromSeconds(2));
        check("turns: a wait on a lookup still running waits for it: live after a stop of another item, not after one of its file",
            waited && songEnded && !bookEnded, $"{waited} {songEnded} {bookEnded}");

        // A lookup that starts during the wait isn't waited for.
        turns = new DeviceTurns();
        start = turns.Alone(Key);
        var before = turns.Arrived();
        waiting = turns.IsLiveAsync(start, Book);
        var during = turns.Arrived();
        turns.Ended(before);
        var notWaitedFor = await waiting.WaitAsync(TimeSpan.FromSeconds(2));
        turns.Ended(during);
        check("turns: a lookup that starts during the wait isn't waited for", notWaitedFor, null);

        // Resumed off the thread that ends the lookup (TaskCompletionSource with RunContinuationsAsynchronously).
        turns = new DeviceTurns();
        start = turns.Alone(Key);
        looked = turns.Arrived();
        async Task<int> ResumedOn() { await turns.IsLiveAsync(start, Book); return Environment.CurrentManagedThreadId; }
        var resumed = ResumedOn();
        await Task.Delay(50);
        var ender = 0;
        var thread = new Thread(() => { ender = Environment.CurrentManagedThreadId; turns.Ended(looked); });
        thread.Start();
        thread.Join();
        var on = await resumed.WaitAsync(TimeSpan.FromSeconds(2));
        check("turns: a waiting check resumes off the thread that ends the lookup", on != ender, $"{on} {ender}");

        // Past the limit: dead, though the lookup ends later as a stop of another item.
        DeviceTurns.LookupLimit = TimeSpan.FromMilliseconds(100);
        turns = new DeviceTurns();
        start = turns.Alone(Key);
        looked = turns.Arrived();
        var timer = System.Diagnostics.Stopwatch.StartNew();
        var pastLimit = await turns.IsLiveAsync(start, Book).WaitAsync(TimeSpan.FromSeconds(2));
        var took = timer.ElapsedMilliseconds;
        turns.Ended(looked);
        DeviceTurns.LookupLimit = limit;
        check("turns: a wait on a lookup still running past LookupLimit dies", !pastLimit && took >= 90, took.ToString());
        check("turns: LookupLimit is 1 s", limit == TimeSpan.FromSeconds(1), limit.ToString());

        // The store's cap: past 1,000 devices the oldest go, and their waits die.
        turns = new DeviceTurns();
        start = turns.Alone(Key);
        for (var i = 0; i < 1000; i++)
        {
            turns.Alone("device " + i);
        }

        check("turns: past 1,000 devices the oldest entries go, and their waits die", !turns.IfLive(start, Book) && turns.IfLive(new Turn("device 999", 1001), Book), null);
    }
}
