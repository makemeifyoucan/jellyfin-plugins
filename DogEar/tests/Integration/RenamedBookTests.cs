// ---------------- A book's record follows it (dogear-bug-rename-retag-loses-place, dogear-bug-deleted-copy-record)
// Its files renamed, moved, given new tags or deleted between two of RenameTracker's passes: its place, bookmarks, speed,
// favourite, edits and edited chapters are the book's still. Over a stand-in for a library, whose items have the ids of their
// paths, as Jellyfin's do (LibraryManager.cs v12.4 GetNewItemId). New tags change a file's size, not its length.
using Jellyfin.Data.Enums;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Api;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Metadata;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Extensions;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Chapters;
using MediaBrowser.Controller.Drawing;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Audio;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging.Abstractions;
using Book = Jellyfin.Plugin.DogEar.Library.Book;

static class RenamedBookTests
{
    private static readonly long Minute = TimeSpan.FromMinutes(1).Ticks;

    // A file on the shelf: its name, its size and its length in minutes (null: Jellyfin hasn't read it yet).
    private readonly record struct Track(string Name, long Size, double? Minutes)
    {
        public Track Tagged(int by = 1) => this with { Size = Size + (4096 * by) };
    }

    private static readonly Track[] Three = [new("01.mp3", 1_000_001, 10.1), new("02.mp3", 1_000_002, 20.2), new("03.mp3", 1_000_003, 30.3)];
    private static readonly Track[] One = [new("book.m4b", 5_000_001, 60.6)];

    // The three files of another book: names, sizes and lengths of its own.
    private static Track[] Named(string name, long size) => Three.Select(f => f with { Name = name + f.Name, Size = f.Size + size, Minutes = f.Minutes + (size / 1000) }).ToArray();

    public static async Task Run(Action<string, bool, string?> check)
    {
        // One change between two passes: what the book had, it has where it is now.
        async Task Follows(string what, Track[] files, Action<Shelf> change, string at, Func<string, string>? but = null)
        {
            using var s = new Shelf();
            s.Put("Book", files);
            s.Put("Other", files.Select(f => f with { Size = f.Size + 700_000, Minutes = f.Minutes + 3 }).ToArray());
            await s.Pass();
            var had = await s.Give("Book");
            var others = await s.Give("Other");
            await s.Pass();
            change(s);
            await s.Pass();
            var wanted = but?.Invoke(had) ?? had;
            check($"renamed book: {what}: its record follows it", s.Say(at) == wanted, $"{s.Say(at)}, not {wanted}");
            await s.Pass();
            s.Put("Again", s.Take(at));
            await s.Pass();
            check($"renamed book: {what}: ... and again when it is renamed later", s.Say("Again") == wanted, s.Say("Again"));
            check($"renamed book: {what}: ... another book keeps its own", s.Say("Other") == others, s.Say("Other"));
        }

        await Follows("its folder", Three, s => s.Put("Now", s.Take("Book")), "Now");
        await Follows("its folder, with new tags in every file", Three, s => s.Put("Now", s.Take("Book").Select((f, i) => f.Tagged(i + 1))), "Now");
        await Follows("its folder, with new tags in the first file", Three, s => s.Put("Now", s.Take("Book").Select((f, i) => i == 0 ? f.Tagged() : f)), "Now");
        await Follows("its folder and files, with new tags in every file", Three, s => s.Put("Now", s.Take("Book").Select(f => f.Tagged() with { Name = "Book " + f.Name })), "Now");
        await Follows("its files alone, with new tags in every one", Three, s => s.Put("Book", s.Take("Book").Select(f => f.Tagged() with { Name = "Book " + f.Name })), "Book");
        await Follows("two of its files alone, with new tags in them", Three, s => s.Put("Book", s.Take("Book").Select((f, i) => i == 0 ? f : f.Tagged() with { Name = f.Name.Replace(".", " new.", StringComparison.Ordinal) })), "Book");
        await Follows("one file, its folder, with new tags", One, s => s.Put("Now", s.Take("Book").Select(f => f.Tagged())), "Now");
        await Follows("one file, renamed alone, with new tags", One, s => s.Put("Book", s.Take("Book").Select(f => f.Tagged() with { Name = "Book (Unabridged).m4b" })), "Book");
        await Follows("its folder, its first file deleted", Three, s => s.Put("Now", s.Take("Book").Skip(1)), "Now",
            had => had.Replace("2 at", "1 at", StringComparison.Ordinal).Replace("One,Two,Three", "02,03", StringComparison.Ordinal));
        await Follows("its folder, a copy of its first file left behind", Three, s =>
        {
            var files = s.Take("Book");
            s.Put("Now", files);
            s.Put("Book", files.Take(1));
        }, "Now");
        await Follows("its folder, another book put in its place", Three, s =>
        {
            s.Put("Now", s.Take("Book").Select(f => f.Tagged()));
            s.Put("Book", [new("a.mp3", 9_000_001, 5), new("b.mp3", 9_000_002, 6)]);
        }, "Now");
        await Follows("one file, a second added to its folder", One, s => s.Put("Book", s.Take("Book").Append(new("extra.m4b", 9_000_001, 5))), "Book", had => had + ", chapters book,extra");
        await Follows("one file, new tags in it and a second added to its folder, as another book isn't read yet", One, s =>
        {
            s.Put("Book", s.Take("Book").Select(f => f.Tagged()).Append(new("extra.m4b", 9_000_001, 5)));
            s.Put("Unread", [new("unread.m4b", 9_000_002, null)]);
        }, "Book", had => had + ", chapters book,extra");
        await CopiesAsync(check);
        await ChainsAsync(check);
        await BetweenAsync(check);
        await AlikeAsync(check);
        await MarkedMeanwhileAsync(check);
        await BeingReadAsync(check);
        await MatchAsync(check);
        await UnreadAsync(check);
        await NotTheBookAsync(check);
        await FavoritesAsync(check);
        await FirstLookAsync(check);
    }

    // Two copies of a book, each with a record of its own.
    private static async Task CopiesAsync(Action<string, bool, string?> check)
    {
        foreach (var renamedFirst in new[] { false, true })
        {
            using var s = new Shelf();
            s.Put("Copy A", Three);
            s.Put("Copy B", Three);
            await s.Pass();
            await s.Give("Copy A");
            await s.Give("Copy B");
            await s.Pass();
            foreach (var rename in new[] { renamedFirst, !renamedFirst })
            {
                var files = s.Take(rename ? "Copy B" : "Copy A");
                if (rename)
                {
                    s.Put("Now", files);
                }

                await s.Pass();
            }

            check($"renamed book: a copy of it deleted {(renamedFirst ? "after" : "before")}: it keeps its own edits", s.Say("Now").StartsWith("Copy B edited,", StringComparison.Ordinal), s.Say("Now"));
        }

        // A copy that came the same day, and stays as the first is renamed.
        using (var s = new Shelf())
        {
            s.Put("Book", Three);
            await s.Pass();
            var had = await s.Give("Book");
            s.Put("Copy", Three);
            await s.Pass();
            s.Put("Now", s.Take("Book"));
            await s.Pass();
            check("renamed book: a copy of it put there just before: the renamed one has its record, not the copy", s.Say("Now") == had && s.Say("Copy").StartsWith("Copy,", StringComparison.Ordinal), $"{s.Say("Now")} | {s.Say("Copy")}");
        }

        // A pass in the middle of the scan, or of a move from one drive to another.
        using (var s = new Shelf())
        {
            var had = await s.Start(Three);
            s.Put("Now", Three.Select(f => f.Tagged()));
            await s.Pass();
            s.Take("Book");
            await s.Pass();
            check("renamed book: seen under its new name before the old one is gone: its record follows it", s.Say("Now") == had, s.Say("Now"));
        }

        using (var s = new Shelf())
        {
            var had = await s.Start(Three);
            var files = s.Take("Book");
            s.Put("Other", [new("other.m4b", 9_000_009, 90)]);
            await s.Pass();
            s.Put("Now", files.Select(f => f.Tagged()));
            await s.Pass();
            check("renamed book: gone in one pass and there in the next: its record follows it", s.Say("Now") == had, s.Say("Now"));
        }
    }

    // Books given each other's names, their files' names their own: where one was, another is now.
    private static async Task ChainsAsync(Action<string, bool, string?> check)
    {
        // In either order of their paths, which is the order they are remembered in.
        foreach (var names in new[] { new[] { "A", "B", "C" }, ["C", "B", "A"], ["B", "A", "C"] })
        {
            using var s = new Shelf();
            s.Put(names[0], Named("one ", 0));
            s.Put(names[1], Named("two ", 5000));
            await s.Pass();
            var had = (await s.Give(names[0]), await s.Give(names[1], favorite: false));
            await s.Pass();
            var (one, two) = (s.Take(names[0]), s.Take(names[1]));
            s.Put(names[2], two.Select(f => f.Tagged()));
            s.Put(names[1], one.Select(f => f.Tagged()));
            await s.Pass();
            var now = (s.Say(names[1]), s.Say(names[2]));
            check($"renamed books: {names[1]} to {names[2]} and {names[0]} to {names[1]} at once: each record follows its book", now == had, $"{now}, not {had}");
        }

        using (var s = new Shelf())
        {
            await s.Start("A", Named("one ", 0), "B", Named("two ", 5000));
            var (one, two) = (s.Take("A"), s.Take("B"));
            s.Put("A", two);
            s.Put("B", one);
            await s.Pass();
            var (a, b) = (s.Say("A"), s.Say("B"));
            check("renamed books: two that swap their names: nothing of either is lost, and the places are right",
                new[] { a, b }.All(x => x.Contains("edited, favourite, 1.5x, place 2 at 4, bookmark 2 at 2,", StringComparison.Ordinal)), $"{a} | {b}");
        }
    }

    // What else a pass can meet: another in the middle of a scan, one that has to be made again, a name used before.
    private static async Task BetweenAsync(Action<string, bool, string?> check)
    {
        var names = new[] { ("files of their own names", "one ", "two "), ("files of the same names", "", "") };

        // Jellyfin couldn't answer once, and the pass is made again; also with files of the same names, whose items stay.
        foreach (var (what, one, two) in names)
        {
            foreach (var (first, second) in new[] { ("A", "B"), ("B", "A") })
            {
                foreach (var (fails, tags) in new[] { ("an item", 1), ("the users", 0) })
                {
                    using var s = new Shelf();
                    var had = await s.Start(first, Named(one, 0), second, Named(two, 5000));
                    s.FailItem = fails == "an item" ? s.FileId(first, 1) : null;
                    s.FailUsers = fails == "the users";
                    var (a, b) = (s.Take(first), s.Take(second));
                    s.Put("C", b.Select(f => f.Tagged(tags)));
                    s.Put(second, a.Select(f => f.Tagged(tags)));
                    await s.Pass();
                    s.FailItem = null;
                    s.FailUsers = false;
                    await s.Pass();
                    await s.Pass();
                    var now = (s.Say(second), s.Say("C"));
                    check($"renamed books: {second} to C and {first} to {second}, {what}, Jellyfin can't tell of {fails} at first: each record follows its book", now == had, $"{now}, not {had}");
                }
            }
        }

        // The one that takes the name waits as long as the one that had it does.
        foreach (var (what, one, two) in names)
        {
            using var s = new Shelf();
            var had = await s.Start("A", Named(one, 0), "B", Named(two, 5000));
            var (a, b) = (s.Take("A"), s.Take("B").Select(f => f.Tagged()).ToArray());
            s.Put("C", b.Select(f => f with { Minutes = null }));
            s.Put("B", a.Select(f => f.Tagged()));
            await s.Pass();
            await s.Pass();
            s.Read("C", b);
            await s.Pass();
            var now = (s.Say("B"), s.Say("C"));
            check($"renamed books: B to C and A to B, {what}, C not read by Jellyfin yet: each record follows its book", now == had, $"{now}, not {had}");
        }

        // Another book put where one was that waits, and renamed too before that one is told.
        using (var s = new Shelf())
        {
            var had = await s.Start(Three);
            var now = s.Take("Book").Select(f => f.Tagged()).ToArray();
            s.Put("Old", now.Select(f => f with { Minutes = null }));
            s.Put("Book", Named("other ", 9000));
            await s.Pass();
            s.Listen("Book", 2);
            s.Put("New", s.Take("Book").Select(f => f.Tagged()));
            await s.Pass();
            s.Read("Old", now);
            await s.Pass();
            check("renamed book: another put in its folder and renamed too while the first waits: the record follows the first, and the other's place the other",
                s.Say("Old") == had && s.Say("New").StartsWith("New, not favourite, no speed, place 3 at 5, no bookmarks", StringComparison.Ordinal), $"{s.Say("Old")} | {s.Say("New")}");
        }

        // One-file books: the file is the book, and the record is kept by its folder.
        foreach (var (first, second) in new[] { ("A", "B"), ("B", "A") })
        {
            using var s = new Shelf();
            var had = await s.Start(first, [new("one.m4b", 5_000_001, 60.6)], second, [new("two.m4b", 6_000_001, 70.7)]);
            var (one, two) = (s.Take(first), s.Take(second));
            s.Put("C", two.Select(f => f.Tagged()));
            s.Put(second, one.Select(f => f.Tagged()));
            await s.Pass();
            var now = (s.Say(second), s.Say("C"));
            check($"renamed books: one-file books, {second} to C and {first} to {second} at once: each record follows its book", now == had, $"{now}, not {had}");
        }

        // A name another book had, which was deleted: just now, and longer ago.
        foreach (var name in new[] { string.Empty, "old " })
        {
            using var s = new Shelf();
            s.Put("Now", Named(name, 7000));
            var had = await s.Start(Three);
            s.Take("Now");
            await s.Pass();
            var recent = RenameTracker.Recent;
            RenameTracker.Recent = TimeSpan.FromMilliseconds(200);
            await Task.Delay(250);
            s.Put("Now", s.Take("Book").Select(f => f.Tagged()));
            await s.Pass();
            RenameTracker.Recent = recent;
            check($"renamed book: to the name of one deleted before, files named {(name.Length > 0 ? "otherwise" : "the same")}: its record follows it", s.Say("Now") == had, s.Say("Now"));
        }

        // A file deleted lately doesn't hide what becomes of the others.
        using (var s = new Shelf())
        {
            await s.Start(Three);
            var files = s.Take("Book");
            s.Put("Book", files.Skip(1));
            await s.Pass();
            await s.Give("Book"); // a place in the third, the second now
            await s.Pass();
            s.Put("Book", [files[1], files[2].Tagged() with { Name = "3 new.mp3" }]);
            await s.Pass();
            await s.Pass();
            check("renamed files: one with new tags, soon after another was deleted: its place is in it still", s.Say("Book").Contains("place 2 at 4", StringComparison.Ordinal), s.Say("Book"));
        }

        using (var s = new Shelf())
        {
            Track[] five = [.. Three, new("04.mp3", 1_000_004, 40.4), new("05.mp3", 1_000_005, 50.5)];
            s.Put("Book", five);
            await s.Pass();
            s.Put("Book", [five[1] with { Name = "01.mp3" }, five[2] with { Name = "02.mp3" }, five[4]]);
            await s.Pass();
            await s.Give("Book"); // a place in the second
            await s.Pass();
            s.Put("Book", [five[1] with { Name = "01.mp3" }, five[2].Tagged() with { Name = "02.mp3" }, five[4]]);
            await s.Pass();
            check("renamed files: two deleted, the others renumbered, then new tags in one: its place stays in it", s.Say("Book").Contains("place 2 at 4", StringComparison.Ordinal), s.Say("Book"));
        }

        // Its new files come one by one: first the file is the book, then the folder.
        foreach (var together in new[] { false, true })
        {
            using var s = new Shelf();
            var had = await s.Start(Three);
            var now = Three.Select(f => f.Tagged()).ToArray();
            s.Put("Now", now.Take(1));
            await s.Pass();
            s.Put("Now", now);
            if (!together)
            {
                await s.Pass();
            }

            s.Take("Book");
            await s.Pass();
            await s.Pass();
            check($"renamed book: its files come one by one, the old one gone {(together ? "as" : "after")} the last came: its record follows it", s.Say("Now") == had, s.Say("Now"));
        }

        // A bookmark in an intro that is deleted, the others renumbered, and then put back.
        using (var s = new Shelf())
        {
            await s.Start(Three);
            s.Mark("Book", 0);
            await s.Pass();
            var files = s.Take("Book");
            s.Put("Book", [files[1] with { Name = "01.mp3" }, files[2] with { Name = "02.mp3" }]);
            await s.Pass();
            await s.Pass();
            s.Put("Book", files);
            await s.Pass();
            check("renamed files: the first deleted, the others renumbered, and all put back: a bookmark in the first is there again",
                s.Say("Book").Contains("bookmark 1 at 3 and 2 at 2", StringComparison.Ordinal), s.Say("Book"));
        }
    }

    // Which file is which, where some of them are alike.
    private static async Task AlikeAsync(Action<string, bool, string?> check)
    {
        foreach (var tagged in new[] { 2, 1, 0 })
        {
            using var s = new Shelf();
            await s.Start([new("Disc 1/01.mp3", 1_000_001, 10.1), new("Disc 2/01.mp3", 1_000_001, 10.1), new("Disc 2/02.mp3", 700_001, 7.1)]);
            s.Mark("Book", 0);
            await s.Pass();
            var had = s.Say("Book");
            s.Put("Now", s.Take("Book").Select((f, i) => i == tagged ? f.Tagged() : f));
            await s.Pass();
            check($"renamed book: files of one size and name in two discs, new tags in file {tagged + 1}: the bookmarks in both stay there",
                had.Contains("bookmark 1 at 3 and 2 at 2", StringComparison.Ordinal) && s.Say("Now") == had, $"{s.Say("Now")}, not {had}");
        }

        // The first is the third now, and the other two have new tags: by their order alone, they'd be taken for files of another length.
        using (var s = new Shelf())
        {
            await s.Start([new("01 a.mp3", 1_000_001, 30), new("02 b.mp3", 700_001, 7), new("03 c.mp3", 1_000_003, 30)]);
            var files = s.Take("Book");
            s.Put("Now", [files[2].Tagged() with { Name = "01 c.mp3" }, files[1].Tagged() with { Name = "02 b new.mp3" }, files[0] with { Name = "03 a.mp3" }]);
            await s.Pass();
            check("renamed book: the first of its files is the last, and the others have new tags: its place is in the same one",
                s.Say("Now").Contains("place 2 at 4, bookmark 2 at 2", StringComparison.Ordinal), s.Say("Now"));
        }

        // Files in the order of their track tags: two that keep their names change places by new tags, and a third is renamed.
        using (var s = new Shelf())
        {
            await s.Start([new("Alpha.mp3", 1_000_001, 30), new("Bravo.mp3", 1_000_002, 30), new("Charlie.mp3", 1_000_003, 30), new("Delta.mp3", 700_001, 7)]);
            var files = s.Take("Book");
            s.Put("Book", [files[0] with { Name = "Alpha new.mp3" }, files[2].Tagged(), files[1].Tagged(), files[3]], inTagOrder: true);
            await s.Pass();
            check("renamed files: one renamed, and two as long as each other change places by new tags: the place stays in its file",
                s.Say("Book").Contains("place 3 at 4, bookmark 3 at 2", StringComparison.Ordinal), s.Say("Book"));
        }

        using (var s = new Shelf())
        {
            await s.Start([new("01 a.mp3", 1_000_001, 30), new("02 b.mp3", 1_000_002, 30), new("03 c.mp3", 700_001, 7)]);
            var files = s.Take("Book");
            s.Put("Now", [files[1] with { Name = "01 b.mp3" }, files[0] with { Name = "02 a.mp3" }, files[2].Tagged() with { Name = "03 the end.mp3" }]);
            await s.Pass();
            check("renamed book: two of its files, as long as each other, change places, and the third has new tags: its place is in the same one",
                s.Say("Now").Contains("place 1 at 4, bookmark 1 at 2", StringComparison.Ordinal), s.Say("Now"));
        }

        // Parts cut to one length, all with new tags, the second also renamed, to come before the first or not.
        foreach (var name in new[] { "02 new.mp3", "00 new.mp3" })
        {
            using var s = new Shelf();
            await s.Start([new("01.mp3", 1_000_001, 60), new("02.mp3", 1_000_002, 60), new("03.mp3", 700_001, 7)]);
            s.Mark("Book", 0);
            await s.Pass();
            s.Put("Book", s.Take("Book").Select((f, i) => i == 1 ? f.Tagged() with { Name = name } : f.Tagged()));
            await s.Pass();
            var (first, second) = name[1] == '0' ? (2, 1) : (1, 2);
            check($"renamed files: parts of one length, all with new tags, the second now {name}: its place is in it, and the first keeps its bookmark",
                s.Say("Book").Contains($"place {second} at 4", StringComparison.Ordinal) && s.Say("Book").Contains($"{first} at 3", StringComparison.Ordinal) && s.Say("Book").Contains($"{second} at 2", StringComparison.Ordinal), s.Say("Book"));
        }

        // The same parts, each with the number after its own: most of the names are another part's now. The last one's new
        // tags can fit where the old ones were, and then it is known by its size.
        foreach (var how in new[] { "all with new tags", "all with new tags but the last" })
        {
            using var s = new Shelf();
            await s.Start([new("01.mp3", 1_000_001, 60), new("02.mp3", 1_000_002, 60), new("03.mp3", 1_000_003, 60), new("04.mp3", 700_001, 7)]);
            s.Mark("Book", 0);
            await s.Pass();
            s.Put("Book", s.Take("Book").Select((f, i) => (how == "all with new tags" || i < 3 ? f.Tagged(100) : f) with { Name = $"0{i + 2}.mp3" }));
            await s.Pass();
            check($"renamed files: parts of one length, {how}, each numbered one higher: the place and the bookmarks are in the same parts",
                s.Say("Book").Contains("place 2 at 4", StringComparison.Ordinal) && s.Say("Book").Contains("1 at 3", StringComparison.Ordinal) && s.Say("Book").Contains("2 at 2", StringComparison.Ordinal), s.Say("Book"));
        }
    }

    // Parts of one size, each numbered one higher, and a bookmark set in one before DogEar has looked: it stays there.
    private static async Task MarkedMeanwhileAsync(Action<string, bool, string?> check)
    {
        using var s = new Shelf();
        await s.Start([new("01.mp3", 1_000_000, 60), new("02.mp3", 1_000_000, 60), new("03.mp3", 1_000_000, 60), new("04.mp3", 700_001, 7)]);
        s.Put("Book", s.Take("Book").Select((f, i) => f with { Name = $"0{i + 2}.mp3" }));
        s.Mark("Book", 0);
        await s.Pass();
        check("renamed files: parts of one size, each numbered one higher, and a bookmark set in one before the pass: it stays in it",
            s.Say("Book").Contains("1 at 3", StringComparison.Ordinal), s.Say("Book"));
    }

    // A copy of the book, or the book itself, that Jellyfin is still reading: its files on disk aren't as it has them.
    private static async Task BeingReadAsync(Action<string, bool, string?> check)
    {
        foreach (var reading in new[] { "Copy", "Now" })
        {
            using var s = new Shelf();
            s.Put("Copy", Three);
            var had = await s.Start(Three);
            var copy = s.Say("Copy");
            s.Put("Now", s.Take("Book").Select(f => f.Tagged()));
            s.OnDisk(reading, 1);
            await s.Pass();
            await s.Pass();
            var then = s.Say("Copy");
            s.OnDisk(reading, 0);
            await s.Pass();
            await s.Pass();
            check($"renamed book: a copy of it there, {(reading == "Now" ? "the renamed one" : "the copy")} still being read: its record goes to no copy",
                then == copy && s.Say("Copy") == copy && s.Say("Now") == had, $"{then} | {s.Say("Copy")} | {s.Say("Now")}");
        }
    }

    // The match picked in Identify, as another book is put in the folder of one that moved.
    private static async Task MatchAsync(Action<string, bool, string?> check)
    {
        using var s = new Shelf();
        s.Put("Book", One);
        await s.Pass();
        s.Pick("Book");
        await s.Pass();
        s.Put("Now", s.Take("Book"));
        s.Put("Book", [new("another.m4b", 9_000_001, 90)]);
        await s.Made("Book");
        await s.Pass();
        check("renamed book: another put in its folder: the match picked for it goes with it", s.Picked("Now") == "Picked" && s.Picked("Book") is null, $"{s.Picked("Now")} | {s.Picked("Book")}");

        // The same, while Jellyfin has yet to read the one that moved: nothing of its record is put on the other's item.
        using var t = new Shelf();
        t.Put("Book", One);
        await t.Pass();
        t.Pick("Book", "Kept");
        await t.Pass();
        var now = t.Take("Book").Select(f => f.Tagged()).ToArray();
        t.Put("Now", now.Select(f => f with { Minutes = null }));
        t.Put("Book", [new("another.m4b", 9_000_001, 90)]);
        await t.Made("Book");
        await t.Pass();
        await t.Pass();
        var other = t.Overview("Book");
        t.Read("Now", now);
        await t.Pass();
        check("renamed book: another put in its folder, and it isn't read by Jellyfin yet: its match and edit wait for it",
            other is null && t.Picked("Now") == "Picked" && t.Picked("Book") is null && t.Overview("Now") == "Kept" && t.Overview("Book") is null,
            $"{other} | {t.Picked("Now")}, {t.Overview("Now")} | {t.Picked("Book")}, {t.Overview("Book")}");
    }

    // Jellyfin lists a new book before it reads its files: it has no lengths then.
    private static async Task UnreadAsync(Action<string, bool, string?> check)
    {
        var within = RenameTracker.ReadWithin;
        foreach (var (what, files) in new[] { ("several files", Three), ("one file", One) })
        {
            using var s = new Shelf();
            var had = await s.Start(files);
            var now = s.Take("Book").Select((f, i) => i == 1 ? f : f.Tagged()).ToArray(); // its record isn't to go in parts
            s.Put("Now", now.Select(f => f with { Minutes = null }));
            await s.Pass();
            await s.Pass();
            var waits = s.Say("Now");
            s.Read("Now", now);
            await s.Pass();
            check($"renamed book: {what}, not read by Jellyfin yet: its record waits, and follows it whole", waits.StartsWith("Now,", StringComparison.Ordinal) && s.Say("Now") == had, $"{waits} | {s.Say("Now")}");
        }

        // A copy of it, whose files have the keys it had.
        using (var s = new Shelf())
        {
            s.Put("Copy", Three);
            var had = await s.Start(Three);
            var copy = s.Say("Copy");
            var now = s.Take("Book").Select(f => f.Tagged()).ToArray();
            s.Put("Now", now.Select(f => f with { Minutes = null }));
            await s.Pass();
            var waits = s.Say("Copy");
            s.Read("Now", now);
            await s.Pass();
            check("renamed book: not read by Jellyfin yet, a copy of it there: its place waits too, and doesn't go to the copy",
                waits == copy && s.Say("Copy") == copy && s.Say("Now") == had, $"{waits} | {s.Say("Copy")} | {s.Say("Now")}");
        }

        // The same, and the copy is edited meanwhile, or before a pass has seen the other go: it isn't the one renamed.
        foreach (var seen in new[] { true, false })
        {
            using var s = new Shelf();
            s.Put("Copy", Three);
            var had = await s.Start(Three);
            var now = s.Take("Book").Select(f => f.Tagged()).ToArray();
            s.Put("Now", now.Select(f => f with { Minutes = null }));
            if (seen)
            {
                await s.Pass();
            }

            await s.Edit("Copy", "The copy");
            s.Read("Now", now);
            await s.Pass();
            check($"renamed book: a copy of it edited {(seen ? "while it waits for Jellyfin to read it" : "before DogEar has looked")}: the record isn't the copy's, and follows it",
                s.Say("Now") == had && s.Say("Copy").StartsWith("The copy,", StringComparison.Ordinal) && s.Say("Copy").EndsWith("chapters 01,02,03", StringComparison.Ordinal), $"{s.Say("Now")}, not {had} | {s.Say("Copy")}");
        }

        // An edit that would start a record of its own there, before Jellyfin has read it, is refused, and no other book's is.
        using (var s = new Shelf())
        {
            s.Put("Copy", Three);
            var had = await s.Start(Three);
            var none = s.Refuses("Book") || s.Refuses("Copy");
            var now = s.Take("Book").Select(f => f.Tagged()).ToArray();
            s.Put("Now", now.Select(f => f with { Minutes = null }));
            var notSeen = s.Refuses("Now") && !s.Refuses("Copy");
            await s.Pass();
            var waits = s.Refuses("Now") && !s.Refuses("Copy");
            s.Put("Book", Named("", 9000).Select(f => f with { Minutes = null }));
            await s.Pass();
            var there = s.Refuses("Book"); // the record at its path is the other's
            s.Take("Book");
            s.Read("Now", now);
            await s.Pass();
            check("renamed book: changes to it are refused until it is told, and to no other book",
                !none && notSeen && waits && there && !s.Refuses("Now") && !s.Refuses("Copy") && s.Say("Now") == had, $"{none} {notSeen} {waits} {there} {s.Refuses("Now")} | {s.Say("Now")}");
        }

        // The same when a pass came between the scan's adding the new folder and its taking out the old one.
        using (var s = new Shelf())
        {
            var had = await s.Start(Three);
            s.Put("Now", Three.Select(f => f.Tagged()));
            await s.Pass();
            var both = s.Refuses("Now");
            s.Take("Book");
            var gone = s.Refuses("Now");
            await s.Pass();
            check("renamed book: seen beside its old folder, changes to it are refused once that is gone, until it is told",
                !both && gone && !s.Refuses("Now") && s.Say("Now") == had, $"{both} {gone} {s.Refuses("Now")} | {s.Say("Now")}, not {had}");
        }

        // The same beside another book that is gone, had no record, and may be the new one too.
        using (var s = new Shelf())
        {
            s.Put("Plain", Named("plain ", 5000));
            await s.Start(Three);
            s.Take("Plain");
            s.Put("Now", Three.Select(f => f.Tagged() with { Minutes = null }));
            await s.Pass();
            var both = s.Refuses("Now");
            s.Take("Book");
            check("renamed book: seen beside its old folder as one that may be another book, changes to it are refused once that folder is gone", !both && s.Refuses("Now"), $"{both} {s.Refuses("Now")}");
        }

        // Of two new books Jellyfin has yet to read, only the one that may be the book with a record.
        using (var s = new Shelf())
        {
            s.Put("Plain", Named("plain ", 5000));
            await s.Start([new("only.mp3", 2_000_001, 50)]);
            s.Take("Book");
            s.Take("Plain");
            s.Put("One", [new("one.mp3", 2_100_001, null)]);
            s.Put("Some", Named("some ", 6000).Select(f => f with { Minutes = null }));
            await s.Pass();
            check("renamed book: changes to a new book that can only be one without a record are not refused", s.Refuses("One") && !s.Refuses("Some"), $"{s.Refuses("One")} {s.Refuses("Some")}");
        }

        // One renamed with its tags as they were is told at once, and so is a new one while nothing with a record is gone.
        using (var s = new Shelf())
        {
            await s.Start(Three);
            s.Put("Now", s.Take("Book"));
            var renamed = s.Refuses("Now");
            s.Put("Other", Named("other ", 9000));
            await s.Edit("Now", "Edited anew");
            await s.Pass();
            s.Put("Third", Named("third ", 7000));
            check("renamed book: with its tags as they were, changes to it are not refused, nor to a new one", !renamed && !s.Refuses("Now") && !s.Refuses("Third") && s.Say("Now").StartsWith("Edited anew, favourite", StringComparison.Ordinal), $"{renamed} | {s.Say("Now")}");
        }

        // Another with files of the same names is put in its folder, and isn't read yet either. It is read after the first, or before.
        foreach (var (what, others) in new[] { ("", Named("", 9000)), (", with one file more,", Named("", 9000).Append(new("04.mp3", 9_000_004, 44)).ToArray()) })
        {
            foreach (var firstRead in new[] { true, false })
            {
                using var s = new Shelf();
                var had = await s.Start(Three);
                var now = s.Take("Book").Select(f => f.Tagged()).ToArray();
                s.Put("Now", now.Select(f => f with { Minutes = null }));
                await s.Pass();
                s.Put("Book", others.Select(f => f with { Minutes = null }));
                await s.Pass();
                await s.Pass();
                s.Read(firstRead ? "Now" : "Book", firstRead ? now : others);
                await s.Pass();
                await s.Pass();
                s.Read(firstRead ? "Book" : "Now", firstRead ? others : now);
                await s.Pass();
                check($"renamed book: another{what} put in its folder, its files' names the same, neither read by Jellyfin yet, {(firstRead ? "it" : "the other")} first: its record follows it",
                    s.Say("Now") == had && s.Say("Book").Contains(", no speed, no place, no bookmarks", StringComparison.Ordinal), $"{s.Say("Now")} | {s.Say("Book")}");
            }
        }

        // Gone for a while, and back with new tags and one new name.
        using (var s = new Shelf())
        {
            var had = await s.Start(Three);
            var now = s.Take("Book").Select((f, i) => i == 1 ? f.Tagged() with { Name = "02 new.mp3" } : f.Tagged()).ToArray();
            s.Put("Other", Named("other ", 9000));
            await s.Pass();
            s.Put("Book", now.Select(f => f with { Minutes = null }));
            await s.Pass();
            await s.Pass();
            s.Read("Book", now);
            await s.Pass();
            check("renamed files: the book gone for a while, and back with new tags, not read by Jellyfin yet: the record stays whole", s.Say("Book") == had, s.Say("Book"));
        }

        // One file with new tags, a second added beside it: the folder is the book now. Read later, and never measured at all.
        foreach (var never in new[] { false, true })
        {
            using var s = new Shelf();
            var had = await s.Start(never ? One.Select(f => f with { Minutes = null }).ToArray() : One);
            Track[] now = [.. s.Take("Book").Select(f => f.Tagged()), new("extra.m4b", 9_000_001, 5)];
            s.Put("Book", now.Select((f, i) => i == 0 ? f with { Minutes = null } : f));
            await s.Pass();
            await s.Pass();
            if (never)
            {
                RenameTracker.ReadWithin = TimeSpan.Zero;
                await s.Pass();
                RenameTracker.ReadWithin = within;
            }
            else
            {
                s.Read("Book", now);
                await s.Pass();
            }

            check($"renamed book: one file with new tags, a second added to its folder, {(never ? "never measured by Jellyfin" : "not read by Jellyfin yet")}: its record follows it",
                s.Say("Book") == had + ", chapters book,extra", $"{s.Say("Book")}, not {had}");
        }

        // The same, but it is another book's file, and the one that was there is in a folder of its own now.
        using (var s = new Shelf())
        {
            await s.Start(One);
            s.Put("Now", s.Take("Book"));
            s.Put("Book", [new("book.m4b", 9_000_001, null), new("extra.m4b", 9_000_002, 5)]);
            await s.Pass();
            RenameTracker.ReadWithin = TimeSpan.Zero;
            await s.Pass();
            RenameTracker.ReadWithin = within;
            check("renamed book: one file, another book put in its folder with a file of its name that is never measured: that one has nothing of its record",
                s.Say("Book").Contains(", no speed, no place, no bookmarks", StringComparison.Ordinal), $"{s.Say("Now")} | {s.Say("Book")}");
        }

        // In its folder still, with the first file as it was: it waits as itself, and not for ever.
        foreach (var never in new[] { false, true })
        {
            using var s = new Shelf();
            var had = await s.Start(Three);
            var now = s.Take("Book").Select((f, i) => i == 0 ? f : f.Tagged() with { Name = "new " + f.Name }).ToArray();
            s.Put("Book", now.Select((f, i) => i == 0 ? f : f with { Minutes = null }));
            await s.Pass();
            await s.Pass();
            if (never)
            {
                RenameTracker.ReadWithin = TimeSpan.Zero;
                await s.Pass();
                RenameTracker.ReadWithin = within;
            }

            s.Read("Book", now);
            await s.Pass();
            check($"renamed files: in the same folder, {(never ? "read by Jellyfin long after: waited for a while only" : "not read by Jellyfin yet: the record waits, and stays whole")}", s.Say("Book") == had != never, s.Say("Book"));
        }

        // Nothing else changes in the library, and nobody opens DogEar.
        var retry = RenameTracker.RetryAfter;
        RenameTracker.RetryAfter = TimeSpan.FromMilliseconds(100);
        using (var s = new Shelf())
        {
            var had = await s.Start(One);
            await s.Tracker.StartAsync(default);
            s.Put("Now", s.Take("Book").Select(f => f.Tagged() with { Minutes = null }));
            s.Index.Invalidate();
            s.Index.GetBooks();
            await Task.Delay(300);
            s.Read("Now", One);
            SpinWait.SpinUntil(() => s.Say("Now") == had, 4000);
            await s.Tracker.StopAsync(default);
            check("renamed book: read by Jellyfin later, with nothing asked of DogEar: its record follows it by itself", s.Say("Now") == had, s.Say("Now"));
        }

        RenameTracker.RetryAfter = retry;
        using (var s = new Shelf())
        {
            await s.Start(Three);
            s.Put("Now", s.Take("Book").Select((f, i) => i == 0 ? f : f.Tagged() with { Minutes = null }));
            await s.Pass();
            var waits = s.Say("Now");
            RenameTracker.ReadWithin = TimeSpan.Zero;
            await s.Pass();
            RenameTracker.ReadWithin = within;
            check("renamed book: never read by Jellyfin: waited for a while only, then its first file tells",
                waits.StartsWith("Now,", StringComparison.Ordinal) && s.Say("Now").StartsWith("Book edited, favourite, 1.5x", StringComparison.Ordinal), $"{waits} | {s.Say("Now")}");
        }
    }

    // What looks like the book, and isn't.
    private static async Task NotTheBookAsync(Action<string, bool, string?> check)
    {
        async Task Stays(string what, Track[] files, Track[] others, Action<Shelf>? change = null)
        {
            using var s = new Shelf();
            await s.Start(files);
            (change ?? (shelf => shelf.Take("Book")))(s);
            s.Put("Now", others);
            await s.Pass();
            await s.Pass();
            check($"gone book: {what}: that one has nothing of its record", s.Say("Now").StartsWith("Now, not favourite, no speed, no place, no bookmarks", StringComparison.Ordinal), s.Say("Now"));
        }

        await Stays("another recording of it", Three, Three.Select(f => f.Tagged() with { Minutes = f.Minutes + 0.01 }).ToArray());
        await Stays("another book of one file", One, [new("book.m4b", 5_100_001, 60.7)]);
        await Stays("another book cut into parts of the same length", [new("01.mp3", 1_000_001, 10), new("02.mp3", 1_000_002, 10)], [new("01.mp3", 2_000_001, 10), new("02.mp3", 2_000_002, 10)]);
        await Stays("another book, most of its parts of the same size", [new("1.mp3", 1_000_001, 10), new("2.mp3", 1_000_001, 10), new("3.mp3", 700_001, 7)], [new("a.mp3", 1_000_001, 10), new("b.mp3", 1_000_001, 10), new("c.mp3", 800_001, 8)]);
        await Stays("a copy of it, its own library left out in the settings", Three, Three, s => s.Hide("Book"));
        await Stays("a copy of it with new tags, its own library left out in the settings", Three, Three.Select(f => f.Tagged()).ToArray(), s => s.Hide("Book"));

        // DogEar's own convert, whose new files have the lengths of the old ones: it moves the record itself.
        using (var s = new Shelf())
        {
            await s.Start(Three);
            s.Books.RecordAwaited += book => book.FolderTitle == "Now";
            s.Put("Now", s.Take("Book").Select(f => f.Tagged()));
            await s.Pass();
            check("gone book: converted by DogEar: the convert moves its record, not the pass", s.Say("Now").StartsWith("Now, not favourite, no speed, no place, no bookmarks", StringComparison.Ordinal), s.Say("Now"));
        }

        // A day later, and seen all that time by no pass.
        using (var s = new Shelf())
        {
            var had = await s.Start(Three);
            s.Take("Book");
            s.Put("Other", One);
            await s.Pass();
            var recent = RenameTracker.Recent;
            RenameTracker.Recent = TimeSpan.Zero;
            s.Put("Now", Three.Select(f => f.Tagged()));
            await s.Pass();
            RenameTracker.Recent = recent;
            check("gone book: one of its lengths that comes more than a day later: that one has nothing of its record", s.Say("Now") != had && s.Say("Now").StartsWith("Now, not favourite", StringComparison.Ordinal), s.Say("Now"));
        }
    }

    // Jellyfin can't read or save the favourites as the book is found again.
    private static async Task FavoritesAsync(Action<string, bool, string?> check)
    {
        foreach (var (what, fail) in new (string, Action<Shelf, bool>)[] { ("save the mark", (s, on) => s.FailSaves = on), ("list its users", (s, on) => s.FailUsers = on) })
        {
            using var s = new Shelf();
            var had = await s.Start(Three);
            s.Put("Now", s.Take("Book"));
            fail(s, true);
            await s.Pass();
            var failed = s.Say("Now");
            s.Put("Then", s.Take("Now"));
            await s.Pass(); // renamed again before it worked
            fail(s, false);
            await s.Pass();
            check($"renamed book: Jellyfin can't {what} at first: it is a favourite at a later pass", failed.Contains("not favourite", StringComparison.Ordinal) && s.Say("Then") == had, $"{failed} | {s.Say("Then")}");
            s.SetFavorite("Then", false);
            await s.Pass();
            check($"renamed book: Jellyfin can't {what} at first: ... and taken off after that, it stays off", s.Say("Then").Contains("not favourite", StringComparison.Ordinal), s.Say("Then"));
        }

        // Whose mark it is, when the name goes to another book meanwhile.
        using (var s = new Shelf())
        {
            s.Put("A", Named("one ", 0));
            s.Put("B", Named("two ", 5000));
            await s.Pass();
            s.SetFavorite("A", true);
            s.SetFavorite("B", true, second: true);
            await s.Pass();
            var (a, b) = (s.Take("A"), s.Take("B"));
            s.Put("C", b);
            s.Put("B", a);
            s.FailSavesOfSecond = true;
            await s.Pass();
            s.FailSavesOfSecond = false;
            await s.Pass();
            var marks = (s.HasFavorite("B"), s.HasFavorite("C"), s.HasFavorite("C", second: true));
            check("renamed books: B to C and A to B, one listener's mark not saved at first: C has that one's alone", marks == (true, false, true), marks.ToString());
        }

        using (var s = new Shelf())
        {
            await s.Start([Three[0], Three[1]]);
            s.Put("Now", s.Take("Book"));
            s.FailSaves = true;
            await s.Pass();
            s.Put("Then", s.Take("Now").Take(1));
            await s.Pass();
            s.FailSaves = false;
            await s.Pass();
            check("renamed book: Jellyfin can't save the mark, and it is renamed again with half its files: it is a favourite", s.Say("Then").Contains(", favourite", StringComparison.Ordinal), s.Say("Then"));
        }

        using (var s = new Shelf())
        {
            await s.Start(Three);
            s.Put("Now", s.Take("Book"));
            s.FailSaves = true;
            await s.Pass();
            s.FailSaves = false;
            s.Say("Now"); // reads the index, whose next rebuild would make a pass once the tracker is started
            await s.Tracker.StartAsync(default); // it hears of a mark from then on
            s.SetFavorite("Now", true);
            s.SetFavorite("Now", false);
            await s.Tracker.StopAsync(default);
            await s.Pass();
            check("renamed book: marked and unmarked by its listener before a second try: it stays off", s.Say("Now").Contains("not favourite", StringComparison.Ordinal), s.Say("Now"));
        }
    }

    // The library as it was when Jellyfin started is what a change made while it was off goes by.
    private static async Task FirstLookAsync(Action<string, bool, string?> check)
    {
        using var s = new Shelf { Ready = false };
        s.Put("Book", Three);
        var had = await s.Give("Book");
        await Task.Delay(300); // BookService reads the index too, a little after a rebuild (ForgetGonePeople)
        s.Index.Invalidate();
        var reads = s.Reads;
        await s.Tracker.StartAsync(default);
        await Task.Delay(300);
        var early = s.Reads - reads;
        s.Ready = true;
        SpinWait.SpinUntil(() => s.Reads != reads, 5000);
        await Task.Delay(100);
        await s.Tracker.StopAsync(default);
        s.Put("Now", s.Take("Book").Select(f => f.Tagged()));
        await s.Pass();
        check("renamed book: while Jellyfin was off, scanned soon after it started: DogEar had looked as soon as it was ready, and its record follows it",
            early == 0 && s.Say("Now") == had, $"{early} | {s.Say("Now")}");
    }

    // A library of one folder, with what DogEar and Jellyfin keep for its books.
    private sealed class Shelf : IDisposable
    {
        private readonly string _data = Directory.CreateTempSubdirectory().FullName;
        private readonly string _author; // its folder on the shelf
        private readonly Dictionary<string, List<AudioBook>> _files = new();
        private readonly Dictionary<string, Folder> _folders = new();
        private readonly HashSet<string> _hidden = new();
        private readonly Dictionary<(Guid User, Guid Item), UserItemData> _watched = new();
        private readonly User _user = new("listener", "Default", "Default");
        private readonly User _second = new("another", "Default", "Default");
        private readonly IUserDataManager _userData;
        private readonly BookOverrides _overrides;
        private readonly ProgressStore _store;
        private readonly ListeningLog _listening;
        private readonly ILibraryManager _before = BaseItem.LibraryManager;
        private EventHandler<UserDataSaveEventArgs>? _saved;
        private EventHandler<ItemChangeEventArgs>? _made;

        public Shelf()
        {
            _author = _data + "/shelf/An Author/";
            var library = new CollectionFolder { Id = Guid.NewGuid(), Name = "Shelf", Path = "/config/root/default/Shelf" };
            var manager = Fake<ILibraryManager>.Create((m, a) => m.Name switch
            {
                "GetVirtualFolders" => new List<VirtualFolderInfo> { new() { Name = "Shelf", ItemId = library.Id.ToString("N"), CollectionType = CollectionTypeOptions.books, Locations = [_data + "/shelf"] } },
                "GetItemList" when a is [InternalItemsQuery q] => Listed(q),
                "GetItemById" or "RetrieveItem" when a is [Guid id] => id == FailItem ? throw new InvalidOperationException("database is locked") : _files.Values.SelectMany(f => f).Concat<BaseItem>(_folders.Values).Append(library).FirstOrDefault(i => i.Id == id),
                "add_ItemAdded" => _made += (EventHandler<ItemChangeEventArgs>)a![0]!, // ! : an event's own method has its handler
                "GetPeople" => new List<PersonInfo>(),
                "GetItemIds" when a is [InternalItemsQuery { User: { } by }] => _watched.Where(w => w.Key.User == by.Id && w.Value.IsFavorite).Select(w => w.Key.Item).ToList(),
                _ => Fakes.Nothing(m, a)
            });
            BaseItem.LibraryManager = manager;
            var paths = Fake<IApplicationPaths>.Create((m, a) => m.Name == "get_PluginConfigurationsPath" ? _data : Fakes.Nothing(m, a));
            var users = Fake<IUserManager>.Create((m, a) => m.Name switch
            {
                "GetUserById" => a is [Guid id] && id == _second.Id ? _second : _user,
                "GetUsers" => FailUsers ? throw new InvalidOperationException("database is locked") : new[] { _user, _second },
                _ => Fakes.Nothing(m, a)
            });
            _userData = Fake<IUserDataManager>.Create((m, a) => m.Name switch
            {
                "add_UserDataSaved" => _saved += (EventHandler<UserDataSaveEventArgs>)a![0]!, // ! : an event's own method has its handler
                "GetUserData" when a is [User by, BaseItem i] => DataOf(by, i),
                "SaveUserData" when a is [User user, BaseItem i, UserItemData d, UserDataSaveReason why, CancellationToken] => Save(user, i, d, why),
                _ => Fakes.Nothing(m, a)
            });
            _overrides = new BookOverrides(paths, NullLogger<BookOverrides>.Instance);
            _store = new ProgressStore(paths, NullLogger<ProgressStore>.Instance);
            _listening = new ListeningLog(paths, NullLogger<ListeningLog>.Instance);
            Index = new BookIndex(manager, _overrides, NullLogger<BookIndex>.Instance);
            var providers = Fake<IProviderManager>.Create(Fakes.Nothing);
            var covers = new CoverDownloader(Fake<System.Net.Http.IHttpClientFactory>.Create(Fakes.Nothing), providers);
            Books = new BookService(
                Index, _store, _userData, Fake<IChapterManager>.Create((m, a) => m.Name == "GetChapters" ? Array.Empty<ChapterInfo>() : Fakes.Nothing(m, a)), Fake<ISessionManager>.Create(Fakes.Nothing), manager,
                Fake<IImageProcessor>.Create(Fakes.Nothing), providers, covers, _overrides, new WatchState(_userData, manager, _store, Index, NullLogger<WatchState>.Instance), _listening, NullLogger<BookService>.Instance);
            var host = Fake<IServerApplicationHost>.Create((m, a) => m.Name == "get_CoreStartupHasCompleted" ? Ready : Fakes.Nothing(m, a));
            Tracker = new RenameTracker(Index, Books, _store, _overrides, manager, users, _userData, host, NullLogger<RenameTracker>.Instance);
        }

        public BookIndex Index { get; }

        public BookService Books { get; }

        public RenameTracker Tracker { get; }

        public bool Ready { get; set; } = true;

        public int Reads { get; private set; }

        public bool FailUsers { get; set; }

        public bool FailSaves { get; set; }

        public bool FailSavesOfSecond { get; set; }

        public Guid? FailItem { get; set; } // the item Jellyfin can't say anything of

        // "Book" there with all that can be kept for it, as the last pass saw it: what it has.
        public async Task<string> Start(Track[] files)
        {
            Put("Book", files);
            await Pass();
            var had = await Give("Book");
            await Pass();
            return had;
        }

        // The same for two books.
        public async Task<(string First, string Second)> Start(string first, Track[] files, string second, Track[] others)
        {
            Put(first, files);
            Put(second, others);
            await Pass();
            var had = (await Give(first), await Give(second));
            await Pass();
            return had;
        }

        // A book of these files, read by Jellyfin.
        public void Put(string name, IEnumerable<Track> files, bool inTagOrder = false)
        {
            var folder = _author + name;
            var alone = files.Count() == 1; // its folder is no item then: the file is the book (AudioResolver.cs v12.4 line 153)
            _files[name] = files.Select((f, i) => new AudioBook
            {
                IndexNumber = inTagOrder ? i + 1 : null,
                Id = (folder + "/" + f.Name).GetMD5(), Path = folder + "/" + f.Name, Name = Path.GetFileNameWithoutExtension(f.Name), Size = f.Size, RunTimeTicks = TicksOf(f),
                IsInMixedFolder = !alone, DateLastRefreshed = DateTime.UtcNow
            }).ToList();
            _folders.Remove(name);
            if (!alone)
            {
                _folders[name] = new Folder { Id = folder.GetMD5(), Path = folder, Name = name, DateLastRefreshed = DateTime.UtcNow };
            }
        }

        // Takes a book away: its files, as they were.
        public Track[] Take(string name)
        {
            _files.Remove(name, out var files);
            _folders.Remove(name);
            return files!.Select(f => new Track(Path.GetRelativePath(_author + name, f.Path), f.Size!.Value, f.RunTimeTicks / (double)Minute)).ToArray(); // ! : a book put there, whose files have sizes
        }

        public void Read(string name, Track[] files)
        {
            foreach (var (item, file) in _files[name].Zip(files))
            {
                item.RunTimeTicks = TicksOf(file);
            }
        }

        // Leaves a book's library out in the settings: Jellyfin and the disk have its files still.
        public void Hide(string name)
        {
            _hidden.Add(name);
            OnDisk(name, 0);
        }

        // Puts a book's files on disk, so much longer than Jellyfin has them.
        public void OnDisk(string name, int by)
        {
            Directory.CreateDirectory(_author + name);
            foreach (var item in _files[name])
            {
                using var file = File.Create(item.Path);
                file.SetLength(item.Size!.Value + by); // ! : each file put there has one
            }
        }

        public Guid FileId(string name, int file) => _files[name][file].Id;

        public void Listen(string name, int file)
        {
            var book = Of(name)!; // ! : put there
            Books.SetPosition(book, _user, book.StartOf(file) + (5 * Minute));
        }

        public void Mark(string name, int file)
        {
            Index.Invalidate();
            var book = Of(name)!; // ! : put there
            _store.AddBookmark(_user.Id, book.Id, file, 3 * Minute, "mark", book.KeyAt(file));
        }

        // Tells of a book's item, just made by Jellyfin.
        public async Task Made(string name)
        {
            Index.Invalidate();
            var item = Of(name)!.Representative; // ! : put there
            await Tracker.StartAsync(default);
            _made!(this, new ItemChangeEventArgs { Item = item }); // ! : the tracker listens
            await Tracker.StopAsync(default);
        }

        public string? Overview(string name) => Of(name)!.Representative.Overview; // ! : put there

        public void Pick(string name, string? overview = null)
        {
            var book = Of(name)!; // ! : put there
            var picked = new BookOverride { Match = new PickedMatch { Source = "Audible", Id = "B1", Title = "Picked" }, Overview = overview, HasItemEdits = overview is not null };
            picked.TieTo(book.KeyAt(0));
            _overrides.Set(book.Key, picked);
        }

        public string? Picked(string name) => _overrides.Get(Of(name)!.Key)?.Match?.Title; // ! : put there

        public Task Pass()
        {
            Index.Invalidate();
            return Tracker.MigrateAsync();
        }

        // All that can be kept for a book, in its second file when it has one.
        public async Task<string> Give(string name, bool favorite = true)
        {
            Index.Invalidate();
            var book = Of(name)!; // ! : put there
            var at = Math.Min(1, book.Files.Count - 1);
            SetFavorite(name, favorite);
            await Books.EditAsync(book, new EditRequest { Title = name + " edited", Author = "An Author", Overview = "Kept" }, default);
            _store.SaveSettings(_user.Id, book.Id, 1.5, null, null, book.KeyAt(0));
            Books.SetPosition(book, _user, book.StartOf(at) + (4 * Minute));
            _store.AddBookmark(_user.Id, book.Id, at, 2 * Minute, "mark", book.KeyAt(at));
            if (at > 0)
            {
                Books.EditChapters(book, new[] { "One", "Two", "Three" }.Take(book.Files.Count).Select((t, i) => new ChapterEditDto { FileIndex = i, Title = t }).ToList());
            }

            Index.Invalidate();
            return Say(name);
        }

        public bool Refuses(string name)
        {
            Index.Invalidate();
            return Books.RecordWaits(Of(name)!); // ! : put there
        }

        public Task Edit(string name, string title)
        {
            Index.Invalidate();
            return Books.EditAsync(Of(name)!, new EditRequest { Title = title, Author = "An Author" }, default); // ! : put there
        }

        public void SetFavorite(string name, bool on, bool second = false)
        {
            var (user, item) = (second ? _second : _user, Of(name)!.Representative); // ! : put there
            DataOf(user, item).IsFavorite = on;
            Save(user, item, DataOf(user, item), UserDataSaveReason.UpdateUserRating);
        }

        public bool HasFavorite(string name, bool second = false) => DataOf(second ? _second : _user, Of(name)!.Representative).IsFavorite; // ! : put there

        // What a book has: its title, whether it is a favourite (in Jellyfin and in DogEar), its speed, place, bookmarks and
        // chapters.
        public string Say(string name)
        {
            if (Of(name) is not { } book)
            {
                return name + " isn't listed";
            }

            var place = Books.GetResume(book, _user);
            var marks = _store.GetBookmarks(_user.Id, book.Id).Select(b => $"{b.FileIndex + 1} at {b.PositionTicks / Minute}");
            var favorite = DataOf(_user, book.Representative).IsFavorite && Books.IsFavorite(_user, book);
            return $"{book.Title}, {(favorite ? "favourite" : "not favourite")}, {(_store.GetSettings(_user.Id, book.Id).Book.Speed is { } speed ? speed + "x" : "no speed")}, "
                + $"{(place.IsStarted ? $"place {place.FileIndex + 1} at {place.PositionTicks / Minute}" : "no place")}, {(marks.Any() ? "bookmark " + string.Join(" and ", marks) : "no bookmarks")}"
                + (book.Files.Count > 1 ? $", chapters {string.Join(",", Books.GetChapters(book, out _).Select(c => c.Title))}" : string.Empty);
        }

        public void Dispose()
        {
            _saved = null;
            BaseItem.LibraryManager = _before;
            Index.Dispose();
            _overrides.Dispose();
            _store.Dispose();
            _listening.Dispose();
            Directory.Delete(_data, true);
        }

        private static long? TicksOf(Track file) => file.Minutes is { } minutes ? (long)(minutes * Minute) : null;

        private Book? Of(string name) => Index.GetBooks().FirstOrDefault(b => b.FolderPath == _author + name);

        private List<BaseItem> Listed(InternalItemsQuery q)
        {
            Reads++;
            return (q.IncludeItemTypes.Contains(BaseItemKind.Folder) ? _folders.Where(f => !_hidden.Contains(f.Key)).Select(f => (BaseItem)f.Value) : _files.Where(f => !_hidden.Contains(f.Key)).SelectMany(f => f.Value)).ToList();
        }

        private UserItemData DataOf(User user, BaseItem item)
        {
            var key = (user.Id, item.Id);
            return _watched.TryGetValue(key, out var data) ? data : _watched[key] = new UserItemData { Key = item.Id.ToString() };
        }

        private object? Save(User user, BaseItem item, UserItemData data, UserDataSaveReason why)
        {
            if (FailSaves || (FailSavesOfSecond && user.Id == _second.Id))
            {
                data.IsFavorite = false; // the live copy was changed, and wasn't kept
                throw new InvalidOperationException("database is locked");
            }

            _saved?.Invoke(this, new UserDataSaveEventArgs { UserId = user.Id, Item = item, UserData = data, SaveReason = why });
            return null;
        }
    }
}
