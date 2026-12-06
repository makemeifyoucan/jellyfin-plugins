using System;

namespace Jellyfin.Plugin.DogEar.Api;

/// <summary>
/// Text a device sent, made fit for one entry of Jellyfin's log: control characters (line breaks included) become
/// spaces, so it can't start lines that look like the server's own, and the length is capped.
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
                span[i] = char.IsControl(source[i]) ? ' ' : source[i];
            }
        });
    }
}
