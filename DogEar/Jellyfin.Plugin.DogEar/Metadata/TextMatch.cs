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
    /// <summary>The rank of a series of the folder's very name (<see cref="NamesSeries"/>).</summary>
    public const int SameName = 5;

    private const int MaxCompare = 200;

    // Names at least this alike are the same author's ("Leo Tolstoy", "Lev Tolstoi": 0.82). Of the 780 pairs of 40
    // well-known authors, 9 are over it ("Stephen King", "Stephen Fry").
    private const double SameAuthor = 0.45;

    private static readonly HashSet<string> StopWords = new(StringComparer.Ordinal) { "the", "a", "an", "of", "and", "unabridged", "abridged", "novel", "audiobook", "edition" };

    // What marks the start of a subtitle in a title as written: "Dune: Book One", "Dune (Book One)", "Dune – Book One".
    private static readonly SearchValues<char> SubtitleMarks = SearchValues.Create(":([\u2013\u2014");

    // Words a subtitle is made of ("Book One", "A Novel", "Volume 2"): a title followed only by these is the same book.
    private static readonly HashSet<string> SubtitleWords = new(StringComparer.Ordinal)
    {
        "a", "an", "the", "novel", "book", "bk", "volume", "vol", "part", "series", "saga", "trilogy", "edition", "unabridged", "abridged",
        "audiobook", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "first", "second", "third"
    };

    private static readonly string[] SeriesWords = ["series", "saga", "trilogy", "cycle", "chronicles", "books"];

    // Names of an author's folder that name none (normalised).
    private static readonly HashSet<string> NoAuthors = new(StringComparer.Ordinal) { "various", "various authors", "various artists", "unknown", "unknown author", "unknown artist", "anthology", "anthologies" };

    private static readonly SearchValues<char> Dashes = SearchValues.Create("-\u2013\u2014");

    [GeneratedRegex(@"[\(\[].*?[\)\]]", RegexOptions.CultureInvariant)]
    private static partial Regex BracketRegex();

    // What a tag holds after its name, with its ">": a quoted value can hold either sign. A quote ends one only where the
    // value can end, or the next attribute begins: one whose last quote is missing would take the text up to the next quote
    // with it, and one right after a "=" opens a value. Where that makes no tag, it ends at the first ">".
    private const string InTag = @"(?>(?>(?>=\s*(?:""[^""]*""|'[^']*')(?<!=\s*[""'])(?=[\s/>]|[\w:-]+\s*=)|[^<>])*)>|[^<>]*>)";

    // The rest of a tag after its name.
    private const string TagEnd = @"(/?>|\s" + InTag + ")";

    // The tags a description is written with, so that "<3" or "<untitled>" in a plain one isn't taken for HTML.
    [GeneratedRegex(@"</?(p|br|hr|b|i|u|em|strong|small|sup|sub|font|center|span|div|ul|ol|li|a|h[1-6]|blockquote)" + TagEnd, RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex HtmlRegex();

    // Where HTML starts a line: line breaks, rules and blocks opening and closing, one after the other, are one start (a
    // closing tag can be left out), with the source's own white space around them (the lookbehind: a long run of it is
    // looked at once). Group blank: with a blank line, for a paragraph or a line break that ends no text.
    private const string LineTag = @"</?((?<blank>p|br)|hr|div|ul|ol|li|h[1-6]|blockquote)" + TagEnd + @"\s*";
    [GeneratedRegex(@"(?<!\s)\s*(<br" + TagEnd + @"\s*(" + LineTag + ")*|(" + LineTag + ")+)", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase | RegexOptions.ExplicitCapture)]
    private static partial Regex LineStartRegex();

    // Any tag, declaration or whole comment, but not a "<" that starts none ("ages <3 and up").
    [GeneratedRegex(@"<!--.*?-->|</?[a-z!?]" + InTag, RegexOptions.CultureInvariant | RegexOptions.IgnoreCase | RegexOptions.Singleline)]
    private static partial Regex TagRegex();

    [GeneratedRegex(@"\s{2,}", RegexOptions.CultureInvariant)]
    private static partial Regex SpaceRegex();

    /// <summary>
    /// Lower-cases, strips accents, brackets and punctuation.
    /// </summary>
    public static string Normalise(string? s) => Words(s is null ? null : BracketRegex().Replace(s, " "));

    // The same, what is in brackets kept.
    private static string Words(string? s)
    {
        if (string.IsNullOrWhiteSpace(s))
        {
            return string.Empty;
        }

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
    /// Whether two titles have the same words, in brackets too ("(1 of 2)" isn't "(2 of 2)"), whatever their case, accents
    /// and punctuation.
    /// </summary>
    public static bool SameTitle(string? a, string? b) => Words(a) == Words(b);

    /// <summary>
    /// 0..1 similarity of title <paramref name="a"/> (what we have: a folder title, a search) to title <paramref name="b"/>
    /// (a candidate), from word overlap and edit distance, tolerant of the candidate's subtitles ("Title: A Novel").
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

        var ta = Tokens(na);
        var tb = Tokens(nb);

        // A number in our title that the candidate lacks, or has differently, makes it another volume: "The Expanse 3"
        // is not "The Expanse 9", "Dungeon Crawler Carl 3" is not the first book, named after the series.
        var cap = NumbersDiffer(ta, tb) ? 0.5 : 1.0;

        // The candidate is our title and a subtitle ("Dune" vs "Dune: Book One", "Circe: A Novel"): a strong match;
        // followed by more words of its own ("Dune Messiah", the sequel) it is not. The other way round, only by its
        // words: a dash in our title is often "Series - Title", so "Red Rising - Golden Son" isn't "Red Rising".
        if (IsSubtitled(na, nb, b) || IsSubtitled(nb, na, null))
        {
            return Math.Min(0.92, cap);
        }

        // Words on both sides that the other lacks ("Children of Time", "Children of Ruin"): another title, however
        // close the spelling, so the overlap of words decides. Spelling slips are one word each and still match.
        var (jaccard, bothHaveOwnWords) = Overlap(ta, tb);
        return Math.Min(bothHaveOwnWords ? jaccard : Math.Max(jaccard, Spelling(na, nb)), cap);
    }

    // People's names: word overlap or spelling, whichever is closer ("Matt Dinniman", "Matthew Dinniman").
    private static double NameSimilarity(string a, string b)
    {
        var na = Normalise(a);
        var nb = Normalise(b);
        if (na.Length == 0 || nb.Length == 0)
        {
            return 0;
        }

        return na == nb ? 1 : Math.Max(Overlap(Tokens(na), Tokens(nb)).Jaccard, Spelling(na, nb));
    }

    // Jaccard overlap of two word sets (a word one letter off counts), and whether each side has words the other lacks.
    private static (double Jaccard, bool BothHaveOwnWords) Overlap(HashSet<string> ta, HashSet<string> tb)
    {
        if (ta.Count == 0 || tb.Count == 0)
        {
            return (0, false);
        }

        var inter = 0;
        var matched = new HashSet<string>(StringComparer.Ordinal); // tb's words that match one of ta's
        foreach (var t in ta)
        {
            var hit = false;
            foreach (var u in tb)
            {
                if (SameWord(t, u))
                {
                    matched.Add(u);
                    hit = true;
                }
            }

            inter += hit ? 1 : 0;
        }

        return ((double)inter / (ta.Count + tb.Count - inter), inter < ta.Count && matched.Count < tb.Count);
    }

    // 1 - edit distance on at most 200 characters, measured against what was compared.
    private static double Spelling(string na, string nb) =>
        1.0 - ((double)Levenshtein(na, nb) / Math.Max(Math.Min(na.Length, MaxCompare), Math.Min(nb.Length, MaxCompare)));

    // The same word, or one letter off in a long one (a typo in a folder name). Numbers must be equal.
    private static bool SameWord(string x, string y) =>
        x == y || (x.Length >= 5 && y.Length >= 5 && Math.Abs(x.Length - y.Length) <= 1 && !x.Any(char.IsDigit) && !y.Any(char.IsDigit) && Levenshtein(x, y) <= 1);

    // Ours only "1" against a candidate with no number: book 1, named after its series ("Dungeon Crawler Carl 1").
    private static bool NumbersDiffer(HashSet<string> ours, HashSet<string> theirs)
    {
        var mine = Numbers(ours);
        var other = Numbers(theirs);
        return mine.Count > 0 && !mine.SetEquals(other) && !(other.Count == 0 && mine.Count == 1 && mine.Contains("1"));
    }

    // Numbers aren't stop words, so a title's tokens hold all of them.
    private static HashSet<string> Numbers(HashSet<string> tokens) =>
        tokens.Where(IsNumber).Select(w => w.TrimStart('0')).ToHashSet(StringComparer.Ordinal);

    private static bool IsNumber(string word) => word.All(char.IsDigit);

    // shorter is a prefix of longer (normalised), and the rest is a subtitle: made only of subtitle words and numbers, or
    // marked as one in the original text (a colon, dash or bracket right after the title).
    private static bool IsSubtitled(string shorter, string longer, string? longerRaw)
    {
        if (!longer.StartsWith(shorter + " ", StringComparison.Ordinal))
        {
            return false;
        }

        if (longer[(shorter.Length + 1)..].Split(' ', StringSplitOptions.RemoveEmptyEntries).All(w => SubtitleWords.Contains(w) || IsNumber(w)))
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
            best = Math.Max(best, Math.Max(NameSimilarity(wanted, a), NameSimilarity(wantedFlipped, a)));
        }

        return best;
    }

    /// <summary>
    /// Whether the candidate can be by the wanted author, going by the names ("The Gift" is Danielle Steel's, and Cecelia
    /// Ahern's). True with no author on one side ("Various Authors" is none): nothing says otherwise. A name spelled another
    /// way, in initials or in part is the same author's; a pen name isn't.
    /// </summary>
    public static bool CanBeBy(string? wanted, IReadOnlyCollection<string> authors) =>
        string.IsNullOrWhiteSpace(wanted) || IsNoAuthor(wanted) || authors.All(IsNoAuthor) || AuthorSimilarity(wanted, authors) >= SameAuthor
        || authors.Any(a => SameNameShortened(Flip(wanted), a));

    private static bool IsNoAuthor(string name) => NoAuthors.Contains(Normalise(name));

    // One name's words all in the other ("Tolkien", "J.R.R. Tolkien"; the first of "Douglas Preston, Lincoln Child"), or
    // the same surname and first initial ("P. D. James", "Phyllis Dorothy James").
    private static bool SameNameShortened(string a, string b)
    {
        var (na, nb) = (Normalise(a).Split(' '), Normalise(b).Split(' '));
        return na[0].Length > 0 && nb[0].Length > 0
            && (na.All(nb.Contains) || nb.All(na.Contains) || (na[0][0] == nb[0][0] && SameWord(na[^1], nb[^1])));
    }

    /// <summary>
    /// Combined score used to rank candidates.
    /// </summary>
    public static double Score(string title, string? author, string candidateTitle, string? candidateSubtitle, IEnumerable<string> candidateAuthors)
    {
        var t = TitleScore(title, candidateTitle, candidateSubtitle);

        // "Series - Title", a common folder name: the part after the dash is the title too. "Title - Series 3" the other
        // way round: when the part after the dash is a series name and a number, the part before it is the title.
        var dash = SpacedDash(title);
        if (dash > 0)
        {
            var after = title[(dash + 2)..];
            t = Math.Max(t, TitleScore(after, candidateTitle, candidateSubtitle));
            if (NamesSeriesAndNumber(after))
            {
                t = Math.Max(t, TitleScore(title[..(dash - 1)], candidateTitle, candidateSubtitle));
            }
        }

        var au = AuthorSimilarity(author, candidateAuthors);
        return (t * 0.7) + (au * 0.3);
    }

    /// <summary>
    /// How well a folder's name names the series <paramref name="title"/>, going by whole words (articles and "of" aside).
    /// Rank 5 (<see cref="SameName"/>): the same name; 4: every word of the folder's is in it ("City Watch", "Discworld:
    /// Ankh-Morpork City Watch"); 3 and 2: the same for what follows the folder's dash or colon ("Realm of the Elderlings -
    /// The Farseer Trilogy"); 1: either is the same but for words that say only that it is a series ("Discworld Series",
    /// Discworld; "The Mistborn Trilogy", The Mistborn Saga); 0: none of these. Shared: the share of both names' words that
    /// they have in common.
    /// </summary>
    public static (int Rank, double Shared) NamesSeries(string? folder, string? title)
    {
        var name = folder ?? string.Empty;
        var ours = Tokens(Normalise(name));
        var theirs = Tokens(Normalise(title));
        var cut = Math.Max(SpacedDash(name), name.LastIndexOf(": ", StringComparison.Ordinal));
        var after = cut > 0 ? Tokens(Normalise(name[(cut + 1)..])) : [];
        if (after.IsSubsetOf(SeriesWords))
        {
            after = []; // "Mistborn - The Trilogy": no name of its own
        }

        var (whole, part) = (Names(ours, theirs), Names(after, theirs));
        var rank = whole > 0 ? whole + 3 : part > 0 ? part + 1 : SameButForSeriesWords(ours, theirs) || SameButForSeriesWords(after, theirs) ? 1 : 0;
        return (rank, Overlap(ours, theirs).Jaccard);
    }

    // 2: the same words; 1: all of ours are among theirs; 0: neither.
    private static int Names(HashSet<string> ours, HashSet<string> theirs) =>
        ours.Count == 0 || !ours.All(w => theirs.Any(t => SameWord(w, t))) ? 0 : ours.Count == theirs.Count ? 2 : 1;

    private static bool SameButForSeriesWords(HashSet<string> ours, HashSet<string> theirs)
    {
        var own = ours.Except(SeriesWords).ToHashSet(StringComparer.Ordinal);
        return own.Count > 0 && own.SetEquals(theirs.Except(SeriesWords));
    }

    // The first dash with a space on each side ("Red Rising - Golden Son"), not a hyphen inside a word ("Spider-Man").
    private static int SpacedDash(string title)
    {
        for (var i = 1; i + 2 < title.Length; i++)
        {
            if (Dashes.Contains(title[i]) && title[i - 1] == ' ' && title[i + 1] == ' ')
            {
                return i;
            }
        }

        return -1;
    }

    // "The Expanse 1": a number and a word of a name. Not "3" or "Book 3" alone, which name no series ("Dungeon Crawler
    // Carl - 3" is book 3, not the first book, named after the series).
    private static bool NamesSeriesAndNumber(string part)
    {
        var words = Tokens(Normalise(part));
        return words.Any(IsNumber) && words.Any(w => !IsNumber(w) && !SubtitleWords.Contains(w));
    }

    private static double TitleScore(string title, string candidateTitle, string? candidateSubtitle) =>
        Math.Max(Similarity(title, candidateTitle), Similarity(title, (candidateTitle + " " + candidateSubtitle).Trim()));

    /// <summary>
    /// A description Jellyfin has, as the text DogEar's pages show: Jellyfin keeps the HTML a file's tags hold, and its
    /// own page renders it. One without HTML stays as it is, but for the signs written as entities.
    /// </summary>
    public static string? PlainText(string? overview) =>
        overview is not null && HtmlRegex().IsMatch(overview) ? HtmlToText(overview) : WebUtility.HtmlDecode(overview);

    /// <summary>
    /// The description to keep for a text typed where <paramref name="was"/> was shown (<see cref="PlainText"/>). Left as
    /// it was shown, but for the line ends (a text box has its own), it is <paramref name="was"/>, its HTML with it. Else it
    /// is the text typed, which can be HTML as in Jellyfin's own editor; but where tags or entities were shown as text,
    /// they are kept as text.
    /// </summary>
    public static string? FromPlainText(string? typed, string? was)
    {
        typed = typed?.Trim();
        if (string.IsNullOrEmpty(typed))
        {
            return null;
        }

        var shown = PlainText(was)?.Trim();
        return typed.ReplaceLineEndings() == shown?.ReplaceLineEndings() ? was
            : shown is null || shown == PlainText(shown) ? typed
            : typed.Replace("&", "&amp;", StringComparison.Ordinal).Replace("<", "&lt;", StringComparison.Ordinal).Replace(">", "&gt;", StringComparison.Ordinal);
    }

    /// <summary>
    /// Converts HTML descriptions to plain text with paragraph breaks; null when there is no text in it.
    /// </summary>
    public static string? HtmlToText(string? html)
    {
        if (string.IsNullOrWhiteSpace(html))
        {
            return null;
        }

        var s = LineStartRegex().Replace(html, m => m.Groups["blank"].Success ? "\n\n" : "\n");
        s = TagRegex().Replace(s, string.Empty);
        s = WebUtility.HtmlDecode(s);
        var lines = s.Split('\n').Select(l => l.Trim());
        var text = string.Join('\n', lines);
        while (text.Contains("\n\n\n", StringComparison.Ordinal))
        {
            text = text.Replace("\n\n\n", "\n\n", StringComparison.Ordinal);
        }

        text = text.Trim();
        return text.Length == 0 ? null : text;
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
