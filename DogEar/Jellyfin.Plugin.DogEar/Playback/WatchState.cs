using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using Jellyfin.Data.Enums;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;
using User = Jellyfin.Database.Implementations.Entities.User;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// Jellyfin's own user data for audiobooks, kept current: the watched state of files and which books are favourites.
/// Jellyfin 12 attaches user data to the item objects a query returns; the book index keeps those objects between
/// rebuilds, so their copy goes stale as soon as anything is marked played, listened to or favourited. This listens to
/// <see cref="IUserDataManager.UserDataSaved"/> and keeps the latest state per user and item.
/// </summary>
public sealed class WatchState : IDisposable
{
    private readonly IUserDataManager _userData;
    private readonly ILibraryManager _library;
    private readonly ProgressStore _store;
    private readonly Library.BookIndex _index;
    private readonly ILogger<WatchState> _logger;
    private readonly ConcurrentDictionary<(Guid User, Guid Item), Entry> _latest = new();

    // Per user, the ids of everything they marked a favourite: one query the first time, then kept by the event.
    private readonly ConcurrentDictionary<Guid, HashSet<Guid>> _favorites = new();

    public WatchState(IUserDataManager userData, ILibraryManager library, ProgressStore store, Library.BookIndex index, ILogger<WatchState> logger)
    {
        _userData = userData;
        _library = library;
        _store = store;
        _index = index;
        _logger = logger;
        _userData.UserDataSaved += OnSaved;
    }

    /// <summary>The watched state of a file; the item's own copy for anything not saved since the server started.</summary>
    public Entry Get(User user, BaseItem item)
    {
        if (_latest.TryGetValue((user.Id, item.Id), out var e))
        {
            return e;
        }

        var ud = _userData.GetUserData(user, item);
        return ud is null ? default : new Entry(ud.PlaybackPositionTicks, ud.Played, ud.LastPlayedDate);
    }

    /// <summary>Whether the user marked the item (a book's file or folder) a favourite, in Jellyfin or in the plugin.</summary>
    public bool IsFavorite(User user, Guid itemId)
    {
        var set = _favorites.GetOrAdd(user.Id, _ => LoadFavorites(user));
        lock (set)
        {
            return set.Contains(itemId);
        }
    }

    public void Dispose() => _userData.UserDataSaved -= OnSaved;

    private HashSet<Guid> LoadFavorites(User user)
    {
        try
        {
            return _library.GetItemIds(new InternalItemsQuery(user)
            {
                IsFavorite = true,
                Recursive = true,
                IncludeItemTypes = new[] { BaseItemKind.AudioBook, BaseItemKind.Folder }
            }).ToHashSet();
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "Could not read favourites of {User}", user.Id);
            return new HashSet<Guid>();
        }
    }

    private void OnSaved(object? sender, UserDataSaveEventArgs e)
    {
        // A copy of the plugin that stands aside (see the remarks on Plugin) keeps nothing: a Mark played would change its
        // copy of the progress, which it would then save over the running copy's.
        if (e.UserData is not { } ud || Plugin.StandsAside)
        {
            return;
        }

        if (e.Item is AudioBook)
        {
            _latest[(e.UserId, e.Item.Id)] = new Entry(ud.PlaybackPositionTicks, ud.Played, ud.LastPlayedDate);

            // "Mark played" or "unplayed" (Jellyfin's pages, any app, or the plugin's own buttons, which already did
            // the same): the listener's word, so the plugin's record follows. Jellyfin's other saves don't touch it.
            if (e.SaveReason == UserDataSaveReason.TogglePlayed)
            {
                if (ud.Played)
                {
                    _store.Set(e.UserId, e.Item.Id, e.Item.RunTimeTicks ?? 0, true, _index.KeyOf(e.Item.Id));
                }
                else
                {
                    _store.Remove(e.UserId, new[] { e.Item.Id });
                }
            }
        }

        if ((e.Item is AudioBook || e.Item is Folder) && _favorites.TryGetValue(e.UserId, out var set))
        {
            lock (set)
            {
                if (ud.IsFavorite)
                {
                    set.Add(e.Item.Id);
                }
                else
                {
                    set.Remove(e.Item.Id);
                }
            }
        }
    }

    public readonly record struct Entry(long PositionTicks, bool Played, DateTime? LastPlayedUtc);
}
