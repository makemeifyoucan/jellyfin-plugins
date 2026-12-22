// The Settings backups page (backupsPage.html) in a simulated jellyfin-web dashboard (jsdom): the list in words, an empty
// one, Back up now, a download, a delete with its form, and the server refusing or not answering.
// Run: node backups.test.js (jsdom from the repository's node_modules)
'use strict';
const fs = require('fs');
const path = require('path');
const { pageChecks, wait, until, loseFocus } = require('./pages');

const html = fs.readFileSync(path.join(__dirname, '../../Jellyfin.Plugin.ServerControlInterface/Configuration/backupsPage.html'), 'utf8');
const { check, run, pageWindow, start } = pageChecks();

const copy = (id, kind, more) => Object.assign({ Id: id, CreatedUtc: '2026-12-22T12:30:00Z', Kind: kind, What: null, By: null, ServerVersion: '12.4.0', Size: 9000, Changed: [], Versions: [], LeftOut: [] }, more);
const FOLDER = '/config/data/ServerControlInterface/settings-backups';
const some = {
    Folder: FOLDER,
    Copies: [
        copy('g', 'hand', { By: 'Admin <b>', CreatedUtc: '2026-12-23T12:30:00Z' }),
        copy('f', 'install', { What: 'DogEar <i> 0.10.1.0', Changed: ['Transcoding', 'Library <u>Films', 'Intro Skipper'] }),
        copy('e', 'stop', { Changed: ['General'], Versions: [{ Name: 'Jellyfin', From: '12.4.0', To: '12.5.0' }, { Name: 'Trakt', From: null, To: '2.0' }, { Name: 'Gone', From: '1.0', To: null }] }),
        copy('d', 'daily', {
            LeftOut: [{ Path: 'plugins/configurations/Big.xml', Why: 'large' }, { Path: 'config/network.xml', Why: 'unreadable' }] }),
        copy('c', 'hand', { Versions: [{ Name: 'Trakt', From: '1.0', To: '2.0' }] }),
        copy('b', 'stop', { ServerVersion: null, Changed: null }),
        copy('a', 'daily', { Changed: null })
    ]
};
const without = (report, id) => ({ Folder: report.Folder, Copies: report.Copies.filter(c => c.Id !== id) });
const clone = x => JSON.parse(JSON.stringify(x));

async function open(first) {
    const w = pageWindow(html, 'ServerControlBackups');
    // shown.list: what the server's list is (an Error: no answer). shown.refuse: the status the next ajax fails with (0: no
    // answer). shown.hold: its answers wait for shown.release().
    const shown = { list: first, loading: 0, gets: 0, calls: [], refuse: null, hold: false, saved: [], freed: 0 };
    w.Dashboard = { showLoadingMsg: () => { shown.loading++; }, hideLoadingMsg: () => { shown.loading--; } };
    w.ApiClient = {
        getUrl: p => 'http://srv/' + p,
        getJSON: async url => {
            if (url !== 'http://srv/ServerControlInterface/Backups') { throw new Error('asked ' + url); }
            shown.gets++;
            if (shown.list instanceof Error) { throw shown.list; }
            return clone(shown.list);
        },
        ajax: async o => {
            shown.calls.push(o.type + ' ' + o.url.replace('http://srv/ServerControlInterface/', '') + (o.dataType ? ' ' + o.dataType : ''));
            if (shown.hold) { await new Promise(r => { shown.release = r; }); }
            if (shown.refuse !== null) { throw shown.refuse ? { status: shown.refuse } : new TypeError('Failed to fetch'); }
            return o.type === 'POST' ? clone(shown.list) : { status: 200, blob: async () => new w.Blob(['PK']) };
        }
    };
    w.URL.createObjectURL = () => 'blob:zip';
    w.URL.revokeObjectURL = () => { shown.freed++; };
    w.HTMLAnchorElement.prototype.click = function () { shown.saved.push(this.download + ' ' + this.href); };
    const errors = await start(w, 'SciBackupsPage');
    const doc = w.document;
    const rows = () => [...doc.querySelectorAll('#sciCopies tbody tr')];
    // A cell's words, its column's name (shown on phones) left out.
    const cell = (row, i) => { const c = row.cells[i].cloneNode(true); c.querySelectorAll('.sciLabel').forEach(l => l.remove()); return [...c.childNodes].map(n => n.textContent).join(' / '); };
    return { w, doc, shown, errors, rows, cell, text: id => doc.querySelector('#' + id).textContent, button: (what, id) => doc.querySelector(`[data-${what}="${id}"]`), close: () => setTimeout(() => w.close(), 80) };
}

run(async () => {
    {
        const { doc, shown, errors, rows, cell, text, close } = await open(some);
        const lines = rows().map(r => [1, 2, 3].map(i => cell(r, i)).join(' | '));
        check('the copies as the server orders them, each with its day', rows().length === 7 && /23.*2026/.test(cell(rows()[0], 0)) && /22.*2026/.test(cell(rows()[1], 0)) && text('sciCount') === '7 copies', cell(rows()[0], 0));
        check('why: by whom, before which install, a stop, daily, by hand', rows().map(r => cell(r, 1)).join() === 'By Admin <b>,Before installing DogEar <i> 0.10.1.0,Jellyfin stopped,Daily,By hand,Jellyfin stopped,Daily', rows().map(r => cell(r, 1)).join());
        check('what changed: the parts, as text', lines[1].endsWith('12.4.0 | Transcoding, Library <u>Films, Intro Skipper') && !doc.querySelector('#sciCopies u, #sciCopies i, #sciCopies td b'), lines[1]);
        check('what changed: versions, updated, new and gone', lines[2].endsWith('General / Jellyfin 12.5.0, was 12.4.0 / Trakt 2.0 is new / Gone is gone'), lines[2]);
        check('the files it is without, and why, not "Nothing"', lines[3].endsWith('| Without Big.xml: over 5 MB / Without network.xml: it couldn\'t be read'), lines[3]);
        check('versions alone don\'t read as nothing changed', lines[4].endsWith('| Trakt 2.0, was 1.0'), lines[4]);
        check('nothing changed, none to compare with, and a damaged copy', /\| Nothing$/.test(lines[0]) && /No earlier copy to compare with$/.test(lines[6]) && /\|  \| Damaged: it can't be read$/.test(lines[5]), [lines[0], lines[5], lines[6]].join('\n'));
        check('every copy can be downloaded and deleted', rows().every(r => /^Download \/ Delete…$/.test([...r.cells[4].querySelectorAll('button')].map(b => b.textContent).join(' / '))));
        check('it says a copy can hold passwords, how long copies are kept, and where they are', !doc.querySelector('#sciAbout').classList.contains('hide') && /passwords and API keys/.test(text('sciAbout')) && /last 10 automatic/.test(text('sciAbout')) && text('sciFolder') === FOLDER);
        check('asked once, no errors, spinner gone', shown.gets === 1 && shown.loading === 0 && errors.length === 0, errors.join(' | '));
        close();
    }
    {
        const { w, doc, shown, rows, text, errors, close } = await open({ Folder: FOLDER, Copies: [] });
        check('no copy yet: said, with the button', /^None yet\..*Back up now/.test(text('sciCopies')) && text('sciCount') === 'Copies');
        const make = doc.querySelector('#sciMake');
        shown.list = { Folder: FOLDER, Copies: [some.Copies[6]] };
        shown.hold = true;
        make.focus();
        make.click();
        await wait(10);
        check('Back up now: one at a time, and said', make.disabled && text('sciResult') === 'Copying the settings…');
        loseFocus(doc);
        shown.release();
        await until(() => rows().length === 1);
        await wait(5);
        check('Back up now: the new copy listed and said, the button and the focus back', shown.calls.join() === 'POST Backups json' && shown.gets === 1 && /^Copied\./.test(text('sciResult')) && !doc.querySelector('#sciResult').className &&
            text('sciCount') === '1 copy' && !make.disabled && doc.activeElement === make, shown.calls.join() + ' ' + text('sciResult'));
        shown.hold = false;
        for (const [status, words] of [[500, /weren't copied\. The server's log says why/], [0, /No answer from the server/], [504, /No answer from the server/]]) {
            shown.refuse = status;
            make.click();
            await until(() => !make.disabled);
            check('Back up now refused (' + status + '): said in error text, the list as it was', words.test(text('sciResult')) && doc.querySelector('#sciResult').className === 'sciError' && rows().length === 1, text('sciResult'));
        }
        // Asked for again while it is out (a copy deleted, the page opened again): that list may be from before the new copy.
        shown.refuse = null;
        shown.hold = true;
        make.click();
        await wait(5);
        doc.querySelector('#SciBackupsPage').dispatchEvent(new w.Event('pageshow'));
        await wait(5);
        shown.list = { Folder: FOLDER, Copies: [some.Copies[0], some.Copies[6]] };
        shown.release();
        await until(() => !make.disabled);
        check('Back up now, the list asked for again meanwhile: the new copy is in it once it is said to be', rows().length === 2 && /^Copied\./.test(text('sciResult')), rows().length + ' ' + text('sciResult'));
        check('Back up now: no errors', errors.length === 0, errors.join(' | '));
        close();
    }
    {
        const { w, doc, shown, button, text, rows, errors, close } = await open(some);
        button('download', 'e').click();
        check('Download: disabled while it comes', button('download', 'e').disabled);
        await until(() => shown.saved.length);
        await wait(5);
        check('Download: that copy, through the page\'s signed-in request, saved under its name', shown.calls.join() === 'GET Backups/e/File' && shown.saved.join() === 'e.zip blob:zip' && !button('download', 'e').disabled && !doc.querySelector('a[download]'), shown.saved.join());
        shown.refuse = 500;
        button('download', 'e').click();
        await until(() => text('sciResult'));
        check('Download refused: said', /wasn't downloaded/.test(text('sciResult')) && doc.querySelector('#sciResult').className === 'sciError', text('sciResult'));
        await wait(5);
        shown.refuse = 404;
        shown.list = without(some, 'e');
        button('download', 'e').click();
        await until(() => rows().length === 6);
        check('Download of a copy gone meanwhile: said, and the list read again', text('sciResult') === 'That copy is gone.' && !button('download', 'e'));
        shown.calls.length = shown.saved.length = 0;
        w.NativeShell = {}; // Jellyfin's apps
        button('download', 'd').click();
        await wait(5);
        check('Download in one of Jellyfin\'s apps, which can\'t save it: said, nothing fetched', /Open this page in a browser/.test(text('sciResult')) && !shown.calls.length && !shown.saved.length, text('sciResult'));
        check('Download: no errors', errors.length === 0, errors.join(' | '));
        close();
    }
    {
        const { doc, shown, button, text, rows, errors, close } = await open(some);
        button('delete', 'f').click();
        const form = () => doc.querySelector('[data-deleteform]');
        check('Delete… opens a form under its row, naming the copy, across the table, the focus on Keep it', rows()[1].nextSibling.contains(form()) && form().closest('td').colSpan === 5 &&
            /^Delete the copy made .*22.*2026.*\? It can't be brought back\./.test(form().textContent) && doc.activeElement.textContent === 'Keep it', form().textContent);
        doc.querySelector('[data-keep]').click();
        check('Keep it closes it, the focus back on Delete…, nothing sent', !form() && doc.activeElement === button('delete', 'f') && shown.calls.length === 0);
        // A new copy comes in while a form is open.
        button('delete', 'f').click();
        shown.list = { Folder: FOLDER, Copies: [copy('h', 'hand')].concat(some.Copies) };
        doc.querySelector('#sciMake').click();
        await until(() => rows().length === 9);
        check('a form open stays, with the focus, when the list comes again', !!form() && doc.activeElement.textContent === 'Keep it' && rows()[2].nextSibling.contains(form()));
        shown.calls.length = 0;
        shown.refuse = 500;
        form().querySelector('[type="submit"]').click();
        check('Delete copy: pressed once', [...form().querySelectorAll('button')].every(b => b.disabled));
        await until(() => /wasn't deleted/.test(text('sciResult')));
        await wait(10);
        check('Delete refused: said, the copy still there', doc.querySelector('#sciResult').className === 'sciError' && !!button('delete', 'f') && !form());
        for (const [status, id] of [[null, 'f'], [404, 'd']]) {
            shown.refuse = status;
            shown.calls.length = 0;
            button('delete', id).click();
            shown.list = without(shown.list, id);
            form().querySelector('[type="submit"]').click();
            await until(() => !button('delete', id));
            check('Delete copy' + (status ? ', gone already' : '') + ': that one, said, the focus on what is said', shown.calls.join() === 'DELETE Backups/' + id && /^Deleted the copy made /.test(text('sciResult')) && doc.activeElement === doc.querySelector('#sciResult'), shown.calls.join() + ' ' + text('sciResult'));
        }
        check('Delete: no errors', errors.length === 0, errors.join(' | '));
        close();
    }
    {
        const { doc, shown, text, errors, w, rows, close } = await open(new Error('down'));
        check('the list not read: said in error text, nothing else claimed', /Couldn't get the copies/.test(text('sciResult')) && doc.querySelector('#sciResult').className === 'sciError' && !text('sciCopies') && doc.querySelector('#sciAbout').classList.contains('hide') && shown.loading === 0);
        shown.list = some;
        doc.querySelector('#SciBackupsPage').dispatchEvent(new w.Event('pageshow'));
        await until(() => rows().length === 7);
        check('opened again: the copies, the error gone', !text('sciResult') && errors.length === 0, errors.join(' | '));
        close();
    }
});
