using System;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Library;
using MediaBrowser.Controller.Library;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Book = Jellyfin.Plugin.DogEar.Library.Book;

namespace Jellyfin.Plugin.DogEar.Api;

/// <summary>
/// What the plugin's controllers share: the calling user, and a book that user may open. All routes are under /Audiobooks.
/// </summary>
[ApiController]
[Route("Audiobooks")]
[Authorize]
public abstract class AudiobooksControllerBase : ControllerBase
{
    protected const string UserIdClaim = "Jellyfin-UserId";
    protected const string DeviceIdClaim = "Jellyfin-DeviceId";

    protected AudiobooksControllerBase(BookService books, IUserManager users)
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

    protected (User? User, Book? Book, ActionResult? Error) Resolve(Guid id)
    {
        var user = CurrentUser();
        if (user is null)
        {
            return (null, null, Unauthorized());
        }

        var book = Books.Index.FindByAnyId(id);
        return book is null || !Books.CanAccess(book, user) ? (user, null, NotFound()) : (user, book, null);
    }
}
