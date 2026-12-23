using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Library;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Tasks;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Runs <see cref="BookProcessor"/> over every book: as a scheduled task and (optionally) after full library scans.
/// Books added by real-time monitoring are handled sooner by <see cref="NewBookWatcher"/>. In a copy of the plugin that
/// stands aside (see the remarks on <see cref="Plugin"/>), hidden and off: the other copy's runs.
/// </summary>
public sealed class AudiobookScanTask : IScheduledTask, IConfigurableScheduledTask, ILibraryPostScanTask
{
    private readonly BookIndex _index;
    private readonly BookProcessor _processor;
    private readonly ScanState _state;
    private readonly ILogger<AudiobookScanTask> _logger;

    public AudiobookScanTask(BookIndex index, BookProcessor processor, ScanState state, ILogger<AudiobookScanTask> logger)
    {
        _index = index;
        _processor = processor;
        _state = state;
        _logger = logger;
    }

    public string Name => "DogEar: fetch metadata and chapters";

    public string Key => "AudiobooksScan";

    public string Description => "Matches multi-file audiobooks against Audible, iTunes, Open Library and Google Books (no accounts needed), downloads covers, and reads chapters from .cue and chapters.txt files.";

    public string Category => "Library";

    public bool IsHidden => Plugin.StandsAside;

    public bool IsEnabled => !Plugin.StandsAside;

    public bool IsLogged => true;

    public IEnumerable<TaskTriggerInfo> GetDefaultTriggers()
    {
        // Not an interval: Jellyfin counts it again from each start (12.4's IntervalTrigger.cs:51), so on a server restarted
        // every day a day of it never passes. In the evening, when a server that is off at night is on, and not at a round
        // time: a server restarting at that minute would miss it every day.
        return new[] { new TaskTriggerInfo { Type = TaskTriggerInfoType.DailyTrigger, TimeOfDayTicks = new TimeSpan(19, 10, 0).Ticks } };
    }

    public Task ExecuteAsync(IProgress<double> progress, CancellationToken cancellationToken)
    {
        if (Plugin.StandsAside || Held())
        {
            return Task.CompletedTask;
        }

        _processor.AskFailedAgain();
        return RunAsync(progress, Plugin.Config.OverwriteExistingMetadata, cancellationToken);
    }

    public Task Run(IProgress<double> progress, CancellationToken cancellationToken)
    {
        return Plugin.Config.FetchMetadataAfterScan && !Plugin.StandsAside && !Held() ? RunAsync(progress, false, cancellationToken) : Task.CompletedTask;
    }

    // Not on the defaults while the settings can't be read, nor while a data file can't be (Storage.DataHold): the next
    // scan or scheduled run does it.
    private bool Held()
    {
        if (!Storage.DataHold.LookupsHeld)
        {
            return false;
        }

        _logger.LogWarning("DogEar: the metadata scan is skipped: DogEar can't read its settings or data just now");
        return true;
    }

    private async Task RunAsync(IProgress<double> progress, bool overwrite, CancellationToken ct)
    {
        var began = DateTime.UtcNow;
        _index.Invalidate();
        var books = _index.GetBooks();
        var done = 0;
        var matched = 0;
        foreach (var book in books)
        {
            ct.ThrowIfCancellationRequested();
            try
            {
                if (await _processor.ProcessAsync(book, overwrite, ct).ConfigureAwait(false))
                {
                    matched++;
                }
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _logger.LogWarning(ex, "DogEar: failed to process '{Title}'", book.Title);
            }

            progress.Report(100.0 * ++done / Math.Max(1, books.Count));
        }

        _index.Invalidate();
        if (books.Count > 0)
        {
            // Every book was visited: forget books and files that are gone.
            _state.Prune(books.Select(b => b.Key).ToHashSet(StringComparer.Ordinal), books.SelectMany(b => b.Files).Select(f => f.Id).ToHashSet(), began);
        }

        _logger.LogInformation("DogEar: checked {Count} books, matched {Matched}", books.Count, matched);
    }
}
