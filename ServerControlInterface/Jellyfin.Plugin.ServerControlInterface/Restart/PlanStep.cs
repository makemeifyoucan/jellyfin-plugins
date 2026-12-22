namespace Jellyfin.Plugin.ServerControlInterface.Restart;

/// <summary>What a scheduled restart does at one check.</summary>
public enum PlanStep
{
    Wait,
    Warn,
    Restart,

    /// <summary>Its time passed while the server couldn't check: no restart.</summary>
    Missed
}
