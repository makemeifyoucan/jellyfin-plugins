using System;
using System.Collections.Generic;
using System.Runtime.CompilerServices;
using System.Threading.Tasks;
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
/// apart stays as Jellyfin leaves it, such as the same item played twice in a row (dogear-late-stop-limits).
/// </para>
/// </remarks>
public sealed class LateStopRepair : IEventConsumer<PlaybackStartEventArgs>, IEventConsumer<PlaybackProgressEventArgs>, IEventConsumer<PlaybackStopEventArgs>
{
    // What each session plays, from its Start to its Stop. An entry goes with its session.
    private readonly ConditionalWeakTable<SessionInfo, Play> _plays = new();

    // Each session's last few Stops of an item it wasn't known to play: late ones, and any handled before its own Start.
    private readonly ConditionalWeakTable<SessionInfo, List<OtherStop>> _otherStops = new();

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

        lock (_lock)
        {
            Unfollow(session, eventArgs.Item);
            var stopped = _otherStops.GetOrCreateValue(session).Remove(new OtherStop(eventArgs.Item?.Id, eventArgs.PlaySessionId));
            if (eventArgs.Item is { } item && !stopped)
            {
                var play = new Play(item, eventArgs.PlaySessionId);
                play.Remember(session);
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

            if (eventArgs.Item?.Id == play.Item.Id)
            {
                play.Remember(session);
            }
            else
            {
                // A late report of the item before, or an app that went on without a Start: which one plays is unknown.
                Unfollow(session, eventArgs.Item);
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

        lock (_lock)
        {
            if (_plays.TryGetValue(session, out var play) && play.IsOf(eventArgs))
            {
                Unfollow(session, null);
                return Task.CompletedTask;
            }

            var others = _otherStops.GetOrCreateValue(session);
            others.Add(new OtherStop(eventArgs.Item?.Id, eventArgs.PlaySessionId));
            others.RemoveRange(0, Math.Max(0, others.Count - 8));
            if (play is not null && session.NowPlayingItem is null && IsLate(eventArgs) && (eventArgs.Item is AudioBook || play.Item is AudioBook) && play.PutBack(session))
            {
                _logger.LogDebug("The late stop of {Before} cleared {Item} from the session of {Device}: put back", eventArgs.Item?.Name, play.Item.Name, session.DeviceName);
                _ = TakeAwayUnlessReportedAsync(session, play, session.LastPlaybackCheckIn);
            }
        }

        return Task.CompletedTask;
    }

    // A transcoded item's Stop names its play session. Jellyfin's idle check names none, and nothing plays after it.
    private static bool IsLate(PlaybackStopEventArgs stop) => !string.IsNullOrEmpty(stop.PlaySessionId);

    // Jellyfin handles a request some milliseconds before its consumers. A late Stop between the two puts back an item that
    // no longer plays, so it goes again here, unless it is the one that plays now.
    private void Unfollow(SessionInfo session, BaseItem? playing)
    {
        if (_plays.Remove(session, out var play) && play.Item.Id != playing?.Id)
        {
            play.TakeAway(session);
        }
    }

    // Jellyfin notes when each Start and each report of the app came, not its own ticks between them (SessionManager.cs
    // lines 433-436): the time its idle check goes by.
    private async Task TakeAwayUnlessReportedAsync(SessionInfo session, Play play, DateTime lastReport)
    {
        await Task.Delay(ReportLimit).ConfigureAwait(false);
        lock (_lock)
        {
            if (session.LastPlaybackCheckIn == lastReport && play.TakeAway(session))
            {
                _logger.LogDebug("No report of {Item} from {Device} since it was put back: taken away again", play.Item.Name, session.DeviceName);
            }
        }
    }

    private sealed record OtherStop(Guid? ItemId, string? PlayId);

    /// <summary>An item that started, and what its session showed of it last.</summary>
    private sealed class Play
    {
        private readonly string? _id;
        private BaseItemDto? _shown;
        private PlayerStateInfo? _state;
        private string? _playlistItemId;
        private bool _putBack;

        public Play(BaseItem item, string? id)
        {
            Item = item;
            _id = id;
        }

        public BaseItem Item { get; }

        // An app can change a play's id on the way, with its audio track say. jellyfin-web has none for an item played directly.
        public bool IsOf(PlaybackStopEventArgs stop) => stop.Item?.Id == Item.Id || (!string.IsNullOrEmpty(_id) && stop.PlaySessionId == _id);

        // Jellyfin updates the state it holds in place, and makes a new one only as it clears the session.
        public void Remember(SessionInfo session)
        {
            if (session.NowPlayingItem is { } shown && shown.Id == Item.Id)
            {
                _shown = shown;
                _state = session.PlayState;
                _playlistItemId = session.PlaylistItemId;
            }
        }

        /// <summary>Shows it again. False when the session never showed it as its Start or a report was handled.</summary>
        public bool PutBack(SessionInfo session)
        {
            if (_shown is null)
            {
                return false;
            }

            session.PlayState = _state;
            session.PlaylistItemId = _playlistItemId;
            session.FullNowPlayingItem = Item;
            session.NowPlayingItem = _shown;
            _putBack = true;
            return true;
        }

        /// <summary>Clears the session as Jellyfin does (SessionManager.cs lines 466-478), if it shows what was put back.</summary>
        public bool TakeAway(SessionInfo session)
        {
            if (!_putBack || !ReferenceEquals(session.NowPlayingItem, _shown))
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
