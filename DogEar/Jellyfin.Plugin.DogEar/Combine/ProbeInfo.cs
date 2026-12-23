namespace Jellyfin.Plugin.DogEar.Combine;

/// <summary>What ffprobe says about one audio file.</summary>
// Profile: the codec's profile (AAC's LC, HE-AAC, Main), empty where ffprobe names none. BitRate: the stream's, else
// the whole file's. Bits: a lossless codec's bits per sample, else 0. Codebooks: a Vorbis file's, as a short
// hash of its setup header, empty for another codec. HasHeader: the file has a header for the
// decoder (its extradata), as an .m4a's AAC does and a .aac file doesn't. StatedSeconds: the
// sound's own length as the file states it (another track can be longer), null when it states none (a .aac file, an mp3
// with no Xing header): DurationSeconds and BitRate are then guesses from its first seconds, which can be many times off
// (M4bCombiner.MeasureAsync). Layout: the names of its channels, "mono" or "stereo" but for the odd file. Measured:
// DurationSeconds is the length MeasureAsync found.
public sealed record ProbeInfo(string Codec, int SampleRate, int Channels, long BitRate, double DurationSeconds, int ChapterCount, string Profile, int Bits, string Codebooks, bool HasHeader, double? StatedSeconds, string Layout, bool Measured = false);
