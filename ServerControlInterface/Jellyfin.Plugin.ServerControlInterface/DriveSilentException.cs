using System;

namespace Jellyfin.Plugin.ServerControlInterface;

/// <summary>A drive or share hasn't answered for <see cref="DriveReads.Silence"/>, so what was asked of it wasn't read.</summary>
public sealed class DriveSilentException : Exception
{
    public DriveSilentException()
        : base("The drive or share isn't answering.")
    {
    }
}
