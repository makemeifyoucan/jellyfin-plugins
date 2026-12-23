using System;
using System.Security.Cryptography;

namespace Jellyfin.Plugin.DogEar.Combine;

/// <summary>
/// Which files ffmpeg can join as one list. Its concat demuxer decodes every file with the first one's decoder and header
/// (libavformat concatdec.c, copy_stream_props), so files that differ in what those hold lose sound or play garbled, some at
/// their full length. Only codecs whose header is known here are ever joined so; what may differ in it is left out, and
/// everything else in it counts.
/// </summary>
public static class JoinKind
{
    /// <summary>
    /// The same for two files that can be read as one list; null for a file that never can. <paramref name="header"/>: the
    /// decoder's (ffmpeg's extradata), empty in a file without one. A .aac file has none, so it isn't an .m4a's kind.
    /// </summary>
    public static string? Of(string codec, string profile, int sampleRate, int channels, int bits, string layout, ReadOnlySpan<byte> header)
    {
        var counts = codec switch
        {
            "aac" => Aac(header),
            "opus" => Opus(header),
            "vorbis" => Vorbis(header),
            "flac" => header.Length >= 4 ? Convert.ToHexString(header.Slice(2, 2)) : null, // the biggest block: a bigger one isn't decoded
            "alac" => header.Length == 36 ? Convert.ToHexString(header[..24]) + Convert.ToHexString(header[32..]) : null, // all but the biggest frame's bytes and the bit rate
            _ => codec.StartsWith("pcm_", StringComparison.Ordinal) ? string.Empty : null
        };
        return codec == "mp3"
            ? codec // each frame carries its own header
            : counts is null ? null : string.Join('|', codec, profile, sampleRate, channels, bits, layout, counts);
    }

    // The AudioSpecificConfig, less the end some encoders add to say that the file has no SBR (ISO 14496-3, syncExtensionType).
    private static string Aac(ReadOnlySpan<byte> header) =>
        Convert.ToHexString(header.Length > 3 && header[^3..].SequenceEqual(new byte[] { 0x56, 0xE5, 0x00 }) ? header[..^3] : header);

    // The channel count, the gain and the channels' order (RFC 7845 section 5.1), not the encoder's delay or the rate
    // the sound had before.
    private static string? Opus(ReadOnlySpan<byte> header) => header.Length >= 19 ? header[9] + "," + Convert.ToHexString(header[16..]) : null;

    // The first of its three parts, less its bit rates, and the last, the codebooks (Vorbis I section 4.2); the tags are in
    // the one between them. ffmpeg puts the parts together with their lengths before them.
    private static string? Vorbis(ReadOnlySpan<byte> header)
    {
        var (first, setup) = (header.IndexOf("\u0001vorbis"u8), header.LastIndexOf("\u0005vorbis"u8));
        return first < 0 || setup < first + 30 ? null : Convert.ToHexString(header.Slice(first, 16)) + header[first + 28] + "," + Hash(header[setup..]);
    }

    private static string Hash(ReadOnlySpan<byte> bytes) => Convert.ToHexString(SHA256.HashData(bytes))[..12];
}
