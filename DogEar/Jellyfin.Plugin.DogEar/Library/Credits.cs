using System;
using System.Collections.Generic;
using System.Text.RegularExpressions;
using Jellyfin.Plugin.DogEar.Api;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Finds opening and end credits chapters by name. Only the run of matching chapters at the very start and the very
/// end of a book counts, so a "Credits" chapter in the middle of a story is never skipped. While credits are skipped
/// (<see cref="Configuration.PluginConfiguration.SkipCredits"/>), a book starts after its opening credits and ends where
/// its end credits start.
/// </summary>
public static class Credits
{
    /// <summary>Matches "Credits", "Opening Credits", "End Credits", "Closing credits", "01 - Opening Credits" and similar.</summary>
    public const string DefaultPattern = @"^\W*(?:\d+\W*)?(?:(?:opening|closing|end|ending|beginning|start)\s+)?credits?\W*$";

    private static readonly Regex Default = new(DefaultPattern, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    // One object, swapped whole: requests read it while a changed setting replaces it, and a pair of fields could be read
    // with one's text and the other's pattern.
    private static volatile Compiled _cache = new(DefaultPattern, Default);

    public static Regex Pattern
    {
        get
        {
            var source = Plugin.Config.CreditsPattern;
            if (string.IsNullOrWhiteSpace(source))
            {
                source = DefaultPattern;
            }

            var cached = _cache;
            if (cached.Source == source)
            {
                return cached.Regex;
            }

            Regex regex;
            try
            {
                regex = new Regex(source, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(50));
            }
            catch (ArgumentException)
            {
                regex = Default;
            }

            _cache = new Compiled(source, regex);
            return regex;
        }
    }

    public static bool IsCreditsName(string? name)
    {
        if (string.IsNullOrWhiteSpace(name))
        {
            return false;
        }

        try
        {
            return Pattern.IsMatch(name);
        }
        catch (RegexMatchTimeoutException)
        {
            return false;
        }
    }

    /// <summary>Sets <see cref="ChapterDto.IsCredits"/> on the leading and trailing credits chapters.</summary>
    public static void Mark(List<ChapterDto> chapters)
    {
        if (chapters.Count < 2)
        {
            return;
        }

        var lead = 0;
        while (lead < chapters.Count && IsCreditsName(chapters[lead].Title))
        {
            lead++;
        }

        if (lead == chapters.Count)
        {
            return; // every chapter matched: the names say nothing useful
        }

        var tail = chapters.Count - 1;
        while (tail >= lead && IsCreditsName(chapters[tail].Title))
        {
            tail--;
        }

        for (var i = 0; i < chapters.Count; i++)
        {
            chapters[i].IsCredits = i < lead || i > tail;
        }
    }

    /// <summary>The first chapter after the opening credits, or null when there are none.</summary>
    public static ChapterDto? FirstStoryChapter(IReadOnlyList<ChapterDto> chapters)
    {
        if (chapters.Count == 0 || !chapters[0].IsCredits)
        {
            return null;
        }

        foreach (var c in chapters)
        {
            if (!c.IsCredits)
            {
                return c;
            }
        }

        return null;
    }

    /// <summary>The first chapter of the end credits, or null when there are none.</summary>
    public static ChapterDto? FirstEndCredits(IReadOnlyList<ChapterDto> chapters)
    {
        ChapterDto? first = null;
        for (var i = chapters.Count - 1; i > 0 && chapters[i].IsCredits; i--)
        {
            first = chapters[i];
        }

        return first;
    }

    private sealed record Compiled(string Source, Regex Regex);
}
