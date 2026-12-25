using System;

namespace Jellyfin.Plugin.ServerControlInterface.Backups;

/// <summary>Why an uploaded copy wasn't added.</summary>
public sealed class SettingsUploadRefusal
{
    /// <summary>It isn't a zip with a copy's list in it.</summary>
    public const string Other = "other";

    /// <summary>A file in it isn't what was copied, is missing, or was added.</summary>
    public const string Damaged = "damaged";

    /// <summary>Over <see cref="SettingsBackupUpload"/>'s limits.</summary>
    public const string Large = "large";

    /// <summary>The server has that copy already.</summary>
    public const string Here = "here";

    public string Why { get; set; } = string.Empty;

    /// <summary>Gets or sets the file at fault, by its path in the copy, or null when it isn't one file's.</summary>
    public string? Path { get; set; }

    /// <summary>Gets or sets when the copy that is here already was made.</summary>
    public DateTime? CreatedUtc { get; set; }
}
