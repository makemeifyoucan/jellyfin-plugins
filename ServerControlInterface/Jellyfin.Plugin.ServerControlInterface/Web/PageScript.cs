using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Http;
using Microsoft.Net.Http.Headers;

namespace Jellyfin.Plugin.ServerControlInterface.Web;

/// <summary>
/// sci.js as devices get it: read from the plugin's resources once, at the first request, as the build left it (stripped
/// of its comments and indentation by tools/strip.js, as every script a plugin embeds: a third of its size), and compressed
/// once, Brotli and gzip at their smallest.
/// Every device then gets the fewest bytes (the size budget is on the Brotli ones), and nothing is compressed per request:
/// Jellyfin's response compression leaves a response that has a Content-Encoding alone.
/// </summary>
public static class PageScript
{
    private static readonly Lazy<Prepared?> Script = new(Prepare);

    /// <summary>The script's bytes, or null when the plugin's resources lack it.</summary>
    public static Prepared? Get() => Script.Value;

    /// <summary>
    /// Answers a request for the script, in the coding the device takes. Asked for with this version's ?v=, a copy never
    /// changes and is kept. Without it (a page opened while Jellyfin starts), or with another version's (a page from just
    /// before an update), it isn't: a device would have this script under that version's address for a year.
    /// </summary>
    public static async Task SendAsync(HttpContext context)
    {
        var response = context.Response;
        if (Get() is not { } script)
        {
            response.StatusCode = StatusCodes.Status404NotFound;
            return;
        }

        var (body, encoding) = script.For(context.Request.Headers.AcceptEncoding);
        response.Headers.CacheControl = context.Request.Query["v"] == ScriptInjectionStartupFilter.Version ? "public, max-age=31536000, immutable" : "no-cache";
        response.Headers.Vary = "Accept-Encoding";
        if (encoding is not null)
        {
            response.Headers.ContentEncoding = encoding;
        }

        response.ContentType = "application/javascript; charset=utf-8";
        response.ContentLength = body.Length;
        try
        {
            await response.Body.WriteAsync(body, context.RequestAborted).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested)
        {
            // The device has gone. Jellyfin would log it as an error (12.4's ExceptionMiddleware.cs:77).
        }
    }

    private static Prepared? Prepare()
    {
        using var stream = typeof(PageScript).Assembly.GetManifestResourceStream(typeof(Plugin).Namespace + ".Web.sci.js");
        if (stream is null)
        {
            return null;
        }

        var plain = new byte[stream.Length];
        stream.ReadExactly(plain);
        return new Prepared(
            plain,
            Compressed(plain, s => new GZipStream(s, CompressionLevel.SmallestSize, true)),
            Compressed(plain, s => new BrotliStream(s, CompressionLevel.SmallestSize, true)));
    }

    private static byte[] Compressed(byte[] data, Func<Stream, Stream> compressor)
    {
        using var output = new MemoryStream();
        using (var z = compressor(output))
        {
            z.Write(data);
        }

        return output.ToArray();
    }

    /// <summary>The stripped script, plain, gzipped and in Brotli.</summary>
    public sealed record Prepared(byte[] Plain, byte[] Gzip, byte[] Brotli)
    {
        /// <summary>
        /// The bytes for a request's Accept-Encoding, with their Content-Encoding (null for plain): Brotli where the
        /// device names br, else gzip where it names gzip or "*" (an old client that says "*" may not decode Brotli),
        /// else plain; a coding given q=0 is refused, and a header that doesn't parse gets plain. Pure.
        /// </summary>
        public (byte[] Body, string? Encoding) For(IList<string> acceptEncoding)
        {
            if (!StringWithQualityHeaderValue.TryParseList(acceptEncoding, out var codings))
            {
                return (Plain, null);
            }

            // The one the device prefers (RFC 9110 12.5.3), Brotli on a tie.
            var br = Quality(codings, "br", false);
            var gzip = Quality(codings, "gzip", true);
            return br > 0 && br >= gzip ? (Brotli, "br") : gzip > 0 ? (Gzip, "gzip") : (Plain, null);
        }

        // The coding's q as the device lists it by name, else (star) its "*"'s; 0 when it isn't there.
        private static double Quality(IList<StringWithQualityHeaderValue> codings, string coding, bool star)
        {
            var listed = codings.FirstOrDefault(c => c.Value.Equals(coding, StringComparison.OrdinalIgnoreCase))
                ?? (star ? codings.FirstOrDefault(c => c.Value.Equals("*", StringComparison.Ordinal)) : null);
            return listed is null ? 0 : listed.Quality ?? 1;
        }
    }
}
