using System;
using System.Collections.Generic;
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
/// a word: so Windows-1252 it is, unless the guess gives whole words of another script, or there is much to go by.
/// </summary>
public static partial class SidecarText
{
    // One Latin alphabet is told from the next only by this many different words with letters outside ASCII, and by a
    // detector this sure (Icelandic titles look Central European at 0.63, Polish ones at 0.67).
    private const int ManyWords = 8;
    private const float Sure = 0.65f;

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
        if (guesses.Select(g => g.Encoding.GetString(bytes)).FirstOrDefault(IsInAnotherScript) is { } other)
        {
            return other;
        }

        return guesses.FirstOrDefault() is { Encoding: { CodePage: 1250 or 1254 or 1257 } latin, Confidence: >= Sure }
            && latin.GetString(bytes) is var text && WordsIn(text).Count(w => w.Any(c => c > 127)) >= ManyWords
            ? text
            : Western.GetString(bytes);
    }

    // Whether the text has words in another script than Latin that are words: of that script alone, most of them, where a
    // Western word misread keeps its plain letters beside the odd one ("Zoлle"). One letter may be a Western "À" or "é"; one
    // ideograph is a word.
    private static bool IsInAnotherScript(string text)
    {
        var words = WordsIn(text).Where(w => w.Any(IsOther)).ToList();
        var whole = words.Where(w => w.All(IsOther)).ToList();
        return whole.Count * 2 > words.Count && (whole.Any(w => w.Length > 1) || whole.Count(w => w[0] >= '\u2E80') > 1);
    }

    private static bool IsOther(char letter) => letter >= '\u0370' && letter is not (>= '\u1E00' and <= '\u1EFF'); // the last: Latin, as Vietnamese has

    // The different words of a text.
    private static List<string> WordsIn(string text) => WordRegex().Matches(text).Select(m => m.Value).Distinct().ToList();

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
