using System;
using System.Collections.Generic;
using System.Linq;
using System.Security.Claims;
using System.Threading.Tasks;
using Jellyfin.Data;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Database.Implementations.Enums;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Controller.Devices;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Dlna;
using MediaBrowser.Model.MediaInfo;
using MediaBrowser.Model.Session;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// unflagged-sound, on the server alone (jellyfin #18123). A video none of whose audio tracks is flagged as the default
/// is sent as it is, whatever its sound: silent where the player can't play it (AC3, DTS or MP2 in a browser). With the
/// user's "Play default audio track regardless of language" on, as it is for a new user, MediaSourceManager
/// (Emby.Server.Implementations/Library/MediaSourceManager.cs 578-582, Jellyfin 12.4) notes the track it picks as the
/// default one, and StreamBuilder (MediaBrowser.Model/Dlna/StreamBuilder.cs 688-707) then looks only at the tracks
/// flagged default: none here, so the sound's codec is never checked (1364). A track the request names with its version
/// is always checked: jellyfin-web's item page names both, a card's Play, a queue and the next episode neither. Nor is a
/// track remembered from an earlier play missed, so a second play has sound. Seen live on 12.4 with no plugin.
/// Here, each source of such a video (its versions, those another plugin's provider adds, a Live TV channel as it is
/// opened) has the server's own pick marked as the user's as Jellyfin gets it (<see cref="UnflaggedSources"/>), so
/// StreamBuilder checks that track (675). This MVC action filter, on the two requests that ask how to play a video
/// (MediaInfoController.GetPostedPlaybackInfo and OpenLiveStream, put there by <see cref="Register"/>), says for which of
/// them, and counts. The track isn't named in the request instead: Jellyfin hears a named one only with its version
/// (MediaInfoHelper.cs 218-223), and the tracks of a .strm film or a channel aren't known that early.
/// Left as they are: a user not allowed to have both sound and picture converted, and an app that takes no converted video
/// (silent rather than not at all).
/// Not checked after an upgrade: the request looks the same on a Jellyfin that fixed it. Stepped in counts the videos
/// converted for their sound alone.
/// </summary>
public sealed class UnflaggedSoundFilter : IAsyncActionFilter
{
    public const string FixId = "unflagged-sound";

    // The reasons to convert that the named track alone can bring.
    private const TranscodeReason Sound = TranscodeReason.AudioCodecNotSupported | TranscodeReason.SecondaryAudioNotSupported
        | TranscodeReason.AudioIsExternal | TranscodeReason.AudioChannelsNotSupported | TranscodeReason.AudioProfileNotSupported
        | TranscodeReason.AudioSampleRateNotSupported | TranscodeReason.AudioBitDepthNotSupported | TranscodeReason.AudioBitrateNotSupported;

    private readonly IUserManager _users;
    private readonly IDeviceManager _devices;
    private readonly FixLog _log;
    private readonly ILogger<UnflaggedSoundFilter> _logger;

    public UnflaggedSoundFilter(IUserManager users, IDeviceManager devices, FixLog log, ILogger<UnflaggedSoundFilter> logger)
    {
        _users = users;
        _devices = devices;
        _log = log;
        _logger = logger;
    }

    /// <summary>Puts the filter on Jellyfin's two actions alone, so others don't pay for it.</summary>
    /// <param name="options">The MVC options, as the plugin's services configure them.</param>
    public static void Register(MvcOptions options)
    {
        options.Conventions.Add(new OnAction<UnflaggedSoundFilter>("MediaInfo", "GetPostedPlaybackInfo"));
        options.Conventions.Add(new OnAction<UnflaggedSoundFilter>("MediaInfo", "OpenLiveStream"));
    }

    public async Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        if (!Plugin.Config.FixUnflaggedSound || FixRetirement.ModeNow(FixId) is null || !Wanted(context))
        {
            await next().ConfigureAwait(false);
            return;
        }

        var marks = context.HttpContext.RequestServices.GetRequiredService<UnflaggedMarks>();
        marks.Wanted = true;
        var done = await next().ConfigureAwait(false);

        // The first is the one that plays, unless the user picks another version.
        var plays = (done.Result as ObjectResult)?.Value switch
        {
            PlaybackInfoResponse { MediaSources: [var first, ..] } => first,
            LiveStreamResponse opened => opened.MediaSource,
            _ => null,
        };
        if (plays is not null && marks.Has(plays) && plays.TranscodeReasons != 0 && (plays.TranscodeReasons & ~Sound) == 0)
        {
            var user = context.HttpContext.User;
            _log.Record(FixId, user.FindFirstValue(Claims.Device), user.FindFirstValue(Claims.Client), "had the sound of a video with no default audio track checked, and converted");
        }
    }

    // Whether the request's sources are to be marked: no track named that Jellyfin will hear, a user whose tracks Jellyfin
    // picks by the default flag, and a video that may be converted.
    private bool Wanted(ActionExecutingContext context)
    {
        try
        {
            var arguments = context.ActionArguments;
            var heard = Asked(arguments, "audioStreamIndex") is >= 0 && !string.IsNullOrWhiteSpace(Asked(arguments, "mediaSourceId") as string);
            return !heard && Asker(context.HttpContext, arguments) is { PlayDefaultAudioTrack: true } user && MayConvert(user, context.HttpContext, arguments);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not look at a request to play a video");
            return false; // as Jellyfin answers it
        }
    }

    // What the request asks for under that name: the query's, or else the body's (Jellyfin.Api's PlaybackInfoDto or
    // OpenLiveStreamDto, which a plugin can't reference).
    private static object? Asked(IDictionary<string, object?> arguments, string name)
        => Argument(arguments, name)
            ?? ((Argument(arguments, "playbackInfoDto") ?? Argument(arguments, "openLiveStreamDto")) is { } body ? body.GetType().GetProperty(char.ToUpperInvariant(name[0]) + name[1..])?.GetValue(body) : null);

    private static object? Argument(IDictionary<string, object?> arguments, string name) => arguments.TryGetValue(name, out var value) ? value : null;

    // The user the video is for: the one the request names (Jellyfin refuses it another's), else the one signed in.
    private User? Asker(HttpContext http, IDictionary<string, object?> arguments)
    {
        if (Asked(arguments, "userId") is not Guid id || id == Guid.Empty)
        {
            _ = Guid.TryParse(http.User.FindFirstValue(Claims.UserId), out id);
        }

        return id == Guid.Empty ? null : _users.GetUserById(id);
    }

    // Whether the server is free to convert this app's video, sound and picture both: the user allowed them, the request not
    // against it, and a profile that takes such a video, posted or registered by the device. With less, the answer could be
    // no video at all, or one the app can't play: the picture alone is better.
    private bool MayConvert(User user, HttpContext http, IDictionary<string, object?> arguments)
        => user.HasPermission(PermissionKind.EnableAudioPlaybackTranscoding) && user.HasPermission(PermissionKind.EnableVideoPlaybackTranscoding)
            && Asked(arguments, "enableTranscoding") is not false
            && (Asked(arguments, "deviceProfile") as DeviceProfile ?? _devices.GetCapabilities(http.User.FindFirstValue(Claims.DeviceId))?.DeviceProfile)
                ?.TranscodingProfiles.Any(p => p.Type == DlnaProfileType.Video && p.Context == EncodingContext.Streaming) == true;
}
