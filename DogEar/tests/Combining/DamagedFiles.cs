// Files that are damaged, and files that only look it: a change is stopped when sound would be missing from the new file.
using Jellyfin.Plugin.DogEar.Combine;
using static Sound;

sealed class DamagedFiles : Shop
{
    public static IEnumerable<Func<DamagedFiles, Task>> Tests()
    {
        yield return t => t.SecondsOfALongFile(); // the longest: started first
        yield return t => t.HoleInALongFile();
        yield return t => t.CoverInTheMiddle();
        foreach (var (ext, encode) in new[] { (".mp3", plainMp3), (".mp2", new[] { "-c:a", "mp2", "-b:a", "64k" }) })
        {
            yield return t => t.JoinedFromTwo(ext, encode);
        }

        yield return t => t.Linked();
        foreach (var (kind, ext, encode, change) in new (string, string, string[], Func<byte[], byte[]>)[]
        {
            ("an .aac file with a hole", ".aac", plainAac, b => Holed(b, false)),
            ("an .aac file with noise in it", ".aac", plainAac, b => Holed(b, true)),
            ("an mp3 that states no length with a hole", ".mp3", plainMp3, b => Holed(b, false)),
            ("an mp3 that states no length with noise in it", ".mp3", plainMp3, b => Holed(b, true)),
            ("an mp3 of a variable bit rate that states no length with a hole", ".mp3", mp3NoLength, b => Holed(b, false)),
            ("an mp3 joined from two that states the first's length, a hole in the second", ".mp3", mp3Tone, b => b.Concat(Holed(b.ToArray(), false)).ToArray()),
            ("an .aac file damaged here and there, that ffmpeg stops reading", ".aac", plainAac, b => { for (var i = b.Length / 5; i < b.Length / 2; i += 97) { b[i] ^= 0x55; } return b; }),
        })
        {
            yield return t => t.Harmed(kind, ext, encode, change);
        }

        foreach (var (kind, times, ext, encode, change) in new (string, int, string, string[], Func<byte[], byte[]>)[]
        {
            ("an mp3 joined from 40", 40, ".mp3", plainMp3, b => Joined(40, NoiseTag(900), b[..^70], endTag)),
            ("an .aac file joined from 40", 40, ".aac", plainAac, b => Joined(40, NoiseTag(900), b[..^70])),
            ("an mp3 joined from 40, no tags", 40, ".mp3", plainMp3, b => Joined(40, b[(10 + b[9])..^70])),
            ("an .aac file joined from 40, no tags", 40, ".aac", plainAac, b => Joined(40, b[..^70])),
            ("an mp3 joined by a tag cut short", 2, ".mp3", plainMp3, b => b.Concat(NoiseTag(100_000)[..5000]).Concat(b[(10 + b[9])..]).ToArray()),
            ("an mp3 joined by a tag cut short, whose size ends on a frame", 2, ".mp3", plainMp3, b => b.Concat(NoiseTag(5000 + FrameStarts(b[(10 + b[9])..])[50])[..5000]).Concat(b[(10 + b[9])..]).ToArray()),
            ("an mp3 joined from 3 by a tag of far too big a size", 3, ".mp3", plainMp3, b => b.Concat(VastTag()).Concat(b).Concat(b).ToArray()),
            ("an mp3 whose tag holds a clip of sound", 1, ".mp3", plainMp3, b => TagWith(200_000, b[(10 + b[9])..8_000], 190_000).Concat(b[(10 + b[9])..]).ToArray()),
            // A frame's header of 128 kbit/s, 417 bytes, which would end where the first real frame does.
            ("an mp3 whose tag ends in what looks like a frame", 1, ".mp3", plainMp3, b => TagWith(9_000, new byte[] { 0xFF, 0xFB, 0x90, 0xC0 }, 417 - 208 - ((b[12 + b[9]] >> 1) & 1)).Concat(b[(10 + b[9])..]).ToArray()),
            ("an mp3 with a blank end", 1, ".mp3", plainMp3, b => b.Concat(new byte[64_000]).ToArray()),
            ("an mp3 with a tag that only its end tells", 1, ".mp3", plainMp3, b => b.Concat(NoiseTag(20_000)[100..]).Concat("APETAGEX"u8.ToArray()).Concat(new byte[24]).ToArray()),
            ("an mp3 whose tag says too small a size", 1, ".mp3", plainMp3, b => NoiseTag(900).Concat(NoiseTag(60_000)[900..]).Concat(b).ToArray()),
        })
        {
            yield return t => t.Healthy(kind, times, ext, encode, change);
        }

        yield return t => t.JoinedOfTwoSampleRates();
        foreach (var (ext, encode) in new[] { (".aac", plainAac), (".mp3", plainMp3) })
        {
            yield return t => t.JoinedBesideItsOwn(ext, encode);
        }

        yield return t => t.JoinedBesideStated();
        yield return t => t.FrameThatStatesTheLength();
        yield return t => t.FfmpegDies();
        yield return t => t.LongSteady();
        yield return t => t.LongVarying();
        yield return t => t.EndCutOff();
        yield return t => t.ErrorAboutSomethingElse();
        yield return t => t.SmallHole();
        foreach (var into in new[] { AudioFormat.Opus, AudioFormat.Mp3 })
        {
            yield return t => t.ThirdDamaged(into);
        }
    }

    private static void CheckStopped(string kind, string ext, (string Said, string State, ProbeInfo? Made, string Out, bool Untouched) harmed) =>
        Check($"combine: mixed, {kind}: stopped, the file named, nothing changed", harmed.State == "failed" && harmed.Said.StartsWith("01 One" + ext + " plays only ", StringComparison.Ordinal) && harmed.Untouched, $"{harmed.State} {harmed.Said} {harmed.Made}");

    // An ID3 tag of a size, its content noise, as a PNG cover is: "ID3", version 2.3, and the size of the rest, 7 bits a byte.
    private static byte[] NoiseTag(int size, int seed = 5)
    {
        var tag = new byte[size];
        new Random(seed).NextBytes(tag);
        "ID3\u0003\0\0"u8.CopyTo(tag);
        for (var (i, left) = (9, size - 10); i > 5; i--, left >>= 7) { tag[i] = (byte)(left & 127); }
        return tag;
    }

    // A tag that says it is 160 MB.
    private static byte[] VastTag()
    {
        var tag = NoiseTag(5000);
        tag[6] = 0x50;
        return tag;
    }

    // An ID3v1 tag, which comes last in a file; and files joined end to end, the same parts over and over.
    private static readonly byte[] endTag = "TAG".PadRight(128).Select(c => (byte)c).ToArray();
    private static byte[] Joined(int times, params byte[][] parts) => Enumerable.Repeat(parts, times).SelectMany(p => p).SelectMany(p => p).ToArray();

    // A part of a file made silence, or noise.
    private static byte[] Holed(byte[] bytes, bool noise, double part = 0.1)
    {
        var hole = bytes.AsSpan((int)(bytes.Length * 0.4), (int)(bytes.Length * part));
        if (noise) { new Random(7).NextBytes(hole); } else { hole.Clear(); }
        return bytes;
    }

    // A tag that holds some bytes, so many before its end.
    private static byte[] TagWith(int size, byte[] held, int beforeEnd)
    {
        var tag = NoiseTag(size);
        held.CopyTo(tag, size - beforeEnd);
        return tag;
    }

    // Where each frame of an mp3 without tags starts, at the tests' 64 kbit/s and 44.1 kHz.
    private static List<int> FrameStarts(byte[] sound)
    {
        var starts = new List<int>();
        for (var at = 0; at + 4 < sound.Length; at += 208 + ((sound[at + 2] >> 1) & 1)) { starts.Add(at); }
        return starts;
    }

    // 15 s of a file of an hour (its 3 s over and over): too much to leave out unsaid (0.5% of an hour, 18 s, was let by).
    private async Task HoleInALongFile()
    {
        var small = await Changed("Mixed with a hole", new[] { (".m4a", new[] { "-ar", "8000", "-c:a", "aac", "-b:a", "16k" }), (".mp3", mp3Tone) }, 3, async f =>
        {
            await Remade(f, new[] { "-stream_loop", "1199" }, "-c", "copy");
            var bytes = await File.ReadAllBytesAsync(f);
            Array.Clear(bytes, bytes.Length / 3, bytes.Length / 250);
            await File.WriteAllBytesAsync(f, bytes);
        });
        Check("combine: mixed, a hole of some seconds in a long file: stopped, the file named, nothing changed", small.State == "failed" && small.Said.StartsWith("01 One.m4a plays only ", StringComparison.Ordinal) && small.Untouched, small.Said);
    }

    private async Task CoverInTheMiddle()
    {
        var covered = await Changed("Mixed with a cover in a plain mp3", new[] { (".mp3", plainMp3.Concat(new[] { "-b:a", "32k" }).ToArray()), aac32 }, 30, f =>
            Remade(f, new[] { "-f", "lavfi", "-i", "color=size=640x480:rate=1:duration=1" }, "-map", "1", "-map", "0", "-c:a", "copy", "-c:v", "bmp", "-write_xing", "0"));
        Check("combine: mixed, the cover in an mp3 that states no length isn't in its bit rate", covered.State == "done" && covered.Made is { BitRate: < 45_000 }, $"{covered.State} {covered.Said} {covered.Made}");
    }

    private async Task JoinedFromTwo(string ext, string[] encode)
    {
        var joined = await Changed("Mixed with files joined end to end " + ext[1..], new[] { (ext, encode), aac32 }, 30, Bytes(b => b.Concat(NoiseTag(300_000)).Concat(b).ToArray()));
        Check($"combine: mixed, an {ext[1..]} joined from two, the second's tags in the middle: whole, at its bit rate", joined.State == "done" && joined.Made is { DurationSeconds: > 89.8 and < 90.2, BitRate: < 75_000 }, $"{joined.State} {joined.Said} {joined.Made}");
    }

    private async Task Linked()
    {
        var linked = await Changed("Mixed with a link to a plain mp3", new[] { (".mp3", plainMp3), aac32 }, 30, f =>
        {
            var target = Path.Combine(work, "linked.mp3");
            File.Move(f, target, true);
            File.CreateSymbolicLink(f, target);
            return Task.CompletedTask;
        });
        Check("combine: mixed, a link to an mp3 that states no length has that file's bit rate", linked.State == "done" && linked.Made is { BitRate: > 50_000 }, $"{linked.State} {linked.Said} {linked.Made}");
    }

    // Damage in a file that states no length, or states only its first part's, shows in its bytes: they aren't a frame of
    // sound, nor a tag. ffmpeg goes on after it, and the new file lost that part unsaid.
    private async Task Harmed(string kind, string ext, string[] encode, Func<byte[], byte[]> change)
    {
        var harmed = await Changed("Harmed " + kind, new[] { (ext, encode), aac32 }, 30, Bytes(change));
        CheckStopped(kind, ext, harmed);
    }

    // Healthy, whatever it looks like: many files joined, each cut within a frame, with small tags (counted in the bit rate
    // before) that ffmpeg takes a frame or two with; and a cover longer than its tag says.
    private async Task Healthy(string kind, int times, string ext, string[] encode, Func<byte[], byte[]> change)
    {
        var healthy = await Changed("Healthy " + kind, new[] { (ext, encode), aac32 }, 4, async f =>
        {
            var bytes = await File.ReadAllBytesAsync(f);
            await File.WriteAllBytesAsync(f, change(bytes));
            var frames = await SoundFrames.ReadAsync(f, Stream.Null, default);
            Check($"sound frames: {kind}: its sound's bytes, no more", frames is { LostBytes: 0 } && frames.Bytes <= bytes.Length * times && frames.Bytes > (bytes.Length - 700) * times && Math.Abs(frames.Seconds - (4 * times)) < 0.06 * times, $"{bytes.Length} {frames}");
        });
        var length = 4 + (4 * times);
        Check($"combine: mixed, {kind}: not taken for damaged, and all of it there", healthy.State == "done" && healthy.Made is { BitRate: < 72_000 } && Math.Abs(healthy.Made.DurationSeconds - length) < 0.1 + (0.05 * times), $"{healthy.State} {healthy.Said} {healthy.Made}");
    }

    // The test's tone at another sample rate too: its frames are longer, and so is what the encoder adds.
    private async Task JoinedOfTwoSampleRates()
    {
        await Make(Path.Combine(work, "half.mp3"), $"sine=frequency={ToneHz(0)}:duration=3.9:sample_rate=22050", plainMp3);
        var half = await File.ReadAllBytesAsync(Path.Combine(work, "half.mp3"));
        await Healthy("an mp3 joined from 40 of two sample rates", 40, ".mp3", plainMp3, b => Joined(20, b[(10 + b[9])..], half[(10 + half[9])..]));
    }

    // The same joined files beside one in their own format: an .aac file copied, an mp3 encoded again, both without the raw audio
    // between.
    private async Task JoinedBesideItsOwn(string ext, string[] encode)
    {
        var alike = await Changed("Alike, joined from 40 " + ext[1..], new[] { (ext, encode), (ext, encode) }, 4, Bytes(b => Enumerable.Range(0, 40).SelectMany(i => NoiseTag(900, i).Concat(b[..^70])).ToArray()));
        var alikeTone = (await Tones(alike.Out, 1))[0];
        Check($"combine: two {ext[1..]} files, one joined from 40: all of it there", alike.State == "done" && alike.Made is { DurationSeconds: > 163 and < 166 } && alikeTone.Length is > 159 and < 161.5, $"{alike.State} {alike.Said} {alikeTone} {alike.Made}");
    }

    // One joined from 40 that states no length, beside one that does.
    private async Task JoinedBesideStated()
    {
        var besideSeconds = 0.0;
        var besideStated = await Changed("Alike, joined beside one that states its length", new[] { (".mp3", plainMp3), (".mp3", mp3Tone) }, 4, async f =>
        {
            var b = await File.ReadAllBytesAsync(f);
            await File.WriteAllBytesAsync(f, Joined(40, b[(10 + b[9])..^70]));
            besideSeconds = (await SoundFrames.ReadAsync(f, Stream.Null, default))!.Seconds;
        });
        var besideTones = await Tones(besideStated.Out, 2);
        Check("combine: an mp3 joined from 40 beside one that states its length: all of it there", besideStated.State == "done" && Math.Abs(besideTones[1].Start - besideSeconds) < 0.1 && besideTones[1].Length > 3.8, $"{besideStated.State} {besideStated.Said} {besideSeconds} {besideTones[0]} {besideTones[1]}");
    }

    // An mp3's first frame that only states its length is no sound, nor is it where such files were joined.
    private async Task FrameThatStatesTheLength()
    {
        var (stating, unstated) = (Path.Combine(work, "stating.mp3"), Path.Combine(work, "unstated.mp3"));
        await Make(stating, "sine=duration=4", mp3Tone);
        await Make(unstated, "sine=duration=4", plainMp3);
        await File.WriteAllBytesAsync(stating, Joined(3, await File.ReadAllBytesAsync(stating)));
        using (var sound = new MemoryStream())
        using (var plain = new MemoryStream())
        {
            var (three, one) = (await SoundFrames.ReadAsync(stating, sound, default), await SoundFrames.ReadAsync(unstated, plain, default));
            Check("sound frames: a frame that states an mp3's length isn't sound", three is { LostBytes: 0 } && one is not null && Math.Abs(three.Seconds - (3 * one.Seconds)) < 0.001 && sound.ToArray().SequenceEqual(Joined(3, plain.ToArray())), $"{three} {one}");
        }

        // The same where the sound's frames have a checksum and the one that states the length has none.
        var sums = await File.ReadAllBytesAsync(unstated);
        sums = sums[(10 + sums[9])..];
        foreach (var at in FrameStarts(sums)) { sums[at + 1] &= 0xFE; }
        var states = sums[..FrameStarts(sums)[1]];
        states[1] |= 1;
        System.Text.Encoding.ASCII.GetBytes("Info").CopyTo(states, 4 + 17);
        await File.WriteAllBytesAsync(stating, Joined(3, states, sums));
        var summed = await SoundFrames.ReadAsync(stating, Stream.Null, default);
        Check("sound frames: with checksums, but for the frame that states the length: nothing lost", summed is { LostBytes: 0 } && summed.Bytes == 3 * sums.Length, $"{3 * sums.Length} {summed}");
    }

    // ffmpeg ends part way through a bare file: its own reason, not the whole file again after the part it gave.
    private async Task FfmpegDies()
    {
        if (OperatingSystem.IsWindows()) { return; }

        var dies = Path.Combine(work, "dies");
        await WriteProgram(dies, "#!/bin/sh\ncase \"$*\" in *-progress*|*\"01 One\"*|*\"02 Two\"*) exec ffmpeg \"$@\" ;; esac\nhead -c 1000\necho 'out of memory' >&2\nexit 137\n");
        var dying = NewCombiner(EncoderAt(dies));
        var (diesBook, diesFiles) = await MixedBook("Mixed, ffmpeg dies", new[] { (".mp3", mp3Tone), (".m4a", aac) }, 30);
        await dying.StartAsync(diesBook, true, AudioFormat.Aac, default);
        var diesStatus = await Done(diesBook.Id, dying);
        Check("combine: mixed, ffmpeg ends part way through a file: its own reason, nothing changed", diesStatus is { State: "failed", Message: "ffmpeg could not decode 01 One.mp3: out of memory" } && Untouched(diesBook, diesFiles), $"{diesStatus.State} {diesStatus.Message}");
    }

    // A long mp3 (300 s at 64 kbit/s), harmed so that its frames, its stated length or ffmpeg's own reading alone don't show it.
    private async Task<byte[]> Minutes(string[] encode)
    {
        var minutes = Path.Combine(work, "minutes.mp3");
        await Make(minutes, "anoisesrc=duration=300:sample_rate=44100:amplitude=0.3,volume='if(lt(mod(t,20),1),1,0.01)':eval=frame", encode);
        return await File.ReadAllBytesAsync(minutes);
    }

    private async Task CheckLong(string kind, byte[] healthy, Func<byte[], byte[]> change) =>
        CheckStopped(kind, ".mp3", await Changed("Long " + kind, new[] { (".mp3", mp3Tone), aac32 }, 1, Bytes(_ => change(healthy.ToArray()))));

    private async Task LongSteady()
    {
        var steady = await Minutes(mp3Tone);
        await CheckLong("an mp3 with sound its frames' headers don't show is gone", steady, b =>
        {
            var noise = new Random(9);
            for (var (at, frame) = (b.AsSpan().IndexOf(new byte[] { 0xFF, 0xFB }), 0); at + 36 < b.Length; at += 208 + ((b[at + 2] >> 1) & 1), frame++)
            {
                if (frame is > 4000 and < 4500) { noise.NextBytes(b.AsSpan(at + 4, 32)); }
            }

            return b;
        });
        await CheckLong("an mp3 blank after its first tag", steady, b => { b.AsSpan(45, 600_000).Clear(); return b; });

        // Joined from 100 files with a tag at each end: what is lost at the joins doesn't hide the holes.
        await CheckLong("an mp3 joined from 100 with holes", steady[^32_000..], b =>
        {
            var joined = Joined(100, NoiseTag(900), b, endTag);
            for (var i = 1; i < 7; i++) { joined.AsSpan(i * 400_000, 24_000).Clear(); }
            return joined;
        });
    }

    private async Task LongVarying()
    {
        await CheckLong("an mp3 of a variable bit rate with many small holes", await Minutes(mp3NoLength), b =>
        {
            for (var i = 1; i < 300; i++) { b.AsSpan(b.Length / 300 * i, 512).Clear(); }
            return b;
        });
    }

    // Cut 2 s off its end: ffmpeg says so.
    private async Task EndCutOff()
    {
        var ended = await Changed("Mixed with an end cut off", new[] { (".mka", new[] { "-c:a", "libopus", "-b:a", "48k", "-vbr", "off" }), aac32 }, 30, Bytes(b => b[..(b.Length * 28 / 30)]));
        CheckStopped("two seconds cut off a Matroska file's end", ".mka", ended);
    }

    // What ffmpeg also says as it opens the file is not about the sound, in a file whose stated length (its longest track's)
    // is a little off.
    private async Task ErrorAboutSomethingElse()
    {
        if (OperatingSystem.IsWindows()) { return; }

        var talking = Directory.CreateDirectory(Path.Combine(work, "programs")).FullName;
        foreach (var tool in new[] { "ffmpeg", "ffprobe" })
        {
            var talks = Path.Combine(talking, tool);
            await WriteProgram(talks, $"#!/bin/sh\necho \"[mov,mp4,m4a,3gp,3g2,mj2 @ 0x$$] Referenced QT chapter track not found\" >&2\nexec {tool} \"$@\"\n");
        }

        var talked = NewCombiner(EncoderAt(Path.Combine(talking, "ffmpeg"), Path.Combine(talking, "ffprobe")));
        var (talkBook, talkFiles) = await MixedBook("Mixed with an error about chapters", new[] { (".mka", aac), (".mp3", mp3Tone) }, 3);
        await Remade(talkFiles[0], new[] { "-f", "lavfi", "-i", "color=size=16x16:rate=5:duration=5" }, "-map", "1", "-map", "0", "-c:a", "copy", "-c:v", "mpeg4");
        await talked.StartAsync(talkBook, true, AudioFormat.Aac, default);
        var talkStatus = await Done(talkBook.Id, talked);
        Check("combine: mixed, an error of ffmpeg's about something else isn't damage", talkStatus.State == "done", talkStatus.Message);
    }

    // Between one and three seconds: damage when the decoder complains too, and a length that is a little off when not.
    private async Task SmallHole()
    {
        var nick = await Changed("Mixed with a small hole", new[] { (".m4a", plainAac), (".mp3", mp3Tone) }, 30, Bytes(b => Holed(b, false, part: 0.06)));
        Check("combine: mixed, a hole of under two seconds: stopped, the file named, nothing changed", nick.State == "failed" && nick.Said.StartsWith("01 One.m4a plays only 28 of its 30 seconds", StringComparison.Ordinal) && nick.Untouched, $"{nick.State} {nick.Said} {nick.Made}");
    }

    // A source with 20 of its 60 s damaged: ffmpeg passes over them, and the new file still says it is 60 s long.
    private async Task ThirdDamaged(AudioFormat into)
    {
        var holedDir = Path.Combine(work, "Author", "Holed");
        Directory.CreateDirectory(holedDir);
        var holedFile = Path.Combine(holedDir, "Holed.m4a");
        await Make(holedFile, "sine=frequency=300:duration=60", "-ac", "2", "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart");
        var holedBytes = File.ReadAllBytes(holedFile);
        holedBytes.AsSpan(holedBytes.Length / 3, holedBytes.Length / 3).Clear(); // as a drive's bad part reads
        File.WriteAllBytes(holedFile, holedBytes);
        var holedBook = OneFileBook(FileItem(holedFile, 60, "Holed"), holedDir, "Holed");
        await combiner.StartAsync(holedBook, false, into, default);
        var holedStatus = await Done(holedBook.Id);
        Check($"convert to {into.Name}: a damaged file, whose damaged part would be missing from the new one, isn't replaced",
            holedStatus.State == "failed" && Directory.GetFileSystemEntries(holedDir).SequenceEqual(new[] { holedFile }) && (!into.Mp4 || holedStatus.Message!.Contains("may be damaged", StringComparison.Ordinal)),
            $"{holedStatus.State} {holedStatus.Message}");
    }

    // 5 s of 24 minutes damaged: less than the lengths files state may be off by, but ffmpeg said so as it read them.
    private async Task SecondsOfALongFile()
    {
        var nickedDir = Path.Combine(work, "Author", "Nicked");
        Directory.CreateDirectory(nickedDir);
        var nickedFile = Path.Combine(nickedDir, "Nicked.m4a");
        await Make(nickedFile, "sine=frequency=300:duration=1440", "-ac", "1", "-ar", "16000", "-c:a", "aac", "-b:a", "24k", "-movflags", "+faststart");
        var nickedBytes = File.ReadAllBytes(nickedFile);
        nickedBytes.AsSpan(nickedBytes.Length / 2, nickedBytes.Length * 5 / 1440).Clear();
        File.WriteAllBytes(nickedFile, nickedBytes);
        var nickedBook = OneFileBook(FileItem(nickedFile, 1440, "Nicked"), nickedDir, "Nicked");
        await combiner.StartAsync(nickedBook, false, AudioFormat.Opus, default);
        var nickedStatus = await Done(nickedBook.Id);
        Check("convert: 5 damaged seconds of a long file, which ffmpeg complained of, aren't let by", nickedStatus.State == "failed" && File.Exists(nickedFile) && nickedStatus.Message!.Contains("missing from the new file", StringComparison.Ordinal),
            $"{nickedStatus.State} {nickedStatus.Message}");
    }
}
