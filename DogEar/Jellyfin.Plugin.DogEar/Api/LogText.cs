using System.Globalization;

namespace Jellyfin.Plugin.DogEar.Api;

/// <summary>
/// Text a device sent, made fit for one entry of Jellyfin's log: control characters (line breaks included, and NEL,
/// U+0085), Unicode's line and paragraph separators (U+2028, U+2029, which some viewers break lines at) and its format
/// characters (the bidi controls, which can show the rest of a line reversed, and other invisible ones) become spaces, so
/// it can't start lines that look like the server's own or hide what it says, and the length is capped.
/// </summary>
public static class LogText
{
    public static string? Clean(string? text, int max)
    {
        if (text is null)
        {
            return null;
        }

        var s = text.Length > max ? text[..max] : text;
        return string.Create(s.Length, s, static (span, source) =>
        {
            for (var i = 0; i < source.Length; i++)
            {
                span[i] = char.IsControl(source[i]) || source[i] is '\u2028' or '\u2029' || char.GetUnicodeCategory(source[i]) == UnicodeCategory.Format ? ' ' : source[i];
            }
        });
    }
}
