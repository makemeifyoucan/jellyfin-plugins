using System;
using System.IO;
using System.Threading;
using System.Threading.Tasks;

namespace Jellyfin.Plugin.DogEar.Combine;

/// <summary>
/// What the bytes of a bare sound file are (.mp3, .mp2, .aac): nothing but frames of sound, each with a header that says how
/// long it is, and tags. Such a file may state no length, or only its first part's when it was joined from others, so
/// damage in it shows nowhere else: bytes that are neither a frame nor a tag were sound once (but for a little, MaxBeside).
/// An mp3's first frame that only states its length is left out: it is no sound, and no loss. Nothing is guessed from the
/// file's size or its bit rate. A piece cut out cleanly, or off its end, leaves no trace.
/// </summary>
/// <param name="Bytes">The bytes of its frames.</param>
/// <param name="Seconds">How long its frames play.</param>
/// <param name="LostBytes">The bytes taken for lost sound: neither a frame nor a tag, nor what may lie beside one (MaxBeside),
/// nor a frame cut short.</param>
public sealed record SoundFrames(long Bytes, double Seconds, long LostBytes)
{
    // How many more frames must follow one, inside a tag whose size looks wrong, for it to be sound: a cover's bytes can look
    // like a frame or two.
    private const int RunInTag = 4;

    // The most looked at from one place: RunInTag of the longest .aac frames (13 bits), and the next one's header.
    private const int Ahead = (RunInTag * 8192) + 16;

    private const int Buffered = 8 * Ahead;

    // Not lost sound, up to this many bytes: what lies beside a tag, or at the file's start or end. It is padding, a tag not
    // known here, or the rest of one whose size was written wrong.
    private const int MaxBeside = 64 * 1024;

    // kbit/s by a header's bit rate number, from 1: MPEG-1's layers II and III, then both of MPEG-2's.
    private static readonly int[][] BitRates =
    {
        new[] { 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384 },
        new[] { 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320 },
        new[] { 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160 }
    };

    private static readonly int[] Rates = { 44100, 48000, 32000 };

    private static readonly int[] AacRates = { 96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350 };

    /// <summary>Gets how long the lost bytes would have played, as the rest of the file does.</summary>
    public double LostSeconds => LostBytes * Seconds / Bytes;

    /// <summary>
    /// Reads a file through, and writes its frames alone to <paramref name="to"/>, one after the other. Null, with nothing
    /// written, when it has no frame this knows (an mp3 of "free" bit rate, or MPEG's layer I, say).
    /// </summary>
    public static async Task<SoundFrames?> ReadAsync(string path, Stream to, CancellationToken ct)
    {
        await using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1, FileOptions.Asynchronous | FileOptions.SequentialScan);
        var buffer = new byte[Buffered];
        long bytes = 0, lost = 0, gap = 0;
        var (seconds, beside, startsAs) = (0.0, true, 0);
        var inTag = 0L; // the bytes left of a tag whose size looks wrong, as it says
        var count = 0;
        bool last;
        do
        {
            // The buffer's bytes, all but the last few when more follow.
            count += await file.ReadAtLeastAsync(buffer.AsMemory(count), buffer.Length - count, false, ct).ConfigureAwait(false);
            last = count < buffer.Length;
            // Its frames are moved together at its start.
            var (at, found) = (0, 0);
            while (at < (last ? count : count - Ahead))
            {
                var rest = buffer.AsSpan(at, count - at);
                var frame = Frame(rest);

                if (inTag > 0 ? Runs(rest, RunInTag) : Starts(rest, frame, afterFrame: gap == 0 && !beside))
                {
                    EndGap(false);
                    inTag = 0;
                    if (!OnlyStates(rest[..frame.Length]))
                    {
                        rest[..frame.Length].CopyTo(buffer.AsSpan(found));
                        found += frame.Length;
                        seconds += frame.Seconds;
                    }

                    at += frame.Length;
                }
                else if (inTag > 0)
                {
                    var skip = (int)Math.Min(inTag, ToNextHeader(rest));
                    inTag -= skip;
                    at += skip;
                }
                else if (Tag(rest) is > 0 and var tag)
                {
                    EndGap(true);
                    (at, inTag) = await PastTagAsync(file, tag, at, count, ct).ConfigureAwait(false);
                }
                else
                {
                    if (gap++ == 0)
                    {
                        startsAs = frame.Length;
                    }

                    at++;
                }
            }

            await to.WriteAsync(buffer.AsMemory(0, found), ct).ConfigureAwait(false);
            bytes += found;
            buffer.AsSpan(at, count - at).CopyTo(buffer);
            count -= at;
        }
        while (!last);

        EndGap(true);
        return bytes == 0 ? null : new SoundFrames(bytes, seconds, lost);

        // At a frame, or at a tag or the file's end. A gap that is less than the frame it starts as is a last frame cut short,
        // of a file that another was joined to.
        void EndGap(bool atTag)
        {
            var harmless = gap < startsAs || ((beside || atTag) && gap <= MaxBeside);
            lost += harmless ? 0 : gap;
            (gap, beside) = (0, atTag);
        }
    }

    // Whether a frame here is one of the sound: the first of a run; or, right after a frame, the last before a run of another
    // kind, where files were joined.
    private static bool Starts(ReadOnlySpan<byte> rest, (int Length, double Seconds) frame, bool afterFrame) =>
        Runs(rest, 1) || (afterFrame && frame.Length > 0 && frame.Length < rest.Length && Runs(rest[frame.Length..], 1));

    // The bytes to where a frame's header can start next.
    private static int ToNextHeader(ReadOnlySpan<byte> rest) => rest[1..].IndexOf((byte)0xFF) is >= 0 and var ahead ? ahead + 1 : rest.Length;

    // Where in the buffer to go on after a tag at this place in it: past the tag, or past the buffer when the tag ends later,
    // with the file there; or right here, with the bytes the tag says it has, when it doesn't end where it says.
    private static async Task<(int At, long InTag)> PastTagAsync(FileStream file, long tag, int at, int count, CancellationToken ct)
    {
        var end = file.Position - (count - at) + tag;
        if (!await EndsAtAsync(file, end - tag, end, ct).ConfigureAwait(false))
        {
            return (at, tag);
        }

        if (tag <= count - at)
        {
            return (at + (int)tag, 0);
        }

        file.Position = end;
        return (count, 0);
    }

    // Whether a tag ends where it says: sound or a tag starts there, or the file ends. Not when sound runs up to there from
    // inside the tag: its size is wrong then, and falls on a later frame by chance.
    private static async Task<bool> EndsAtAsync(FileStream file, long start, long end, CancellationToken ct)
    {
        if (end >= file.Length)
        {
            return end == file.Length;
        }

        var (back, bytes) = (file.Position, new byte[2 * Ahead]);
        var inside = (int)Math.Min(end - start, Ahead);
        file.Position = end - inside;
        var count = await file.ReadAtLeastAsync(bytes, bytes.Length, false, ct).ConfigureAwait(false);
        file.Position = back;
        return Tag(bytes.AsSpan(inside, count - inside)) > 0
            || (Runs(bytes.AsSpan(inside, count - inside), 1) && !RunsUpTo(bytes.AsSpan(0, count), inside));
    }

    // Whether a run of frames gets to a place, the first of them RunInTag frames before it or more.
    private static bool RunsUpTo(ReadOnlySpan<byte> bytes, int place)
    {
        for (var first = 0; first < place; first++)
        {
            var (at, frames) = (first, 0);
            while (at < place && Frame(bytes[at..]).Length is > 0 and var length && at + length <= place && Alike(bytes[at..], bytes[(at + length)..]))
            {
                (at, frames) = (at + length, frames + 1);
            }

            if (at == place && frames >= RunInTag)
            {
                return true;
            }
        }

        return false;
    }

    // Whether a frame starts here with as many more of its kind right after it: a header is a few bits, which noise has by
    // chance too. A tag or the file's end may stand for the last of them. A last frame that is cut short doesn't count.
    private static bool Runs(ReadOnlySpan<byte> rest, int more)
    {
        for (; more > 0; more--)
        {
            var length = Frame(rest).Length;
            if (length == 0 || length > rest.Length)
            {
                return false;
            }

            var next = rest[length..];
            if (next.IsEmpty || Tag(next) > 0)
            {
                return more == 1;
            }

            if (!Alike(rest, next))
            {
                return false;
            }

            rest = next;
        }

        return true;
    }

    // Whether the second is a frame of the first's kind: its MPEG version, layer and sample rate (and AAC's profile).
    // Not whether it has a checksum: an mp3's first frame, which states the length, can have none where the others do.
    private static bool Alike(ReadOnlySpan<byte> frame, ReadOnlySpan<byte> next) =>
        Frame(next).Length > 0 && ((next[1] ^ frame[1]) & 0xFE) == 0 && ((next[2] ^ frame[2]) & (IsAac(frame) ? 0xFC : 0x0C)) == 0;

    // Of a header's 11 or 12 bits set, the two after the MPEG version: 0 in AAC's (ADTS), the layer in the others'.
    private static bool IsAac(ReadOnlySpan<byte> head) => (head[1] & 0xF6) == 0xF0;

    /// <summary>The frame whose header starts here: its length in bytes, header included (0: none), and in seconds.</summary>
    private static (int Length, double Seconds) Frame(ReadOnlySpan<byte> head)
    {
        if (head.Length < 7 || head[0] != 0xFF || (head[1] & 0xE0) != 0xE0)
        {
            return default;
        }

        if (IsAac(head))
        {
            var aacRate = (head[2] >> 2) & 15;
            var length = ((head[3] & 3) << 11) | (head[4] << 3) | (head[5] >> 5);
            return aacRate < AacRates.Length && length > 7 ? (length, ((head[6] & 3) + 1) * 1024.0 / AacRates[aacRate]) : default;
        }

        var version = (head[1] >> 3) & 3; // 0: 2.5, 2: 2, 3: 1
        var layer = 4 - ((head[1] >> 1) & 3);
        var (kbps, rate) = (head[2] >> 4, (head[2] >> 2) & 3);
        if (version == 1 || layer is 1 or 4 || kbps is 0 or 15 || rate == 3)
        {
            return default;
        }

        var hz = Rates[rate] >> (version == 3 ? 0 : version == 2 ? 1 : 2);
        var bits = BitRates[version == 3 ? layer - 2 : 2][kbps - 1] * 1000;
        var padding = (head[2] >> 1) & 1;
        var samples = layer == 3 && version != 3 ? 576 : 1152;
        return ((samples / 8 * bits / hz) + padding, (double)samples / hz);
    }

    // Whether a frame is an mp3's first, silent one, which says how long the file is: its mark is where the sound's bits would
    // start, or (VBRI) 32 bytes after the header (ffmpeg's mp3dec.c, mp3_parse_info_tag and mp3_parse_vbri_tag).
    private static bool OnlyStates(ReadOnlySpan<byte> frame)
    {
        if ((frame[1] & 6) != 2)
        {
            return false;
        }

        var (mpeg1, mono) = ((frame[1] & 0x18) == 0x18, (frame[3] & 0xC0) == 0xC0);
        var at = 4 + (mpeg1 ? (mono ? 17 : 32) : (mono ? 9 : 17));
        return HasMark(frame, at, "Xing"u8) || HasMark(frame, at, "Info"u8) || HasMark(frame, 36, "VBRI"u8);
    }

    private static bool HasMark(ReadOnlySpan<byte> frame, int at, ReadOnlySpan<byte> mark) => frame.Length >= at + 4 && frame[at..].StartsWith(mark);

    /// <summary>The length of the tag that starts here, 0 when none does: ID3v2, ID3v1 (with its "TAG+" before it) or APE.</summary>
    private static long Tag(ReadOnlySpan<byte> head)
    {
        if (head.StartsWith("ID3"u8) && head.Length >= 10 && head[3] < 0xFF && head[4] < 0xFF && (head[6] | head[7] | head[8] | head[9]) < 0x80)
        {
            return 10 + ((head[6] << 21) | (head[7] << 14) | (head[8] << 7) | head[9]) + ((head[5] & 0x10) == 0 ? 0 : 10);
        }

        if (head.StartsWith("APETAGEX"u8) && head.Length >= 32)
        {
            // At its start or its end, as a bit says: its size, the end's 32 bytes in it, counts from the start's end.
            return 32 + ((head[23] & 0x20) == 0 ? 0 : (long)BitConverter.ToUInt32(head[12..]));
        }

        return head.StartsWith("TAG+"u8) ? 227 : head.StartsWith("TAG"u8) ? 128 : 0;
    }
}
