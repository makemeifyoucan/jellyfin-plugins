namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Cuts text to a length without splitting a character: one past U+FFFF is a surrogate pair, and half of one isn't text
/// (UTF-8 writes it as "�").
/// </summary>
internal static class TextCut
{
    /// <summary>The start of the text, of at most <paramref name="max"/> UTF-16 characters.</summary>
    public static string Chars(string text, int max)
    {
        if (text.Length <= max)
        {
            return text;
        }

        var splits = max > 0 && char.IsSurrogatePair(text, max - 1);
        return text[..(splits ? max - 1 : max)];
    }

    /// <summary>The start of the text, of at most <paramref name="max"/> bytes as UTF-8.</summary>
    public static string Utf8(string text, int max)
    {
        var (chars, bytes) = (0, 0);
        foreach (var rune in text.EnumerateRunes())
        {
            bytes += rune.Utf8SequenceLength;
            if (bytes > max)
            {
                break;
            }

            chars += rune.Utf16SequenceLength;
        }

        return text[..chars];
    }
}
