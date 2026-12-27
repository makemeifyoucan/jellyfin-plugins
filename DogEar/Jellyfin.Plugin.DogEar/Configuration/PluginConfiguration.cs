using System;
using MediaBrowser.Model.Plugins;

namespace Jellyfin.Plugin.DogEar.Configuration;

/// <summary>
/// Plugin settings, edited on the plugin's dashboard page.
/// </summary>
public class PluginConfiguration : BasePluginConfiguration
{
    /// <summary>Gets or sets the Books libraries to treat as audiobook libraries. Empty means every Books library.</summary>
    public Guid[] LibraryIds { get; set; } = Array.Empty<Guid>();

    // ---- Player ----
    public int SkipBackSeconds { get; set; } = 30;

    public int SkipForwardSeconds { get; set; } = 30;

    /// <summary>Gets or sets how far to rewind when resuming after a pause (helps you pick the thread back up).</summary>
    public int ResumeRewindSeconds { get; set; } = 5;

    /// <summary>Gets or sets a value indicating whether the rewind on resume grows with the time away (2 s after a short pause, up to 30 s after a day) instead of using <see cref="ResumeRewindSeconds"/>.</summary>
    public bool SmartRewind { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether opening and end credits chapters are skipped (unless picked directly): a book then ends where its end credits start, and is marked finished there.</summary>
    public bool SkipCredits { get; set; } = true;

    /// <summary>Gets or sets the pattern (case-insensitive regular expression) for credits chapter names; empty uses the built-in one, which can improve with updates. Only leading and trailing chapters are checked.</summary>
    public string CreditsPattern { get; set; } = string.Empty;

    /// <summary>Gets or sets a value indicating whether the next book of a series starts when a book ends: where its end credits start while they are skipped, otherwise after them.</summary>
    public bool AutoPlayNextInSeries { get; set; } = true;

    /// <summary>Gets or sets the countdown, in seconds, shown before the next book starts.</summary>
    public int AutoPlayCountdownSeconds { get; set; } = 10;

    /// <summary>Gets or sets a value indicating whether the player offers Voice boost (a compressor that evens out quiet narration).</summary>
    public bool EnableVoiceBoost { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether Jellyfin's now-playing bar and the system's media controls (lock screen, media notification) show and seek the chapter (not the file) while a book with chapters inside its files plays.</summary>
    public bool NowPlayingBarChapters { get; set; } = true;

    /// <summary>Gets or sets how many seconds into a chapter "previous" restarts it rather than going back to the one before.</summary>
    public int PreviousChapterThresholdSeconds { get; set; } = 5;

    // ---- Resume behaviour for playback started outside the plugin's player (native buttons, playlists, other apps) ----
    public bool AutoResumeSingleFile { get; set; } = true;

    public bool AutoResumeMultiFile { get; set; } = true;

    /// <summary>Whether auto-resume is on for any book (methods, not properties: not part of the stored settings).</summary>
    public bool AutoResumeOn() => AutoResumeSingleFile || AutoResumeMultiFile;

    /// <summary>Whether auto-resume is on for a one-file book (singleFile) or a book of several files.</summary>
    public bool AutoResumes(bool singleFile) => singleFile ? AutoResumeSingleFile : AutoResumeMultiFile;

    // ---- Web client ----
    public bool InjectWebClient { get; set; } = true;

    public bool ShowHomeShelf { get; set; } = true;

    public bool ShowRecentlyAddedShelf { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether Continue Listening also offers the next book of series you are part-way through.</summary>
    public bool ShowNextInSeries { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether home has a Listen again row: finished books, the most recently finished first.</summary>
    public bool ShowListenAgainShelf { get; set; }

    /// <summary>
    /// Gets or sets a value indicating whether new books in the series people are listening to are looked for once a day
    /// (Audible) and shown: a New in Your Series home row, and New on the series page.
    /// </summary>
    public bool ShowNewInSeriesShelf { get; set; } = true;

    // ---- Audiobook libraries (Jellyfin has no Audiobooks content type, so the selected Books libraries get these behaviours)
    /// <summary>Gets or sets a value indicating whether Jellyfin's own Continue Listening row is hidden (ours replaces it).</summary>
    public bool HideNativeContinueListening { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether audiobook libraries are excluded from Jellyfin's Recently Added rows for every user.</summary>
    public bool HideNativeRecentlyAdded { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether opening an audiobook library opens the audiobook browser.</summary>
    public bool OpenLibrariesInBrowser { get; set; } = true;

    /// <summary>
    /// Gets or sets, per user, the audiobook libraries this plugin added to their "exclude from latest" list: only those
    /// are taken out again (a library the user excluded themselves stays excluded).
    /// </summary>
    public UserExclusions[] ExcludedForUsers { get; set; } = Array.Empty<UserExclusions>();

    /// <summary>
    /// Gets or sets the Books libraries the plugin last saw in Jellyfin, picked or not, with their folders: Jellyfin
    /// gives a renamed library a new id, and its folders tell it is the same one (Library.LibraryFollow). The plugin's
    /// own record, as <see cref="ExcludedForUsers"/> is: the settings page can't change it.
    /// </summary>
    public KnownLibrary[] KnownLibraries { get; set; } = Array.Empty<KnownLibrary>();

    // ---- Display: buttons, books per home row, card and text sizes ----
    /// <summary>Gets or sets a value indicating whether audiobook pages get DogEar's Listen and Chapters buttons.</summary>
    public bool ShowDetailButtons { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the native now-playing bar's Stop button stays visible on narrow screens.</summary>
    public bool AlwaysShowNativeStopButton { get; set; } = true;

    /// <summary>Gets or sets how many books each of DogEar's home rows shows (1 to 50).</summary>
    public int HomeShelfLimit { get; set; } = 12;

    /// <summary>Gets or sets the card size: jellyfin (the same as Jellyfin's own cards), medium, large, xlarge.</summary>
    public string CardSize { get; set; } = "jellyfin";

    /// <summary>Gets or sets the text size in the plugin's cards and lists: jellyfin (Jellyfin's own), large, xlarge.</summary>
    public string TextSize { get; set; } = "jellyfin";

    // ---- Metadata ----
    /// <summary>Gets or sets the metadata sources in priority order. Valid: Audible, iTunes, OpenLibrary, GoogleBooks.</summary>
    public string[] MetadataSources { get; set; } = new[] { "Audible", "iTunes", "OpenLibrary", "GoogleBooks" };

    /// <summary>Gets or sets the Audible marketplace: us, uk, ca, au, de, fr, it, es, in, jp.</summary>
    public string AudibleRegion { get; set; } = "us";

    /// <summary>Gets or sets the minimum match score (0-1) for automatic matching.</summary>
    public double MatchThreshold { get; set; } = 0.72;

    /// <summary>Gets or sets a value indicating whether metadata is fetched for multi-file books after each library scan.</summary>
    public bool FetchMetadataAfterScan { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether existing descriptions and covers are overwritten.</summary>
    public bool OverwriteExistingMetadata { get; set; }

    /// <summary>Gets or sets a value indicating whether online titles replace folder-derived titles.</summary>
    public bool UseOnlineTitles { get; set; }

    /// <summary>Gets or sets a value indicating whether chapters are read from .cue / chapters.txt side-car files.</summary>
    public bool ReadSidecarChapters { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether Audible chapter timings are used for matched single-file books without embedded chapters (only when the runtime matches).</summary>
    public bool UseAudibleChapters { get; set; }
}

/// <summary>The audiobook libraries the plugin added to one user's "exclude from latest" list.</summary>
public class UserExclusions
{
    public Guid UserId { get; set; }

    public Guid[] LibraryIds { get; set; } = Array.Empty<Guid>();
}

/// <summary>A Books library as the plugin last saw it in Jellyfin.</summary>
public class KnownLibrary
{
    public Guid Id { get; set; }

    public string Name { get; set; } = string.Empty;

    public string[] Folders { get; set; } = Array.Empty<string>();

    /// <summary>Gets or sets the ids Jellyfin had it under before: settings from a page read before a rename still name one.</summary>
    public Guid[] EarlierIds { get; set; } = Array.Empty<Guid>();

    /// <summary>Gets or sets a value indicating whether Jellyfin no longer had it at the last look (kept while it is picked, or the plugin's exclusion of it is on record).</summary>
    public bool Gone { get; set; }
}
