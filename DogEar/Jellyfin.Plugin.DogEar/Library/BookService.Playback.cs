using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Api;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Session;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Play plans, remote commands to the listener's own session, and "Play from beginning" waiting for the book to start.
/// </summary>
public sealed partial class BookService
{
    // How far past the place a "Play from beginning" was to begin at a start can be its own: an app can seek by whole
    // seconds, or tell of a start a moment on.
    private const long StartedOverWithinTicks = 5 * TimeSpan.TicksPerSecond;

    // The files of the plans the plugin itself starts (RecordIntent). No cap: a plan names every file of its book, however
    // many, and the oldest would be dropped first, the file it starts with among them. The sweep drops them 30 s on.
    private readonly Storage.ExpiringCache<(Guid User, Guid Item), StartNote> _intents = new(TimeSpan.FromSeconds(30), int.MaxValue);

    // The file of each book picked last on a device, and where in it, until one of the book's files starts there
    // (NotePick). Long enough for a slow connection to load it.
    private readonly Storage.ExpiringCache<(Guid User, Guid Book, string Device), Pick> _picks = new(TimeSpan.FromMinutes(1), 1000);

    // What a "Play from beginning" cleared last, while nobody has heard its play (NoteHeard): as long as a slow conversion
    // is waited for.
    private readonly Storage.ExpiringCache<(Guid User, Guid Book), ClearedPlace> _clearedPlaces = new(TimeSpan.FromMinutes(5), 100);

    /// <summary>Gets the plays asked for that nobody heard anything of (<see cref="NoteAsked"/>).</summary>
    public UnheardPlays Unheard { get; } = new();

    // "Play from beginning" clears the listener's place once the book really starts on their device, not when they ask:
    // a device that can't be reached, or a start that fails, leaves their place as it was. The value is the device asked
    // to play ("" when unknown: any device's start), and the file it starts with (null: any) and where in it.
    private readonly Storage.ExpiringCache<(Guid User, Guid Book), (string Device, Guid? File, long Ticks)> _startOvers = new(TimeSpan.FromMinutes(2), 1000);

    /// <summary>
    /// Builds the queue and start point for a book. <paramref name="fileId"/>: a chapter picked on a page, by its place (the
    /// file it is in and <paramref name="positionTicks"/> into it), as Jellyfin's own chapter cards start one
    /// (<c>chaptercardbuilder.js:92</c>, <c>shortcuts.js:262</c> at 12.4). It goes before <paramref name="chapterIndex"/>:
    /// the page's list can be older than an edit, and its number another chapter's by now.
    /// </summary>
    public PlayPlanDto BuildPlan(Book book, User user, int? chapterIndex, long? bookPositionTicks, bool fromStart, Guid? fileId = null, long positionTicks = 0)
    {
        var plan = NewPlan(book);
        if (FilesChanging(book)) // what is heard now would be undone as everyone's places move to the new files
        {
            plan.Error = "the book's files are being changed. Try again in a moment."; // after "Could not start playback: "
            return plan;
        }

        if (fromStart)
        {
            return StartOfStory(book, plan);
        }

        if (fileId is Guid picked)
        {
            var file = book.IndexOf(picked);
            if (file >= 0 && positionTicks >= 0 && !(book.Files[file].RunTimeTicks is > 0 and var length && positionTicks >= length))
            {
                plan.StartIndex = file;
                plan.StartPositionTicks = bookPositionTicks is null ? positionTicks : ShortOfEnd(book.Files[file], positionTicks);
                return plan;
            }

            if (bookPositionTicks is null)
            {
                // The book no longer has that place. Not the chapter with its number instead, for a file renamed or
                // converted since (a new id): where each file is a chapter, nothing tells that it is the same one.
                plan.Error = "chapters-changed";
                return plan;
            }
        }

        if (chapterIndex is int ci)
        {
            var chapters = GetChapters(book, out _, out var unread);
            if (unread)
            {
                plan.Error = "chapters-unread"; // the stand-in list, a chapter a file, has another chapter at that number
            }
            else if (ci >= 0 && ci < chapters.Count)
            {
                plan.StartIndex = chapters[ci].FileIndex;
                plan.StartPositionTicks = chapters[ci].StartTicks;
            }
            else
            {
                // From a page of an earlier DogEar, which names only the number: its list can have been edited since.
                plan.Error = "chapters-changed";
            }

            return plan;
        }

        if (bookPositionTicks is long bp)
        {
            if (book.Files.Count > 0)
            {
                var (i, at) = book.Locate(bp);
                plan.StartIndex = i;
                plan.StartPositionTicks = ShortOfEnd(book.Files[i], at);
            }

            return plan;
        }

        // Just after a "Play from beginning" nobody has heard yet, from the place it cleared: that is put back at its Stop.
        _clearedPlaces.TryGet((user.Id, book.Id), out var cleared);
        return PlanAt(book, ResumeCalculator.Calculate(FileInputs(book, user, kept: StillKept(user, cleared))));
    }

    /// <summary>
    /// Builds the queue that resumes the book at this place: from the start of the story when it is finished or not
    /// started.
    /// </summary>
    public PlayPlanDto PlanAt(Book book, ResumePoint rp)
    {
        var plan = NewPlan(book);
        if (rp.IsFinished || !rp.IsStarted)
        {
            return StartOfStory(book, plan); // finished: start again
        }

        plan.StartIndex = rp.FileIndex;
        plan.StartPositionTicks = SmartRewind.ResumeAt(rp, DateTime.UtcNow);
        return plan;
    }

    // A place in a file, at least a second before its end: that can come sooner than Jellyfin measured. As it is in a file
    // Jellyfin hasn't measured, and not for a chapter, which can be shorter than that.
    private static long ShortOfEnd(BaseItem file, long at) =>
        file.RunTimeTicks is > 0 and var length ? Math.Min(at, Math.Max(0, length - TimeSpan.TicksPerSecond)) : at;

    // A plan of the whole book's files, from its first.
    private static PlayPlanDto NewPlan(Book book) => new() { BookId = book.Id, ItemIds = book.Files.Select(f => f.Id).ToArray() };

    // A device's id as _picks and _startOvers keep it.
    private static string KeptDevice(string? deviceId) => KeptId.Of(deviceId ?? string.Empty);

    // A book played from the beginning starts after its opening credits when credits are skipped.
    private PlayPlanDto StartOfStory(Book book, PlayPlanDto plan)
    {
        if (Plugin.Config.SkipCredits && Credits.FirstStoryChapter(GetChapters(book, out _)) is { } first)
        {
            plan.StartIndex = first.FileIndex;
            plan.StartPositionTicks = first.StartTicks;
        }

        return plan;
    }

    /// <summary>
    /// Whether the book went on elsewhere while a device's player sat paused: its place was changed in the last
    /// <paramref name="paused"/> by another device's play or by hand, and it now has one to go on from. By who changed it,
    /// not by comparing places: a device that played on with no network is ahead of the place kept here. With the
    /// <paramref name="page"/> the player is in, a play in another page of the device (another tab) is elsewhere too.
    /// </summary>
    public bool MovedElsewhere(Book book, User user, string? deviceId, TimeSpan paused, string? page)
    {
        // A change by hand that the paused player's own reports have undone since is no newer place.
        var files = book.Files.Select(f => f.Id).ToList();
        var pausedAt = DateTime.UtcNow - paused;
        var playedAt = _store.LastPlayedOn(user.Id, files, deviceId, page);
        return _store.ChangedSince(user.Id, files, playedAt > pausedAt ? playedAt : pausedAt, deviceId, byHand: true, page)
            && GetResume(book, user).IsInProgress;
    }

    /// <summary>
    /// Finds the session that made the current API request.
    /// </summary>
    public SessionInfo? FindSession(Guid userId, string? deviceId)
    {
        return _sessions.Sessions
            .Where(s => s.UserId.Equals(userId) && (string.IsNullOrEmpty(deviceId) || string.Equals(s.DeviceId, deviceId, StringComparison.Ordinal)))
            .OrderByDescending(s => s.LastActivityDate)
            .FirstOrDefault();
    }

    public SessionInfo? FindSessionById(Guid userId, string sessionId)
    {
        return _sessions.Sessions.FirstOrDefault(s => s.UserId.Equals(userId) && string.Equals(s.Id, sessionId, StringComparison.Ordinal));
    }

    /// <summary>
    /// Notes that the plugin is starting this plan, so auto-resume leaves its start alone (<see cref="ConsumeIntent"/>).
    /// </summary>
    public void RecordIntent(Guid userId, PlayPlanDto plan)
    {
        var note = new StartNote(plan.ItemIds.ElementAtOrDefault(plan.StartIndex), plan.ItemIds.ElementAtOrDefault(0));
        foreach (var id in plan.ItemIds)
        {
            _intents.Set((userId, id), note);
        }
    }

    /// <summary>
    /// True when this start of a file is the plugin's own, or a move from it, so the auto-resume watcher should leave it
    /// alone. Only a later start of the book's first file isn't, unless the plan starts with it: the listener played the
    /// book's folder, which starts there. So does Previous, which the watcher knows as a move within the queue
    /// (<see cref="Playback.DeviceTurns.Moved"/>), but only on a client that tells its queue: on another, file 1 counts as
    /// the plugin's own too.
    /// </summary>
    public bool ConsumeIntent(Guid userId, Guid itemId, bool tellsQueue) =>
        _intents.TryTake((userId, itemId), out var note)
        && (note.FirstStart() || itemId == note.First || itemId != note.FolderStart || !tellsQueue);

    // A plan the plugin starts, one for all of its files: the file it starts with, the book's first file, where a play of
    // its folder starts, and whether any has started.
    private sealed class StartNote(Guid first, Guid folderStart)
    {
        private int _started;

        public Guid First { get; } = first;

        public Guid FolderStart { get; } = folderStart;

        public bool FirstStart() => Interlocked.Exchange(ref _started, 1) == 0;
    }

    /// <summary>
    /// Notes the file of the book the listener picked on this device, and where in it, as a page says: a chapter, a bookmark,
    /// a file in Jellyfin's lists or queue, not where Next, Previous or a plain Play goes. Once it plays there, that is the
    /// book's place from its first seconds on (<see cref="PlaybackMonitor"/>). <paramref name="ticks"/>: null where only the
    /// file was picked, which plays from where Jellyfin starts it, <paramref name="from"/> as far as is known. Only the
    /// latest one waits.
    /// </summary>
    public void NotePick(Guid userId, Book book, int fileIndex, long? ticks, string? deviceId, long from = 0) =>
        _picks.Set((userId, book.Id, KeptDevice(deviceId)), new Pick(book.Files[fileIndex].Id, ticks, from));

    /// <summary>Drops a pick still waiting there: another play of the book came after it, or it wasn't delivered.</summary>
    public void DropPick(Guid userId, Book book, string? deviceId) => _picks.TryTake((userId, book.Id, KeptDevice(deviceId)));

    /// <summary>A file of the book starts on this device: the listener's pick of it, or null. The pick is done with either way.</summary>
    public Pick? TakePick(Guid userId, Book book, Guid fileId, string? deviceId) =>
        _picks.TryTake((userId, book.Id, KeptDevice(deviceId)), out var picked) && picked.File == fileId ? picked : null;

    /// <summary>
    /// The pick of this file still waiting on the device after its start at <paramref name="startedAt"/>, told of only then: a
    /// page tells of a file alone as it plays it. A chapter's (<see cref="Pick.Ticks"/>) comes before, and waits for a start
    /// of its own, as one from another place does.
    /// </summary>
    public Pick? TakeLatePick(Guid userId, Book book, Guid fileId, string? deviceId, long startedAt)
    {
        var key = (userId, book.Id, KeptDevice(deviceId));
        return _picks.TryGet(key, out var pick) && pick.File == fileId && pick.Ticks is null && UnheardPlays.Same(pick.From, startedAt) && _picks.TryTake(key, p => p == pick) ? pick : null;
    }

    /// <summary>
    /// Notes where the server was asked to start a file on a device, whoever chose the place: left before it plays there, it
    /// isn't the book's place (<see cref="UnheardPlays"/>). <paramref name="fromStart"/>: for a "Play from beginning".
    /// <paramref name="picked"/>: for a file picked in a list. When its play had started before that was told, and after the
    /// file was marked finished moments ago, that play counts.
    /// </summary>
    public void NoteAsked(User user, BaseItem file, long ticks, string? deviceId, bool fromStart = false, bool picked = false)
    {
        var copy = _store.Get(user.Id, file.Id) is null ? CopyInJellyfin(user, file) : null;
        if (Unheard.Asked(user.Id, deviceId, file.Id, ticks, fromStart, copy, picked) is { } play)
        {
            PlayedAgain(user.Id, file.Id, play.Id, play.Since);
        }
    }

    /// <summary>
    /// The listener picked a place in the file that plays on this device: its player only moves there. Marked finished
    /// moments ago, the file is listened to all the same. <paramref name="page"/>: the device's page its player is in, when
    /// it says.
    /// </summary>
    public void PickedAsItPlays(User user, BaseItem file, string? deviceId, string? page) =>
        PlayedAgain(user.Id, file.Id, Unheard.PlayingAs(user.Id, deviceId, file.Id, page), DateTime.UtcNow);

    /// <summary>
    /// A play of a file asked for on this device ended with nothing heard. When it never started, what waited for it goes:
    /// the pick of the file, and the "Play from beginning".
    /// </summary>
    public void DropAsked(Guid userId, Book book, Guid fileId, string? deviceId, UnheardPlays.Told told)
    {
        var device = KeptDevice(deviceId);
        if (told.NeverStarted)
        {
            _picks.TryTake((userId, book.Id, device), p => p.File == fileId);
        }

        if (told.NotFromStart)
        {
            _startOvers.TryTake((userId, book.Id), asked => asked.Device == device);
        }
    }

    /// <summary>A file picked, and where in it (see <see cref="NotePick"/>).</summary>
    public readonly record struct Pick(Guid File, long? Ticks, long From = 0);

    /// <summary>
    /// Whether the server can reach the session right now. Jellyfin drops commands for a session without an open
    /// connection without saying so (common on phones after sleep or a network change).
    /// </summary>
    public static bool IsReachable(SessionInfo session) => session.SessionControllers.Any(c => c.IsSessionActive);

    public async Task SendPlanAsync(SessionInfo session, Guid userId, PlayPlanDto plan, CancellationToken ct)
    {
        if (!IsReachable(session))
        {
            plan.Error = "not-connected";
            return;
        }

        RecordIntent(userId, plan);
        await _sessions.SendPlayCommand(
            null!, // ! : no controlling session, as Jellyfin allows (SessionManager.cs 12.4 lines 1427 and 1548)
            session.Id,
            new PlayRequest
            {
                ItemIds = plan.ItemIds,
                PlayCommand = PlayCommand.PlayNow,
                StartIndex = plan.StartIndex,
                StartPositionTicks = plan.StartPositionTicks,
                ControllingUserId = userId
            },
            ct).ConfigureAwait(false);
        plan.Sent = true;
    }

    public Task SendPlaystateAsync(SessionInfo session, PlaystateCommand command, long? seekTicks, CancellationToken ct)
    {
        return _sessions.SendPlaystateCommand(
            null!, // ! : no controlling session, as Jellyfin allows (SessionManager.cs 12.4 lines 1427 and 1548)
            session.Id,
            new PlaystateRequest { Command = command, SeekPositionTicks = seekTicks },
            ct);
    }

    /// <summary>Gets or sets how long a "Play from beginning" waits for the book to start before it lapses.</summary>
    public TimeSpan StartOverLifetime
    {
        get => _startOvers.Lifetime;
        set => _startOvers.Lifetime = value;
    }

    /// <summary>
    /// A "Play from beginning" was sent to this device: it waits for the book to start there (see
    /// <see cref="StartedPlaying"/>).
    /// </summary>
    public void AwaitStartOver(Book book, User user, string? deviceId, Guid? fileId = null, long ticks = 0) =>
        _startOvers.Set((user.Id, book.Id), (KeptDevice(deviceId), fileId, ticks));

    // The places a "Play from beginning" cleared that are still so, by file, while nobody has heard its play; null: none.
    private Dictionary<Guid, KeptPlace>? StillKept(User user, ClearedPlace? cleared) =>
        cleared?.Places.Where(p => _store.StillCleared(user.Id, p.Item, cleared.At)).ToDictionary(p => p.Item);

    /// <summary>Drops a "Play from beginning" still waiting: it couldn't be sent.</summary>
    public void CancelStartOver(Book book, User user) => _startOvers.TryTake((user.Id, book.Id));

    /// <summary>
    /// Another play of the book is asked for on this device (Resume, a chapter, "Play from beginning" again): drops what
    /// waited for the one before it, the user's "Play from beginning" on any device and their and the others' picks there.
    /// </summary>
    /// <returns>
    /// Puts it back, for the time it had left, when that play couldn't be sent: the one before it can still be loading. Not
    /// what that one's start, come meanwhile, found gone: it would wait for a later play instead.
    /// </returns>
    public Action SetWaitingAside(Book book, User user, IEnumerable<User> listeners, string? deviceId)
    {
        var (at, device) = (DateTime.UtcNow, KeptDevice(deviceId));
        var aside = new List<(Guid User, string Device, Action PutBack)>();
        if (_startOvers.SetAside((user.Id, book.Id)) is { } startOver)
        {
            aside.Add((user.Id, startOver.Value.Device, startOver.PutBack));
        }

        foreach (var listener in listeners)
        {
            if (_picks.SetAside((listener.Id, book.Id, device)) is { } pick)
            {
                aside.Add((listener.Id, device, pick.PutBack));
            }
        }

        return () =>
        {
            foreach (var waited in aside.Where(a => !book.Files.Any(f => Unheard.StartedSince(a.User, a.Device, f.Id, at))))
            {
                waited.PutBack();
            }
        };
    }

    /// <summary>
    /// A file of the book started playing for the user on this device: carries out their "Play from beginning", if one
    /// waits for it there. A start on another device, or further on in the file than it was to begin
    /// (<see cref="StartedOverWithinTicks"/>: Jellyfin's own Resume, elsewhere or in the app), leaves their place and the wait.
    /// </summary>
    /// <returns>Whether the place was cleared. What it was is kept a while, for <see cref="PutBackCleared"/>.</returns>
    public bool StartedPlaying(Book book, User user, string? deviceId, Guid fileId, string? playId, long startedAt)
    {
        if (!_startOvers.TryTake((user.Id, book.Id), asked => (asked.Device.Length == 0 || asked.Device == KeptDevice(deviceId)) && (asked.File is null || asked.File == fileId)
            && startedAt - asked.Ticks < StartedOverWithinTicks))
        {
            return false;
        }

        // Pressed again, the first one unheard: what that one cleared, and is still so, is to be put back too.
        _clearedPlaces.TryTake((user.Id, book.Id), out var earlier);
        var before = StillKept(user, earlier);
        var places = book.Files.Select(f => before?.GetValueOrDefault(f.Id) ?? _store.Keep(user.Id, f.Id) with { Copy = CopyInJellyfin(user, f) }).ToList();
        var marks = earlier?.Marks ?? [];
        foreach (var f in book.Files)
        {
            if (_justFinished.TryGet((user.Id, f.Id), out var mark))
            {
                marks[f.Id] = mark;
            }
        }

        var slip = _listening.Settle(user.Id, book.Id) ?? earlier?.Slip; // a new listen: a finish marked just before it stays
        ResetProgress(book, user);
        _clearedPlaces.Set((user.Id, book.Id), new ClearedPlace(fileId, playId ?? string.Empty, DateTime.UtcNow, places, marks, slip));
        return true;
    }
}
