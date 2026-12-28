using System;
using System.Diagnostics.CodeAnalysis;
using System.Runtime.InteropServices;
using System.Security.Cryptography;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// A play session id or a device's id as the plugin keeps it from one request to a later one. Both are the client's own
/// text, which Jellyfin passes on at whatever length it came: up to a whole body, 30 MB of it, or for a device's id all
/// the headers of a request, 32 KB. Kept so, a signed-in client's requests could fill the server's memory.
/// </summary>
public static class KeptId
{
    /// <summary>
    /// The longest kept as it came: Jellyfin's own ids are 32 characters (MediaInfoHelper.cs 12.4, 132), a GUID's text 36.
    /// A browser's device id is longer, as jellyfin-web makes it of the user agent (apphost.js 12.4, 125-135).
    /// </summary>
    public const int Longest = 64;

    /// <summary>
    /// The id as kept, to compare with others kept: itself, or for a longer one its hash, so that two that differ
    /// anywhere still do. The hash's own text is longer than Longest, so no id kept as it came is the same. Asked before
    /// a lock is taken, as a very long id takes a while to hash.
    /// </summary>
    [return: NotNullIfNotNull(nameof(id))]
    public static string? Of(string? id) =>
        id is null || id.Length <= Longest ? id : "sha256-" + Convert.ToHexStringLower(SHA256.HashData(MemoryMarshal.AsBytes(id.AsSpan())));
}
