using System;
using System.Buffers;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Fuzzy title/author comparison used to pick the right search result automatically.
/// </summary>
public static partial class TextMatch
{
    private static readonly HashSet<string> StopWords = new(StringComparer.Ordinal) { "the", "a", "an", "of", "and", "unabridged", "abridged", "novel", "audiobook", "edition" };

    // What marks the start of a subtitle in a title as written: "Dune: Book One", "Dune (Book One)", "Dune – Book One".
    private static readonly SearchValues<char> SubtitleMarks = SearchValues.Create(":([\u2013\u2014");

    // Words a subtitle is made of ("Book One", "A Novel", "Volume 2"): a title followed only by these is the same book.
    private static readonly HashSet<string> SubtitleWords = new(StringComparer.Ordinal)
    {
        "a", "an", "the", "novel", "book", "bk", "volume", "vol", "part", "series", "saga", "trilogy", "edition", "unabridged", "abridged",
        "audiobook", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "first", "second", "third"
    };

    [GeneratedRegex(@"[\(\[].*?[\)\]]", RegexOptions.CultureInvariant)]
    private static partial Regex BracketRegex();

    [GeneratedRegex(@"<[^>]+>", RegexOptions.CultureInvariant)]
    private static partial Regex TagRegex();

    [GeneratedRegex(@"\s{2,}", RegexOptions.CultureInvariant)]
    private static partial Regex SpaceRegex();

    /// <summary>
    /// Lower-cases, strips accents, brackets and punctuation.
    /// </summary>
    public static string Normalise(string? s)
    {
        if (string.IsNullOrWhiteSpace(s))
        {
            return string.Empty;
        }

        s = BracketRegex().Replace(s, " ");
        var decomposed = s.Normalize(NormalizationForm.FormD);
        var sb = new StringBuilder(decomposed.Length);
        foreach (var ch in decomposed)
        {
            var cat = CharUnicodeInfo.GetUnicodeCategory(ch);
            if (cat == UnicodeCategory.NonSpacingMark)
            {
                continue;
            }

            sb.Append(char.IsLetterOrDigit(ch) ? char.ToLowerInvariant(ch) : ' ');
        }

        return SpaceRegex().Replace(sb.ToString(), " ").Trim();
    }

    /// <summary>
    /// 0..1 similarity based on token overlap plus edit distance, tolerant of subtitles ("Title: A Novel").
    /// </summary>
    public static double Similarity(string? a, string? b)
    {
        var na = Normalise(a);
        var nb = Normalise(b);
        if (na.Length == 0 || nb.Length == 0)
        {
            return 0;
        }

        if (na == nb)
        {
            return 1;
        }

        // A title followed by a subtitle ("Dune" vs "Dune: Book One", "Circe: A Novel") is a strong match; followed by
        // more words of its own ("Dune" vs "Dune Messiah", the sequel) it is not, and is scored like any other title.
        if (IsSubtitled(na, nb, b) || IsSubtitled(nb, na, a))
        {
            return 0.92;
        }

        var ta = Tokens(na);
        var tb = Tokens(nb);
        double jaccard = 0;
        if (ta.Count > 0 && tb.Count > 0)
        {
            var inter = ta.Count(tb.Contains);
            jaccard = (double)inter / (ta.Count + tb.Count - inter);
        }

        // Edit distance on at most 200 characters, measured against what was compared.
        var la = Math.Min(na.Length, MaxCompare);
        var lb = Math.Min(nb.Length, MaxCompare);
        var lev = 1.0 - ((double)Levenshtein(na, nb) / Math.Max(la, lb));
        return Math.Max(jaccard, lev);
    }

    // shorter is a prefix of longer (normalised), and the rest is a subtitle: marked as one in the original text
    // (a colon, dash or bracket right after the title) or made only of subtitle words and numbers.
    private static bool IsSubtitled(string shorter, string longer, string? longerRaw)
    {
        if (!longer.StartsWith(shorter + " ", StringComparison.Ordinal))
        {
            return false;
        }

        var rest = longer[(shorter.Length + 1)..].Split(' ', StringSplitOptions.RemoveEmptyEntries);
        if (rest.All(w => SubtitleWords.Contains(w) || w.All(char.IsDigit)))
        {
            return true;
        }

        var raw = longerRaw ?? string.Empty;
        var sep = raw.AsSpan().IndexOfAny(SubtitleMarks);
        var dash = raw.IndexOf(" - ", StringComparison.Ordinal);
        var at = sep < 0 ? dash : dash < 0 ? sep : Math.Min(sep, dash);
        return at > 0 && Normalise(raw[..at]) == shorter;
    }

    /// <summary>
    /// Best similarity between one wanted author and any of the candidate's authors. Handles "Last, First".
    /// </summary>
    public static double AuthorSimilarity(string? wanted, IEnumerable<string> authors)
    {
        if (string.IsNullOrWhiteSpace(wanted))
        {
            return 0.5; // unknown author: neutral
        }

        var best = 0.0;
        var wantedFlipped = Flip(wanted);
        foreach (var a in authors)
        {
            best = Math.Max(best, Math.Max(Similarity(wanted, a), Similarity(wantedFlipped, a)));
        }

        return best;
    }

    /// <summary>
    /// Combined score used to rank candidates.
    /// </summary>
    public static double Score(string title, string? author, string candidateTitle, string? candidateSubtitle, IEnumerable<string> candidateAuthors)
    {
        var t = Math.Max(Similarity(title, candidateTitle), Similarity(title, (candidateTitle + " " + candidateSubtitle).Trim()));
        var au = AuthorSimilarity(author, candidateAuthors);
        return (t * 0.7) + (au * 0.3);
    }

    /// <summary>
    /// Converts HTML descriptions to plain text with paragraph breaks.
    /// </summary>
    public static string? HtmlToText(string? html)
    {
        if (string.IsNullOrWhiteSpace(html))
        {
            return null;
        }

        var s = html.Replace("<br>", "\n", StringComparison.OrdinalIgnoreCase)
            .Replace("<br/>", "\n", StringComparison.OrdinalIgnoreCase)
            .Replace("<br />", "\n", StringComparison.OrdinalIgnoreCase)
            .Replace("</p>", "\n\n", StringComparison.OrdinalIgnoreCase);
        s = TagRegex().Replace(s, string.Empty);
        s = WebUtility.HtmlDecode(s);
        var lines = s.Split('\n').Select(l => l.Trim());
        var text = string.Join('\n', lines);
        while (text.Contains("\n\n\n", StringComparison.Ordinal))
        {
            text = text.Replace("\n\n\n", "\n\n", StringComparison.Ordinal);
        }

        return text.Trim();
    }

    private static string Flip(string name)
    {
        var idx = name.IndexOf(',', StringComparison.Ordinal);
        return idx > 0 ? (name[(idx + 1)..].Trim() + " " + name[..idx].Trim()) : name;
    }

    private static HashSet<string> Tokens(string s)
    {
        var set = new HashSet<string>(StringComparer.Ordinal);
        foreach (var t in s.Split(' ', StringSplitOptions.RemoveEmptyEntries))
        {
            if (!StopWords.Contains(t))
            {
                set.Add(t);
            }
        }

        return set;
    }

    private const int MaxCompare = 200;

    private static int Levenshtein(string a, string b)
    {
        if (a.Length > MaxCompare)
        {
            a = a[..MaxCompare];
        }

        if (b.Length > MaxCompare)
        {
            b = b[..MaxCompare];
        }

        var prev = new int[b.Length + 1];
        var cur = new int[b.Length + 1];
        for (var j = 0; j <= b.Length; j++)
        {
            prev[j] = j;
        }

        for (var i = 1; i <= a.Length; i++)
        {
            cur[0] = i;
            for (var j = 1; j <= b.Length; j++)
            {
                var cost = a[i - 1] == b[j - 1] ? 0 : 1;
                cur[j] = Math.Min(Math.Min(cur[j - 1] + 1, prev[j] + 1), prev[j - 1] + cost);
            }

            (prev, cur) = (cur, prev);
        }

        return prev[b.Length];
    }
}
