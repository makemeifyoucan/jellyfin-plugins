using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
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
    private readonly Timer _timer;

    public NewBookWatcher(ILibraryManager library, BookIndex index, BookProcessor processor, ILogger<NewBookWatcher> logger)
    {
        _library = library;
        _index = index;
        _processor = processor;
        _logger = logger;
        _timer = new Timer(_ => _ = FlushLoggedAsync(), null, Timeout.Infinite, Timeout.Infinite);
    }

    public Task StartAsync(CancellationToken cancellationToken)
    {
        if (Plugin.StandsAside)
        {
            return Task.CompletedTask; // another copy of the plugin runs (see the remarks on Plugin): it processes new books
        }

        _library.ItemAdded += OnItemAdded;
        Storage.DataHold.Ended += QuietAgain;
        if (Plugin.Instance is { } plugin)
        {
            plugin.ConfigurationChanged += OnConfigurationChanged; // an admin's save that ends broken settings
        }

        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        _library.ItemAdded -= OnItemAdded;
        Storage.DataHold.Ended -= QuietAgain;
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
            return 0;
        }

        var ids = _pending.Keys.Where(id => _pending.TryRemove(id, out _)).ToList(); // each claimed by one flush only

        if (ids.Count == 0)
        {
            return 0;
        }

        _index.Invalidate();
        var found = new List<Book>();
        var missed = new List<Guid>();
        var unsure = new List<Guid>(); // ids not found that may be books the index doesn't hold yet
        foreach (var id in ids)
        {
            try
            {
                if (_index.FindListed(id) is { } book)
                {
                    found.Add(book);
                }
                else
                {
                    missed.Add(id);
                }
            }
            catch (LibrariesUnreadableException)
            {
                unsure.Add(id);
            }
        }

        if (!_index.IsCurrent)
        {
            // The rebuild failed (Jellyfin's library list can't be read, say). FindListed refuses a miss in an index never
            // built, so an id looked up before a first build that works partway through the loop waits too, though the
            // index is current by then.
            unsure.AddRange(missed);
        }

        // Each waits for the next flush rather than being dropped.
        foreach (var id in unsure)
        {
            _pending[id] = 0;
        }

        if (unsure.Count > 0)
        {
            QuietAgain();
        }

        var books = found.DistinctBy(b => b.Id).ToList();
        var processed = new List<string>();
        foreach (var book in books)
        {
            try
            {
                await _processor.ProcessAsync(book, false, CancellationToken.None).ConfigureAwait(false);
                processed.Add(book.Title);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "DogEar: could not process new book '{Title}'", book.Title);
            }
        }

        if (processed.Count > 0)
        {
            _index.Invalidate();
            _logger.LogInformation("DogEar: processed {Count} new or moved book(s): {Titles}", processed.Count, string.Join(", ", processed));
        }

        return processed.Count;
    }

    // The timer's flush, which nothing waits for: its failure is logged here.
    private async Task FlushLoggedAsync()
    {
        try
        {
            await FlushAsync().ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "DogEar: could not process the new books");
        }
    }

    // The hold's end, or settings saved or read again: books queued meanwhile (a flush held back keeps them) are
    // processed a quiet period from now, so none is missed whenever the hold ends, and none is processed before its files
    // have settled.
    private void OnConfigurationChanged(object? sender, MediaBrowser.Model.Plugins.BasePluginConfiguration e) => QuietAgain();

    private void QuietAgain()
    {
        if (!_pending.IsEmpty)
        {
            _timer.Change(QuietPeriod, Timeout.InfiniteTimeSpan);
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
