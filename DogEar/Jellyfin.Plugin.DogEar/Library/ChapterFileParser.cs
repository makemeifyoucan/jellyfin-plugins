using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text.RegularExpressions;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// A chapter read from a side-car file.
/// </summary>
public sealed record ParsedChapter(long StartTicks, string Title);

/// <summary>
/// Reads chapter markers from <c>.cue</c> sheets and simple <c>chapters.txt</c> files
/// (one "HH:MM:SS(.mmm) Title" per line, the format mp4chaps / Audible exports use).
/// </summary>
public static partial class ChapterFileParser
{
    // Digits that are parsed are [0-9], with a length limit, never \d: .NET's \d takes any Unicode digit, which
    // long.Parse and int.Parse with InvariantCulture refuse, and an unbounded run overflows them. A line that would throw
    // isn't a chapter.

    // INDEX 01 mm:ss:ff  (75 frames per second)
    [GeneratedRegex(@"^\s*INDEX\s+01\s+(?<m>[0-9]{1,6}):(?<s>[0-9]{1,2}):(?<f>[0-9]{1,2})", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex CueIndexRegex();

    [GeneratedRegex(@"^\s*TITLE\s+""?(?<t>.*?)""?\s*$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex CueTitleRegex();

    [GeneratedRegex(@"^\s*TRACK\s+\d+", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex CueTrackRegex();

    [GeneratedRegex(@"^\s*FILE\s+", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex CueFileRegex();

    // 00:00:00.000 Title | 0:00:00 Title | 104:45 Title (minutes past 99 that don't roll over into hours; 1000:00:00, with
    // a part more, isn't a time) | CHAPTER01=00:00:00.000 + CHAPTER01NAME=Title (OGM style)
    [GeneratedRegex(@"^\s*(?:(?:(?<h>[0-9]{1,3}):)?(?<m>[0-9]{1,2}):(?<s>[0-9]{1,2})|(?<m>[0-9]{3,6}):(?<s>[0-9]{1,2})(?!:?[0-9]))(?:[.,](?<ms>[0-9]{1,3}))?\s*[-–—:]?\s*(?<t>.*)$", RegexOptions.CultureInvariant)]
    private static partial Regex TimestampLineRegex();

    [GeneratedRegex(@"^\s*CHAPTER(?<n>[0-9]{1,6})\s*=\s*(?<h>[0-9]{1,3}):(?<m>[0-9]{2}):(?<s>[0-9]{2})(?:[.,](?<ms>[0-9]{1,3}))?\s*$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex OgmTimeRegex();

    [GeneratedRegex(@"^\s*CHAPTER(?<n>[0-9]{1,6})NAME\s*=\s*(?<t>.*)$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex OgmNameRegex();

    /// <summary>
    /// Parses a cue sheet. Only single-FILE sheets are meaningful for one audio file; later FILE blocks are ignored.
    /// </summary>
    public static IReadOnlyList<ParsedChapter> ParseCue(string content)
    {
        var list = new List<ParsedChapter>();
        if (string.IsNullOrWhiteSpace(content))
        {
            return list;
        }

        var files = 0;
        var inTrack = false;
        string? title = null;
        foreach (var raw in content.Split('\n'))
        {
            var line = raw.TrimEnd('\r');
            if (CueFileRegex().IsMatch(line))
            {
                files++;
                if (files > 1)
                {
                    break;
                }

                continue;
            }

            if (CueTrackRegex().IsMatch(line))
            {
                inTrack = true;
                title = null;
                continue;
            }

            if (!inTrack)
            {
                continue;
            }

            var tm = CueTitleRegex().Match(line);
            if (tm.Success)
            {
                title = tm.Groups["t"].Value.Trim();
                continue;
            }

            var im = CueIndexRegex().Match(line);
            if (im.Success)
            {
                var m = long.Parse(im.Groups["m"].Value, CultureInfo.InvariantCulture);
                var s = long.Parse(im.Groups["s"].Value, CultureInfo.InvariantCulture);
                var f = long.Parse(im.Groups["f"].Value, CultureInfo.InvariantCulture);
                var ticks = TimeSpan.FromSeconds((m * 60) + s).Ticks + (f * TimeSpan.TicksPerSecond / 75);
                list.Add(new ParsedChapter(ticks, string.IsNullOrWhiteSpace(title) ? "Chapter " + (list.Count + 1).ToString(CultureInfo.InvariantCulture) : title));
                inTrack = false;
            }
        }

        return Normalise(list);
    }

    /// <summary>
    /// Parses a plain text chapter list.
    /// </summary>
    public static IReadOnlyList<ParsedChapter> ParseText(string content)
    {
        var list = new List<ParsedChapter>();
        if (string.IsNullOrWhiteSpace(content))
        {
            return list;
        }

        var ogmTimes = new SortedDictionary<int, long>();
        var ogmNames = new Dictionary<int, string>();

        foreach (var raw in content.Split('\n'))
        {
            var line = raw.TrimEnd('\r');
            if (line.Trim().Length == 0)
            {
                continue;
            }

            var ot = OgmTimeRegex().Match(line);
            if (ot.Success)
            {
                ogmTimes[int.Parse(ot.Groups["n"].Value, CultureInfo.InvariantCulture)] = ToTicks(ot);
                continue;
            }

            var on = OgmNameRegex().Match(line);
            if (on.Success)
            {
                ogmNames[int.Parse(on.Groups["n"].Value, CultureInfo.InvariantCulture)] = on.Groups["t"].Value.Trim();
                continue;
            }

            var m = TimestampLineRegex().Match(line);
            if (m.Success)
            {
                var t = m.Groups["t"].Value.Trim();
                list.Add(new ParsedChapter(ToTicks(m), t.Length == 0 ? "Chapter " + (list.Count + 1).ToString(CultureInfo.InvariantCulture) : t));
            }
        }

        if (ogmTimes.Count > 0)
        {
            list.Clear();
            foreach (var (n, ticks) in ogmTimes)
            {
                list.Add(new ParsedChapter(ticks, ogmNames.TryGetValue(n, out var name) && name.Length > 0 ? name : "Chapter " + n.ToString(CultureInfo.InvariantCulture)));
            }
        }

        return Normalise(list);
    }

    private static long ToTicks(Match m)
    {
        var h = m.Groups["h"].Success && m.Groups["h"].Value.Length > 0 ? long.Parse(m.Groups["h"].Value, CultureInfo.InvariantCulture) : 0;
        var min = long.Parse(m.Groups["m"].Value, CultureInfo.InvariantCulture);
        var s = long.Parse(m.Groups["s"].Value, CultureInfo.InvariantCulture);
        long ms = 0;
        if (m.Groups["ms"].Success && m.Groups["ms"].Value.Length > 0)
        {
            var msText = m.Groups["ms"].Value.PadRight(3, '0');
            ms = long.Parse(msText, CultureInfo.InvariantCulture);
        }

        return TimeSpan.FromSeconds((h * 3600) + (min * 60) + s).Ticks + (ms * TimeSpan.TicksPerMillisecond);
    }

    private static List<ParsedChapter> Normalise(List<ParsedChapter> list)
    {
        list.Sort((a, b) => a.StartTicks.CompareTo(b.StartTicks));
        var result = new List<ParsedChapter>(list.Count);
        foreach (var c in list)
        {
            if (result.Count > 0 && result[^1].StartTicks == c.StartTicks)
            {
                continue;
            }

            result.Add(c);
        }

        return result;
    }
}
