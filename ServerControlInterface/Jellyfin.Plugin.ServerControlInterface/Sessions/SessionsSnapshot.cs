using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.ServerControlInterface.Sessions;

public sealed class SessionsSnapshot
{
    public LoadLine Load { get; set; } = new();

    public List<SessionLine> Sessions { get; set; } = new();

    public int Playing { get; set; }

    /// <summary>Gets or sets how many streams are converting their video (the heavy work).</summary>
    public int Transcoding { get; set; }

    /// <summary>Gets or sets how many streams are converting only their audio.</summary>
    public int AudioTranscoding { get; set; }

    /// <summary>Gets or sets the bitrate of the streams converting their video, together, in bits per second.</summary>
    public long TranscodeBitrate { get; set; }
}

/// <summary>How hard the server works: CPU of Jellyfin and of its ffmpeg processes, and memory.</summary>
public sealed class LoadLine
{
    /// <summary>Gets or sets Jellyfin's own share of the machine's CPU, 0-100 (all cores together).</summary>
    public double JellyfinCpu { get; set; }

    /// <summary>Gets or sets the share of the machine's CPU used by Jellyfin's ffmpeg processes (converting), 0-100.</summary>
    public double FfmpegCpu { get; set; }

    public int FfmpegProcesses { get; set; }

    /// <summary>Gets or sets the cores Jellyfin may use (a container's CPU limit included).</summary>
    public int Cores { get; set; }

    public long JellyfinMemoryBytes { get; set; }

    /// <summary>Gets or sets the machine's memory, or the container's limit when it has one; null when unknown.</summary>
    public long? MemoryTotalBytes { get; set; }

    /// <summary>Gets or sets the memory still available (the container's room left under its limit, when it has one).</summary>
    public long? MemoryAvailableBytes { get; set; }

    /// <summary>Gets or sets a value indicating whether the memory figures are a container's limit rather than the machine's.</summary>
    public bool MemoryIsContainerLimit { get; set; }
}

public sealed class SessionLine
{
    public string Id { get; set; } = string.Empty;

    public string? User { get; set; }

    public string? Device { get; set; }

    public string? Client { get; set; }

    public string? ClientVersion { get; set; }

    public DateTime LastActivityUtc { get; set; }

    /// <summary>Gets or sets a value indicating whether the device is outside the local network (null when unknown).</summary>
    public bool? Remote { get; set; }

    /// <summary>Gets or sets a value indicating whether the device takes commands (messages, stop).</summary>
    public bool CanControl { get; set; }

    public PlayingLine? Playing { get; set; }
}

public sealed class PlayingLine
{
    public string? Title { get; set; }

    public string? Series { get; set; }

    public string? Type { get; set; }

    public long? PositionTicks { get; set; }

    public long? RuntimeTicks { get; set; }

    public bool Paused { get; set; }

    /// <summary>Gets or sets "DirectPlay", "DirectStream", "Remux" (repackaged, nothing converted), "AudioTranscode" (only the audio converted) or "Transcode" (the video converted).</summary>
    public string How { get; set; } = "DirectPlay";

    public bool? VideoDirect { get; set; }

    public bool? AudioDirect { get; set; }

    public string? FromVideoCodec { get; set; }

    public int? FromWidth { get; set; }

    public int? FromHeight { get; set; }

    /// <summary>Gets or sets the HDR kind of the file's video (HDR10, DOVI, HLG…), or null for SDR.</summary>
    public string? FromHdr { get; set; }

    public string? FromAudioCodec { get; set; }

    public int? FromAudioChannels { get; set; }

    public int? FromBitrate { get; set; }

    public string? ToVideoCodec { get; set; }

    public string? ToAudioCodec { get; set; }

    public string? ToContainer { get; set; }

    public int? ToWidth { get; set; }

    public int? ToHeight { get; set; }

    public int? Bitrate { get; set; }

    public float? Framerate { get; set; }

    /// <summary>
    /// Gets or sets the server's hardware acceleration setting (Jellyfin's HardwareAccelerationType: none, vaapi, qsv,
    /// nvenc…). Jellyfin fills it in for every conversion; it doesn't say whether this one uses it.
    /// </summary>
    public string? Hardware { get; set; }

    /// <summary>Gets or sets Jellyfin's reasons for converting (TranscodeReason names).</summary>
    public List<string> Reasons { get; set; } = new();
}
