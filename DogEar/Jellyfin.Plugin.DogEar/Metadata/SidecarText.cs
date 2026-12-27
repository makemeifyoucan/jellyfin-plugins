using System;
using System.IO;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Text;
using UtfUnknown;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// The text of a chapter side-car. Most are UTF-8 (or say what they are with a byte order mark), but older rippers and
/// Windows editors write the code page of their language, and say nothing of it. That one is guessed by the detector
/// Jellyfin reads playlists with (PlaylistItemsProvider.cs v12.4 line 165).
/// </summary>
public static class SidecarText
{
    // Below this many letters outside ASCII, the detector takes Western titles for Central European or Turkish ones (one
    // title in Italian: 5 of 12 right).
    private const int FewLetters = 8;

    // The curly quotes, dashes, ellipsis and the like of Windows-1252: they stand in the same places in the other Windows
    // code pages, and say nothing of the language.
    private static readonly byte[] Punctuation = [0x82, 0x84, 0x85, 0x91, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x99, 0xA0, 0xAB, 0xBB];

    private static readonly Encoding Western = CodePage(1252);

    public static string Read(string path) => Decode(File.ReadAllBytes(path));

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
            var text = Encoding.UTF8.GetString(bytes);
            var broken = text.Count(c => c == '\uFFFD');
            return text.Count(c => c > 127) > 2 * broken ? text : FromCodePage(bytes);
        }
    }

    private static string FromCodePage(byte[] bytes)
    {
        var western = Western.GetString(bytes);
        var letters = bytes.Count(b => b > 127 && !Punctuation.Contains(b));
        if (letters == 0 || Guess(bytes) is not { } guess)
        {
            return western;
        }

        // Few letters tell one script from another, but not one Latin alphabet from the next: there the commonest is taken.
        var guessed = guess.GetString(bytes);
        return letters < FewLetters && guessed.All(c => c < '\u0250' || !char.IsLetter(c)) ? western : guessed;
    }

    // The detector's guess; null when it has none it is half sure of, or a Jellyfin comes without it.
    private static Encoding? Guess(byte[] bytes)
    {
        try
        {
            return Detect(bytes);
        }
        catch (Exception ex) when (ex is FileNotFoundException or FileLoadException or TypeLoadException or MissingMemberException)
        {
            return null;
        }
    }

    // On its own, so that a missing detector is found out as this is called, inside the try.
    [MethodImpl(MethodImplOptions.NoInlining)]
    private static Encoding? Detect(byte[] bytes)
    {
        if (CharsetDetector.DetectFromBytes(bytes).Detected is not { Encoding: { } found, Confidence: >= 0.5f })
        {
            return null;
        }

        // The ISO alphabets, as the Windows code pages that extend them: with the quotes and dashes.
        return found.CodePage switch
        {
            28591 or 28605 => Western,
            28592 => CodePage(1250),
            28595 => CodePage(1251),
            28597 => CodePage(1253),
            28598 => CodePage(1255),
            28599 => CodePage(1254),
            28603 => CodePage(1257),
            _ => found
        };
    }

    private static Encoding CodePage(int windows) => CodePagesEncodingProvider.Instance.GetEncoding(windows)!; // .NET has all of 1250 to 1258
}
