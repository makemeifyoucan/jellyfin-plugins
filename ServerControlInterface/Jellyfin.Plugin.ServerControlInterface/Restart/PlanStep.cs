namespace Jellyfin.Plugin.ServerControlInterface.Restart;

/// <summary>What a scheduled restart does at one check.</summary>
public enum PlanStep
{
    Wait,
    Warn,
    Restart
}
