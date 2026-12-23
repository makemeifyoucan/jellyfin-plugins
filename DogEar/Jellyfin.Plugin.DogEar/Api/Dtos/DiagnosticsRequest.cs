namespace Jellyfin.Plugin.DogEar.Api;

public sealed class DiagnosticsRequest
{
    public string? Reason { get; set; }

    public string? UserAgent { get; set; }

    public string[]? Events { get; set; }
}
