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
        if (picked.Any(moved.ContainsKey))
        {
            picked = picked.Select(id => moved.GetValueOrDefault(id, id)).Distinct().ToArray();
            config.LibraryIds = picked;
            changed = true;
        }

        // The new id beside the old one. At a rename Jellyfin moves each user's own list to the new id
        // (LibraryStructureController.cs v12.4 lines 206-211, its PR 18236); for a library added again it doesn't. With
        // both on record, Recently Added's pass drops the old one, taking it out of a list that still has it, and
        // keeps the new one as the plugin's own.
        if (record.Any(r => r.LibraryIds.Any(moved.ContainsKey)))
        {
            foreach (var r in record)
            {
                r.LibraryIds = r.LibraryIds.Concat(r.LibraryIds.Where(moved.ContainsKey).Select(id => moved[id])).Distinct().ToArray();
            }

            config.ExcludedForUsers = record;
            changed = true;
        }

        // The record for the next time: every library there is, then the gone ones still meant. A library whose name or
        // folder the settings file can't hold is recorded by its id alone: seen, so never taken for another one, and
        // with no folders to follow it by. A gone library stays
        // while it is picked, or, with every Books library picked (none named), while the plugin's exclusion of it is
        // on record: a library removed and added again has a time between the two, and one forgotten then couldn't
        // be followed. An unpicked one is dropped, and with it what Recently Added's pass keeps for it. So is one whose
        // id Jellyfin has under a library of another kind (made under its name: the id comes from the name): that
        // library isn't the plugin's to leave out of Recently Added.
        var next = now
            .Select(n => new KnownLibrary { Id = n.Id, Name = n.Name ?? string.Empty, Folders = n.Folders ?? Array.Empty<string>() })
            .Select(n => Storable(n.Name) && n.Folders.All(Storable) ? n : new KnownLibrary { Id = n.Id })
            .Concat(known
                .Where(k => !there.Contains(k.Id) && !moved.ContainsKey(k.Id) && !others.Contains(k.Id)
                    && (picked.Contains(k.Id) || (picked.Length == 0 && record.Any(r => r.LibraryIds.Contains(k.Id)))))
                .Select(k => new KnownLibrary { Id = k.Id, Name = k.Name, Folders = k.Folders, Gone = true }))
            .OrderBy(k => k.Id)
            .ToArray();
        if (!Same(next, known) || known.Count != (config.KnownLibraries?.Length ?? -1))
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
