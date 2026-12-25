// Files that state no length, which ffprobe then guesses from their start, often many times off.
using Jellyfin.Plugin.DogEar.Api;
using Jellyfin.Plugin.DogEar.Combine;
using Jellyfin.Plugin.DogEar.Library;
using MediaBrowser.Model.Entities;
using static Sound;
using Book = Jellyfin.Plugin.DogEar.Library.Book;

sealed class GuessedLengths : Shop
{
    public static IEnumerable<Func<GuessedLengths, Task>> Tests()
    {
        foreach (var (kind, opening) in new[] { ("long", 0), ("short", 1) })
        {
            yield return t => t.Mixed(kind, opening);
        }

        foreach (var (ext, encode, format, copy) in new[]
        {
            (".mp3", mp3NoLength, AudioFormat.Mp3, true),
            (".mp3", mp3NoLength, AudioFormat.Aac, false),
            (".aac", new[] { "-c:a", "aac", "-b:a", "64k" }, AudioFormat.Aac, true),
            (".aac", new[] { "-c:a", "aac", "-b:a", "64k" }, AudioFormat.Opus, false),
        })
        {
            yield return t => t.OneFormat(ext, encode, format, copy);
        }

        yield return t => t.ConvertedEach();
        foreach (var oneFile in new[] { false, true })
        {
            yield return t => t.TooShort(oneFile);
        }
    }

    // 30 s of noise but for its first 2 s, quiet (or the other way round, opening 1): in a file that doesn't state its length,
    // ffprobe guesses one many times off.
    private static string Misguessed(int opening) => $"anoisesrc=duration=30:sample_rate=44100,volume='if(lt(t,2),{opening},{1 - opening})':eval=frame";

    // A place at 10 s and a bookmark at 5 s of a book's second file, whose first plays 30 s and is guessed wrong: the guess.
    private async Task<ProbeInfo> MarkSecond(Book b)
    {
        var guess = (await FfTools.ProbeAsync("ffprobe", b.Files[0].Path, default))!;
        b.Files[0].RunTimeTicks = TimeSpan.FromSeconds(guess.DurationSeconds).Ticks;
        store.Set(user.Id, b.Files[1].Id, TimeSpan.FromSeconds(10).Ticks, false);
        store.AddBookmark(user.Id, b.Id, 1, TimeSpan.FromSeconds(5).Ticks, "guessed");
        return guess;
    }

    private async Task CheckMarksMoved(string kind, Book b, CombineStatusDto done, string made)
    {
        var item = FileItem(made, 60);
        var moved = done.State == "done" ? await combiner.ApplyPendingAsync(new[] { OneFileBook(item, b.FolderPath!, b.Title) }) : 0;
        var (place, mark) = (store.Get(user.Id, item.Id)?.P / 1e7, store.GetBookmarks(user.Id, item.Id).FirstOrDefault()?.PositionTicks / 1e7);
        Check($"combine: {kind}: the place and the bookmark at the same moment", moved == 1 && Math.Abs(place - 40 ?? 9) < 0.1 && Math.Abs(mark - 35 ?? 9) < 0.1, $"{moved} {place} {mark}");
    }

    // A file that doesn't state its length: ffprobe guesses it, and the bit rate, from its start (a .aac file of 30 s that opens
    // quiet is 480 s at 4 kbps to it, one that opens loud 3 s). It isn't damaged, the new file is as good as it was, and
    // everyone's place and bookmarks, kept by the guess until now, go to the same moment of the new file.
    private async Task Mixed(string kind, int opening)
    {
        var (guessBook, guessFiles) = await MixedBook("Mixed guessed " + kind, new[] { (".aac", aac), (".m4a", new[] { "-c:a", "aac", "-b:a", "32k" }) }, 30);
        await Make(guessFiles[0], Misguessed(opening), "-c:a", "aac", "-b:a", "64k");
        var guess = await MarkSecond(guessBook);
        var guessRefused = await combiner.StartAsync(guessBook, true, AudioFormat.Aac, default);
        var guessStatus = await Done(guessBook.Id);
        var guessOut = Path.Combine(guessBook.FolderPath!, guessBook.Title + ".m4b");
        var guessMade = File.Exists(guessOut) ? await FfTools.ProbeAsync("ffprobe", guessOut, default) : null;
        Check($"combine: mixed, a file whose length ffprobe guesses {kind}: combined in full, at its own bit rate",
            (kind == "long" ? guess.DurationSeconds > 400 : guess.DurationSeconds < 4) && guessRefused is null && guessStatus.State == "done" && guessMade is not null && Math.Abs(guessMade.DurationSeconds - 60) < 0.2 && (kind == "short" || guessMade.BitRate > 40_000),
            $"{guess.DurationSeconds} {guessRefused} {guessStatus.State} {guessStatus.Message} {guessMade}");
        await CheckMarksMoved($"mixed, a file whose length ffprobe guesses {kind}", guessBook, guessStatus, guessOut);
    }

    // A book in one format whose files state no length (dogear-bug-combine-mp3-guessed-length): the guess failed the new
    // file's check, or put the second file's sound and chapter minutes late. Its files are still copied where the format is
    // theirs.
    private async Task OneFormat(string ext, string[] encode, AudioFormat format, bool copy)
    {
        var kind = $"{ext[1..]} files that state no length, into {format.Name}";
        var (unsaidBook, unsaidFiles) = await MixedBook("Unsaid " + kind, new[] { (ext, encode), (ext, encode) }, 30);
        await Make(unsaidFiles[0], Misguessed(0), encode);
        var unsaid = await MarkSecond(unsaidBook);
        var unsaidList = Path.Combine(work, "unsaid.txt");
        File.WriteAllText(unsaidList, ListOf(unsaidFiles));
        // An .aac file's header on each packet goes when it is copied to an m4b.
        var unsaidSound = copy ? await PacketHash(new[] { "-f", "concat", "-safe", "0", "-i", unsaidList }.Concat(ext == ".aac" ? new[] { "-bsf:a", "aac_adtstoasc" } : Array.Empty<string>()).ToArray()) : string.Empty;
        var unsaidRefused = await combiner.StartAsync(unsaidBook, true, format, default);
        var unsaidStatus = await Done(unsaidBook.Id);
        var unsaidOut = Path.Combine(unsaidBook.FolderPath!, unsaidBook.Title + format.Extension);
        var unsaidProbe = await ProbeAll(unsaidOut);
        var unsaidTone = (await Tones(unsaidOut, 2))[1];
        var unsaidChapter = ChapterStarts(unsaidProbe).ElementAtOrDefault(1);
        Check($"combine: {kind}: in full, the second file's chapter where its sound starts",
            Math.Abs(unsaid.DurationSeconds - 30) > 10 && unsaidRefused is null && unsaidStatus.State == "done" && Math.Abs(Seconds(unsaidProbe) - 60) < 0.3 && Math.Abs(unsaidChapter - 30) < 0.1 && Math.Abs(unsaidTone.Start + unsaidTone.Length - 60) < 0.2,
            $"{unsaid.DurationSeconds} {unsaidRefused} {unsaidStatus.State} {unsaidStatus.Message} {Seconds(unsaidProbe)} {unsaidChapter} {unsaidTone}");
        if (copy)
        {
            Check($"combine: {kind}: copied, not encoded again", unsaidSound.Length > 0 && await PacketHash("-i", unsaidOut) == unsaidSound);
        }

        await CheckMarksMoved(kind, unsaidBook, unsaidStatus, unsaidOut);
    }

    // Converted each on its own, such a file was refused the same way.
    private async Task ConvertedEach()
    {
        var (eachBook, eachFiles) = await MixedBook("Unsaid converted", new[] { (".mp3", mp3NoLength), (".mp3", mp3Tone) }, 30);
        await Make(eachFiles[0], Misguessed(0), mp3NoLength);
        await MarkSecond(eachBook);
        var eachRefused = await combiner.StartAsync(eachBook, false, AudioFormat.Opus, default);
        var eachStatus = await Done(eachBook.Id);
        var eachLengths = new List<double>();
        foreach (var f in eachFiles) { eachLengths.Add(Seconds(await ProbeAll(Path.ChangeExtension(f, ".m4b")))); }
        Check("convert: a file that states no length", eachRefused is null && eachStatus.State == "done" && eachLengths.All(s => Math.Abs(s - 30) < 0.2), $"{eachRefused} {eachStatus.State} {eachStatus.Message} {string.Join(" ", eachLengths)}");
        var eachMade = eachFiles.Select(f => FileItem(Path.ChangeExtension(f, ".m4b"), 30)).ToList();
        var eachNew = new Book { Key = eachBook.Key, Id = eachBook.Id, LibraryId = Library, Representative = eachBook.Representative, Files = eachMade, Title = eachBook.Title, FolderTitle = eachBook.Title, FolderPath = eachBook.FolderPath, DateAdded = DateTime.UtcNow, Keys = eachMade.Select(_ => (FileKey?)null).ToList() };
        var eachMoved = eachStatus.State == "done" ? await combiner.ApplyPendingAsync(new[] { eachNew }) : 0;
        var (eachPlace, eachMark) = (store.Get(user.Id, eachMade[1].Id)?.P / 1e7, store.GetBookmarks(user.Id, eachNew.Id).FirstOrDefault());
        Check("convert: a file that states no length: the place and the bookmark in the file after it stay there", eachMoved == 1 && eachPlace is > 9.9 and < 10.1 && eachMark is { FileIndex: 1, PositionTicks: > 49_000_000 and < 51_000_000 }, $"{eachMoved} {eachPlace} {eachMark?.FileIndex} {eachMark?.PositionTicks}");
    }

    // A length guessed too short: Jellyfin has the file's later chapters, past the end it takes the file to have.
    private async Task TooShort(bool oneFile)
    {
        var (shortBook, shortFiles) = await MixedBook("Guessed short " + oneFile, new[] { (".mp3", mp3NoLength), (".mp3", mp3NoLength) }, 30);
        await Make(shortFiles[0], Misguessed(1), mp3NoLength);
        await MarkSecond(shortBook);
        chapters[shortBook.Files[0].Id] = Enumerable.Range(0, 6).Select(n => new ChapterInfo { Name = "Part " + n, StartPositionTicks = TimeSpan.FromSeconds(5 * n).Ticks }).ToList();
        var shortRefused = await combiner.StartAsync(shortBook, oneFile, AudioFormat.Opus, default);
        var shortStatus = await Done(shortBook.Id);
        var shortStarts = ChapterStarts(await ProbeAll(oneFile ? Path.Combine(shortBook.FolderPath!, shortBook.Title + ".m4b") : Path.ChangeExtension(shortFiles[0], ".m4b")));
        Check($"{(oneFile ? "combine" : "convert")}: a file whose length is guessed too short keeps its last chapters",
            shortBook.Files[0].RunTimeTicks < TimeSpan.FromSeconds(24).Ticks && shortStarts.Take(6).Select(x => Math.Round(x)).SequenceEqual(new double[] { 0, 5, 10, 15, 20, 25 }),
            $"{shortBook.Files[0].RunTimeTicks} {shortRefused} {shortStatus.State} {shortStatus.Message} {string.Join(" ", shortStarts)}");
    }
}
