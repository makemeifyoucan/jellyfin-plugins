namespace Jellyfin.Plugin.DogEar.Api;

public sealed class MatchRequest
{
    public string Source { get; set; } = string.Empty;

    public string Id { get; set; } = string.Empty;
}
