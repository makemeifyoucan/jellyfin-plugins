using System;
using System.IO;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Text;
using UtfUnknown;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// The text of a chapter side-car. Most are UTF-8 (or say what they are with a byte order mark), but older rippers and
/// Windows editors write the code page of their language, and say nothing of it. The detector Jellyfin reads playlists with
/// (PlaylistItemsProvider.cs v12.4 line 165) guesses that one, but takes Western titles for Eastern ones when they are few,
/// or repeat a word: so Windows-1252 it is, unless the bytes themselves say otherwise.
/// </summary>
public static class SidecarText
{
    // One Latin alphabet is told from the next only by this many different words with letters outside ASCII, and by a
    // detector this sure (Icelandic titles look Central European at 0.63).
    private const int ManyWords = 8;
    private const float Sure = 0.7f;

    // The curly quotes, dashes, ellipsis and the like of Windows-1252: they stand in the same places in the other Windows
    // code pages, and say nothing of the language.
    private static readonly byte[] Punctuation = [0x82, 0x84, 0x85, 0x91, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x99, 0xA0, 0xAB, 0xBB];

    private static readonly Encoding Western = CodePage(1252);

    public static string Decode(byte[] bytes)
    {
        try
        {
            using var reader = new StreamReader(new MemoryStream(bytes), new UTF8Encoding(false, throwOnInvalidBytes: true));
            return reader.ReadToEnd();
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
    public static string AsUtf8(byte[] bytes)
    {
        using var reader = new StreamReader(new MemoryStream(bytes), Encoding.UTF8);
        return reader.ReadToEnd();
    }

    private static string FromCodePage(byte[] bytes)
    {
        var western = Western.GetString(bytes);
        var guesses = Guesses(bytes);
        if (NotWestern(bytes))
        {
            // The likeliest that says so too: the detector can put Windows-1252 first, or a Mac or DOS code page.
            return guesses.Select(g => (g.Encoding, Text: g.Encoding.GetString(bytes)))
                .FirstOrDefault(g => IsCentralOrTurkish(g.Encoding) || g.Text.Any(c => c >= '\u0370' && char.IsLetter(c))).Text ?? western;
        }

        return guesses.FirstOrDefault() is { Encoding: { } first, Confidence: >= Sure } && IsCentralOrTurkish(first) && AccentedWords(western) >= ManyWords
            ? first.GetString(bytes)
            : western;
    }

    private static bool IsCentralOrTurkish(Encoding encoding) => encoding.CodePage is 1250 or 1254;

    // Whether the bytes can't be Western titles: one that Windows-1252 leaves undefined, or three letters outside ASCII with
    // no plain one between, as every word of another alphabet has and hardly one in a Western language.
    private static bool NotWestern(byte[] bytes)
    {
        var letters = 0;
        foreach (var b in bytes)
        {
            letters = b < 0x80 ? 0 : Punctuation.Contains(b) ? letters : letters + 1;
            if (letters == 3 || b is 0x81 or 0x8D or 0x8F or 0x90 or 0x9D)
            {
                return true;
            }
        }

        return false;
    }

    private static int AccentedWords(string text) =>
        text.Split([' ', '"', '\'', '’', '-', '\r', '\n']).Where(w => w.Any(c => c > 127 && char.IsLetter(c))).Distinct().Count();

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

    // The ISO alphabets, as the Windows code pages that extend them: with the quotes and dashes.
    private static Encoding Windows(Encoding found) => found.CodePage switch
    {
        28591 or 28605 => Western,
        28592 => CodePage(1250),
        28595 => CodePage(1251),
        28597 => CodePage(1253),
        28598 => CodePage(1255),
        28599 => CodePage(1254),
        _ => found
    };

    private static Encoding CodePage(int windows) => CodePagesEncodingProvider.Instance.GetEncoding(windows)!; // .NET has all of 1250 to 1258
}
