using System;
using System.Runtime.CompilerServices;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Storage;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Session;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// Shows the next item as playing again when the late Stop of a transcoded one has cleared it. Jellyfin handles such a
/// Stop only once it has ended the transcode, 1.5 seconds or more after it came (PlaystateController.cs 12.4 line 254,
/// TranscodeManager.cs lines 240, 258), and then clears whatever its session shows (SessionManager.cs line 1137). By then
/// the next item has started, so the dashboard and other devices show nothing playing until its next report (up to 10
/// seconds in jellyfin-web).
/// </summary>
/// <remarks>
/// <para>
/// Jellyfin awaits these consumers inside its handling of each start, report and stop (SessionManager.cs lines 826, 959,
/// 1171). No request waits for another, nothing is saved and no event is raised: a next Start that waited for the Stop
/// could be handled after its own first report, which loses the listener's place.
/// </para>
/// <para>
/// Only when the item before or the next one is a book: Web Client Fixes has a fix for every item. What it can't tell
/// apart stays as Jellyfin leaves it, such as the same item played twice in a row (dogear-limit-late-stop).
/// </para>
/// </remarks>
public sealed class LateStopRepair : IEventConsumer<PlaybackStartEventArgs>, IEventConsumer<PlaybackProgressEventArgs>, IEventConsumer<PlaybackStopEventArgs>
{
    // What each session plays, from its Start to its Stop. An entry goes with its session.
    private readonly ConditionalWeakTable<SessionInfo, Play> _plays = new();

    // Stops that came while their session played another item: late ones, and any handled moments before its own Start. While
    // it plays nothing, only a Stop that names its play session is kept: jellyfin-web stops an item that ran out twice, and
    // one that names none could be taken for that of a later play.
    private readonly ExpiringCache<(SessionInfo Session, Guid? Item, string? PlayId), bool> _otherStops = new(TimeSpan.FromSeconds(30), 1000);

    private readonly object _lock = new();
    private readonly ILogger<LateStopRepair> _logger;

    public LateStopRepair(ILogger<LateStopRepair> logger)
    {
        _logger = logger;
    }

    /// <summary>
    /// Gets or sets how long an item put back stays without a report from its app: more than two of jellyfin-web's, and far
    /// less than the 5 minutes after which Jellyfin's idle check stops an item that shows as playing (SessionManager.cs
    /// lines 639-662). That stop saves the item's last known place, an old one if the app is gone and the listener went on
    /// elsewhere. Settable for the tests.
    /// </summary>
    public TimeSpan ReportLimit { get; set; } = TimeSpan.FromSeconds(30);

    public Task OnEvent(PlaybackStartEventArgs eventArgs)
    {
        if (eventArgs.Session is not { } session || Plugin.StandsAside)
        {
            return Task.CompletedTask;
        }

        var playId = KeptId.Of(eventArgs.PlaySessionId);
        lock (_lock)
        {
            var putBack = Unfollow(session, eventArgs.Item);
            if (eventArgs.Item is { } item)
            {
                var play = new Play(item, playId);
                play.Remember(session, putBack);
                if (_otherStops.TryTake((session, item.Id, playId)))
                {
                    play.GiveUp(session);
                }

                _plays.Add(session, play);
            }
        }

        return Task.CompletedTask;
    }

    public Task OnEvent(PlaybackProgressEventArgs eventArgs)
    {
        if (eventArgs.Session is not { } session || Plugin.StandsAside)
        {
            return Task.CompletedTask;
        }

        lock (_lock)
        {
            if (!_plays.TryGetValue(session, out var play))
            {
                return Task.CompletedTask;
            }

            if (play.Item.Id == eventArgs.Item?.Id)
            {
                play.Remember(session);
            }
            else if (eventArgs.IsAutomated)
            {
                // One of Jellyfin's own 1 s ticks for the item before, which run until this one starts (SessionInfo.cs
                // lines 383-404), handled just after that. It says nothing of what the app plays, but wrote the item
                // before and its place over this one (SessionManager.cs lines 429-458).
                play.Forget(session);
            }
            else
            {
                // A late report of the item before, or an app that went on without a Start: which one plays is unknown.
                play.GiveUp(session);
            }
        }

        return Task.CompletedTask;
    }

    public Task OnEvent(PlaybackStopEventArgs eventArgs)
    {
        if (eventArgs.Session is not { } session || Plugin.StandsAside)
        {
            return Task.CompletedTask;
        }

        var playId = KeptId.Of(eventArgs.PlaySessionId);
        var stop = (session, eventArgs.Item?.Id, playId);

        // A transcoded item's Stop names its play session. Jellyfin's idle check names none, and nothing plays after it.
        var named = !string.IsNullOrEmpty(playId);
        lock (_lock)
        {
            if (!_plays.TryGetValue(session, out var play))
            {
                if (named)
                {
                    _otherStops.Set(stop, true);
                }

                return Task.CompletedTask;
            }

            if (play.IsOf(eventArgs.Item, playId))
            {
                Unfollow(session, null);
                return Task.CompletedTask;
            }

            _otherStops.Set(stop, true);
            if (session.NowPlayingItem is null && named && (eventArgs.Item is AudioBook || play.Item is AudioBook) && play.PutBack(session))
            {
                _logger.LogDebug("The late stop of {Before} cleared {Item} from the session of {Device}: put back", eventArgs.Item?.Name, play.Item.Name, session.DeviceName);
                _ = TakeAwayUnlessReportedAsync(session);
            }
        }

        return Task.CompletedTask;
    }

    // Jellyfin handles a request some milliseconds before its consumers. A late Stop between the two puts back an item that
    // no longer plays, so it is taken away again here, unless it is the one that plays now: then, whether the session shows
    // it only because it was put back, for the new play to answer for.
    private bool Unfollow(SessionInfo session, BaseItem? playing)
    {
        if (!_plays.Remove(session, out var play))
        {
            return false;
        }

        if (play.Item.Id == playing?.Id)
        {
            return play.ShownAgain(session);
        }

        play.TakeAway(session);
        return false;
    }

    // Jellyfin notes when each Start and each report of the app came, not its own ticks between them (SessionManager.cs
    // lines 433-436): the time its idle check goes by. The wait holds no play, only its session: a play has text of the
    // client's own, at any length, and goes as its session starts another or stops it.
    private async Task TakeAwayUnlessReportedAsync(SessionInfo session)
    {
        var lastReport = session.LastPlaybackCheckIn;
        await Task.Delay(ReportLimit).ConfigureAwait(false);
        lock (_lock)
        {
            if (session.LastPlaybackCheckIn == lastReport && _plays.TryGetValue(session, out var play) && play.TakeAway(session))
            {
                _logger.LogDebug("No report of {Item} from {Device} since it was put back: taken away again", play.Item.Name, session.DeviceName);
            }
        }
    }

    /// <summary>An item that started, and what its session showed of it last.</summary>
    private sealed class Play
    {
        private readonly string? _id; // as kept (KeptId)

        // What the session showed of it last, to put back.
        private (BaseItemDto Item, PlayerStateInfo State, string? Entry)? _shown;
        private bool _putBack;
        private bool _givenUp;

        public Play(BaseItem item, string? id)
        {
            Item = item;
            _id = id;
        }

        public BaseItem Item { get; }

        // An app can change a play's id on the way, with its audio track say. jellyfin-web has none for an item played directly.
        public bool IsOf(BaseItem? stopped, string? playId) => stopped?.Id == Item.Id || (!string.IsNullOrEmpty(_id) && playId == _id);

        // Jellyfin updates the state it holds in place, and makes a new one only as it clears the session.
        // putBack: the session shows it only because it was put back, for the play of it before this one.
        public void Remember(SessionInfo session, bool putBack = false)
        {
            if (!_givenUp && session.NowPlayingItem is { } shown && shown.Id == Item.Id)
            {
                _shown = (shown, session.PlayState, session.PlaylistItemId);
                _putBack |= putBack;
            }
        }

        /// <summary>Not put back until a report of it finds the session showing it again.</summary>
        public void Forget(SessionInfo session)
        {
            TakeAway(session);
            _putBack = false;
            _shown = null;
        }

        /// <summary>Never puts it back from here on: it stopped before its Start was handled, or may not be what plays.</summary>
        public void GiveUp(SessionInfo session)
        {
            Forget(session);
            _givenUp = true;
        }

        /// <summary>Shows it again. False when it was given up, or no Start or report since found the session showing it.</summary>
        public bool PutBack(SessionInfo session)
        {
            if (_shown is not { } last)
            {
                return false;
            }

            session.PlayState = last.State;
            session.PlaylistItemId = last.Entry;
            session.FullNowPlayingItem = Item;
            session.NowPlayingItem = last.Item;
            _putBack = true;
            return true;
        }

        /// <summary>Whether the session shows what was put back.</summary>
        public bool ShownAgain(SessionInfo session) => _putBack && _shown is { } last && ReferenceEquals(session.NowPlayingItem, last.Item);

        /// <summary>Clears the session as Jellyfin does (SessionManager.cs lines 466-478), if it shows what was put back.</summary>
        public bool TakeAway(SessionInfo session)
        {
            if (!ShownAgain(session))
            {
                return false;
            }

            session.NowPlayingItem = null;
            session.FullNowPlayingItem = null;
            session.PlayState = new PlayerStateInfo();
            return true;
        }
    }
}
