// The description and genres in the new files: the ones the book's page shows (dogear-bug-combine-drops-file-tags).
using Jellyfin.Plugin.DogEar.Combine;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Metadata;
using MediaBrowser.Model.Entities;
using static Sound;
using Book = Jellyfin.Plugin.DogEar.Library.Book;

sealed class Descriptions : Shop
{
    private const string First = "The first; a = b.\nLine two, \u00e9.", FirstMade = First + " | Fantasy+Epic", Second = "The second. | Horror";

    public static IEnumerable<Func<Descriptions, Task>> Tests()
    {
        foreach (var format in AudioFormat.All)
        {
            yield return t => t.Written("only its files have, combined", format, true, _ => { }, FirstMade);
            yield return t => t.Written("only its files have, each converted", format, false, _ => { }, FirstMade, Second);
        }

        yield return t => t.Written("its second file alone has, combined", AudioFormat.Aac, true, b => (b.Files[0].Overview, b.Files[0].Genres) = (" ", ["Epic"]), "The second. | Epic");
        foreach (var format in AudioFormat.All)
        {
            yield return t => t.Narrators("two of an edit's", format, true, b => t.overrides.Set(b.Key, new BookOverride { HasItemEdits = true, Narrators = ["Ann Reader", "Bob Reader, Jr."] }), "Ann Reader+Bob Reader, Jr.");
        }

        yield return t => t.Narrators("its match's", AudioFormat.Aac, true, b => b.Representative.SetProviderId(ProviderKeys.Narrators, "Ann Reader\nBob Reader, Jr."), "Ann Reader+Bob Reader, Jr.");
        void OfFiles(Descriptions t, Book b) => (t.narrators[b.Files[0].Id], t.narrators[b.Files[1].Id]) = (["Ann Reader"], ["Second Reader"]);
        yield return t => t.Narrators("its files', combined", AudioFormat.Aac, true, b => OfFiles(t, b), "Ann Reader");
        yield return t => t.Narrators("its files', each converted", AudioFormat.Aac, false, b => OfFiles(t, b), "Ann Reader", "Second Reader");
        yield return t => t.NarratorsUnread();

        foreach (var oneFile in new[] { true, false })
        {
            var how = oneFile ? "combined" : "each converted";
            string[] Each(string made) => oneFile ? [made] : [made, made];
            yield return t => t.Written($"its own item has, {how}", AudioFormat.Mp3, oneFile, b => (b.Representative.Overview, b.Representative.Genres) = ("The book's.", ["Epic"]), Each("The book's. | Epic"));
            yield return t => t.Written($"an edit emptied, {how}", AudioFormat.Mp3, oneFile, b => t.overrides.Set(b.Key, new BookOverride { HasItemEdits = true, OverviewEmptied = true, GenresEmptied = true }), Each(" | "));
            yield return t => t.Written($"an edit still owed to its item has, {how}", AudioFormat.Aac, oneFile, b => t.overrides.Set(b.Key, new BookOverride { HasItemEdits = true, Overview = "Edited.", Genres = ["Edited"], PutBackSince = DateTime.UtcNow, Owed = RecordParts.Edit }), Each("Edited. | Edited"));
        }
    }

    // A tag's values as Jellyfin takes them apart: at U+001F, each trimmed.
    private static string Values(string tag) => string.Join('+', tag.Split('\u001F').Select(v => v.Trim()));

    // The new files' narrators, an edit's or those give brings.
    private async Task Narrators(string whose, AudioFormat format, bool oneFile, Action<Book> give, params string[] expected)
    {
        var (book, files) = await MixedBook("Described", [(".flac", ["-c:a", "flac"]), (".flac", ["-c:a", "flac"])], 1);
        give(book);
        await combiner.StartAsync(book, oneFile, format, default);
        var status = await Done(book);
        var said = new List<string>();
        foreach (var file in Made(book, files, format, oneFile)) { said.Add(Values(Tag(await ProbeAll(file), "composer"))); }
        Check($"narrators, {whose} ({format.Name}): in the new files", said.SequenceEqual(expected), $"{status.Message} [{string.Join("] [", said)}]");
    }

    private async Task NarratorsUnread()
    {
        var (book, files) = await MixedBook("Described", [(".flac", ["-c:a", "flac"]), (".flac", ["-c:a", "flac"])], 1);
        narrators[book.Files[0].Id] = null;
        await combiner.StartAsync(book, true, AudioFormat.Aac, default);
        var status = await Done(book);
        Check("narrators Jellyfin can't give now: nothing is made without them", status.State == "failed" && Untouched(book, files), $"{status.State} {status.Message}");
    }

    private static string[] Made(Book book, string[] files, AudioFormat format, bool oneFile) =>
        oneFile ? [Path.Combine(book.FolderPath!, "Described" + format.Extension)] : files.Select(f => Path.ChangeExtension(f, format.Extension)).ToArray(); // ! : MixedBook gives it a folder

    // What the new files say, "description | genres" each, of a book whose two files have a description and genres.
    private async Task Written(string what, AudioFormat format, bool oneFile, Action<Book> change, params string[] expected)
    {
        var (book, files) = await MixedBook("Described", [(".flac", ["-c:a", "flac"]), (".flac", ["-c:a", "flac"])], 1);
        (book.Files[0].Overview, book.Files[0].Genres) = (First, ["Fantasy", "Epic"]);
        (book.Files[1].Overview, book.Files[1].Genres) = ("The second.", ["Horror"]);
        change(book);
        var refused = await combiner.StartAsync(book, oneFile, format, default);
        var status = await Done(book);
        var said = new List<string>();
        foreach (var file in Made(book, files, format, oneFile))
        {
            var tags = await ProbeAll(file);
            // Jellyfin reads an MP3's description from TIT3, not from what ffmpeg writes as its comment.
            said.Add($"{Tag(tags, format.Mp4 ? "comment" : "TIT3")} | {Values(Tag(tags, "genre"))}");
        }

        Check($"description and genres {what} ({format.Name}): in the new files", said.SequenceEqual(expected), $"{refused}{status.Message} [{string.Join("] [", said)}]");
    }
}
