// ================================================================== fix: book-reader: jellyfin #8187
//
// Every web client: a user who may not download media (Dashboard, Users, "Allow media downloads" off) can't read a book
// either: the reader opens empty, a comic's and a PDF's too. Jellyfin's three readers fetch the book from the address
// made for downloads (getDownloadUrl: bookPlayer/plugin.js v12.4 338, pdfPlayer/plugin.js 212, comicsPlayer/plugin.js
// 269), which the server refuses with a 403 (LibraryController.cs v12.4 670).
// Here the script's own requests for it (a fetch or an XMLHttpRequest: only the readers make one) go to the address the
// server has for reading the same file, /Items/<id>/File. It answers any signed-in user who may see the item
// (LibraryController.cs 109-133), so this gives nobody a file they couldn't get before. A download the user starts is a
// page the browser opens, not such a request: it is left alone, and refused as before.
// A user who may download is left to Jellyfin: their books open anyway, and the server lists each in its activity.
// Who may is read from the user as jellyfin-web's API client keeps it on the device (jellyfin-apiclient's
// getCurrentUser: localStorage, 'user-<user id>-<server id>'); not known counts as not allowed.
// A page keeps the user it has until it is loaded again, whatever the server says of them meanwhile (jellyfin-web 12.4
// never passes its UserUpdated on to that client), so a refused download overrules it from then on.
// A limit: the first book opened on a page that was open as the permission was taken away still opens empty; when
// that is an EPUB, so do later EPUBs until the page is loaded again (seen live: bookPlayer never gets over a failed one).
// Not checked: a reader that asks for another address by itself changes nothing here.
var DOWNLOAD_URL = /(\/Items\/[0-9a-f-]{32,36})\/Download(?=\?|$)/i;

var refusedUser = null; // the last user the server refused a download on this page

// Whether the signed-in user is known to be allowed downloads. A failure is no.
function mayDownload() {
    if (refusedUser === signedInUser()) {
        return false;
    }
    try {
        var user = localStorage.getItem('user-' + signedInUser() + '-' + window.ApiClient.serverId());
        return JSON.parse(user).Policy.EnableContentDownloading === true;
    } catch (e) {
        return false;
    }
}

FIXES['book-reader'] = function () {
    onRequestUrl(function (method, url) {
        if (method !== 'GET' || !DOWNLOAD_URL.test(url) || mayDownload()) {
            return null;
        }
        applied('book-reader', 'had a book opened from the address for reading, not the one for downloads');
        return url.replace(DOWNLOAD_URL, '$1/File');
    });
    onResponse(function (method, url) {
        return DOWNLOAD_URL.test(url) && { user: signedInUser() };
    }, function (noted, status) {
        if (status === 403) {
            refusedUser = noted.user;
        }
    });
};
