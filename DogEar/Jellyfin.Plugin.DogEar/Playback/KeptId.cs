using System;
using System.Diagnostics.CodeAnalysis;
using System.Runtime.InteropServices;
using System.Security.Cryptography;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// A play session id, or the name of an entry in a play queue, as DogEar keeps it from one request to a later one. Both
/// are the client's own text, which Jellyfin passes on at whatever length it came: up to a whole body, 30 MB of it. Kept
/// so, one signed-in client's reports filled the server's memory (dogear-bug-play-session-id-any-length, seen live).
/// </summary>
public static class KeptId
{
    /// <summary>The longest kept as it came: Jellyfin's own ids are 32 characters (MediaInfoHelper.cs v12.4 line 132), a GUID's text 36, the DogEar player's some 25.</summary>
    public const int Longest = 64;

    /// <summary>
    /// The id as kept, to compare with others kept: itself, or for one longer than any app is known to send, its hash,
    /// so that two that differ anywhere still do. The hash's own text is longer than Longest, so no id kept as it came
    /// is the same. Asked before a lock is taken, as a very long id takes a while to hash.
    /// </summary>
    [return: NotNullIfNotNull(nameof(id))]
    public static string? Of(string? id) =>
        id is null || id.Length <= Longest ? id : "sha256-" + Convert.ToHexStringLower(SHA256.HashData(MemoryMarshal.AsBytes(id.AsSpan())));
}
