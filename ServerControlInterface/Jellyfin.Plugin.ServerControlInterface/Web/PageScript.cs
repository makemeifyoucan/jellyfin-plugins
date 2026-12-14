using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text;
using Microsoft.Net.Http.Headers;

namespace Jellyfin.Plugin.ServerControlInterface.Web;

/// <summary>
/// sci.js as devices get it: read from the plugin's resources once, at the first request, stripped of its comments and
/// indentation (<see cref="StripComments"/>, a third of its size) and compressed once, Brotli and gzip at their smallest.
/// Every device then gets the fewest bytes (the size budget is on the Brotli ones), and nothing is compressed per request:
/// Jellyfin's response compression leaves a response that has a Content-Encoding alone.
/// </summary>
public static class PageScript
{
    private static readonly Lazy<Prepared?> Script = new(Prepare);

    /// <summary>The script's bytes, or null when the plugin's resources lack it.</summary>
    public static Prepared? Get() => Script.Value;

    /// <summary>
    /// The script without the lines whose first non-blank characters are //, the /* ... */ block it opens with (when
    /// nothing but white space and comments follows its */ on that line), blank lines and the spaces around each line.
    /// Every other line break stays, so automatic semicolons fall as written. Safe only where no string, template or other
    /// comment spans lines, as in sci.js: the tests check that the result has the source's tokens with the same line
    /// breaks between them, and that it is what strip() in tools/check-served.js makes of it. Pure.
    /// </summary>
    public static string StripComments(string script)
    {
        var lines = script.Split('\n');
        return string.Join('\n', lines.Skip(HeaderLines(lines)).Select(l => l.Trim()).Where(l => l.Length > 0 && !l.StartsWith("//", StringComparison.Ordinal)));
    }

    // How many lines the opening /* ... */ block takes: none when the script doesn't open with one, when it never closes,
    // or when anything but white space and comments follows its */ on that line (a line ending with */ may hold code
    // between the block's own and a second comment). The block's */ is the first after its /*, so "/*/" doesn't close it.
    private static int HeaderLines(string[] lines)
    {
        if (!lines[0].TrimStart().StartsWith("/*", StringComparison.Ordinal))
        {
            return 0;
        }

        for (int i = 0, from = lines[0].IndexOf("/*", StringComparison.Ordinal) + 2; i < lines.Length; i++, from = 0)
        {
            var close = lines[i].IndexOf("*/", from, StringComparison.Ordinal);
            if (close >= 0)
            {
                return OnlyComments(lines[i][(close + 2)..]) ? i + 1 : 0;
            }
        }

        return 0;
    }

    // Whether the rest of a line is only white space and comments: /* */ ones that close on it, and a // one at its end.
    // JavaScript also ends a // comment at a \r, U+2028 or U+2029, which the split at \n leaves inside the line: what
    // follows one is taken for code, even a comment, and keeps the header: a cost, never a change, since a kept header
    // over lines fails the build's check-served (one at the line's end, as in a Windows line end, is only white space).
    private static bool OnlyComments(string rest)
    {
        while (true)
        {
            rest = rest.TrimStart();
            if (rest.Length == 0)
            {
                return true;
            }

            if (rest.StartsWith("//", StringComparison.Ordinal))
            {
                return rest.TrimEnd().IndexOfAny(['\r', '\u2028', '\u2029']) < 0;
            }

            var close = rest.StartsWith("/*", StringComparison.Ordinal) ? rest.IndexOf("*/", 2, StringComparison.Ordinal) : -1;
            if (close < 0)
            {
                return false;
            }

            rest = rest[(close + 2)..];
        }
    }

    private static Prepared? Prepare()
    {
        using var stream = typeof(PageScript).Assembly.GetManifestResourceStream(typeof(Plugin).Namespace + ".Web.sci.js");
        if (stream is null)
        {
            return null;
        }

        using var reader = new StreamReader(stream, Encoding.UTF8);
        var plain = Encoding.UTF8.GetBytes(StripComments(reader.ReadToEnd()));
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
