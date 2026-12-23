using System;

namespace Jellyfin.Plugin.DogEar.Api;

public sealed class ProgressDto
{
    public int FileIndex { get; set; }

    public long PositionTicks { get; set; }

    public long BookPositionTicks { get; set; }

    public double Percent { get; set; }

    public bool IsStarted { get; set; }

    public bool IsFinished { get; set; }

    public DateTime? LastActivityUtc { get; set; }

    public int? ChapterIndex { get; set; }
}
