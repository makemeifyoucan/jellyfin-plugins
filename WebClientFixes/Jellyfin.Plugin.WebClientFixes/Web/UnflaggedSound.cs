using System;
using System.Collections.Generic;
using System.Linq;
using System.Security.Claims;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Database.Implementations.Enums;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Dlna;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.MediaInfo;
using MediaBrowser.Model.Session;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// unflagged-sound, on the server alone (not reported). A video none of whose audio tracks is flagged as the default is
/// sent as it is, whatever its sound: silent where the player can't play it (AC3, DTS or MP2 in a browser). With the
/// user's "Play default audio track regardless of language" on, as it is for a new user, MediaSourceManager
/// (Emby.Server.Implementations/Library/MediaSourceManager.cs 578-582, Jellyfin 12.4) notes the track it picks as the
/// default one, and StreamBuilder (MediaBrowser.Model/Dlna/StreamBuilder.cs 688-707) then looks only at the tracks
/// flagged default: none here, so the sound's codec is never checked (1364). A track the request names is always checked:
/// jellyfin-web's item page names one, a card's Play, a queue and the next episode don't. Nor is a track remembered from
/// an earlier play missed, so a second play has sound. Seen live on 12.4 with no plugin.
/// Here, an MVC action filter on that request alone (MediaInfoController.GetPostedPlaybackInfo, put there by
/// <see cref="Register"/>): where it names no track and the video is of that kind, the request is given the track the
/// server picks for this user, as the item page would have.
/// Left as they are: a video with several versions where the request names none (naming one leaves the others out of the
/// answer), one still being recorded (its other source is the recording's), and a user whose sound can't be converted or
/// an app that takes no converted video (silent rather than not at all).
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

    private readonly ILibraryManager _library;
    private readonly IMediaSourceManager _sources;
    private readonly IUserManager _users;
    private readonly FixLog _log;
    private readonly ILogger<UnflaggedSoundFilter> _logger;

    public UnflaggedSoundFilter(ILibraryManager library, IMediaSourceManager sources, IUserManager users, FixLog log, ILogger<UnflaggedSoundFilter> logger)
    {
        _library = library;
        _sources = sources;
        _users = users;
        _log = log;
        _logger = logger;
    }

    /// <summary>Puts the filter on Jellyfin's GetPostedPlaybackInfo alone, so other actions don't pay for it.</summary>
    /// <param name="options">The MVC options, as the plugin's services configure them.</param>
    public static void Register(MvcOptions options) => options.Conventions.Add(new OnAction<UnflaggedSoundFilter>("MediaInfo", "GetPostedPlaybackInfo"));

    public async Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        var named = Plugin.Config.FixUnflaggedSound && FixRetirement.ModeNow(FixId) is not null && await NameTrackAsync(context).ConfigureAwait(false);
        var done = await next().ConfigureAwait(false);
        if (named && done.Result is ObjectResult { Value: PlaybackInfoResponse { MediaSources: [var source, ..] } } && source.TranscodeReasons != 0 && (source.TranscodeReasons & ~Sound) == 0)
        {
            var user = context.HttpContext.User;
            _log.Record(FixId, user.FindFirstValue(Claims.Device), user.FindFirstValue(Claims.Client), "had the sound of a video with no default audio track checked, and converted");
        }
    }

    // Gives the request the server's own pick of a track, where that pick would go unchecked. Whether it did.
    private async Task<bool> NameTrackAsync(ActionExecutingContext context)
    {
        try
        {
            var arguments = context.ActionArguments;
            if (Asked(arguments, "audioStreamIndex") is >= 0 || Asked(arguments, "liveStreamId") is string { Length: > 0 }
                || Argument(arguments, "itemId") is not Guid itemId || _library.GetItemById(itemId) is not Video video
                || Asker(context.HttpContext, arguments) is not { PlayDefaultAudioTrack: true } user
                || !MayConvertSound(user) || !TakesConverted(arguments))
            {
                return false;
            }

            var sources = _sources.GetStaticMediaSources(video, true, user);
            var version = Asked(arguments, "mediaSourceId") as string;
            var source = string.IsNullOrWhiteSpace(version)
                ? (sources.Count == 1 ? sources[0] : null)
                : sources.FirstOrDefault(s => string.Equals(s.Id, version, StringComparison.OrdinalIgnoreCase));
            if (source?.DefaultAudioStreamIndex is not { } track || !Unchecked(source))
            {
                return false;
            }

            // Naming a version leaves every other out of the answer, one that a provider adds (a plugin's) included.
            if (string.IsNullOrWhiteSpace(version)
                && (await _sources.GetPlaybackMediaSources(video, user, false, true, CancellationToken.None).ConfigureAwait(false)).Count != 1)
            {
                return false;
            }

            // The query's values, which the action takes before the body's. A track counts only with its source named
            // (MediaInfoHelper.cs 218-223).
            arguments["audioStreamIndex"] = track;
            arguments["mediaSourceId"] = source.Id;
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not look at the audio tracks of a video about to play");
            return false; // as Jellyfin answers it
        }
    }

    // Whether StreamBuilder would find no track to check: it looks only at those flagged default (not where the track is
    // one remembered: User alone), and none is. A video still being recorded is a placeholder (BaseItem.cs 1197-1203),
    // which Jellyfin leaves out of its answer: another source plays.
    private static bool Unchecked(MediaSourceInfo source)
        => source.DefaultAudioIndexSource.HasFlag(AudioIndexSource.Default) && source.Type != MediaSourceType.Placeholder
            && !source.MediaStreams.Any(s => s.Type == MediaStreamType.Audio && s.IsDefault);

    // What the request asks for under that name: the query's, or else the body's (Jellyfin.Api's PlaybackInfoDto, which
    // a plugin can't reference).
    private static object? Asked(IDictionary<string, object?> arguments, string name)
        => Argument(arguments, name)
            ?? (Argument(arguments, "playbackInfoDto") is { } body ? body.GetType().GetProperty(char.ToUpperInvariant(name[0]) + name[1..])?.GetValue(body) : null);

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

    // Whether the server would convert a video's sound for this user: without the first the sound is sent as it is
    // (EncodingHelper.cs 7313-7319), without both others there is no converted video at all (StreamBuilder.cs 858, from the
    // source's SupportsTranscoding and SupportsDirectStream). The picture alone is better than neither.
    private static bool MayConvertSound(User user) => user.HasPermission(PermissionKind.EnableAudioPlaybackTranscoding)
        && (user.HasPermission(PermissionKind.EnableVideoPlaybackTranscoding) || user.HasPermission(PermissionKind.EnablePlaybackRemuxing));

    // Whether the app can be sent a converted video: its profile, as posted, names a kind, and it doesn't ask for none.
    private static bool TakesConverted(IDictionary<string, object?> arguments) => Asked(arguments, "enableTranscoding") is not false
        && Asked(arguments, "deviceProfile") is DeviceProfile { TranscodingProfiles: { } kinds } && kinds.Any(k => k.Type == DlnaProfileType.Video);
}
