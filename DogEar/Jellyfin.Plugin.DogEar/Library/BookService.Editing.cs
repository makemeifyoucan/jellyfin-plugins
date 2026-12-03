using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data.Enums;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Api;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Controller.Chapters;
using MediaBrowser.Controller.Drawing;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Session;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Metadata edits and covers (admins). Edits are kept with the plugin so they survive a rename of the book.
/// </summary>
public sealed partial class BookService
{
    // ------------------------------------------------------------------ editing (admins)

    public EditInfoDto GetEditInfo(Book book)
    {
        var rep = book.Representative;
        var people = SafePeople(rep);
        var o = _overrides.Get(book.Key);
        return new EditInfoDto
        {
            ItemId = rep.Id,
            Title = book.Title,
            FolderTitle = book.FolderTitle,
            Author = book.Author,
            Series = book.Series,
            SeriesIndex = book.SeriesIndex,
            Year = book.Year,
            Overview = rep.Overview,
            Genres = rep.Genres ?? Array.Empty<string>(),
            Publisher = rep.Studios?.FirstOrDefault(),
            Narrators = people.Where(p => p.Type == PersonKind.Narrator).Select(p => p.Name).ToArray(),
            Asin = rep.GetProviderId(Metadata.ProviderKeys.Audible),
            HasOverrides = o is not null
        };
    }

    /// <summary>
    /// Saves edits: layout fields as overrides, everything else onto the Jellyfin item (locked so refreshes keep them).
    /// The whole edit is also kept with the override so it can be re-applied if a rename re-creates the item.
    /// </summary>
    public async Task EditAsync(Book book, EditRequest req, CancellationToken ct)
    {
        var previous = _overrides.Get(book.Key);
        var first = book.KeyAt(0);
        var o = new BookOverride
        {
            Title = Changed(req.Title, book.FolderTitle),
            Author = string.IsNullOrWhiteSpace(req.Author) ? null : req.Author.Trim(),
            Series = req.Series is null ? null : req.Series.Trim(),
            SeriesIndex = req.SeriesIndex,
            Year = req.Year,
            HasItemEdits = true,
            Overview = string.IsNullOrWhiteSpace(req.Overview) ? null : req.Overview.Trim(),
            Genres = (req.Genres ?? Array.Empty<string>()).Select(g => g.Trim()).Where(g => g.Length > 0).Distinct(StringComparer.OrdinalIgnoreCase).ToArray(),
            Narrators = SplitNames(string.Join(',', req.Narrators ?? Array.Empty<string>())).ToArray(),
            Publisher = string.IsNullOrWhiteSpace(req.Publisher) ? null : req.Publisher.Trim(),
            Asin = string.IsNullOrWhiteSpace(req.Asin) ? null : req.Asin.Trim().ToUpperInvariant(),
            CoverFile = previous?.CoverFile,
            CoverUrl = previous?.CoverUrl,
            FirstFileSize = first?.Size,
            FirstFileName = first?.Name
        };
        _overrides.Set(book.Key, o);
        await ApplyItemEditsAsync(book.Representative, req.Title, o, ct).ConfigureAwait(false);
        _index.Invalidate();
    }

    /// <summary>
    /// Puts a stored edit (and cover) back onto a book whose Jellyfin item was re-created, e.g. after a rename.
    /// </summary>
    public async Task ReapplyAsync(Book book, BookOverride o, CancellationToken ct)
    {
        if (o.HasItemEdits)
        {
            await ApplyItemEditsAsync(book.Representative, o.Title ?? book.Title, o, ct).ConfigureAwait(false);
        }

        if (o.CoverFile is not null && System.IO.File.Exists(o.CoverFile))
        {
            var fs = System.IO.File.OpenRead(o.CoverFile);
            await using (fs.ConfigureAwait(false))
            {
                await _providers.SaveImage(book.Representative, fs, MimeFor(o.CoverFile), ImageType.Primary, null, ct).ConfigureAwait(false);
            }

            await book.Representative.UpdateToRepositoryAsync(ItemUpdateType.ImageUpdate, ct).ConfigureAwait(false);
        }
        else if (!string.IsNullOrEmpty(o.CoverUrl))
        {
            await _providers.SaveImage(book.Representative, o.CoverUrl, ImageType.Primary, null, ct).ConfigureAwait(false);
            await book.Representative.UpdateToRepositoryAsync(ItemUpdateType.ImageUpdate, ct).ConfigureAwait(false);
        }

        _index.Invalidate();
    }

    private async Task ApplyItemEditsAsync(BaseItem item, string? title, BookOverride o, CancellationToken ct)
    {
        var locked = new HashSet<MetadataField>(item.LockedFields ?? Array.Empty<MetadataField>());
        if (!string.IsNullOrWhiteSpace(title))
        {
            item.Name = title.Trim();
            locked.Add(MetadataField.Name);
        }

        item.Overview = o.Overview;
        locked.Add(MetadataField.Overview);
        item.Genres = o.Genres ?? Array.Empty<string>();
        locked.Add(MetadataField.Genres);
        item.Studios = o.Publisher is null ? Array.Empty<string>() : new[] { o.Publisher };
        locked.Add(MetadataField.Studios);
        item.ProductionYear = o.Year ?? item.ProductionYear;
        if (item is AudioBook ab)
        {
            ab.SeriesName = string.IsNullOrWhiteSpace(o.Series) ? null : o.Series;
        }

        if (o.Asin is null)
        {
            item.ProviderIds?.Remove(Metadata.ProviderKeys.Audible);
        }
        else
        {
            item.SetProviderId(Metadata.ProviderKeys.Audible, o.Asin);
        }

        var people = new List<PersonInfo>();
        if (!string.IsNullOrWhiteSpace(o.Author))
        {
            people.AddRange(SplitNames(o.Author).Select(n => new PersonInfo { Name = n, Type = PersonKind.Author }));
        }

        people.AddRange((o.Narrators ?? Array.Empty<string>()).Select(n => new PersonInfo { Name = n, Type = PersonKind.Narrator }));
        await _library.UpdatePeopleAsync(item, people, ct).ConfigureAwait(false);
        locked.Add(MetadataField.Cast);
        item.LockedFields = locked.ToArray();
        await item.UpdateToRepositoryAsync(ItemUpdateType.MetadataEdit, ct).ConfigureAwait(false);
    }

    /// <summary>Sets an uploaded cover; false (and nothing changed) when the upload was empty.</summary>
    public async Task<bool> SaveCoverAsync(Book book, System.IO.Stream image, string mimeType, CancellationToken ct)
    {
        // Keep a copy so the cover survives a rename of the book's folder (the override stores its full path). The
        // upload is written straight there and Jellyfin reads it from there, so it is never held in memory whole.
        var copy = System.IO.Path.Combine(_overrides.CoverDirectory, Guid.NewGuid().ToString("N") + ExtensionFor(mimeType));
        try
        {
            var output = System.IO.File.Create(copy);
            await using (output.ConfigureAwait(false))
            {
                await image.CopyToAsync(output, ct).ConfigureAwait(false);
            }

            if (new System.IO.FileInfo(copy).Length == 0)
            {
                DeleteCoverCopy(copy);
                return false;
            }

            var input = System.IO.File.OpenRead(copy);
            await using (input.ConfigureAwait(false))
            {
                await _providers.SaveImage(book.Representative, input, mimeType, ImageType.Primary, null, ct).ConfigureAwait(false);
            }

            await book.Representative.UpdateToRepositoryAsync(ItemUpdateType.ImageUpdate, ct).ConfigureAwait(false);
        }
        catch
        {
            DeleteCoverCopy(copy); // a failed or cut-off upload leaves no copy behind
            throw;
        }

        RememberCover(book, copy, null);
        _index.Invalidate();
        return true;
    }

    public async Task SaveCoverFromUrlAsync(Book book, string url, CancellationToken ct)
    {
        await _providers.SaveImage(book.Representative, url, ImageType.Primary, null, ct).ConfigureAwait(false);
        await book.Representative.UpdateToRepositoryAsync(ItemUpdateType.ImageUpdate, ct).ConfigureAwait(false);
        RememberCover(book, null, url);
        _index.Invalidate();
    }

    /// <summary>
    /// After an explicit match, the stored description/genres/people no longer apply (layout fields stay). The kept cover
    /// goes too when the match brought a cover of its own; otherwise it is still the book's cover and stays restorable.
    /// </summary>
    public void ForgetItemEdits(Book book, bool coverReplaced)
    {
        // A cover set on its own (upload or URL) is no item edit, and is replaced all the same.
        if (_overrides.Get(book.Key) is { } o && (o.HasItemEdits || (coverReplaced && (o.CoverFile is not null || o.CoverUrl is not null))))
        {
            o.HasItemEdits = false;
            o.Overview = null;
            o.Genres = null;
            o.Narrators = null;
            o.Publisher = null;
            o.Asin = null;
            if (coverReplaced)
            {
                if (o.CoverFile is not null)
                {
                    DeleteCoverCopy(o.CoverFile); // the match's cover replaced it: the copy would only take up space
                }

                o.CoverFile = null;
                o.CoverUrl = null;
            }

            _overrides.Set(book.Key, o);
        }
    }

    private void RememberCover(Book book, string? file, string? url)
    {
        var o = _overrides.Get(book.Key) ?? new BookOverride();
        if (o.CoverFile is not null && o.CoverFile != file)
        {
            DeleteCoverCopy(o.CoverFile);
        }

        o.CoverFile = file;
        o.CoverUrl = url;
        var first = book.KeyAt(0);
        o.FirstFileSize ??= first?.Size;
        o.FirstFileName ??= first?.Name;
        _overrides.Set(book.Key, o);
    }

    private void DeleteCoverCopy(string path)
    {
        try
        {
            System.IO.File.Delete(path);
        }
        catch (Exception ex) when (ex is System.IO.IOException or UnauthorizedAccessException)
        {
            _logger.LogDebug(ex, "Could not delete the cover copy {Path}", path);
        }
    }

    private static string ExtensionFor(string mime) => mime.ToLowerInvariant() switch
    {
        "image/png" => ".png",
        "image/webp" => ".webp",
        "image/gif" => ".gif",
        _ => ".jpg"
    };

    private static string MimeFor(string path) => System.IO.Path.GetExtension(path).ToLowerInvariant() switch
    {
        ".png" => "image/png",
        ".webp" => "image/webp",
        ".gif" => "image/gif",
        _ => "image/jpeg"
    };

    private static string? Changed(string? value, string original)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return null;
        }

        value = value.Trim();
        return string.Equals(value, original, StringComparison.Ordinal) ? null : value;
    }

    private static IEnumerable<string> SplitNames(string s) =>
        s.Split(new[] { ',', ';', '&' }, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Where(n => n.Length > 0)
            .Distinct(StringComparer.OrdinalIgnoreCase);

    private IReadOnlyList<PersonInfo> SafePeople(BaseItem item)
    {
        try
        {
            return _library.GetPeople(item);
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "No people for {Id}", item.Id);
            return Array.Empty<PersonInfo>();
        }
    }
}
