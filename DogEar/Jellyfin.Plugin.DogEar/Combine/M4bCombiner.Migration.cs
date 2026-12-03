using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Playback;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Combine;

/// <summary>
/// Carrying everyone's position, finished state and bookmarks from a combined book's old files to the new one. They
/// are recorded before the files move (combine-pending.json, so a restart in between loses nothing) and applied when
/// the index first holds the new file with its length known.
/// </summary>
public sealed partial class M4bCombiner
{
    private void RecordMigration(Book book, string newPath, IReadOnlyList<ProbeInfo> probes)
    {
        var m = new PendingMigration { NewPath = newPath, OldBookId = book.Id, OldFileIds = book.Files.Select(f => f.Id).ToList() };
        long Start(int fileIndex) => book.Files.Take(fileIndex).Sum(f => f.RunTimeTicks ?? 0);
        foreach (var user in _users.GetUsers())
        {
            var rp = _books.GetResume(book, user);
            if (rp.IsStarted || rp.IsFinished)
            {
                m.Positions.Add(new PendingPosition { UserId = user.Id, BookPositionTicks = rp.BookPositionTicks, Finished = rp.IsFinished, LastActivityUtc = rp.LastActivityUtc ?? DateTime.UtcNow });
            }

            foreach (var b in _store.GetBookmarks(user.Id, book.Id))
            {
                m.Bookmarks.Add(new PendingBookmark { UserId = user.Id, BookPositionTicks = Start(b.FileIndex) + b.PositionTicks, Note = b.Note, CreatedUtc = b.CreatedUtc, Id = b.Id });
            }
        }

        lock (_pendingLock)
        {
            _pending.RemoveAll(p => p.NewPath == newPath);
            _pending.Add(m);
            SavePending();
        }
    }

    private void OnRebuilt(object? sender, EventArgs e) => _ = ApplyPendingAsync(_index.GetBooks());

    /// <summary>Moves progress and bookmarks to combined files that are now in the library.</summary>
    public async Task<int> ApplyPendingAsync(IEnumerable<Book> books)
    {
        List<PendingMigration> todo;
        lock (_pendingLock)
        {
            _pending.RemoveAll(p => DateTime.UtcNow - p.CreatedUtc > TimeSpan.FromDays(30));
            todo = _pending.ToList();
        }

        if (todo.Count == 0)
        {
            return 0;
        }

        var byPath = new Dictionary<string, Book>(StringComparer.Ordinal);
        foreach (var b in books.Where(b => b.Files.Count == 1 && !string.IsNullOrEmpty(b.Files[0].Path)))
        {
            byPath.TryAdd(b.Files[0].Path, b);
        }

        var applied = 0;
        foreach (var m in todo)
        {
            if (byPath.TryGetValue(m.NewPath, out var book) && (book.Files[0].RunTimeTicks ?? 0) > 0)
            {
                await ApplyAsync(m, book).ConfigureAwait(false);
                applied++;
            }
        }

        return applied;
    }

    private async Task ApplyAsync(PendingMigration m, Book book)
    {
        lock (_pendingLock)
        {
            if (!_pending.Remove(m))
            {
                return; // already applied by an earlier rebuild
            }

            SavePending();
        }

        var file = book.Files[0];
        var key = book.KeyAt(0);
        foreach (var p in m.Positions)
        {
            var pos = Math.Clamp(p.BookPositionTicks, 0, file.RunTimeTicks ?? long.MaxValue);
            _store.Set(p.UserId, file.Id, p.Finished ? file.RunTimeTicks ?? pos : pos, p.Finished, key);
            _store.Remove(p.UserId, m.OldFileIds);
            WatchSync.Push(_users, _userData, _logger, p.UserId, file, new TrackedPosition { P = p.Finished ? 0 : pos, F = p.Finished, T = p.LastActivityUtc });
        }

        foreach (var g in m.Bookmarks.GroupBy(b => b.UserId))
        {
            _store.MoveBookmarks(g.Key, m.OldBookId, book.Id, g.Select(b => new Bookmark
            {
                Id = b.Id,
                FileIndex = 0,
                PositionTicks = b.BookPositionTicks,
                Note = b.Note,
                CreatedUtc = b.CreatedUtc,
                S = key?.Size,
                N = key?.Name
            }));
        }

        _store.MoveSettings(null, m.OldBookId, book.Id, key); // everyone's speed and voice boost for the book
        _books.Listening.MoveBook(m.OldBookId, book.Id, key); // and everyone's listening history

        if (_overrides.Get(book.Key) is { } o)
        {
            try
            {
                await _books.ReapplyAsync(book, o, CancellationToken.None).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "Could not re-apply edits to {Title}", book.Title);
            }
        }

        _store.Flush();
        _logger.LogInformation("DogEar: moved progress and bookmarks of '{Title}' to the combined file", book.Title);
    }

    // Called under _pendingLock.
    private void SavePending()
    {
        if (_pending.Count == 0)
        {
            _pendingFile.Delete();
        }
        else
        {
            _pendingFile.Write(JsonSerializer.Serialize(_pending));
        }
    }

    // A combine that failed after recording its migration: there will be no new file to move anything to.
    private void ForgetMigration(string newPath)
    {
        lock (_pendingLock)
        {
            if (_pending.RemoveAll(p => p.NewPath == newPath) > 0)
            {
                SavePending();
            }
        }
    }

    public sealed class PendingMigration
    {
        public string NewPath { get; set; } = string.Empty;

        public Guid OldBookId { get; set; }

        public List<Guid> OldFileIds { get; set; } = new();

        public DateTime CreatedUtc { get; set; } = DateTime.UtcNow;

        public List<PendingPosition> Positions { get; set; } = new();

        public List<PendingBookmark> Bookmarks { get; set; } = new();
    }

    public sealed class PendingPosition
    {
        public Guid UserId { get; set; }

        public long BookPositionTicks { get; set; }

        public bool Finished { get; set; }

        public DateTime LastActivityUtc { get; set; }
    }

    public sealed class PendingBookmark
    {
        public Guid UserId { get; set; }

        public string Id { get; set; } = string.Empty;

        public long BookPositionTicks { get; set; }

        public string Note { get; set; } = string.Empty;

        public DateTime CreatedUtc { get; set; }
    }
}
