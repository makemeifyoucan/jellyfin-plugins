using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Playback;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Combine;

/// <summary>
/// Carrying everyone's position, finished state and bookmarks from a book's old files to its new ones (one combined
/// file, or each file converted). They are recorded as places in the book before the files move (combine-pending.json,
/// so a restart in between loses nothing) and applied when the index first holds a book of exactly the new files, each
/// with its length known: a place goes to the new file it falls in, as a book is as long in any format.
/// </summary>
public sealed partial class M4bCombiner
{
    private void RecordMigration(Book book, IReadOnlyList<string> newPaths)
    {
        var m = new PendingMigration { NewPath = newPaths[0], NewPaths = newPaths.ToList(), OldBookId = book.Id, OldFileIds = book.Files.Select(f => f.Id).ToList() };
        foreach (var user in _users.GetUsers())
        {
            var rp = _books.GetResume(book, user);
            if (rp.IsStarted || rp.IsFinished)
            {
                m.Positions.Add(new PendingPosition { UserId = user.Id, BookPositionTicks = rp.BookPositionTicks, Finished = rp.IsFinished, LastActivityUtc = rp.LastActivityUtc ?? DateTime.UtcNow });
            }

            foreach (var b in _store.GetBookmarks(user.Id, book.Id))
            {
                m.Bookmarks.Add(new PendingBookmark { UserId = user.Id, BookPositionTicks = book.StartOf(b.FileIndex) + b.PositionTicks, Note = b.Note, CreatedUtc = b.CreatedUtc, Id = b.Id });
            }
        }

        lock (_pendingLock)
        {
            _pending.RemoveAll(p => p.Paths.Any(newPaths.Contains));
            _pending.Add(m);
            SavePending();
        }
    }

    private void OnRebuilt(object? sender, EventArgs e) => _ = ApplyPendingAsync(_index.GetBooks());

    /// <summary>Moves progress and bookmarks to new files that are now in the library.</summary>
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
        foreach (var b in books)
        {
            foreach (var f in b.Files.Where(f => !string.IsNullOrEmpty(f.Path)))
            {
                byPath.TryAdd(f.Path, b);
            }
        }

        var applied = 0;
        foreach (var m in todo)
        {
            var paths = m.Paths;
            if (byPath.TryGetValue(paths[0], out var book) && book.Files.Count == paths.Count
                && paths.All(p => byPath.TryGetValue(p, out var other) && other == book) && book.Files.All(f => (f.RunTimeTicks ?? 0) > 0))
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

        // A file kept as it was (already in the format) is in both lists: its entries stay, and the place set here is
        // the latest, so the book resumes there.
        var kept = book.Files.Select(f => f.Id).ToHashSet();
        var gone = m.OldFileIds.Where(id => !kept.Contains(id)).ToList();
        foreach (var p in m.Positions)
        {
            var (index, pos) = p.Finished ? (book.Files.Count - 1, book.Files[^1].RunTimeTicks ?? 0) : Locate(book, p.BookPositionTicks);
            var file = book.Files[index];
            _store.Set(p.UserId, file.Id, pos, p.Finished, book.KeyAt(index));
            _store.Remove(p.UserId, gone);
            WatchSync.Push(_users, _userData, _logger, p.UserId, file, new TrackedPosition { P = p.Finished ? 0 : pos, F = p.Finished, T = p.LastActivityUtc });
        }

        foreach (var g in m.Bookmarks.GroupBy(b => b.UserId))
        {
            _store.MoveBookmarks(g.Key, m.OldBookId, book.Id, g.Select(b =>
            {
                var (index, pos) = Locate(book, b.BookPositionTicks);
                var moved = new Bookmark { Id = b.Id, FileIndex = index, PositionTicks = pos, Note = b.Note, CreatedUtc = b.CreatedUtc };
                moved.Follow(book.KeyAt(index));
                return moved;
            }));
        }

        var key = book.KeyAt(0);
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
        _logger.LogInformation("DogEar: moved progress and bookmarks of '{Title}' to its new files", book.Title);
    }

    // The file a place in the book falls in, and where in it.
    private static (int Index, long Position) Locate(Book book, long bookTicks)
    {
        long start = 0;
        for (var i = 0; i < book.Files.Count; i++)
        {
            var length = book.Files[i].RunTimeTicks ?? 0;
            if (bookTicks < start + length || i == book.Files.Count - 1)
            {
                return (i, Math.Clamp(bookTicks - start, 0, length));
            }

            start += length;
        }

        return (0, 0);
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

    // A change that failed after recording its migration: there will be no new files to move anything to.
    private void ForgetMigration(IReadOnlyList<string> newPaths)
    {
        lock (_pendingLock)
        {
            if (_pending.RemoveAll(p => p.Paths.SequenceEqual(newPaths)) > 0)
            {
                SavePending();
            }
        }
    }

    public sealed class PendingMigration
    {
        /// <summary>Gets or sets the first of the new files (the only one, in entries written before there could be several).</summary>
        public string NewPath { get; set; } = string.Empty;

        /// <summary>Gets or sets the book's files once changed, in its order.</summary>
        public List<string> NewPaths { get; set; } = new();

        [JsonIgnore]
        public IReadOnlyList<string> Paths => NewPaths.Count > 0 ? NewPaths : new[] { NewPath };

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
