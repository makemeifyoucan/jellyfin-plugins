namespace Jellyfin.Plugin.WebClientFixes.Retirement;

/// <summary>Whose check report it is, from claims Jellyfin takes from the sign-in's token: unlike the device's, a request's header can't set them.</summary>
public sealed record Reporter(string? UserId, bool IsAdministrator);
