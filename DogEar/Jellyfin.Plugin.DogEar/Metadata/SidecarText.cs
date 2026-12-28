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
                && ((latin.Encoding.CodePage == 1250 && (PolishRegex().IsMatch(Western.GetString(bytes)) || (inRow && !bytes.Any(IsIcelandic))))
                    || (latin.Confidence >= Sure && (inRow || AccentedWords(text) >= ManyWords)))))
            {
                return text;
            }
        }

        return Western.GetString(bytes);
    }

    // What speaks against Windows-1252: most bytes outside ASCII stand side by side; three letters among them do, as in hardly
    // any Western word; one is a byte it leaves undefined. A title pasted in as UTF-8 says nothing.
    private static (bool InPairs, bool InRow, bool Undefined) Look(byte[] bytes)
    {
        var (all, paired, row, inRow, undefined) = (0, 0, 0, false, false);
        for (var i = 0; i < bytes.Length; i++)
        {
            var pasted = PastedLength(bytes.AsSpan(i));
            if (bytes[i] < 0x80 || pasted > 0)
            {
                row = 0;
                i += Math.Max(0, pasted - 1);
                continue;
            }

            undefined |= bytes[i] is 0x81 or 0x8D or 0x8F or 0x90 or 0x9D;
            all++;
            paired += (i > 0 && bytes[i - 1] >= 0x80) || (i + 1 < bytes.Length && bytes[i + 1] >= 0x80) ? 1 : 0;
            // One repeated counts once: "Åååh", "½½½".
            row += IsPunctuation(bytes[i]) || (i > 0 && bytes[i - 1] == bytes[i]) ? 0 : 1;
            inRow |= row >= 3;
        }

        return (paired >= all * 0.6, inRow, undefined);
    }

    // The bytes of a Western letter ("é") or a curly quote, dash or ellipsis in UTF-8, at the start of these; 0: none.
    private static int PastedLength(ReadOnlySpan<byte> bytes) => bytes switch
    {
        [0xC3, >= 0x80 and <= 0xBF, ..] => 2,
        [0xE2, 0x80, >= 0x80 and <= 0xBF, ..] => 3,
        _ => 0
    };

    // "Ð", "Þ", "ð" and "þ", which stand for no letter of Polish, Czech, Slovak or Hungarian in Windows-1250.
    private static bool IsIcelandic(byte b) => b is 0xD0 or 0xDE or 0xF0 or 0xFE;

    // The quotes, dashes, ellipsis and the like, and "¡", "¿", "§", "°" and "·".
    private static bool IsPunctuation(byte b) => b is 0x82 or 0x84 or 0x85 or 0x8B or (>= 0x91 and <= 0x97) or 0x99 or 0x9B or 0xA0 or 0xA1 or 0xA7 or 0xAB or 0xB0 or 0xB7 or 0xBB or 0xBF;

    private static bool HasOtherScript(string text) => text.Any(c => c >= '\u0370' && char.IsLetter(c));

    // Shift-JIS, GBK, Korean, Big5, EUC-CN, EUC-KR and GB18030, for a text that keeps to the form; EUC-JP (51932), of which
    // the detector is never sure in numbered titles.
    private static bool IsEastAsian((Encoding Encoding, float Confidence) guess) =>
        guess is { Encoding.CodePage: 51932 } or { Encoding.CodePage: 932 or 936 or 949 or 950 or 51936 or 51949 or 54936, Confidence: >= 0.9f };

    // How many different words have letters outside ASCII.
    private static int AccentedWords(string text) => WordRegex().Matches(text).Select(m => m.Value).Where(w => w.Any(c => c > 127)).Distinct().Count();

    // The Polish "ł" and "ą" in Windows-1252: "¹" and "³" before a small letter, or after one in two words ("250 m³" is one).
    [GeneratedRegex(@"[¹³]\p{Ll}|\p{Ll}[¹³].*\p{Ll}[¹³]", RegexOptions.Singleline | RegexOptions.CultureInvariant)]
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
