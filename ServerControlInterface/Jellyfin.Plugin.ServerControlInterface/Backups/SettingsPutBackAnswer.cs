namespace Jellyfin.Plugin.ServerControlInterface.Backups;

/// <summary>What came of asking to have settings put back.</summary>
public enum SettingsPutBackAnswer
{
    /// <summary>It waits for the next stop.</summary>
    Waits,

    /// <summary>There is no such copy, or it can't be read.</summary>
    NoCopy,

    /// <summary>Nothing was asked for, or something the copy doesn't have or that can't be put back.</summary>
    Refused,

    /// <summary>Something else waits already.</summary>
    AnotherWaits,

    /// <summary>The request couldn't be saved.</summary>
    NotSaved
}
