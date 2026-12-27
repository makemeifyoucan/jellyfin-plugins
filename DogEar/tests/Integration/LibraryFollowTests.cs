// ---------------- The rule that tells a library with a new id by its folders (dogear-bug-library-renamed-settings)
// LibraryFollow.Follow by itself, on settings and library lists made here. The plugin, its index and Recently Added's
// pass around it are checked in LibraryRenameTests.cs.
using Jellyfin.Plugin.DogEar;
using Jellyfin.Plugin.DogEar.Configuration;
using Jellyfin.Plugin.DogEar.Library;

static class LibraryFollowTests
{
    private static readonly Guid User = Guid.NewGuid();

    private static KnownLibrary Lib(string name, params string[] folders) => new() { Id = Guid.NewGuid(), Name = name, Folders = folders };

    // Settings that have seen these libraries, with these picked and, when hidden, each of them on Recently Added's record.
    private static PluginConfiguration Seen(KnownLibrary[] libraries, KnownLibrary[] picked, bool hidden = true)
    {
        var config = new PluginConfiguration { LibraryIds = picked.Select(l => l.Id).ToArray() };
        Follow(config, libraries);
        if (hidden)
        {
            config.ExcludedForUsers = new[] { new UserExclusions { UserId = User, LibraryIds = (picked.Length > 0 ? picked : libraries).Select(l => l.Id).ToArray() } };
        }

        return config;
    }

    private static bool Follow(PluginConfiguration config, KnownLibrary[] now, params Guid[] others) => LibraryFollow.Follow(config, now, others.ToHashSet());

    private static KnownLibrary? Known(PluginConfiguration config, KnownLibrary lib) => config.KnownLibraries.SingleOrDefault(k => k.Id == lib.Id);

    private static bool Recorded(PluginConfiguration config, params KnownLibrary[] libs) =>
        config.ExcludedForUsers.Single().LibraryIds.OrderBy(id => id).SequenceEqual(libs.Select(l => l.Id).OrderBy(id => id));

    private static bool Picked(PluginConfiguration config, params KnownLibrary[] libs) => config.LibraryIds.SequenceEqual(libs.Select(l => l.Id));

    public static void Run(Action<string, bool, string?> check, Plugin plugin)
    {
        var a = Lib("A", "/lib/a");
        var b = Lib("B", "/lib/b", "/lib/b2");

        // ---- the first look, and a look that finds nothing new
        var first = new PluginConfiguration { LibraryIds = new[] { a.Id } };
        var firstChanged = Follow(first, new[] { a, b });
        check("follow: the first look records every Books library with its folders, and changes no pick",
            firstChanged && Picked(first, a) && first.KnownLibraries.Length == 2 && Known(first, b) is { Name: "B", Gone: false } kb && kb.Folders.SequenceEqual(b.Folders), null);
        check("follow: a look that finds the same libraries changes nothing", !Follow(first, new[] { b, a }), null);

        // ---- renamed
        var a2 = Lib("A two", "/lib/a");
        var renamed = Seen(new[] { a, b }, new[] { a });
        var renamedChanged = Follow(renamed, new[] { a2, b });
        check("follow: a library gone and one not seen before with the same folders: the pick moves, the record gets the new id beside the old",
            renamedChanged && Picked(renamed, a2) && Recorded(renamed, a, a2) && Known(renamed, a) is null
            && Known(renamed, a2) is { Name: "A two", Gone: false }, null);
        var b2 = Lib("B two", "/lib/b2", "/lib/b");
        var swapped = Seen(new[] { a, b }, new[] { b });
        Follow(swapped, new[] { a, b2 });
        check("follow: the same folders in another order are the same folders", Picked(swapped, b2), null);
        var renamedNamed = Seen(new[] { a, b }, new[] { b }, hidden: false);
        renamedNamed.KnownLibraries.Single(k => k.Id == a.Id).Name = "A";
        Follow(renamedNamed, new[] { a2, b });
        check("follow: an unpicked library renamed leaves the picks as they are, and is recorded under its new id",
            Picked(renamedNamed, b) && Known(renamedNamed, a) is null && Known(renamedNamed, a2) is not null, null);

        // ---- gone with nothing to tell it by
        var removed = Seen(new[] { a, b }, new[] { a });
        var removedChanged = Follow(removed, new[] { b });
        check("follow: a picked library that is gone stays picked and on record, marked gone",
            removedChanged && Picked(removed, a) && Recorded(removed, a) && Known(removed, a) is { Gone: true, Name: "A" }, null);
        check("follow: ... and a second look changes nothing", !Follow(removed, new[] { b }), null);
        Follow(removed, new[] { b, a2 });
        check("follow: ... until a library with its folders comes: followed then",
            Picked(removed, a2) && Recorded(removed, a, a2) && Known(removed, a) is null && Known(removed, a2) is { Gone: false }, null);
        var back = Seen(new[] { a, b }, new[] { a });
        Follow(back, new[] { b });
        Follow(back, new[] { b, a });
        check("follow: a gone library back under its own id is no longer gone", Picked(back, a) && Known(back, a) is { Gone: false }, null);

        var unpicked = Seen(new[] { a, b }, new[] { a });
        Follow(unpicked, new[] { b });
        unpicked.LibraryIds = new[] { b.Id };
        Follow(unpicked, new[] { b });
        check("follow: a gone library unpicked is forgotten", Known(unpicked, a) is null, null);
        var none = Seen(new[] { a, b }, Array.Empty<KnownLibrary>());
        Follow(none, new[] { b });
        check("follow: none picked, a gone library the plugin excluded stays on record: added again, the record follows",
            Known(none, a) is { Gone: true } && none.LibraryIds.Length == 0 && Follow(none, new[] { b, a2 }) && Recorded(none, a, b, a2), null);
        var noneOff = Seen(new[] { a, b }, Array.Empty<KnownLibrary>(), hidden: false);
        Follow(noneOff, new[] { b });
        check("follow: none picked and no exclusion of the plugin's: a gone library is forgotten", Known(noneOff, a) is null, null);

        // ---- nothing certain, nothing moved
        var twin = Lib("Twin", "/lib/a");
        var beside = Seen(new[] { a, b, twin }, new[] { a });
        Follow(beside, new[] { b, twin });
        check("follow: a library seen beside the gone one, with the same folders, is another library", Picked(beside, a), null);
        var two = Seen(new[] { a, b }, new[] { a });
        Follow(two, new[] { b, a2, twin });
        check("follow: two libraries not seen before with the gone one's folders: neither is taken for it", Picked(two, a) && Known(two, a) is { Gone: true }, null);
        var both = Seen(new[] { a, twin, b }, new[] { a, twin });
        Follow(both, new[] { b, a2 });
        check("follow: two gone libraries with the same folders and one new one: neither moves", Picked(both, a, twin), null);
        var empty = Lib("Empty");
        var emptyNew = Lib("Empty two");
        var noFolders = Seen(new[] { empty, b }, new[] { empty });
        Follow(noFolders, new[] { emptyNew, b });
        check("follow: a library with no folders is never told by them", Picked(noFolders, empty), null);
        var moved = Seen(new[] { a, b }, new[] { a });
        Follow(moved, new[] { b, Lib("A two", "/lib/a", "/lib/more") });
        check("follow: other folders are another library", Picked(moved, a), null);

        // ---- its id under another kind of library
        var retyped = Seen(new[] { a, b }, Array.Empty<KnownLibrary>());
        check("follow: a library removed, a library of another kind made under its name (the same id): forgotten, not kept as gone",
            Follow(retyped, new[] { b }, a.Id) && Known(retyped, a) is null && Recorded(retyped, a, b), null);
        var retypedPicked = Seen(new[] { a, b }, new[] { a });
        Follow(retypedPicked, new[] { b, a2 }, a.Id);
        check("follow: a library renamed, its old name then taken by a library of another kind: still followed by its folders",
            Picked(retypedPicked, a2) && Recorded(retypedPicked, a, a2) && Known(retypedPicked, a) is null, null);
        var retypedGone = Seen(new[] { a, b }, new[] { a });
        Follow(retypedGone, new[] { b }, a.Id);
        check("follow: a picked library removed, its name taken by a library of another kind: not kept as gone", Known(retypedGone, a) is null && Picked(retypedGone, a), null);

        // ---- names and folders the settings file can't hold
        var control = Lib("Control", "/lib/bo\u0001oks");
        var returned = Lib("Re\rturn", "/lib/return");
        var unstorable = new PluginConfiguration();
        Follow(unstorable, new[] { a, control, returned });
        var xmlText = new StringWriter();
        new System.Xml.Serialization.XmlSerializer(typeof(PluginConfiguration)).Serialize(new System.Xml.XmlTextWriter(xmlText), unstorable);
        var readsBack = true;
        try
        {
            using var check1 = System.Xml.XmlReader.Create(new StringReader(xmlText.ToString()));
            new System.Xml.Serialization.XmlSerializer(typeof(PluginConfiguration)).Deserialize(check1);
        }
        catch (InvalidOperationException)
        {
            readsBack = false;
        }

        check("follow: a library whose folder or name XML can't hold is recorded by its id alone, and the settings still read back",
            readsBack && unstorable.KnownLibraries.Count(k => k.Folders.Length > 0) == 1 && Known(unstorable, a) is { Folders.Length: 1 } && !Follow(unstorable, new[] { a, control, returned }), xmlText.ToString());

        var odd = Lib("O\u0001dd", "/lib/a");
        var besideOdd = new PluginConfiguration { LibraryIds = new[] { a.Id } };
        Follow(besideOdd, new[] { a, b, odd });
        Follow(besideOdd, new[] { b, odd });
        check("follow: a library left out of the record for its name still counts as seen: not taken for one with its folders that goes", Picked(besideOdd, a), null);
        Follow(besideOdd, new[] { a, b, odd });
        Follow(besideOdd, new[] { a2, b, odd });
        check("follow: ... and doesn't stand in the way of that one's rename", Picked(besideOdd, a2), null);

        // ---- settings from before the record, or changed by hand
        var old = new PluginConfiguration { LibraryIds = new[] { a.Id }, KnownLibraries = null!, ExcludedForUsers = null! }; // ! : as a file changed by hand leaves them
        check("follow: settings with no record yet, their picked library already renamed: the pick stays, the libraries there are recorded",
            Follow(old, new[] { a2, b }) && Picked(old, a) && old.KnownLibraries.Length == 2, null);

        // ---- the record is the plugin's own
        var kept = plugin.Configuration.KnownLibraries;
        plugin.UpdateConfiguration(LibraryRenameTests.Page(plugin, c => c.KnownLibraries = new[] { Lib("From the page", "/lib/page") }));
        check("follow: the settings page can't change the libraries on record", ReferenceEquals(plugin.Configuration.KnownLibraries, kept), null);
        var xml = new System.Xml.Serialization.XmlSerializer(typeof(PluginConfiguration));
        using var written = new StringWriter();
        xml.Serialize(written, renamed);
        using var reader = new StringReader(written.ToString());
        var readBack = (PluginConfiguration)xml.Deserialize(reader)!; // ! : what was just written
        check("follow: the record is stored in the settings file and read back as written",
            !Follow(readBack, new[] { a2, b }) && Known(readBack, a2) is { Name: "A two" } && Picked(readBack, a2), written.ToString());
    }
}
