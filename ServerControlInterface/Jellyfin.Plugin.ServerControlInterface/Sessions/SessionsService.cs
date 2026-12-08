using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Common.Net;
using MediaBrowser.Controller.MediaEncoding;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Session;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ServerControlInterface.Sessions;

/// <summary>Who is signed in and what they play, how the server converts it, how hard the server works; messages and stops.</summary>
public sealed class SessionsService
{
    private readonly ISessionManager _sessions;
    private readonly IMediaEncoder _encoder;
    private readonly INetworkManager _network;
    private readonly ILogger<SessionsService> _logger;
    private readonly ServerLoad _load = new();

    public SessionsService(ISessionManager sessions, IMediaEncoder encoder, INetworkManager network, ILogger<SessionsService> logger)
    {
        _sessions = sessions;
        _encoder = encoder;
        _network = network;
        _logger = logger;
    }

    /// <summary>The flags of a TranscodeReason as their names, for the page's words.</summary>
    public static List<string> ReasonNames(TranscodeReason reasons)
    {
        return Enum.GetValues<TranscodeReason>().Where(r => r != 0 && reasons.HasFlag(r)).Select(r => r.ToString()).ToList();
    }

    /// <summary>Direct play, direct stream (repackaged as is), or converting: from what the session reports.</summary>
    public static string How(PlayMethod? method, TranscodingInfo? t)
    {
        if (t is not null && !(t.IsVideoDirect && t.IsAudioDirect))
        {
            return "Transcode";
        }

        return method switch
        {
            PlayMethod.Transcode => t is null ? "Transcode" : "Remux",
            PlayMethod.DirectStream => "DirectStream",
            _ => "DirectPlay"
        };
    }

    public async Task<SessionsSnapshot> SnapshotAsync()
    {
        var ffmpegName = string.IsNullOrEmpty(_encoder.EncoderPath) ? "ffmpeg" : Path.GetFileNameWithoutExtension(_encoder.EncoderPath);
        var load = await _load.SampleAsync(ffmpegName).ConfigureAwait(false);
        var lines = _sessions.Sessions.Where(s => s.IsActive).OrderBy(s => s.NowPlayingItem is null).ThenBy(s => s.UserName).Select(Line).ToList();
        return new SessionsSnapshot
        {
            Load = load,
            Sessions = lines,
            Playing = lines.Count(l => l.Playing is not null),
            Transcoding = lines.Count(l => l.Playing?.How == "Transcode"),
            TranscodeBitrate = lines.Where(l => l.Playing?.How == "Transcode").Sum(l => (long)(l.Playing!.Bitrate ?? 0))
        };
    }

    /// <summary>Shows a message on the given sessions, or every active one; returns how many it reached.</summary>
    /// <remarks>
    /// Not with the request's token, here and in <see cref="StopAsync"/>: closing the page that asked would cancel it,
    /// and every session after that would be skipped (each send goes on past a failure, failing at once).
    /// </remarks>
    public async Task<int> MessageAsync(string text, IReadOnlyCollection<string>? sessionIds)
    {
        var command = new MessageCommand { Header = "Message from the administrator", Text = text, TimeoutMs = 20000 };
        var sent = 0;
        foreach (var s in _sessions.Sessions.Where(s => s.IsActive && (sessionIds is null || sessionIds.Count == 0 || sessionIds.Contains(s.Id))).ToList())
        {
            try
            {
                await _sessions.SendMessageCommand(null!, s.Id, command, CancellationToken.None).ConfigureAwait(false);
                sent++;
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "Server Control Interface: couldn't message {Device}", s.DeviceName);
            }
        }

        return sent;
    }

    /// <summary>Stops playback on a session, with a message first when one is given. False when there is no such session playing.</summary>
    public async Task<bool> StopAsync(string sessionId, string? message)
    {
        var session = _sessions.Sessions.FirstOrDefault(s => s.Id == sessionId);
        if (session?.NowPlayingItem is null)
        {
            return false;
        }

        if (!string.IsNullOrWhiteSpace(message))
        {
            try
            {
                await _sessions.SendMessageCommand(null!, sessionId, new MessageCommand { Header = "Playback stopped", Text = message, TimeoutMs = 20000 }, CancellationToken.None).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "Server Control Interface: couldn't message {Device} before stopping", session.DeviceName);
            }
        }

        await _sessions.SendPlaystateCommand(null!, sessionId, new PlaystateRequest { Command = PlaystateCommand.Stop }, CancellationToken.None).ConfigureAwait(false);
        _logger.LogInformation("Server Control Interface: stopped playback on {Device} ({User})", session.DeviceName, session.UserName);
        return true;
    }

    private SessionLine Line(SessionInfo s)
    {
        var line = new SessionLine
        {
            Id = s.Id,
            User = s.UserName,
            Device = s.DeviceName,
            Client = s.Client,
            ClientVersion = s.ApplicationVersion,
            LastActivityUtc = s.LastActivityDate,
            Remote = IsRemote(s.RemoteEndPoint),
            CanControl = s.SupportsRemoteControl
        };
        var item = s.NowPlayingItem;
        if (item is null)
        {
            return line;
        }

        var t = s.TranscodingInfo;
        var playing = new PlayingLine
        {
            Title = item.Name,
            Series = item.SeriesName,
            Type = item.Type.ToString(),
            PositionTicks = s.PlayState?.PositionTicks,
            RuntimeTicks = item.RunTimeTicks,
            Paused = s.PlayState?.IsPaused == true,
            How = How(s.PlayState?.PlayMethod, t)
        };
        if (t is not null)
        {
            playing.VideoDirect = t.IsVideoDirect;
            playing.AudioDirect = t.IsAudioDirect;
            playing.ToVideoCodec = t.VideoCodec;
            playing.ToAudioCodec = t.AudioCodec;
            playing.ToContainer = t.Container;
            playing.ToWidth = t.Width;
            playing.ToHeight = t.Height;
            playing.Bitrate = t.Bitrate;
            playing.Framerate = t.Framerate;
            playing.Hardware = t.HardwareAccelerationType?.ToString();
            playing.Reasons = ReasonNames(t.TranscodeReasons);
        }

        try
        {
            var streams = s.FullNowPlayingItem?.GetMediaStreams() ?? new List<MediaStream>();
            var video = streams.FirstOrDefault(m => m.Type == MediaStreamType.Video);
            var audio = streams.FirstOrDefault(m => m.Type == MediaStreamType.Audio && m.IsDefault) ?? streams.FirstOrDefault(m => m.Type == MediaStreamType.Audio);
            playing.FromVideoCodec = video?.Codec;
            playing.FromWidth = video?.Width;
            playing.FromHeight = video?.Height;
            playing.FromHdr = video is not null && video.VideoRangeType.ToString() is var range && range != "SDR" && range != "Unknown" ? range : null;
            playing.FromAudioCodec = audio?.Codec;
            playing.FromAudioChannels = audio?.Channels;
            playing.FromBitrate = video?.BitRate ?? audio?.BitRate;
        }
        catch (Exception ex)
        {
            // The file's details are only extra words on the page.
            _logger.LogDebug(ex, "Server Control Interface: no stream details for {Item}", item.Name);
        }

        line.Playing = playing;
        return line;
    }

    private bool? IsRemote(string? endPoint)
    {
        if (string.IsNullOrEmpty(endPoint) || !IPAddress.TryParse(endPoint, out var address))
        {
            return null;
        }

        try
        {
            return !_network.IsInLocalNetwork(address);
        }
        catch (Exception ex) when (ex is ArgumentException or InvalidOperationException)
        {
            return null;
        }
    }
}

public sealed class SessionsSnapshot
{
    public LoadLine Load { get; set; } = new();

    public List<SessionLine> Sessions { get; set; } = new();

    public int Playing { get; set; }

    public int Transcoding { get; set; }

    /// <summary>Gets or sets the bitrate of all conversions together, in bits per second.</summary>
    public long TranscodeBitrate { get; set; }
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

    /// <summary>Gets or sets "DirectPlay", "DirectStream", "Remux" (repackaged, nothing converted) or "Transcode".</summary>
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

    /// <summary>Gets or sets the hardware doing the conversion (Jellyfin's HardwareAccelerationType: none, vaapi, qsv, nvenc…).</summary>
    public string? Hardware { get; set; }

    /// <summary>Gets or sets Jellyfin's reasons for converting (TranscodeReason names).</summary>
    public List<string> Reasons { get; set; } = new();
}
