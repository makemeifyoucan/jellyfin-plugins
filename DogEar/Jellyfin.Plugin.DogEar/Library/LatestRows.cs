using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using System.Threading.Tasks;
using Jellyfin.Data.Enums;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Dto;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Controllers;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.AspNetCore.Mvc.Infrastructure;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Keeps the audiobook libraries out of Jellyfin's own Recently Added rows, for every user: it answers the requests those
/// rows come from (<see cref="LatestRowsConvention"/>) without them. Jellyfin's own way, each user's "exclude from latest"
/// list, leaves a library out of its Continue Listening too, in every app (ItemsController.cs v12.4 lines 953-962), and it
/// has no list for the one alone. Earlier versions used it (<see cref="LibraryIntegration"/>).
/// </summary>
public sealed class LatestRows : IAsyncActionFilter
{
    // Jellyfin is asked for more, five times as many each time (100 at least), while books take the places of other items:
    // each file of a book is an item, so a few new books can be all of its newest. This many are the most it is asked for.
    private const int Most = 2500;

    // The kinds of item a Books library can hold: others are never looked up.
    private static readonly HashSet<BaseItemKind> Kinds = new() { BaseItemKind.AudioBook, BaseItemKind.Book, BaseItemKind.Audio, BaseItemKind.Video, BaseItemKind.Folder };

    private readonly BookIndex _index;
    private readonly ILibraryManager _library;

    public LatestRows(BookIndex index, ILibraryManager library)
    {
        _index = index;
        _library = library;
    }

    /// <summary>
    /// Jellyfin's answer as it is with the setting off, in a copy of the plugin that stands aside, while the settings or the
    /// library list can't be read, and to an app that asks for audiobooks or ebooks by name and nothing else. Otherwise
    /// nothing for an audiobook library (jellyfin-web and most apps ask library by library, and leave out a row with nothing
    /// in it), and no books among the newest of every library together.
    /// </summary>
    public async Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        ArgumentNullException.ThrowIfNull(context);
        ArgumentNullException.ThrowIfNull(next);
        if (Plugin.StandsAside || Plugin.Instance is not { SettingsUnread: false, Configuration.HideNativeRecentlyAdded: true }
            || !_index.TryGetLibraries(out var libraries) || libraries.Count == 0 || AsksForBooks(context))
        {
            await next().ConfigureAwait(false);
            return;
        }

        var parent = context.ActionArguments.TryGetValue("parentId", out var given) && given is Guid id ? id : Guid.Empty;
        if (libraries.Any(l => l.Id == parent))
        {
            context.Result = new OkObjectResult(Array.Empty<BaseItemDto>());
            return;
        }

        var done = await next().ConfigureAwait(false);
        if (parent == Guid.Empty && done.Result is ObjectResult { Value: IEnumerable<BaseItemDto> items } answer)
        {
            answer.Value = WithoutBooks(context, items.ToArray());
        }
    }

    private static bool AsksForBooks(ActionExecutingContext context) =>
        context.ActionArguments.TryGetValue("includeItemTypes", out var given) && given is BaseItemKind[] { Length: > 0 } kinds
        && kinds.All(k => k is BaseItemKind.AudioBook or BaseItemKind.Book);

    // The items that aren't books, as many as the request wants where Jellyfin has them.
    private BaseItemDto[] WithoutBooks(ActionExecutingContext context, BaseItemDto[] items)
    {
        var kept = NotBooks(items);
        if (Limit(context) is not (> 0 and var limit))
        {
            return kept;
        }

        var ask = limit;
        while (kept.Length < limit && kept.Length < items.Length && ask < Most)
        {
            ask = Math.Clamp(ask * 5, 100, Most);
            if (Ask(context, ask) is not { } more || more.Length <= items.Length)
            {
                break; // Jellyfin has no others
            }

            items = more;
            kept = NotBooks(items);
        }

        return kept.Take(limit).ToArray();
    }

    // Runs Jellyfin's action again, as the request had it but for the limit (a filter can go on to the action once only).
    // Null when it answers in another way than 12.4's, at once with a list.
    private static BaseItemDto[]? Ask(ActionExecutingContext context, int limit)
    {
        if (context.ActionDescriptor is not ControllerActionDescriptor { MethodInfo: var action })
        {
            return null;
        }

        var arguments = action.GetParameters()
            .Select(p => p.Name == "limit" ? limit
                : context.ActionArguments.TryGetValue(p.Name!, out var given) ? given // ! : a method's parameters have names
                : p.HasDefaultValue ? p.DefaultValue : null)
            .ToArray();
        return action.Invoke(context.Controller, BindingFlags.DoNotWrapExceptions, null, arguments, null) is IConvertToActionResult answer
            && answer.Convert() is ObjectResult { Value: IEnumerable<BaseItemDto> items } ? items.ToArray() : null;
    }

    // The limit the request gives, or the action's own default: MVC lists only the arguments a request gave.
    private static int? Limit(ActionExecutingContext context) =>
        (context.ActionArguments.TryGetValue("limit", out var given)
            ? given
            : context.ActionDescriptor.Parameters.OfType<ControllerParameterDescriptor>().FirstOrDefault(p => p.Name == "limit")?.ParameterInfo.DefaultValue) as int?;

    private BaseItemDto[] NotBooks(BaseItemDto[] items) => items.Where(i => !IsBook(i)).ToArray();

    // By RootOf, not IsManagedPath: that one takes any path for a book's while the library list can't be read.
    private bool IsBook(BaseItemDto item) => Kinds.Contains(item.Type) && _library.GetItemById(item.Id)?.Path is { Length: > 0 } path && _index.RootOf(path) is not null;
}
