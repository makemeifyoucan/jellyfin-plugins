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
    // database, up to a minute when it is locked, and Jellyfin sends everyone's Sessions messages from one loop. Until the
    // first read is done, and while reads fail, the one there is serves, at first the connection's own.
    private User? Current(AuthorizationInfo to)
    {
        var known = _known.GetOrAdd(to.UserId, _ => new Known(to.User));
        if (Volatile.Read(ref known.Reading) == 0 && (known.At is not { } at || _time.GetElapsedTime(at) >= ReadAgain) && Interlocked.Exchange(ref known.Reading, 1) == 0)
        {
            _ = Task.Run(() => Read(to.UserId, known));
        }

        return known.User;
    }

    private void Read(Guid userId, Known known)
    {
        try
        {
            known.User = _users.GetUserById(userId);
        }
        catch (Exception ex)
        {
            Failed(ex, "read a user's permissions again");
        }

        known.At = _time.GetTimestamp();
        Volatile.Write(ref known.Reading, 0);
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

    // A user as last read, and when (null: not yet). Reading: 1 while a read is under way, which alone writes the others.
    private sealed class Known(User? user)
    {
        public int Reading;

        public User? User { get; set; } = user;

        public long? At { get; set; }
    }
}
