using System;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// Copies a tracked position into Jellyfin's own watched state for an item that replaced another (a renamed or
/// combined file), so native screens and other apps agree. Only fills in a blank state, never overwrites newer listening.
/// A favourite mark is copied the same way.
/// The user's data is read and saved on the library's live item (live: BookService.LiveItem), read inside the copy's own
/// try: the index's copy would read and save back the user's data as it was when the index was built, losing a favourite
/// or a place set since, and a failed read (Jellyfin's database busy) is the copy's failure, not its caller's.
/// </summary>
public static class WatchSync
{
    /// <summary>Gets or sets how long after a failed save of a favourite it is tried again (tests shorten it).</summary>
    public static TimeSpan FavoriteRetry { get; set; } = TimeSpan.FromSeconds(2);

    public static void Push(IUserManager users, IUserDataManager userData, Func<BaseItem, BaseItem> live, ILogger logger, Guid userId, BaseItem file, TrackedPosition pos) =>
        Update(users, userData, live, logger, userId, file, "place and played mark", ud =>
        {
            if (ud.Played || ud.PlaybackPositionTicks > 0)
            {
                return false;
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
                return false;
            }

            // A time that isn't known (a book Jellyfin marks played without a date) dates nothing: not year 1.
            if (ResumeCalculator.Known(pos.T) is { } heard)
            {
                ud.LastPlayedDate = heard;
            }

            return true;
        });

    /// <summary>
    /// Copies a played mark to an item that replaced a played one (a file converted). Only onto a blank state, as
    /// <see cref="Push"/>: a file with a place in it keeps the place, and one marked already keeps its own mark.
    /// </summary>
    public static void PushPlayed(IUserManager users, IUserDataManager userData, Func<BaseItem, BaseItem> live, ILogger logger, Guid userId, BaseItem file, int playCount, DateTime? lastPlayedUtc) =>
        Update(users, userData, live, logger, userId, file, "played mark", ud =>
        {
            if (ud.Played || ud.PlaybackPositionTicks > 0)
            {
                return false;
            }

            ud.Played = true;
            ud.PlayCount = Math.Max(ud.PlayCount, playCount);
            ud.LastPlayedDate = ResumeCalculator.Known(lastPlayedUtc) ?? ud.LastPlayedDate; // a time not known dates nothing
            return true;
        });

    /// <summary>
    /// Marks an item that replaced a favourite (a book converted, combined or renamed) a favourite too. Saved even when
    /// Jellyfin has it as one already: Jellyfin gives a new item what it kept of a removed one with the same tags without
    /// raising UserDataSaved (ItemPersistenceService.ReattachUserDataAsync, v12.4 line 221), so WatchState hears of it here.
    /// </summary>
    /// <remarks>A favourite is kept nowhere but in Jellyfin, so a failed save (its database busy) is tried again, twice.</remarks>
    public static async Task PushFavoriteAsync(IUserManager users, IUserDataManager userData, Func<BaseItem, BaseItem> live, ILogger logger, Guid userId, BaseItem item, CancellationToken ct)
    {
        for (var tries = 1; !Update(users, userData, live, logger, userId, item, "favourite mark", ud => ud.IsFavorite = true) && tries < 3; tries++)
        {
            await Task.Delay(FavoriteRetry, ct).ConfigureAwait(false);
        }
    }

    // Saves the user's data on the live item when change says it changed it. False when that failed.
    private static bool Update(IUserManager users, IUserDataManager userData, Func<BaseItem, BaseItem> live, ILogger logger, Guid userId, BaseItem item, string what, Func<UserItemData, bool> change)
    {
        try
        {
            item = live(item);
            if (users.GetUserById(userId) is { } user && userData.GetUserData(user, item) is { } ud && change(ud))
            {
                userData.SaveUserData(user, item, ud, UserDataSaveReason.Import, CancellationToken.None);
            }

            return true;
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "DogEar couldn't copy the {What} to {Item}", what, item.Id); // a place or a played mark isn't tried again
            return false;
        }
    }
}
