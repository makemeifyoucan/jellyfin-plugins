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

    // Per user, the ids of everything they marked a favourite: a query at the first look, then kept by the event and by
    // RenameTracker's read at each change in the library (ReadFavorites).
    private readonly ConcurrentDictionary<Guid, HashSet<Guid>> _favorites = new();

    // Loads of favourites and the saves seen meanwhile take turns: per user, each load under way notes the changes saved
    // during it, and lays them over its set as it stores it (the query runs outside the lock). After a failed query no
    // load is tried, for anyone, until FavoritesRetry has passed: the query is of Jellyfin's library, not one user's.
    private readonly object _loadLock = new();
    private readonly Dictionary<Guid, List<List<(Guid Item, bool On)>>> _noting = new(); // under _loadLock
    private DateTime _favoritesFailed = DateTime.MinValue; // under _loadLock

    /// <summary>Gets or sets how long after a failed read of favourites none is tried (tests shorten it).</summary>
    public static TimeSpan FavoritesRetry { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>Test hook: runs after a load's query has returned, before its set is stored.</summary>
    internal static Action<Guid>? AfterFavoritesQuery { get; set; }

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

    /// <summary>
    /// Whether the user marked the item (a book's file or folder) a favourite, in Jellyfin or in the plugin. False, with no
    /// set kept, while the favourites can't be read: they are read again at a later look, once FavoritesRetry has passed.
    /// </summary>
    public bool IsFavorite(User user, Guid itemId)
    {
        if (Favorites(user) is not { } known)
        {
            return false;
        }

        lock (known)
        {
            return known.Contains(itemId);
        }
    }

    /// <summary>
    /// Reads the user's favourites, and adds those read to the ones known: Jellyfin gives an item that returns to the
    /// library its favourite back without raising UserDataSaved. One known stays though the read leaves it out: its item
    /// is gone (a book renamed, which RenameTracker asks for).
    /// </summary>
    public void ReadFavorites(User user) => _ = LoadFavorites(user);

    /// <summary>Raised with the user, the item and whether it is a favourite, at each save of the user's data for a book's file or folder.</summary>
    public event Action<Guid, Guid, bool>? FavoriteSaved;

    public void Dispose() => _userData.UserDataSaved -= OnSaved;

    private HashSet<Guid>? Favorites(User user) => _favorites.TryGetValue(user.Id, out var set) ? set : LoadFavorites(user);

    // Today's empty set kept on a failed query hid every favourite until a restart (dogear-favorites-cache-failure).
    private HashSet<Guid>? LoadFavorites(User user)
    {
        var notes = new List<(Guid Item, bool On)>();
        lock (_loadLock)
        {
            if (DateTime.UtcNow - _favoritesFailed < FavoritesRetry)
            {
                return null; // one warning per spell, not one per book of a list
            }

            if (!_noting.TryGetValue(user.Id, out var loads))
            {
                _noting[user.Id] = loads = new();
            }

            loads.Add(notes);
        }

        HashSet<Guid>? loaded = null;
        try
        {
            loaded = _library.GetItemIds(new InternalItemsQuery(user)
            {
                IsFavorite = true,
                Recursive = true,
                IncludeItemTypes = new[] { BaseItemKind.AudioBook, BaseItemKind.Folder }
            }).ToHashSet();
            AfterFavoritesQuery?.Invoke(user.Id);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "DogEar couldn't read the favourites of {User}: books show as not favourites, and they are read again in {Seconds} seconds", user.Username, FavoritesRetry.TotalSeconds);
        }

        lock (_loadLock)
        {
            var loads = _noting[user.Id];
            loads.Remove(notes);
            if (loads.Count == 0)
            {
                _noting.Remove(user.Id);
            }

            if (loaded is null)
            {
                _favoritesFailed = DateTime.UtcNow; // the changes noted go with the failed load
                return null;
            }

            foreach (var (item, on) in notes)
            {
                Mark(loaded, item, on);
            }

            var known = _favorites.GetOrAdd(user.Id, loaded);
            if (known != loaded)
            {
                lock (known)
                {
                    known.UnionWith(loaded);
                }
            }

            return known;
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

        if (e.Item is AudioBook || e.Item is Folder)
        {
            lock (_loadLock)
            {
                if (_noting.TryGetValue(e.UserId, out var loads))
                {
                    loads.ForEach(notes => notes.Add((e.Item.Id, ud.IsFavorite)));
                }

                if (_favorites.TryGetValue(e.UserId, out var set))
                {
                    lock (set)
                    {
                        Mark(set, e.Item.Id, ud.IsFavorite);
                    }
                }
            }

            FavoriteSaved?.Invoke(e.UserId, e.Item.Id, ud.IsFavorite);
        }
    }

    private static void Mark(HashSet<Guid> favorites, Guid item, bool on)
    {
        if (on)
        {
            favorites.Add(item);
        }
        else
        {
            favorites.Remove(item);
        }
    }

    public readonly record struct Entry(long PositionTicks, bool Played, DateTime? LastPlayedUtc);
}
