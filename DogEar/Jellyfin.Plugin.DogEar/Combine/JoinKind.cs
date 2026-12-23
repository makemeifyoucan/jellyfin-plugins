using System;

namespace Jellyfin.Plugin.DogEar.Combine;

/// <summary>
/// Which files ffmpeg can join as one list. Its concat demuxer decodes every file with the first one's decoder and header
/// (libavformat concatdec.c, copy_stream_props), so files that differ in what those hold lose sound or play garbled, some at
/// their full length. Only the codecs that a book can keep as they are (AudioFormat) are ever joined so: files in any other
/// are encoded again, each with a decoder of its own.
/// </summary>
public static class JoinKind
{
    /// <summary>
    /// The same for two files that can be read as one list; null for a file that never can. <paramref name="header"/>: the
    /// decoder's (ffmpeg's extradata), empty in a file without one. A .aac file has none, so it isn't an .m4a's kind.
    /// </summary>
    public static string? Of(string codec, string profile, int sampleRate, int channels, string layout, ReadOnlySpan<byte> header, bool bare) => codec switch
    {
        "mp3" => bare ? "mp3 file" : codec, // each frame carries its own header; a bare file's may go as they are (SoundFrames)
        "aac" => string.Join('|', codec, profile, sampleRate, channels, layout, Convert.ToHexString(WithoutSbrNote(header))),
        // The channel count, the gain and the channels' order (RFC 7845 section 5.1), not the encoder's delay or the rate
        // the sound had before.
        "opus" when header.Length >= 19 => string.Join('|', codec, layout, header[9], Convert.ToHexString(header[16..])),
        _ => null
    };

    // Some encoders say at the end of an AAC header that the file has no SBR, others don't (ISO 14496-3, syncExtensionType).
    private static ReadOnlySpan<byte> WithoutSbrNote(ReadOnlySpan<byte> header) =>
        header.Length > 3 && header[^3..].SequenceEqual(new byte[] { 0x56, 0xE5, 0x00 }) ? header[..^3] : header;
}
