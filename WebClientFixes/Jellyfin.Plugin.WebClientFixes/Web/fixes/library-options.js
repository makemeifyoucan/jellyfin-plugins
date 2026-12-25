// ================================================================== fix: library-options: jellyfin-web #8955
//
// Dashboard › Libraries › a library's Manage library: OK pressed before the editor has put the library's saved
// settings into the form saves the half-built form over them: the metadata language and country, the refresh
// interval, the metadata savers and the rest the form holds are wiped. The editor (libraryoptionseditor.js v12.4
// 493-509, embed) puts the saved options in only once the cultures, the countries and Libraries/AvailableOptions have
// come back (never, if one of the first two fails), while OK (mediaLibraryEditor.js v12.4 43-45, onEditLibrary,
// bound at 203) works the whole time and sends what the form holds, merged over the saved options. Seen with no
// plugin on 12.4 with those requests held 4 s. Reported as jellyfin-web #8955.
// Here OK in that dialog does nothing while the editor's form is still loading, and a note beside it says why. The
// form is loaded once the options element has availableOptions (set as AvailableOptions comes back,
// populateMetadataSettings 400, with the saved options going in further down the same chain of promises, 509, before
// any click can come: the only sign of that outside the editor's module) or, for a Jellyfin that no longer sets it,
// visibly so (the languages and countries listed, the metadata fetchers rendered). That fallback can't see a library
// whose types have no metadata fetchers (Photos, Home videos: renderMetadataFetchers, 165-185, leaves the list empty
// and hidden), so on such a Jellyfin OK would stay dead there until a release with FixedIn. A Manage library without
// that form (language and country lists, metadata fetchers) is a Jellyfin this doesn't know: OK is left alone.
// A form that never loads (a request failed) keeps OK doing nothing: Cancel is the way out, which loses nothing. The
// fix never presses OK itself: the saved options coming in reset the fields the user may have changed meanwhile
// (setLibraryOptions, 773-818), so they see the loaded form and press again. The Add library dialog (no saved
// options) is left alone.
// Not checked: an early OK shows only that the situation came up, not what Jellyfin would do with it. A plugin
// release that knows the Jellyfin version with the fix (FixedIn) retires it.

// Whether Manage library's form is one this knows and still loading (the library's saved options not in yet).
function libraryFormLoading(dlg) {
    var el = dlg.querySelector('.libraryOptions');
    var language = el && el.querySelector('#selectLanguage'), country = el && el.querySelector('#selectCountry');
    var fetchers = el && el.querySelector('.metadataFetchers');
    if (!language || !country || !fetchers || el.availableOptions) {
        return false;
    }
    return language.options.length < 2 || country.options.length < 2 || !fetchers.children.length;
}

function libraryOkClicked(e) {
    var button = e.target && e.target.closest ? e.target.closest('.dlg-libraryeditor .btnSubmit') : null;
    var dlg = button && button.closest('.dlg-libraryeditor');
    if (!dlg || !libraryFormLoading(dlg)) {
        return;
    }
    if (!dlg.querySelector('.wcfLibraryOptionsWait')) {
        var note = document.createElement('div');
        note.className = 'fieldDescription wcfLibraryOptionsWait';
        note.textContent = 'This library\'s settings are still loading: OK would wipe them. Press OK again once they show.';
        button.parentNode.insertBefore(note, button);
        applied('library-options', 'dropped an OK in Manage library pressed before the library\'s saved settings were in the form, which would have wiped them');
    }
    e.preventDefault();
    e.stopImmediatePropagation();
}

FIXES['library-options'] = function () {
    document.addEventListener('click', libraryOkClicked, true);
};
