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
/// Left as they are, silent rather than not at all: a user not allowed to have both sound and picture converted, an app that
/// takes no converted video, or not as that source needs it, an opened stream whose provider says it can't be converted, and
/// an app that names another of the video's tracks than the server's pick, without its version. One case is converted
/// though the app asked for none (enableTranscoding): a channel it opens in a request of its own, as LiveStreams/Open has
/// no such word. And a track of -1 with its version named plays the first track, not the user's language, as with no plugin
/// (StreamBuilder.cs 665, MediaSourceInfo.cs 175-205): its sound is checked. Not seen from an app for a film.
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
        if (!Plugin.Config.FixUnflaggedSound || FixRetirement.ModeNow(FixId) is null || !Asks(context))
        {
            await next().ConfigureAwait(false);
            return;
        }

        var done = await next().ConfigureAwait(false);

        // The first is the one that plays, unless the user picks another version.
        var plays = (done.Result as ObjectResult)?.Value switch
        {
            PlaybackInfoResponse { MediaSources: [var first, ..] } => first,
            LiveStreamResponse opened => opened.MediaSource,
            _ => null,
        };
        if (plays is not null && UnflaggedSources.Marked(plays) && plays.TranscodeReasons != 0 && (plays.TranscodeReasons & ~Sound) == 0)
        {
            var user = context.HttpContext.User;
            _log.Record(FixId, user.FindFirstValue(Claims.Device), user.FindFirstValue(Claims.Client), "had the sound of a video with no default audio track checked, and converted");
        }
    }

    // Tells the sources how the app takes a converted video, and a track it named; nothing where they are to be left alone: a
    // track named that Jellyfin will hear, or a video that may not be converted. Whether it did.
    private bool Asks(ActionExecutingContext context)
    {
        try
        {
            var arguments = context.ActionArguments;
            var track = Asked(arguments, "audioStreamIndex") is int named and >= 0 ? named : (int?)null;
            var heard = track is not null && !string.IsNullOrWhiteSpace(Asked(arguments, "mediaSourceId") as string);
            if (heard || Asker(context.HttpContext, arguments) is not { } user)
            {
                return false;
            }

            var request = context.HttpContext.RequestServices.GetRequiredService<UnflaggedRequest>();
            request.Track = track;
            request.Conversions = Conversions(user, context.HttpContext, arguments);
            return request.Conversions.Count > 0;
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
    {
        var body = Argument(arguments, "playbackInfoDto") ?? Argument(arguments, "openLiveStreamDto");
        return Argument(arguments, name) ?? body?.GetType().GetProperty(char.ToUpperInvariant(name[0]) + name[1..])?.GetValue(body);
    }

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

    // The ways the server may convert video for this app, sound and picture both: none unless the user is allowed them and the
    // request not against it, then those of the profile, posted or registered by the device, that StreamBuilder looks at
    // (863-864). With less, the answer could be no video at all, or one the app can't play: the picture alone is better.
    private List<TranscodingProfile> Conversions(User user, HttpContext http, IDictionary<string, object?> arguments)
        => user.HasPermission(PermissionKind.EnableAudioPlaybackTranscoding) && user.HasPermission(PermissionKind.EnableVideoPlaybackTranscoding)
            && Asked(arguments, "enableTranscoding") is not false
            && (Asked(arguments, "deviceProfile") as DeviceProfile ?? _devices.GetCapabilities(http.User.FindFirstValue(Claims.DeviceId))?.DeviceProfile) is { } profile
            ? [.. profile.TranscodingProfiles.Where(p => p.Type == DlnaProfileType.Video && p.Context == EncodingContext.Streaming)]
            : [];
}
