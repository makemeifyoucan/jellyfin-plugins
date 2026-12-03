using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;

namespace Jellyfin.Plugin.DogEar.Web;

/// <summary>
/// What an edited page needs to go out as Jellyfin's own would: an ETag, the device's If-None-Match checked against it,
/// and the compression the device takes. Pure, for tests (apart from the small cache of compressed copies).
/// </summary>
public static class PageEncoding
{
    // The edited pages compressed, by coding and ETag: index.html and config.json are the same for every device, so each
    // copy is compressed once. A few pages' worth at most: a new page (a plugin update, a Jellyfin update) pushes out the
    // oldest copy.
    private const int CachedCopies = 8;
    private static readonly object CacheLock = new();
    private static readonly Dictionary<string, byte[]> Cache = new(StringComparer.Ordinal);
    private static readonly Queue<string> CacheOrder = new();

    /// <summary>The edited page's ETag: strong, from its bytes, so it changes exactly when the page does.</summary>
    public static string EntityTag(byte[] page) => "\"dogear-" + Convert.ToHexStringLower(SHA256.HashData(page), 0, 8) + "\"";

    /// <summary>
    /// Whether an If-None-Match header names the ETag: "*", or a list of tags compared weakly (a W/ prefix doesn't
    /// count), as RFC 9110 has it for GET. Anything else matches nothing, so the page goes out in full.
    /// </summary>
    public static bool NoneMatchHas(string ifNoneMatch, string etag)
    {
        var rest = ifNoneMatch.AsSpan();
        while (true)
        {
            rest = rest.TrimStart(" \t,");
            if (rest.IsEmpty)
            {
                return false;
            }

            if (rest[0] == '*')
            {
                return true;
            }

            if (rest.StartsWith("W/", StringComparison.Ordinal))
            {
                rest = rest[2..];
            }

            var close = rest.Length > 1 && rest[0] == '"' ? rest[1..].IndexOf('"') : -1;
            if (close < 0)
            {
                return false;
            }

            if (rest[..(close + 2)].SequenceEqual(etag))
            {
                return true;
            }

            rest = rest[(close + 2)..];
        }
    }

    /// <summary>
    /// The coding to send the page in, from the device's Accept-Encoding: "br" or "gzip", whichever it rates higher (br
    /// on a tie), or null for none: neither taken (no header, or q=0), or identity rated above both. "*" stands for gzip,
    /// which every device decodes; br counts only by name.
    /// </summary>
    public static string? ContentCoding(string acceptEncoding)
    {
        double br = 0, gzip = -1, star = 0, identity = -1;
        foreach (var part in acceptEncoding.Split(','))
        {
            var bits = part.Split(';');
            var q = 1.0;
            for (var i = 1; i < bits.Length; i++)
            {
                var param = bits[i].Replace(" ", string.Empty, StringComparison.Ordinal);
                if (param.StartsWith("q=", StringComparison.OrdinalIgnoreCase)
                    && double.TryParse(param.AsSpan(2), NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var value))
                {
                    q = value;
                }
            }

            switch (bits[0].Trim().ToLowerInvariant())
            {
                case "br": br = q; break;
                case "gzip" or "x-gzip": gzip = q; break;
                case "*": star = q; break;
                case "identity": identity = q; break;
            }
        }

        gzip = gzip < 0 ? star : gzip;
        var best = Math.Max(br, gzip);
        if (best <= 0 || identity > best)
        {
            return null;
        }

        return br >= gzip ? "br" : "gzip";
    }

    /// <summary>The page in a coding ("br" or "gzip"), compressed once per page (kept by its ETag) however many devices load it.</summary>
    public static byte[] Encoded(byte[] page, string etag, string coding)
    {
        var key = coding + " " + etag;
        lock (CacheLock)
        {
            if (Cache.TryGetValue(key, out var cached))
            {
                return cached;
            }
        }

        // Outside the lock: two devices at once at worst compress the same small page twice. Smallest size: a few
        // milliseconds once, for a page every device then loads on every start.
        using var output = new MemoryStream();
        using (Stream compressing = coding == "br"
            ? new BrotliStream(output, CompressionLevel.SmallestSize, true)
            : new GZipStream(output, CompressionLevel.SmallestSize, true))
        {
            compressing.Write(page, 0, page.Length);
        }

        var bytes = output.ToArray();
        lock (CacheLock)
        {
            if (Cache.TryGetValue(key, out var cached))
            {
                return cached;
            }

            if (Cache.Count >= CachedCopies)
            {
                Cache.Remove(CacheOrder.Dequeue());
            }

            Cache[key] = bytes;
            CacheOrder.Enqueue(key);
        }

        return bytes;
    }
}
