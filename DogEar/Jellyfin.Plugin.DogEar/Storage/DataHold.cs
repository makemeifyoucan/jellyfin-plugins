using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;

namespace Jellyfin.Plugin.DogEar.Storage;

/// <summary>
/// What DogEar holds while one of its data files is unread (<see cref="JsonFile.Unread"/>), or its settings can't be read
/// for now (R4). Everything that acts outside DogEar's own files waits, except playback: book edits, chapters, covers and
/// metadata applied, Mark played and unplayed and Set position by hand, combines and converts, and Delete originals answer
/// 503 before anything is written; the metadata scan, the daily new-in-series check, Recently Added's pass, the pending
/// migrations, RenameTracker's moves and new books' processing are skipped and run when the hold ends; DogEar's metadata
/// provider answers nothing. Settings that are broken (no readable copy) hold only the work that looks things up on them
/// (<see cref="LookupsHeld"/>: gap 1), since they can stay broken until an admin saves.
/// </summary>
/// <remarks>
/// The hold is worked out from the files' answers, never kept: each <see cref="JsonFile"/> joins the registry as it is
/// built and leaves it when disposed, and the hold asks each one. A change of answer is made under the registry's lock,
/// taken innermost (after a store's and a file's own), so whether it ended the hold is decided once, from the answers
/// before and after, however many files read at once. Only a read ends the hold: a file disposed while unread (shutdown,
/// a test) runs no hold's end. Each hold's end runs on a task of its own, one after another: first what waits on it
/// (<see cref="Waiting"/>: the cleanup after a stopped change), then the index rebuilt (<see cref="Ending"/>), then the
/// rest (<see cref="Ended"/>: Recently Added's pass, new books' processing).
/// </remarks>
public static class DataHold
{
    /// <summary>What a request held answers (503).</summary>
    public const string Message = "DogEar can't read its saved data just now; try again in a minute";

    /// <summary>What a metadata lookup answers while the settings can't be read (503).</summary>
    public const string SettingsMessage = "DogEar can't read its settings, so it looks nothing up: an admin can save them again on DogEar's settings page";

    private static readonly object Lock = new();
    private static readonly List<JsonFile> Files = new();
    private static readonly SemaphoreSlim Ends = new(1, 1);

    /// <summary>Raised first at the hold's end: what waits for every file to read (the cleanup after a stopped change).</summary>
    public static event Action? Waiting;

    /// <summary>Raised second at the hold's end: the index read again, so the edits read show and Rebuilt runs.</summary>
    public static event Action? Ending;

    /// <summary>Raised last at the hold's end: the skipped work that doesn't run on a schedule of its own.</summary>
    public static event Action? Ended;

    /// <summary>
    /// Gets a value indicating whether DogEar holds what acts outside its own files: a data file is unread, or the
    /// settings can't be read for now.
    /// </summary>
    public static bool Held
    {
        get
        {
            lock (Lock)
            {
                return HeldNow();
            }
        }
    }

    /// <summary>
    /// Gets a value indicating whether the work that looks things up on the settings is held: while <see cref="Held"/>,
    /// and while the settings are unread for any reason (broken, too).
    /// </summary>
    public static bool LookupsHeld => Held || Plugin.Instance?.SettingsUnread == true;

    /// <summary>The files unread now, for the settings page and the log.</summary>
    public static IReadOnlyList<string> UnreadFiles()
    {
        lock (Lock)
        {
            return Files.Where(f => f.Unread).Select(f => f.Path).Distinct(StringComparer.Ordinal).ToList();
        }
    }

    /// <summary>
    /// Runs <paramref name="wait"/> under the registry's lock when <paramref name="held"/> is true then, and says whether it
    /// did: no file can read, and the hold end, between the check and what <paramref name="wait"/> does (subscribe to
    /// <see cref="Waiting"/>, say).
    /// </summary>
    public static bool IfHeld(Func<bool> held, Action wait)
    {
        lock (Lock)
        {
            if (!held())
            {
                return false;
            }

            wait();
            return true;
        }
    }

    internal static void Join(JsonFile file)
    {
        lock (Lock)
        {
            Files.Add(file);
        }
    }

    internal static void Leave(JsonFile file)
    {
        lock (Lock)
        {
            Files.Remove(file);
        }
    }

    /// <summary>
    /// Makes a change of answer (a file's, or the settings') under the registry's lock, and starts the hold's end when it
    /// ended the hold. Called under the changer's own locks: the registry's is innermost.
    /// </summary>
    internal static void Change(Action change)
    {
        bool ended;
        lock (Lock)
        {
            var before = HeldNow();
            change();
            ended = before && !HeldNow();
        }

        if (ended)
        {
            _ = Task.Run(EndAsync);
        }
    }

    // Each answer is a volatile field: read without any other lock. The settings' answer is made under this lock too
    // (Plugin.SettingsHeld), so a change in it can end the hold as a file's read does.
    private static bool HeldNow() => Files.Any(f => f.Unread) || Plugin.Instance?.SettingsHeld == true;

    private static async Task EndAsync()
    {
        await Ends.WaitAsync().ConfigureAwait(false);
        try
        {
            Raise(Waiting);
            Raise(Ending);
            Raise(Ended);
        }
        finally
        {
            Ends.Release();
        }
    }

    // Each handler on its own: one that throws (each logs its own) doesn't keep the others from running.
    private static void Raise(Action? handlers)
    {
        foreach (var handler in handlers?.GetInvocationList().Cast<Action>() ?? Enumerable.Empty<Action>())
        {
            try
            {
                handler();
            }
            catch (Exception)
            {
                // logged by the handler
            }
        }
    }
}
