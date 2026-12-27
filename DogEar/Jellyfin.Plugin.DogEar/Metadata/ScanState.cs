using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Serialization;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Remembers work that found nothing, so scans don't repeat it: books no source could match (retried after
/// <see cref="RetryAfter"/>, or at once when their title or author, or the settings they are searched with, change) and files already checked for chapter
/// side-cars (checked again when the file, its folder or its side-car changes). Also the one-file books whose search
/// failed, which are to be searched for again, and those no source could match, once the settings change. Without this every library scan
/// would search the web again for every unmatched book. Kept in plugins/configurations/Audiobooks/scan-state.json.
/// </summary>
public sealed class ScanState : IDisposable
{
    public static TimeSpan RetryAfter { get; set; } = TimeSpan.FromDays(7);

    /// <summary>The part of a chapter stamp (its parts are separated by ':') that can't be told now.</summary>
    public const string Unknown = "?";

    // The parts of a chapter stamp (BookProcessor.ChapterStamp) before the times of its side-cars, one each.
    private const int StampParts = 6;

    private readonly object _lock = new();
    private readonly Storage.BatchedSave _save;
    private Data _data;

    public ScanState(IApplicationPaths paths, ILogger<ScanState> logger)
    {
        var file = new Storage.JsonFile(paths, "scan-state.json", logger);
        _data = Normalized(file.Read<Data>());
        _save = new Storage.BatchedSave(file, _lock, () => JsonSerializer.Serialize(_data), TimeSpan.FromSeconds(30), logger);
        _save.ReadAgainWith<Data>(read => _data = Normalized(read));
    }

    /// <summary>True when this exact book (key, title and author, with the settings) was tried without result within the retry period.</summary>
    public bool TriedRecently(string bookKey)
    {
        lock (_lock)
        {
            return _data.Tried.TryGetValue(bookKey, out var when) && DateTime.UtcNow - when < RetryAfter;
        }
    }

    public void MarkTried(string bookKey, bool complete)
    {
        lock (_lock)
        {
            if (complete)
            {
                if (_data.Tried.Remove(bookKey))
                {
                    MarkDirty();
                }
            }
            else
            {
                _data.Tried[bookKey] = DateTime.UtcNow;
                MarkDirty();
            }
        }
    }

    /// <summary>
    /// Whether a one-file book (by its key) is to be searched for again: its last search failed, or found nothing with
    /// other settings (<see cref="BookMetadataService.SearchSettings"/>) than these and it has no match since
    /// (<paramref name="matched"/>), from Identify, say. Jellyfin marks such a book refreshed
    /// (MetadataService.cs v12.4 line 223) and doesn't ask for it again by itself, so <see cref="BookProcessor"/> does.
    /// A renamed book is searched for anew by Jellyfin, under its new key, so its note isn't moved.
    /// </summary>
    public bool SearchAgain(string bookKey, string settings, bool matched)
    {
        lock (_lock)
        {
            return _data.Searches.TryGetValue(bookKey, out var last) && (last.Settings is null || (!matched && last.Settings != settings));
        }
    }

    /// <summary>The book's last search found no description because a source couldn't be asked.</summary>
    public void MarkSearchFailed(string bookKey) => NoteSearch(bookKey, null);

    /// <summary>The book's last search, with these settings, found nothing: every source answered.</summary>
    public void MarkUnmatched(string bookKey, string settings) => NoteSearch(bookKey, settings);

    private void NoteSearch(string bookKey, string? settings)
    {
        lock (_lock)
        {
            _data.Searches[bookKey] = new Search(settings, DateTime.UtcNow);
            MarkDirty();
        }
    }

    public void ClearSearch(string bookKey)
    {
        lock (_lock)
        {
            if (_data.Searches.Remove(bookKey))
            {
                MarkDirty();
            }
        }
    }

    /// <summary>
    /// True when the file was already checked for chapters in this state: every part of <paramref name="stamp"/> that is
    /// known is as it was then. An <see cref="Unknown"/> part says nothing, also where the stamp kept has no such part (one
    /// from 0.10.0.0 or earlier says nothing of side-cars).
    /// </summary>
    public bool ChaptersChecked(Guid fileId, string stamp)
    {
        lock (_lock)
        {
            return _data.Chapters.TryGetValue(fileId, out var s) && (s == stamp || SameWhereKnown(s, stamp));
        }
    }

    private static bool SameWhereKnown(string checkedStamp, string stamp)
    {
        var (then, now) = (checkedStamp.Split(':'), stamp.Split(':'));
        return then.Length <= now.Length && now.Select((part, i) => part == Unknown || (i < then.Length && part == then[i])).All(same => same);
    }

    public void MarkChaptersChecked(Guid fileId, string stamp)
    {
        lock (_lock)
        {
            if (!_data.Chapters.TryGetValue(fileId, out var s) || s != stamp)
            {
                _data.Chapters[fileId] = stamp;
                MarkDirty();
            }
        }
    }

    /// <summary>
    /// Whether the chapters Jellyfin has for the file are the ones DogEar imported into it last (from a side-car or
    /// Audible), not the file's own: a corrected side-car may replace them.
    /// </summary>
    public bool ChaptersImported(Guid fileId, IReadOnlyList<ChapterInfo> stored)
    {
        lock (_lock)
        {
            return _data.Imported.TryGetValue(fileId, out var s) && s == Signature(stored);
        }
    }

    public void MarkChaptersImported(Guid fileId, IReadOnlyList<ChapterInfo> saved)
    {
        lock (_lock)
        {
            _data.Imported[fileId] = Signature(saved);
            MarkDirty();
        }
    }

    /// <summary>
    /// Whether the chapters Jellyfin has for the file are those that equalled its side-car when a version before 0.10.0.0
    /// may have imported them: DogEar's import or the file's own, nobody can tell.
    /// </summary>
    public bool ChaptersLikeSidecar(Guid fileId, IReadOnlyList<ChapterInfo> stored)
    {
        lock (_lock)
        {
            return _data.LikeSidecar.TryGetValue(fileId, out var s) && s == Signature(stored);
        }
    }

    public void MarkChaptersLikeSidecar(Guid fileId, IReadOnlyList<ChapterInfo> stored)
    {
        lock (_lock)
        {
            _data.LikeSidecar[fileId] = Signature(stored);
            MarkDirty();
        }
    }

    public static bool SameChapters(IReadOnlyList<ChapterInfo> a, IReadOnlyList<ChapterInfo> b) => Signature(a) == Signature(b);

    private static string Signature(IReadOnlyList<ChapterInfo> chapters) =>
        string.Join('\n', chapters.Select(c => c.StartPositionTicks.ToString(CultureInfo.InvariantCulture) + " " + c.Name));

    /// <summary>
    /// Forgets books and files that are no longer in the library, and tries past <see cref="RetryAfter"/> (of a title or
    /// settings since changed), so the file doesn't grow forever. Run after a full pass over the library. A search that
    /// failed or found nothing since <paramref name="listedAt"/>, when these books were listed, may be a newer book's, and
    /// is kept.
    /// </summary>
    public int Prune(ICollection<string> bookKeys, ICollection<Guid> fileIds, DateTime listedAt)
    {
        lock (_lock)
        {
            var removed = RemoveWhere(_data.Tried, t => DateTime.UtcNow - t.Value >= RetryAfter || !OfBook(t.Key, bookKeys))
                + RemoveWhere(_data.Searches, s => s.Value.At < listedAt && !bookKeys.Contains(s.Key))
                + new[] { _data.Chapters, _data.Imported, _data.LikeSidecar }.Sum(byFile => RemoveWhere(byFile, f => !fileIds.Contains(f.Key)));
            if (removed > 0)
            {
                MarkDirty();
            }

            return removed;
        }
    }

    private static int RemoveWhere<TKey, TValue>(Dictionary<TKey, TValue> from, Func<KeyValuePair<TKey, TValue>, bool> gone)
        where TKey : notnull => from.Where(gone).ToList().Count(entry => from.Remove(entry.Key));

    // An attempt is "<book key>|<title>|<author>|<settings>" (BookProcessor), and a folder name can hold '|' itself: any '|' may end
    // the book key.
    private static bool OfBook(string attempt, ICollection<string> bookKeys)
    {
        for (var i = attempt.IndexOf('|', StringComparison.Ordinal); i >= 0; i = attempt.IndexOf('|', i + 1))
        {
            if (bookKeys.Contains(attempt[..i]))
            {
                return true;
            }
        }

        return false;
    }

    public void Flush() => _save.Flush();

    public void Dispose() => _save.Dispose();

    private void MarkDirty() => _save.MarkDirty();

    // The file's data, with its lists as the store uses them (older files may lack one).
    private static Data Normalized(Data? read)
    {
        var data = read ?? new Data();
        data.Tried = new Dictionary<string, DateTime>(data.Tried ?? new(), StringComparer.Ordinal);
        data.Chapters ??= new();
        data.Imported ??= new();
        data.LikeSidecar ??= new();
        data.Searches ??= new();
        foreach (var (book, at) in data.SearchFailed ?? new())
        {
            data.Searches.TryAdd(book, new Search(null, at));
        }

        data.SearchFailed = null;

        // 0.11.0.0 and earlier read every side-car as UTF-8, and imported a letter of an older encoding as U+FFFD: those files
        // are looked at again (SidecarText reads them now), as if the side-car were changed: not while it can't be read. Here,
        // once for each start: one that stays so isn't read at every scan.
        foreach (var file in data.Imported.Concat(data.LikeSidecar).Where(f => f.Value.Contains('\uFFFD', StringComparison.Ordinal)))
        {
            if (data.Chapters.TryGetValue(file.Key, out var stamp))
            {
                data.Chapters[file.Key] = string.Join(':', stamp.Split(':').Select((part, i) => i < StampParts ? part : "misread"));
            }
        }

        return data;
    }

    private sealed class Data
    {
        public Dictionary<string, DateTime> Tried { get; set; } = new(StringComparer.Ordinal);

        public Dictionary<Guid, string> Chapters { get; set; } = new();

        // The chapters DogEar last saved into Jellyfin for a file, as starts and names (ChaptersImported).
        public Dictionary<Guid, string> Imported { get; set; } = new();

        // The chapters likely imported before Imported was kept, in the same form (ChaptersLikeSidecar).
        public Dictionary<Guid, string> LikeSidecar { get; set; } = new();

        // The last search for a one-file book that is to be repeated, now or with other settings, by its key (SearchAgain).
        public Dictionary<string, Search> Searches { get; set; } = new();

        // Those that failed, and when, as 0.11.0.0 and earlier kept them: read into Searches.
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public Dictionary<string, DateTime>? SearchFailed { get; set; }
    }

    // Settings: those it found nothing with; null: it failed.
    private sealed record Search(string? Settings, DateTime At);
}
