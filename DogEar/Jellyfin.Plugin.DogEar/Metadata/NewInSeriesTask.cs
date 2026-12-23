using System;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Model.Tasks;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Once a day: new books in the series people are listening to (see <see cref="NewInSeries"/>). In a copy of the plugin
/// that stands aside (see the remarks on <see cref="Plugin"/>), hidden and off: the other copy's runs.
/// </summary>
public sealed class NewInSeriesTask : IScheduledTask, IConfigurableScheduledTask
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

    public bool IsHidden => Plugin.StandsAside;

    public bool IsEnabled => !Plugin.StandsAside;

    public bool IsLogged => true;

    public IEnumerable<TaskTriggerInfo> GetDefaultTriggers()
    {
        // As AudiobookScanTask's, after it.
        return new[] { new TaskTriggerInfo { Type = TaskTriggerInfoType.DailyTrigger, TimeOfDayTicks = new TimeSpan(19, 40, 0).Ticks } };
    }

    public async Task ExecuteAsync(IProgress<double> progress, CancellationToken cancellationToken)
    {
        // Not on the defaults while the settings can't be read, nor while a data file can't be (Storage.DataHold):
        // tomorrow's run does it.
        if (!Plugin.StandsAside && !Storage.DataHold.LookupsHeld)
        {
            await _newInSeries.CheckAsync(cancellationToken).ConfigureAwait(false);
        }

        progress.Report(100);
    }
}
