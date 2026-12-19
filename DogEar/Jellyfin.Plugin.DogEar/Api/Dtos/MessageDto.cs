namespace Jellyfin.Plugin.DogEar.Api;

/// <summary>Why a request was refused, as text the pages show (audiobooks.js reads a body's Message).</summary>
public sealed class MessageDto
{
    public string Message { get; set; } = string.Empty;
}
