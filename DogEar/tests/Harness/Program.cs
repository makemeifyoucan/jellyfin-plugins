using System.IO.Compression;
using System.Linq.Expressions;
using System.Net;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using Jellyfin.Plugin.DogEar.Api;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Metadata;
using Jellyfin.Plugin.DogEar.Playback;
using Jellyfin.Plugin.DogEar.Web;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.AspNetCore.Mvc.ApplicationParts;
using Microsoft.AspNetCore.Mvc.Controllers;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using FfTools = Jellyfin.Plugin.DogEar.Combine.FfTools;

int pass = 0, fail = 0;
void Check(string name, bool ok, string? detail = null)
{
    if (ok) { pass++; } else { fail++; Console.WriteLine($"FAIL {name} {detail}"); }
}
void Eq<T>(string name, T expected, T actual) => Check(name, EqualityComparer<T>.Default.Equals(expected, actual), $"expected [{expected}] got [{actual}]");

// ---------------- BookPathParser
const string R = "/media/Audiobooks";
var a = BookPathParser.Parse(R, $"{R}/Brandon Sanderson/Mistborn/01 - The Final Empire/Chapter 01.mp3");
Eq("series author", "Brandon Sanderson", a.Author);
Eq("series name", "Mistborn", a.Series);
Eq("series title", "The Final Empire", a.Title);
Eq("series index", 1m, a.SeriesIndex);
Eq("series folder", $"{R}/Brandon Sanderson/Mistborn/01 - The Final Empire", a.BookFolderPath);

var b = BookPathParser.Parse(R, $"{R}/Andy Weir/Project Hail Mary (2021)/Project Hail Mary.m4b");
Eq("standalone author", "Andy Weir", b.Author);
Eq("standalone series", null, b.Series);
Eq("standalone title", "Project Hail Mary", b.Title);
Eq("standalone year", 2021, b.Year);
Eq("standalone index null", null, b.SeriesIndex);

var c = BookPathParser.Parse(R, $"{R}/Stephen King/The Dark Tower/Book 3 - The Waste Lands/Disc 2/Track 05.mp3");
Eq("disc folds key", $"{R}/Stephen King/The Dark Tower/Book 3 - The Waste Lands", c.Key);
Eq("disc title", "The Waste Lands", c.Title);
Eq("disc index", 3m, c.SeriesIndex);

var d = BookPathParser.Parse(R, $"{R}/James S. A. Corey/The Expanse/The Expanse 03 - Abaddon's Gate/abaddon.m4b");
Eq("series prefix stripped", "Abaddon's Gate", d.Title);
Eq("series prefix index", 3m, d.SeriesIndex);

var e = BookPathParser.Parse(R, $"{R}/Author/Series/Some Title, Book 2.5/x.mp3");
Eq("trailing index title", "Some Title", e.Title);
Eq("trailing index", 2.5m, e.SeriesIndex);

var dots = BookPathParser.Parse(R, $"{R}/...And Others/A Dotted Book/x.mp3");
Eq("a folder named with leading dots is inside the library: author", "...And Others", dots.Author);
Eq("a folder named with leading dots is inside the library: title", "A Dotted Book", dots.Title);

var f = BookPathParser.Parse(R, $"{R}/Author Name/Loose Book.m4b");
Eq("loose author", "Author Name", f.Author);
Eq("loose key is file", $"{R}/Author Name/Loose Book.m4b", f.Key);
Eq("loose folder null", null, f.BookFolderPath);
Eq("loose title", "Loose Book", f.Title);

var g = BookPathParser.Parse(R, $"{R}/Author/1984 (Unabridged) [MP3]/1984.mp3");
Eq("numeric title kept", "1984", g.Title);

var h = BookPathParser.Parse(R, $"{R}/Author/Series/Deeper/Nested/file.mp3");
Eq("deep folds into book", $"{R}/Author/Series/Deeper", h.Key);

var i2 = BookPathParser.Parse(R + "/", $"{R}/A/B/f.mp3");
Eq("trailing slash root", "A", i2.Author);

var j = BookPathParser.Parse(R, $"{R}/Author/Catch-22/catch.m4b");
Eq("hyphen number title", "Catch-22", j.Title);

var k = BookPathParser.Parse(R, $"{R}/Author/Series/2. The Second One/f.mp3");
Eq("dot index", 2m, k.SeriesIndex);
Eq("dot index title", "The Second One", k.Title);

var l = BookPathParser.Parse(R, $"{R}/Author/Series/#4 - Fourth/f.mp3");
Eq("hash index", 4m, l.SeriesIndex);

var hp = BookPathParser.Parse(R, $"{R}/J.K. Rowling Audible/Harry Potter Audible/7 Harry Potter and the Deathly Hallows/hp7.m4b");
Eq("bare index in series", 7m, hp.SeriesIndex);
Eq("bare index title", "Harry Potter and the Deathly Hallows", hp.Title);
var orwell = BookPathParser.Parse(R, $"{R}/George Orwell/Classics/1984/1984.m4b");
Eq("4-digit title in series kept", "1984", orwell.Title);
var habits = BookPathParser.Parse(R, $"{R}/Stephen Covey/7 Habits of Highly Effective People/x.m4b");
Eq("bare number outside series kept", "7 Habits of Highly Effective People", habits.Title);
Eq("a title that is all numbers: not an index and a rest", "11.22.63", BookPathParser.Parse(R, $"{R}/Stephen King/11.22.63/x.m4b").Title);
Eq("a loose file whose title is all numbers", "11.22.63", BookPathParser.Parse(R, $"{R}/Stephen King/11.22.63.m4b").Title);
Eq("a decimal number leading a title isn't book 4", "4.50 from Paddington", BookPathParser.Parse(R, $"{R}/Agatha Christie/4.50 from Paddington/x.m4b").Title);
var marple = BookPathParser.Parse(R, $"{R}/Agatha Christie/Miss Marple/4.50 from Paddington/x.m4b");
Check("...inside a series folder too", marple.Title == "4.50 from Paddington" && marple.SeriesIndex is null, $"{marple.Title} {marple.SeriesIndex}");
var novella = BookPathParser.Parse(R, $"{R}/Author/Series/1.5 - Novella/x.mp3");
Check("a half-step number before a dash is still an index", novella.Title == "Novella" && novella.SeriesIndex == 1.5m, $"{novella.Title} {novella.SeriesIndex}");
Eq("a year before a title is still a year", 2004, BookPathParser.Parse(R, $"{R}/Author/2004 - Some Book/x.mp3").Year);
// folder names, the title and the number in the series read from each ("": none)
foreach (var (folder, title, number) in new[]
{
    ("Stephen King/11-22-63", "11-22-63", ""),
    ("Stephen King/11-22-63 (2011)", "11-22-63", ""),
    ("Author/9-11 Commission Report", "9-11 Commission Report", ""),
    ("Author/24-7", "24-7", ""),
    ("Author/Series/01-Title", "Title", "1"),
    ("Author/Series/01-1984", "1984", "1"),
    ("Author/Series/3 - 2061", "2061", "3"),
    ("Author/Series/1 - 11-22-63", "11-22-63", "1"),
    ("Author/01-Title", "Title", ""),
    ("Author/Series/1-2-3 Magic", "1-2-3 Magic", ""),
    ("Stephen King/It, Part 1", "It, Part 1", ""),
    ("Stephen King/It, Part 2", "It, Part 2", ""),
    ("Author/Title (Book 3)", "Title (Book 3)", ""),
    ("Author/Title - Vol. 2", "Title - Vol. 2", ""),
    ("Author/Series/Title, Book 2", "Title", "2"),
    ("Author/Series/Title - Part 2", "Title", "2"),
    ("Pratchett/Discworld/Discworld 10", "Discworld 10", "10"),
    ("Pratchett/Discworld/Discworld Book 10", "Discworld Book 10", "10"),
    ("Pratchett/Discworld/Discworld #10", "Discworld #10", "10"),
    ("Pratchett/Discworld/Discworld 10 - Moving Pictures", "Moving Pictures", "10"),
    ("Pratchett/Discworld/Discworld 10 Moving Pictures", "Moving Pictures", "10"),
    ("Herbert/Dune/Dune 2", "Dune 2", "2"),
    ("Herbert/Dune/Dune", "Dune", ""),
    ("Author/Catch/Catch-22", "Catch-22", "22"),
    ("Author/Series/#3 Title", "Title", "3"),
    ("Author/Series/Book 3 Title", "Title", "3"),
    ("Author/Series/Vol. 3 Title", "Title", "3"),
    ("Author/Series/No. 1 Ladies' Detective Agency", "No. 1 Ladies' Detective Agency", ""),
    ("Author/#3 Title", "#3 Title", ""),
    ("Author/Series/7 Title", "Title", "7"),
    ("Author/Series/1984", "1984", ""),
    ("Author/Space Odyssey/Space Odyssey 2001", "Space Odyssey 2001", ""),
    ("Author/Series/4.50 from Paddington", "4.50 from Paddington", ""),
    ("Author/Series/Series 1.5", "Series 1.5", "1.5"),
    ("Author/Series/Book 3", "Book 3", "3"),
    ("Author/Series/#3", "#3", "3"),
    ("Author/Series/300", "300", ""),
    ("Author/Title - 3", "Title - 3", ""),
    ("Author/Space Odyssey/Space Odyssey 3 - 2061", "2061", "3"),
    ("Author/Discworld/Discworld Vol. 3 - Title", "Title", "3"),
    ("Author/Disc/Discworld 10", "Discworld 10", ""),
    ("Lee Child/Jack Reacher/14-61 Hours", "61 Hours", "14"),
    ("Author/Series/01-12 Rules for Life", "12 Rules for Life", "1"),
    ("Author/Series/Book 2-61 Hours", "61 Hours", "2"),
    ("Author/01-12 Rules for Life", "12 Rules for Life", ""),
    ("Author/Series/11-22-63", "11-22-63", ""),
    ("Author/Series/Book 1 & 2", "Book 1 & 2", ""),
    ("Author/Series/Book 2 of 3", "Book 2 of 3", "2"),
    ("Author/Series/Book 3 [Stephen Fry]", "Book 3 [Stephen Fry]", "3"),
    ("Pratchett/Discworld/Discworld 10 [Nigel Planer]", "Discworld 10 [Nigel Planer]", "10"),
    ("Pratchett/Discworld/10 (Nigel Planer)", "10 (Nigel Planer)", "10"),
    ("Patrick Rothfuss/Kingkiller Chronicle/Book 1 of The Kingkiller Chronicle", "Book 1 of The Kingkiller Chronicle", "1"),
    ("Author/Series/1.5", "1.5", "1.5"),
    ("John Steinbeck/Novels/2 Of Mice and Men", "Of Mice and Men", "2"),
    ("Author/Series/13 (Book 2)", "13", "2"),
    ("Pratchett/Discworld/Discworld 10 (Book 10)", "Discworld 10", "10"),
    ("Author/Series/Book 3 (Part 1)", "Book 3", "1"), // each part a book of its own, with a number of its own: played one after the other
    ("Author/Series/13 (Book 2 of 5)", "13 (Book 2 of 5)", ""),
    ("Pratchett/Discworld/Discworld 10 [Partial Cast]", "Discworld 10 [Partial Cast]", "10"),
    ("Pratchett/Discworld/10 (Volker Kutscher)", "10 (Volker Kutscher)", "10"),
    ("Pratchett/Discworld/Discworld 10 [Book Club Edition]", "Discworld 10 [Book Club Edition]", "10"),
    ("Author/Series/Book 2 Of 3", "Book 2 Of 3", "2"),
    ("Author/Series/Book 2 Of 3 [Stephen Fry]", "Book 2 Of 3 [Stephen Fry]", "2"),
    ("Stephen King/It/It, Part 2", "It", "2"),
    ("Author/Discworld/Discworld Vol. 3 Title", "Title", "3"),
    ("Author/Discworld/Discworld Bookends", "Discworld Bookends", ""),
    ("Tad Williams/Memory, Sorrow and Thorn/Book 3 To Green Angel Tower", "To Green Angel Tower", "3"),
    ("Agatha Christie/Poirot/#2 And Then There Were None", "And Then There Were None", "2"),
    ("Stephen King/Novels/Book 2 'Salem's Lot", "'Salem's Lot", "2"),
    ("Author/Mistborn/Mistborn - 1 - The Final Empire", "The Final Empire", "1"),
})
{
    var loc = BookPathParser.Parse(R, $"{R}/{folder}/x.m4b");
    Eq($"folder '{folder}'", $"'{title}' {number}", FormattableString.Invariant($"'{loc.Title}' {loc.SeriesIndex}"));
}

Eq("the title to search by has no part number", "It", BookPathParser.SearchTitle("It, Part 2", false));
Eq("...nor a book number", "The Well of Ascension", BookPathParser.SearchTitle("The Well of Ascension (Book 2)", false));
Eq("...and a title that is a number stays", "11-22-63", BookPathParser.SearchTitle("11-22-63", false));
var odyssey = BookPathParser.Parse(R, $"{R}/Arthur C. Clarke/Space Odyssey/Book 2 - 2010/x.m4b");
Check("a book number before a title that is a number: both kept", odyssey.Title == "2010" && odyssey.SeriesIndex == 2m, $"{odyssey.Title} {odyssey.SeriesIndex}");
// .NET's \d takes any Unicode digit, but int.Parse and decimal.Parse with InvariantCulture take ASCII ones alone: a
// folder named with full-width or Arabic-Indic digits threw, and the whole book index failed to build
// (dogear-bug-unicode-digits-break-index).
T? Tried<T>(Func<T> parse) where T : class
{
    try { return parse(); } catch (Exception ex) { Console.WriteLine($"  threw {ex.GetType().Name}"); return null; }
}
var wide = Tried(() => BookPathParser.Parse(R, $"{R}/作者/シリーズ/３ - タイトル/x.m4b"));
Check("a full-width digit leading a title doesn't throw, and isn't read as an index", wide is { Title: "３ - タイトル", SeriesIndex: null }, $"{wide?.Title} {wide?.SeriesIndex}");
var arabic = Tried(() => BookPathParser.Parse(R, $"{R}/Author/Series/Title, Book ٣/x.m4b"));
Check("an Arabic-Indic book number doesn't throw", arabic is { SeriesIndex: null }, $"{arabic?.Title} {arabic?.SeriesIndex}");
var wideYear = Tried(() => BookPathParser.Parse(R, $"{R}/Author/A Book (２０２０)/x.m4b"));
Check("a year in full-width digits doesn't throw, and isn't a year", wideYear is { Year: null }, $"{wideYear?.Title} {wideYear?.Year}");
var wideLead = Tried(() => BookPathParser.Parse(R, $"{R}/Author/２０２０ - A Book/x.m4b"));
Check("a full-width year leading a title doesn't throw", wideLead is { Year: null }, $"{wideLead?.Title} {wideLead?.Year}");
// A number only matched, never parsed, may be of any digits: a disc folder folds into its book, a cue's track is one.
var wideDisc = Tried(() => BookPathParser.Parse(R, $"{R}/Author/Book/CD１/01.mp3"));
Check("a disc folder numbered in full-width digits folds into its book", wideDisc is { Title: "Book", Series: null }, $"{wideDisc?.Title} {wideDisc?.Series}");
Check("an ASIN of Unicode digits that aren't ASCII isn't an ASIN", !AudibleSource.AsinRegex().IsMatch("١٢٣٤٥٦٧٨٩X") && AudibleSource.AsinRegex().IsMatch("123456789X"));

// ---------------- Natural sort + file ordering
var names = new[] { "Chapter 10.mp3", "Chapter 2.mp3", "Chapter 1.mp3", "chapter 11.mp3", "Chapter 02b.mp3" };
var sorted = names.OrderBy(x => x, NaturalStringComparer.Instance).ToArray();
Eq("natural sort", "Chapter 1.mp3|Chapter 2.mp3|Chapter 02b.mp3|Chapter 10.mp3|chapter 11.mp3", string.Join("|", sorted));

var files = new (string P, int? D, int? T)[] { ("/b/Part Two.mp3", null, 2), ("/b/Part One.mp3", null, 1), ("/b/Part Three.mp3", null, 3) };
var ordered = BookIndex.OrderFiles(files, x => x.P, x => x.D, x => x.T);
Eq("track order when no digits", "/b/Part One.mp3", ordered[0].P);
var files2 = new (string P, int? D, int? T)[] { ("/b/02.mp3", null, 1), ("/b/01.mp3", null, 1) };
Eq("name order when digits", "/b/01.mp3", BookIndex.OrderFiles(files2, x => x.P, x => x.D, x => x.T)[0].P);

// The order of these names (dogear-bug-files-out-of-order), given in the order they are wanted in.
void Order(string what, params (string P, int? D, int? T)[] want)
{
    var got = BookIndex.OrderFiles(want.OrderBy(x => x.P.Length % 3).ThenByDescending(x => x.P, StringComparer.Ordinal), x => x.P, x => x.D, x => x.T);
    Eq(what, string.Join("|", want.Select(x => x.P)), string.Join("|", got.Select(x => x.P)));
}

Order("a first file with no number before the second", ("/b/Dune.m4b", null, null), ("/b/Dune 2.m4b", null, null), ("/b/Dune 3.m4b", null, null));
Order("... in folders of discs", ("/b/CD/01.mp3", null, null), ("/b/CD/02.mp3", null, null), ("/b/CD 2/01.mp3", null, null));
Order("... whatever the formats", ("/b/Dune.mp3", null, null), ("/b/Dune 2.m4b", null, null), ("/b/Dune 3.flac", null, null));
Order("a number in the title alone: the tags' order", ("/b/Catch-22 - Chapter One.mp3", null, 1), ("/b/Catch-22 - Chapter Two.mp3", null, 2),
    ("/b/Catch-22 - Chapter Three.mp3", null, 3), ("/b/Catch-22 - Chapter Four.mp3", null, 4));
Order("... in numbered discs", ("/b/Disc 1/Catch-22 - Chapter One.mp3", 1, 1), ("/b/Disc 1/Catch-22 - Chapter Two.mp3", 1, 2), ("/b/Disc 1/Catch-22 - Chapter Three.mp3", 1, 3),
    ("/b/Disc 2/Catch-22 - Chapter Four.mp3", 2, 1));
Order("... with a number more in one of them", ("/b/Catch-22 - Chapter One.mp3", null, 1), ("/b/Catch-22 - Chapter Two.mp3", null, 2),
    ("/b/Catch-22 - Interview 1970.mp3", null, 3));
Order("... the first file named by the title alone", ("/b/1984.mp3", null, 1), ("/b/1984 - Part Two.mp3", null, 2), ("/b/1984 - Part Three.mp3", null, 3),
    ("/b/1984 - Part Four.mp3", null, 4));
Order("... and no usable tags: the names' order", ("/b/Catch-22 - Four.mp3", null, 1), ("/b/Catch-22 - One.mp3", null, 1), ("/b/Catch-22 - Two.mp3", null, 1));
Order("numbers that tell the files apart win over the tags'", ("/b/Catch-22 01.mp3", null, 2), ("/b/Catch-22 02.mp3", null, 1));
Order("... one of them without a number too", ("/b/Dune.mp3", null, 2), ("/b/Dune 2.mp3", null, 1));
Order("... two of them without one: a numbered book's extras stay last", ("/b/CD 1/01.mp3", 1, 1), ("/b/CD 1/02.mp3", 1, 2), ("/b/CD 2/01.mp3", 2, 1),
    ("/b/CD 2/02.mp3", 2, 2), ("/b/Epilogue.mp3", null, 1), ("/b/Interview.mp3", null, 2));
Order("... two of them without one, first and last: the tags' order", ("/b/Opening.mp3", null, 1), ("/b/Chapter 1.mp3", null, 2), ("/b/Chapter 2.mp3", null, 3),
    ("/b/Chapter 3.mp3", null, 4), ("/b/Closing.mp3", null, 5));
Order("... no name with a number, a disc in some files only: the tags' order", ("/b/Zero.mp3", null, 1), ("/b/Alpha.mp3", 2, 1));
Order("... and the same numbers in numbered discs", ("/b/Disc 1/01 End.mp3", null, 2), ("/b/Disc 2/01 Start.mp3", null, 1));

var groups = BookIndex.GroupFiles(new[]
{
    $"{R}/A/S/B1/01.mp3", $"{R}/A/S/B1/02.mp3", $"{R}/A/S/B2/book.m4b", $"{R}/A/Solo/solo.m4b", $"{R}/A/S/B1/Disc 2/03.mp3"
}, p => p, new[] { R }).ToList();
Eq("groups count", 3, groups.Count);
Eq("group B1 size", 3, groups.First(x => x.Key.EndsWith("B1")).Count());

// ---------------- ResumeCalculator
var T = TimeSpan.TicksPerMinute;
var now = DateTime.UtcNow;
FileProgressInput F(long rtMin, long? tracked = null, bool fin = false, int ago = 0, long jfPos = 0, bool jfPlayed = false, int? jfAgo = null) => new()
{
    RuntimeTicks = rtMin * T,
    TrackedPositionTicks = tracked * T,
    TrackedFinished = fin,
    TrackedUpdatedUtc = tracked.HasValue ? now.AddMinutes(-ago) : null,
    JellyfinPositionTicks = jfPos * T,
    JellyfinPlayed = jfPlayed,
    JellyfinLastPlayedUtc = jfAgo.HasValue ? now.AddMinutes(-jfAgo.Value) : null
};

var rp = ResumeCalculator.Calculate(new[] { F(10), F(10), F(10) });
Check("not started", !rp.IsStarted && rp.FileIndex == 0 && rp.PositionTicks == 0);

rp = ResumeCalculator.Calculate(new[] { F(10, 10, true, 30), F(10, 4, false, 5), F(10) });
Check("mid file 2", rp.IsStarted && !rp.IsFinished && rp.FileIndex == 1 && rp.PositionTicks == 4 * T, $"{rp.FileIndex} {rp.PositionTicks}");
Eq("book pos", 14 * T, rp.BookPositionTicks);
Check("percent", Math.Abs(rp.Percent - 46.666) < 0.1, rp.Percent.ToString());

rp = ResumeCalculator.Calculate(new[] { F(10, 10, true, 5), F(10), F(10) });
Check("finished file -> next", rp.FileIndex == 1 && rp.PositionTicks == 0);

rp = ResumeCalculator.Calculate(new[] { F(10, 10, true, 9), F(10, 10, true, 5), F(10, 10, true, 1) });
Check("all finished", rp.IsFinished);

rp = ResumeCalculator.Calculate(new[] { F(600, 125, false, 60, jfPos: 0, jfAgo: 1) });
Check("tracked beats LastPlayedDate bump", rp.PositionTicks == 125 * T, rp.PositionTicks.ToString());

rp = ResumeCalculator.Calculate(new[] { F(600, 125, false, 60, jfPos: 0, jfPlayed: true, jfAgo: 1) });
Check("Jellyfin's played flag and newer date don't override the plugin's record (its 5-minute rules, reports while paused)", !rp.IsFinished && rp.PositionTicks == 125 * T);

rp = ResumeCalculator.Calculate(new[] { F(600, jfPos: 200, jfAgo: 100) });
Check("jellyfin only", rp.PositionTicks == 200 * T);

rp = ResumeCalculator.Calculate(new[] { F(10, 10, false, 1), F(10) });
Check("at end w/o flag -> next", rp.FileIndex == 1);

rp = ResumeCalculator.Calculate(Array.Empty<FileProgressInput>());
Check("empty", !rp.IsStarted);

// A file Jellyfin marks played without a date counts as heard as long ago as can be, for the order only: that time never
// comes out as when the book was heard (a finish dated year 1, a date sent to Jellyfin), so callers' own fallbacks apply.
rp = ResumeCalculator.Calculate(new[] { F(10, jfPlayed: true), F(10) });
Check("played in Jellyfin without a date: on to the next file, heard when isn't known", rp is { IsStarted: true, FileIndex: 1, LastActivityUtc: null }, $"{rp.FileIndex} {rp.LastActivityUtc:o}");
rp = ResumeCalculator.Calculate(new[] { F(10, jfPlayed: true), F(10, jfPlayed: true) });
Check("...a whole book played so: finished, heard when isn't known", rp is { IsFinished: true, LastActivityUtc: null }, $"{rp.IsFinished} {rp.LastActivityUtc:o}");
rp = ResumeCalculator.Calculate(new[] { F(10, jfPlayed: true), F(10, jfPos: 3, jfAgo: 5), F(10, jfPlayed: true) });
Check("...a file heard at a known time is later than any of those", rp.FileIndex == 1 && rp.PositionTicks == 3 * T && rp.LastActivityUtc == now.AddMinutes(-5), $"{rp.FileIndex} {rp.LastActivityUtc:o}");
Check("...nor is a date from before them known", ResumeCalculator.Known(DateTime.MinValue) is null && ResumeCalculator.Known(ResumeCalculator.PlayedWithoutDate) is null && ResumeCalculator.Known(now) == now);

// ---------------- Chapter files
var cue = "REM GENRE Audiobook\nFILE \"book.m4b\" MP4\n  TRACK 01 AUDIO\n    TITLE \"Opening Credits\"\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    TITLE \"Chapter 1\"\n    INDEX 01 00:35:37\n  TRACK 03 AUDIO\n    TITLE \"Chapter 2\"\n    INDEX 01 75:10:00\n";
var cc = ChapterFileParser.ParseCue(cue);
Eq("cue count", 3, cc.Count);
Eq("cue title", "Chapter 1", cc[1].Title);
Eq("cue frames", TimeSpan.FromSeconds(35).Ticks + (37 * TimeSpan.TicksPerSecond / 75), cc[1].StartTicks);
Eq("cue >60min", TimeSpan.FromMinutes(75).Ticks + TimeSpan.FromSeconds(10).Ticks, cc[2].StartTicks);

var txt = "00:00:00.000 Intro\n00:05:12.5 Chapter One\n1:02:03 Chapter Two\n\nnot a chapter line\n";
var tc = ChapterFileParser.ParseText(txt);
Eq("txt count", 3, tc.Count);
Eq("txt ms", TimeSpan.FromMinutes(5).Ticks + TimeSpan.FromSeconds(12).Ticks + 500 * TimeSpan.TicksPerMillisecond, tc[1].StartTicks);
Eq("txt hours", new TimeSpan(1, 2, 3).Ticks, tc[2].StartTicks);

// Minutes that don't roll over into hours, as some tools write them; a line with an hours part of four digits isn't one.
var longMinutes = ChapterFileParser.ParseText("0:00 One\n98:10 Two\n104:45 Three\n1:50:00 Four\n1234:56 - Five\n1000:00:00 Not one\n104:450 Nor this\n");
Eq("txt minutes past 99", "00:00:00 One, 01:38:10 Two, 01:44:45 Three, 01:50:00 Four, 20:34:56 Five",
    string.Join(", ", longMinutes.Select(c => TimeSpan.FromTicks(c.StartTicks).ToString("c") + " " + c.Title)));

var ogm = "CHAPTER01=00:00:00.000\nCHAPTER01NAME=Start\nCHAPTER02=00:10:00.000\nCHAPTER02NAME=Middle\n";
var oc = ChapterFileParser.ParseText(ogm);
Eq("ogm count", 2, oc.Count);
Eq("ogm name", "Middle", oc[1].Title);
// The same for side-car chapter files, and a number too long for a long or an int: no throw, the line isn't a chapter.
var wideCue = Tried(() => ChapterFileParser.ParseCue("FILE \"b.m4b\" MP4\n  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    INDEX 01 ０５:００:００\n  TRACK 03 AUDIO\n    INDEX 01 10:00:00\n"));
Eq("a cue index in full-width digits is left out", 2, wideCue?.Count ?? -1);
var wideTrack = Tried(() => ChapterFileParser.ParseCue("FILE \"b.m4b\" MP4\n  TRACK ０１ AUDIO\n    INDEX 01 00:00:00\n  TRACK ０２ AUDIO\n    INDEX 01 05:00:00\n"));
Eq("a cue track numbered in full-width digits keeps its index", 2, wideTrack?.Count ?? -1);
var longCue = Tried(() => ChapterFileParser.ParseCue("FILE \"b.m4b\" MP4\n  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    INDEX 01 99999999999999999999:00:00\n  TRACK 03 AUDIO\n    INDEX 01 10:00:00\n"));
Eq("a cue index too long for a number is left out", 2, longCue?.Count ?? -1);
var wideTxt = Tried(() => ChapterFileParser.ParseText("00:00:00 Intro\n٠٠:٠٥:٠٠ Arabic-Indic\n00:10:00 Two\n"));
Eq("a text line in Arabic-Indic digits is left out", 2, wideTxt?.Count ?? -1);
var wideOgm = Tried(() => ChapterFileParser.ParseText("CHAPTER01=00:00:00.000\nCHAPTER０２=00:10:00.000\nCHAPTER99999999999=00:20:00.000\nCHAPTER03=00:30:00.000\nCHAPTER03NAME=Third\nCHAPTER99999999999NAME=Long\n"));
Check("OGM lines in full-width digits or too long a number are left out", wideOgm is { Count: 2 } && wideOgm[1].Title == "Third", wideOgm is null ? "threw" : string.Join(",", wideOgm.Select(c => c.Title)));

// ---------------- TextMatch
Check("sim exact", TextMatch.Similarity("Project Hail Mary", "project hail mary") == 1);
Check("sim subtitle", TextMatch.Similarity("Dune", "Dune: Book One") > 0.9);
Check("sim different", TextMatch.Similarity("Dune", "The Martian") < 0.4);
Check("sim sequel is not the book", TextMatch.Similarity("Dune", "Dune Messiah") < 0.7, TextMatch.Similarity("Dune", "Dune Messiah").ToString());
Check("sim subtitle words", TextMatch.Similarity("Circe", "Circe A Novel") > 0.9);
Check("sim marked subtitle", TextMatch.Similarity("Leviathan Wakes", "Leviathan Wakes: The Expanse, Book 1") > 0.9);
Check("sim long titles compared fairly", TextMatch.Similarity(new string('x', 250), new string('y', 250)) < 0.05);
Check("author flip", TextMatch.AuthorSimilarity("Weir, Andy", new[] { "Andy Weir" }) == 1);
Check("author: a short first name still matches", TextMatch.AuthorSimilarity("Matt Dinniman", new[] { "Matthew Dinniman" }) > 0.75, TextMatch.AuthorSimilarity("Matt Dinniman", new[] { "Matthew Dinniman" }).ToString("0.000"));
// An automatic match is by the book's author: the title alone reaches the threshold for most pairs of authors.
void By(bool expected, string? wanted, params string[] authors) =>
    Check($"author: '{wanted}' {(expected ? "can be" : "isn't")} '{string.Join(", ", authors)}'", TextMatch.CanBeBy(wanted, authors) == expected, TextMatch.AuthorSimilarity(wanted, authors).ToString("0.00"));
By(false, "Danielle Steel", "Cecelia Ahern");
By(false, "Stephen King", "Joe Hill");
By(false, "King, Stephen", "Hill, Joe");
By(false, "Andy Weir", "Neil Gaiman", "Terry Pratchett");
By(true, "Cecelia Ahern", "Cecelia Ahern");
By(true, "Orwell, George", "George Orwell");
By(true, "JK Rowling", "J.K. Rowling");
By(true, "C.S. Lewis", "Clive Staples Lewis");
By(true, "P. D. James", "Phyllis Dorothy James");
By(true, "James, P. D.", "Phyllis Dorothy James");
By(true, "Tolkien", "J.R.R. Tolkien");
By(true, "Leo Tolstoy", "Lev Tolstoi");
By(true, "Fyodor Dostoevsky", "Fiodor Dostoïevski");
By(true, "Liu Cixin", "Cixin Liu");
By(true, "Neil Gaiman", "Terry Pratchett", "Neil Gaiman");
By(true, "Douglas Preston, Lincoln Child, John Doe", "Douglas Preston");
By(true, null, "Cecelia Ahern"); // not known: nothing says otherwise
By(true, "Danielle Steel");
By(true, "Various Authors", "Neil Gaiman");
By(true, "Unknown", "Neil Gaiman");
By(true, "Robert Silverberg", "Various Artists"); // an anthology, under its editor's name
By(false, "Stephen King", "Various Artists", "Joe Hill");
var good = TextMatch.Score("The Final Empire", "Brandon Sanderson", "The Final Empire", "Mistborn, Book 1", new[] { "Brandon Sanderson" });
var bad = TextMatch.Score("The Final Empire", "Brandon Sanderson", "The Well of Ascension", null, new[] { "Brandon Sanderson" });
Check("score ranks", good > 0.9 && bad < good - 0.2, $"{good} {bad}");
Check("accent", TextMatch.Similarity("Les Misérables", "Les Miserables") == 1);

// automatic matching (at the default threshold): the right book in, its neighbours out
var auto = new Jellyfin.Plugin.DogEar.Configuration.PluginConfiguration().MatchThreshold;
void Match(string name, bool expected, string title, string author, string candidate)
{
    var score = TextMatch.Score(title, author, candidate, null, new[] { author });
    Check($"{name} ('{title}' / '{candidate}')", score >= auto == expected, score.ToString("0.000"));
}

Match("'Series - Title' folder: the title after the dash", true, "Red Rising - Golden Son", "Pierce Brown", "Golden Son");
Match("'Series - Title' folder: not book 1 named after the series", false, "Red Rising - Golden Son", "Pierce Brown", "Red Rising");
Match("another volume number isn't the book", false, "The Primal Hunter 3", "Zogarth", "The Primal Hunter 4");
Match("the same volume is", true, "The Primal Hunter 3", "Zogarth", "The Primal Hunter 3");
Match("'Series 3' isn't book 1 named after the series", false, "Dungeon Crawler Carl 3", "Matt Dinniman", "Dungeon Crawler Carl");
Match("a sibling with different words isn't the book", false, "Harry Potter and the Goblet of Fire", "J.K. Rowling", "Harry Potter and the Order of the Phoenix");
Match("a sibling with different words isn't the book", false, "Children of Time", "Adrian Tchaikovsky", "Children of Ruin");
Match("still matched: a typo in the folder name", true, "Leviathon Wakes", "James S. A. Corey", "Leviathan Wakes");
Match("still matched: the series name in front of the candidate's title", true, "The Final Empire", "Brandon Sanderson", "Mistborn: The Final Empire");
Match("still matched: another country's title", true, "Harry Potter and the Philosopher's Stone", "J.K. Rowling", "Harry Potter and the Sorcerer's Stone");
Match("still matched: a number that is the title", true, "Fahrenheit 451", "Ray Bradbury", "Fahrenheit 451");
Match("still matched: a number that is the title", true, "Catch-22", "Joseph Heller", "Catch-22: 50th Anniversary Edition");
Check("still matched: subtitle words after a dash in the folder", TextMatch.Similarity("Circe - A Novel", "Circe") > 0.9);
Match("'Title - Series N' folder: the title before the dash", true, "Leviathan Wakes - The Expanse 1", "James S. A. Corey", "Leviathan Wakes");
Match("'Title - Series N' folder, a later book", true, "Caliban's War - The Expanse 2", "James S. A. Corey", "Caliban's War");
Match("'Series - N' isn't book 1 named after the series", false, "Dungeon Crawler Carl - 3", "Matt Dinniman", "Dungeon Crawler Carl");
Match("'Series - Book N' isn't either", false, "Dungeon Crawler Carl - Book 3 Part", "Matt Dinniman", "Dungeon Crawler Carl");
Match("a hyphenated series name before the dash", true, "Spider-Man - Forever Young", "Stefan Petrucha", "Forever Young");
Match("'Series 1' is book 1, named after the series", true, "Dungeon Crawler Carl 1", "Matt Dinniman", "Dungeon Crawler Carl");
Eq("html", "Para one.\n\nPara two & more", TextMatch.HtmlToText("<p>Para one.</p><p>Para two &amp; more</p>"));
Eq("html: markup alone is no text", (null, null, null), (TextMatch.HtmlToText("<p></p>"), TextMatch.HtmlToText("<p>&nbsp;</p><br/>"), TextMatch.HtmlToText(" ")));
Eq("html: a heading, a list and any line break end their line", "About\nOne\nTwo\nThree\nFour", TextMatch.HtmlToText("<h2>About</h2><ul><li>One</li><li>Two</li></ul>Three<BR clear=\"all\">Four"));
Eq("html: a block's opening tag, a rule and a list's end end the line before them too, once", "First.\n\nSecond.\nOne\nTwo\nAfter\nLast",
    TextMatch.HtmlToText("First.<p>Second.<ul>\n  <li>One\n  <li>Two</li>\n</ul>After<hr/>Last"));
Eq("html: a list's items on lines of their own aren't spread", "One\nTwo", TextMatch.HtmlToText("<ul>\n<li>One</li>\n<li>Two</li>\n</ul>"));
Eq("html: line breaks beside blocks: a blank line where a browser shows one", ("A\n\nOne", "A\nOne", "A\n\nB", "A\nB\n\nC"), (
    TextMatch.HtmlToText("A<br><br><ul><li>One</li></ul>"), TextMatch.HtmlToText("A<br><ul><li>One</li></ul>"),
    TextMatch.HtmlToText("<div>A</div><div><br></div><div>B</div>"), TextMatch.HtmlToText("A<br />\nB<br/>\n<br/>C")));
foreach (var typed in new[] { "Plain.", "Two\nlines\n\nand a gap", "The <p> tag", "Q&amp;A as typed", "I <3 a < b & c", "<b>Bold</b>", "&lt;", "<untitled> & \u2028 more" })
{
    Eq($"a description typed where tags were shown as text: shown as typed: {typed}", typed, TextMatch.PlainText(TextMatch.FromPlainText(" " + typed + "\n", "The &lt;b&gt; tag")));
}

Eq("a description in HTML put in the dialog, over a plain one, one in HTML and none: kept as HTML", ("<p>One</p><p>Two &amp; three</p>", "<p>One</p>", "<p>One</p>"), (
    TextMatch.FromPlainText("<p>One</p><p>Two &amp; three</p>", "Q&amp;A <3"), TextMatch.FromPlainText("<p>One</p>", "<p>Other &amp; more</p>"), TextMatch.FromPlainText("<p>One</p>", null)));
Eq("html: a comment, and a tag with a sign like a tag's in an attribute, go whole", ("Hi", "Cute story"), (
    TextMatch.HtmlToText("<p>Hi</p><!-- <b>x</b>\n<p>y -->"), TextMatch.HtmlToText("<p>Cute <img src='a>b' alt=\"<3\">story</p>")));
Eq("html: a sign like a tag's in the value of a tag that ends a line, of a link, with spaces, and one that holds tags", ("Text", "Text", "Read it", "Read it", "One\nTwo"), (
    TextMatch.HtmlToText("<p title=\"a > b\">Text</p>"), TextMatch.PlainText("<p title=\"a > b\">Text"), TextMatch.PlainText("Read <a title = 'a > b'>it</a>"),
    TextMatch.PlainText("Read <a title=\"<b>x</b> > y\">it</a>"), TextMatch.HtmlToText("One<br data-x=\"1 > 0\"/>Two")));
Eq("html: a value that holds a sign like a tag's and then a tag, and one with quotes in it", ("Read it now", "Read it now"), (
    TextMatch.PlainText("Read <a title=\"Home > <i>Dune</i>\" href=\"u\">it</a> now"), TextMatch.PlainText("Read <a title='The \"Great\" <b>War</b>' href=\"u\">it</a> now")));
Eq("html: a value whose last quote is missing takes no text with it", ("Read more about the \"great\" war now", "One and two", "Para"), (
    TextMatch.PlainText("<a href=\"x>Read more</a> about the \"great\" war <b>now</b>"), TextMatch.PlainText("<a href=\"x>One</a> and <a href=\"y\">two</a>"), TextMatch.PlainText("<p class=\"x>Para</p>")));
Eq("html: a value with a sign like a tag's and no space after it, one that holds a tag so too, and a missing quote before a later one that could end a value", ("Read it now", "Read it now", "Vinyl the 12\" single is out"), (
    TextMatch.PlainText("Read <a title=\"a > b\"href=\"u\">it</a> now"), TextMatch.PlainText("Read <a title=\"a <b>x</b>\"href=\"u\">it</a> now"), TextMatch.PlainText("<a href=\"x>Vinyl</a> the 12\" single is <b>out</b>")));
Eq("html: a missing quote before a later value that starts as an attribute does takes no text with it", ("Read more about it now", "Read more it now"), (
    TextMatch.PlainText("<a href=\"x>Read more</a> about <a href=\"page=2\">it</a> now"), TextMatch.PlainText("<p class=\"x>Read</p> more <a title=\"E=mc2\" href=\"u\">it</a> now").Replace("\n", " ", StringComparison.Ordinal).Replace("  ", " ", StringComparison.Ordinal)));
var longTag = System.Diagnostics.Stopwatch.StartNew();
TextMatch.PlainText("<p>" + string.Concat(Enumerable.Repeat("<a =\"", 20_000)) + "<p " + string.Concat(Enumerable.Repeat("= ' x=\" ", 20_000)));
Check("html: one full of quotes that are never closed takes no time", longTag.ElapsedMilliseconds < 5000, longTag.ElapsedMilliseconds + " ms");
Eq("a description typed: a plain one kept plain, one left as shown as it was, an empty one none", ("A < b & c", "<p>One\r\ntwo</p>", null, null), (
    TextMatch.FromPlainText("A < b & c", null), TextMatch.FromPlainText("One\ntwo", "<p>One\r\ntwo</p>"), TextMatch.FromPlainText(" ", ""), TextMatch.FromPlainText(null, "<p></p>")));
Eq("a description with a sign like a tag's before its HTML: all its words", "For ages <3 and up, a < b. Great fun", TextMatch.PlainText("For ages <3 and up, a < b. <b>Great</b> fun"));
Eq("a description with HTML shown as text", "Best & brightest\n\nA site", TextMatch.PlainText("<p><b>Best</b> &amp; brightest</p><P class=\"x\">A <a href=\"https://example.org\">site</a></P>"));
Eq("a plain description shown as it is", "I <3 books, a < b > c,  and <untitled>\r\n Line 2", TextMatch.PlainText("I <3 books, a < b > c,  and <untitled>\r\n Line 2"));
Eq("a plain description's entities shown as their signs", "It\u2019s Q&A; <untitled>", TextMatch.PlainText("It&rsquo;s Q&amp;A; <untitled>"));
Eq("a description of markup alone, and none", (null, null, ""), (TextMatch.PlainText("<p></p>"), TextMatch.PlainText(null), TextMatch.PlainText("")));

// ---------------- SidecarText: a chapter file's letters
byte[] In(int codePage, string text) => (System.Text.CodePagesEncodingProvider.Instance.GetEncoding(codePage) ?? System.Text.Encoding.GetEncoding(codePage)).GetBytes(text);
void Letters(string what, int codePage, params string[] titles)
{
    var cue = "PERFORMER \"Some Author\"\r\nFILE \"Some Book.mp3\" MP3\r\n" + string.Concat(titles.Concat(["Chapter 2", "Chapter 3"]).Select((t, i) => $"  TRACK {i + 1:00} AUDIO\r\n    TITLE \"{t}\"\r\n    INDEX 01 {i * 9:00}:00:00\r\n"));
    Eq("side-car letters: " + what, cue, SidecarText.Decode(In(codePage, cue)));
}

Letters("UTF-8", 65001, "L’été – Глава");
Letters("English quotes and dashes alone", 1252, "The King’s Road", "Part One – Dawn", "“Home”");
Letters("one French title", 1252, "Où est Hélène");
Letters("Italian titles, few letters, which look Eastern", 1252, "La città", "Perché");
Letters("German", 1252, "Zwölf", "Größe", "Über den Wolken", "Schönheit", "Der Schlüssel", "Mädchen", "Früher", "Nächte");
Letters("Polish", 1250, "Żółw", "Światło", "Miłość", "Gęś", "Część druga", "Początek", "Książę", "Śmierć");
Letters("Slovak, with letters Windows-1252 leaves undefined", 1250, "Piata časť", "Kôň", "Dážď", "Smrť", "Šťastie");
Letters("Icelandic words that are two letters outside ASCII", 1252, "Hvar ert þú", "Þá kom hann", "Og þó", "Kafli 4");
Letters("...and nothing else", 1252, "Þú", "Óð", "Áð", "Þó", "Þá");
Letters("Chinese beside Latin letters", 936, "第1章Harry的生日", "第2章Ron来了", "第3章Hermione的书");
Letters("Japanese beside Latin letters", 932, "Tシャツの日", "DVDを見る", "Aクラス", "CDショップ");
Letters("...or start with three", 1252, "Óþægindi", "Hús", "Köttur", "Sólarljós");
Letters("Spanish signs in a row", 1252, "¡¡¡Gol!!!", "Ángel", "Corazón");
Letters("...questions too", 1252, "¿¿¿Qué???", "Corazón");
Letters("Danish with a letter drawn out", 1252, "Åååh nej");
Letters("...Portuguese", 1252, "Café Café", "Ãããh nei");
Letters("...Spanish", 1252, "Adiós", "Canción Adiós", "Nr 1 Òòòh!");
Letters("a sign typed three times", 1252, "Pão João", "Nr 1 ²²²", "Pão João");
Letters("Icelandic with a unit", 1252, "Dauði", "9 m³");
Letters("a short Czech list", 1250, "Příští den", "Bouře", "Dům u lesa", "Setkání");
Letters("Polish in capitals", 1250, "PÓŹNY WIECZÓR", "ŻÓŁTY LIŚĆ");
Letters("Japanese numbered chapters in EUC-JP", 51932, Enumerable.Range(1, 20).Select(i => $"第{i}章").ToArray());
var pasted = In(1252, "00:00:00 Hús\n00:10:00 Dauði\n00:20:00 ").Concat("“Endir”\n"u8.ToArray()).ToArray();
Check("side-car letters: one title pasted in as UTF-8 leaves the others as they are", SidecarText.Decode(pasted).Contains("Dauði"), SidecarText.Decode(pasted));
Letters("one Russian title", 1251, "Глава первая");
Letters("Russian", 1251, "Глава первая", "Эпилог", "Дорога домой");
Letters("Greek", 1253, "Το ταξίδι", "Η θάλασσα", "Πρόλογος");
Letters("one Western word over and over", 1252, Enumerable.Range(1, 12).Select(i => "Leçon " + i).ToArray());
Letters("...another, a quote typed as an accent", 1252, Enumerable.Range(1, 12).Select(i => "The King´s Road " + i).ToArray());
Letters("a Catalan title that looks like DOS letters", 1252, "Cançó");
Letters("Dutch", 1252, "Nummer één", "Tweeëntwintig", "België", "Drieëndertig", "Ideeën", "Zeeën", "Coördinatie", "Reünie", "Financiën");
Letters("Icelandic, which looks Central European", 1252, "Ísland", "Hús", "Köttur", "Sólarljós", "Nótt", "Dauði", "Æska", "Ströndin");
Letters("Ukrainian, one word over and over", 1251, Enumerable.Range(1, 20).Select(i => "Розділ " + i).ToArray());
Letters("Turkish", 1254, "Birinci bölüm", "Güneş", "Işık", "Çığlık", "Gölge", "Yağmur", "Şehir", "Dağ");
Letters("Lithuanian", 1257, "Žiema", "Širdis", "Ąžuolas", "Šeima", "Kelionė", "Mėnulis", "Paukščių takas", "Žodžiai", "Ežeras");
Letters("French, an accented letter that is a word, in quotes", 1252, "‹ À › Paris", "Été", "À Lyon", "« Où »");
Letters("Chinese numbered chapters", 936, Enumerable.Range(1, 20).Select(i => $"第{i}章").ToArray());
Letters("...in the other script", 950, Enumerable.Range(1, 20).Select(i => $"第{i}章").ToArray());
Letters("Japanese numbered parts", 932, Enumerable.Range(1, 20).Select(i => $"第{i}話").ToArray());
Letters("Japanese numbered chapters", 932, Enumerable.Range(1, 20).Select(i => $"第{i}章").ToArray());
Letters("Japanese", 932, "はじまり", "旅立ち", "海辺のカフカ", "終わり", "第一章", "雪国");
var utf16 = "00:00:00 Été";
Eq("side-car letters: a byte order mark says which", (utf16, utf16), (SidecarText.Decode([0xFF, 0xFE, .. System.Text.Encoding.Unicode.GetBytes(utf16)]), SidecarText.Decode([0xEF, 0xBB, 0xBF, .. System.Text.Encoding.UTF8.GetBytes(utf16)])));

// ---------------- RenameTracker.Match
var k1 = Guid.NewGuid(); var k2 = Guid.NewGuid(); var k3 = Guid.NewGuid();
var cands = new List<(Guid Id, FileKey Key)> { (k1, new FileKey(100, "a.mp3")), (k2, new FileKey(200, "b.mp3")), (k3, new FileKey(200, "c.mp3")) };
Eq("match exact", (Guid?)k1, RenameTracker.Match(cands, new FileKey(100, "renamed.mp3")));
Eq("match exact name among same size", (Guid?)k3, RenameTracker.Match(cands, new FileKey(200, "c.mp3")));
Eq("match ambiguous size", (Guid?)null, RenameTracker.Match(cands, new FileKey(200, "zzz.mp3")));
Eq("match none", (Guid?)null, RenameTracker.Match(cands, new FileKey(300, "a.mp3")));

// ---------------- Inject()
var html = "<html><head><title>Jellyfin</title></head><body></body></html>";
var injected = WebClientInjectionStartupFilter.Inject(html, "1.0.0.0");
Check("inject before head", injected.Contains("audiobooks.js?v=1.0.0.0\"></script></head>"));
Eq("inject idempotent", injected, WebClientInjectionStartupFilter.Inject(injected, "1.0.0.0"));
var withBundles = "<html><head><title>J</title><script defer=\"defer\" src=\"main.jellyfin.bundle.js\"></script></head><body></body></html>";
var beforeBundles = WebClientInjectionStartupFilter.Inject(withBundles, "2");
Check("inject before jellyfin-web's own scripts", beforeBundles.IndexOf("audiobooks.js?v=2", StringComparison.Ordinal) < beforeBundles.IndexOf("main.jellyfin.bundle.js", StringComparison.Ordinal));
Check("inject the player first", injected.IndexOf("Client/player.js?v=1.0.0.0", StringComparison.Ordinal) is var playerAt && playerAt > 0 && playerAt < injected.IndexOf("Client/audiobooks.js", StringComparison.Ordinal));
Check("inject ignores scripts in body", WebClientInjectionStartupFilter.Inject("<html><head></head><body><script src=x></script></body></html>", "3").Contains("</script></head>"));

// ---------------- InjectConfig()
var cfgJson = "{\"themes\":[],\"plugins\":[\"htmlAudioPlayer/plugin\",\"syncPlay/plugin\"]}";
var cfgOut = WebClientInjectionStartupFilter.InjectConfig(cfgJson);
var cfgPlugins = System.Text.Json.JsonDocument.Parse(cfgOut).RootElement.GetProperty("plugins").EnumerateArray().Select(e => e.GetString()).ToList();
Check("config: the player added after jellyfin's plugins", cfgPlugins.SequenceEqual(new[] { "htmlAudioPlayer/plugin", "syncPlay/plugin", "DogEarPlayer" }), string.Join(",", cfgPlugins));
Check("config: other settings kept", System.Text.Json.JsonDocument.Parse(cfgOut).RootElement.TryGetProperty("themes", out _));
Eq("config: added once", cfgOut, WebClientInjectionStartupFilter.InjectConfig(cfgOut));
Eq("config: unreadable left alone", "{not json", WebClientInjectionStartupFilter.InjectConfig("{not json"));
Eq("config: no plugin list left alone", "{\"themes\":[]}", WebClientInjectionStartupFilter.InjectConfig("{\"themes\":[]}"));

// ---------------- the edited files' ETag
var tagA = WebClientInjectionStartupFilter.EntityTag(System.Text.Encoding.UTF8.GetBytes("<html>a</html>"));
Check("etag: weak (a compressed copy is byte-different), dogear-, from the bytes", System.Text.RegularExpressions.Regex.IsMatch(tagA, "^W/\"dogear-[0-9a-f]{16}\"$") && tagA != WebClientInjectionStartupFilter.EntityTag(System.Text.Encoding.UTF8.GetBytes("<html>b</html>")), tagA);
bool NoneMatch(string header) => WebClientInjectionStartupFilter.NoneMatchHas(header, tagA);
Check("if-none-match: lists, tabs, a comma inside a tag, the same tag sent strong, *; junk and bare tags match nothing",
    NoneMatch("\t\"a,b\" ,\t" + tagA) && NoneMatch(" " + tagA[2..]) && NoneMatch("*")
    && !NoneMatch("junk, " + tagA) && !NoneMatch("\"open") && !NoneMatch(tagA[3..^1]) && !NoneMatch(string.Empty));

// ---------------- 1.8.1 review: what devices send to the log
// 1.8.2: Jellyfin's home section order (jellyfin-web: homesection{i} || default(i))
Check("1.8.2 home order: nothing stored = Jellyfin's defaults", string.Join(",", Jellyfin.Plugin.DogEar.Library.HomeLayout.Resolve(Array.Empty<(int, string)>())) == "smalllibrarytiles,resume,resumeaudio,resumebook,livetv,nextup,latestmedia,none,none,none");
Check("1.8.2 home order: stored slots win, lower case; out-of-range slots ignored", string.Join(",", Jellyfin.Plugin.DogEar.Library.HomeLayout.Resolve(new[] { (2, "None"), (5, "ResumeAudio"), (12, "LatestMedia"), (-1, "Resume") })) == "smalllibrarytiles,resume,none,resumebook,livetv,resumeaudio,latestmedia,none,none,none");
var gate = new Jellyfin.Plugin.DogEar.Api.RateGate(TimeSpan.FromMinutes(1));
var t0 = new DateTime(2026, 11, 30, 12, 0, 0, DateTimeKind.Utc);
var (gateUser, gateOther) = (Guid.NewGuid(), Guid.NewGuid());
Check("diagnostics: one report per device a minute",
    gate.TryPass(gateUser, "phone", t0) && !gate.TryPass(gateUser, "phone", t0.AddSeconds(30)) && gate.TryPass(gateUser, "tablet", t0.AddSeconds(30)) && gate.TryPass(gateUser, "phone", t0.AddSeconds(61)));
var gateNamed = Enumerable.Range(0, 20).Count(n => gate.TryPass(gateUser, "named " + n, t0.AddSeconds(200)));
Check("diagnostics: ten of a user's devices a minute, whatever a client calls itself; another user's still pass, and the user's a minute later",
    gateNamed == Jellyfin.Plugin.DogEar.Api.RateGate.DevicesPerUser && gate.TryPass(gateOther, "named 1", t0.AddSeconds(200)) && gate.TryPass(gateUser, "named 19", t0.AddSeconds(261)), gateNamed.ToString());
Eq("log text: control characters blanked (no forged log lines)", "a b  c x", Jellyfin.Plugin.DogEar.Api.LogText.Clean("a\nb\r\tc\u0007x", 100));
Eq("log text: capped", "abc", Jellyfin.Plugin.DogEar.Api.LogText.Clean("abcdef", 3));
Check("log text: capped without splitting a character (half of one isn't text)", Jellyfin.Plugin.DogEar.Api.LogText.Clean("ab😀c", 3) == "ab" && Jellyfin.Plugin.DogEar.Api.LogText.Clean("ab😀c", 4) == "ab😀");
Check("log text: null stays null", Jellyfin.Plugin.DogEar.Api.LogText.Clean(null, 3) is null);

// ---------------- the low findings of the server reviews (dogear-bug-server-review-low, -0-9-8-low)
// A one-file book named by a title in Chinese: Linux takes 255 bytes a name, and 150 characters came to 450.
var longName = FfTools.SafeFileName(string.Concat(Enumerable.Repeat("三体", 100)));
Check("safe file name: short enough in bytes too, whole characters", System.Text.Encoding.UTF8.GetByteCount(longName) is > 190 and <= 200 && longName.All(c => c is '三' or '体'), longName.Length.ToString());
var cutName = FfTools.SafeFileName(new string('a', 149) + "😀 and more");
Check("safe file name: cut without splitting a character", cutName == new string('a', 149), cutName.Length.ToString());
Eq("safe file name: a short one as it is", "Dune_ Messiah", FfTools.SafeFileName("Dune: Messiah"));
// The page's player takes at most 120 s of a fixed rewind; the server's own plans took whatever was typed.
Check("fixed rewind: at most what the page's player takes", SmartRewind.Seconds(TimeSpan.FromHours(1), false, 600) == 120 && SmartRewind.Seconds(TimeSpan.FromHours(1), false, 120) == 120 && SmartRewind.Seconds(TimeSpan.FromHours(1), false, -5) == 0);
// Math.Abs(int.MinValue) throws, and the offset is a query's.
string ZoneOf(int offset) { try { return ListeningStats.Zone(null, offset).Id; } catch (OverflowException) { return "threw"; } }
Check("stats: an offset out of range is UTC, the smallest number too", ZoneOf(int.MinValue) == "UTC" && ZoneOf(int.MaxValue) == "UTC" && ZoneOf(-840) != "UTC", ZoneOf(int.MinValue));
// A tool that warns a lot before it fails: the first 16,000 characters were kept, and its reason was lost.
var (warnedCode, _, warnedErr) = await FfTools.RunAsync("sh", new[] { "-c", "i=0; while [ $i -lt 2000 ]; do echo \"warning $i: a timestamp isn't right\" >&2; i=$((i+1)); done; echo 'the reason' >&2; exit 3" }, null, default);
Check("tools' errors: the last of them is kept, where the reason is", warnedCode == 3 && warnedErr.TrimEnd().EndsWith("the reason", StringComparison.Ordinal) && warnedErr.Length < 40_000, $"{warnedCode} {warnedErr.Length} {warnedErr.TrimEnd().Split('\n')[^1]}");

// ---------------- tools fed and read through pipes (Combine, a book in mixed formats)
// The bytes of a tool's output as they are, into another tool's input: more than a pipe holds, and no text.
{
    async Task Copy(string exe, string[] args, Stream to, CancellationToken token)
    {
        var (code, text, _) = await FfTools.RunAsync(exe, args, null, token, read: (from, t) => from.CopyToAsync(to, t));
        if (code != 0 || text.Length > 0) { throw new InvalidOperationException($"{code} {text}"); }
    }

    var bytes = Enumerable.Range(0, 1_000_000).Select(i => (byte)(i * 31 >> 3)).ToArray();
    var source = Path.GetTempFileName();
    var copy = Path.GetTempFileName();
    File.WriteAllBytes(source, bytes);
    var (fedCode, _, _) = await FfTools.RunAsync("sh", new[] { "-c", "cat > \"$0\"", copy }, null, default, feed: async (to, t) =>
    {
        await Copy("cat", new[] { source }, to, t);
        await Copy("cat", new[] { source }, to, t);
    });
    Check("tools by pipe: one tool's output into another's input, twice, byte for byte", fedCode == 0 && File.ReadAllBytes(copy).SequenceEqual(bytes.Concat(bytes)), $"{fedCode} {new FileInfo(copy).Length}");

    // Read and fed at once: neither end holds more than a pipe does.
    using (var through = new MemoryStream())
    {
        var (bothCode, _, _) = await FfTools.RunAsync("cat", Array.Empty<string>(), null, default, read: (from, t) => from.CopyToAsync(through, t), feed: async (to, t) => await to.WriteAsync(bytes, t));
        Check("tools by pipe: one fed and read at the same time, byte for byte", bothCode == 0 && through.ToArray().SequenceEqual(bytes), $"{bothCode} {through.Length}");
    }

    // Within a time that says it wasn't waited for: an answer, or what it threw.
    async Task<string> Outcome(Func<CancellationToken, Task<(int Code, string Stdout, string Stderr)>> run, CancellationToken token = default)
    {
        try { var (code, _, err) = await run(token).WaitAsync(TimeSpan.FromSeconds(10)); return $"{code} {err.Trim()}"; }
        catch (Exception ex) { return ex is OperationCanceledException ? "cancelled" : ex.GetType().Name + " " + ex.Message; }
    }

    Eq("tools by pipe: one that ends before it has taken its input gives its own code and error", "7 no space",
        await Outcome(token => FfTools.RunAsync("sh", new[] { "-c", "echo 'no space' >&2; exit 7" }, null, token, feed: (to, t) => Copy("cat", new[] { source }, to, t))));
    var unfed = await Outcome(token => FfTools.RunAsync("true", Array.Empty<string>(), null, token, feed: (to, t) => Copy("cat", new[] { source }, to, t)));
    Check("tools by pipe: one that ends well without its input isn't taken for done", unfed.StartsWith("IOException", StringComparison.Ordinal), unfed);
    var pid = Path.GetTempFileName();
    var failed = await Outcome(token => FfTools.RunAsync("sh", new[] { "-c", "echo $$ > \"$0\"; trap '' TERM; cat > /dev/null; sleep 60", pid }, null, token, feed: async (to, t) =>
    {
        for (var w = 0; w < 100 && new FileInfo(pid).Length == 0; w++) { await Task.Delay(20, t); }
        throw new InvalidOperationException("the feed's own");
    }));
    Check("tools by pipe: a feed that fails stops the tool, and its reason is kept", failed == "InvalidOperationException the feed's own" && !Directory.Exists("/proc/" + File.ReadAllText(pid).Trim()), failed);
    async Task<string> Cancelled(Func<Stream, CancellationToken, Task>? read = null, Func<Stream, CancellationToken, Task>? feed = null)
    {
        using var stop = new CancellationTokenSource(TimeSpan.FromMilliseconds(300));
        return await Outcome(token => FfTools.RunAsync("sleep", new[] { "60" }, null, token, read, feed), stop.Token);
    }

    Eq("tools by pipe: cancelled, one read that gives nothing", "cancelled", await Cancelled(read: (from, t) => from.CopyToAsync(Stream.Null, t)));
    Eq("tools by pipe: one whose feed fails while it is read is stopped, with that reason", "InvalidOperationException the feed's own", await Outcome(token => FfTools.RunAsync("sleep", new[] { "60" }, null, token,
        read: (from, t) => from.CopyToAsync(Stream.Null, t), feed: (_, _) => Task.FromException(new InvalidOperationException("the feed's own")))));
    Eq("tools by pipe: cancelled, one fed that takes nothing", "cancelled", await Cancelled(feed: async (to, t) => await to.WriteAsync(bytes, t)));

    foreach (var file in new[] { source, copy, pid }) { File.Delete(file); }
}

// ---------------- Plugin DLL references
using (var fs = File.OpenRead("../../Jellyfin.Plugin.DogEar/bin/Release/net10.0/Jellyfin.Plugin.DogEar.dll"))
using (var pe = new PEReader(fs))
{
    var md = pe.GetMetadataReader();
    var refs = md.AssemblyReferences.Select(h => md.GetAssemblyReference(h)).Select(r => md.GetString(r.Name) + " " + r.Version).ToList();
    Console.WriteLine("References: " + string.Join(", ", refs.Where(r => !r.StartsWith("System") && !r.StartsWith("Microsoft"))));
    Check("refs 12.0", refs.Where(r => r.StartsWith("MediaBrowser") || r.StartsWith("Jellyfin")).All(r => r.EndsWith(" 12.0.0.0")));
    var resources = md.ManifestResources.Select(h => md.GetString(md.GetManifestResource(h).Name)).ToList();
    Console.WriteLine("Resources: " + string.Join(", ", resources));
    Check("resources", resources.Count == 5 && resources.Any(r => r.EndsWith("jellyfin-fallback.css", StringComparison.Ordinal)) && resources.Any(r => r.EndsWith("Web.player.js", StringComparison.Ordinal)));
}

// ---------------- Live middleware test with Kestrel, gzip and a BaseUrl
var webRoot = Directory.CreateTempSubdirectory().FullName;
var bigHtml = "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>Jellyfin</title>" + new string(' ', 5000) + "</head><body><div id=\"reactRoot\"></div></body></html>";
File.WriteAllText(Path.Combine(webRoot, "index.html"), bigHtml);
File.WriteAllText(Path.Combine(webRoot, "main.js"), "console.log(1)");
File.WriteAllText(Path.Combine(webRoot, "config.json"), "{\"plugins\":[\"htmlAudioPlayer/plugin\"]," + new string(' ', 3000) + "\"servers\":[]}");

var builder = WebApplication.CreateBuilder();
builder.Logging.ClearProviders();
builder.WebHost.UseUrls("http://127.0.0.1:18096");
builder.Services.AddResponseCompression(o => o.EnableForHttps = true);
builder.Services.AddTransient<IStartupFilter, WebClientInjectionStartupFilter>();
builder.Services.AddSingleton(typeof(Microsoft.Extensions.Logging.ILogger<>), typeof(NullLogger<>));
var app = builder.Build();
app.Map("/jf", main =>
{
    main.UseResponseCompression();
    main.UseDefaultFiles(new DefaultFilesOptions { FileProvider = new PhysicalFileProvider(webRoot), RequestPath = "/web" });
    main.UseStaticFiles(new StaticFileOptions { FileProvider = new PhysicalFileProvider(webRoot), RequestPath = "/web" });
});
// 1.8.1: a page whose own handler fails (the rest of Jellyfin's pipeline) must stay an error, not become an empty page.
app.Map("/broken/web/index.html", b => b.Run(_ => throw new InvalidOperationException("Jellyfin's own failure")));
// The page and config.json with a Vary of another header whose name holds "Accept-Encoding".
app.Map("/varied/web/index.html", b => b.Run(async c =>
{
    c.Response.ContentType = "text/html";
    c.Response.Headers.Vary = "X-Accept-Encoding-Hint";
    await c.Response.WriteAsync(bigHtml);
}));
app.Map("/varied/web/config.json", b => b.Run(async c =>
{
    c.Response.ContentType = "application/json";
    c.Response.Headers.Vary = "X-Accept-Encoding-Hint";
    await c.Response.WriteAsync(File.ReadAllText(Path.Combine(webRoot, "config.json")));
}));
await app.StartAsync();
using (var http = new HttpClient(new HttpClientHandler { AutomaticDecompression = DecompressionMethods.None }))
{
    async Task<(HttpResponseMessage Resp, string Body, byte[] Raw)> Load(string path, string? acceptEncoding, string? ifNoneMatch = null, (string Name, string Value)? extra = null)
    {
        var req = new HttpRequestMessage(HttpMethod.Get, "http://127.0.0.1:18096" + path);
        if (extra is { } header)
        {
            req.Headers.TryAddWithoutValidation(header.Name, header.Value);
        }

        if (acceptEncoding is not null)
        {
            req.Headers.TryAddWithoutValidation("Accept-Encoding", acceptEncoding);
        }

        if (ifNoneMatch is not null)
        {
            req.Headers.TryAddWithoutValidation("If-None-Match", ifNoneMatch);
        }

        var resp = await http.SendAsync(req);
        var raw = await resp.Content.ReadAsByteArrayAsync();
        var coding = string.Join(",", resp.Content.Headers.ContentEncoding);
        using var input = new MemoryStream(raw);
        using Stream decoded = coding == "br" ? new System.IO.Compression.BrotliStream(input, System.IO.Compression.CompressionMode.Decompress)
            : coding == "gzip" ? new System.IO.Compression.GZipStream(input, System.IO.Compression.CompressionMode.Decompress) : input;
        using var reader = new StreamReader(decoded);
        return (resp, reader.ReadToEnd(), raw);
    }

    string CodingOf(HttpResponseMessage r) => string.Join(",", r.Content.Headers.ContentEncoding);
    string TagOf(HttpResponseMessage r) => r.Headers.ETag?.ToString() ?? string.Empty;
    bool Varies(HttpResponseMessage r) => r.Headers.Vary.Contains("Accept-Encoding", StringComparer.OrdinalIgnoreCase);
    // Sent with its length, unless compressed (chunked, as Jellyfin's own compression sends it). Read from
    // TransferEncodingChunked: once the body is read, HttpClient fills ContentLength in from it, sent or not.
    bool Sized(HttpResponseMessage r) => r.Headers.TransferEncodingChunked != true || CodingOf(r).Length > 0;

    foreach (var path in new[] { "/jf/web/", "/jf/web/index.html" })
    {
        var (resp, body, raw) = await Load(path, "gzip, br", "\"abc\"");
        Eq("status " + path, HttpStatusCode.OK, resp.StatusCode);
        Check("injected " + path, body.Contains("../Audiobooks/Client/audiobooks.js") && body.Contains("<div id=\"reactRoot\">"), body.Length.ToString());
        Check("not chunked unless compressed (a compressed page goes out chunked, as Jellyfin's own does) " + path, Sized(resp), $"chunked {resp.Headers.TransferEncodingChunked} [{CodingOf(resp)}]");
        Check("Brotli where the device takes br (Jellyfin's compression), with a weak dogear- ETag and Vary " + path,
            CodingOf(resp) == "br" && raw.Length * 3 < System.Text.Encoding.UTF8.GetByteCount(body) && System.Text.RegularExpressions.Regex.IsMatch(TagOf(resp), "^W/\"dogear-[0-9a-f]{16}\"$") && Varies(resp),
            $"{CodingOf(resp)} {TagOf(resp)} {raw.Length} of {body.Length}");
    }

    var page = await Load("/jf/web/", "gzip, br");
    var etag = TagOf(page.Resp);
    var gz = await Load("/jf/web/", "gzip, deflate");
    Check("gzip where the device takes gzip and not br: the same page and ETag", CodingOf(gz.Resp) == "gzip" && gz.Body == page.Body && TagOf(gz.Resp) == etag && Varies(gz.Resp), CodingOf(gz.Resp));
    var plain = await Load("/jf/web/", null);
    var refused = await Load("/jf/web/", "identity;q=1, gzip;q=0.5");
    Check("plain where the device takes neither (or prefers identity): the same page and ETag, not chunked",
        new[] { plain, refused }.All(p => CodingOf(p.Resp) == string.Empty && p.Body == page.Body && TagOf(p.Resp) == etag && Sized(p.Resp)),
        $"[{CodingOf(plain.Resp)}] [{CodingOf(refused.Resp)}] chunked {plain.Resp.Headers.TransferEncodingChunked} {refused.Resp.Headers.TransferEncodingChunked}");
    var reload = await Load("/jf/web/", "gzip, br", etag);
    Check("a reload with the page's ETag gets a 304: no body, the ETag, Vary", reload.Resp.StatusCode == HttpStatusCode.NotModified && reload.Raw.Length == 0 && TagOf(reload.Resp) == etag && Varies(reload.Resp), $"{reload.Resp.StatusCode} {reload.Raw.Length}");
    var listed = await Load("/jf/web/index.html", "br", "\"older\", " + etag);
    var any = await Load("/jf/web/", null, "*");
    Check("If-None-Match read as a list, weakly, and \"*\"", listed.Resp.StatusCode == HttpStatusCode.NotModified && any.Resp.StatusCode == HttpStatusCode.NotModified, $"{listed.Resp.StatusCode} {any.Resp.StatusCode}");

    var cfgFile = await Load("/jf/web/config.json", "gzip, br");
    Check("config.json served with the player", cfgFile.Resp.StatusCode == HttpStatusCode.OK && cfgFile.Body.Contains("\"DogEarPlayer\"") && cfgFile.Body.Contains("htmlAudioPlayer/plugin"), cfgFile.Body.Length.ToString());
    Check("config.json not chunked unless compressed", Sized(cfgFile.Resp), $"chunked {cfgFile.Resp.Headers.TransferEncodingChunked} [{CodingOf(cfgFile.Resp)}]");
    var cfgTag = TagOf(cfgFile.Resp);
    var cfgReload = await Load("/jf/web/config.json", "gzip, br", cfgTag);
    Check("config.json: compressed, its own ETag, and a 304 on a reload", CodingOf(cfgFile.Resp) == "br" && cfgTag.StartsWith("W/\"dogear-", StringComparison.Ordinal) && cfgTag != etag && cfgReload.Resp.StatusCode == HttpStatusCode.NotModified, $"{CodingOf(cfgFile.Resp)} {cfgTag} {cfgReload.Resp.StatusCode}");

    // all-bug-index-range-head, as Home Load Probe, Web Client Fixes and Server Control Interface fixed theirs: a Range
    // request, or a precondition judged against the unedited file, must not get Jellyfin's file without DogEar.
    foreach (var (path, marker) in new[] { ("/jf/web/index.html", "../Audiobooks/Client/audiobooks.js"), ("/jf/web/config.json", "\"DogEarPlayer\"") })
    {
        var whole = await Load(path, null);
        var ranged = await Load(path, null, extra: ("Range", "bytes=0-99"));
        var rangedBr = await Load(path, "br", extra: ("Range", "bytes=0-99"));
        var ifRange = await Load(path, null, extra: ("If-Range", "Mon, 01 Jan 1990 00:00:00 GMT"));
        Check("a Range request gets the whole edited file (200), not part of the unedited one, and no Accept-Ranges " + path,
            new[] { ranged, rangedBr, ifRange }.All(p => p.Resp.StatusCode == HttpStatusCode.OK && p.Body == whole.Body && p.Body.Contains(marker) && TagOf(p.Resp) == TagOf(whole.Resp) && !p.Resp.Headers.AcceptRanges.Any())
            && !whole.Resp.Headers.AcceptRanges.Any(),
            $"{ranged.Resp.StatusCode} {ranged.Raw.Length} B [{string.Join(",", ranged.Resp.Headers.AcceptRanges)}], br {rangedBr.Resp.StatusCode} {CodingOf(rangedBr.Resp)}, plain [{string.Join(",", whole.Resp.Headers.AcceptRanges)}]");
        var unmodified = await Load(path, null, extra: ("If-Unmodified-Since", "Mon, 01 Jan 1990 00:00:00 GMT"));
        var anyTag = await Load(path, null, extra: ("If-Match", "*"));
        Check("If-Unmodified-Since isn't judged against the unedited file's date (the edited one has none), and If-Match * passes: the edited file " + path,
            new[] { unmodified, anyTag }.All(p => p.Resp.StatusCode == HttpStatusCode.OK && p.Body == whole.Body && TagOf(p.Resp) == TagOf(whole.Resp)),
            $"{unmodified.Resp.StatusCode} {anyTag.Resp.StatusCode}");
        var ownTag = await Load(path, null, extra: ("If-Match", TagOf(whole.Resp)));
        Check("If-Match with the edited file's weak tag: 412, as no tag compared strongly matches a weak one (RFC 9110 13.1.1) " + path,
            ownTag.Resp.StatusCode == HttpStatusCode.PreconditionFailed, ownTag.Resp.StatusCode.ToString());
        var varied = await Load("/varied/web/" + Path.GetFileName(path), null);
        Check("Vary gets Accept-Encoding as a token of its own, beside another header's name that holds it " + path,
            varied.Resp.StatusCode == HttpStatusCode.OK && varied.Body.Contains(marker) && Varies(varied.Resp) && varied.Resp.Headers.Vary.Contains("X-Accept-Encoding-Hint"),
            string.Join(",", varied.Resp.Headers.Vary));
    }

    var js = new HttpRequestMessage(HttpMethod.Get, "http://127.0.0.1:18096/jf/web/main.js");
    js.Headers.TryAddWithoutValidation("Accept-Encoding", "gzip");
    var jsResp = await http.SendAsync(js);
    Check("other files untouched + still compressed", jsResp.Content.Headers.ContentEncoding.Contains("gzip") || (await jsResp.Content.ReadAsStringAsync()).Contains("console.log"));

    var broken = await http.GetAsync("http://127.0.0.1:18096/broken/web/index.html");
    Eq("1.8.1: an error further down the pipeline passes through (500, not an empty 200)", HttpStatusCode.InternalServerError, broken.StatusCode);
}
await app.StopAsync();
DeleteTemp(webRoot);

// ---------------- DogEar's web files (ClientController), compressed by DogEar, through Jellyfin's response compression
// A server set up around the plugin's controllers as Jellyfin 12.4 sets one up: ASP.NET's response compression with its
// defaults (Brotli and gzip at their fastest; over HTTPS only the files of the static files middleware, which asks for
// it), Jellyfin's own web files, then routing and authorization. Ahead of them, as in Jellyfin, ASP.NET's forwarded
// headers: a request with X-Forwarded-Proto: https from the loopback (a proxy it trusts) is taken as HTTPS, as
// Jellyfin's own TLS makes one too. Of DogEar's controllers only
// ClientController, made without the books and users its files don't need.
// The headers a check answers wrongly, by the answer each should get.
string WrongAnswers(Func<string, bool> accepts, params (string Header, bool Takes)[] cases)
    => string.Join("; ", cases.Where(c => accepts(c.Header) != c.Takes).Select(c => $"\"{c.Header}\" should be {c.Takes}"));
var wrongBrotli = WrongAnswers(ClientController.AcceptsBrotli, ("gzip, deflate, br, zstd", true), ("BR;q=0.5", true), ("*;q=0, br", true),
    ("br;q=0.5, gzip;q=0.5", true), ("br, *", true), ("br;q=0, gzip", false), ("br;q=0.5, *", false), ("br; q=0.000", false), ("gzip;q=1.0, br;q=0.1", false),
    ("*", false), ("gzip", false), ("brotli", false), (string.Empty, false));
Check("Accept-Encoding: br taken by name, in any case, with a q above 0 and none lower than gzip's or else \"*\"'s (Brotli on a tie); not by \"*\", q=0 or a header that can't be read",
    wrongBrotli.Length == 0, wrongBrotli);
var wrongGzip = WrongAnswers(ClientController.AcceptsGzip, ("gzip, deflate", true), ("GZIP;q=0.001", true), ("*", true), ("*;q=0, gzip", true),
    ("gzip;q=0, *", false), ("*;q=0", false), ("br", false), ("identity", false), (string.Empty, false));
Check("Accept-Encoding: gzip taken by name or else \"*\", with a q above 0; a coding named outranks \"*\" wherever it is", wrongGzip.Length == 0, wrongGzip);

// A file as DogEar sends it, before compression: the embedded resource, which the build stripped of its comments for
// the scripts (build.sh checks that before this suite: tools/check-embedded.js); a style sheet as it is.
byte[] AsSent(string name)
{
    using var stream = typeof(ClientController).Assembly.GetManifestResourceStream("Jellyfin.Plugin.DogEar.Web." + name)
        ?? throw new InvalidOperationException("no web file " + name);
    using var copy = new MemoryStream();
    stream.CopyTo(copy);
    return copy.ToArray();
}

// The checks below need the four web files ClientController serves: a plugin built without one (the build's strip step
// lost or renamed it) fails here, and the suite stops with its count.
var webFiles = new[] { "player.js", "audiobooks.js", "audiobooks.css", "jellyfin-fallback.css" };
var webMissing = webFiles
    .Where(n => typeof(ClientController).Assembly.GetManifestResourceInfo("Jellyfin.Plugin.DogEar.Web." + n) is null).ToArray();
Check("the plugin holds the web files ClientController serves", webMissing.Length == 0, "missing " + string.Join(", ", webMissing));
if (webMissing.Length > 0)
{
    Console.WriteLine($"\n{pass} passed, {fail} failed · the checks after the web files' didn't run");
    return 1;
}

// At start-up (WebFilePreparation), before any request. audiobooks.js, the first script of them, is made to wait here, then to
// fail: the server's start doesn't wait for it, and the other files are still made.
var clientFiles = (System.Collections.IDictionary)typeof(ClientController).GetField("Files", System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.NonPublic)!.GetValue(null)!;
var lazyFile = clientFiles.GetType().GetGenericArguments()[1];
object FileThat(Action load) // a file whose load does this (and throws: it gives no file)
{
    var file = lazyFile.GetGenericArguments()[0];
    var body = Expression.Block(Expression.Invoke(Expression.Constant(load)), Expression.Default(file));
    return Activator.CreateInstance(lazyFile, Expression.Lambda(typeof(Func<>).MakeGenericType(file), body).Compile())!;
}

bool Made(string name) => clientFiles[name] is { } file && (bool)lazyFile.GetProperty("IsValueCreated")!.GetValue(file)!;
var preparing = new ServiceCollection();
new Jellyfin.Plugin.DogEar.PluginServiceRegistrator().RegisterServices(preparing, null!); // the host isn't used
Check("the web files' preparation is registered as a hosted service",
    preparing.Any(s => s.ServiceType == typeof(Microsoft.Extensions.Hosting.IHostedService) && s.ImplementationType == typeof(WebFilePreparation)));
using (var begun = new ManualResetEventSlim())
using (var letGo = new ManualResetEventSlim())
{
    clientFiles["audiobooks.js"] = FileThat(() =>
    {
        begun.Set();
        letGo.Wait(TimeSpan.FromSeconds(60));
        throw new IOException("once");
    });
    var lifetime = new Microsoft.Extensions.Hosting.Internal.ApplicationLifetime(NullLogger<Microsoft.Extensions.Hosting.Internal.ApplicationLifetime>.Instance);
    var preparation = new WebFilePreparation(lifetime, NullLogger<WebFilePreparation>.Instance);
    await preparation.StartAsync(default);
    Thread.Sleep(100); // time for a preparation that doesn't wait to begin
    Check("web files at start-up: not begun until the server has started", !begun.IsSet);
    lifetime.NotifyStarted();
    Check("web files at start-up: the server's start doesn't wait for them", begun.Wait(TimeSpan.FromSeconds(30)) && !Made("player.js"));
    letGo.Set();
    var others = webFiles.Where(n => n != "audiobooks.js").ToArray();
    SpinWait.SpinUntil(() => others.All(Made), TimeSpan.FromSeconds(30));
    Check("web files at start-up: one that can't be made doesn't stop the others, and is let go for the next request",
        others.All(Made) && !clientFiles.Contains("audiobooks.js"), string.Join(", ", others.Where(n => !Made(n))));
    await preparation.StartAsync(default); // the server has started by now: at once
    SpinWait.SpinUntil(() => webFiles.All(Made), TimeSpan.FromSeconds(30));
    Check("web files at start-up: each is made before a device asks for it", webFiles.All(Made));
}

var clientWeb = Directory.CreateTempSubdirectory().FullName;
var player = AsSent("player.js"); // DogEar's player as sent, also the bytes of a file of Jellyfin's own and of an API answer
File.WriteAllBytes(Path.Combine(clientWeb, "main.js"), player); // a file of Jellyfin's own, the size of DogEar's player
var clientBuilder = WebApplication.CreateBuilder();
clientBuilder.Logging.ClearProviders();
clientBuilder.WebHost.UseUrls("http://127.0.0.1:0");
clientBuilder.Services.AddResponseCompression();
clientBuilder.Services.AddTransient(_ => new ClientController(null!, null!));
clientBuilder.Services.AddControllers().ConfigureApplicationPartManager(parts =>
{
    parts.ApplicationParts.Clear();
    parts.ApplicationParts.Add(new AssemblyPart(typeof(ClientController).Assembly));
    foreach (var provider in parts.FeatureProviders.OfType<ControllerFeatureProvider>().ToList())
    {
        parts.FeatureProviders.Remove(provider);
    }

    parts.FeatureProviders.Add(new OnlyClientController());
}).AddControllersAsServices();
var clientApp = clientBuilder.Build();
clientApp.UseForwardedHeaders(new ForwardedHeadersOptions { ForwardedHeaders = ForwardedHeaders.XForwardedProto });
clientApp.UseResponseCompression();
clientApp.UseStaticFiles(new StaticFileOptions { FileProvider = new PhysicalFileProvider(clientWeb), RequestPath = "/web" });
clientApp.UseRouting();
clientApp.UseAuthorization();
clientApp.MapControllers();
clientApp.MapGet("/Own/answer.js", () => Results.Bytes(player, "application/javascript")); // as Jellyfin's API answers
await clientApp.StartAsync();
var clientUrl = clientApp.Urls.First();
using (var clientHttp = new HttpClient(new HttpClientHandler { AutomaticDecompression = DecompressionMethods.None }))
{
    async Task<(HttpResponseMessage Resp, byte[] Raw)> Served(string path, string? acceptEncoding, bool https = false, HttpMethod? method = null)
    {
        var req = new HttpRequestMessage(method ?? HttpMethod.Get, clientUrl + path);
        if (acceptEncoding is not null)
        {
            req.Headers.TryAddWithoutValidation("Accept-Encoding", acceptEncoding);
        }

        if (https)
        {
            req.Headers.TryAddWithoutValidation("X-Forwarded-Proto", "https");
        }

        var resp = await clientHttp.SendAsync(req);
        return (resp, await resp.Content.ReadAsByteArrayAsync());
    }

    // Decoded once, by the one coding the response names: a body compressed twice, or named twice, isn't the file.
    byte[] Decoded(HttpResponseMessage resp, byte[] raw)
    {
        var coding = Coding(resp);
        if (coding is not ("" or "br" or "gzip"))
        {
            return Array.Empty<byte>();
        }

        using var input = new MemoryStream(raw);
        using Stream decoding = coding == "br" ? new BrotliStream(input, CompressionMode.Decompress)
            : coding == "gzip" ? new GZipStream(input, CompressionMode.Decompress) : input;
        using var output = new MemoryStream();
        try
        {
            decoding.CopyTo(output);
        }
        catch (InvalidDataException)
        {
            return Array.Empty<byte>();
        }

        return output.ToArray();
    }

    string Coding(HttpResponseMessage resp) => string.Join(", ", resp.Content.Headers.ContentEncoding);
    bool VariesOnce(HttpResponseMessage resp) => resp.Headers.Vary.Count(v => v.Equals("Accept-Encoding", StringComparison.OrdinalIgnoreCase)) == 1;
    string CacheOf(HttpResponseMessage resp) => resp.Headers.TryGetValues("Cache-Control", out var values) ? string.Join(", ", values) : string.Empty;

    var thisVersion = "?v=" + Jellyfin.Plugin.DogEar.Plugin.AssemblyVersion; // as the page asks for them
    var sent = new Dictionary<string, (int Plain, int Brotli, int Gzip)>(); // each file's size, and as DogEar sends it
    foreach (var (name, type) in new[] { ("player.js", "application/javascript"), ("audiobooks.js", "application/javascript"), ("audiobooks.css", "text/css"), ("jellyfin-fallback.css", "text/css") })
    {
        var asSent = AsSent(name);
        var path = $"/Audiobooks/Client/{name}{thisVersion}";
        var asBrotli = await Served(path, "gzip, deflate, br, zstd");
        var asGzip = await Served(path, "gzip, deflate");
        var asIs = await Served(path, null);
        var asIdentity = await Served(path, "identity");
        // A length the server sent: once the body is read, HttpClient works one out itself where none came (chunked).
        string Detail((HttpResponseMessage Resp, byte[] Raw) r) => $"{(int)r.Resp.StatusCode} [{Coding(r.Resp)}] vary [{r.Resp.Headers.Vary}] {(r.Resp.Headers.TransferEncodingChunked == true ? "chunked" : "length " + r.Resp.Content.Headers.ContentLength)}, {r.Raw.Length} B, the file {asSent.Length} B";
        bool Sent((HttpResponseMessage Resp, byte[] Raw) r, string coding) => r.Resp.StatusCode == HttpStatusCode.OK && Coding(r.Resp) == coding && Decoded(r.Resp, r.Raw).SequenceEqual(asSent)
            && r.Resp.Headers.TransferEncodingChunked != true && r.Resp.Content.Headers.ContentLength == r.Raw.Length && VariesOnce(r.Resp) && r.Resp.Content.Headers.ContentType?.ToString() == type + "; charset=utf-8"
            && CacheOf(r.Resp).Contains("immutable", StringComparison.Ordinal);
        // Under 35%: stripped code compresses less well than commented code (player.js 27% at 0.9.8.0's strip). How
        // small Brotli gets against Jellyfin's own compression is the player's check below.
        Check($"{name}: Brotli where the device takes br, compressed once (by DogEar, at its smallest: Jellyfin's compression leaves it), the file inside, with its length, Vary, the type and charset, immutable",
            Sent(asBrotli, "br") && asBrotli.Raw.Length * 20 < asSent.Length * 7, Detail(asBrotli));
        Check($"{name}: gzip where the device takes gzip and not br, compressed once, the file inside, with its length and Vary", Sent(asGzip, "gzip") && asGzip.Raw.Length < asSent.Length / 2, Detail(asGzip));
        Check($"{name}: as it is where the device takes neither (no Accept-Encoding, or identity), with Vary", Sent(asIs, string.Empty) && Sent(asIdentity, string.Empty), Detail(asIs) + " / " + Detail(asIdentity));
        sent[name] = (asSent.Length, asBrotli.Raw.Length, asGzip.Raw.Length);
    }

    var refusedBr = await Served("/Audiobooks/Client/player.js", "br;q=0, gzip");
    var refusedBoth = await Served("/Audiobooks/Client/player.js", "br;q=0, gzip;q=0, deflate");
    var star = await Served("/Audiobooks/Client/player.js", "*");
    var gzipFirst = await Served("/Audiobooks/Client/player.js", "gzip;q=1.0, br;q=0.1");
    Check("q-values: br refused with q=0, or below gzip's, gets gzip; both refused gets the file as it is (Jellyfin's compression doesn't step in); \"*\" gets gzip",
        Coding(refusedBr.Resp) == "gzip" && Decoded(refusedBr.Resp, refusedBr.Raw).SequenceEqual(player)
        && Coding(gzipFirst.Resp) == "gzip" && Decoded(gzipFirst.Resp, gzipFirst.Raw).SequenceEqual(player)
        && Coding(refusedBoth.Resp) == string.Empty && refusedBoth.Raw.SequenceEqual(player) && VariesOnce(refusedBoth.Resp)
        && Coding(star.Resp) == "gzip" && Decoded(star.Resp, star.Raw).SequenceEqual(player),
        $"[{Coding(refusedBr.Resp)}] [{Coding(gzipFirst.Resp)}] [{Coding(refusedBoth.Resp)}] [{Coding(star.Resp)}]");
    var unversioned = await Served("/Audiobooks/Client/player.js", "br");
    Check("Cache-Control as before: an hour without ?v=", CacheOf(unversioned.Resp) == "public, max-age=3600" && Coding(unversioned.Resp) == "br", CacheOf(unversioned.Resp));
    // A page still open from before an update asks for its own version and gets today's file: kept for good, the device
    // would run it as that version's once the plugin is put back to it.
    var otherVersion = await Served("/Audiobooks/Client/player.js?v=0.9.5.0", "br");
    Check("Cache-Control: an hour for another version's ?v=", CacheOf(otherVersion.Resp) == "public, max-age=3600", CacheOf(otherVersion.Resp));

    // A file that couldn't be read once (out of memory while compressing it, say): the next request reads it anew. A
    // Lazy keeps its failure, so every request failed until the server restarted.
    clientFiles["player.js"] = FileThat(() => throw new IOException("once"));
    var failedLoad = await Served("/Audiobooks/Client/player.js", "br");
    var loadedAnew = await Served("/Audiobooks/Client/player.js", "br");
    Check("a file that couldn't be read once is read again by the next request", (int)failedLoad.Resp.StatusCode == 500 && Decoded(loadedAnew.Resp, loadedAnew.Raw).SequenceEqual(player), $"{(int)failedLoad.Resp.StatusCode} {(int)loadedAnew.Resp.StatusCode}");

    var jellyfinsOwn = await Served("/web/main.js", "gzip, deflate, br");
    var jellyfinsOwnHttps = await Served("/web/main.js", "gzip, deflate, br", https: true);
    var apiAnswer = await Served("/Own/answer.js", "gzip, deflate, br");
    var apiAnswerHttps = await Served("/Own/answer.js", "gzip, deflate, br", https: true);
    var overHttps = await Served($"/Audiobooks/Client/audiobooks.js{thisVersion}", "gzip, deflate, br", https: true);
    Check("over HTTPS Jellyfin's compression sends an API answer whole (its web files it compresses: StaticFileOptions' default), and DogEar's scripts still go out with Brotli",
        Coding(apiAnswer.Resp) == "br" && Coding(apiAnswerHttps.Resp) == string.Empty && apiAnswerHttps.Raw.SequenceEqual(player)
        && Coding(jellyfinsOwn.Resp) == "br" && Coding(jellyfinsOwnHttps.Resp) == "br"
        && Coding(overHttps.Resp) == "br" && Decoded(overHttps.Resp, overHttps.Raw).SequenceEqual(AsSent("audiobooks.js")) && overHttps.Raw.Length == sent["audiobooks.js"].Brotli,
        $"an API answer [{Coding(apiAnswer.Resp)}] then over HTTPS [{Coding(apiAnswerHttps.Resp)}]; a web file [{Coding(jellyfinsOwn.Resp)}] then [{Coding(jellyfinsOwnHttps.Resp)}]; DogEar's over HTTPS [{Coding(overHttps.Resp)}] {overHttps.Raw.Length} B");
    Check("DogEar's Brotli of the player is at least a fifth smaller than Jellyfin's of the same bytes",
        sent["player.js"].Brotli * 5 < jellyfinsOwn.Raw.Length * 4, $"{sent["player.js"].Brotli} B vs Jellyfin's {jellyfinsOwn.Raw.Length} B");
    var head = await Served($"/Audiobooks/Client/player.js{thisVersion}", "br", method: HttpMethod.Head);
    Check("HEAD as before: the routes take GET only", head.Resp.StatusCode == HttpStatusCode.MethodNotAllowed && head.Raw.Length == 0, $"{(int)head.Resp.StatusCode} {head.Raw.Length} B");

    // The size budget (root CLAUDE.md, "Scripts every device loads"): every device downloads both scripts once a
    // version and runs them on every page load, whether or not it plays a book. Held here as DogEar sends them: without
    // their comments, with Brotli, to every browser and WebView over HTTPS (over plain HTTP browsers ask for gzip only).
    // Set when the scripts were first sent stripped, for 0.9.8.0 (11 KB and 48 KB then), with room for the planned work;
    // audiobooks.js's went from 56 KB to 60 KB on 2026-12-19 (the owner's decision, for the fixes of the bug-fixing
    // plan's Wave 2 in both of its parts) and to 64 KB on 2026-12-26 (the owner's decision: it had 35 bytes left, and
    // the rule that the newest start wins needs more), player.js's from 14 KB to 15 KB on 2026-12-24 (for starts that
    // come late: it was at 13.8 KB) and to 16 KB on 2026-12-26 (the owner's decision, for the same rule). Raise a budget only on purpose, and say why in the commit. The sizes go to stderr, which build.sh
    // shows (of the rest it shows only the last line).
    foreach (var (name, budgetKb) in new[] { ("player.js", 16), ("audiobooks.js", 64) })
    {
        var (plain, brotli, gzip) = sent[name];
        Console.Error.WriteLine($"{name}: {Math.Round(brotli / 1024.0)} KB with Brotli as DogEar sends it ({Math.Round(gzip / 1024.0)} KB with gzip, {Math.Round(plain / 1024.0)} KB stripped, uncompressed); budget {budgetKb} KB");
        Check($"size budget: {name} at most {budgetKb} KB with Brotli as DogEar sends it", brotli <= budgetKb * 1024, $"{brotli} bytes");
    }
}
await clientApp.StopAsync();
DeleteTemp(clientWeb);

Console.WriteLine($"\n{pass} passed, {fail} failed");
return fail == 0 ? 0 : 1;

// Deletes a temp folder; one left behind fails no check.
static void DeleteTemp(string dir)
{
    try
    {
        Directory.Delete(dir, true);
    }
    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
    {
        // Left behind.
    }
}

// Of the plugin's controllers, only ClientController: the others need Jellyfin's services.
sealed class OnlyClientController : ControllerFeatureProvider
{
    protected override bool IsController(System.Reflection.TypeInfo typeInfo) => typeInfo.AsType() == typeof(ClientController);
}
