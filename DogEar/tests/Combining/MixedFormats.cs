// Books whose files are in several formats, or of several settings, combined into one file.
using System.Globalization;
using System.Reflection;
using System.Text.Json;
using Jellyfin.Plugin.DogEar.Combine;
using Jellyfin.Plugin.DogEar.Library;
using MediaBrowser.Controller.Entities;
using static Sound;
using Book = Jellyfin.Plugin.DogEar.Library.Book;

sealed class MixedFormats : Shop
{
    private static readonly (string Ext, string[] Args) aacWhole = (".m4a", new[] { "-ac", "1", "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart" });

    public static IEnumerable<Func<MixedFormats, Task>> Tests()
    {
        foreach (var (kind, format, expect, files) in new (string, AudioFormat, string, (string Ext, string[] Args)[])[]
        {
            ("an AAC file then an mp3", AudioFormat.Aac, "aac 44100 1", new[] { (".m4a", aac), (".mp3", mp3Tone) }),
            ("AAC files of two profiles", AudioFormat.Aac, "aac 44100 1", new[] { (".m4a", aac), (".m4a", aac.Concat(new[] { "-profile:a", "aac_main" }).ToArray()) }),
            ("AAC files of two sample rates and channel counts, the lower first", AudioFormat.Aac, "aac 44100 2", new[] { (".m4a", aac.Concat(new[] { "-ar", "22050" }).ToArray()), (".m4a", aac.Concat(new[] { "-af", "pan=stereo|c0=c0|c1=c0" }).ToArray()) }),
            ("an AAC file in an m4a, then one with no container (.aac)", AudioFormat.Aac, "aac 44100 1", new[] { (".m4a", aac), (".aac", aac) }),
            ("an AAC file with no container (.aac), then one in an m4a", AudioFormat.Aac, "aac 44100 1", new[] { (".aac", aac), (".m4a", aac) }),
            ("FLAC files of two bit depths", AudioFormat.Aac, "aac 44100 1", new[] { (".flac", new[] { "-c:a", "flac", "-sample_fmt", "s16" }), (".flac", flac24) }),
            ("FLAC files of two block sizes", AudioFormat.Aac, "aac 44100 1", new[] { (".flac", new[] { "-c:a", "flac", "-frame_size", "1152" }), (".flac", new[] { "-c:a", "flac", "-frame_size", "4608" }) }),
            ("WMA files of two bit rates", AudioFormat.Aac, "aac 44100 1", new[] { (".wma", new[] { "-c:a", "wmav2", "-b:a", "48k" }), (".wma", new[] { "-c:a", "wmav2", "-b:a", "160k" }) }),
            ("ADPCM files of two block sizes", AudioFormat.Aac, "aac 44100 1", new[] { (".wav", new[] { "-c:a", "adpcm_ms", "-block_size", "1024" }), (".wav", new[] { "-c:a", "adpcm_ms", "-block_size", "256" }) }),
            ("Vorbis files of two qualities", AudioFormat.Aac, "aac 44100 1", new[] { (".ogg", vorbis0), (".ogg", vorbis9) }),
            ("Vorbis files of two qualities in Matroska (no bit rate told)", AudioFormat.Aac, "aac 44100 1", new[] { (".mka", vorbis0), (".mka", vorbis9) }),
            ("mp3, FLAC, AAC and Opus into Opus", AudioFormat.Opus, "opus 48000 1", new[] { (".mp3", mp3Tone), (".flac", flac24), (".m4a", aac), (".opus", opus24) }),
            ("an mp3 then a 96 kHz FLAC, not all of it made 96 kHz", AudioFormat.Aac, "aac 48000 1", new[] { (".mp3", mp3Tone), (".flac", new[] { "-c:a", "flac", "-ar", "96000" }) }),
            ("Opus, AAC and mp3 into MP3", AudioFormat.Mp3, "mp3 48000 1", new[] { (".opus", opus24), (".m4a", aac), (".mp3", mp3Tone) }),
            ("an mp3 of a variable bit rate that doesn't say its length, then an AAC file", AudioFormat.Aac, "aac 44100 1", new[] { (".mp3", mp3NoLength), (".m4a", aac) }),
            // Read as one list, with "-ac 2": it made the mono one 3 dB quieter (dogear-bug-combine-mp3-mono-quieter).
            ("a mono mp3 then a stereo one, into MP3", AudioFormat.Mp3, "mp3 44100 2", new[] { (".mp3", mp3Tone), (".mp3", mp3Stereo) }),
            ("a stereo mp3 then a mono one, into AAC", AudioFormat.Aac, "aac 44100 2", new[] { (".mp3", mp3Stereo), (".mp3", mp3Tone) }),
        })
        {
            yield return t => t.Joined(kind, format, expect, files);
        }

        yield return t => t.NewFileHeld();
        yield return t => t.CutShort();
        yield return t => t.PercentAndEncoderEnds();
        yield return t => t.VorbisWithoutBitRate();
        yield return t => t.LongFileNames();
        yield return t => t.JoinsInto();
        yield return t => t.OpusGains();
        yield return t => t.CutPart();
        yield return t => t.NoLength();
    }

    // Books in mixed formats (dogear-idea-combine-mixed-formats): ffmpeg's concat demuxer decodes every file with the first
    // one's decoder and header, so an mp3 after an AAC file was lost, AAC files of two profiles, rates or channel counts
    // garbled, FLAC files of two bit depths refused by the decoder, and Vorbis files of two qualities (their codebooks are
    // in the header) played as near silence at their full length. Each file is decoded on its own instead: every one is
    // there, in its place, as loud as it was, and its chapter starts where it does.
    private async Task Joined(string kind, AudioFormat format, string expect, (string Ext, string[] Args)[] files)
    {
        var (mixBook, mixFiles) = await MixedBook("Mixed " + kind, files);
        var mixRefused = await combiner.StartAsync(mixBook, true, format, default);
        var mixStatus = await Done(mixBook);
        var mixOut = Path.Combine(mixBook.FolderPath!, mixBook.Title + format.Extension);
        var mixProbe = await ProbeAll(mixOut);
        Check($"combine: {kind}: combined", mixRefused is null && mixStatus.State == "done" && Audio(mixProbe) == expect && !mixFiles.Any(File.Exists),
            $"{mixRefused} {mixStatus.State} {mixStatus.Message} {Audio(mixProbe)}");
        var starts = ChapterStarts(mixProbe);
        var tones = await Tones(mixOut, files.Length);
        Check($"combine: {kind}: each file whole, as loud as it was, from where its chapter starts",
            starts.Count == files.Length && tones.Select((t, i) => Math.Abs(t.Start - starts[i]) < 0.06 && Math.Abs(t.Length - 3) < 0.12 && t.Level is > 0.11 and < 0.14).All(ok => ok) && Math.Abs(Seconds(mixProbe) - (3 * files.Length)) < 0.2,
            string.Join(" ", starts.Select(x => x.ToString("0.00", CultureInfo.InvariantCulture))) + " | " + string.Join(" ", tones) + " | " + Seconds(mixProbe));
    }

    // The second new file can't take its place (a file of its name came meanwhile), and the first can't be deleted again (on
    // Windows, one a virus scanner has open): it goes once it can, or the job names it.
    private async Task NewFileHeld()
    {
        if (OperatingSystem.IsWindows()) { return; }

        var hook = typeof(M4bCombiner).GetProperty("BeforeFile", BindingFlags.Static | BindingFlags.NonPublic)!;
        foreach (var (forGood, stays) in new[] { (false, false), (true, false), (true, true) }) { await Held(forGood, stays, h => hook.SetValue(null, h)); }

        hook.SetValue(null, null);
    }

    // stays: something has the first original open too, so it can't go back.
    private async Task Held(bool forGood, bool stays, Action<Action<string>> set)
    {
        var (heldBook, heldFiles) = await MixedBook($"Undone, a new file held {forGood} {stays}", new[] { (".mp3", mp3Tone), (".mp3", mp3Tone) }, 1);
        var (one, two) = (Path.ChangeExtension(heldFiles[0], ".m4b"), Path.ChangeExtension(heldFiles[1], ".m4b"));
        var comes = Path.Combine(work, "comes");
        await WriteProgram(comes, $"#!/bin/sh\nffmpeg \"$@\" || exit\ncase \"$*\" in *-progress*\"02 Two\"*) echo other > '{two}' ;; esac\n");
        var heldCombiner = NewCombiner(EncoderAt(comes));
        var tries = 0;
        var named = true; // the record on disk names the new files for as long as they are being deleted
        set(f =>
        {
            if (stays && f.EndsWith("01 One.mp3", StringComparison.Ordinal)) { throw new IOException("in use"); }
            if (f != one) { return; }

            named &= Directory.GetFiles(work, "combine-running.json", SearchOption.AllDirectories).Any(r => JsonSerializer.Deserialize<M4bCombiner.RunningJob>(File.ReadAllText(r))!.Finals.Contains(one));
            if (++tries < 3 || forGood) { throw new IOException("in use"); }
        });
        await heldCombiner.StartAsync(heldBook, false, AudioFormat.Aac, default);
        var status = await Done(heldBook, heldCombiner);
        Check($"convert: undone with a new file held {(forGood ? "for good: the job names it" : "a moment: it is deleted")}{(stays ? ", an original that can't go back too" : "")}",
            status.State == "failed" && status.Message!.Contains(two, StringComparison.Ordinal) && status.Message.EndsWith("twice: " + one, StringComparison.Ordinal) == forGood
            && File.Exists(one) == forGood && named && File.Exists(heldFiles[0]) != stays && File.Exists(heldFiles[1]) && (heldCombiner.Stuck() is not null) == stays, $"{status.State} {status.Message} {tries} {named}");
    }

    // One of the files cut short (its header still says 20 s): the job stops, naming it, rather than leave out its end.
    private async Task CutShort()
    {
        var (trimBook, trimFiles) = await MixedBook("Mixed cut short", new[] { (".m4a", aac), (".mp3", mp3Tone) }, 20);
        File.WriteAllBytes(trimFiles[1], File.ReadAllBytes(trimFiles[1])[..60_000]);
        var trimRefused = await combiner.StartAsync(trimBook, true, AudioFormat.Aac, default);
        var trimStatus = await Done(trimBook);
        Check("combine: mixed, a file cut short: stopped, the file named", trimRefused is null && trimStatus.State == "failed" && trimStatus.Message!.StartsWith("02 Two.mp3 plays only 7 of its 20 seconds", StringComparison.Ordinal), trimRefused + trimStatus.Message);
        Check("combine: mixed, a file cut short: nothing changed, nothing left", Untouched(trimBook, trimFiles), string.Join(" ", Directory.EnumerateFileSystemEntries(trimBook.FolderPath!)));
    }

    // The encoder fails part way, or the server stops: no partial file, no ffmpeg left running, and the encoder's own reason.
    private async Task PercentAndEncoderEnds()
    {
        if (OperatingSystem.IsWindows()) { return; }

        var (breakBook, breakFiles) = await MixedBook("Mixed failing", new[] { (".m4a", aac), (".mp3", mp3Tone) }, 20);
        var fakeDir = Path.Combine(work, "programs");
        Directory.CreateDirectory(fakeDir);
        var fake = Path.Combine(fakeDir, "ffmpeg");
        var mode = Path.Combine(fakeDir, "mode");
        var fakeEncoder = EncoderAt(fake);
        var breakCombiner = NewCombiner(fakeEncoder);
        // jellyfin-ffmpeg 7's last progress line, for a file with a cover, is the cover's own time: the percentage stays up.
        await WriteProgram(fake, """
            #!/bin/sh
            ffmpeg "$@" || exit
            case "$*" in *-progress*) echo out_time_us=5900000; sleep 0.3; echo out_time_us=40000; sleep 0.3 ;; esac
            """);
        var (percentBook, _) = await MixedBook("Mixed percent", new[] { (".m4a", aac), (".mp3", mp3Tone) });
        await breakCombiner.StartAsync(percentBook, true, AudioFormat.Aac, default);
        var (percents, percentStatus) = (new List<double>(), breakCombiner.Status(percentBook));
        for (var w = 0; w < 3000 && percentStatus.State is "queued" or "running" or "verifying"; w++) { percents.Add(percentStatus.Percent); await Task.Delay(10); }
        Check("combine: the percentage doesn't fall back at the end", percentStatus.State == "done" && percents.Max() > 50 && percents.SequenceEqual(percents.Order()), $"{percentStatus.State} {string.Join(" ", percents.Distinct())}");
        // Decodes as ffmpeg does; as the encoder it takes a little, writes a little, then fails or waits.
        await WriteProgram(fake, $"""
            #!/bin/sh
            case "$*" in *-progress*) ;; *) exec ffmpeg "$@" ;; esac
            for out; do :; done
            head -c 100000 > "$out"
            if [ "$(cat '{mode}')" = fail ]; then echo 'No space left on device' >&2; exit 1; fi
            echo $$ > '{mode}'
            exec sleep 60
            """);
        File.WriteAllText(mode, "fail");
        await breakCombiner.StartAsync(breakBook, true, AudioFormat.Aac, default);
        var breakStatus = await Done(breakBook, breakCombiner);
        Check("combine: mixed, the encoder fails part way: its own reason, nothing left", breakStatus is { State: "failed", Message: "ffmpeg failed: No space left on device" } && Untouched(breakBook, breakFiles), breakStatus.State + " " + breakStatus.Message);
        File.WriteAllText(mode, "wait");
        await breakCombiner.StartAsync(breakBook, true, AudioFormat.Aac, default);
        SpinWait.SpinUntil(() => int.TryParse(File.ReadAllText(mode), out _), 10_000);
        var encoderPid = File.ReadAllText(mode).Trim();
        await breakCombiner.StopAsync(default);
        var stopStatus = await Done(breakBook, breakCombiner);
        Check("combine: mixed, the server stops part way: nothing left, no ffmpeg running", stopStatus is { State: "failed", Message: "Cancelled." } && Untouched(breakBook, breakFiles) && int.TryParse(encoderPid, out _) && !Directory.Exists("/proc/" + encoderPid), $"{stopStatus.State} {stopStatus.Message} {encoderPid}");
    }

    // Vorbis files of one format whose headers name no bit rate (ffmpeg's own encoder), only the whole files' averages
    // differing (a tone, then noise): joined, not refused for those (release review before 0.10.0.0, round 8).
    private async Task VorbisWithoutBitRate()
    {
        var plainDir = Path.Combine(work, "Author", "Plain Vorbis");
        Directory.CreateDirectory(plainDir);
        var plainFiles = new[] { Path.Combine(plainDir, "01 One.ogg"), Path.Combine(plainDir, "02 Two.ogg") };
        await Make(plainFiles[0], "sine=frequency=440:duration=3", "-ac", "2", "-strict", "-2", "-c:a", "vorbis");
        await Make(plainFiles[1], "anoisesrc=duration=3:sample_rate=44100", "-ac", "2", "-strict", "-2", "-c:a", "vorbis");
        var plainItems = plainFiles.Select(f => FileItem(f, 3)).ToList();
        var plainRep = new Folder { Id = Guid.NewGuid(), Path = plainDir, Name = "Plain" };
        var plainBook = new Book { Key = plainDir, Id = plainRep.Id, LibraryIds = [Library], Representative = plainRep, Files = plainItems, Title = "Plain", FolderTitle = "Plain", Author = "Author", FolderPath = plainDir, DateAdded = DateTime.UtcNow, Keys = plainItems.Select(_ => (FileKey?)null).ToList() };
        var plainRefused = await combiner.StartAsync(plainBook, true, AudioFormat.Aac, default);
        var plainStatus = await Done(plainBook);
        Check("combine: Vorbis files whose headers name no bit rate: joined", plainRefused is null && plainStatus.State == "done", plainRefused ?? plainStatus.State + " " + plainStatus.Message);
    }

    // File names near Linux's 255 bytes, three a character here (dogear-bug-convert-long-file-name): the partial file's
    // ending didn't fit. The new files keep the names, as the book's order goes by them; only one that needs a longer name
    // is refused.
    private async Task LongFileNames()
    {
        var longName = string.Concat(Enumerable.Repeat("\u7b2c", 81));
        var longNames = new[] { 1, 2, 10 }.Select(n => $"{longName} {n}").ToArray();
        var (longMade, longSaid) = await ConvertedNames("Long names", ".mp3", longNames);
        Check("convert: long file names, the same but for their ends: kept", longMade.SequenceEqual(longNames.Order(StringComparer.Ordinal)), longSaid + string.Join(" | ", longMade));
        var (longM4b, longM4bSaid) = await ConvertedNames("Long name", ".m4b", longName + " 12");
        var longTaken = true; // on NTFS and exFAT, which count characters, not bytes: run with TMPDIR on one to check it
        try { File.WriteAllText(Path.Combine(work, longName + " 12 (Opus).m4b"), string.Empty); } catch (PathTooLongException) { longTaken = false; }
        Check("convert: a long file name with no room for the format's name after it: " + (longTaken ? "converted, as the file system takes it" : "refused, saying so, nothing changed"),
            longTaken ? longM4b.SequenceEqual(new[] { longName + " 12 (Opus)" }) : longM4b.SequenceEqual(new[] { longName + " 12" }) && longM4bSaid.Contains(" (Opus).m4b\" is too long a file name: give the file a shorter one first.", StringComparison.Ordinal), longM4bSaid + string.Join(" | ", longM4b));
    }

    // The names, without their extension, of the m4b files in a book's folder once its files of the given names are converted to Opus.
    private async Task<(List<string> Names, string Said)> ConvertedNames(string title, string ext, params string[] names)
    {
        var (book, files) = await MixedBook(title, names.Select(_ => (ext, ext == ".mp3" ? mp3Tone : aac)).ToArray(), 1);
        foreach (var (i, name) in names.Index())
        {
            book.Files[i].Path = Path.Combine(book.FolderPath!, name + ext);
            File.Move(files[i], book.Files[i].Path);
        }

        var refused = await combiner.StartAsync(book, false, AudioFormat.Opus, default);
        var status = await Done(book);
        return (Directory.EnumerateFiles(book.FolderPath!, "*.m4b").Select(f => Path.GetFileNameWithoutExtension(f)).Order(StringComparer.Ordinal).ToList(), $"{refused} {status.State} {status.Message} ");
    }

    // What the screen's question goes by: whether the files are joined as they are.
    private async Task JoinsInto()
    {
        foreach (var (kind, files, into) in new[]
        {
            ("AAC files with the same settings", new[] { (".m4a", aac), (".m4a", aac) }, "aac"),
            ("AAC files of two sample rates", new[] { (".m4a", aac), (".m4a", aac.Concat(new[] { "-ar", "22050" }).ToArray()) }, null),
            ("mp3s with the same settings", new[] { (".mp3", mp3Tone), (".mp3", mp3Tone) }, "mp3"),
            ("mp3s, one to measure first", new[] { (".mp3", mp3Tone), (".mp3", mp3NoLength) }, null),
            ("a mono mp3 and a stereo one", new[] { (".mp3", mp3Tone), (".mp3", mp3Stereo) }, null),
            ("FLAC files", new[] { (".flac", flac24), (".flac", flac24) }, null as string),
        })
        {
            var asked = (await combiner.FormatsAsync((await MixedBook("Asked " + kind, files, 1)).Book, default)).JoinsInto;
            Check($"combine: {kind}: joined into {into ?? "none"} at once", asked == into, asked);
        }
    }

    // Two Opus files, the first 6 dB quieter by its header alone: its decoder made the second as quiet.
    private async Task OpusGains()
    {
        var gain = await Changed("Opus with a gain", new[] { (".mka", opus24), (".mka", opus24) }, 3, Bytes(b =>
        {
            b[b.AsSpan().IndexOf("OpusHead"u8) + 17] = unchecked((byte)-6);
            return b;
        }));
        var gained = await Tones(gain.Out, 2);
        Check("combine: Opus files of two gains: each as loud as it was", gained[0].Level is > 0.055 and < 0.07 && gained[1].Level is > 0.11 and < 0.14, $"{gain.State} {gain.Said} {string.Join(" ", gained)}");
    }

    // Joined as they are, with one cut off part way: the new file says it is as long as all three.
    private async Task CutPart()
    {
        var (partBook, partFiles) = await MixedBook("Cut part", new[] { aacWhole, aacWhole, aacWhole }, 30);
        File.WriteAllBytes(partFiles[1], File.ReadAllBytes(partFiles[1])[..^(int)(new FileInfo(partFiles[1]).Length / 2)]);
        await combiner.StartAsync(partBook, true, AudioFormat.Aac, default);
        var partStatus = await Done(partBook);
        Check("combine: files joined as they are, one cut off part way: refused, not made with a hole", partStatus.State == "failed" && partFiles.All(File.Exists), $"{partStatus.State} {partStatus.Message}");
    }

    // Jellyfin has no length for one of the files: ffprobe's counts, and the places after it stay right.
    private async Task NoLength()
    {
        var (noLenBook, noLenFiles) = await MixedBook("No length", new[] { aacWhole, aacWhole, aacWhole }, 10);
        noLenBook.Files[1].RunTimeTicks = null;
        store.Set(user.Id, noLenBook.Files[2].Id, TimeSpan.FromSeconds(2).Ticks, false);
        await combiner.StartAsync(noLenBook, true, AudioFormat.Aac, default);
        var noLenStatus = await Done(noLenBook);
        var noLenItem = FileItem(noLenStatus.OutputPath ?? noLenFiles[0], 30, "No length");
        await combiner.ApplyPendingAsync(new[] { OneFileBook(noLenItem, noLenBook.FolderPath!, "No length") }); // ! : MixedBook gives it a folder
        Check("combine: a place after a file Jellyfin has no length for stays at the same sound", noLenStatus.State == "done" && Math.Abs((store.Get(user.Id, noLenItem.Id)?.P ?? 0) - TimeSpan.FromSeconds(22).Ticks) < TimeSpan.FromSeconds(0.5).Ticks,
            $"{noLenStatus.State} {noLenStatus.Message} {TimeSpan.FromTicks(store.Get(user.Id, noLenItem.Id)?.P ?? 0).TotalSeconds}");

    }
}
