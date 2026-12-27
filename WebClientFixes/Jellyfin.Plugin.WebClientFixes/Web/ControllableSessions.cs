using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Database.Implementations.Enums;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Controller.Devices;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Net;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>remote-sessions (<see cref="RemoteSessions"/>): the sessions of others that a user may control, and what the fix tells.</summary>
public sealed class ControllableSessions
{
    // A connection's own user is from when it was made, so a user is read again once this old. Jellyfin tells of some
    // changes only (OnUserUpdated: not of a deletion, nor of what UpdateUserAsync saves).
    private static readonly TimeSpan ReadAgain = TimeSpan.FromSeconds(5);

    // How long the start of a remote control waits for its user to be read.
    private static readonly TimeSpan FirstRead = TimeSpan.FromSeconds(1);

    private readonly ISessionManager _sessions;
    private readonly IUserManager _users;
    private readonly IDeviceManager _devices;
    private readonly FixLog _log;
    private readonly ILogger<ControllableSessions> _logger;
    private readonly TimeProvider _time;
    private readonly ConcurrentDictionary<Guid, Known> _known = new();

    public ControllableSessions(ISessionManager sessions, IUserManager users, IDeviceManager devices, FixLog log, ILogger<ControllableSessions> logger, TimeProvider? time = null)
    {
        _sessions = sessions;
        _users = users;
        _devices = devices;
        _log = log;
        _logger = logger;
        _time = time ?? TimeProvider.System;
    }

    /// <summary>The sessions not the user's own that SessionManager.GetSessions (Jellyfin 12.4, 2117-2153) lists as theirs to control, as it shows them.</summary>
    /// <param name="to">Whose connection it is, made as a user who isn't an administrator.</param>
    /// <returns>The sessions; none for a user deleted or disabled with a page open (its connection stays).</returns>
    internal List<SessionInfoDto> Of(AuthorizationInfo to)
    {
        var userId = to.UserId;
        if (Current(to) is not { } user || user.HasPermission(PermissionKind.IsDisabled))
        {
            return [];
        }

        var others = user.HasPermission(PermissionKind.EnableRemoteControlOfOtherUsers);
        var shared = user.HasPermission(PermissionKind.EnableSharedDeviceControl);
        return !others && !shared
            ? []
            : _sessions.Sessions.Where(s => s.SupportsRemoteControl
                && !s.ContainsUser(userId)
                && (s.UserId.Equals(Guid.Empty) ? shared : others)
                && (string.IsNullOrWhiteSpace(s.DeviceId) || _devices.CanAccessDevice(user, s.DeviceId))).Select(Dto).ToList();
    }

    /// <summary>Reads a user as they are now, before the first message of a remote control.</summary>
    /// <param name="to">Whose connection it is.</param>
    /// <returns>Done once read, or after a second: the read goes on, and the last one serves.</returns>
    internal async Task ReadNow(AuthorizationInfo to)
    {
        var known = Of(to.UserId, to.User);
        try
        {
            await Task.Run(() => Read(to.UserId, known)).WaitAsync(FirstRead).ConfigureAwait(false);
        }
        catch (TimeoutException)
        {
            // a locked database
        }
    }

    internal void Failed(Exception ex, string what) => _logger.LogError(ex, "Web Client Fixes: could not {What}", what);

    /// <summary>Tells of a message: a step-in and the bug, or a clean pass.</summary>
    /// <param name="by">Whose connection it went to.</param>
    /// <param name="mode">The fix's mode.</param>
    /// <param name="leftOut">Whether Jellyfin had left sessions out of it.</param>
    internal void Report(AuthorizationInfo by, FixMode mode, bool leftOut)
    {
        if (leftOut)
        {
            if (mode != FixMode.Active)
            {
                FixRetirement.Current?.Record(RemoteSessions.FixId, CheckResult.Bug, by.DeviceId, by.Device, "Jellyfin left sessions a user may control out of the ones it keeps their remote control up to date with");
            }

            _log.Record(RemoteSessions.FixId, by.Device, by.Client, "sent a user who isn't an administrator the sessions of others they may control, which Jellyfin had left out");
        }
        else if (mode == FixMode.Checking)
        {
            FixRetirement.Current?.Record(RemoteSessions.FixId, CheckResult.Clean, by.DeviceId, by.Device, "Jellyfin sent a user who isn't an administrator the sessions of others they may control");
        }
    }

    // The user as last read, null for one deleted. Read again meanwhile, away from the message: GetUserById reads the
    // database, up to a minute when it is locked, and Jellyfin sends everyone's Sessions messages from one loop. While
    // reads fail, however long, the last one serves.
    private User? Current(AuthorizationInfo to)
    {
        var known = Of(to.UserId, to.User);
        var last = known.Last;
        if ((last.At is not { } at || _time.GetElapsedTime(at) >= ReadAgain) && Interlocked.Exchange(ref known.Reading, 1) == 0)
        {
            _ = Task.Run(() =>
            {
                Read(to.UserId, known);
                Volatile.Write(ref known.Reading, 0);
            });
        }

        return last.User;
    }

    private Known Of(Guid userId, User? user) => _known.GetOrAdd(userId, _ => new Known(new Seen(user, null, 0)));

    // Two reads may be under way, ReadNow's beside Current's: the one begun last counts, whichever ends last.
    private void Read(Guid userId, Known known)
    {
        var read = Interlocked.Increment(ref known.Reads);
        User? user;
        try
        {
            user = _users.GetUserById(userId);
        }
        catch (Exception ex)
        {
            Failed(ex, "read a user's permissions again");
            lock (known)
            {
                known.Last = known.Last with { At = _time.GetTimestamp() };
            }

            return;
        }

        lock (known)
        {
            if (read > known.Last.Read)
            {
                known.Last = new Seen(user, _time.GetTimestamp(), read);
            }
        }
    }

    private SessionInfoDto Dto(SessionInfo session)
    {
        var dto = _sessions.ToSessionInfoDto(session);
        if (dto.TranscodingInfo is { } info)
        {
            dto.TranscodingInfo = SessionsHardwareFilter.Copy(info);
            dto.TranscodingInfo.HardwareAccelerationType = HardwareAccelerationType.none;
        }

        return dto;
    }

    // A user as read, when (null: a connection's own, not read here), and by which read.
    private sealed record Seen(User? User, long? At, int Read);

    private sealed class Known(Seen last)
    {
        public volatile Seen Last = last;

        public int Reading; // 1 while Current's read is under way

        public int Reads; // the reads begun
    }
}
