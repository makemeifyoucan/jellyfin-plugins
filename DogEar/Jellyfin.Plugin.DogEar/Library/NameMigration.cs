using System;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Configuration;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Jellyfin keeps each library's metadata and image fetchers by name, and this plugin's provider was called
/// "Audiobooks" until 1.8.2.0. Shortly after start-up, every library that lists that name lists "DogEar" instead, in
/// the same place and with the same on/off state, so books keep getting their metadata and covers after the rename.
/// </summary>
public sealed class NameMigration : IHostedService
{
    public const string OldName = "Audiobooks";

    private readonly ILibraryManager _library;
    private readonly ILogger<NameMigration> _logger;

    public NameMigration(ILibraryManager library, ILogger<NameMigration> logger)
    {
        _library = library;
        _logger = logger;
    }

    public Task StartAsync(CancellationToken cancellationToken)
    {
        _ = RunLaterAsync(cancellationToken);
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    // Libraries may not be loaded the instant the server starts (as in LibraryIntegration).
    private async Task RunLaterAsync(CancellationToken cancellationToken)
    {
        try
        {
            await Task.Delay(TimeSpan.FromSeconds(15), cancellationToken).ConfigureAwait(false);
            Run();
        }
        catch (OperationCanceledException)
        {
            // server shutting down
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "DogEar: could not rename the old \"Audiobooks\" fetcher in the library settings");
        }
    }

    /// <summary>Renames the fetcher in every library that has it; returns how many libraries changed.</summary>
    /// <param name="save">Stores a library's options (tests pass their own); by default the library's own folder does.</param>
    public int Run(Action<string, LibraryOptions>? save = null)
    {
        save ??= (itemId, options) =>
        {
            if (Guid.TryParse(itemId, out var id) && _library.GetItemById(id) is CollectionFolder folder)
            {
                folder.UpdateLibraryOptions(options);
            }
        };

        var changed = 0;
        foreach (var folder in _library.GetVirtualFolders())
        {
            if (folder.LibraryOptions is { } options && Rename(options, Plugin.PluginName))
            {
                save(folder.ItemId, options);
                changed++;
                _logger.LogInformation("DogEar: library {Library} now lists the DogEar fetcher where it listed Audiobooks", folder.Name);
            }
        }

        return changed;
    }

    /// <summary>Swaps the old name for the new one in every fetcher list; false when there was nothing to change.</summary>
    public static bool Rename(LibraryOptions options, string newName)
    {
        var changed = false;
        foreach (var type in options.TypeOptions ?? Array.Empty<TypeOptions>())
        {
            type.MetadataFetchers = Swap(type.MetadataFetchers, newName, ref changed);
            type.MetadataFetcherOrder = Swap(type.MetadataFetcherOrder, newName, ref changed);
            type.ImageFetchers = Swap(type.ImageFetchers, newName, ref changed);
            type.ImageFetcherOrder = Swap(type.ImageFetcherOrder, newName, ref changed);
        }

        return changed;
    }

    private static string[] Swap(string[]? names, string newName, ref bool changed)
    {
        if (names is null || !names.Any(n => string.Equals(n, OldName, StringComparison.OrdinalIgnoreCase)))
        {
            return names ?? Array.Empty<string>();
        }

        changed = true;
        var hasNew = names.Any(n => string.Equals(n, newName, StringComparison.OrdinalIgnoreCase));
        return names
            .Where(n => !(hasNew && string.Equals(n, OldName, StringComparison.OrdinalIgnoreCase)))
            .Select(n => string.Equals(n, OldName, StringComparison.OrdinalIgnoreCase) ? newName : n)
            .ToArray();
    }
}
