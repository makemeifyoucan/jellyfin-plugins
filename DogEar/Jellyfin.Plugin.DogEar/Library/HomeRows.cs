namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>Which home rows to build: Continue Listening (with the next book of series part-way through), Recently Added, Listen Again.</summary>
public readonly record struct HomeRows(bool ContinueListening, bool NextInSeries, bool RecentlyAdded, bool ListenAgain);
