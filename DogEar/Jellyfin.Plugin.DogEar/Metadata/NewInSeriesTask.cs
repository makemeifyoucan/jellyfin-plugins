using System;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Model.Tasks;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>Once a day: new books in the series people are listening to (see <see cref="NewInSeries"/>).</summary>
public sealed class NewInSeriesTask : IScheduledTask
{
    private readonly NewInSeries _newInSeries;

    public NewInSeriesTask(NewInSeries newInSeries)
    {
        _newInSeries = newInSeries;
    }

    public string Name => "DogEar: look for new books in series";

    public string Key => "DogEarNewInSeries";

    public string Description => "Checks Audible for new books in the series your users are listening to, for the home screen's \"New in Your Series\" row. One listing per series a day.";

    public string Category => "Library";

    public IEnumerable<TaskTriggerInfo> GetDefaultTriggers()
    {
        return new[] { new TaskTriggerInfo { Type = TaskTriggerInfoType.IntervalTrigger, IntervalTicks = TimeSpan.FromDays(1).Ticks } };
    }

    public async Task ExecuteAsync(IProgress<double> progress, CancellationToken cancellationToken)
    {
        await _newInSeries.CheckAsync(cancellationToken).ConfigureAwait(false);
        progress.Report(100);
    }
}
