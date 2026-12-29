// The Settings backups page (backupsPage.html) in a simulated jellyfin-web dashboard (jsdom): the list in words, an empty
// one, Back up now, an upload, a download, a delete with its form, putting back (its form, what waits, what came of it), and the
// server refusing or not answering.
// Run: node backups.test.js (jsdom from the repository's node_modules)
'use strict';
const fs = require('fs');
const path = require('path');
const { pageChecks, wait, until, loseFocus } = require('./pages');

const html = fs.readFileSync(path.join(__dirname, '../../Jellyfin.Plugin.ServerControlInterface/Configuration/backupsPage.html'), 'utf8');
const { check, run, pageWindow, start } = pageChecks();

const copy = (id, kind, more) => Object.assign({ Id: id, CreatedUtc: '2026-12-22T12:30:00Z', Kind: kind, What: null, By: null, ServerVersion: '12.4.0', Changed: [], Versions: [], LeftOut: [] }, more);
const FOLDER = '/config/data/ServerControlInterface/settings-backups';
const some = {
    Folder: FOLDER,
    BootId: 'boot-1',
    Copies: [
        copy('g', 'hand', { By: 'Admin <b>', CreatedUtc: '2026-12-23T12:30:00Z' }),
        copy('f', 'install', { What: 'DogEar <i> 0.10.1.0', Changed: ['Transcoding', 'Library <u>Films', 'Intro Skipper'] }),
        copy('e', 'stop', { Changed: ['General'], Versions: [{ Name: 'Jellyfin', From: '12.4.0', To: '12.5.0' }, { Name: 'Trakt', From: null, To: '2.0' }, { Name: 'Gone', From: '1.0', To: null }] }),
        copy('d', 'daily', {
            LeftOut: [{ Path: 'plugins/configurations/Big.xml', Why: 'large' }, { Path: 'config/network.xml', Why: 'unreadable' }] }),
        copy('c', 'hand', { Versions: [{ Name: 'Trakt', From: '1.0', To: '2.0' }] }),
        copy('b', 'stop', { ServerVersion: null, Changed: null }),
        copy('a', 'daily', { Changed: null })
    ],
    MaxUpload: 100
};
const without = (report, id) => ({ Folder: report.Folder, Copies: report.Copies.filter(c => c.Id !== id) });
const PARTS = {
    ServerVersion: '12.4.0', ServerVersionNow: '12.4.0',
    Parts: [
        { Name: 'General', Files: ['config/system.xml'], Same: false, Blocked: null },
        { Name: 'Networking', Files: ['config/network.xml'], Same: true, MovesServer: true, Blocked: null },
        { Name: 'Transcoding', Files: ['config/encoding.xml'], Same: true, OtherFolders: ['/old <i>'], Blocked: null },
        { Name: 'Database engine', Files: ['config/database.xml'], Same: false, Blocked: 'never' },
        { Name: 'Library <u>Films', Files: ['root/default/Films/options.xml'], Same: false, Blocked: null },
        { Name: 'Library Old', Files: ['root/default/Old/options.xml'], Same: false, Blocked: 'gone' },
        { Name: 'DogEar', Files: ['plugins/configurations/DogEar.xml'], Same: false, Blocked: null, Version: '0.10.0.0', VersionNow: '0.11.0.0' },
        { Name: 'Gone <i>', Files: ['plugins/configurations/Gone.xml'], Same: false, Blocked: 'gone' },
        { Name: 'Trakt', Files: ['plugins/configurations/Trakt.xml'], Same: true, Blocked: null },
        { Name: 'Scheduled tasks', Files: ['config/ScheduledTasks/a.js'], Same: false, Keeps: true, Blocked: null }
    ]
};
// What waits, or came of it: each file's state and why, or two waiting.
const request = (more, ...states) => Object.assign({
    Id: 'r1', Backup: 'f', CopyUtc: '2026-12-22T12:30:00Z', DoneUtc: null, Missed: false,
    Files: (states.length ? states : [['waiting'], ['waiting']]).map(([State, Why], i) => ({ Path: 'p' + i, Part: ['General', 'DogEar', 'Old <b>', 'Film'][i], State, Why: Why || null, SetAside: Why === 'aside' }))
}, more);
const clone = x => JSON.parse(JSON.stringify(x));

async function open(first) {
    const w = pageWindow(html, 'ServerControlBackups');
    // shown.list: what the server's list is (an Error: no answer). shown.refuse: the status the next ajax fails with (0: no
    // answer), shown.answer that failure's JSON (null: a page, not JSON). shown.hold: its answers wait for shown.release();
    // shown.holdList: so do the list's, for shown.releaseList(). shown.does: what the server does all the same, its answer lost.
    const shown = { list: first, loading: 0, gets: 0, calls: [], asked: [], parts: null, sent: null, refuse: null, hold: false, saved: [], freed: 0, holdList: false, does: null };
    w.Dashboard = { showLoadingMsg: () => { shown.loading++; }, hideLoadingMsg: () => { shown.loading--; } };
    w.ApiClient = {
        getUrl: p => 'http://srv/' + p,
        getJSON: async url => {
            const parts = /Backups\/(\w+)\/Parts$/.exec(url);
            if (parts) {
                shown.asked.push(parts[1]);
                if (shown.holdParts) { await new Promise(r => { shown.releaseParts = r; }); }
                if (typeof shown.parts === 'number') { throw { status: shown.parts }; }
                return clone(shown.parts);
            }
            if (url !== 'http://srv/ServerControlInterface/Backups') { throw new Error('asked ' + url); }
            shown.gets++;
            if (shown.holdList) { await new Promise(r => { shown.releaseList = r; }); }
            if (shown.list instanceof Error) { throw shown.list; }
            return clone(shown.list);
        },
        ajax: async o => {
            shown.calls.push(o.type + ' ' + o.url.replace('http://srv/ServerControlInterface/', '') + (o.dataType ? ' ' + o.dataType : ''));
            shown.sent = o.data || null;
            if (shown.hold) { await new Promise(r => { shown.release = r; }); }
            if (shown.does) { shown.does(); shown.does = null; }
            if (shown.refuse !== null) { throw shown.refuse ? { status: shown.refuse, json: async () => shown.answer || JSON.parse('<html>') } : new TypeError('Failed to fetch'); }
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
        check('every copy can be put back, downloaded and deleted; a damaged one not put back', rows().every((r, i) => [...r.cells[4].querySelectorAll('button')].map(b => b.textContent).join(' / ') === (i === 5 ? '' : 'Put back… / ') + 'Download / Delete…'));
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
        const { w, doc, shown, rows, cell, text, errors, close } = await open(some);
        const input = doc.querySelector('#sciFile'), button = doc.querySelector('#sciUpload'), result = doc.querySelector('#sciResult');
        // The browser's file picker: opened by the hidden input's click, a file chosen in it a change.
        let picked = 0, files = [];
        input.click = () => { picked++; };
        Object.defineProperty(input, 'files', { get: () => files });
        const choose = (...chosen) => { button.focus(); button.click(); files = chosen; input.dispatchEvent(new w.Event('change')); };
        const file = (text, name = 'copy.zip') => new w.File([text], name);

        choose();
        check('Upload a copy…: opens the browser\'s file picker, for zips; closed without a file, nothing happens', picked === 1 && input.accept === '.zip' && input.classList.contains('hide') && !shown.calls.length && !text('sciResult') && !button.disabled);
        const uploaded = Object.assign({}, some, { Copies: [copy('h', 'upload', { By: 'Admin <b>', Changed: null, LeftOut: [{ Path: 'config/network.xml', Why: 'unreadable' }] })].concat(some.Copies, copy('0', 'upload', { Changed: null })) });
        shown.list = uploaded;
        shown.hold = true;
        choose(file('PK\u0003\u0004 zip'));
        await until(() => shown.release);
        check('Upload: one at a time, and said, with the file\'s name', button.disabled && text('sciResult') === 'Uploading copy.zip…');
        loseFocus(doc);
        shown.release();
        await until(() => rows().length === 9);
        await wait(5);
        check('Upload: sent as base64 text, the copy at the top and said, the button and the focus back', shown.calls.join() === 'POST Backups/Upload json' && shown.sent === Buffer.from('PK\u0003\u0004 zip').toString('base64') && shown.gets === 1 &&
            text('sciResult') === 'Uploaded. The copy is at the top.' && !result.className && !button.disabled && doc.activeElement === button, shown.calls.join() + shown.sent + text('sciResult'));
        check('an uploaded copy: by whom, compared with none, what it is without; it can be put back, downloaded and deleted', cell(rows()[0], 1) === 'Uploaded by Admin <b>' && cell(rows()[0], 3) === 'Put back… shows what differs from now / Without network.xml: it couldn\'t be read' && cell(rows()[8], 1) === 'Uploaded' &&
            rows()[0].querySelectorAll('button').length === 3, cell(rows()[0], 1) + cell(rows()[0], 3));
        shown.hold = false;
        let cleared = 0;
        Object.defineProperty(input, 'value', { set: v => { cleared += v === '' ? 1 : 0; } });
        const refusals = [
            [400, { Why: 'other' }, 'That isn\'t a settings copy. Choose the zip that Download saved, as it was saved.'],
            [400, { Why: 'damaged', Path: 'config/<b>.xml' }, 'That copy isn\'t whole, so it wasn\'t taken: config/<b>.xml was changed, added or removed since.'],
            [400, { Why: 'here', CreatedUtc: '2026-12-22T12:30:00Z' }, /^That copy is already here: the one made .*22.*2026.*\.$/],
            [413, { Why: 'large' }, /^That copy is too large to upload\. The plugin's README/],
            [413, null, /^A proxy in front of Jellyfin refused the copy as too large\./],
            [500, { title: 'x' }, 'The copy wasn\'t added. The server\'s log says why.'],
            [403, null, 'The copy wasn\'t added. Try again.'],
            [0, null, 'No answer from the server: the copy may or may not have been added.'],
            [502, null, 'No answer from the server: the copy may or may not have been added.']
        ];
        for (const [status, answer, words] of refusals) {
            const read = shown.gets;
            shown.refuse = status;
            shown.answer = answer;
            choose(file('PK'));
            await until(() => shown.gets > read);
            await wait(5);
            check(`Upload refused (${status} ${answer && answer.Why}): said why, the list read again, the button back`, (words.test ? words.test(text('sciResult')) : words === text('sciResult')) && result.className === 'sciError' && rows().length === 9 && !button.disabled && doc.activeElement === button, text('sciResult'));
        }
        check('the same file chosen again is sent again: what was chosen is forgotten first', cleared === refusals.length && shown.calls.length === 1 + refusals.length, cleared + ' ' + shown.calls.length);
        shown.refuse = null;
        shown.calls.length = 0;
        choose(file('x'.repeat(101)));
        await wait(20);
        check('Upload over the server\'s limit: said, nothing sent', /too large to upload/.test(text('sciResult')) && result.className === 'sciError' && !shown.calls.length && !button.disabled);
        choose(file(''));
        await until(() => /^Uploaded/.test(text('sciResult')));
        check('Upload of an empty file: sent, for the server to refuse', shown.calls.length === 1 && !shown.sent);
        const reads = w.FileReader.prototype.readAsDataURL;
        w.FileReader.prototype.readAsDataURL = function () { setTimeout(() => this.onerror(new w.Event('error')), 5); };
        shown.calls.length = 0;
        choose(file('PK'));
        await until(() => /couldn't read that file/.test(text('sciResult')));
        await wait(5);
        check('Upload of a file the browser can\'t read: said, nothing sent', result.className === 'sciError' && !shown.calls.length && !button.disabled);
        w.FileReader.prototype.readAsDataURL = reads;
        // The list asked for again while it is out: that one may be from before the copy.
        shown.hold = true;
        shown.release = null;
        choose(file('PK'));
        await until(() => shown.release);
        shown.list = some;
        doc.querySelector('#SciBackupsPage').dispatchEvent(new w.Event('pageshow'));
        await until(() => rows().length === 7);
        shown.list = uploaded;
        shown.release();
        await until(() => !button.disabled);
        check('Upload, the list asked for again meanwhile: the copy is in it once it is said to be', rows().length === 9 && text('sciResult') === 'Uploaded.', rows().length + ' ' + text('sciResult'));
        check('the page says to upload only copies of one\'s own, and that they stay', /Upload only copies you downloaded yourself/.test(text('sciAbout')) && /make or upload stay until you delete them/.test(text('sciAbout')));
        check('Upload: no errors', errors.length === 0, errors.join(' | '));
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
        shown.refuse = 409;
        button('delete', 'f').click();
        form().querySelector('[type="submit"]').click();
        await until(() => /something waits to be put back from it/.test(text('sciResult')));
        await wait(10);
        check('Delete of the copy something waits for: said, still there', doc.querySelector('#sciResult').className === 'sciError' && !!button('delete', 'f'));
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
        const { doc, shown, button, text, rows, errors, close } = await open(some);
        const form = () => doc.querySelector('[data-putbackform]');
        const boxes = () => [...form().querySelectorAll('input[type=checkbox]')];
        shown.parts = PARTS;
        button('putback', 'f').focus();
        button('putback', 'f').click();
        check('Put back…: one at a time', button('putback', 'f').disabled);
        await until(form);
        check('Put back… opens a form under its row, naming the copy, the focus in it, nothing ticked, nothing sent', shown.asked.join() === 'f' && rows()[1].nextSibling.contains(form()) && /^Put back from the copy made .*22.*2026.*when Jellyfin next restarts or stops/.test(form().textContent) &&
            boxes().length === 7 && boxes().every(b => !b.checked) && doc.activeElement === boxes()[0] && shown.calls.length === 0, form().textContent);
        const lines = [...form().querySelectorAll('.checkboxContainer')].map(c => c.querySelector('label').textContent + ': ' + c.querySelector('.fieldDescription').textContent);
        check('each part: changed since or the same as now, the network\'s warning, a plugin\'s two versions', lines.join('\n') === [
            'General: Changed since', 'Networking: Same as now · the server\'s address or port may change', 'Transcoding: Same as now · the paths in use now stay, not this copy\'s (/old <i>)', 'Library <u>Films: Changed since', 'DogEar: Changed since · from version 0.10.0.0; 0.11.0.0 is installed now', 'Trakt: Same as now', 'Scheduled tasks: Changed since · what this copy doesn\'t have of it stays as it is now'].join('\n') && !form().querySelector('u'), lines.join('\n'));
        check('what can\'t be put back, and why', [...form().querySelectorAll('.secondaryText')].map(p => p.textContent).join('\n') === [
            'Can\'t be put back: Database engine (has to match the server\'s database)', 'Can\'t be put back: Library Old, Gone <i> (not on this server now)'].join('\n'), form().textContent);
        form().querySelector('[type="submit"]').click();
        check('nothing ticked: said, nothing sent', /^Tick what to put back/.test(text('sciResult')) && shown.calls.length === 0 && !!form());
        boxes()[0].click();
        boxes()[4].click();
        boxes()[5].click();
        boxes()[5].click();
        shown.list = { Folder: FOLDER, Copies: [copy('h', 'hand')].concat(some.Copies) };
        boxes()[4].focus();
        doc.querySelector('#sciMake').click();
        await until(() => rows().length === 9);
        check('the list coming again keeps the form, what is ticked, and the focus', boxes().map(b => +b.checked).join('') === '1000100' && doc.activeElement === boxes()[4], boxes().map(b => +b.checked).join(''));
        form().querySelector('[data-keep]').click();
        check('Close: the focus back on Put back…', !form() && doc.activeElement === button('putback', 'f'));
        button('putback', 'f').click();
        await until(form);
        check('opened again: nothing ticked', boxes().every(b => !b.checked));
        await wait(5);
        shown.calls.length = 0;
        boxes()[0].click();
        boxes()[4].click();
        shown.list = Object.assign({}, some, { PutBack: request() });
        form().querySelector('[type="submit"]').click();
        check('Put back: pressed once', [...form().querySelectorAll('button')].every(b => b.disabled));
        await until(() => !form());
        await wait(5);
        const waiting = doc.querySelector('#sciWaiting');
        check('Put back: the files of the parts ticked, and said that nothing has changed yet', shown.calls.join() === 'POST Backups/f/PutBack json' && shown.sent === '["config/system.xml","plugins/configurations/DogEar.xml"]' && /^Nothing has changed yet/.test(text('sciResult')) && doc.activeElement === doc.querySelector('#sciResult'), shown.calls.join() + shown.sent);
        check('what waits is named, with its copy, Restart… and Cancel', !waiting.classList.contains('hide') && /^Waiting for a restart: General, DogEar, from the copy made .*22.*2026.*\.$/.test(text('sciWaitingText')) && !doc.querySelector('#sciRestart').classList.contains('hide') && text('sciForget').trim() === 'Cancel', text('sciWaitingText'));
        button('putback', 'e').click();
        await wait(5);
        check('Put back… while something waits: said, no form', /waits to be put back already/.test(text('sciResult')) && !form() && shown.asked.length === 2);
        shown.calls.length = 0;
        shown.refuse = 500;
        doc.querySelector('#sciForget').click();
        await until(() => /didn't take that/.test(text('sciResult')));
        check('Cancel refused: said, still waiting', !waiting.classList.contains('hide'));
        shown.refuse = null;
        shown.list = some;
        await wait(5);
        doc.querySelector('#sciForget').click();
        await until(() => waiting.classList.contains('hide'));
        await wait(5);
        check('Cancel: gone, and said', shown.calls.join() === 'DELETE Backups/PutBack/r1?done=false,DELETE Backups/PutBack/r1?done=false' && /^Cancelled/.test(text('sciResult')), shown.calls.join());
        for (const [status, words] of [[409, /waits to be put back already/], [404, /gone, or damaged/], [400, /changed meanwhile/], [500, /Try again/], [0, /No answer/]]) {
            button('putback', 'f').click();
            await until(form);
            boxes()[0].click();
            shown.refuse = status;
            form().querySelector('[type="submit"]').click();
            await until(() => !form() && words.test(text('sciResult')));
            check('Put back refused (' + status + '): said, nothing waits', doc.querySelector('#sciResult').className === 'sciError' && waiting.classList.contains('hide'));
            shown.refuse = null;
            await wait(5);
        }
        for (const [status, words] of [[404, /gone, or damaged/], [500, /Couldn't read the copy/]]) {
            shown.parts = status;
            button('putback', 'f').click();
            await until(() => words.test(text('sciResult')));
            check('Put back… of a copy the server can\'t read (' + status + '): said, no form', !form() && doc.querySelector('#sciResult').className === 'sciError');
            await wait(5);
        }
        shown.parts = Object.assign({}, PARTS, { ServerVersionNow: '12.5.0', Parts: [{ Name: 'General', Files: ['config/system.xml'], Same: false, Blocked: 'version' }, { Name: 'Branding', Files: ['config/branding.xml'], Same: false, Blocked: 'version' }, { Name: 'Trakt', Files: ['plugins/configurations/Trakt.xml'], Same: false, Blocked: 'unread' }, { Name: 'Logging', Files: ['config/Logging.json'], Same: false, Blocked: 'case' }] });
        button('putback', 'f').click();
        await until(form);
        check('a copy of which nothing can be put back: said, why, no button to', /^Nothing in the copy made .* can be put back\./.test(form().textContent) && /General, Branding \(this copy is from Jellyfin 12\.4\.0, and 12\.5\.0 runs now\)/.test(form().textContent) && /Trakt \(Jellyfin can't read it \(a control character in it, say\), and would start from its defaults\)/.test(form().textContent) && /Logging \(its file's name has other capitals than the one that is read\)/.test(form().textContent) && !form().querySelector('[type="submit"]') && doc.activeElement.textContent === 'Close', form().textContent);
        check('Put back: no errors', errors.length === 0, errors.join(' | '));
        close();
    }
    {
        // One copy's Put back… answered late, once another form was opened, or asked for: it doesn't take its place.
        const { doc, shown, button, errors, close } = await open(some);
        const form = () => doc.querySelector('[data-putbackform]');
        const at = f => f ? f.closest('tr').previousElementSibling.querySelector('[data-putback]').getAttribute('data-putback') : 'none';
        shown.parts = PARTS;
        shown.holdParts = true;
        button('putback', 'e').click();
        await wait(5);
        const late = shown.releaseParts;
        shown.holdParts = false;
        button('putback', 'f').click();
        await until(form);
        const box = form().querySelector('input');
        box.click();
        late();
        await wait(10);
        check('Put back… answered after another copy\'s form opened: that one stays, with its ticks', at(form()) === 'f' && form().querySelector('input').checked && !button('putback', 'e').disabled, at(form()));
        form().querySelector('[data-keep]').click();
        shown.holdParts = true;
        button('putback', 'e').click();
        await wait(5);
        const first = shown.releaseParts;
        button('putback', 'f').click();
        await wait(5);
        shown.releaseParts();
        await until(form);
        first();
        await wait(10);
        const second = at(form());
        form().querySelector('[data-keep]').click();
        button('putback', 'e').click();
        await wait(5);
        const failing = shown.releaseParts;
        shown.holdParts = false;
        button('putback', 'f').click();
        await until(form);
        shown.parts = 500;
        failing();
        await wait(10);
        check('Put back… that fails after a later one opened its form: nothing said', at(form()) === 'f' && !/Couldn't read/.test(doc.querySelector('#sciResult').textContent), doc.querySelector('#sciResult').textContent);
        shown.parts = PARTS;
        shown.holdParts = true;
        button('putback', 'e').click();
        await wait(5);
        form().querySelector('[data-keep]').click();
        shown.releaseParts();
        await wait(10);
        check('Put back… answered after another copy\'s form was closed: its form opens', at(form()) === 'e', at(form()));
        shown.holdParts = false;
        form().querySelector('input').click();
        shown.hold = true;
        form().querySelector('[type="submit"]').click();
        await wait(5);
        shown.holdParts = true;
        button('putback', 'f').click(); // its form sent, and not answered yet
        await wait(5);
        shown.list = Object.assign({}, some, { PutBack: request() });
        shown.release();
        await wait(10);
        shown.releaseParts();
        await wait(10);
        check('Put back… answered once something waits to be put back: no form, and what was said stays', !form() && /put back when Jellyfin restarts/.test(doc.querySelector('#sciResult').textContent), at(form()) + ' ' + doc.querySelector('#sciResult').textContent);
        shown.hold = false;
        shown.list = clone(some);
        await wait(5);
        button('putback', 'e').click();
        await wait(5);
        button('delete', 'f').click();
        shown.releaseParts();
        await wait(10);
        check('Put back… answered after a later one, or a Delete… form: they stay', second === 'f' && !form() && at(doc.querySelector('[data-deleteform]')) === 'f' && errors.length === 0, second + ' ' + at(doc.querySelector('[data-deleteform]')) + errors.join());
        close();
    }
    {
        // No answer (the connection dropped, a proxy's 502 or 504), the server having done it all the same: said as it is,
        // beside the list as the server has it now, never as refused.
        for (const status of [0, 504]) {
            const { doc, shown, button, text, errors, close } = await open(some);
            const result = () => text('sciResult');
            shown.refuse = status;
            shown.does = () => { shown.list = without(some, 'e'); };
            button('delete', 'e').click();
            doc.querySelector('[data-deleteform] [type="submit"]').click();
            await until(() => !button('delete', 'e'));
            await wait(5);
            check('Delete, its answer lost (' + status + '): not told as refused, and the list read again', /No answer from the server/.test(result()) && !/wasn't/.test(result()) && !button('delete', 'e'), result());
            shown.parts = PARTS;
            button('putback', 'f').click();
            await until(() => doc.querySelector('[data-putbackform]'));
            doc.querySelector('[data-putbackform] input').click();
            shown.does = () => { shown.list = Object.assign({}, some, { PutBack: request() }); };
            doc.querySelector('[data-putbackform] [type="submit"]').click();
            await until(() => text('sciWaitingText'));
            await wait(5);
            check('Put back, its answer lost (' + status + '): not told as refused, beside what waits', /No answer from the server/.test(result()) && !/wasn't/.test(result()) && /^Waiting for a restart/.test(text('sciWaitingText')), result());
            shown.does = () => { shown.list = some; };
            doc.querySelector('#sciForget').click();
            await until(() => doc.querySelector('#sciWaiting').classList.contains('hide'));
            await wait(5);
            check('Cancel, its answer lost (' + status + '): what waited goes, and it isn\'t told as refused', /No answer from the server/.test(result()) && !/didn't take/.test(result()) && doc.querySelector('#sciWaiting').classList.contains('hide'), result());
            check('no answer (' + status + '): no errors', errors.length === 0, errors.join(' | '));
            close();
        }
    }
    {
        // The connection gone for a while: neither the change nor the list after it answered. What is drawn stays (what
        // waits, with its Cancel; the copies; a form open on another), and is said to be old, beside what was said.
        const { doc, shown, button, text, rows, errors, close } = await open(Object.assign({}, some, { PutBack: request() }));
        const old = () => /may or may not/.test(text('sciResult')) && /open this page again/.test(text('sciResult')) && doc.querySelector('#sciResult').className === 'sciError';
        shown.refuse = 0;
        const list = shown.list;
        shown.list = new Error('down');
        doc.querySelector('#sciForget').click();
        await until(old);
        check('no answer to Cancel, nor to the list: what waits stays, with Cancel, said to be old', old() && /^Waiting for a restart/.test(text('sciWaitingText')) && !doc.querySelector('#sciWaiting').classList.contains('hide') && rows().length === 7, text('sciResult'));
        button('delete', 'e').click();
        doc.querySelector('#sciMake').click();
        await until(() => /new copy/.test(text('sciResult')) && old());
        check('no answer to Back up now, nor to the list: the copies stay, and the form open', old() && rows().length === 8 && !!doc.querySelector('[data-deleteform]'), text('sciResult'));
        doc.querySelector('[data-deleteform] [type="submit"]').click();
        await until(() => /be gone/.test(text('sciResult')) && old());
        check('no answer to Delete, nor to the list: the copies stay', old() && rows().length === 7, text('sciResult'));
        shown.refuse = null;
        shown.list = list;
        doc.querySelector('#sciForget').click();
        await until(() => /^Cancelled/.test(text('sciResult')));
        await wait(5);
        check('answering again: said plainly', !/open this page again/.test(text('sciResult')) && errors.length === 0, text('sciResult') + errors.join(' | '));
        close();
    }
    {
        // Back up now pressed before the list has come, then refused: the list all the same.
        const { w, doc, shown, rows, text, errors, close } = await open({ Folder: FOLDER, Copies: [] });
        shown.list = some;
        shown.holdList = true;
        doc.querySelector('#SciBackupsPage').dispatchEvent(new w.Event('pageshow'));
        await wait(5);
        shown.refuse = 500;
        shown.holdList = false;
        doc.querySelector('#sciMake').click();
        shown.releaseList();
        await until(() => rows().length === 7);
        await wait(5);
        check('Back up now refused before the list had come: the list, and what was said stays', rows().length === 7 && /weren't copied/.test(text('sciResult')) && errors.length === 0, rows().length + ' ' + text('sciResult') + errors.join());
        close();
    }
    {
        // One form's answer leaves another opened since: its ticks, its buttons and the focus in it.
        const { doc, shown, button, text, errors, close } = await open(some);
        const form = () => doc.querySelector('[data-putbackform]');
        shown.parts = PARTS;
        shown.list = without(some, 'e');
        for (const [refuse, first, words] of [[null, 'e', /^Deleted/], [500, 'd', /wasn't deleted/]]) {
            shown.hold = true;
            shown.refuse = refuse;
            button('delete', first).click();
            doc.querySelector('[data-deleteform] [type="submit"]').click();
            await wait(5);
            button('putback', 'f').click();
            await until(form);
            const box = form().querySelector('input');
            box.click();
            box.focus();
            shown.holdList = true; // the list's own answer later: the form is usable until then
            shown.release();
            await wait(10);
            const still = !!form() && doc.activeElement === form().querySelector('input') && form().querySelector('input').checked;
            shown.holdList = shown.hold = false;
            shown.releaseList();
            await wait(10);
            check('a copy\'s answer (' + (refuse || 'deleted') + ') leaves the form opened since on another as it is', still && !!form() && form().querySelector('input').checked && words.test(text('sciResult')), still + ' ' + text('sciResult'));
            if (form()) { form().querySelector('[data-keep]').click(); }
        }
        // Refused, its own form goes at once, not when the list comes.
        shown.refuse = 500;
        button('putback', 'f').click();
        await until(form);
        form().querySelector('input').click();
        shown.holdList = true;
        form().querySelector('[type="submit"]').click();
        await until(() => /Try again/.test(text('sciResult')));
        check('Put back refused: its form goes at once', !form());
        shown.releaseList();
        await wait(5);
        check('forms and late answers: no errors', errors.length === 0, errors.join(' | '));
        close();
    }
    {
        // After a stop: done, done in part, missed.
        const { w, doc, shown, text, errors, close } = await open(Object.assign({}, some, { PutBack: request({ DoneUtc: '2026-12-23T10:00:00Z' }, ['back'], ['failed', 'write'], ['failed', 'gone'], ['back']) }));
        const lines = () => [...doc.querySelectorAll('#sciWaitingText p')].map(p => (p.className === 'sciError' ? '!' : '') + p.textContent);
        check('after the restart: what was put back, when and from which copy, and what wasn\'t, with why', lines().length === 3 && /^Put back .*23.*2026.*: General, Film, from the copy made .*22.*2026.*\.$/.test(lines()[0]) &&
            lines()[1] === '!Not put back: DogEar (it couldn\'t be written: the server\'s log says why).' && lines()[2] === '!Not put back: Old <b> (no longer on this server).' && !doc.querySelector('#sciWaitingText b'), lines().join('\n'));
        check('...nothing to restart for, and it can be dismissed', doc.querySelector('#sciRestart').classList.contains('hide') && text('sciForget').trim() === 'Dismiss');
        shown.refuse = 409; // another administrator asked for something meanwhile
        shown.list = Object.assign({}, some, { PutBack: request() });
        doc.querySelector('#sciForget').click();
        await until(() => /^Waiting for a restart/.test(text('sciWaitingText')));
        await wait(5);
        check('Dismiss on a page that is out of date: which request it showed is sent, and what is there now is shown', shown.calls.join() === 'DELETE Backups/PutBack/r1?done=true' && /had changed on the server/.test(text('sciResult')) && text('sciForget').trim() === 'Cancel', shown.calls.join() + text('sciResult'));
        shown.refuse = null;
        shown.calls.length = 0;
        const again = async more => { shown.list = Object.assign({}, some, { PutBack: more }); doc.querySelector('#SciBackupsPage').dispatchEvent(new w.Event('pageshow')); await wait(10); };
        await again(request({ Missed: true }));
        check('a stop that didn\'t put it back: said, still waiting', lines().length === 2 && /^Waiting for a restart/.test(lines()[0]) && /The server's log says why/.test(lines()[1]) && !doc.querySelector('#sciRestart').classList.contains('hide'), lines().join('\n'));
        await again(request({ Missed: true }, ['back'], ['waiting']));
        check('a stop cut short part of the way: what is back already, and what waits', /^Waiting for a restart: DogEar,/.test(lines()[0]) && /stopped since without/.test(lines()[1]) && lines()[2] === 'Back already: General.', lines().join('\n'));
        await again(request({ DoneUtc: '2026-12-23T10:00:00Z' }, ['back', 'aside'], ['back']));
        check('what the copy made first doesn\'t have: where it was set aside', lines().length === 2 && lines()[1] === `What was there of General isn't in the copy made first, so it was set aside, in ${FOLDER} under “replaced”.`, lines().join('\n'));
        await again(request({ DoneUtc: '2026-12-23T10:00:00Z' }, ['failed', 'keep']));
        check('one not put back because what is there can\'t be kept: said', lines().join() === '!Not put back: General (what is there now couldn\'t be kept first: the server\'s log says why).', lines().join('\n'));
        await again(request({ DoneUtc: '2026-12-23T10:00:00Z' }, ['failed', 'case']));
        check('one named in other capitals than Jellyfin\'s file, asked for before an update of the plugin: said', lines().join() === '!Not put back: General (its file\'s name has other capitals than the one that is read).', lines().join('\n'));
        await again(request({ DoneUtc: '2026-12-23T10:00:00Z' }, ['failed', 'changed']));
        check('one written over after it was put back: said', lines().join() === '!Not put back: General (it was, but was changed again before Jellyfin was up).', lines().join('\n'));
        await again(request());
        // Restart…: the plugin's dialog; without it (turned off, or its script missing), a plain question.
        let dialog = 0, questions = 0;
        w.ServerControlInterface = { openRestartDialog: () => { dialog++; } };
        w.confirm = () => { questions++; return true; };
        doc.querySelector('#sciRestart').click();
        check('Restart…: the plugin\'s dialog', dialog === 1 && questions === 0 && shown.calls.length === 0);
        w.ServerControlInterface = { openRestartDialog: () => false };
        doc.querySelector('#sciRestart').click();
        await until(() => text('sciResult') === 'Restarting now.');
        check('Restart… with the dialog turned off: asked plainly, then sent', questions === 1 && shown.calls.join() === 'POST Restart' && shown.sent === '{"Mode":"now","BootId":"boot-1"}', shown.calls.join());
        for (const [status, words] of [[412, /already restarted/], [409, /already restarting/], [0, /may be restarting/], [502, /may be restarting/], [500, /didn't restart/]]) {
            shown.refuse = status;
            doc.querySelector('#sciRestart').click();
            await until(() => words.test(text('sciResult')));
            check('Restart… refused (' + status + '): said', doc.querySelector('#sciResult').className === 'sciError');
        }
        // Jellyfin restarted since, and the copies can't be read again: refused once, not every time.
        const list = shown.list;
        shown.list = Object.assign({}, list, { BootId: 'boot-1' });
        doc.querySelector('#SciBackupsPage').dispatchEvent(new w.Event('pageshow'));
        await until(() => shown.loading === 0 && !text('sciResult'));
        shown.list = new Error('down');
        shown.refuse = 412;
        shown.answer = { BootId: 'boot-2' };
        doc.querySelector('#sciRestart').click();
        await until(() => /already restarted.*couldn't be read again/.test(text('sciResult')));
        const first = shown.sent;
        const asked = [];
        for (const [status, words] of [[502, /may be restarting/], [null, /^Restarting now\.$/]]) {
            shown.refuse = status;
            doc.querySelector('#sciRestart').click();
            await until(() => words.test(text('sciResult')));
            asked.push(JSON.parse(shown.sent).BootId);
        }
        check('Restart… asked again after a 412, the copies not read since: of the start that refused it, also after an answer lost', first === '{"Mode":"now","BootId":"boot-1"}' && asked.join() === 'boot-2,boot-2', first + ' ' + asked);
        shown.list = list;
        check('after a stop: no errors', errors.length === 0, errors.join(' | '));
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
