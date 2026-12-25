// Files whose sound is in other channels than one or two named left and right, or beside other tracks.
using static Sound;

sealed class Channels : Shop
{
    public static IEnumerable<Func<Channels, Task>> Tests()
    {
        foreach (var (ext, encode) in new[] { (".mp3", plainMp3), (".ogg", new[] { "-c:a", "libvorbis" }) })
        {
            yield return t => t.TurnsStereo(ext, encode);
        }

        yield return t => t.NamedLeft();
        foreach (var oneFile in new[] { true, false })
        {
            yield return t => t.LeftAndCentre(oneFile);
        }

        foreach (var names in new[] { "FL+LFE", "SL+SR", "FC+LFE", "FL+FR+FC+BL", "FL+FR+FC+LFE+SL" })
        {
            yield return t => t.NoNameTogether(names);
        }

        yield return t => t.FiveChannels();
        yield return t => t.FromAbove();
        foreach (var (labels, on) in new[] { (new[] { 2, 1 }, "0.5*c0|c1=0.5*c0"), (new[] { 1, 2, 4, 3 }, "0*c0|c2=c0|c3=c0") })
        {
            yield return t => t.OwnOrder(labels, on);
        }

        yield return t => t.WavFromAPipe();
        yield return t => t.LongerPicture();
    }

    private async Task TurnsStereo(string ext, string[] encode)
    {
        var turns = await Changed($"Mixed with an {ext[1..]} that turns stereo", new[] { (ext, encode), (".m4a", new[] { "-ac", "2", "-c:a", "aac" }) }, 3, async f =>
        {
            var right = Path.Combine(work, "right" + ext);
            await Make(right, $"sine=frequency={ToneHz(0)}:duration=3", encode.Concat(new[] { "-af", "pan=stereo|c1=c0" }).ToArray());
            await File.WriteAllBytesAsync(f, (await File.ReadAllBytesAsync(f)).Concat(await File.ReadAllBytesAsync(right)).ToArray());
        });
        var rightSide = (await Tones(turns.Out, 1, channel: 1))[0];
        Check($"combine: mixed, an {ext[1..]} that turns stereo part way keeps its right side", rightSide.Length is > 5.8 and < 6.3, $"{turns.State} {turns.Said} {turns.Made} {rightSide}");
    }

    private async Task NamedLeft()
    {
        var left = await Changed("Mixed with one channel named left", new[] { (".flac", new[] { "-af", "pan=FL|FL=c0" }), (".m4a", new[] { "-ac", "2", "-c:a", "aac" }) }, 3, _ => Task.CompletedTask);
        var leftOnRight = (await Tones(left.Out, 1, channel: 1))[0];
        Check("combine: mixed, one channel named left is on both sides, as loud", AsLoud(leftOnRight), $"{left.State} {left.Said} {left.Made} {leftOnRight}");
    }

    // Two channels named left and centre: ffmpeg mixes no such layout ("not supported"), so they go by their names.
    private async Task LeftAndCentre(bool oneFile)
    {
        var leftCentre = new[] { "-af", "pan=FL+FC|FL=0.5*c0|FC=c0" };
        var centred = await Changed("Left and centre " + oneFile, new[] { (".flac", leftCentre), (".mp3", mp3Tone) }, 3, _ => Task.CompletedTask, oneFile);
        var (onLeft, onRight) = ((await Tones(centred.Out, 1))[0], (await Tones(centred.Out, 1, channel: 1))[0]);
        Check($"{(oneFile ? "combine: mixed" : "convert")}, two channels named left and centre: the centre on both sides, the left one on its own", onLeft.Length is > 2.8 and < 3.3 && onLeft.Level is > 0.085 and < 0.1 && AsLoud(onRight), $"{centred.State} {centred.Said} {onLeft} {onRight}");
    }

    // Channels ffmpeg has no name for together. Quieter where several go on one side, but no sound is left out.
    private async Task NoNameTogether(string names)
    {
        var pan = "pan=" + names + string.Concat(names.Split('+').Select(n => $"|{n}=c0"));
        var odd = await Changed("Channels " + names, new[] { (".wav", new[] { "-af", pan }), aac32 }, 3, _ => Task.CompletedTask);
        var sides = new[] { (await Tones(odd.Out, 1))[0], (await Tones(odd.Out, 1, channel: 1))[0] };
        Check($"combine: mixed, channels named {names}: on both sides", sides.All(AsLoud), $"{odd.State} {odd.Said} {string.Join(" ", sides)}");
    }

    // A layout with no name that ffmpeg can mix: as loud as it mixes it, not one third.
    private async Task FiveChannels()
    {
        var five = await Changed("Channels FL+FR+LFE+BL+BR", new[] { (".wav", new[] { "-af", "pan=FL+FR+LFE+BL+BR|FL=c0|FR=c0" }), aac32 }, 3, _ => Task.CompletedTask);
        var fiveLeft = (await Tones(five.Out, 1))[0];
        Check("combine: mixed, five channels with no name together: as loud as ffmpeg mixes them", fiveLeft.Length is > 2.8 and < 3.3 && fiveLeft.Level > 0.065, $"{five.State} {five.Said} {fiveLeft}");
    }

    // One channel of a layout that ffmpeg drops from its own mix: from above, in front.
    private async Task FromAbove()
    {
        var above = await Changed("Channels FL+FR+FC+TFC", new[] { (".wav", new[] { "-af", "pan=FL+FR+FC+TFC|TFC=4*c0" }), aac32 }, 3, _ => Task.CompletedTask);
        var fromAbove = (await Tones(above.Out, 1))[0];
        Check("combine: mixed, sound from above is kept", fromAbove.Length is > 2.8 and < 3.3, $"{above.State} {above.Said} {fromAbove}");
    }

    // Channels in another order than ffmpeg's own (6.1 reads these files as if in its own order, 7.1 mixes no such layout).
    private async Task OwnOrder(int[] labels, string on)
    {
        var order = await Changed("Channels " + string.Join(' ', labels), new[] { (".caf", new[] { "-c:a", "pcm_s16le" }), aac32 }, 3, async f =>
        {
            var raw = Path.Combine(work, "order.s16");
            await Make(raw, $"sine=frequency={ToneHz(0)}:duration=3", "-af", $"pan={labels.Length}c|c0={on}", "-f", "s16le");
            await File.WriteAllBytesAsync(f, Caf(labels, await File.ReadAllBytesAsync(raw)));
        });
        var (onOne, onOther) = ((await Tones(order.Out, 1))[0], (await Tones(order.Out, 1, channel: 1))[0]);
        Check($"combine: mixed, {labels.Length} channels in an order of their own are mixed", onOne.Length is > 2.8 and < 3.3 && onOther.Length is > 2.8 and < 3.3, $"{order.State} {order.Said} {onOne} {onOther}");
    }

    // Written where ffmpeg can't go back (a pipe), a .wav states no length. Jellyfin's ffmpeg reads its sound in big packets.
    private async Task WavFromAPipe()
    {
        var piped = await Changed("Mixed with a wav from a pipe", new[] { (".wav", new[] { "-ac", "2" }), aac32 }, 10, f => Remade(f, Array.Empty<string>(), "-c", "copy", "-seekable", "0"));
        Check("combine: mixed, a wav that states no length has its own bit rate", piped.State == "done" && piped.Made is { BitRate: > 90_000 }, $"{piped.State} {piped.Said} {piped.Made}");
    }

    private async Task LongerPicture()
    {
        var film = await Changed("Mixed with a longer picture track", new[] { (".m4a", new[] { "-c:a", "aac" }), (".mp3", mp3Tone) }, 3, f =>
            Remade(f, new[] { "-f", "lavfi", "-i", "color=size=16x16:rate=5:duration=8" }, "-map", "1", "-map", "0", "-c:a", "copy", "-c:v", "mpeg4"));
        Check("combine: mixed, a picture track longer than the sound isn't sound cut short", film.State == "done" && film.Made is { DurationSeconds: > 5.8 and < 6.2 }, $"{film.State} {film.Said} {film.Made}");
    }

    // A Core Audio file of 16-bit sound at 44.1 kHz, its channels labelled one by one (1: left, 2: right, 3: centre, 4: bass).
    private static byte[] Caf(int[] labels, byte[] sound)
    {
        var file = new MemoryStream();
        void Int(int n) => file.Write(BitConverter.GetBytes(System.Net.IPAddress.HostToNetworkOrder(n)));
        void Chunk(string type, int size) { file.Write(System.Text.Encoding.ASCII.GetBytes(type)); Int(0); Int(size); }
        file.Write("caff\0\u0001\0\0"u8);
        Chunk("desc", 32);
        file.Write(BitConverter.GetBytes(System.Net.IPAddress.HostToNetworkOrder(BitConverter.DoubleToInt64Bits(44100))));
        file.Write("lpcm"u8);
        foreach (var n in new[] { 2, 2 * labels.Length, 1, labels.Length, 16 }) { Int(n); }
        Chunk("chan", 12 + (20 * labels.Length));
        foreach (var n in new[] { 0, 0, labels.Length }.Concat(labels.SelectMany(l => new[] { l, 0, 0, 0, 0 }))) { Int(n); }
        Chunk("data", 4 + sound.Length);
        Int(0);
        file.Write(sound);
        return file.ToArray();
    }
}
