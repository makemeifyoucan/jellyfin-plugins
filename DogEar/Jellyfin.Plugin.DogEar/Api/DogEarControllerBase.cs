using System;
using System.Collections.Generic;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Library;
using MediaBrowser.Controller.Library;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Book = Jellyfin.Plugin.DogEar.Library.Book;

namespace Jellyfin.Plugin.DogEar.Api;

/// <summary>
/// What the plugin's controllers share: the calling user, and a book that user may open. All routes are under /Audiobooks,
/// and answer only in the copy of the plugin Jellyfin runs (<see cref="CurrentCopyAttribute"/>).
/// </summary>
[ApiController]
[Route("Audiobooks")]
[Authorize]
[CurrentCopy]
public abstract class DogEarControllerBase : ControllerBase
{
    protected const string UserIdClaim = "Jellyfin-UserId";
    protected const string DeviceIdClaim = "Jellyfin-DeviceId";

    protected DogEarControllerBase(BookService books, IUserManager users)
    {
        Books = books;
        Users = users;
    }

    protected BookService Books { get; }

    protected IUserManager Users { get; }

    /// <summary>Gets the calling device's id, from its token.</summary>
    protected string? DeviceId => User.FindFirst(DeviceIdClaim)?.Value;

    protected User? CurrentUser() =>
        Guid.TryParse(User.FindFirst(UserIdClaim)?.Value, out var id) ? Users.GetUserById(id) : null;

    protected (User? User, Book? Book, ActionResult? Error) Resolve(Guid id) => Resolve(id, out _);

    /// <summary>
    /// A 503 for a request that would act outside DogEar's own files while it holds its work (Storage.DataHold), before
    /// anything is written; null otherwise. <paramref name="lookup"/>: a metadata lookup, held while the settings are
    /// unread for any reason too.
    /// </summary>
    protected ActionResult? WhileHeld(bool lookup = false)
    {
        if (Storage.DataHold.Held)
        {
            return StatusCode(StatusCodes.Status503ServiceUnavailable, new MessageDto { Message = Storage.DataHold.Message });
        }

        return lookup && Storage.DataHold.LookupsHeld
            ? StatusCode(StatusCodes.Status503ServiceUnavailable, new MessageDto { Message = Storage.DataHold.SettingsMessage })
            : null;
    }

    /// <summary>
    /// As <see cref="Resolve(Guid)"/>, with the user's library ids the book was checked against (null when there was no
    /// book to check), so a caller that checks more of the user's books doesn't list them again.
    /// </summary>
    protected (User? User, Book? Book, ActionResult? Error) Resolve(Guid id, out HashSet<Guid>? libraries)
    {
        libraries = null;
        var user = CurrentUser();
        if (user is null)
        {
            return (null, null, Unauthorized());
        }

        var book = Books.Index.FindByAnyId(id);
        if (book is null)
        {
            return (user, null, NotFound());
        }

        libraries = Books.GetUserLibraryIds(user);
        return Books.CanAccess(book, user, libraries) ? (user, book, null) : (user, null, NotFound());
    }
}
