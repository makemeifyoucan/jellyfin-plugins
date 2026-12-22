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
/// The user's data is read and saved on the library's live item (live: BookService.LiveItem), read inside the copy's own
/// try: the index's copy would read and save back the user's data as it was when the index was built, losing a favourite
/// or a place set since, and a failed read (Jellyfin's database busy) is the copy's failure, not its caller's.
/// </summary>
public static class WatchSync
{
    public static void Push(IUserManager users, IUserDataManager userData, Func<BaseItem, BaseItem> live, ILogger logger, Guid userId, BaseItem file, TrackedPosition pos)
    {
        try
        {
            file = live(file);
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
    public static void PushPlayed(IUserManager users, IUserDataManager userData, Func<BaseItem, BaseItem> live, ILogger logger, Guid userId, BaseItem file, int playCount, DateTime? lastPlayedUtc)
    {
        try
        {
            file = live(file);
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

    /// <summary>
    /// Marks an item that replaced a favourite (a book converted, combined or renamed) a favourite too. Saved even when
    /// Jellyfin has it as one already: Jellyfin gives a new item what it kept of a removed one with the same tags without
    /// raising UserDataSaved (ItemPersistenceService.ReattachUserDataAsync, v12.4 line 221), so WatchState hears of it here.
    /// </summary>
    public static void PushFavorite(IUserManager users, IUserDataManager userData, Func<BaseItem, BaseItem> live, ILogger logger, Guid userId, BaseItem item)
    {
        try
        {
            item = live(item);
            var user = users.GetUserById(userId);
            var ud = user is null ? null : userData.GetUserData(user, item);
            if (user is null || ud is null)
            {
                return;
            }

            ud.IsFavorite = true;
            userData.SaveUserData(user, item, ud, UserDataSaveReason.Import, CancellationToken.None);
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "DogEar couldn't keep {Item} a favourite", item.Id); // once only: not tried again
        }
    }
}
