using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using System.Threading.Tasks;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.MediaInfo;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// unflagged-sound: Jellyfin's media sources as its MediaInfoHelper alone gets them, for the requests that ask how to play
/// a video. Those of a request the filter picked (<see cref="UnflaggedSoundFilter"/>) are marked as they pass; every
/// other call and answer is Jellyfin's own. A DispatchProxy: a class written out here for an interface Jellyfin later adds
/// a member to would turn the whole plugin off (PluginManager.cs v12.4 166-176).
/// </summary>
public class UnflaggedSources : DispatchProxy
{
    // Jellyfin's class, in an assembly plugins can't be built against (Jellyfin.Api).
    private const string Helper = "MediaInfoHelper";

    // Set as it is made (Before): a DispatchProxy's constructor takes nothing.
    private IMediaSourceManager _own = null!;
    private UnflaggedRequest _request = null!;

    /// <summary>Gives Jellyfin's MediaInfoHelper, registered before the plugins' services, its sources through here.</summary>
    /// <param name="services">The server's services.</param>
    public static void Register(IServiceCollection services)
    {
        services.AddScoped<UnflaggedRequest>();
        for (var i = 0; i < services.Count; i++)
        {
            if (services[i] is { IsKeyedService: false, ImplementationType: { Name: Helper } type } own && own.ServiceType == type)
            {
                services[i] = new ServiceDescriptor(type, Maker(type), own.Lifetime);
            }
        }
    }

    /// <summary>Whether a source, as answered, was marked here: Jellyfin has a remembered track as User alone.</summary>
    /// <param name="source">The source.</param>
    /// <returns>Whether it was.</returns>
    public static bool Marked(MediaSourceInfo source) => source.DefaultAudioIndexSource.HasFlag(AudioIndexSource.Default | AudioIndexSource.User);

    protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
    {
        var answer = targetMethod!.Invoke(_own, BindingFlags.DoNotWrapExceptions, null, args, null); // an interface's call always names its method
        return answer switch
        {
            _ when !_request.Wanted => answer,
            Task<IReadOnlyList<MediaSourceInfo>> sources => MarkedAsync(sources),
            // A track asked for as a stream is opened is always checked (MediaInfoHelper.cs v12.4 451).
            Task<LiveStreamResponse> opened when args is not [LiveStreamRequest { AudioStreamIndex: >= 0 }, ..] => MarkedAsync(opened),
            _ => answer,
        };
    }

    // Should it fail (a helper or a service a later Jellyfin has changed), Jellyfin's own helper: failing here would end
    // every play on the server. Said once.
    private static Func<IServiceProvider, object> Maker(Type type)
    {
        var failed = false;
        return services =>
        {
            if (!failed)
            {
                try
                {
                    return ActivatorUtilities.CreateInstance(services, type, Before(services.GetRequiredService<IMediaSourceManager>(), services.GetRequiredService<UnflaggedRequest>()));
                }
                catch (Exception ex)
                {
                    failed = true;
                    services.GetRequiredService<ILogger<PluginServiceRegistrator>>().LogError(ex, "Web Client Fixes: unflagged-sound can't work with this Jellyfin");
                }
            }

            return ActivatorUtilities.CreateInstance(services, type);
        };
    }

    private static IMediaSourceManager Before(IMediaSourceManager own, UnflaggedRequest request)
    {
        var made = Create<IMediaSourceManager, UnflaggedSources>();
        var sources = (UnflaggedSources)made;
        sources._own = own;
        sources._request = request;
        return made;
    }

    // GetPlaybackMediaSources: every version, once Jellyfin has read tracks it didn't know, those a provider adds included.
    private static async Task<IReadOnlyList<MediaSourceInfo>> MarkedAsync(Task<IReadOnlyList<MediaSourceInfo>> asked)
    {
        var sources = await asked.ConfigureAwait(false);
        foreach (var source in sources)
        {
            Mark(source);
        }

        return sources;
    }

    // OpenLiveStream: a Live TV channel, or a provider's source that must be opened, whose tracks are known only now.
    private static async Task<LiveStreamResponse> MarkedAsync(Task<LiveStreamResponse> asked)
    {
        var opened = await asked.ConfigureAwait(false);
        Mark(opened.MediaSource);
        return opened;
    }

    // Has StreamBuilder check the track the server picked (675) where it would look at none: it looks only at those flagged
    // default, and none is. The mark is never sent to a device (MediaInfoHelper.cs 116-122 carries it by hand). A pick with
    // no codec known (a Live TV channel not opened yet) can't be checked: Jellyfin answers that itself.
    private static void Mark(MediaSourceInfo source)
    {
        if (source.DefaultAudioIndexSource.HasFlag(AudioIndexSource.Default)
            && !source.MediaStreams.Any(s => s.Type == MediaStreamType.Audio && s.IsDefault)
            && !string.IsNullOrEmpty(source.GetDefaultAudioStream(source.DefaultAudioStreamIndex)?.Codec))
        {
            source.DefaultAudioIndexSource |= AudioIndexSource.User;
        }
    }
}
