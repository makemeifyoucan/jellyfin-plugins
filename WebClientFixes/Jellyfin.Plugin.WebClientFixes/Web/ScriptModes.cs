using System;
using System.Collections.Generic;
using System.Linq;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>The fix ids as the device script gets them: repair, repair and check, or watch with the fix off.</summary>
public sealed record ScriptModes(IReadOnlyList<string> Fix, IReadOnlyList<string> Check, IReadOnlyList<string> Watch)
{
    public bool Any => Fix.Count + Check.Count + Watch.Count > 0;

    public static ScriptModes AllFix(IEnumerable<string> ids) => new(ids.ToList(), Array.Empty<string>(), Array.Empty<string>());
}
