using System;
using System.Threading;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// Copies a tracked position into Jellyfin's own watched state for an item that replaced another (a renamed or
/// combined file), so native screens and other apps agree. Only fills in a blank state, never overwrites newer listening.
/// The item given is the library's live one (BookService.LiveItem): the index's copy would read and save back the user's
/// data as it was when the index was built, losing a favourite or a place set since.
/// </summary>
public static class WatchSync
{
    public static void Push(IUserManager users, IUserDataManager userData, ILogger logger, Guid userId, BaseItem file, TrackedPosition pos)
    {
        try
        {
            var user = users.GetUserById(userId);
            var ud = user is null ? null : userData.GetUserData(user, file);
            if (user is null || ud is null || ud.Played || ud.PlaybackPositionTicks > 0)
            {
                return;
            }

            if (pos.F)
            {
                ud.Played = true;
                ud.PlaybackPositionTicks = 0;
            }
            else if (pos.P > 0)
            {
                ud.PlaybackPositionTicks = pos.P;
            }
            else
            {
                return;
            }

            // A time that isn't known (a book Jellyfin marks played without a date) dates nothing: not year 1.
            if (ResumeCalculator.Known(pos.T) is { } heard)
            {
                ud.LastPlayedDate = heard;
            }

            userData.SaveUserData(user, file, ud, UserDataSaveReason.Import, CancellationToken.None);
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "DogEar couldn't copy the place and played mark to {Item}", file.Id); // once only: not tried again
        }
    }

    /// <summary>
    /// Copies a played mark to an item that replaced a played one (a file converted). Only onto a blank state, as
    /// <see cref="Push"/>: a file with a place in it keeps the place, and one marked already keeps its own mark.
    /// </summary>
    public static void PushPlayed(IUserManager users, IUserDataManager userData, ILogger logger, Guid userId, BaseItem file, int playCount, DateTime? lastPlayedUtc)
    {
        try
        {
            var user = users.GetUserById(userId);
            var ud = user is null ? null : userData.GetUserData(user, file);
            if (user is null || ud is null || ud.Played || ud.PlaybackPositionTicks > 0)
            {
                return;
            }

            ud.Played = true;
            ud.PlayCount = Math.Max(ud.PlayCount, playCount);
            ud.LastPlayedDate = ResumeCalculator.Known(lastPlayedUtc) ?? ud.LastPlayedDate; // a time not known dates nothing
            userData.SaveUserData(user, file, ud, UserDataSaveReason.Import, CancellationToken.None);
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "DogEar couldn't copy the played mark to {Item}", file.Id); // once only: not tried again
        }
    }
}
