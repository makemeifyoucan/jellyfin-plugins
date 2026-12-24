using System.Collections.Generic;

namespace Jellyfin.Plugin.DogEar.Combine;

/// <summary>What ffprobe says about one audio file.</summary>
// BitRate: the stream's, else the whole file's. StatedSeconds: the sound's own length as the file states it (another track
// can be longer), null when it states none (a .aac file, an mp3 with no Xing header): DurationSeconds and BitRate are then
// guesses from its first seconds, which can be many times off (M4bCombiner.MeasureAsync). Layout: the names of its
// channels, "mono" or "stereo" but for the odd file. Kind: the files ffmpeg can join it with (JoinKind). Bare: it holds
// nothing but frames of sound and tags; once measured, only if SoundFrames knows them. Warnings: what ffprobe said as it
// opened the file (FfTools.Said). Measured: DurationSeconds is the length MeasureAsync found. Frames: how many of its
// sound an MP4 file's index lists; 0 when it has no such index.
public sealed record ProbeInfo(string Codec, int SampleRate, int Channels, long BitRate, double DurationSeconds, int ChapterCount, double? StatedSeconds, string Layout, string? Kind, bool Bare, IReadOnlyList<string> Warnings, bool Measured = false, long Frames = 0);
