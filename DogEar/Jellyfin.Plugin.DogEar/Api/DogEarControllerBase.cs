using System;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;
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

    /// <summary>
    /// The calling user; null for an API key, whose requests have an empty id (CustomAuthenticationHandler.cs v12.4 line
    /// 64): Jellyfin throws when asked for its user (UserManager.cs lines 123-128), a 400 and an error in its log.
    /// </summary>
    protected User? CurrentUser() =>
        Guid.TryParse(User.FindFirst(UserIdClaim)?.Value, out var id) && id != Guid.Empty ? Users.GetUserById(id) : null;

    /// <summary>
    /// The calling user and the book with this id, when it is one they may open; false with the answer that refuses it otherwise.
    /// <paramref name="sameFiles"/>: for a request that names a file or a chapter by its number, not under an id the book had
    /// before its files were changed (<see cref="BookIndex.FindListed"/>).
    /// </summary>
    protected bool TryResolve(Guid id, [NotNullWhen(true)] out User? user, [NotNullWhen(true)] out Book? book, [NotNullWhen(false)] out ActionResult? error, bool sameFiles = false) =>
        TryResolve(id, out user, out book, out error, out _, sameFiles);

    /// <summary>As the other, for a request that changes something: refused too while DogEar holds its work (<see cref="WhileHeld"/>).</summary>
    protected bool TryResolveToChange(Guid id, [NotNullWhen(true)] out User? user, [NotNullWhen(true)] out Book? book, [NotNullWhen(false)] out ActionResult? error, bool lookup = false) =>
        TryResolve(id, out user, out book, out error) && (error = WhileHeld(lookup)) is null;

    /// <summary>
    /// A 503 for a request that would act outside DogEar's own files while it holds its work (Storage.DataHold), before
    /// anything is written; null otherwise. <paramref name="lookup"/>: a metadata lookup, held while the settings are
    /// unread for any reason too.
    /// </summary>
    protected ActionResult? WhileHeld(bool lookup = false) =>
        Storage.DataHold.Held ? Unavailable(Storage.DataHold.Message)
        : lookup && Storage.DataHold.LookupsHeld ? Unavailable(Storage.DataHold.SettingsMessage)
        : null;

    /// <summary>
    /// As the other, with the user's library ids the book was checked against, so a caller that checks more of the user's
    /// books doesn't list them again.
    /// </summary>
    protected bool TryResolve(
        Guid id,
        [NotNullWhen(true)] out User? user,
        [NotNullWhen(true)] out Book? book,
        [NotNullWhen(false)] out ActionResult? error,
        [NotNullWhen(true)] out HashSet<Guid>? libraries,
        bool sameFiles = false)
    {
        (book, libraries) = (null, null);
        user = CurrentUser();
        if (user is null)
        {
            error = Unauthorized();
            return false;
        }

        try
        {
            var found = Books.Index.FindListed(id, sameFiles);
            if (found is not null && Books.GetUserLibraryIds(user) is var ids && Books.CanAccess(found, user, ids))
            {
                (book, libraries, error) = (found, ids, null);
                return true;
            }

            error = NotFound();
        }
        catch (LibrariesUnreadableException)
        {
            error = LibrariesUnreadable();
        }

        return false;
    }

    /// <summary>
    /// The 503 for a request whose answer depends on which libraries there are or which the user can open, when Jellyfin
    /// can't say (<see cref="LibrariesUnreadableException"/>, logged where it was thrown): a 404 or an empty list would be
    /// taken as an answer.
    /// </summary>
    protected ActionResult LibrariesUnreadable() => Unavailable(LibrariesUnreadableException.Reason);

    /// <summary>A 503 with its reason.</summary>
    protected ObjectResult Unavailable(string message) => StatusCode(StatusCodes.Status503ServiceUnavailable, new MessageDto { Message = message });

    /// <summary>Runs a request, answering <see cref="LibrariesUnreadable"/> when Jellyfin can't say which libraries the user can open.</summary>
    protected ActionResult<T> Listed<T>(Func<ActionResult<T>> request)
    {
        try
        {
            return request();
        }
        catch (LibrariesUnreadableException)
        {
            return LibrariesUnreadable();
        }
    }
}
