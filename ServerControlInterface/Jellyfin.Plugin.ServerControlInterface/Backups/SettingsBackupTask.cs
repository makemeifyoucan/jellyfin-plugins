using System;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Model.Tasks;

namespace Jellyfin.Plugin.ServerControlInterface.Backups;

/// <summary>
/// Once a day: copies the settings (<see cref="SettingsBackupService"/>). A copy that can't be made fails the task, which
/// Server health then reports. In a copy of the plugin that stands aside (see the remarks on <see cref="Plugin"/>), hidden
/// and off: the other copy's runs.
/// </summary>
public sealed class SettingsBackupTask : IScheduledTask, IConfigurableScheduledTask
{
    private readonly SettingsBackupService _backups;

    public SettingsBackupTask(SettingsBackupService backups)
    {
        _backups = backups;
    }

    public string Name => "Copy the server's settings";

    public string Key => "ServerControlSettingsBackup";

    public string Description => "Copies Jellyfin's, your libraries' and your plugins' settings when they changed since the last copy. The copies are on the dashboard's Settings backups page.";

    public string Category => "Maintenance";

    public bool IsHidden => Plugin.StandsAside;

    public bool IsEnabled => !Plugin.StandsAside;

    public bool IsLogged => true;

    public IEnumerable<TaskTriggerInfo> GetDefaultTriggers()
    {
        // Not an interval: Jellyfin counts it again from each start (12.4's IntervalTrigger.cs:51), so on a server restarted
        // every night a day of it never passes.
        return new[] { new TaskTriggerInfo { Type = TaskTriggerInfoType.DailyTrigger, TimeOfDayTicks = TimeSpan.FromHours(4).Ticks } };
    }

    public async Task ExecuteAsync(IProgress<double> progress, CancellationToken cancellationToken)
    {
        await _backups.MakeAsync(SettingsBackupManifest.Daily, null, null, cancellationToken).ConfigureAwait(false);
        progress.Report(100);
    }
}
