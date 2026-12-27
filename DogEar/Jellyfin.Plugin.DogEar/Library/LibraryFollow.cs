using System;
using System.Collections.Generic;
using System.Linq;
using System.Xml;
using Jellyfin.Plugin.DogEar.Configuration;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Keeps the settings on the libraries they mean. Jellyfin makes a library's id from its name
/// (Emby.Server.Implementations/Library/LibraryManager.cs v12.4 lines 792-820: a hash of the path root/default/name),
/// so one renamed, or removed and added again under another name, has a new id
/// (Jellyfin.Api/Controllers/LibraryStructureController.cs v12.4 lines 184-188), and settings that hold ids alone
/// lose it. The settings record every Books library's folders (<see cref="PluginConfiguration.KnownLibraries"/>).
/// At each look, a library on record is one of four things, the first that holds:
/// <list type="number">
/// <item>there: Jellyfin has a Books library under its id. Recorded as it is now.</item>
/// <item>moved: exactly one Books library not on record, or on it from before it had folders, has its folders, and no
/// other library on record that isn't there could be that one. The picks and Recently Added's record follow it to
/// that id.</item>
/// <item>gone: kept on record, marked, while the settings still mean it and Jellyfin has no library of another kind
/// under its id.</item>
/// <item>forgotten.</item>
/// </list>
/// </summary>
public static class LibraryFollow
{
    /// <summary>
    /// Brings the settings in line with the libraries Jellyfin has now: the picked libraries
    /// (<see cref="PluginConfiguration.LibraryIds"/>), Recently Added's record
    /// (<see cref="PluginConfiguration.ExcludedForUsers"/>) and the libraries on record. Only the settings are changed.
    /// </summary>
    /// <param name="config">The settings.</param>
    /// <param name="now">Every Books library Jellyfin has.</param>
    /// <param name="others">The ids of Jellyfin's libraries of every other kind.</param>
    /// <returns>Whether the settings changed.</returns>
    public static bool Follow(PluginConfiguration config, IReadOnlyList<KnownLibrary> now, IReadOnlySet<Guid> others)
    {
        // A settings file changed by hand can leave a list out, or name a library twice.
        var known = (config.KnownLibraries ?? Array.Empty<KnownLibrary>()).Where(k => k is not null).DistinctBy(k => k.Id)
            .Select(k => new KnownLibrary { Id = k.Id, Name = k.Name ?? string.Empty, Folders = k.Folders ?? Array.Empty<string>(), Gone = k.Gone })
            .ToList();
        var picked = config.LibraryIds ?? Array.Empty<Guid>();
        var record = (config.ExcludedForUsers ?? Array.Empty<UserExclusions>())
            .Select(r => new UserExclusions { UserId = r.UserId, LibraryIds = r.LibraryIds ?? Array.Empty<Guid>() })
            .ToArray();
        var there = now.Select(n => n.Id).ToHashSet();
        var moved = Moved(known, now, there);

        var changed = false;
        if (moved.Count > 0)
        {
            picked = picked.Select(id => moved.GetValueOrDefault(id, id)).Distinct().ToArray();

            // The new id beside the old one. At a rename Jellyfin moves each user's own list to the new id
            // (LibraryStructureController.cs v12.4 lines 206-211, its PR 18236); for a library added again it doesn't.
            // With both on record, Recently Added's pass drops the old one, taking it out of a list that still has
            // it, and keeps the new one as the plugin's own.
            foreach (var r in record)
            {
                r.LibraryIds = r.LibraryIds.Concat(r.LibraryIds.Where(moved.ContainsKey).Select(id => moved[id])).Distinct().ToArray();
            }

            // Set also when no pick and no entry named a moved library: they then say what they said.
            config.LibraryIds = picked;
            config.ExcludedForUsers = record;
            changed = true;
        }

        var next = now.Select(Recorded).Concat(known.Where(StillGone).Select(k => new KnownLibrary { Id = k.Id, Name = k.Name, Folders = k.Folders, Gone = true }))
            .OrderBy(k => k.Id)
            .ToArray();
        if (!Same(next, known) || known.Count != (config.KnownLibraries?.Length ?? -1))
        {
            config.KnownLibraries = next;
            changed = true;
        }

        return changed;

        // A library that isn't there and didn't move stays on record while it is picked, or, with every Books library
        // picked (none named), while the plugin's exclusion of it is on record: a library removed and added again has
        // a time between the two, and one forgotten then couldn't be followed. An unpicked one is forgotten, and with
        // it what Recently Added's pass keeps for it. So is one whose id Jellyfin has under a library of another kind
        // (made under its name: the id comes from the name): that library isn't the plugin's to leave out of Recently
        // Added.
        bool StillGone(KnownLibrary k) =>
            !there.Contains(k.Id) && !moved.ContainsKey(k.Id) && !others.Contains(k.Id)
            && (picked.Contains(k.Id) || (picked.Length == 0 && record.Any(r => r.LibraryIds.Contains(k.Id))));
    }

    // A library there is, as it goes on record. One whose name or folder the settings file can't hold goes by its id
    // alone: on record, so never taken for another one, and with no folders to follow it by.
    private static KnownLibrary Recorded(KnownLibrary n)
    {
        var name = n.Name ?? string.Empty;
        var folders = n.Folders ?? Array.Empty<string>();
        return Storable(name) && folders.All(Storable) ? new KnownLibrary { Id = n.Id, Name = name, Folders = folders } : new KnownLibrary { Id = n.Id };
    }

    // The libraries on record that moved, each with the id Jellyfin has it under now: the one library not seen before
    // that has the same folders. Several such libraries, or one that several libraries on record could be: nothing is
    // known, and nothing moves (as Jellyfin's PR 18814 leaves an ambiguous match). A library with no folders is never
    // matched.
    private static Dictionary<Guid, Guid> Moved(List<KnownLibrary> known, IReadOnlyList<KnownLibrary> now, HashSet<Guid> there)
    {
        // One on record with a name and no folders was looked at before it was given them (Jellyfin makes a library, then
        // adds its folders: LibraryManager.cs v12.4 lines 3840-3859): not seen yet. One with neither goes by its id alone
        // (Recorded), and is.
        var seen = known.Where(k => k.Folders.Length > 0 || k.Name.Length == 0).Select(k => k.Id).ToHashSet();
        var unseen = now.Where(n => !seen.Contains(n.Id)).ToList();
        return known
            .Where(k => !there.Contains(k.Id))
            .Select(gone => (Gone: gone.Id, Same: unseen.Where(n => SameFolders(n.Folders, gone.Folders)).ToList()))
            .Where(m => m.Same.Count == 1)
            .GroupBy(m => m.Same[0].Id)
            .Where(g => g.Count() == 1)
            .ToDictionary(g => g.Single().Gone, g => g.Key);
    }

    // Whether the settings file gives a name or a folder back as it was written. XML has no place for most control
    // characters: the file's writer writes one all the same, and the file can't be read again, which costs every
    // setting. A carriage return is read back as a line feed.
    private static bool Storable(string text)
    {
        if (text.Contains('\r', StringComparison.Ordinal))
        {
            return false;
        }

        try
        {
            XmlConvert.VerifyXmlChars(text);
            return true;
        }
        catch (XmlException)
        {
            return false;
        }
    }

    private static bool SameFolders(string[]? a, string[]? b) =>
        a is { Length: > 0 } && b is { Length: > 0 } && a.ToHashSet(StringComparer.Ordinal).SetEquals(b);

    // Whether the new record says what the one read does (both by id, the one read as the last look sorted it).
    private static bool Same(KnownLibrary[] next, List<KnownLibrary> known) =>
        next.Length == known.Count && next.Zip(known).All(p => p.First.Id == p.Second.Id && p.First.Gone == p.Second.Gone
            && string.Equals(p.First.Name, p.Second.Name, StringComparison.Ordinal)
            && p.First.Folders.SequenceEqual(p.Second.Folders, StringComparer.Ordinal));
}
