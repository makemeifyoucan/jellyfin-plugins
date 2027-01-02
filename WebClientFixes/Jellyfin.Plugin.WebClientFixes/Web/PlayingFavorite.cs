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
/// choice (UpdateUserRating: the favourite button or a like; UpdateUserData; Import) for an item that sessions of the
/// user play is remembered, with each of those sessions' copies of the item and its device; a playback save of that item
/// that writes another favourite is followed at once by a save of the choice, through the same copy of the item
/// (UpdateUserRating, as the favourite button saves). That refreshes the session's copy, so the later reports keep the
/// choice, and Jellyfin tells every app of it. The fix's own save isn't looked at. Remembered per user and item until the
/// stop of every copy that played it as the choice was made is saved, or a day; a restart forgets it, and then nothing is
/// put back: a guess could undo a newer choice.
/// Checking: the situation is a choice that a playing session's copy of the item didn't have; the next progress or stop
/// save through that copy keeping it is a clean pass, undoing it the bug (put back, as always). Watching (off): the bug
/// brings the fix back on, and that undoing is put back. Both recorded for the device whose copy it is, as a device's
/// report would be. Stepped in counts each choice put back, for that device too.
/// </summary>
public sealed class PlayingFavoriteService : IHostedService
{
    public const string FixId = "playing-favorite";

    /// <summary>A choice is forgotten this long after it was made or its item last saved (a stop that never came).</summary>
    public static readonly TimeSpan ForgetAfter = TimeSpan.FromDays(1);

    // The fix's own save (the user and item it puts back), heard on the same thread: left alone. Another save made from
    // inside it (another plugin's, for another item) is looked at as any.
    [ThreadStatic]
    private static (Guid User, Guid Item)? _putting;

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
        if (Plugin.StandsAside)
        {
            return Task.CompletedTask; // another copy of the plugin runs, and puts the favourites back (see the remarks on Plugin)
        }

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
        if (_putting is { } own && own.User.Equals(e.UserId) && e.Item is { } saved && own.Item.Equals(saved.Id))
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

        if (Plugin.Config is not { UseFixes: true, FixPlayingFavorite: true })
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

    // A save that may set the favourite: the user's choice, remembered while sessions of theirs play the item.
    private void Chosen(Guid userId, BaseItem item, bool favorite)
    {
        if (FixRetirement.ModeNow(FixId) is null)
        {
            Forget(); // retired
            return;
        }

        // The sessions of the user playing the item, each with its copy of it and whether that copy has another favourite:
        // its next report would write that back. The copy just saved through was refreshed by the save.
        var copies = new List<Copy>();
        User? user = null;
        foreach (var session in _sessions.Sessions)
        {
            var copy = session.FullNowPlayingItem;
            if (copy is null || !copy.Id.Equals(item.Id) || !session.ContainsUser(userId))
            {
                continue;
            }

            var unheard = false;
            if (!ReferenceEquals(copy, item))
            {
                user ??= _users.GetUserById(userId);
                unheard = user is not null && _userData.GetUserData(user, copy) is { } had && had.IsFavorite != favorite;
            }

            copies.Add(new Copy(copy, session.DeviceId, session.DeviceName, session.Client) { Unheard = unheard });
        }

        var key = (userId, item.Id);
        var now = Now();
        lock (_lock)
        {
            if (!TryGetLocked(key, now, out _))
            {
                if (copies.Count == 0)
                {
                    return; // not playing: nothing will write over it
                }

                Prune(now);
            }

            _choices[key] = new Choice(favorite, copies, now);
        }
    }

    // A playback report's save: compared with the choice made while the item plays, if any.
    private void Played(Guid userId, BaseItem item, bool written, UserDataSaveReason reason)
    {
        var key = (userId, item.Id);
        var now = Now();
        bool favorite, unheard;
        Copy? heard;
        lock (_lock)
        {
            if (!TryGetLocked(key, now, out var c))
            {
                return; // nothing chosen while it plays
            }

            // The copy saved through tells whose report this is. None: a playback started since the choice, loaded with it.
            var copy = c.Copies.Find(x => ReferenceEquals(x.Item, item));
            favorite = c.Favorite;
            unheard = copy is { Unheard: true } && reason != UserDataSaveReason.PlaybackStart; // a playback starting again tells nothing
            heard = copy;
            if (copy is not null)
            {
                copy.Unheard = false;
            }

            c.Seen = now;
            if (reason == UserDataSaveReason.PlaybackFinished)
            {
                // That playback is over. Once every copy playing as the choice was made has stopped, nothing writes over it.
                if (copy is not null)
                {
                    c.Copies.Remove(copy);
                }

                if (c.Copies.Count == 0)
                {
                    _choices.Remove(key);
                }
            }
        }

        var mode = FixRetirement.ModeNow(FixId);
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

        heard ??= PlayingOn(item);
        var report = reason switch
        {
            UserDataSaveReason.PlaybackStart => "start",
            UserDataSaveReason.PlaybackProgress => "progress",
            _ => "stop"
        };
        if (mode != FixMode.Active)
        {
            // Watching, this brings the fix back on, and this one is put back.
            FixRetirement.Current?.Record(FixId, CheckResult.Bug, heard?.DeviceId, heard?.Device, $"the server's {report} report undid {what} while the item played");
        }

        data.IsFavorite = favorite;
        var outer = _putting;
        _putting = key;
        try
        {
            _userData.SaveUserData(user, item, data, UserDataSaveReason.UpdateUserRating, CancellationToken.None);
        }
        finally
        {
            _putting = outer;
        }

        _log.Record(FixId, heard?.Device, heard?.Client, $"{what} while the item played, undone by the server's {report} report", now);

        void Kept()
        {
            if (unheard && mode == FixMode.Checking)
            {
                FixRetirement.Current?.Record(FixId, CheckResult.Clean, heard?.DeviceId, heard?.Device, $"the server kept {what} while the item played");
            }
        }
    }

    // The session playing this copy now, for a report through a copy the choice didn't see (a playback started since):
    // none for a stop's save, whose session has let it go already.
    private Copy? PlayingOn(BaseItem item)
    {
        var session = _sessions.Sessions.FirstOrDefault(s => ReferenceEquals(s.FullNowPlayingItem, item));
        return session is null ? null : new Copy(item, session.DeviceId, session.DeviceName, session.Client);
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

    // A choice, and the copies of the item that sessions of the user played as it was made. Changed under _lock only.
    private sealed class Choice
    {
        public Choice(bool favorite, List<Copy> copies, DateTime seen)
        {
            Favorite = favorite;
            Copies = copies;
            Seen = seen;
        }

        public bool Favorite { get; }

        public List<Copy> Copies { get; }

        public DateTime Seen { get; set; }
    }

    // A session's copy of the item (its reports save through it) and the device playing it.
    private sealed class Copy
    {
        public Copy(BaseItem item, string? deviceId, string? device, string? client)
        {
            Item = item;
            DeviceId = KeptId.Of(deviceId); // the client's own text, all three, kept here longer than Jellyfin keeps the session
            Device = FixLog.Clean(device, 100);
            Client = FixLog.Clean(client, 100);
        }

        public BaseItem Item { get; }

        public string? DeviceId { get; }

        public string? Device { get; }

        public string? Client { get; }

        /// <summary>Gets or sets a value indicating whether the copy had another favourite than the choice (the check's situation), with no playback saved through it since. Under _lock.</summary>
        public bool Unheard { get; set; }
    }
}
