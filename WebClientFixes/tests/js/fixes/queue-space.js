// ================================================================ queue-space (not reported)
'use strict';
const {
    appliedCount, appliedDetails, checksOf, fakePm, jellyfinEvents, logDetail, modeOf, reported, setup, test, wait
} = require('../shared');

// jellyfin-web's Now Playing (apps/legacy/controllers/playback/queue/index.js, the same in 12.z and master): from the
// page's viewshow to its viewbeforehide, a keydown listener on the document takes every keyCode 32 whose target isn't
// a BUTTON for playbackManager.playPause(currentPlayer), cancelled and stopped. playPause is a method of the
// PlaybackManager class (on its prototype). The page (#nowPlayingPage) has its slider and buttons (Save:
// .btnSavePlaylist); the playlist editor its Save opens (playlisteditor.ts, through dialogHelper) is a .dialogContainer
// outside the page, its Name field #txtNewPlaylistName. Pages viewContainer keeps but doesn't show have `hide`.
// .otherUi is another plugin's dialog. opts.fixed: a Jellyfin whose listener leaves fields alone; opts.direct: one that
// plays or pauses some other way than playbackManager's playPause (the player's own); opts.none: no
// listener on the document (one moved to the page, say); opts.pm false: playbackManager never found; opts.before: as
// setup's, and opts.after (the fix adds its listener once the page has loaded, after both). reached: the keydowns
// that got to the document's listeners (heard: the real ones; copies: a check's).
const queueSetup = async (query, opts = {}) => {
    const s = await setup(query, { hash: '#/queue', events: jellyfinEvents(), before: opts.before, after: opts.after });
    const { w, doc } = s;
    if (doc.readyState === 'loading') { await new Promise(r => doc.addEventListener('DOMContentLoaded', r)); }
    s.toggles = 0;
    s.pm = Object.create(fakePm({ playPause() { s.toggles++; } })); // playPause on the prototype, as on PlaybackManager's
    if (opts.pm !== false) { w.Events.on(s.pm, 'playbackstart', () => {}); } // jellyfin-web subscribing to its events
    doc.body.innerHTML = '<div class="mainAnimatedPages skinBody">' +
        '<div id="indexPage" data-role="page" class="page homePage libraryPage hide"></div>' +
        '<div id="nowPlayingPage" data-role="page" class="page libraryPage nowPlayingPage noSecondaryNavPage selfBackdropPage">' +
        '<input type="range" is="emby-slider" class="nowPlayingPositionSlider"><button is="paper-icon-button-light" class="btnSavePlaylist">Save</button></div></div>' +
        '<div class="dialogContainer"><div class="focuscontainer dialog"><form>' +
        '<input is="emby-input" type="text" id="txtNewPlaylistName"><textarea id="txtOverview"></textarea><div id="editable" contenteditable="true"></div>' +
        '<input is="emby-checkbox" type="checkbox" id="chkPublic"><select id="selectPlaylist"><option>New playlist</option></select>' +
        '<input type="submit" id="inputSubmit" value="Save"><button is="emby-button" type="submit" class="btnSubmit">Save</button></form></div></div>' +
        '<div class="dialogContainer otherUi"><input type="text" id="otherField"></div>';
    Object.defineProperty(doc.getElementById('editable'), 'isContentEditable', { get: () => true }); // as a browser has it (jsdom hasn't)
    doc.addEventListener('keydown', e => {
        const field = (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) && !/^(range|button|submit)$/.test(e.target.type)) || e.target.isContentEditable;
        if (!opts.none && e.keyCode === 32 && e.target.tagName !== 'BUTTON' && !(opts.fixed && field)) {
            if (opts.direct) { s.toggles++; } else { s.pm.playPause(null); } // opts.direct: the player's own playPause
            e.preventDefault();
            e.stopPropagation();
        }
    });
    s.reached = [];
    s.sent = [];
    doc.addEventListener('keydown', e => s.reached.push(e)); // after the page's: heard even once it stopped them
    s.heard = () => s.reached.filter(e => s.sent.includes(e)).length;
    s.copies = () => s.reached.filter(e => !s.sent.includes(e)).length;
    s.$ = sel => doc.querySelector(sel);
    // A key as the keyboard sends it, on the element sel: a space unless init says otherwise.
    s.key = (sel, init = {}) => {
        const e = new w.KeyboardEvent('keydown', Object.assign({ key: ' ', code: 'Space', keyCode: 32, bubbles: true, cancelable: true }, init));
        s.sent.push(e);
        s.$(sel).dispatchEvent(e);
        return e;
    };
    s.count = () => appliedCount(w, 'queue-space');
    return s;
};
test('queue-space', async check => {
    const s = await queueSetup(['queue-space']);
    const typed = s.key('#txtNewPlaylistName');
    check('queue-space: a space in the playlist editor\'s Name over Now Playing is typed: not taken for play/pause, not cancelled', s.toggles === 0 && !typed.defaultPrevented && s.heard() === 0,
        `${s.toggles} ${typed.defaultPrevented} ${s.heard()}`);
    check('queue-space: ...counted, naming the field', s.count() === 1 && logDetail(s.w, 0) === 'kept a space pressed in a text field (#txtNewPlaylistName) over Now Playing from play/pause', logDetail(s.w, 0));
    s.key('#txtNewPlaylistName');
    const held = s.key('#txtNewPlaylistName', { repeat: true });
    check('queue-space: every press counted once (a held key\'s repeats typed too, not counted again)', s.toggles === 0 && !held.defaultPrevented && s.count() === 2, `${s.toggles} ${s.count()}`);
    await wait(30);
    check('queue-space: reported to the server', s.posts.length === 1 && reported(s.posts)[0].Fix === 'queue-space' && reported(s.posts)[0].Count === 1, JSON.stringify(s.posts));
    check('queue-space: switched on, no copy sent and playbackManager not looked for', s.copies() === 0 && !s.w.__webClientFixes.found.playbackManager);
});
test('queue-space', async check => {
    const s = await queueSetup(['queue-space']);
    const taken = ['.nowPlayingPositionSlider', '#nowPlayingPage', '#inputSubmit'].map(sel => s.key(sel).defaultPrevented);
    check('queue-space: on the page\'s slider, the page itself and an input button, the space bar is still play/pause', s.toggles === 3 && taken.every(Boolean) && s.count() === 0, `${s.toggles} ${taken}`);
    s.key('.btnSavePlaylist');
    s.key('.btnSubmit');
    check('queue-space: ...and a button\'s space goes on to the document as it is (Jellyfin leaves it to the button)', s.toggles === 3 && s.heard() === 5 && s.count() === 0, `${s.toggles} ${s.heard()}`);
});
test('queue-space', async check => {
    const s = await queueSetup(['queue-space']);
    s.$('#nowPlayingPage').classList.add('hide');
    s.$('#indexPage').classList.remove('hide');
    const hidden = s.key('#txtNewPlaylistName');
    s.$('#nowPlayingPage').remove();
    const gone = s.key('#txtNewPlaylistName');
    check('queue-space: Now Playing hidden (another page shown), or gone: nothing done (the document\'s listeners have the space)', s.count() === 0 && s.heard() === 2 && hidden.defaultPrevented && gone.defaultPrevented,
        `${s.count()} ${s.heard()}`);
});
test('queue-space', async check => {
    const s = await queueSetup(['queue-space']);
    s.key('#txtNewPlaylistName', { key: 'a', code: 'KeyA', keyCode: 65 });
    s.key('#txtNewPlaylistName', { keyCode: 229 }); // a phone's on-screen keyboard
    ['ctrlKey', 'altKey', 'metaKey'].forEach(m => s.key('#txtNewPlaylistName', { [m]: true }));
    check('queue-space: another key, a space as on-screen keyboards send it (229), and a space with Ctrl, Alt or Meta are left alone', s.count() === 0 && s.heard() === 5 && s.toggles === 3, `${s.count()} ${s.heard()} ${s.toggles}`);
    const shifted = s.key('#txtNewPlaylistName', { shiftKey: true });
    check('queue-space: ...a space with Shift (it types a space too) is typed', s.count() === 1 && !shifted.defaultPrevented && s.toggles === 3);
});
test('queue-space', async check => {
    const s = await queueSetup(['queue-space']);
    const prevented = ['#txtOverview', '#editable', '#chkPublic', '#selectPlaylist'].map(sel => s.key(sel).defaultPrevented);
    check('queue-space: a textarea, editable text, a checkbox and a list are covered too', s.toggles === 0 && !prevented.some(Boolean) && s.count() === 4 && s.heard() === 0, `${s.toggles} ${prevented} ${s.count()}`);
    check('queue-space: ...each named', appliedDetails(s.w, 'queue-space').join('|') === ['a text box (#txtOverview)', 'editable text (#editable)', 'a checkbox (#chkPublic)', 'a list (#selectPlaylist)']
        .map(f => 'kept a space pressed in ' + f + ' over Now Playing from play/pause').join('|'), appliedDetails(s.w, 'queue-space').join('|'));
});
test('queue-space', async check => {
    // Another plugin's listener on the root element stopping a space in its own fields, added before this script runs
    // or after it but before the page has loaded (a script later in the page): it runs first, and its space is left
    // alone, nothing counted.
    const theirs = [0, 0];
    const stopOwn = i => win => win.document.documentElement.addEventListener('keydown', e => {
        if (e.keyCode === 32 && e.target.closest('.otherUi')) { theirs[i]++; e.stopPropagation(); }
    });
    const runs = [await queueSetup(['queue-space'], { before: stopOwn(0) }), await queueSetup(['queue-space'], { after: stopOwn(1) })];
    runs.forEach((s, i) => {
        const e = s.key('#otherField');
        const which = i ? 'added later in the page' : 'added before this script';
        check('queue-space: a space another listener on the root element (' + which + ') stopped first is left alone: nothing counted',
            theirs[i] === 1 && s.toggles === 0 && !e.defaultPrevented && s.count() === 0, `${theirs[i]} ${s.toggles} ${s.count()}`);
        s.key('#txtNewPlaylistName');
        check('queue-space: ...Jellyfin\'s own field still typed, and counted (' + which + ')', theirs[i] === 1 && s.toggles === 0 && s.count() === 1);
    });
});
test('queue-space', async check => {
    const s = await queueSetup([]);
    const e = s.key('#txtNewPlaylistName');
    check('queue-space: switched off: the space taken for play/pause and cancelled, as 12.4 does', s.toggles === 1 && e.defaultPrevented && s.count() === 0 && s.posts.length === 0);
});
test('queue-space', async check => {
    const s = await queueSetup('f=&c=queue-space');
    const e = s.key('#txtNewPlaylistName');
    await wait(30);
    check('queue-space check: Jellyfin taking the copy: "bug" told, the real space typed (nothing played or paused, not cancelled)', checksOf(s) === 'queue-space:bug' && s.toggles === 0 && !e.defaultPrevented && s.heard() === 0,
        `${checksOf(s)} ${s.toggles} ${e.defaultPrevented}`);
    check('queue-space check: ...saying what Jellyfin did, counted (the fix mattered), one copy sent, and playbackManager as it was (playPause its class\'s again)',
        /^Jellyfin took a space pressed in a text field \(#txtNewPlaylistName\) over Now Playing for play\/pause$/.test((s.w.__webClientFixes.checks[0] || {}).detail) && s.count() === 1 && s.copies() === 1 &&
        !Object.prototype.hasOwnProperty.call(s.pm, 'playPause'), JSON.stringify(s.w.__webClientFixes.checks));
    s.key('#txtNewPlaylistName');
    s.key('#selectPlaylist');
    await wait(30);
    check('queue-space check: a kind of field found taken isn\'t tried again on the page, another is; the bug told once a page, every space typed', checksOf(s) === 'queue-space:bug' && s.copies() === 2 && s.toggles === 0 && s.count() === 3,
        `${checksOf(s)} ${s.copies()} ${s.toggles} ${s.count()}`);
});
test('queue-space', async check => {
    // jellyfin-web's emby-checkbox and emby-radio on Tizen tick themselves on a space (keydown, cancelled): a copy
    // would tick one and the real space untick it. A checkbox or a radio button gets no copy, checking or watching.
    const runs = await Promise.all(['f=&c=queue-space', 'f=&w=queue-space'].map(q => queueSetup(q)));
    runs.forEach(s => {
        s.ticks = 0;
        s.$('#chkPublic').addEventListener('keydown', e => { if (e.keyCode === 32) { s.ticks++; e.preventDefault(); } });
        s.key('#chkPublic');
    });
    await wait(30);
    const [checked, watched] = runs;
    check('queue-space check: a space in a checkbox: no copy sent (the box ticked once), nothing told, the space kept from play/pause and counted',
        checked.copies() === 0 && checked.ticks === 1 && checksOf(checked) === '' && checked.toggles === 0 && checked.count() === 1, `${checked.copies()} ${checked.ticks} ${checksOf(checked)} ${checked.toggles}`);
    check('queue-space watch: ...no copy either: the space goes on to Jellyfin as it is', watched.copies() === 0 && watched.ticks === 1 && watched.posts.length === 0 && watched.toggles === 1 && modeOf(watched.w, 'queue-space') === 'watch',
        `${watched.copies()} ${watched.ticks} ${watched.posts.length} ${watched.toggles}`);
});
test('queue-space', async check => {
    // A Jellyfin that plays or pauses some other way than playbackManager's playPause: the copy cancelled is the bug
    // all the same, and the copy acts on it once at most for a kind of field on a page.
    const s = await queueSetup('f=&c=queue-space', { direct: true });
    const e = s.key('#txtNewPlaylistName');
    s.key('#txtNewPlaylistName');
    await wait(30);
    check('queue-space check: Jellyfin cancelling the copy without playbackManager\'s playPause: "bug" told, saying it was cancelled', checksOf(s) === 'queue-space:bug' &&
        /^a space pressed in a text field \(#txtNewPlaylistName\) over Now Playing was cancelled$/.test((s.w.__webClientFixes.checks[0] || {}).detail), JSON.stringify(s.w.__webClientFixes.checks));
    check('queue-space check: ...the real spaces typed, the copy acting once at most (not tried again for that kind of field)', !e.defaultPrevented && s.toggles === 1 && s.copies() === 1 && s.count() === 2,
        `${e.defaultPrevented} ${s.toggles} ${s.copies()} ${s.count()}`);
});
test('queue-space', async check => {
    // Jellyfin leaving fields alone, or with no listener on the document: clean, and the real space typed all the same.
    const runs = await Promise.all([queueSetup('f=&c=queue-space', { fixed: true }), queueSetup('f=&c=queue-space', { none: true })]);
    runs.forEach(s => { s.typed = s.key('#txtNewPlaylistName'); s.key('#txtNewPlaylistName'); });
    await wait(30);
    runs.forEach((s, i) => {
        const which = i ? 'no listener on the document' : 'a listener that leaves fields alone';
        check('queue-space check: ' + which + ': one clean pass (the same kind of field not tried again within the hour), the space typed, not counted',
            checksOf(s) === 'queue-space:clean' && s.copies() === 1 && s.toggles === 0 && !s.typed.defaultPrevented && s.count() === 0, `${checksOf(s)} ${s.copies()} ${s.toggles} ${s.count()}`);
    });
    const fixed = runs[0];
    fixed.key('#nowPlayingPage');
    check('queue-space check: ...a space on the page itself still Jellyfin\'s play/pause, no copy sent', fixed.toggles === 1 && fixed.copies() === 1);
});
test('queue-space', async check => {
    // A clean pass is sent at most once an hour (CleanSpacing): the same kind of field is tried again an hour later.
    const s = await queueSetup('f=&c=queue-space', { fixed: true });
    s.key('#txtNewPlaylistName');
    await wait(30 * 60000);
    s.key('#txtNewPlaylistName');
    await wait(30);
    // A passing check is also the clock's progress: without one here, the 61 minutes would pass its 60-minute cap.
    check('queue-space check: not tried again half an hour after the last', checksOf(s) === 'queue-space:clean' && s.copies() === 1, `${checksOf(s)} ${s.copies()}`);
    await wait(31 * 60000);
    s.key('#txtNewPlaylistName');
    await wait(30);
    check('queue-space check: tried again, and a clean pass sent again, an hour after the last', checksOf(s) === 'queue-space:clean,queue-space:clean' && s.copies() === 2, `${checksOf(s)} ${s.copies()}`);
});
test('queue-space', async check => {
    // The copy stopped and cancelled short of the document by the field's own listener (another plugin's, say), in a
    // check or a watch: someone else's, it tells nothing; the real space typed, and in a watch left to Jellyfin.
    const runs = await Promise.all(['f=&c=queue-space', 'f=&w=queue-space'].map(q => queueSetup(q)));
    runs.forEach(s => {
        s.$('#txtNewPlaylistName').addEventListener('keydown', e => { if (e.keyCode === 32 && !s.sent.includes(e)) { e.preventDefault(); e.stopPropagation(); } }); // the copy only
        s.typed = s.key('#txtNewPlaylistName');
    });
    await wait(30);
    const [checked, watched] = runs;
    check('queue-space check: the copy cancelled by the field\'s own listener: nothing told, the space typed and counted',
        checksOf(checked) === '' && checked.toggles === 0 && !checked.typed.defaultPrevented && checked.count() === 1, `${checksOf(checked)} ${checked.toggles} ${checked.count()}`);
    check('queue-space watch: ...nothing told, the fix not turned on, the space left to Jellyfin', watched.posts.length === 0 && modeOf(watched.w, 'queue-space') === 'watch' && watched.toggles === 1,
        `${watched.posts.length} ${modeOf(watched.w, 'queue-space')} ${watched.toggles}`);
});
test('queue-space', async check => {
    // The copy stopped short of the document by a listener on the root element added after the page loaded (another
    // plugin loading later), or no playbackManager to stand in for: nothing told, the space typed and counted.
    const later = await queueSetup('f=&c=queue-space');
    later.doc.documentElement.addEventListener('keydown', e => { if (e.keyCode === 32) { e.stopPropagation(); } });
    const noPm = await queueSetup('f=&c=queue-space', { pm: false });
    const typed = [later, noPm].map(s => s.key('#txtNewPlaylistName'));
    later.key('#txtNewPlaylistName');
    await wait(30);
    check('queue-space check: the copy stopped short of the document, or no playbackManager: nothing told, the space typed and counted',
        checksOf(later) === '' && checksOf(noPm) === '' && [later, noPm].every((s, i) => s.toggles === 0 && !typed[i].defaultPrevented && s.reached.length === 0) && later.count() === 2 && noPm.count() === 1,
        `${checksOf(later)} ${checksOf(noPm)} ${later.count()} ${noPm.count()}`);
});
test('queue-space', async check => {
    const s = await queueSetup('f=&w=queue-space');
    const e = s.key('#txtNewPlaylistName');
    await wait(30);
    check('queue-space watch: the bug is back: told, the fix on again here, and that space typed', checksOf(s) === 'queue-space:bug' && modeOf(s.w, 'queue-space') === 'fix' && s.toggles === 0 && !e.defaultPrevented && s.count() === 1,
        `${checksOf(s)} ${modeOf(s.w, 'queue-space')} ${s.toggles}`);
    s.key('#chkPublic');
    check('queue-space watch: ...from then on repaired, without a copy', s.toggles === 0 && s.count() === 2 && s.copies() === 1);
});
test('queue-space', async check => {
    const s = await queueSetup('f=&w=queue-space', { fixed: true });
    const e = s.key('#txtNewPlaylistName');
    s.key('#txtNewPlaylistName');
    await wait(30);
    check('queue-space watch: Jellyfin leaving fields alone: nothing told or done, the space goes on to the document as it is', s.posts.length === 0 && modeOf(s.w, 'queue-space') === 'watch' &&
        s.heard() === 2 && s.copies() === 1 && s.toggles === 0 && !e.defaultPrevented && s.count() === 0, `${s.posts.length} ${s.heard()} ${s.copies()} ${s.count()}`);
});
