using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using Jellyfin.Data;
using Jellyfin.Data.Enums;
using Jellyfin.Database.Implementations.Enums;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Querying;
using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Keeps the audiobook libraries out of Jellyfin's own Recently Added rows, for every user. Jellyfin's own way, each user's
/// "exclude from latest" list, leaves a library out of its Continue Listening too, in every app (ItemsController.cs v12.4
/// lines 953-962), and it has no list for the one alone. So nothing is put in the lists users have (earlier versions did:
/// <see cref="LibraryIntegration"/>): this stands in front of Jellyfin's <see cref="IUserViewManager"/>, whose GetLatestItems
/// answers those rows and nothing else (UserLibraryController.cs v12.4 line 560), and has that one query leave the libraries
/// out by the same list. Every other call goes on to Jellyfin's as it came: a proxy, made as the server runs, has every
/// member a later Jellyfin gives the interface.
/// </summary>
public class LatestRows : DispatchProxy
{
    private IUserViewManager _jellyfins = null!; // ! : set by Before, the only place one is made
    private Lazy<BookIndex> _index = null!; // ! : as above

    /// <summary>
    /// Puts this in front of the server's <see cref="IUserViewManager"/>. Plugins register their services after Jellyfin has
    /// registered its own (ApplicationHost.cs v12.4 lines 490-492); without one there, nothing is done.
    /// </summary>
    public static void AddTo(IServiceCollection services)
    {
        ArgumentNullException.ThrowIfNull(services);
        if (services.LastOrDefault(s => s.ServiceType == typeof(IUserViewManager) && !s.IsKeyedService) is { } jellyfins)
        {
            // The index is asked for at the first use: it needs Jellyfin's library manager, which needs this one.
            services[services.IndexOf(jellyfins)] = new ServiceDescriptor(
                typeof(IUserViewManager),
                provider => Before(Made(provider, jellyfins), new Lazy<BookIndex>(provider.GetRequiredService<BookIndex>)),
                jellyfins.Lifetime);
        }
    }

    protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
    {
        ArgumentNullException.ThrowIfNull(targetMethod);
        object? Jellyfins() => targetMethod.Invoke(_jellyfins, BindingFlags.DoNotWrapExceptions, null, args, null);

        if (targetMethod.Name != nameof(IUserViewManager.GetLatestItems) || args is not [LatestItemsQuery query, ..] || LeftOut(query) is not { Length: > 0 } books)
        {
            return Jellyfins();
        }

        // jellyfin-web and most apps ask library by library, and leave out a row with nothing in it.
        if (books.Contains(query.ParentId))
        {
            return new List<Tuple<BaseItem, List<BaseItem>>>();
        }

        if (query.User is not { } user)
        {
            return Jellyfins();
        }

        // For every library together Jellyfin leaves out those on the user's list, and it takes a library it no longer has for
        // that too: one renamed while a home page was open (UserViewManager.cs v12.4 lines 272-309). For another library it
        // doesn't read the list. The user is this request's own copy, read from the database for it (UserManager.cs lines 124-135), and never saved. It
        // gets its list back all the same, for a caller that keeps one.
        var own = user.GetPreferenceValues<Guid>(PreferenceKind.LatestItemExcludes);
        user.SetPreference(PreferenceKind.LatestItemExcludes, own.Union(books).ToArray());
        try
        {
            return Jellyfins();
        }
        finally
        {
            user.SetPreference(PreferenceKind.LatestItemExcludes, own);
        }
    }

    // The libraries to leave out of an answer: none with the setting off, in a copy of the plugin that stands aside, while the
    // settings or the library list can't be read, and for an app that asks for audiobooks or ebooks by name and nothing else.
    private Guid[] LeftOut(LatestItemsQuery query) =>
        !Plugin.StandsAside && Plugin.Instance is { SettingsUnread: false, Configuration.HideNativeRecentlyAdded: true }
            && !(query.IncludeItemTypes is { Length: > 0 } kinds && kinds.All(k => k is BaseItemKind.AudioBook or BaseItemKind.Book))
            && _index.Value.TryGetLibraries(out var libraries)
            ? libraries.Select(l => l.Id).ToArray()
            : Array.Empty<Guid>();

    private static IUserViewManager Before(IUserViewManager jellyfins, Lazy<BookIndex> index)
    {
        var made = Create<IUserViewManager, LatestRows>();
        var rows = (LatestRows)(object)made;
        (rows._jellyfins, rows._index) = (jellyfins, index);
        return made;
    }

    // The service as its registration has it made.
    private static IUserViewManager Made(IServiceProvider provider, ServiceDescriptor service) =>
        (IUserViewManager)(service.ImplementationInstance ?? service.ImplementationFactory?.Invoke(provider)
            ?? ActivatorUtilities.CreateInstance(provider, service.ImplementationType!)); // ! : a registration has one of the three
}
