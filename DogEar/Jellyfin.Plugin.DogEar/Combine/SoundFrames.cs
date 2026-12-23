using System;
using System.IO;
using System.Threading;
using System.Threading.Tasks;

namespace Jellyfin.Plugin.DogEar.Combine;

/// <summary>
/// What the bytes of a bare sound file are (.mp3, .mp2, .aac): nothing but frames of sound, each with a header that says how
/// long it is, and tags. Such a file may state no length, or only its first part's when it was joined from others, so
/// damage in it shows nowhere else: bytes that are neither a frame nor a tag were sound once. Nothing is guessed from its
/// size or its bit rate. A piece cut out cleanly, or off its end, leaves no trace.
/// </summary>
/// <param name="Bytes">The bytes of its frames.</param>
/// <param name="Seconds">How long its frames play.</param>
/// <param name="LostBytes">The bytes that are neither a frame nor a tag.</param>
public sealed record SoundFrames(long Bytes, double Seconds, long LostBytes)
{
    private const int Buffered = 1 << 20;

    // The most looked at from one place: the longest .aac frame (13 bits) and the next one's header.
    private const int Ahead = 8192 + 16;

    // kbit/s by a header's bit rate number, from 1: MPEG-1's layers I, II and III, then MPEG-2's layer I, and its II and III.
    private static readonly int[][] BitRates =
    {
        new[] { 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448 },
        new[] { 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384 },
        new[] { 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320 },
        new[] { 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256 },
        new[] { 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160 }
    };

    private static readonly int[] AacRates = { 96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350 };

    /// <summary>Gets how long the lost bytes would have played, as the rest of the file does.</summary>
    public double LostSeconds => LostBytes * Seconds / Bytes;

    /// <summary>Reads a file through. Null when it has no frame this knows (an mp3 of "free" bit rate, say).</summary>
    public static async Task<SoundFrames?> ReadAsync(string path, CancellationToken ct)
    {
        await using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1, FileOptions.Asynchronous | FileOptions.SequentialScan);
        var buffer = new byte[Buffered];
        long bytes = 0, lost = 0, gap = 0;
        var (seconds, longest, inTag) = (0.0, 0, false);
        for (var (count, last) = (0, false); !last;)
        {
            // The buffer's bytes, all but the last few when more follow.
            count += await file.ReadAtLeastAsync(buffer.AsMemory(count), buffer.Length - count, false, ct).ConfigureAwait(false);
            last = count < buffer.Length;
            var at = 0;
            while (at < (last ? count : count - Ahead))
            {
                var rest = buffer.AsSpan(at, count - at);
                if (Frame(rest) is { Length: > 0 } frame && Follows(rest, frame.Length))
                {
                    EndGap();
                    var here = Math.Min(frame.Length, rest.Length); // the last one may be cut short
                    bytes += here;
                    seconds += frame.Seconds;
                    longest = Math.Max(longest, here);
                    at += here;
                }
                else if (Tag(rest) is > 0 and var tag)
                {
                    EndGap();
                    inTag = true;
                    if (tag > rest.Length)
                    {
                        file.Seek(tag - rest.Length, SeekOrigin.Current);
                    }

                    at += (int)Math.Min(tag, rest.Length);
                }
                else
                {
                    gap++;
                    at++;
                }
            }

            buffer.AsSpan(at, count - at).CopyTo(buffer);
            count -= at;
        }

        EndGap();
        return bytes == 0 ? null : new SoundFrames(bytes, seconds, lost);

        // Not lost: what follows a tag, as some programs wrote a tag's size wrong; and up to two frames, the ends of files
        // joined that were each cut within a frame.
        void EndGap()
        {
            if (!inTag && gap > 2 * longest)
            {
                lost += gap;
            }

            (gap, inTag) = (0, false);
        }
    }

    // A frame's header is a few bits, which noise has by chance too: it counts when another of its kind, a tag or the file's
    // end comes right after it.
    private static bool Follows(ReadOnlySpan<byte> rest, int length)
    {
        if (length >= rest.Length)
        {
            return true;
        }

        var next = rest[length..];
        return Tag(next) > 0 || (Frame(next).Length > 0 && next[1] == rest[1] && ((next[2] ^ rest[2]) & (IsAac(rest) ? 0xFC : 0x0C)) == 0);
    }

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
        if (version == 1 || layer == 4 || kbps is 0 or 15 || rate == 3)
        {
            return default;
        }

        var hz = new[] { 44100, 48000, 32000 }[rate] >> (version == 3 ? 0 : version == 2 ? 1 : 2);
        var bits = BitRates[version == 3 ? layer - 1 : layer == 1 ? 3 : 4][kbps - 1] * 1000;
        var padding = (head[2] >> 1) & 1;
        var samples = layer == 1 ? 384 : layer == 3 && version != 3 ? 576 : 1152;
        return (layer == 1 ? ((12 * bits / hz) + padding) * 4 : (samples / 8 * bits / hz) + padding, (double)samples / hz);
    }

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
