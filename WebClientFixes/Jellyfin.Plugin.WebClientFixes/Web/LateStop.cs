using System;
using System.Collections.Generic;
using System.Runtime.CompilerServices;
using System.Threading.Tasks;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.MediaEncoding;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Session;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// late-stop, on the server alone, for every app. After a transcoded item, the next one shows as not playing although
/// it plays: PlaystateController.ReportPlaybackStopped (Jellyfin.Api/Controllers/PlaystateController.cs 254 and 258,
/// Jellyfin 12.4) ends the Stop's transcode before it handles the Stop, and ending it waits 1.5 seconds before the
/// files are deleted (MediaBrowser.MediaEncoding/Transcoding/TranscodeManager.cs 240 and 258). The next item's Start
/// comes during that wait and is handled at once; the Stop, handled after it, clears what the session shows
/// (Emby.Server.Implementations/Session/SessionManager.cs 1137 and 466-478), which by then is the next item, until its
/// next progress report. The Stop can also clear it between Jellyfin's showing the item and its telling the listeners of
/// its Start (776 and 826).
/// Here, a listener of Jellyfin's own start, report and stop events, which Jellyfin awaits inside its handling of each
/// (SessionManager.cs 826, 959 and 1171). It changes no request and makes none wait, saves nothing and raises no event:
/// a Start made to wait for the Stop could be handled after its own first report.
/// 1. At a Start it remembers the item and what the session shows of it; reports of the same item refresh that. A Start
///    of another item ends it, and after a report of another item from the app it is never put back. One of
///    Jellyfin's own ticks for another item makes it forget what it remembered, until the next report of the item.
///    When the session shows nothing by then, a Stop handled since Jellyfin showed the item cleared it. Unless the
///    item's own was heard, what the Start's event holds of the item is remembered, for 2.
/// 2. At a Stop of another item, one that names a play session (Jellyfin's idle check names none), after which the
///    session shows nothing, it puts back what it remembered: the item, its play state and its playlist id. When
///    that Stop's event came before the Start's, the Start's does it.
/// 3. What it put back it takes away again at the item's own Stop (the same item, or the same play session when the
///    Start named one: jellyfin-web names none for an item played directly), at a Start or a report of another item,
///    and after <see cref="ReportLimit"/> with no report from the app.
/// 4. A Stop can be handled just before its own Start. So a Stop of another item than the one followed is kept for
///    <see cref="KeepStopFor"/>, and a Start with its item and play session takes it and is never put back. So is a
///    Stop that names a play session while nothing is followed; one that names none isn't kept then: jellyfin-web
///    stops an item that ran out twice.
/// What it can't tell apart stays as Jellyfin leaves it, such as the same item played twice in a row.
/// Another plugin may do the same (DogEar does, for books): whichever listens first puts the item back, the other finds
/// the session showing something and does nothing, and each takes away only what it put back itself.
/// Checking and watching, it puts back all the same, and having to is the bug. A clean pass, while checked: an item's
/// own Stop handled while the transcode listed for its play at its Start or a report is still listed (Jellyfin handled
/// the Stop before it ended the transcode). Stepped in counts each item put back.
/// </summary>
public sealed class LateStopRepair : IEventConsumer<PlaybackStartEventArgs>, IEventConsumer<PlaybackProgressEventArgs>, IEventConsumer<PlaybackStopEventArgs>
{
    public const string FixId = "late-stop";

    private readonly ITranscodeManager _transcodes;
    private readonly FixLog _log;
    private readonly ILogger<LateStopRepair> _logger;
    private readonly object _lock = new();

    // What each session plays, from its Start to its Stop, and its kept Stops. An entry goes with its session.
    private readonly ConditionalWeakTable<SessionInfo, Followed> _sessions = new(); // under _lock

    // The three handlers, made once: every report on the server passes here.
    private readonly Action<SessionInfo, PlaybackStartEventArgs, string?, FixMode> _started;
    private readonly Action<SessionInfo, PlaybackProgressEventArgs, string?, FixMode> _reported;
    private readonly Action<SessionInfo, PlaybackStopEventArgs, string?, FixMode> _stopped;

    // Events passed by while the fix was off or retired: what was followed before may no longer play.
    private volatile bool _missed;

    public LateStopRepair(ITranscodeManager transcodes, FixLog log, ILogger<LateStopRepair> logger)
    {
        _transcodes = transcodes;
        _log = log;
        _logger = logger;
        (_started, _reported, _stopped) = (Started, Reported, Stopped);
    }

    /// <summary>
    /// Gets or sets how long an item put back stays without a report from its app: more than two of jellyfin-web's, and
    /// far less than the 5 minutes after which Jellyfin's idle check stops an item that shows as playing
    /// (SessionManager.cs 639-662). That stop saves the item's last known place, an old one if the app is gone and the
    /// user went on elsewhere. Settable for the tests.
    /// </summary>
    public TimeSpan ReportLimit { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>Gets or sets how long a Stop of another item than the one followed is kept for its own Start. Settable for the tests.</summary>
    public TimeSpan KeepStopFor { get; set; } = TimeSpan.FromSeconds(30);

    public Task OnEvent(PlaybackStartEventArgs eventArgs) => Hear(eventArgs, _started);

    public Task OnEvent(PlaybackProgressEventArgs eventArgs) => Hear(eventArgs, _reported);

    public Task OnEvent(PlaybackStopEventArgs eventArgs) => Hear(eventArgs, _stopped);

    // Every start, report and stop on the server comes here. No error gets out to Jellyfin's handling of the request.
    // act is given a Start's or a Stop's play session id as kept (KeptId), worked out before the lock; a report's isn't read.
    private Task Hear<T>(T heard, Action<SessionInfo, T, string?, FixMode> act)
        where T : PlaybackProgressEventArgs
    {
        if (!Plugin.Config.FixLateStop || FixRetirement.ModeNow(FixId) is not { } mode)
        {
            _missed = true; // off or retired
            return Task.CompletedTask;
        }

        if (heard.Session is not { } session)
        {
            return Task.CompletedTask;
        }

        try
        {
            var playId = heard is PlaybackStartEventArgs or PlaybackStopEventArgs ? KeptId.Of(heard.PlaySessionId) : null;
            lock (_lock)
            {
                if (_missed)
                {
                    _sessions.Clear();
                    _missed = false;
                }

                act(session, heard, playId, mode);
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not follow what {Device} plays", FixLog.Clean(session.DeviceName, 100));
        }

        return Task.CompletedTask;
    }

    private void Started(SessionInfo session, PlaybackStartEventArgs start, string? playId, FixMode mode)
    {
        var followed = _sessions.GetOrCreateValue(session);
        Unfollow(followed, session, start.Item);
        if (start.Item is not { } item)
        {
            return;
        }

        var play = followed.Play = new Play(item, playId);
        if (followed.TakeStop(item.Id, playId, KeepStopFor))
        {
            play.GiveUp(session); // its Stop was handled first: it doesn't play
        }
        else if (session.NowPlayingItem is not null)
        {
            Remember(play, session, mode);
        }
        else
        {
            // Cleared since Jellyfin showed it for this Start: by a late Stop, whose own event puts it back, or this one
            // does when that came first; or by the item's own Stop, and then it stays so (one that names nothing can be its
            // own). Of two Starts handled at once, the last one heard is taken for the one that plays: nothing Jellyfin
            // keeps tells which it showed last.
            var since = followed.StopsSince(session.LastPlaybackCheckIn);
            if (!since.Exists(stop => play.IsOf(stop) || stop is { Item: null, Named: false }))
            {
                play.RememberStart(start);
                PutBack(play, session, since.Find(stop => stop.Named), mode);
            }
        }
    }

    private void Reported(SessionInfo session, PlaybackProgressEventArgs report, string? playId, FixMode mode)
    {
        if (!_sessions.TryGetValue(session, out var followed) || followed.Play is not { } play)
        {
            return;
        }

        if (play.Item.Id == report.Item?.Id)
        {
            Remember(play, session, mode);
        }
        else if (report.IsAutomated)
        {
            // One of Jellyfin's own ticks for the item before, which run on until its Stop is handled (SessionManager.cs
            // 1072). It says nothing new of what the app plays, but it wrote that item over what the session shows
            // (447-458), the state remembered included: nothing to put back until the item is heard of again.
            play.Forget(session);
        }
        else
        {
            // A late report of the item before, or an app that went on without a Start: which one plays is unknown.
            play.GiveUp(session);
        }
    }

    private void Stopped(SessionInfo session, PlaybackStopEventArgs stopped, string? playId, FixMode mode)
    {
        var followed = _sessions.GetOrCreateValue(session);
        var stop = new Stop(stopped.Item?.Id, playId, DateTime.UtcNow);
        followed.Hear(stop);
        if (followed.Play is not { } play)
        {
            if (stop.Named)
            {
                // Kept though nothing is followed: after an item that ran out, whose second Stop was handled first,
                // nothing is until the next Start. A named Stop can't be taken for a later play's.
                followed.KeepStop(stop, KeepStopFor);
            }

            return;
        }

        if (play.IsOf(stop))
        {
            if (mode == FixMode.Checking && play.Job is { } job && stop.Named && ReferenceEquals(_transcodes.GetTranscodingJob(stopped.PlaySessionId), job))
            {
                FixRetirement.Current?.Record(FixId, CheckResult.Clean, session.DeviceId, session.DeviceName, "Jellyfin handled a Stop before it ended the play's transcode");
            }

            Unfollow(followed, session, null);
            return;
        }

        followed.KeepStop(stop, KeepStopFor);
        PutBack(play, session, stop, mode);
    }

    // Shows what plays again, when the late Stop of another item cleared the session.
    private void PutBack(Play play, SessionInfo session, Stop? stop, FixMode mode)
    {
        if (session.NowPlayingItem is not null || stop is not { Named: true } || !play.PutBack(session))
        {
            return;
        }

        if (mode != FixMode.Active)
        {
            // Watching, this brings the fix back on.
            FixRetirement.Current?.Record(FixId, CheckResult.Bug, session.DeviceId, session.DeviceName, "Jellyfin handled an item's Stop after the next item's Start, and cleared that item from the session");
        }

        _log.Record(FixId, session.DeviceName, session.Client, "put back the item that an earlier item's late Stop had cleared from the session");
        _ = TakeAwayUnlessReportedAsync(session);
    }

    // What the session shows of the play now, and, while checked, the transcode listed for it (none for an id kept as its
    // hash: Jellyfin's own are short).
    private void Remember(Play play, SessionInfo session, FixMode mode)
    {
        play.Remember(session);
        if (mode == FixMode.Checking && play.Job is null && !string.IsNullOrEmpty(play.Id))
        {
            play.Job = _transcodes.GetTranscodingJob(play.Id);
        }
    }

    // Jellyfin handles a request some milliseconds before its listeners hear of it. A late Stop between the two puts
    // back an item that no longer plays, so it is taken away again here, unless it is the one that plays now.
    private static void Unfollow(Followed followed, SessionInfo session, BaseItem? playing)
    {
        if (followed.Play is { } play)
        {
            followed.Play = null;
            if (play.Item.Id != playing?.Id)
            {
                play.TakeAway(session);
            }
        }
    }

    // Takes away what was just put back, if the session still shows it then and its app reported nothing. Jellyfin notes
    // when each Start and each report of the app came, not its own ticks between them (SessionManager.cs 433-436): the time
    // its idle check goes by. The wait keeps nothing alive but the session: the play and the item shown hold text of the
    // client's own, at any length, and the session holds the item for as long as it shows it.
    private async Task TakeAwayUnlessReportedAsync(SessionInfo session)
    {
        var lastReport = session.LastPlaybackCheckIn;
        var putBack = new WeakReference(session.NowPlayingItem);
        await Task.Delay(ReportLimit).ConfigureAwait(false);
        lock (_lock)
        {
            if (session.LastPlaybackCheckIn == lastReport && session.NowPlayingItem is { } shown && ReferenceEquals(shown, putBack.Target))
            {
                Clear(session);
            }
        }
    }

    // Clears what Jellyfin clears of the session (SessionManager.cs 466-472). The transcode details stay: they are the
    // device's, not the item's.
    private static void Clear(SessionInfo session)
    {
        session.NowPlayingItem = null;
        session.FullNowPlayingItem = null;
        session.PlayState = new PlayerStateInfo();
    }

    // A Stop, as its event told it, and when it did. PlayId: as kept (KeptId).
    private sealed record Stop(Guid? Item, string? PlayId, DateTime AtUtc)
    {
        // A transcoded item's Stop names its play session. Jellyfin's idle check names none, and neither does
        // jellyfin-web for an item played directly.
        public bool Named => !string.IsNullOrEmpty(PlayId);
    }

    // A session's play, if one is followed, the last Stops heard, and the Stops kept for their own Starts, each for
    // KeepStopFor. Of either, past MaxStops the oldest goes.
    private sealed class Followed
    {
        private const int MaxStops = 16;
        private readonly List<(Stop Stop, long At)> _stops = new();
        private readonly List<Stop> _heard = new();

        public Play? Play { get; set; }

        // checkIn: when Jellyfin last had a Start or a report of the session's app (LastPlaybackCheckIn).
        public List<Stop> StopsSince(DateTime checkIn) => _heard.FindAll(stop => stop.AtUtc >= checkIn);

        public void Hear(Stop stop)
        {
            if (_heard.Count == MaxStops)
            {
                _heard.RemoveAt(0);
            }

            _heard.Add(stop);
        }

        public void KeepStop(Stop stop, TimeSpan keepFor)
        {
            Drop(stop.Item, stop.PlayId, keepFor);
            if (_stops.Count == MaxStops)
            {
                _stops.RemoveAt(0);
            }

            _stops.Add((stop, Environment.TickCount64));
        }

        // Whether a Stop of this item and play session was kept, and still is in time. It is kept no longer.
        public bool TakeStop(Guid item, string? playId, TimeSpan keepFor) => Drop(item, playId, keepFor) > 0;

        // Drops the Stops past their time, and the one of this item and play session: how many of that one were in time.
        private int Drop(Guid? item, string? playId, TimeSpan keepFor)
        {
            var oldest = Environment.TickCount64 - (long)keepFor.TotalMilliseconds;
            _stops.RemoveAll(s => s.At <= oldest);
            return _stops.RemoveAll(s => s.Stop.Item == item && s.Stop.PlayId == playId);
        }
    }

    // An item that started, and what its session showed of it last. id: as kept (KeptId).
    private sealed class Play(BaseItem item, string? id)
    {
        // What the session showed of it last, to put back.
        private (BaseItemDto Item, PlayerStateInfo State, string? PlaylistItemId)? _shown;
        private bool _putBack;
        private bool _givenUp;

        public BaseItem Item { get; } = item;

        // Its play session, as its Start named it. jellyfin-web names none for an item played directly.
        public string? Id { get; } = id;

        // While checked: the transcode listed for its play session at its Start or a report.
        public TranscodingJob? Job { get; set; }

        // An app can change a play's session on the way, with its audio track say.
        public bool IsOf(Stop stop) => stop.Item == Item.Id || (stop.Named && stop.PlayId == Id);

        // Jellyfin updates the state it holds in place, and makes a new one only as it clears the session.
        public void Remember(SessionInfo session)
        {
            if (!_givenUp && session.NowPlayingItem is { } shown && shown.Id == Item.Id)
            {
                _shown = (shown, session.PlayState, session.PlaylistItemId);
            }
        }

        // What the Start's event holds of what the session showed; its first report tells the rest. A place can be picked
        // in an item with a length, as jellyfin-web says of it (playbackmanager.js 12.4, 2234).
        public void RememberStart(PlaybackStartEventArgs start)
        {
            if (start.MediaInfo is { } shown && shown.Id == Item.Id)
            {
                _shown = (shown, new PlayerStateInfo { PositionTicks = start.PlaybackPositionTicks, MediaSourceId = start.MediaSourceId, CanSeek = shown.RunTimeTicks > 0 }, null);
            }
        }

        // What the session showed of it is no longer its own. The next Start or report of it remembers it afresh. When
        // a late Stop handled meanwhile has just put it back, it goes first: it carries the other item's position, and
        // once forgotten nothing would take it away.
        public void Forget(SessionInfo session)
        {
            TakeAway(session);
            _shown = null;
            _putBack = false;
        }

        // Never puts it back from here on: it stopped before its Start was handled, or may not be what plays. It stays
        // followed, so that a Stop of another item is still kept for its own Start.
        public void GiveUp(SessionInfo session)
        {
            Forget(session);
            _givenUp = true;
        }

        // Shows it again. False when it was given up, or no Start or report since found the session showing it.
        public bool PutBack(SessionInfo session)
        {
            if (_shown is not { } last)
            {
                return false;
            }

            session.PlayState = last.State;
            session.PlaylistItemId = last.PlaylistItemId;
            session.FullNowPlayingItem = Item;
            session.NowPlayingItem = last.Item;
            _putBack = true;
            return true;
        }

        // Clears the session, if it shows what was put back.
        public void TakeAway(SessionInfo session)
        {
            if (_putBack && _shown is { } last && ReferenceEquals(session.NowPlayingItem, last.Item))
            {
                Clear(session);
            }
        }
    }
}
