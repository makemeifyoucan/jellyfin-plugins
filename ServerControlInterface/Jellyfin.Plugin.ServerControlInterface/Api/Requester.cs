using System.Security.Claims;

namespace Jellyfin.Plugin.ServerControlInterface.Api;

/// <summary>Who asked for a request, as the plugin's controllers record it.</summary>
internal static class Requester
{
    /// <summary>
    /// The name of who asked, or null for an API key: Jellyfin names its requests ""
    /// (Jellyfin.Api/Auth/CustomAuthenticationHandler.cs:62, User?.Username ?? string.Empty).
    /// </summary>
    public static string? NameOf(ClaimsPrincipal user) => user.Identity?.Name is { Length: > 0 } name ? name : null;
}
