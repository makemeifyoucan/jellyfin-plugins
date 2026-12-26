using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text.RegularExpressions;
using System.Threading;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Audio;
using MediaBrowser.Model.IO;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// delete-folder's second half: which files are named after an item being deleted. Jellyfin deletes with it every picture,
/// subtitle, lyrics, .nfo and the like in its folder whose name begins with the item's (BaseItem.GetLocalMetadataFilesToDelete,
/// MediaBrowser.Controller/Entities/BaseItem.cs 2640-2652, Jellyfin 12.4): IMG_10.jpg with IMG_1.mp4, "Film 2.srt" with
/// Film.mkv, "Love Me.lrc" with Love.mp3. Seen live on 12.4 with no plugin.
/// Here, only those named as Jellyfin itself looks for an item's files: the item's name alone, or with a dot and more
/// (MediaFlagDelimiters, Emby.Naming/Common/NamingOptions.cs 297-300), or, for a picture, with a dash and a kind of artwork
/// (LocalImageProvider.cs, ImageSaver.cs). And not one that is so named after another item beside it, with a longer name.
/// A file left for no one does no harm; one deleted may be the user's only copy.
/// </summary>
public sealed partial class NamedAfter
{
    private readonly string _folder;
    private readonly string _name;
    private readonly bool _hasPictures; // a song has none beside it (LocalImageProvider.cs 87): one with its name is the album's, or the user's
    private readonly Func<string, bool> _isItem;

    /// <summary>Initializes a new instance of the <see cref="NamedAfter"/> class.</summary>
    /// <param name="item">The item being deleted.</param>
    /// <param name="isItem">Whether a file is another item.</param>
    public NamedAfter(BaseItem item, Func<string, bool> isItem)
    {
        _folder = Path.GetDirectoryName(item.Path) ?? string.Empty;
        _name = Path.GetFileNameWithoutExtension(item.Path);
        _hasPictures = item is not Audio or AudioBook;
        _isItem = isItem;
    }

    /// <summary>Gets a value indicating whether Jellyfin would have deleted more files than the item's own.</summary>
    public bool KeptSome { get; private set; }

    /// <summary>Whether Jellyfin's listing of a folder is the one it deletes by, of this item's folder.</summary>
    /// <param name="folder">The folder listed.</param>
    /// <param name="extensions">The extensions asked for.</param>
    /// <returns>Whether it is; .bif is asked for there alone.</returns>
    public bool IsAskedFor(string folder, IReadOnlyList<string> extensions) => folder == _folder && extensions.Contains(".bif");

    /// <summary>What Jellyfin is to delete of the files it listed.</summary>
    /// <param name="files">The files listed.</param>
    /// <returns>The item's own.</returns>
    public IReadOnlyList<FileSystemMetadata> ToDelete(IEnumerable<FileSystemMetadata> files)
    {
        var alike = files.Where(f => BeginsWith(Path.GetFileNameWithoutExtension(f.FullName), _name)).ToList();
        var own = Own(alike);
        KeptSome = own.Count < alike.Count;
        return own;
    }

    /// <summary>Leaves out the files not named after the item, or named after another beside it.</summary>
    /// <param name="files">The files.</param>
    /// <returns>The item's own.</returns>
    public IReadOnlyList<FileSystemMetadata> Own(IEnumerable<FileSystemMetadata> files)
    {
        var own = files.Where(f => IsAfter(f.FullName, _name) && (_hasPictures || !IsPicture(f.FullName))).ToList();
        if (own.Exists(f => IsLonger(f.FullName)))
        {
            var others = Directory.EnumerateFiles(_folder).Where(f => IsLonger(f) && _isItem(f)).Select(f => Path.GetFileNameWithoutExtension(f)).ToList();
            own.RemoveAll(f => others.Exists(name => IsAfter(f.FullName, name)));
        }

        return own;
    }

    private static bool IsPicture(string file) => BaseItem.SupportedImageExtensions.Contains(Path.GetExtension(file), StringComparer.OrdinalIgnoreCase);

    private static bool BeginsWith(string name, string with) => name.StartsWith(with, StringComparison.OrdinalIgnoreCase);

    private static bool IsAfter(string file, string name)
    {
        var its = Path.GetFileNameWithoutExtension(file);
        if (!BeginsWith(its, name))
        {
            return false;
        }

        var rest = its[name.Length..];
        return rest.Length == 0
            || (IsPicture(file) ? Artwork().IsMatch(rest) : rest[0] == '.');
    }

    private bool IsLonger(string file) => Path.GetFileNameWithoutExtension(file) is var its && its.Length > _name.Length && BeginsWith(its, _name);

    // What LocalImageProvider looks for beside an item (36-62, 210-420) and ImageSaver writes there (505-545, by the image type's name), an episode's -thumb too.
    [GeneratedRegex(@"^-(poster|folder|cover|default|movie|logo|clearlogo|clearart|disc|cdart|discart|banner|landscape|thumb|back|box|menu|screenshot|profile|(fanart|background|art|backdrop)-?\d{0,2})$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex Artwork();
}

/// <summary>
/// Jellyfin's file system as its items ask it (BaseItem.FileSystem), with the one listing GetLocalMetadataFilesToDelete makes
/// cut to the item's own files, while a request the filter handles deletes that item. Every other call is passed on as it is.
/// Put in place at the first delete, and left there: taking it out again could undo what another plugin put over it. Made as
/// the server runs (DispatchProxy), as <see cref="RemoteSessionsListener"/> is and for its reason.
/// </summary>
public class DeletingFileSystem : DispatchProxy
{
    // The item this request is deleting; no other request sees it.
    private static readonly AsyncLocal<NamedAfter?> _deleting = new();

    private IFileSystem _own = null!; // set as it is made: a DispatchProxy's constructor takes nothing

    /// <summary>Puts it over the file system Jellyfin's items have now.</summary>
    /// <returns>True, once done.</returns>
    public static bool Install()
    {
        if (BaseItem.FileSystem is not DeletingFileSystem)
        {
            var made = Create<IFileSystem, DeletingFileSystem>();
            ((DeletingFileSystem)made)._own = BaseItem.FileSystem;
            BaseItem.FileSystem = made;
        }

        return true;
    }

    /// <summary>Has what the caller goes on to run delete by these names.</summary>
    /// <param name="names">Those of the item it deletes.</param>
    public static void Delete(NamedAfter names) => _deleting.Value = names;

    /// <inheritdoc />
    protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
    {
        var answer = targetMethod!.Invoke(_own, BindingFlags.DoNotWrapExceptions, null, args, null);
        return _deleting.Value is { } names && answer is IEnumerable<FileSystemMetadata> files
            && args is [string folder, IReadOnlyList<string> extensions, bool, bool] && names.IsAskedFor(folder, extensions)
                ? names.ToDelete(files)
                : answer;
    }
}
