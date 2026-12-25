// ================================================================ library-options (jellyfin-web #8955)
'use strict';
const { appliedCount, checksOf, logDetail, setup, test, wait } = require('../shared');

// Manage library (mediaLibraryEditor.js, libraryoptionseditor.js v12.4) as a fake: the dialog, its options element
// with the editor's form as embed leaves it until its requests come back (empty language and country lists, no
// metadata fetchers), which gets availableOptions once the editor has put the saved options in (ready()), and OK,
// whose own listener (onEditLibrary) counts a save. opts.add: the Add library dialog instead (no saved options).
const libraryEditor = async (fixes, opts = {}) => {
    const s = await setup(fixes);
    const { w, doc } = s;
    const dlg = doc.createElement('div');
    dlg.className = opts.add ? 'dialog dlg-librarycreator' : 'dialog dlg-libraryeditor formDialog';
    dlg.innerHTML = '<div class="formDialogContent"><div class="libraryOptions"><select id="selectLanguage"></select><select id="selectCountry"></select><div class="metadataFetchers"></div></div></div><div class="formDialogFooter"><button is="emby-button" type="button" class="raised btnSubmit button-submit block formDialogFooterItem"><span>Ok</span></button></div>';
    doc.body.appendChild(dlg);
    const ok = dlg.querySelector('.btnSubmit'), label = ok.querySelector('span');
    let saves = 0;
    ok.addEventListener('click', () => { saves++; });
    const click = (target = label) => target.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    const ready = () => { dlg.querySelector('.libraryOptions').availableOptions = { TypeOptions: [] }; };
    return Object.assign(s, { dlg, ok, click, ready, saves: () => saves, count: () => appliedCount(w, 'library-options') });
};
test('library-options', async check => {
    const e = await libraryEditor(['library-options']);
    e.click();
    e.click();
    await wait(300);
    check('library-options: OK before the saved settings are in: dropped, nothing saved, counted once', e.saves() === 0 && e.count() === 1 && logDetail(e.w, 0) === 'dropped an OK in Manage library pressed before the library\'s saved settings were in the form, which would have wiped them', JSON.stringify(e.w.__webClientFixes.log));
    const notes = e.dlg.querySelectorAll('.wcfLibraryOptionsWait');
    check('library-options: a dropped OK says so in the dialog, once, beside OK', notes.length === 1 && notes[0].nextElementSibling === e.ok && /still loading/.test(notes[0].textContent), e.dlg.innerHTML);
    e.ready();
    await wait(500);
    check('library-options: the settings coming in doesn\'t press OK for the user (any change they made is reset by then)', e.saves() === 0);
    e.click();
    check('library-options: OK with the settings in goes through at once, nothing more counted', e.saves() === 1 && e.count() === 1);
    check('library-options: nothing reported while simply on', checksOf(e) === '');
});
test('library-options', async check => {
    const e = await libraryEditor(['library-options']);
    e.click();
    e.dlg.dispatchEvent(new e.w.CustomEvent('closing')); // Cancel: dialogHelper's exit animation, then removed
    e.ready();
    await wait(300);
    check('library-options: the dialog cancelled after an early OK: nothing saved', e.saves() === 0);
    const never = await libraryEditor(['library-options']);
    never.click();
    await wait(35000);
    never.click();
    check('library-options: the settings never in (a request failed): OK is still dropped 35 s on, nothing saved', never.saves() === 0, never.saves());
    // A Jellyfin that no longer sets availableOptions: the form visibly loaded (languages, countries, the metadata
    // fetchers rendered) lets OK through.
    const later = await libraryEditor(['library-options']);
    later.click();
    later.dlg.querySelector('.libraryOptions').innerHTML = '<select id="selectLanguage"><option value=""></option><option value="de">German</option></select><select id="selectCountry"><option value=""></option><option value="DE">Germany</option></select><div class="metadataFetchers"><div class="metadataFetcher" data-type="Movie"></div></div>';
    later.click();
    check('library-options: no availableOptions, but the form visibly loaded: OK goes through', later.saves() === 1, later.saves());
    const half = await libraryEditor(['library-options']);
    half.dlg.querySelector('.libraryOptions').innerHTML = '<select id="selectLanguage"><option value=""></option><option value="de">German</option></select><select id="selectCountry"><option value=""></option></select><div class="metadataFetchers"></div>';
    half.click();
    check('library-options: languages in but the fetchers not rendered: still dropped', half.saves() === 0);
    const add = await libraryEditor(['library-options'], { add: true });
    add.click();
    check('library-options: the Add library dialog is left alone', add.saves() === 1 && add.count() === 0);
    const off = await libraryEditor([]);
    off.click();
    check('library-options: off: OK goes through as Jellyfin has it', off.saves() === 1);
});
test('library-options', async check => {
    // A Jellyfin whose Manage library no longer has the editor's form this knows: OK is left alone, never dead.
    const odd = await libraryEditor(['library-options']);
    odd.dlg.querySelector('.libraryOptions').innerHTML = '<div class="metadataSettings"></div>';
    odd.click();
    check('library-options: a Manage library without the editor form it knows: OK goes through', odd.saves() === 1 && odd.count() === 0, odd.saves());
    const none = await libraryEditor(['library-options']);
    none.dlg.querySelector('.libraryOptions').remove();
    none.click();
    check('library-options: no options element at all: OK goes through', none.saves() === 1, none.saves());
});
