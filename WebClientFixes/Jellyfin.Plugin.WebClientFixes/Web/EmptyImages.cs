using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Controller.Drawing;
using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// empty-images, on the server alone (jellyfin #17135). A poster stays blank: Jellyfin resizes a picture the first time a
/// size of it is asked for, straight into the file it keeps it in, and takes that file for the picture as soon as it exists
/// (ImageProcessor.ProcessImage, src/Jellyfin.Drawing/ImageProcessor.cs 195-204, Jellyfin 12.4; SkiaEncoder.EncodeImage).
/// 1. Another request for the same size, meanwhile, is answered with the empty or half-written file: a 200 with no bytes,
///    or a 500. The 200 is one the device may keep for a year (ImageController.cs 1682 and 2032).
/// 2. Jellyfin stopped or killed meanwhile leaves the file empty, and every device gets no picture from then on.
/// Here, <see cref="WholeImages"/> stands before Jellyfin's encoder and its image processor:
/// 1. A picture is written beside its file under a name of its own, and takes the file's name once whole. Requests that
///    come meanwhile wait for it, and the next one makes it when the first could not.
/// 2. An empty or cut-off file where Jellyfin keeps resized pictures (a full disk cuts one off, too) is made again when
///    it is asked for.
/// The same as Jellyfin's own open fix (jellyfin pull request #17420), from outside. Not checked after an upgrade: a
/// Jellyfin with that fix can't be told from one where no two requests met.
/// </summary>
public static class EmptyImages
{
    public const string FixId = "empty-images";

    internal static bool IsOn => Plugin.Config.FixEmptyImages && FixRetirement.ModeNow(FixId) is not null;

    /// <summary>Puts a <see cref="WholeImages"/> before Jellyfin's image encoder and its image processor.</summary>
    /// <param name="services">The server's services, Jellyfin's own already there (made by a factory once another copy of the plugin has been here).</param>
    public static void Register(IServiceCollection services)
    {
        OwnService.Replace<IImageEncoder>(services, (sp, own) => WholeImages.Before((IImageEncoder)own(), sp));
        OwnService.Replace<IImageProcessor>(services, (sp, own) => WholeImages.Before((IImageProcessor)own(), sp));
    }
}
