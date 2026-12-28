using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Api;
using Jellyfin.Plugin.DogEar.Library;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;
using BaseItem = MediaBrowser.Controller.Entities.BaseItem;

namespace Jellyfin.Plugin.DogEar.Combine;

/// <summary>
/// One job, in the order it runs: the plan (the new files, their names, chapters and tags), encoding each with ffmpeg,
/// checking the results, and the commit that moves the originals aside and puts the new files in place.
/// </summary>
public sealed partial class M4bCombiner
{
    private async Task RunAsync(Book book, bool oneFile, AudioFormat format, CombineStatusDto status, CancellationToken ct)
    {
        try
        {
            await _one.WaitAsync(ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is OperationCanceledException or ObjectDisposedException)
        {
            status.State = "failed"; // the server stopped while it waited its turn
            status.Message = "Cancelled.";
            return;
        }

        var folder = book.FolderPath!; // ! : CannotConvert refuses a book without its own folder
        var work = string.Empty; // the job's work folder, once made
        var outputs = new List<Output>();
        var noted = false; // this job's record is written: the job deletes it when it ends
        var keepRecord = false; // an undo that couldn't put every original back: the next start tries again
        try
        {
            if (Stuck() is { } stuck)
            {
                throw new InvalidOperationException(stuck);
            }

            book = Unchanged(book); // it may have waited its turn for hours
            status.State = "running";
            status.Message = "Reading the files";
            var firstFile = _books.FirstFileNarrators(book); // now, when a failed read costs nothing yet
            (outputs, var startOf) = await PlanJobAsync(book, oneFile, format, status, ct).ConfigureAwait(false);

            // A name nobody can know, and closed to others: the temporary folder is every local user's. That
            // one is made first when it is missing (a cache cleared at a restart): .NET doesn't, except on Windows.
            Directory.CreateDirectory(Path.GetTempPath());
            work = Directory.CreateTempSubdirectory("abp-combine-").FullName;

            // On record before the first file is written, so a start after the server was killed finds what to clean up.
            var job = new RunningJob { Folder = folder, Work = work, Partials = outputs.Select(o => o.Partial).ToList(), Finals = outputs.Select(o => o.Final).ToList() };
            NoteJob(job);
            noted = true;
            await EncodeAllAsync(book, outputs, format, work, status, ct).ConfigureAwait(false);
            status.State = "verifying";
            status.Message = outputs.Count > 1 ? "Checking the new files" : "Checking the new file";
            await VerifyAsync(book, outputs, format, ct).ConfigureAwait(false);
            outputs.ForEach(o => ToDisk(o.Partial));
            book = Unchanged(book); // files can be added to it while hours of it are encoded, or the book edited or matched
            Commit(book, folder, oneFile, outputs, startOf, firstFile, job, ref keepRecord);
            status.Message = outputs.Count > 1 ? "Adding the new files to the library" : "Adding the new file to the library";
            var listed = await MoveNowAsync(book, job, ct).ConfigureAwait(false);
            status.State = "done";
            status.Percent = 100;
            status.OutputPath = outputs[0].Final;
            status.Message = DoneMessage(book, oneFile, format, outputs) + (listed ? string.Empty : LaterMessage);
            _logger.LogInformation("DogEar: {Message} ('{Title}')", status.Message, book.Title);
        }
        catch (Exception ex)
        {
            status.State = "failed";
            status.Message = ex is OperationCanceledException ? "Cancelled." : ex.Message;
            _logger.LogWarning(ex, "DogEar: changing the files of '{Title}' failed", book.Title);
            outputs.ForEach(o => TryDelete(o.Partial));
        }
        finally
        {
            TryDeleteWork(work);
            if (noted && !keepRecord)
            {
                _runningFile.Delete(); // done, or undone: nothing left for a start to clean up (a failure is logged)
            }

            _one.Release();
        }
    }

    // Everyone's places move to a book of exactly the files the job was given (ApplyPendingAsync): one with a file added,
    // removed or renamed since would never be found, and they would be lost. Looked up by its files first: a second file gives
    // a one-file book another id (its folder's). Returns the book as it is now, its edits and match since included.
    private Book Unchanged(Book book)
    {
        _index.Invalidate(); // as Jellyfin has it now, or as it was last read when Jellyfin's database can't be
        var listed = book.Files.Select(f => _index.FindByAnyId(f.Id)).FirstOrDefault(b => b is not null) ?? _index.GetBook(book.Id);
        if (listed is not null && !listed.Files.Select(f => f.Path).SequenceEqual(book.Files.Select(f => f.Path)))
        {
            throw new InvalidOperationException("The book's files have changed since this was started. Nothing was changed: start it again.");
        }

        return listed ?? book;
    }

    // Written through to the disk: after a power cut just after the change, its new files are whole.
    private static void ToDisk(string file)
    {
        using var handle = File.OpenHandle(file, FileMode.Open, FileAccess.ReadWrite);
        RandomAccess.FlushToDisk(handle);
    }

    // The new files, from the book's files read with ffprobe, and where each old file starts in them (in book ticks);
    // refused when there is nothing to do or no encoder for it.
    private async Task<(List<Output> Outputs, Func<int, long> StartOf)> PlanJobAsync(Book book, bool oneFile, AudioFormat format, CombineStatusDto status, CancellationToken ct)
    {
        var found = await ProbeAllAsync(book, ct).ConfigureAwait(false);
        if (CannotRead(book, found) is { } unreadable)
        {
            throw new InvalidOperationException(unreadable);
        }

        var probes = found.Select(p => p!).ToList(); // CannotRead refused any null
        var mixed = oneFile && Mixed(probes);
        // The most any file has, but no more than 48 kHz: one 96 kHz file would have the whole book encoded at it, taking
        // over twice as long for nothing at these bitrates.
        var rate = format.SampleRate ?? Math.Min(48_000, probes.Max(p => p.SampleRate));
        // A guessed length would put the chapters wrong. Files that become one go to ffmpeg one way, so one that states none has
        // all measured. A file left as it is needs none.
        var measureAll = mixed || probes.Any(p => p.StatedSeconds is null);
        bool ToMeasure(ProbeInfo p) => oneFile ? measureAll : p.StatedSeconds is null && p.Codec != format.Codec;
        if ((oneFile ? !Copies(probes, format) : probes.Any(p => p.Codec != format.Codec)) && !_encoder.SupportsEncoder(format.Encoder))
        {
            throw new InvalidOperationException($"This server's ffmpeg can't encode {format.Name}: it has no {format.Encoder} encoder. Jellyfin's own ffmpeg (jellyfin-ffmpeg) has it.");
        }

        if (probes.Any(ToMeasure))
        {
            status.Message = "Measuring the files";
            probes = await MeasureAsync(book, probes, ToMeasure, rate, ChannelsOf(probes), ct).ConfigureAwait(false);
        }

        // Each old file's length: Jellyfin's, but a measured file's own, as Jellyfin has the guess, or none.
        var lengths = probes.Select((p, i) => !p.Measured && book.Files[i].RunTimeTicks is > 0 and var known ? known : TimeSpan.FromSeconds(p.DurationSeconds).Ticks).ToList();
        var outputs = Plan(book, oneFile, format, probes, _books.ChaptersAtLengths(book, lengths), mixed ? rate : null);
        if (outputs.Count == 0)
        {
            throw new InvalidOperationException(AlreadyIn(book, format));
        }

        return (outputs, index => lengths.Take(index).Sum());
    }

    // One channel or two: the most any of the files has, no more than two.
    private static int ChannelsOf(IEnumerable<ProbeInfo> probes) => Math.Clamp(probes.Max(p => p.Channels), 1, 2);

    // Each new file in turn, the job's percent following the whole book's length.
    private async Task EncodeAllAsync(Book book, List<Output> outputs, AudioFormat format, string work, CombineStatusDto status, CancellationToken ct)
    {
        var cover = await CoverAsync(book, work, ct).ConfigureAwait(false);
        var total = outputs.Sum(o => o.Seconds);
        var before = 0.0;
        for (var n = 0; n < outputs.Count; n++)
        {
            var o = outputs[n];
            status.Message = o.Copy ? "Joining the files (no re-encoding)"
                : outputs.Count > 1 ? $"Encoding file {n + 1} of {outputs.Count} to {format.Name} {o.Kbps} kbps"
                : $"Encoding to {format.Name} {o.Kbps} kbps";
            var done = before;
            await EncodeAsync(book, o, format, cover, work, seconds =>
            {
                // Never back: jellyfin-ffmpeg 7's last time, for a file with a cover, is the cover's own (0.04 s).
                if (total > 0)
                {
                    status.Percent = Math.Clamp(Math.Round((done + seconds) / total * 100, 1), status.Percent, 99.9);
                }
            }, ct).ConfigureAwait(false);
            before += o.Seconds;
        }
    }

    // Each new file read back: its length and chapters as planned, or the job fails before anything moves. An MP4 file says it is
    // as long as planned though ffmpeg passed over a damaged part of a source, as the frames after it keep their times:
    // there the sound itself is counted. So does one whose sources are joined as they are, a part of one missing: there the
    // sources' frames are counted, where they state how many.
    private async Task VerifyAsync(Book book, List<Output> outputs, AudioFormat format, CancellationToken ct)
    {
        var checks = await EachAsync(outputs, (o, token) => FfTools.ProbeAsync(_encoder.ProbePath, o.Partial, token), ct).ConfigureAwait(false);
        for (var n = 0; n < outputs.Count; n++)
        {
            var (o, check) = (outputs[n], checks[n]);
            // The lengths files state are each a little off, so more is let by for a long book, but not when all were measured,
            // nor much when ffmpeg complained as it read them: it passes over a damaged part, and ends well.
            var off = MeasuredSlack + (0.1 * o.Inputs.Count);
            var slack = o.Sources.All(p => p.Measured) ? MeasuredSlack : o.Complained ? off : Math.Max(MeasuredSlack, o.Seconds * 0.005);
            if (check is null || Math.Abs(check.DurationSeconds - o.Seconds) > slack || check.ChapterCount != o.Chapters.Count)
            {
                var which = outputs.Count > 1 ? " (" + Path.GetFileName(o.Final) + ")" : string.Empty;
                throw new InvalidOperationException(check is null
                    ? $"The new file{which} can't be read."
                    : $"The new file{which} doesn't match: {check.DurationSeconds:0}s and {check.ChapterCount} chapters, expected {o.Seconds:0}s and {o.Chapters.Count}.");
            }

            if (format.Mp4)
            {
                // Joined, a frame is as long as the sources': the most any has, as one cut by an edit list holds more than it plays.
                var sound = !o.Copy ? format.SecondsOf(check.Frames, check.SampleRate)
                    : o.Sources.All(p => p.Frames > 0) ? check.Frames * o.Sources.Max(p => p.DurationSeconds / p.Frames) : o.Seconds;
                var missing = o.Seconds - sound;
                if (missing > (o.Copy ? Math.Min(slack, off) : slack))
                {
                    var from = string.Join(", ", o.Inputs.Take(3).Select(i => Path.GetFileName(book.Files[i].Path))) + (o.Inputs.Count > 3 ? "..." : string.Empty);
                    throw new InvalidOperationException($"{missing:0} s of sound are missing from the new file: ffmpeg couldn't read a part of {from}, which may be damaged. Nothing was changed.");
                }
            }
        }
    }

    private static string DoneMessage(Book book, bool oneFile, AudioFormat format, List<Output> outputs) => oneFile
        ? $"Combined {book.Files.Count} files into {Path.GetFileName(outputs[0].Final)}. The originals are in {OriginalsFolder}."
        : outputs.Count == 1
            ? $"Converted {Path.GetFileName(book.Files[outputs[0].Inputs[0]].Path)} to {Path.GetFileName(outputs[0].Final)}. The original is in {OriginalsFolder}."
            : $"Converted {outputs.Count} files to {format.Name}. The originals are in {OriginalsFolder}.";

    // The commit: originals aside, the new files in place. If any of it fails, everything moved goes back, so the book is
    // left as it was (the new files are then deleted with the other leftovers). <paramref name="keepRecord"/> is set when
    // an original couldn't be put back: the job's record stays for the next start.
    private void Commit(Book book, string folder, bool oneFile, List<Output> outputs, Func<int, long> startOf, (string? Match, string[] Narrators) firstFile, RunningJob job, ref bool keepRecord)
    {
        // A listener is looked for once the migration is recorded, just before the files move: recording it reads every
        // user's place, bookmarks and played marks, and Play pressed meanwhile would have the files moved from under it.
        var converted = outputs.SelectMany(o => o.Inputs).ToHashSet();
        var newPaths = NewFileList(book, oneFile, outputs);
        var originals = book.Files.Where((_, i) => converted.Contains(i)).Select(f => f.Path).ToList();
        job.Committing = true;
        job.NewPaths = newPaths;
        job.Migration = Guid.NewGuid();
        job.Originals = originals.Select(f => new RunningMove { From = f, To = OriginalsTarget(folder, f) }).ToList();
        NoteJob(job);
        RecordMigration(book, newPaths, job.Migration, startOf, firstFile);
        var moved = new List<(string From, string To)>();
        var placed = new List<string>();
        try
        {
            if (IsPlaying(book))
            {
                throw new InvalidOperationException("Someone started listening while it was being converted; nothing was changed. Try again later.");
            }

            MoveOriginals(folder, originals, moved);
            foreach (var o in outputs)
            {
                File.Move(o.Partial, o.Final);
                placed.Add(o.Final);
            }
        }
        catch (Exception ex)
        {
            var back = UndoCommit(folder, moved, job.Migration, job.NewPaths);
            var left = DeleteNewFiles(placed); // before KeepUndo, whose record no longer names them, should the server stop meanwhile
            if (!back)
            {
                KeepUndo(job);
                keepRecord = true;
            }

            if (left.Count > 0)
            {
                throw new InvalidOperationException($"{ex.Message} Something on the server has a new file open, so it couldn't be deleted. Once the book's original files are all in place, delete it by hand, or the book has that part twice: {string.Join(", ", left)}", ex);
            }

            throw;
        }

        RecordMatchAgain(book, job.Migration);
    }

    // What the job writes: one file of every source (combining), or one of each source not yet in the format, which
    // keeps the book's files (converting). Names are chosen here, so each partial file sits beside its new file.
    // decodeRate: the sample rate to decode each file at on its own, for files in different formats made into one.
    private List<Output> Plan(Book book, bool oneFile, AudioFormat format, IReadOnlyList<ProbeInfo> probes, IReadOnlyList<ChapterDto> chapters, int? decodeRate)
    {
        // The sources too: on a file system that ignores case, "Book.M4B" is where "Book.m4b" would go.
        var claimed = new HashSet<string>(book.Files.Select(f => f.Path), StringComparer.OrdinalIgnoreCase);
        var outputs = new List<Output>();
        if (oneFile)
        {
            var folder = book.FolderPath!; // ! : CannotConvert refuses a book without its own folder
            var name = FfTools.SafeFileName(book.Title);
            var final = FreeName(folder, name, "combined", format.Extension, claimed);
            outputs.Add(NewOutput(Enumerable.Range(0, probes.Count).ToList(), final, Tags(book, format, null, book.Files)));
            return outputs;
        }

        for (var i = 0; i < probes.Count; i++)
        {
            if (probes[i].Codec == format.Codec)
            {
                continue; // already in the format: stays as it is
            }

            var source = book.Files[i].Path;
            var dir = Path.GetDirectoryName(source)!; // ! : a file's path always has a folder
            var stem = WithoutFormatName(Path.GetFileNameWithoutExtension(source));
            var final = FreeName(dir, stem, format.Name, format.Extension, claimed);
            var own = chapters.Where(c => c.FileIndex == i).ToList();
            var title = book.Files.Count == 1 ? null : own.Count == 1 ? own[0].Title : book.Files[i].Name ?? stem;
            var tags = Tags(book, format, title, new[] { book.Files[i] });
            if (probes.Any(p => p.Codec == format.Codec))
            {
                // Beside a file left as it is, its own numbers, or none: the tags can be what orders the book, once every
                // file has one (BookIndex.OrderFiles).
                tags["track"] = book.Files[i].IndexNumber?.ToString(CultureInfo.InvariantCulture);
                tags["disc"] = book.Files[i].ParentIndexNumber?.ToString(CultureInfo.InvariantCulture);
            }
            else if (book.Files.Count > 1)
            {
                tags["track"] = (i + 1).ToString(CultureInfo.InvariantCulture) + "/" + book.Files.Count.ToString(CultureInfo.InvariantCulture);
            }

            outputs.Add(NewOutput(new[] { i }, final, tags));
        }

        return outputs;

        Output NewOutput(IReadOnlyList<int> inputs, string final, Dictionary<string, string?> tags)
        {
            var sources = inputs.Select(i => probes[i]).ToList();
            var channels = ChannelsOf(sources);
            // Its own ending may not fit after a long name: that is cut, and the file's number tells them apart.
            var partial = TextCut.Utf8(Path.GetFileName(final), 200) + " " + (inputs[0] + 1).ToString(CultureInfo.InvariantCulture) + PartialExtension;
            return new Output(
                inputs,
                Path.Combine(Path.GetDirectoryName(final)!, partial), // ! : FreeName gives a path in a folder
                final,
                ChaptersOf(chapters, inputs, probes),
                tags,
                Copies(sources, format),
                format.Kbps(sources.Max(p => p.BitRate), channels),
                channels,
                sources.Sum(p => p.DurationSeconds),
                sources,
                decodeRate);
        }
    }

    // The folder's own file system says: ext4 takes 255 bytes a name, NTFS and exFAT 255 characters, on any system.
    private static bool TooLong(string path)
    {
        try
        {
            File.GetAttributes(path);
            return false;
        }
        catch (PathTooLongException)
        {
            return true;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return Path.GetFileName(path).Length > 255; // no such file yet; Windows doesn't say why it refuses a name
        }
    }

    // stem + extension in dir, else "stem (suffix)" + extension, claimed for this job; a name is taken by any file or folder
    // already there (the sources included) and by another new file of this job. A name too long for the file system is refused, not
    // cut: the book's order goes by its files' names.
    private static string FreeName(string dir, string stem, string suffix, string extension, HashSet<string> claimed)
    {
        foreach (var name in new[] { stem + extension, stem + " (" + suffix + ")" + extension })
        {
            var path = Path.Combine(dir, name);
            if (TooLong(path))
            {
                throw new InvalidOperationException($"\"{name}\" is too long a file name: give the file a shorter one first. Nothing was changed.");
            }

            if (!File.Exists(path) && !Directory.Exists(path) && claimed.Add(path))
            {
                return path;
            }
        }

        throw new InvalidOperationException(stem + " (" + suffix + ")" + extension + " is already there; rename or remove it first.");
    }

    // "Book (Opus)" converted again becomes "Book.mp3", not "Book (Opus) (MP3).mp3".
    private static string WithoutFormatName(string stem)
    {
        foreach (var f in AudioFormat.All)
        {
            var suffix = " (" + f.Name + ")";
            if (stem.Length > suffix.Length && stem.EndsWith(suffix, StringComparison.OrdinalIgnoreCase))
            {
                return stem[..^suffix.Length];
            }
        }

        return stem;
    }

    // The book's chapters within the given files, timed from the start of the first with the lengths ffprobe
    // measured (closer to the decoded audio), or MeasureAsync did.
    private static List<OutChapter> ChaptersOf(IReadOnlyList<ChapterDto> source, IReadOnlyList<int> inputs, IReadOnlyList<ProbeInfo> probes)
    {
        var offsets = new Dictionary<int, double>();
        var at = 0.0;
        foreach (var i in inputs)
        {
            offsets[i] = at;
            at += probes[i].DurationSeconds;
        }

        var mine = source.Where(c => offsets.ContainsKey(c.FileIndex)).ToList();
        var starts = mine.Select(c => (long)Math.Round((offsets[c.FileIndex] + (c.StartTicks / (double)TimeSpan.TicksPerSecond)) * 1000)).ToList();
        var total = (long)Math.Round(at * 1000);
        var list = new List<OutChapter>();
        for (var i = 0; i < mine.Count; i++)
        {
            var end = i + 1 < mine.Count ? starts[i + 1] : total;
            if (end > starts[i])
            {
                list.Add(new OutChapter(mine[i].Title, starts[i], end));
            }
        }

        return list;
    }

    // Between a tag's several values. Jellyfin takes a tag apart at this character alone, and trims each (AudioFileProber.cs
    // v12.4 lines 33, 272 and 414): with ", " or "; " two genres came back as one of a new name. ffmpeg can't write a tag as
    // several. The space is for other players, which show the character as nothing.
    private const string BetweenValues = "\u001F ";

    // The book's tags; title is the book's, or a file's own when the book keeps its files. MP3's ID3 tags have no
    // place for the m4b ones that mark an audiobook and its series. The description and genres are the ones the book's page
    // shows (BookService.OverviewOf), and so are the narrators; where files give them, only sources do, the files the new one is made
    // from. Narrators Jellyfin can't give now end the job here, before anything is made: the new file would never have them.
    private Dictionary<string, string?> Tags(Book book, AudioFormat format, string? fileTitle, IReadOnlyList<BaseItem> sources)
    {
        var overview = _books.OverviewOf(book, sources);
        var tags = new Dictionary<string, string?>
        {
            ["title"] = fileTitle ?? book.Title,
            ["album"] = book.Title,
            ["artist"] = book.Author,
            ["album_artist"] = book.Author,
            ["composer"] = string.Join(BetweenValues, _books.ReadNarrators(book, sources)),
            ["genre"] = string.Join(BetweenValues, _books.GenresOf(book, sources)),
            ["date"] = book.Year?.ToString(CultureInfo.InvariantCulture),
            ["comment"] = overview
        };
        if (format.Mp4)
        {
            tags["show"] = book.Series;
            tags["episode_id"] = book.SeriesIndex?.ToString(CultureInfo.InvariantCulture);
            tags["media_type"] = "2";
        }
        else
        {
            // ffmpeg writes an MP3's comment as a frame of its own naming (TXXX), which Jellyfin doesn't read
            // (AudioFileProber.cs v12.4 line 412 takes ATL's Description, else its Comment: TIT3 and COMM). It writes TIT3
            // as given, and no COMM. The comment stays for what reads files with ffprobe.
            tags["TIT3"] = overview;
        }

        return tags;
    }

    // The book's cover as ffmpeg's arguments to read it: a copy in the work folder of a JPEG or PNG, another kind made a JPEG.
    // The library's own can be changed during the hours a job takes, and Windows wouldn't let it be while ffmpeg reads it.
    // One that can't be read gives way to the next. Null: none can.
    private async Task<string[]?> CoverAsync(Book book, string work, CancellationToken ct)
    {
        var copy = Path.Combine(work, "cover");
        var covers = new[] { book.Representative }.Concat(book.Files).Select(i => i.GetImageInfo(ImageType.Primary, 0)?.Path);
        foreach (var path in covers.OfType<string>().Where(File.Exists).Distinct())
        {
            byte[] image;
            try
            {
                image = await File.ReadAllBytesAsync(path, ct).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                _logger.LogWarning(ex, "DogEar: can't read the cover {Cover} of '{Title}'", path, book.Title);
                continue;
            }

            if (ImageKind(image) is not { } kind)
            {
                _logger.LogWarning("DogEar: the cover {Cover} of '{Title}' is no JPEG, PNG, WebP, GIF or BMP", path, book.Title);
                continue;
            }

            await File.WriteAllBytesAsync(copy, image, ct).ConfigureAwait(false); // a failure ends the job: the cover isn't at fault

            // Every kind is tried, as good first bytes can start a damaged one; of a GIF with no picture ffmpeg makes nothing and
            // says it went well. Written here, not by ffmpeg: a full disk would look the same as a cover it can't read.
            using var jpeg = new MemoryStream();
            var (code, _, err) = await FfTools.RunAsync(_encoder.EncoderPath, ["-hide_banner", "-nostdin", "-v", "error", "-f", kind, "-i", copy, "-frames:v", "1", "-q:v", "2", "-c:v", "mjpeg", "-f", "image2pipe", "pipe:1"], null, ct, read: (from, token) => from.CopyToAsync(jpeg, token)).ConfigureAwait(false);
            if (code == 0 && jpeg.Length > 0)
            {
                if (kind is "jpeg_pipe" or "png_pipe")
                {
                    return ["-f", kind, "-i", copy];
                }

                await File.WriteAllBytesAsync(copy, jpeg.ToArray(), ct).ConfigureAwait(false);
                return ["-f", "jpeg_pipe", "-i", copy];
            }

            _logger.LogWarning("DogEar: ffmpeg can't read the cover {Cover} of '{Title}': {Error}", path, book.Title, LastLines(err));
        }

        return null;
    }

    // An image's kind by its first bytes, as ffmpeg's -f names it, or null. ffmpeg is always told it: left to itself it
    // takes some JPEGs with more bytes after their end for no image, and can go by the file's name.
    private static string? ImageKind(ReadOnlySpan<byte> image) => BookService.ImageExtensionOf(image) switch
    {
        ".jpg" => "jpeg_pipe",
        ".png" => "png_pipe",
        ".webp" => "webp_pipe",
        ".gif" => "gif",
        _ => image.StartsWith("BM"u8) ? "bmp_pipe" : null,
    };

    private async Task EncodeAsync(Book book, Output o, AudioFormat format, string[]? cover, string work, Action<double> progressSeconds, CancellationToken ct)
    {
        var metaFile = Path.Combine(work, "metadata.txt");
        await File.WriteAllTextAsync(metaFile, FfTools.Metadata(o.Tags, o.Chapters), ct).ConfigureAwait(false);

        var args = new List<string> { "-hide_banner", "-nostdin", "-y", "-v", "error", "-progress", "pipe:1", "-nostats" };
        Func<Stream, CancellationToken, Task>? feed = null;
        if (o.DecodeRate is { } rate)
        {
            args.AddRange(RawArgs(rate, o.Channels).Append("-i").Append("pipe:0"));
            feed = (to, token) => DecodeAllAsync(book, o, rate, to, token);
        }
        else if (AllFrames(o))
        {
            args.AddRange(FramesArgs(o.Sources[0]));
            feed = (to, token) => FramesOfAllAsync(book, o, to, token);
        }
        else
        {
            var listFile = Path.Combine(work, "files.txt");
            await File.WriteAllTextAsync(listFile, FfTools.ConcatList(o.Inputs.Zip(o.Sources, (i, p) => (book.Files[i].Path, p.Measured ? p.DurationSeconds : (double?)null))), ct).ConfigureAwait(false);
            args.AddRange(new[] { "-f", "concat", "-safe", "0", "-i", listFile });
        }

        args.AddRange(new[] { "-i", metaFile });
        if (cover is not null)
        {
            args.AddRange(cover);
        }

        args.AddRange(new[] { "-map", "0:a:0", "-map_metadata", "1", "-map_chapters", "1" });
        if (cover is not null)
        {
            args.AddRange(new[] { "-map", "2:v:0", "-c:v", "copy", "-disposition:v:0", "attached_pic" });
        }

        if (o.DecodeRate is null && !o.Copy && o.Channels == 2)
        {
            args.AddRange(new[] { "-af", SidesOf(o.Sources[0]) }); // DecodeAsync has done it for the others
        }

        args.AddRange(format.AudioArgs(o.Copy, o.Kbps, o.Channels));
        args.AddRange(format.MuxArgs());
        args.Add(o.Partial);

        var (code, _, err) = await FfTools.RunAsync(_encoder.EncoderPath, args, line =>
        {
            if (line.StartsWith("out_time_us=", StringComparison.Ordinal) && long.TryParse(line.AsSpan(12), out var us))
            {
                progressSeconds(us / 1e6);
            }
        }, ct, feed: feed).ConfigureAwait(false);
        if (code != 0)
        {
            throw new InvalidOperationException("ffmpeg failed: " + LastLines(err));
        }

        _logger.LogDebug("Wrote {File} for '{Title}'", o.Partial, book.Title);
        var complaints = FfTools.Said(err).Except(o.Sources.SelectMany(p => p.Warnings)).ToList();
        if (complaints.Count > 0)
        {
            _logger.LogWarning("DogEar: ffmpeg wrote {File} for '{Title}', but said: {Complaints}", o.Partial, book.Title, string.Join(" ", complaints.TakeLast(3)));
        }

        o.Complained = complaints.Count > 0;
    }

    private static string LastLines(string text) =>
        string.Join(" ", text.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).TakeLast(3));

    // The book's files once the job is done, in its order: the one new file, or each file's new one (or itself, when
    // it was already in the format).
    private static List<string> NewFileList(Book book, bool oneFile, IReadOnlyList<Output> outputs)
    {
        if (oneFile)
        {
            return new List<string> { outputs[0].Final };
        }

        var byInput = outputs.ToDictionary(o => o.Inputs[0], o => o.Final);
        return book.Files.Select((f, i) => byInput.TryGetValue(i, out var final) ? final : f.Path).ToList();
    }

    // The .ignore file goes in first so Jellyfin never sees the moved files as part of the library. Each move is
    // recorded in moved, so a failure part-way can be undone.
    private static void MoveOriginals(string folder, IEnumerable<string> files, List<(string From, string To)> moved)
    {
        var target = Path.Combine(folder, OriginalsFolder);
        Directory.CreateDirectory(target);
        File.WriteAllText(Path.Combine(target, ".ignore"), string.Empty);
        var dirs = new HashSet<string>(StringComparer.Ordinal);
        foreach (var f in files)
        {
            var dest = OriginalsTarget(folder, f);
            MoveFile(f, dest);
            moved.Add((f, dest));
            if (Path.GetDirectoryName(f) is { } d && d != folder)
            {
                dirs.Add(d);
            }
        }

        // Empty "Disc N" folders left behind go too.
        foreach (var d in dirs.OrderByDescending(d => d.Length))
        {
            try
            {
                if (Directory.Exists(d) && !Directory.EnumerateFileSystemEntries(d).Any())
                {
                    Directory.Delete(d);
                }
            }
            catch (IOException)
            {
            }
        }
    }

    // Into a folder made for it, unless the file is gone: with its drive, the folder would be made where the drive goes, and
    // the drive then be taken for there.
    private static void MoveFile(string from, string to)
    {
        if (!File.Exists(from))
        {
            throw new FileNotFoundException("The file is gone: " + from, from);
        }

        Directory.CreateDirectory(Path.GetDirectoryName(to)!); // ! : a file's path always has a folder
        File.Move(from, to, false);
    }

    // Where MoveOriginals puts an original: the same place under the originals folder.
    private static string OriginalsTarget(string folder, string file) => Path.Combine(folder, OriginalsFolder, Path.GetRelativePath(folder, file));

    // Undoes a commit cut off part way: the originals moved so far come back, and the migration recorded for it is forgotten
    // (the earlier ones it replaced back). Returns false when an original couldn't be put back (KeepUndo). Its new files go
    // after it (DeleteNewFiles).
    private bool UndoCommit(string folder, List<(string From, string To)> moved, Guid migration, IReadOnlyList<string> newPaths)
    {
        var back = RestoreOriginals(folder, moved);
        ForgetMigration(migration, newPaths);
        return back;
    }

    // Deletes the new files an undone commit had placed (never an original's path: new files always get a name of their own),
    // and returns those it couldn't. It tries for 2.5 seconds in all: on Windows and some network shares a file can't be
    // deleted while anything has it open, and a virus scanner opens a new one for a moment. The rest are only named, never
    // deleted later: by then one may be the only copy, or be played.
    private List<string> DeleteNewFiles(List<string> placed)
    {
        var left = placed;
        for (var tries = 1; ; tries++)
        {
            left = left.Where(f => !TryDelete(f)).ToList();
            if (left.Count == 0 || tries == 6)
            {
                break;
            }

            Thread.Sleep(500);
        }

        if (left.Count > 0)
        {
            _logger.LogError("DogEar: new files of a change that failed couldn't be deleted. Once the book's original files are all in place, delete them by hand: {Files}", string.Join(", ", left));
        }

        return left;
    }

    private void TryDeleteWork(string work)
    {
        try
        {
            if (Directory.Exists(work))
            {
                Directory.Delete(work, true);
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _logger.LogWarning(ex, "DogEar couldn't delete the work folder {Folder}", work);
        }
    }

    // Undoes MoveOriginals after a failed commit: files go back in reverse order (re-creating "Disc N" folders), and
    // the originals folder goes if the attempt left nothing in it but its .ignore.
    // Returns false when an original couldn't be put back.
    private bool RestoreOriginals(string folder, List<(string From, string To)> moved)
    {
        var all = true;
        for (var i = moved.Count - 1; i >= 0; i--)
        {
            var (from, to) = moved[i];
            try
            {
                BeforeFile?.Invoke(to);
                MoveFile(to, from);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                _logger.LogError(ex, "DogEar: could not put {File} back after a failed change; it is at {Kept}", from, to);
                all = false;
            }
        }

        var dir = Path.Combine(folder, OriginalsFolder);
        try
        {
            if (Directory.Exists(dir) && !Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories).Any(f => Path.GetFileName(f) != ".ignore"))
            {
                Directory.Delete(dir, true);
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _logger.LogDebug(ex, "Could not remove the empty {Folder}", dir);
        }

        return all;
    }

    private static bool TryDelete(string path)
    {
        try
        {
            if (File.Exists(path))
            {
                BeforeFile?.Invoke(path);
                File.Delete(path);
            }

            return true;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return false; // a leftover new or partial file, never the book's own
        }
    }

    /// <summary>
    /// One new file: the source files it is made of (by index in the book), where it is written and goes, and how. Sources:
    /// their probes (MeasureAsync's). DecodeRate: set when they are decoded each on its own, the raw audio's sample rate.
    /// </summary>
    private sealed record Output(
        IReadOnlyList<int> Inputs,
        string Partial,
        string Final,
        IReadOnlyList<OutChapter> Chapters,
        Dictionary<string, string?> Tags,
        bool Copy,
        int Kbps,
        int Channels,
        double Seconds,
        IReadOnlyList<ProbeInfo> Sources,
        int? DecodeRate)
    {
        // Whether ffmpeg complained of what it read, beyond what ffprobe said as it opened the files (EncodeAsync).
        public bool Complained { get; set; }
    }
}
