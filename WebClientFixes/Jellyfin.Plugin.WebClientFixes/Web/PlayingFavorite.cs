using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// playing-favorite, on the server alone (jellyfin #14981). A favourite set or taken off while the item plays is undone
/// by the next playback report, in every app: SessionManager saves each progress report and the stop report
/// (PlaybackProgress, PlaybackFinished) with the user data it reads off its own copy of the item
/// (SessionInfo.FullNowPlayingItem, whose user data was loaded with it as playback started), and SaveUserData writes
/// every field back, the favourite included. The favourite button (MarkFavorite, UpdateUserRating) saves through another
/// copy, which leaves the session's as it was: always for songs and audiobooks, which LibraryManager doesn't keep, and for
/// a video whose kept copy was replaced since.
/// Here every save is heard (IUserDataManager.UserDataSaved, raised on the saving thread once the save is committed). A
/// choice (UpdateUserRating: the favourite button or a like; UpdateUserData; Import) for an item that a session of the
/// user plays is remembered; a playback save of that item that writes another favourite is followed at once by a save of
/// the choice, through the same copy of the item (UpdateUserRating, as the favourite button saves). That refreshes the
/// session's copy, so the later reports keep the choice, and Jellyfin tells every app of it. The fix's own save isn't
/// looked at. Remembered per user and item until the item's stop is saved, or a day; a restart forgets it, and then
/// nothing is put back: a guess could undo a newer choice.
/// Checking: the situation is a choice that a playing session's copy of the item didn't have; the next progress or stop
/// save keeping it is a clean pass, undoing it the bug (put back, as always). Watching (off): the bug brings the fix back
/// on, and that undoing is put back. Both recorded for the device playing the item, as a device's report would be.
/// Stepped in counts each choice put back.
/// </summary>
public sealed class PlayingFavoriteService : IHostedService
{
    public const string FixId = "playing-favorite";

    /// <summary>A choice is forgotten this long after it was made or its item last saved (a stop that never came).</summary>
    public static readonly TimeSpan ForgetAfter = TimeSpan.FromDays(1);

    // The fix's own save, heard on the same thread: left alone.
    [ThreadStatic]
    private static bool _putting;

    private readonly IUserDataManager _userData;
    private readonly IUserManager _users;
    private readonly ISessionManager _sessions;
    private readonly FixLog _log;
    private readonly ILogger<PlayingFavoriteService> _logger;
    private readonly TimeProvider _time;
    private readonly object _lock = new();
    private readonly Dictionary<(Guid User, Guid Item), Choice> _choices = new(); // under _lock

    public PlayingFavoriteService(IUserDataManager userData, IUserManager users, ISessionManager sessions, FixLog log, ILogger<PlayingFavoriteService> logger, TimeProvider? time = null)
    {
        _userData = userData;
        _users = users;
        _sessions = sessions;
        _log = log;
        _logger = logger;
        _time = time ?? TimeProvider.System;
    }

    /// <summary>Gets how many choices are remembered (tests).</summary>
    public int Remembered
    {
        get
        {
            lock (_lock)
            {
                return _choices.Count;
            }
        }
    }

    public Task StartAsync(CancellationToken cancellationToken)
    {
        _userData.UserDataSaved += OnUserDataSaved;
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        _userData.UserDataSaved -= OnUserDataSaved;
        return Task.CompletedTask;
    }

    private void OnUserDataSaved(object? sender, UserDataSaveEventArgs e)
    {
        if (_putting)
        {
            return;
        }

        try
        {
            Saved(e);
        }
        catch (Exception ex)
        {
            // The save stands as Jellyfin made it.
            _logger.LogError(ex, "Web Client Fixes: could not look at a user data save of item {Item}", e.Item?.Id);
        }
    }

    // Every save on the server comes here (a series marked played is hundreds), so the others go at once, untouched.
    private void Saved(UserDataSaveEventArgs e)
    {
        var playback = e.SaveReason is UserDataSaveReason.PlaybackStart or UserDataSaveReason.PlaybackProgress or UserDataSaveReason.PlaybackFinished;
        if (!playback && e.SaveReason is not (UserDataSaveReason.UpdateUserRating or UserDataSaveReason.UpdateUserData or UserDataSaveReason.Import))
        {
            return;
        }

        if (!Plugin.Config.FixPlayingFavorite)
        {
            Forget(); // what was remembered may be out of date once it is back on
            return;
        }

        if (e.Item is not { } item || e.UserData is not { } data)
        {
            return;
        }

        if (playback)
        {
            Played(e.UserId, item, data.IsFavorite, e.SaveReason);
        }
        else
        {
            Chosen(e.UserId, item, data.IsFavorite);
        }
    }

    // A save that may set the favourite: the user's choice, remembered while a session of theirs plays the item.
    private void Chosen(Guid userId, BaseItem item, bool favorite)
    {
        if (FixRetirement.ModeOf(FixId, Plugin.Config, FixRetirement.Current) is null)
        {
            Forget(); // retired
            return;
        }

        // The sessions of the user playing the item, and whether one's copy of it has another favourite: the next report
        // would write that back. A copy that is the one just saved was refreshed by the save.
        SessionInfo? playing = null;
        var unheard = false;
        User? user = null;
        foreach (var session in _sessions.Sessions)
        {
            var copy = session.FullNowPlayingItem;
            if (copy is null || !copy.Id.Equals(item.Id) || !session.ContainsUser(userId))
            {
                continue;
            }

            playing ??= session;
            if (ReferenceEquals(copy, item))
            {
                continue;
            }

            user ??= _users.GetUserById(userId);
            if (user is not null && _userData.GetUserData(user, copy) is { } had && had.IsFavorite != favorite)
            {
                playing = session;
                unheard = true;
                break;
            }
        }

        var key = (userId, item.Id);
        var now = Now();
        lock (_lock)
        {
            if (!TryGetLocked(key, now, out var c))
            {
                if (playing is null)
                {
                    return; // not playing: nothing will write over it
                }

                Prune(now);
                c = new Choice();
                _choices[key] = c;
            }

            c.Favorite = favorite;
            c.Unheard = unheard;
            c.Seen = now;
            if (playing is not null)
            {
                c.DeviceId = playing.DeviceId;
                c.Device = playing.DeviceName;
                c.Client = playing.Client;
            }
        }
    }

    // A playback report's save: compared with the choice made while the item plays, if any.
    private void Played(Guid userId, BaseItem item, bool written, UserDataSaveReason reason)
    {
        var key = (userId, item.Id);
        var now = Now();
        bool favorite, unheard;
        string? deviceId, device, client;
        lock (_lock)
        {
            if (!TryGetLocked(key, now, out var c))
            {
                return; // nothing chosen while it plays
            }

            favorite = c.Favorite;
            unheard = c.Unheard && reason != UserDataSaveReason.PlaybackStart; // a playback starting again tells nothing
            deviceId = c.DeviceId;
            device = c.Device;
            client = c.Client;
            c.Unheard = false;
            c.Seen = now;
            if (reason == UserDataSaveReason.PlaybackFinished)
            {
                _choices.Remove(key); // nothing writes over it after the stop
            }
        }

        var mode = FixRetirement.ModeOf(FixId, Plugin.Config, FixRetirement.Current);
        if (mode is null)
        {
            Forget(); // retired
            return;
        }

        var what = favorite ? "a favourite set" : "a favourite taken off";
        if (written == favorite)
        {
            Kept();
            return;
        }

        // What the item's copy holds now, as the save left it: the favourite actually written.
        var user = _users.GetUserById(userId);
        if (user is null || _userData.GetUserData(user, item) is not { } data)
        {
            return; // can't tell
        }

        if (data.IsFavorite == favorite)
        {
            Kept();
            return;
        }

        var report = reason switch
        {
            UserDataSaveReason.PlaybackStart => "start",
            UserDataSaveReason.PlaybackProgress => "progress",
            _ => "stop"
        };
        if (mode != FixMode.Active)
        {
            // Watching, this brings the fix back on, and this one is put back.
            FixRetirement.Current?.Record(FixId, CheckResult.Bug, deviceId, device, $"the server's {report} report undid {what} while the item played");
        }

        data.IsFavorite = favorite;
        _putting = true;
        try
        {
            _userData.SaveUserData(user, item, data, UserDataSaveReason.UpdateUserRating, CancellationToken.None);
        }
        finally
        {
            _putting = false;
        }

        _log.Record(FixId, device, client, $"{what} while the item played, undone by the server's {report} report", now);

        void Kept()
        {
            if (unheard && mode == FixMode.Checking)
            {
                FixRetirement.Current?.Record(FixId, CheckResult.Clean, deviceId, device, $"the server kept {what} while the item played");
            }
        }
    }

    private void Forget()
    {
        lock (_lock)
        {
            _choices.Clear();
        }
    }

    // Under _lock: the choice for a user and item, unless it is older than ForgetAfter (then forgotten). Every playback
    // save looks: one lookup when there is none.
    private bool TryGetLocked((Guid User, Guid Item) key, DateTime now, out Choice c)
    {
        if (!_choices.TryGetValue(key, out c!))
        {
            return false;
        }

        if (now - c.Seen < ForgetAfter)
        {
            return true;
        }

        _choices.Remove(key);
        return false;
    }

    // Under _lock: the choices whose stop never came.
    private void Prune(DateTime now)
    {
        foreach (var stale in _choices.Where(p => now - p.Value.Seen >= ForgetAfter).Select(p => p.Key).ToList())
        {
            _choices.Remove(stale);
        }
    }

    private DateTime Now() => _time.GetUtcNow().UtcDateTime;

    private sealed class Choice
    {
        public bool Favorite { get; set; }

        /// <summary>Gets or sets a value indicating whether a playing session's copy had another favourite (the check's situation), with no progress or stop saved since.</summary>
        public bool Unheard { get; set; }

        public string? DeviceId { get; set; }

        public string? Device { get; set; }

        public string? Client { get; set; }

        public DateTime Seen { get; set; }
    }
}
