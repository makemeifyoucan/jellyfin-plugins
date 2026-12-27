using System;
using System.Collections.Generic;
using System.Linq;
using Jellyfin.Plugin.DogEar.Configuration;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Keeps the settings on the libraries they mean. Jellyfin makes a library's id from its name
/// (Emby.Server.Implementations/Library/LibraryManager.cs v12.4 lines 792-820: a hash of the path root/default/name),
/// so one renamed, or removed and added again under another name, has a new id
/// (Jellyfin.Api/Controllers/LibraryStructureController.cs v12.4 lines 184-188), and settings that hold ids alone
/// lose it. The settings record every Books library's folders (<see cref="PluginConfiguration.KnownLibraries"/>): a
/// library that is gone and one not seen before with the same folders are one library.
/// </summary>
public static class LibraryFollow
{
    /// <summary>
    /// Brings the settings in line with the Books libraries Jellyfin has now:
    /// the picked libraries (<see cref="PluginConfiguration.LibraryIds"/>) and Recently Added's record
    /// (<see cref="PluginConfiguration.ExcludedForUsers"/>) follow a library to its new id, and the libraries seen are
    /// recorded for the next time. Only the settings are changed.
    /// </summary>
    /// <param name="config">The settings.</param>
    /// <param name="now">Every Books library Jellyfin has.</param>
    /// <returns>Whether the settings changed.</returns>
    public static bool Follow(PluginConfiguration config, IReadOnlyList<KnownLibrary> now)
    {
        var known = (config.KnownLibraries ?? Array.Empty<KnownLibrary>()).Where(k => k is not null).ToList();
        var picked = config.LibraryIds ?? Array.Empty<Guid>();
        var record = config.ExcludedForUsers ?? Array.Empty<UserExclusions>();
        var there = now.Select(n => n.Id).ToHashSet();
        var moved = Moved(known, now, there);

        // A pick by an id from before a rename already followed (a settings page read before it, saved after): the
        // library's id now. An id Jellyfin has now names that library, whatever was under it before.
        var later = new Dictionary<Guid, Guid>(moved);
        foreach (var k in known.Where(k => there.Contains(k.Id)))
        {
            foreach (var earlier in Ids(k.EarlierIds).Where(id => !there.Contains(id)))
            {
                later.TryAdd(earlier, k.Id);
            }
        }

        var changed = false;
        var nextPicked = picked.Select(id => there.Contains(id) ? id : later.GetValueOrDefault(id, id)).Distinct().ToArray();
        if (!nextPicked.SequenceEqual(picked))
        {
            config.LibraryIds = nextPicked;
            changed = true;
        }

        // The new id beside the old one. At a rename Jellyfin moves each user's own list to the new id
        // (LibraryStructureController.cs v12.4 lines 206-211, its PR 18236); for a library added again it doesn't. With
        // both on record, Recently Added's pass drops the old one, taking it out of a list that still has it, and
        // keeps the new one as the plugin's own.
        if (record.Any(r => Ids(r.LibraryIds).Any(moved.ContainsKey)))
        {
            config.ExcludedForUsers = record
                .Select(r => new UserExclusions { UserId = r.UserId, LibraryIds = Ids(r.LibraryIds).Concat(Ids(r.LibraryIds).Where(moved.ContainsKey).Select(id => moved[id])).Distinct().ToArray() })
                .ToArray();
            changed = true;
        }

        var next = Seen(known, now, there, moved, nextPicked, record);
        if (!Same(next, config.KnownLibraries ?? Array.Empty<KnownLibrary>()))
        {
            config.KnownLibraries = next;
            changed = true;
        }

        return changed;
    }

    // The libraries on record that are gone, each with the id Jellyfin has it under now: the one library not seen before
    // that has the same folders. Several such libraries, or one that several gone ones could be: nothing is known, and
    // nothing moves (as Jellyfin's PR 18814 leaves an ambiguous match). A library with no folders is never matched.
    private static Dictionary<Guid, Guid> Moved(List<KnownLibrary> known, IReadOnlyList<KnownLibrary> now, HashSet<Guid> there)
    {
        var seen = known.Select(k => k.Id).ToHashSet();
        var unseen = now.Where(n => !seen.Contains(n.Id)).ToList();
        return known
            .Where(k => !there.Contains(k.Id))
            .Select(gone => (Gone: gone.Id, Same: unseen.Where(n => SameFolders(n.Folders, gone.Folders)).ToList()))
            .Where(m => m.Same.Count == 1)
            .GroupBy(m => m.Same[0].Id)
            .Where(g => g.Count() == 1)
            .ToDictionary(g => g.Single().Gone, g => g.Key);
    }

    // The record for the next time: every library there is, with the ids it had before, then the gone ones still meant.
    // A gone library stays while it is picked, or, with every Books library picked (none named), while the plugin's
    // exclusion of it is on record: a library removed and added again has a time between the two, and one forgotten
    // then couldn't be followed. An unpicked one is dropped, and with it what Recently Added's pass keeps for it.
    private static KnownLibrary[] Seen(List<KnownLibrary> known, IReadOnlyList<KnownLibrary> now, HashSet<Guid> there, Dictionary<Guid, Guid> moved, Guid[] picked, UserExclusions[] record)
    {
        var before = known.GroupBy(k => k.Id).ToDictionary(g => g.Key, g => g.First());
        var next = now.Select(n => new KnownLibrary
        {
            Id = n.Id,
            Name = n.Name ?? string.Empty,
            Folders = n.Folders ?? Array.Empty<string>(),
            EarlierIds = (before.TryGetValue(n.Id, out var same) ? Ids(same.EarlierIds) : Array.Empty<Guid>())
                .Concat(moved.Where(m => m.Value == n.Id).SelectMany(m => Ids(before[m.Key].EarlierIds).Prepend(m.Key)))
                .Where(id => !there.Contains(id))
                .Distinct()
                .OrderBy(id => id)
                .ToArray()
        });
        var gone = before.Values
            .Where(k => !there.Contains(k.Id) && !moved.ContainsKey(k.Id)
                && (picked.Contains(k.Id) || (picked.Length == 0 && record.Any(r => Ids(r.LibraryIds).Contains(k.Id)))))
            .Select(k => new KnownLibrary { Id = k.Id, Name = k.Name ?? string.Empty, Folders = k.Folders ?? Array.Empty<string>(), EarlierIds = Ids(k.EarlierIds), Gone = true });
        return next.Concat(gone).OrderBy(k => k.Id).ToArray();
    }

    private static bool SameFolders(string[]? a, string[]? b) =>
        a is { Length: > 0 } && b is { Length: > 0 } && a.ToHashSet(StringComparer.Ordinal).SetEquals(b);

    private static bool Same(KnownLibrary[] a, KnownLibrary[] b) =>
        a.Length == b.Length && a.Zip(b).All(p => p.Second is not null && p.First.Id == p.Second.Id && p.First.Gone == p.Second.Gone
            && string.Equals(p.First.Name, p.Second.Name, StringComparison.Ordinal)
            && p.First.Folders.SequenceEqual(p.Second.Folders ?? Array.Empty<string>(), StringComparer.Ordinal)
            && p.First.EarlierIds.SequenceEqual(Ids(p.Second.EarlierIds)));

    // A settings file changed by hand can leave a list out.
    private static Guid[] Ids(Guid[]? ids) => ids ?? Array.Empty<Guid>();
}
