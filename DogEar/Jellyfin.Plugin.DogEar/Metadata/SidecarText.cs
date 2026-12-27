using System;
using System.IO;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.RegularExpressions;
using UtfUnknown;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// The text of a chapter side-car. Most are UTF-8 (or say what they are with a byte order mark), but older rippers and
/// Windows editors write the code page of their language, and say nothing of it. The detector Jellyfin reads playlists with
/// (PlaylistItemsProvider.cs v12.4 line 165) guesses that one, but takes Western titles for others when they are few, or repeat
/// a word: so Windows-1252 it is, unless the bytes speak against it. The rule was chosen by measuring it on random lists in 28
/// languages (dogear-bug-metadata-review-low): no Western one may be lost by it, and each other language's are read as often
/// as that allows.
/// </summary>
public static partial class SidecarText
{
    // Without such bytes, one Latin alphabet is told from the next only by this many different words with letters outside
    // ASCII, and by a detector this sure.
    private const int ManyWords = 8;
    private const float Sure = 0.7f;

    private static readonly Encoding Western = CodePage(1252);

    public static string Decode(byte[] bytes)
    {
        try
        {
            return AsUtf8(bytes, new UTF8Encoding(false, throwOnInvalidBytes: true));
        }
        catch (DecoderFallbackException)
        {
            // Not UTF-8, or a damaged one: then most of its letters outside ASCII still read.
            var text = AsUtf8(bytes);
            var broken = text.Count(c => c == '\uFFFD');
            return text.Count(c => c > 127) > 2 * broken ? text : FromCodePage(bytes);
        }
    }

    /// <summary>The text as 0.11.0.0 and earlier read every side-car: what isn't UTF-8 becomes U+FFFD.</summary>
    public static string AsUtf8(byte[] bytes) => AsUtf8(bytes, Encoding.UTF8);

    // Or as its byte order mark says.
    private static string AsUtf8(byte[] bytes, Encoding utf8)
    {
        using var reader = new StreamReader(new MemoryStream(bytes), utf8);
        return reader.ReadToEnd();
    }

    private static string FromCodePage(byte[] bytes)
    {
        var guesses = Guesses(bytes);
        var (inPairs, inRow, undefined) = Look(bytes);
        var first = guesses.FirstOrDefault();

        // Another script: its letters stand side by side, where Western ones stand among plain letters.
        if (inPairs && (inRow || undefined || IsEastAsian(first))
            && guesses.Select(g => g.Encoding.GetString(bytes)).FirstOrDefault(HasOtherScript) is { } other)
        {
            return other;
        }

        // Another Latin alphabet: Central European, Turkish or Baltic.
        var latin = guesses.FirstOrDefault(g => g.Encoding.CodePage is 1250 or 1254 or 1257);
        if (latin.Encoding is not null)
        {
            var text = latin.Encoding.GetString(bytes);
            if (undefined || (latin == first
                && (PolishRegex().IsMatch(Western.GetString(bytes)) || (latin.Confidence >= Sure && (inRow || AccentedWords(text) >= ManyWords)))))
            {
                return text;
            }
        }

        return Western.GetString(bytes);
    }

    // What speaks against Windows-1252: most bytes outside ASCII stand side by side; three letters among them do, as in hardly
    // any Western word; one is a byte it leaves undefined.
    private static (bool InPairs, bool InRow, bool Undefined) Look(byte[] bytes)
    {
        var (all, paired, row, inRow, undefined) = (0, 0, 0, false, false);
        for (var i = 0; i < bytes.Length; i++)
        {
            if (bytes[i] < 0x80)
            {
                row = 0;
                continue;
            }

            // Not one in a title pasted in as UTF-8: the end of "Á", or of a curly quote.
            var before = i > 0 ? bytes[i - 1] : 0;
            undefined |= (bytes[i] is 0x81 or 0x8D or 0x8F or 0x90 or 0x9D) && before is not (0x80 or (>= 0xC2 and <= 0xDF));
            all++;
            paired += before >= 0x80 || (i + 1 < bytes.Length && bytes[i + 1] >= 0x80) ? 1 : 0;
            row += IsPunctuation(bytes[i]) ? 0 : 1;
            inRow |= row >= 3;
        }

        return (paired >= all * 0.6, inRow, undefined);
    }

    // The quotes, dashes, ellipsis and the like, and "¡", "§", "°" and "·".
    private static bool IsPunctuation(byte b) => b is 0x82 or 0x84 or 0x85 or 0x8B or (>= 0x91 and <= 0x97) or 0x99 or 0x9B or 0xA0 or 0xA1 or 0xA7 or 0xAB or 0xB0 or 0xB7 or 0xBB;

    private static bool HasOtherScript(string text) => text.Any(c => c >= '\u0370' && char.IsLetter(c));

    // Shift-JIS, GBK, Korean, Big5, EUC-CN, EUC-KR and GB18030, for a text that keeps to the form; EUC-JP (51932), of which
    // the detector is never sure in numbered titles.
    private static bool IsEastAsian((Encoding Encoding, float Confidence) guess) =>
        guess is { Encoding.CodePage: 51932 } or { Encoding.CodePage: 932 or 936 or 949 or 950 or 51936 or 51949 or 54936, Confidence: >= 0.9f };

    // How many different words have letters outside ASCII.
    private static int AccentedWords(string text) => WordRegex().Matches(text).Select(m => m.Value).Where(w => w.Any(c => c > 127)).Distinct().Count();

    // The Polish "ł" and "ą" in Windows-1252: "¹" and "³" right after a small letter, or before one.
    [GeneratedRegex(@"\p{Ll}[¹³]|[¹³]\p{Ll}", RegexOptions.CultureInvariant)]
    private static partial Regex PolishRegex();

    [GeneratedRegex(@"\p{L}[\p{L}\p{M}]*", RegexOptions.CultureInvariant)]
    private static partial Regex WordRegex();

    // The detector's guesses, the surest first; none when a Jellyfin comes without it.
    private static (Encoding Encoding, float Confidence)[] Guesses(byte[] bytes)
    {
        try
        {
            return Detect(bytes);
        }
        catch (Exception ex) when (ex is FileNotFoundException or FileLoadException or TypeLoadException or MissingMemberException)
        {
            return [];
        }
    }

    // On its own, so that a missing detector is found out as this is called, inside the try.
    [MethodImpl(MethodImplOptions.NoInlining)]
    private static (Encoding Encoding, float Confidence)[] Detect(byte[] bytes) =>
        (CharsetDetector.DetectFromBytes(bytes).Details ?? []).Where(d => d.Encoding is not null).OrderByDescending(d => d.Confidence)
            .Select(d => (Windows(d.Encoding), d.Confidence)).ToArray();

    // The other alphabets of ISO, as the Windows code pages that extend them: with the quotes and dashes.
    private static Encoding Windows(Encoding found) => found.CodePage switch
    {
        28592 => CodePage(1250),
        28595 => CodePage(1251),
        28597 => CodePage(1253),
        28598 => CodePage(1255),
        28599 => CodePage(1254),
        28603 => CodePage(1257),
        _ => found
    };

    private static Encoding CodePage(int windows) => CodePagesEncodingProvider.Instance.GetEncoding(windows)!; // .NET has all of 1250 to 1258
}
