using System;
using System.Collections.Concurrent;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Library;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Book = Jellyfin.Plugin.DogEar.Library.Book;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// With Jellyfin's "Real-time monitoring" on, adding or renaming files only refreshes the affected folder, and the
/// post-scan tasks never run. This picks up audiobook files Jellyfin adds and, once things have been quiet for a
/// while (copies of big books take time), fetches metadata and chapters for just those books.
/// </summary>
public sealed class NewBookWatcher : IHostedService, IDisposable
{
    /// <summary>Wait this long after the last added file before processing.</summary>
    public static TimeSpan QuietPeriod { get; set; } = TimeSpan.FromSeconds(90);

    private readonly ILibraryManager _library;
    private readonly BookIndex _index;
    private readonly BookProcessor _processor;
    private readonly ILogger<NewBookWatcher> _logger;
    private readonly ConcurrentDictionary<Guid, byte> _pending = new();
    private volatile bool _heldBack; // a flush found books queued while held: the hold's end or a settings change runs them
    private readonly Timer _timer;

    public NewBookWatcher(ILibraryManager library, BookIndex index, BookProcessor processor, ILogger<NewBookWatcher> logger)
    {
        _library = library;
        _index = index;
        _processor = processor;
        _logger = logger;
        _timer = new Timer(_ => _ = FlushAsync(), null, Timeout.Infinite, Timeout.Infinite);
    }

    public Task StartAsync(CancellationToken cancellationToken)
    {
        if (Plugin.StandsAside)
        {
            return Task.CompletedTask; // another copy of the plugin runs (see the remarks on Plugin): it processes new books
        }

        _library.ItemAdded += OnItemAdded;
        Storage.DataHold.Ended += OnHoldEnded;
        if (Plugin.Instance is { } plugin)
        {
            plugin.ConfigurationChanged += OnConfigurationChanged; // an admin's save that ends broken settings
        }

        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        _library.ItemAdded -= OnItemAdded;
        Storage.DataHold.Ended -= OnHoldEnded;
        if (Plugin.Instance is { } plugin)
        {
            plugin.ConfigurationChanged -= OnConfigurationChanged;
        }

        _timer.Change(Timeout.Infinite, Timeout.Infinite);
        return Task.CompletedTask;
    }

    public void Dispose() => _timer.Dispose();

    /// <summary>
    /// Processes whatever is pending now (also used by tests). Not while the settings or a data file can't be read
    /// (Storage.DataHold): the queue is kept, and the hold's end processes it.
    /// </summary>
    public async Task<int> FlushAsync()
    {
        if (Storage.DataHold.LookupsHeld)
        {
            _heldBack = !_pending.IsEmpty;
            return 0;
        }

        _heldBack = false;
        var ids = _pending.Keys.Where(id => _pending.TryRemove(id, out _)).ToList(); // each claimed by one flush only

        if (ids.Count == 0)
        {
            return 0;
        }

        _index.Invalidate();
        var books = ids.Select(_index.FindByAnyId).OfType<Book>().DistinctBy(b => b.Id).ToList();
        var processed = 0;
        foreach (var book in books)
        {
            try
            {
                await _processor.ProcessAsync(book, false, CancellationToken.None).ConfigureAwait(false);
                processed++;
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "DogEar: could not process new book '{Title}'", book.Title);
            }
        }

        if (processed > 0)
        {
            _index.Invalidate();
            _logger.LogInformation("DogEar: processed {Count} new or moved book(s): {Titles}", processed, string.Join(", ", books.Select(b => b.Title)));
        }

        return processed;
    }

    // The hold's end, or settings saved or read again: books a flush held back while DogEar couldn't read its settings or
    // data are processed now. Others wait for their quiet period (their files may still be copying).
    private void OnHoldEnded() => FlushHeldBack();

    private void OnConfigurationChanged(object? sender, MediaBrowser.Model.Plugins.BasePluginConfiguration e) => FlushHeldBack();

    private void FlushHeldBack()
    {
        if (_heldBack)
        {
            _ = FlushAsync();
        }
    }

    private void OnItemAdded(object? sender, ItemChangeEventArgs e)
    {
        if (e.Item is not AudioBook item || !_index.IsManagedPath(item.Path))
        {
            return;
        }

        _pending[item.Id] = 0;
        _timer.Change(QuietPeriod, Timeout.InfiniteTimeSpan); // restart the quiet period
    }
}
