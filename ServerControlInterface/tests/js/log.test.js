// The Server log page (logPage.html) in a simulated jellyfin-web dashboard (jsdom), against a fake log: files, entries
// with their details, the level and search filters, Show older, following (and a new day's file), odd answers.
// Run: node log.test.js (jsdom from the repository's node_modules)
'use strict';
const fs = require('fs');
const path = require('path');
const { pageChecks, wait, until, nowUtc, loseFocus } = require('./pages');

const html = fs.readFileSync(path.join(__dirname, '../../Jellyfin.Plugin.ServerControlInterface/Configuration/logPage.html'), 'utf8');
// The page script, which styles its corner card's classes for the whole document, the dashboard's pages included.
const sciJs = fs.readFileSync(path.join(__dirname, '../../Jellyfin.Plugin.ServerControlInterface/Web/sci.js'), 'utf8');

const { check, run, pageWindow, start } = pageChecks();
const ymd = d => d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
const today = 'log_' + ymd(new Date()) + '.log';
const yesterday = 'log_' + ymd(new Date(Date.now() - 86400000)) + '.log';
const tomorrow = 'log_' + ymd(new Date(Date.now() + 86400000)) + '.log';

function entry(offset, level, message, more) {
    return Object.assign({ Offset: offset, Time: '2026-12-07 08:' + String(offset % 60).padStart(2, '0') + ':05.123 +00:00', Level: level, Source: 'ProviderManager',
        FullSource: 'MediaBrowser.Providers.Manager.ProviderManager', Message: message }, more || {});
}

// A fake server: a log of entries at offsets, answering like LogReader.Read. A follow (after=) answers the newest `limit`
// entries from the offset on, with More when it left some out. delay(url) holds an answer back (ms), hold(url) too but
// reads it as the request comes in (an answer older than what was asked after it), onAsk(url) runs as a request comes
// in, failLoads fails every read of the log but a follow. Each entry has its mark (LogEntry.Mark), and an offset asked
// with a mark is answered with Replaced when no such entry is there. A follow names the newest server log, as LogController does
// (the first of files, which are kept newest first).
function makeServer() {
    const log = [entry(0, 'Information', 'Jellyfin version: 12.4.0'), entry(100, 'Debug', 'quiet'), entry(200, 'Error', 'Error downloading image', { Detail: 'System.Net.Http.HttpRequestException: refused\n   at X()' }),
        entry(300, 'Warning', 'Slow start'), entry(400, 'Fatal', 'Database is locked')];
    return {
        files: [{ Name: today, Size: 620000, ModifiedUtc: nowUtc(), Kind: 'server' }, { Name: 'FFmpeg.Transcode-abc.log', Size: 2048, ModifiedUtc: nowUtc(), Kind: 'ffmpeg' },
            { Name: yesterday, Size: 3 * 1048576, ModifiedUtc: new Date(Date.now() - 86400000).toISOString(), Kind: 'server' }],
        log, asked: [], fails: false, limit: 2,
        answer(url) {
            const u = new URL(url);
            this.asked.push(u);
            const held = this.hold ? this.hold(u) : 0;
            const early = held ? this.read(u) : null;
            if (this.onAsk) { this.onAsk(u); }
            if (early) { return wait(held).then(() => early); }
            const ms = this.delay ? this.delay(u) : 0;
            return ms ? new Promise(r => setTimeout(r, ms)).then(() => this.read(u)) : this.read(u);
        },
        // The files as LogReader.FileLine lists them: a day's log with its day and part.
        listed() {
            return this.files.map(f => {
                const m = /^log_(\d{8})(?:_(\d+))?\.log$/.exec(f.Name);
                return m ? Object.assign({ Day: m[1], Part: m[2] ? +m[2] : 0 }, f) : f;
            });
        },
        read(u) {
            if (this.fails) { return Promise.reject(new Error('500')); }
            if (u.pathname.endsWith('/Log/Files')) { return Promise.resolve(this.listed()); }
            const rank = ['Verbose', 'Debug', 'Information', 'Warning', 'Error', 'Fatal'];
            const level = u.searchParams.get('level'), q = (u.searchParams.get('q') || '').toLowerCase();
            const before = u.searchParams.get('before'), after = u.searchParams.get('after'), limit = this.limit;
            if (this.failLoads && after === null) { return Promise.reject(new Error('500')); }
            const log = this.log.map(e => Object.assign({ Mark: 'm' + e.Time + e.Message }, e)), mark = u.searchParams.get('mark');
            const replaced = mark !== null && !log.some(e => e.Offset === +(before || after || u.searchParams.get('last')) && e.Mark === mark);
            let found = log.filter(e => (!level || rank.indexOf(e.Level) >= rank.indexOf(level)) && (!q || (e.Message + e.Source + (e.Detail || '')).toLowerCase().includes(q)));
            if (after !== null) { found = found.filter(e => e.Offset >= +after); }
            if (before !== null) { found = found.filter(e => e.Offset < +before); }
            const page = found.slice(-limit).reverse();
            const last = this.log.length ? this.log[this.log.length - 1].Offset : 0;
            const listed = this.listed();
            // LogReader.Newest: a day's log when there is one, else the one followed until another was written a minute later.
            const servers = listed.filter(f => f.Kind === 'server'), followed = servers.find(f => f.Name === u.searchParams.get('file'));
            const first = servers.find(f => f.Day) || (followed && new Date(servers[0].ModifiedUtc) - new Date(followed.ModifiedUtc) < 60000 ? followed : servers[0]);
            const newest = after === null || !first ? null : first.Name;
            return Promise.resolve({ File: u.searchParams.get('file'), Entries: page, More: found.length > limit, Last: last, LastMark: log.length ? log[log.length - 1].Mark : null, Replaced: replaced,
                Size: this.log.length ? last + 50 + (this.log[this.log.length - 1].Detail || '').length : 0, Cut: after === null && !!this.cut, Newest: newest });
        }
    };
}

async function open(server) {
    const w = pageWindow(html, 'ServerControlLog');
    const shown = { loading: 0 };
    w.SCI_TEST_LOG_EVERY = 40;
    w.Dashboard = { showLoadingMsg: () => { shown.loading++; }, hideLoadingMsg: () => { shown.loading--; } };
    w.ApiClient = { getUrl: p => 'http://srv/' + p, getJSON: url => server.answer(url).then(x => JSON.parse(JSON.stringify(x))) };
    const errors = await start(w, 'SciLogPage');
    const pageEl = w.document.querySelector('#SciLogPage');
    const doc = w.document;
    return { w, doc, shown, errors, rows: () => [...doc.querySelectorAll('#sciEntries tbody tr')], close: () => { pageEl.dispatchEvent(new w.Event('pagehide')); setTimeout(() => w.close(), 80); } };
}
const asked = (server, name) => server.asked.filter(u => u.pathname.endsWith('/Log')).map(u => u.searchParams.get(name));
// The messages shown, those marked as new with a star.
const marked = rows => rows().map(r => r.querySelector('.sciMessage').textContent + (r.classList.contains('sciNew') ? '*' : '')).join('|');
const follows = server => asked(server, 'after').filter(a => a !== null);

run(async () => {
    {
        const server = makeServer();
        const { w, doc, shown, errors, rows, close } = await open(server);
        const options = [...doc.querySelectorAll('#sciFile option')].map(o => o.textContent);
        check('files: days in words with sizes, conversions apart, today picked', options.join('|') === 'Today (605 KB)|Yesterday (3.0 MB)|FFmpeg.Transcode-abc.log (2 KB)' &&
            doc.querySelector('#sciFile').value === today && doc.querySelectorAll('#sciFile optgroup').length === 2, options.join('|'));
        check('entries: the newest page, newest first', rows().length === 2 && /Database is locked/.test(rows()[0].textContent) && /Slow start/.test(rows()[1].textContent));
        check('entries: the log\'s time, levels as words (fatal in error text, warning with a dot)', /08:40:05/.test(rows()[0].textContent) && rows()[0].querySelector('.sciError').textContent === 'Fatal' &&
            !!rows()[1].querySelector('.sciDot') && /Warning/.test(rows()[1].textContent));
        check('entries: where, short, the full name as its tip', rows()[0].querySelector('[title="MediaBrowser.Providers.Manager.ProviderManager"]').textContent === 'ProviderManager');
        check('phone labels on each cell after the first', rows()[0].querySelectorAll('.sciLabel').length === 3);
        const timeClass = rows()[0].cells[0].querySelector('span:not(.sciLabel)').className;
        check('the time\'s class isn\'t one the page script styles for the whole document (its card\'s sciTime)', timeClass === 'sciLogTime' &&
            !new RegExp('\\.' + timeClass + '\\b').test(sciJs), timeClass);
        check('summary: newest, and Show older offered', /^The newest 2 entries\./.test(doc.querySelector('#sciSummary').textContent) && !doc.querySelector('#sciOlder').classList.contains('hide'));
        check('design: Show older is a button-link', doc.querySelector('#sciOlder').classList.contains('button-link') && !doc.querySelector('#sciOlder').classList.contains('raised'));
        check('the file as it is: Jellyfin\'s own Logs page', doc.querySelector('#sciRaw').getAttribute('href') === '#/dashboard/logs/' + today);
        check('follow offered for today\'s log', !doc.querySelector('#sciFollow').disabled);
        doc.querySelector('#sciOlder').click();
        await wait(20);
        check('Show older: asks before the last one shown, adds below', asked(server, 'before').pop() === '300' && rows().length === 4 && /Error downloading image/.test(rows()[2].textContent));
        const details = rows()[2].querySelector('details.sciDetail');
        check('details: an exception under a Details toggle', !!details && details.querySelector('summary.button-link').textContent === 'Details' && /HttpRequestException: refused\n   at X\(\)/.test(details.querySelector('pre').textContent));
        check('debug faded', !!rows()[3].querySelector('.sciNothing'));
        doc.querySelector('#sciLevel').value = 'Warning';
        doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
        await wait(20);
        check('level: asked of the server, the page starts again', asked(server, 'level').pop() === 'Warning' && rows().length === 2 && /warnings and errors/.test(doc.querySelector('#sciSummary').textContent));
        doc.querySelector('#sciSearch').value = 'image';
        doc.querySelector('#sciSearch').dispatchEvent(new w.Event('input'));
        await wait(100);
        check('search: waits for typing to pause', asked(server, 'q').pop() !== 'image');
        await wait(400);
        check('search: then asks, with the level', asked(server, 'q').pop() === 'image' && rows().length === 1 && /: warnings and errors, matching "image"\./.test(doc.querySelector('#sciSummary').textContent), doc.querySelector('#sciSummary').textContent);
        doc.querySelector('#sciSearch').value = 'nothing like it';
        doc.querySelector('#sciSearch').dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter' }));
        await wait(20);
        check('search: Enter at once; nothing found says so', asked(server, 'q').pop() === 'nothing like it' && rows().length === 0 && /^No entries: warnings and errors, matching "nothing like it"\./.test(doc.querySelector('#sciSummary').textContent));
        check('spinner gone, no errors', shown.loading === 0 && errors.length === 0, errors.join(' | '));
        check('design: colours only from Jellyfin\'s theme', !/style="[^"]*color/.test(html) &&
            (html.match(/#[0-9a-fA-F]{6}\b|rgba?\(/g) || []).length === (html.match(/var\(--jf-palette-[\w-]+, (#[0-9a-fA-F]{6}|rgba?\()/g) || []).length);
        check('design: one style block scoped under the page id', (html.match(/<style>/g) || []).length === 1 &&
            html.split('<style>')[1].split('</style>')[0].split('\n').filter(l => /\{/.test(l) && !/@media/.test(l)).every(l => /#SciLogPage/.test(l)));
        doc.querySelector('#sciFile').value = yesterday;
        doc.querySelector('#sciFile').dispatchEvent(new w.Event('change'));
        await wait(20);
        check('another day: no following, its own link', doc.querySelector('#sciFollow').disabled && asked(server, 'file').pop() === yesterday && doc.querySelector('#sciRaw').getAttribute('href') === '#/dashboard/logs/' + yesterday);
        close();
    }
    {
        // The folder's other files (an app's uploaded log, newer than today's): listed apart, never picked for Jellyfin's.
        const server = makeServer();
        server.files.unshift({ Name: 'upload_Jellyfin Android_2.7.3_20261219083000_abc.log', Size: 4096, ModifiedUtc: new Date(Date.now() + 1000).toISOString(), Kind: 'other' });
        const { doc, errors, close } = await open(server);
        const groups = [...doc.querySelectorAll('#sciFile optgroup')].map(g => g.label + ': ' + [...g.querySelectorAll('option')].map(o => o.value).join(','));
        check('files: others listed in a group of their own, today still picked', groups.length === 3 && groups[2] === 'Other: upload_Jellyfin Android_2.7.3_20261219083000_abc.log' &&
            doc.querySelector('#sciFile').value === today && errors.length === 0, groups.join(' | '));
        close();
    }
    {
        // A file of anyone's that the server counts as Jellyfin's (a tool's log, written since): today's log still picked.
        const server = makeServer();
        server.files.unshift({ Name: 'mytool.log', Size: 512, ModifiedUtc: new Date(Date.now() + 1000).toISOString(), Kind: 'server' });
        const { doc, errors, close } = await open(server);
        check('files: a day\'s log picked over a newer file with no day', doc.querySelector('#sciFile').value === today && !doc.querySelector('#sciFollow').disabled && errors.length === 0,
            doc.querySelector('#sciFile').value);
        close();
    }
    {
        // Following: new entries at the top, marked; the last one read again, replaced rather than repeated.
        const server = makeServer();
        const { w, doc, errors, rows, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(20);
        server.log[4].Detail = 'grew';
        server.log.push(entry(500, 'Error', 'New error'));
        await wait(80);
        check('follow: asks from the last entry read', asked(server, 'after').includes('400'), asked(server, 'after').join(','));
        check('follow: the new entry on top, marked; the grown one replaced, not repeated', /New error/.test(rows()[0].textContent) && rows()[0].classList.contains('sciNew') &&
            rows().filter(r => /Database is locked/.test(r.textContent)).length === 1 && !rows()[1].classList.contains('sciNew') && /grew/.test(rows()[1].textContent), rows().map(r => r.textContent.slice(0, 40)).join(' / '));
        check('follow: says so', /Following: new entries come in at the top\./.test(doc.querySelector('#sciSummary').textContent));
        // A new day: the server starts tomorrow's file; following moves to it.
        server.files.unshift({ Name: tomorrow, Size: 1024, ModifiedUtc: new Date(Date.now() + 1000).toISOString(), Kind: 'server' });
        server.log = [entry(0, 'Information', 'A new day')];
        await wait(150);
        check('follow: a new day\'s file takes over', doc.querySelector('#sciFile').value === tomorrow && /A new day/.test(rows()[0].textContent), doc.querySelector('#sciFile').value);
        doc.querySelector('#sciFollow').checked = false;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        const n = server.asked.length;
        await wait(120);
        check('follow off: no more asking, marks gone', server.asked.length === n && !doc.querySelector('.sciNew'));
        check('follow: no errors', errors.length === 0, errors.join(' | '));
        close();
    }
    {
        // Following draws only what changed: what it shows is what the whole list read again shows (a new entry, the last
        // one grown, the marks), and new entries come into an empty file's page.
        const server = makeServer();
        server.limit = 10;
        const { w, doc, errors, rows, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(20);
        server.log[4].Detail = 'grew';
        server.log.push(entry(500, 'Error', 'New error'));
        await until(() => rows().length === 6);
        server.log.push(entry(510, 'Warning', 'Newer'));
        await until(() => rows().length === 7);
        await wait(60);
        const followed = doc.querySelector('#sciEntries').innerHTML;
        doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
        await wait(20);
        check('follow: the rows drawn as the whole list read again draws them', rows().length === 7 && rows()[0].classList.contains('sciNew') &&
            doc.querySelector('#sciEntries').innerHTML === followed && errors.length === 0, rows().map(r => r.textContent.slice(0, 20) + ':' + r.className).join(' / '));
        close();
    }
    {
        const server = makeServer();
        server.log = [];
        const { w, doc, errors, rows, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(20);
        server.log.push(entry(0, 'Information', 'First line'), entry(100, 'Error', 'Second line'));
        await until(() => rows().length === 2);
        check('follow: an empty file\'s first entries drawn, marked', rows().length === 2 && /Second line/.test(rows()[0].textContent) && rows()[0].classList.contains('sciNew') &&
            /^2 entries\./.test(doc.querySelector('#sciSummary').textContent) && errors.length === 0, doc.querySelector('#sciSummary').textContent);
        close();
    }
    for (const slow of [0, 100]) { // its answer slower than the next follow, too
        // Another file picked while following: following begins again in it, so what was in it before isn't marked as new.
        const server = makeServer();
        server.files = ['a.log', 'b.log'].map(Name => ({ Name, Size: 5000, ModifiedUtc: nowUtc(), Kind: 'server' })); // named one's own way
        const logs = { 'a.log': [entry(20, 'Information', 'In a')], 'b.log': [entry(1000, 'Error', 'In b'), entry(2000, 'Error', 'Also in b')] };
        const read = server.read;
        server.read = function (u) { this.log = logs[u.searchParams.get('file')] || this.log; return read.call(this, u); };
        const { w, doc, errors, rows, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(100); // following has begun in it
        server.delay = u => u.searchParams.get('file') === 'b.log' && !u.searchParams.has('after') ? slow : 0;
        doc.querySelector('#sciFile').value = 'b.log';
        doc.querySelector('#sciFile').dispatchEvent(new w.Event('change'));
        await until(() => rows().length === 2);
        const before = marked(rows);
        logs['b.log'].push(entry(3000, 'Error', 'New in b'));
        await until(() => /New in b/.test(marked(rows)));
        check('follow, another file picked (' + slow + ' ms to read): only what is written after that is marked', doc.querySelector('#sciFollow').checked && before === 'Also in b|In b' && marked(rows) === 'New in b*|Also in b|In b' && errors.length === 0, before + ' / ' + marked(rows));
        close();
    }
    {
        // The followed file cut back in place (copied away and emptied, or replaced by a shorter one): the server answers
        // nothing from past its end, and the list is read again, so none of the gone entries stays on the page.
        const server = makeServer();
        const { w, doc, errors, rows, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(20);
        server.log = server.log.slice(0, 4);
        await wait(120);
        const texts = () => rows().map(r => r.querySelector('.sciMessage').textContent).join('|');
        check('follow, the file cut back: the list read again, the gone entry not left', texts() === 'Slow start|Error downloading image' &&
            doc.querySelector('#sciFollow').checked, texts());
        // Following begins again in it, as in a new day's file: what is written after is marked, also once read again.
        server.log.push(entry(310, 'Error', 'After the cut'));
        await until(() => /After the cut/.test(texts()));
        doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
        await wait(20);
        check('follow, the file cut back: what is written after it marked, also when the list is read again', marked(rows) === 'After the cut*|Slow start', marked(rows));
        server.log = [];
        await wait(120);
        check('follow, the file emptied: says so, nothing of the old list, Show older gone', rows().length === 0 && doc.querySelector('#sciSummary').textContent === 'The file is empty.' &&
            doc.querySelector('#sciOlder').classList.contains('hide') && errors.length === 0, texts() + ' / ' + doc.querySelector('#sciSummary').textContent);
        close();
    }
    {
        // A file of one entry emptied while followed: the answer from its only entry's offset says nothing new (no entry,
        // the same Last), but that its entry is gone, so the list is read again.
        const server = makeServer();
        server.log = [entry(0, 'Information', 'Only line')];
        const { w, doc, errors, rows, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(20);
        server.log = [];
        await wait(120);
        check('follow, a file of one entry emptied: read again, says so', rows().length === 0 && doc.querySelector('#sciSummary').textContent === 'The file is empty.' &&
            errors.length === 0, rows().length + ' / ' + doc.querySelector('#sciSummary').textContent);
        close();
    }
    {
        // The followed file replaced by a larger one, and a page's older part asked of a file replaced since: nothing of the
        // new file is put onto the old one's entries, and following begins again in it.
        const server = makeServer();
        const { w, doc, errors, rows, close } = await open(server);
        const other = what => [0, 90, 210, 330, 450, 570].map((o, i) => entry(o, 'Information', what + ' ' + i));
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(60);
        server.log = other('Second');
        await until(() => /Second 5/.test(marked(rows)), 500);
        check('follow, a larger file put in its place: read again, nothing of the first left, nothing marked', marked(rows) === 'Second 5|Second 4' && doc.querySelector('#sciFollow').checked, marked(rows));
        server.log.push(entry(690, 'Error', 'Written since'));
        await until(() => /Written since/.test(marked(rows)), 500);
        check('follow, a larger file put in its place: what is written in it since is marked', marked(rows) === 'Written since*|Second 5|Second 4', marked(rows));
        doc.querySelector('#sciFollow').checked = false;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        server.log = other('Third');
        doc.querySelector('#sciOlder').click();
        await wait(20);
        check('Show older, another file put in its place since: read again rather than added below the first', marked(rows) === 'Third 5|Third 4' && !doc.querySelector('#sciOlder').disabled && errors.length === 0, marked(rows));
        close();
    }
    {
        // The summary in the search box's pause, or while a level's list is out: what is shown is still the list before, so
        // it is told by that one's filters, also as Show older and following add to it.
        const server = makeServer();
        const { w, doc, errors, rows, close } = await open(server);
        const said = () => rows().length + ' ' + doc.querySelector('#sciSummary').textContent;
        doc.querySelector('#sciSearch').value = 'image';
        doc.querySelector('#sciSearch').dispatchEvent(new w.Event('input'));
        doc.querySelector('#sciOlder').click();
        await wait(20);
        const pause = said();
        await wait(450);
        const then = said();
        server.delay = () => 60;
        doc.querySelector('#sciLevel').value = 'Error';
        doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
        doc.querySelector('#sciFollow').checked = false;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        check('summary: by the filters of the list shown, not by words typed or a level picked since', pause === '4 The newest 4 entries.' && then === '1 1 entry: matching "image".' && said() === then &&
            errors.length === 0, [pause, then, said()].join(' / '));
        close();
    }
    {
        // The log's drive doesn't answer (LogController's 504), or a proxy gave up on it: says so, and following reads it
        // once it answers again.
        const server = makeServer();
        const { w, doc, errors, rows, close } = await open(server);
        const read = server.read;
        server.read = () => Promise.reject({ status: 504 });
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(20);
        const said = doc.querySelector('#sciEntries').textContent;
        server.read = read;
        await until(() => rows().length === 2, 500);
        check('a drive that doesn\'t answer: says so; read once it does, following', said === 'Couldn\'t read the log: the log\'s drive or share may be slow, or not answering.' && rows().length === 2, said);
        server.read = () => Promise.reject({ status: 504 });
        doc.querySelector('#SciLogPage').dispatchEvent(new w.Event('pageshow'));
        await wait(20);
        check('a drive that doesn\'t answer: says so of the files too', doc.querySelector('#sciEntries').textContent === 'Couldn\'t list the log files: the log\'s drive or share may be slow, or not answering.' &&
            errors.length === 0, doc.querySelector('#sciEntries').textContent);
        close();
    }
    {
        // The same while a list is shown: Show older and the summary of a list followed say so, until it answers again.
        const server = makeServer();
        const { doc, w, errors, rows, close } = await open(server);
        const read = server.read, said = () => doc.querySelector('#sciSummary').textContent;
        server.read = () => Promise.reject({ status: 504 });
        doc.querySelector('#sciOlder').click();
        await wait(20);
        const older = doc.querySelector('#sciOlderFailed').textContent;
        server.read = read;
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(20);
        server.read = () => Promise.reject({ status: 504 });
        await until(() => /not answering/.test(said()), 500);
        const silent = said(), before = follows(server).length;
        server.read = () => Promise.reject({ status: 503 });
        await until(() => follows(server).length >= before + 3, 500);
        const restarting = said();
        server.read = read;
        await until(() => !/not answering/.test(said()), 500);
        check('Show older, a drive that doesn\'t answer: says so', older === 'Couldn\'t read older entries: the log\'s drive or share may be slow, or not answering. Try again.', older);
        check('follow, a drive that doesn\'t answer: the summary says so, the rows stay, until it answers', silent === 'The newest 2 entries. Following: the log\'s drive or share may be slow, or not answering.' &&
            restarting === silent && said() === 'The newest 2 entries. Following: new entries come in at the top.' && rows().length === 2 && errors.length === 0, [silent, restarting, said()].join(' / '));
        close();
    }
    {
        // Followed, the log can't be read (LogController's 500): says so, the rows staying. Then its file gone (404): the newest.
        const server = makeServer();
        const { doc, w, errors, rows, close } = await open(server);
        const read = server.read, said = () => doc.querySelector('#sciSummary').textContent;
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(20);
        server.read = () => Promise.reject({ status: 500 });
        await until(() => /can't be read/.test(said()), 500);
        check('follow, the log can\'t be read: says so', said() === 'The newest 2 entries. Following: the log can\'t be read now.' && rows().length === 2, said());
        // A proxy's own 404 (Jellyfin restarting behind it), then the folder away with its share: the rows stay.
        server.read = () => Promise.reject({ status: 404 });
        const before = follows(server).length;
        await until(() => follows(server).length >= before + 3, 500);
        server.read = u => Promise.resolve(u.searchParams.get('after') ? { Gone: true, Newest: null, Entries: [] } : []);
        const away = follows(server).length;
        await until(() => follows(server).length >= away + 3, 500);
        check('follow, its folder away, or a proxy\'s 404: the rows stay, still following', rows().length === 2 && doc.querySelector('#sciFollow').checked && / can't be read now\.$/.test(said()), said());
        server.files = [{ Name: tomorrow, Size: 300, ModifiedUtc: nowUtc(), Kind: 'server' }];
        server.read = function (u) { return u.searchParams.get('file') === today ? Promise.resolve({ Gone: true, Newest: tomorrow, Entries: [] }) : read.call(this, u); };
        await until(() => doc.querySelector('#sciFile').value === tomorrow && rows().length === 2, 500);
        check('follow, its file deleted: on to the newest, still following', doc.querySelector('#sciFile').value === tomorrow && doc.querySelector('#sciFollow').checked && !/\*/.test(marked(rows)) && /Following: new entries/.test(said()) && errors.length === 0, said());
        close();
    }
    {
        // A file whose size can't be read: listed, and today's still.
        const server = makeServer();
        server.files[0] = Object.assign({}, server.files[0], { Size: null, ModifiedUtc: null });
        const { doc, errors, close } = await open(server);
        const options = [...doc.querySelectorAll('#sciFile option')].map(o => o.textContent);
        check('files: today\'s, its size not known: today still', options.join('|') === 'Today (can\'t be read now)|Yesterday (3.0 MB)|FFmpeg.Transcode-abc.log (2 KB)' && doc.querySelector('#sciFile').value === today && !doc.querySelector('#sciFollow').disabled && errors.length === 0, options.join('|'));
        close();
    }
    {
        // The list read again (a level picked) before following met the file put in the other's place: nothing in it is new.
        const server = makeServer();
        server.limit = 9;
        const { doc, w, errors, rows, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await until(() => follows(server).length > 0, 500);
        server.log.splice(0, 9, entry(0, 'Error', 'Other one'), entry(900, 'Error', 'Other two'));
        doc.querySelector('#sciLevel').value = 'Error';
        doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
        await until(() => /Other two/.test(marked(rows)), 500);
        const first = marked(rows);
        await wait(100);
        server.log.push(entry(1000, 'Error', 'Other three'));
        await until(() => /Other three/.test(marked(rows)), 500);
        check('the file replaced, the list read again before following met it: only what comes since is marked', first === 'Other two|Other one' && marked(rows) === 'Other three*|Other two|Other one' && errors.length === 0, first + ' / ' + marked(rows));
        close();
    }
    {
        // Followed from an empty file on: its first entry is new, also once the list is read again.
        const server = makeServer();
        server.log.length = 0;
        const { doc, w, errors, rows, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await until(() => follows(server).length > 0, 500);
        server.log.push(entry(0, 'Error', 'The first'), entry(120, 'Error', 'The second'));
        await until(() => rows().length === 2, 500);
        doc.querySelector('#sciLevel').value = 'Error';
        doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
        await until(() => asked(server, 'level').includes('Error'), 500);
        await wait(20);
        check('follow from an empty file, then a level picked: its first entry stays marked', marked(rows) === 'The second*|The first*' && errors.length === 0, marked(rows));
        close();
    }
    {
        // A conversion's log deleted, on a server with no log of its own in the folder: gone all the same. Before that, Show
        // older: the file grew past what is read of it, and its end is no beginning.
        const server = makeServer();
        server.files = [server.files[1]];
        const { doc, w, errors, close } = await open(server);
        const read = server.read, said = () => doc.querySelector('#sciSummary').textContent;
        const before = said();
        server.read = () => Promise.resolve({ Entries: [], More: false, Cut: true });
        doc.querySelector('#sciOlder').click();
        await wait(20);
        check('Show older, the file now too large to be read whole: says so', !/64 MB/.test(before) && /only its last 64 MB are read\.$/.test(said()), before + ' / ' + said());
        server.read = read;
        doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
        await wait(20);
        server.read = () => Promise.resolve({ Gone: true, Newest: null, Entries: [] });
        doc.querySelector('#sciOlder').click();
        await wait(20);
        const older = doc.querySelector('#sciOlderFailed').textContent;
        doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
        await wait(20);
        check('the file deleted, no log of the server\'s there: both say so', older === 'That log file isn\'t there any more.' && doc.querySelector('#sciEntries').textContent === older && errors.length === 0, older + ' / ' + doc.querySelector('#sciEntries').textContent);
        close();
    }
    {
        // The list read (a level picked) after its file was deleted, the follow before it failed: on to the newest. Without
        // Follow it is said, and by Show older too.
        for (const following of [true, false]) {
            const server = makeServer();
            const { doc, w, errors, rows, close } = await open(server);
            const read = server.read;
            doc.querySelector('#sciFollow').checked = following;
            server.files = [{ Name: tomorrow, Size: 300, ModifiedUtc: nowUtc(), Kind: 'server' }];
            server.read = function (u) { return u.searchParams.get('file') === today ? Promise.resolve({ Gone: true, Newest: tomorrow, Entries: [] }) : read.call(this, u); };
            doc.querySelector('#sciOlder').click();
            await wait(20);
            const older = doc.querySelector('#sciOlderFailed').textContent;
            doc.querySelector('#sciLevel').value = 'Error';
            doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
            await wait(100);
            const shown = doc.querySelector('#sciFile').value + ' ' + rows().length + ' ' + doc.querySelector('#sciEntries .sciError').textContent;
            check('the file deleted, the list read again' + (following ? ', following: on to the newest' : ': says so') + '; Show older says so', older === 'That log file isn\'t there any more.' &&
                (following ? doc.querySelector('#sciFile').value === tomorrow && rows().length === 2 : /^log_\d+\.log 0 That log file isn't there any more\.$/.test(shown)) && errors.length === 0, older + ' / ' + shown);
            close();
        }
    }
    {
        // Followed with nothing found: says so too.
        const server = makeServer();
        const { doc, w, errors, close } = await open(server);
        const said = () => doc.querySelector('#sciSummary').textContent;
        doc.querySelector('#sciSearch').value = 'nothing like it';
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(20);
        server.read = () => Promise.reject({ status: 504 });
        await until(() => /not answering/.test(said()), 500);
        check('follow with no entries, a drive that doesn\'t answer: says so', said() === 'No entries: matching "nothing like it". Following: the log\'s drive or share may be slow, or not answering.' && errors.length === 0, said());
        close();
    }
    {
        // The files couldn't be listed as the page opened: a level picked since lists them again, rather than say there are none.
        const server = makeServer();
        server.fails = true;
        const { doc, w, errors, rows, close } = await open(server);
        await wait(20);
        server.fails = false;
        doc.querySelector('#sciLevel').value = 'Error';
        doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
        await until(() => rows().length === 2, 500);
        check('the files failed to be listed: a level picked lists them again', doc.querySelector('#sciFile').value === today && rows().length === 2 && errors.length === 0, doc.querySelector('#sciEntries').textContent + doc.querySelector('#sciSummary').textContent);
        close();
    }
    {
        // A level picked while the files are still being listed: one listing, and the file picked once it is there stays.
        const server = makeServer();
        server.delay = u => u.pathname.endsWith('/Log/Files') ? 60 : 0;
        const { doc, w, errors, rows, close } = await open(server);
        doc.querySelector('#sciLevel').value = 'Error';
        doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
        const meanwhile = doc.querySelector('#sciSummary').textContent;
        await until(() => rows().length === 2, 500);
        doc.querySelector('#sciFile').value = yesterday;
        doc.querySelector('#sciFile').dispatchEvent(new w.Event('change'));
        await wait(150);
        check('a level picked while the files are listed: not "No log files.", listed once, with it; the file picked then stays', meanwhile === '' && server.asked.filter(u => u.pathname.endsWith('/Log/Files')).length === 1 &&
            asked(server, 'level').every(l => l === 'Error') && doc.querySelector('#sciFile').value === yesterday && errors.length === 0, meanwhile + ' / ' + doc.querySelector('#sciFile').value);
        close();
    }
    {
        // Words typed in the search box while following: until their list is read (after the pause in typing), the list
        // shown is still followed as it was read, so nothing asked with the new words is put onto it.
        const server = makeServer();
        const { w, doc, errors, rows, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(60);
        const n = server.asked.length;
        doc.querySelector('#sciSearch').value = 'zzz';
        doc.querySelector('#sciSearch').dispatchEvent(new w.Event('input'));
        await wait(300);
        const typed = server.asked.slice(n).filter(u => u.pathname.endsWith('/Log'));
        const early = typed.filter(u => u.searchParams.get('q') === 'zzz').length, followed = typed.filter(u => u.searchParams.has('after') && !u.searchParams.get('q')).length;
        await wait(250);
        check('follow while words are typed: followed as it was read until they are, then their list', early === 0 && followed >= 3 && rows().length === 0 &&
            /^No entries: matching "zzz"\./.test(doc.querySelector('#sciSummary').textContent) &&
            server.asked.slice(n).some(u => u.searchParams.has('after') && u.searchParams.get('q') === 'zzz') && errors.length === 0,
            early + ' / ' + followed + ' / ' + doc.querySelector('#sciSummary').textContent);
        close();
    }
    {
        // A filter set while following, a follow sent while its list was being read and answering after it: that follow,
        // asked with the list shown before, isn't put onto the new one (no debug entry in a list of errors).
        const server = makeServer();
        server.log.push(entry(500, 'Debug', 'Debug at the end'));
        const { w, doc, errors, rows, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(60);
        let changed = false;
        server.delay = u => !u.pathname.endsWith('/Log') ? 0 : u.searchParams.has('after') ? 200 : 300;
        server.onAsk = u => {
            if (!changed && u.searchParams.has('after')) {
                changed = true;
                setTimeout(() => {
                    doc.querySelector('#sciLevel').value = 'Error';
                    doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
                }, 0);
            }
        };
        await until(() => changed);
        await wait(700);
        const texts = rows().map(r => r.querySelector('.sciMessage').textContent).join('|');
        check('a filter set while following, a follow sent before its list answered: not put onto it', changed && texts === 'Database is locked|Error downloading image' &&
            errors.length === 0, texts);
        close();
    }
    {
        // Two follows out at once (one slow from before the list was read again answers between them, so a second goes
        // while the first of the new list's is out), the newer, read after the last entry grew, answering first: the
        // older one's smaller file isn't taken for a cut (the list not read again, its marks kept), nor its shorter entry
        // put back.
        const server = makeServer();
        const { w, doc, errors, rows, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(20);
        server.log.push(entry(500, 'Error', 'New since following'));
        await until(() => rows()[0] && /New since following/.test(rows()[0].textContent));
        const plan = [[0, 300], [400, 0], [0, 20]]; // each follow asked next: held (read as asked) or delayed (read as answered), ms
        let delay = 0, asks = 0, reads = 0;
        server.hold = u => {
            if (!u.searchParams.has('after')) { return 0; }
            const p = plan.shift() || [0, 0];
            delay = p[1];
            return p[0];
        };
        server.delay = u => u.searchParams.has('after') ? delay : 0;
        server.onAsk = u => {
            if (u.pathname.endsWith('/Log') && !u.searchParams.has('after')) { reads++; }
            if (!u.searchParams.has('after')) { return; }
            asks++;
            if (asks === 1) { setTimeout(() => doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change')), 0); }
            if (asks === 3) { server.log[server.log.length - 1].Detail = 'System.Exception: grew\n   at Z()'; }
        };
        await until(() => asks >= 4, 1500);
        await wait(300);
        const top = rows()[0];
        check('two follows out, the newer answering first after the last entry grew: no read again, the mark and the grown entry kept', asks >= 4 && reads === 1 &&
            !!top && /New since following/.test(top.textContent) && top.classList.contains('sciNew') && /grew/.test(top.textContent) && errors.length === 0,
            asks + ' / ' + reads + ' / ' + (top && top.textContent.slice(0, 60) + ':' + top.className));
        close();
    }
    {
        // Following a quiet log: the rows shown stay the same (an open Details stays open, the place read too), and a new
        // entry comes in on top of them.
        const server = makeServer();
        server.log[4].Detail = 'System.Exception: locked\n   at Y()';
        const { w, doc, errors, rows, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(20);
        const before = rows();
        before[0].querySelector('details').open = true;
        const touched = [];
        const watch = new w.MutationObserver(records => records.forEach(r => touched.push(r.type + ':' + (r.target.id || r.target.nodeName))));
        watch.observe(doc.querySelector('#SciLogPage'), { subtree: true, childList: true, attributes: true, characterData: true });
        const n = follows(server).length;
        await until(() => follows(server).length >= n + 3);
        await wait(10);
        check('follow, nothing new: the rows shown stay (an open Details stays open)', follows(server).length >= n + 3 && rows().length === 2 &&
            rows().every((r, i) => r === before[i]) && rows()[0].querySelector('details').open, follows(server).length - n + ' / ' + rows().map((r, i) => r === before[i]).join(','));
        watch.takeRecords().forEach(r => touched.push(r.type + ':' + (r.target.id || r.target.nodeName)));
        watch.disconnect();
        // The answer is the same as the last (its size and last entry): nothing is drawn, not even the summary again.
        check('follow, nothing new: nothing on the page is drawn again', touched.length === 0, touched.slice(0, 6).join(', '));
        server.log.push(entry(500, 'Error', 'New error'));
        await until(() => rows().length === 3);
        check('follow, a new entry: on top, marked, the rows below the same (an open Details stays open)', rows().length === 3 && /New error/.test(rows()[0].textContent) &&
            rows()[0].classList.contains('sciNew') && rows()[1] === before[0] && rows()[2] === before[1] && rows()[1].querySelector('details').open && errors.length === 0,
            rows().map(r => r.textContent.slice(0, 20)).join(' / '));
        close();
    }
    {
        // Follow turned off: the marks are taken off the rows shown, which stay as they are (an open Details stays open,
        // the place read too), rather than the whole list drawn again; the table is then what a full draw shows.
        const server = makeServer();
        server.log[4].Detail = 'System.Exception: locked\n   at Y()';
        const { w, doc, errors, rows, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(20);
        server.log.push(entry(500, 'Error', 'New error'));
        await until(() => rows().length === 3);
        const before = rows();
        before[1].querySelector('details').open = true;
        const marked = !!before[0].classList.contains('sciNew');
        doc.querySelector('#sciFollow').checked = false;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        const kept = rows().length === 3 && rows().every((r, i) => r === before[i]) && before[1].querySelector('details').open;
        const unmarked = !doc.querySelector('#sciEntries .sciNew') && !/Following/.test(doc.querySelector('#sciSummary').textContent);
        before[1].querySelector('details').open = false;
        const shown = doc.querySelector('#sciEntries').innerHTML;
        server.limit = 3;
        doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
        await wait(20);
        check('follow off: the marks taken off the rows shown, which stay (an open Details stays open), as a full draw shows them', marked && kept && unmarked &&
            doc.querySelector('#sciEntries').innerHTML === shown && errors.length === 0, marked + ' / ' + kept + ' / ' + unmarked + ' / ' + rows().map(r => r.textContent.slice(0, 20) + ':' + r.className).join(' / '));
        close();
    }
    {
        // Follow turned off while a follow request is out (a slow server): its answer isn't merged, so nothing new comes in
        // marked after the marks went.
        const server = makeServer();
        const { w, doc, errors, rows, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(20);
        let off = false;
        server.delay = u => u.searchParams.has('after') ? 60 : 0;
        server.onAsk = u => {
            if (!off && u.searchParams.has('after')) {
                off = true;
                server.log.push(entry(500, 'Error', 'New error'));
                doc.querySelector('#sciFollow').checked = false;
                doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
            }
        };
        await wait(200);
        check('follow off while a follow request is out: its answer not merged (no new row, nothing marked)', off && !rows().some(r => /New error/.test(r.textContent)) &&
            !doc.querySelector('.sciNew') && !/Following/.test(doc.querySelector('#sciSummary').textContent) && errors.length === 0,
            rows().map(r => r.textContent.slice(0, 20) + ':' + r.className).join(' / '));
        close();
    }
    {
        // Follow turned off while the files are listed after a follow answer, a new day's file begun meanwhile: the file shown
        // stays, and the new one isn't read.
        const server = makeServer();
        const { w, doc, errors, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(20);
        server.files.unshift({ Name: tomorrow, Size: 1024, ModifiedUtc: new Date(Date.now() + 1000).toISOString(), Kind: 'server' });
        let off = false;
        server.delay = u => u.pathname.endsWith('/Log/Files') ? 60 : 0;
        server.onAsk = u => {
            if (!off && u.pathname.endsWith('/Log/Files')) {
                off = true;
                doc.querySelector('#sciFollow').checked = false;
                doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
            }
        };
        await wait(200);
        check('follow off while the files are listed for a new day: the file shown stays, the new one not read', off && doc.querySelector('#sciFile').value === today &&
            !asked(server, 'file').includes(tomorrow) && !doc.querySelector('#sciFollow').checked && errors.length === 0,
            doc.querySelector('#sciFile').value + ' / ' + asked(server, 'file').join(','));
        close();
    }
    {
        // Following lists the files only when a follow answer names a newer log than the one followed: none while it is the
        // newest, and only the page's own listing when it is shown again.
        const server = makeServer();
        const { w, doc, errors, close } = await open(server);
        const lists = () => server.asked.filter(u => u.pathname.endsWith('/Log/Files')).length;
        const before = lists();
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        let n = follows(server).length;
        await until(() => follows(server).length >= n + 6);
        const turnedOn = lists() - before, followed = follows(server).length - n;
        const pageEl = doc.querySelector('#SciLogPage');
        pageEl.dispatchEvent(new w.Event('pagehide'));
        const atShow = lists();
        pageEl.dispatchEvent(new w.Event('pageshow'));
        n = follows(server).length;
        await until(() => follows(server).length >= n + 6);
        check('follow: the files not listed while the log followed is the newest (none after Follow is turned on, the page\'s own when shown)',
            followed >= 6 && turnedOn === 0 && follows(server).length >= n + 6 && lists() - atShow === 1 && errors.length === 0,
            followed + ' follows: ' + turnedOn + ' lists / shown again: ' + (lists() - atShow) + ' lists');
        close();
    }
    {
        // A new day's file while following: taken over at the first follow that names it (no wait for a listing due later),
        // with one listing of the files, for the list to show it.
        const server = makeServer();
        const { w, doc, errors, rows, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(20);
        const lists = () => server.asked.filter(u => u.pathname.endsWith('/Log/Files')).length;
        const before = lists(), n = follows(server).length;
        // The follows asked from the new file's coming to the first listing, and to the first read of the new file.
        let followed = null, readAt = null;
        server.onAsk = u => {
            if (followed === null && u.pathname.endsWith('/Log/Files')) { followed = follows(server).length - n; }
            if (readAt === null && u.searchParams.get('file') === tomorrow) { readAt = follows(server).length - n; }
        };
        server.files.unshift({ Name: tomorrow, Size: 1024, ModifiedUtc: new Date(Date.now() + 1000).toISOString(), Kind: 'server' });
        await until(() => doc.querySelector('#sciFile').value === tomorrow);
        check('follow: a new day\'s file taken over at the first follow that names it, with one listing', followed === 1 && readAt === 1 && lists() - before === 1 &&
            doc.querySelector('#sciFile').value === tomorrow && doc.querySelector('#sciFollow').checked && errors.length === 0,
            followed + ' / ' + readAt + ' follows / ' + (lists() - before) + ' lists / ' + doc.querySelector('#sciFile').value);
        close();
    }
    {
        // The files listed for a new day's file, and that listing failing (a brief 5xx, the server restarting): they are
        // listed again at the very next follow, which names the new file again, and it takes over.
        const server = makeServer();
        const { w, doc, errors, rows, close } = await open(server);
        const read = server.read;
        let failedAt = -1; // the failed listing's place in server.asked
        server.read = function (u) {
            if (failedAt < 0 && u.pathname.endsWith('/Log/Files')) {
                failedAt = this.asked.length - 1;
                return Promise.reject(new Error('503'));
            }
            return read.call(this, u);
        };
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        server.files.unshift({ Name: tomorrow, Size: 1024, ModifiedUtc: new Date(Date.now() + 1000).toISOString(), Kind: 'server' });
        server.log = [entry(0, 'Information', 'A new day')];
        await until(() => failedAt >= 0);
        await until(() => doc.querySelector('#sciFile').value === tomorrow, 500);
        const since = server.asked.slice(failedAt + 1).map(u => u.pathname.endsWith('/Log/Files') ? 'files' : u.searchParams.has('after') ? 'follow' : 'read');
        check('follow: a listing of the files that failed is tried again at the next follow', failedAt >= 0 &&
            since.slice(0, 2).join(',') === 'follow,files' && doc.querySelector('#sciFile').value === tomorrow && /A new day/.test(rows()[0].textContent) &&
            doc.querySelector('#sciFollow').checked && errors.length === 0, since.slice(0, 4).join(',') + ' / ' + doc.querySelector('#sciFile').value);
        close();
    }
    {
        // More written since than a follow answer holds: the list read again, so Show older reaches what was left out.
        const server = makeServer();
        const { w, doc, errors, rows, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(20);
        server.log.push(entry(500, 'Error', 'One'), entry(600, 'Error', 'Two'), entry(700, 'Error', 'Three'));
        await wait(80);
        const reads = server.asked.filter(u => u.pathname.endsWith('/Log')).map(u => u.searchParams.has('after') ? 'follow' : 'read');
        check('follow answered with More: the list read again', reads.indexOf('follow') > 0 && reads.lastIndexOf('read') > reads.indexOf('follow'), reads.join(','));
        check('follow answered with More: the newest page, Show older offered, still following', rows().length === 2 && /Three/.test(rows()[0].textContent) && /Two/.test(rows()[1].textContent) &&
            !doc.querySelector('#sciOlder').classList.contains('hide') && doc.querySelector('#sciFollow').checked, rows().map(r => r.textContent.slice(0, 40)).join(' / '));
        check('follow answered with More: the list read again keeps what was written since following began marked', rows().length === 2 &&
            rows().every(r => r.classList.contains('sciNew')), rows().map(r => r.className).join(','));
        doc.querySelector('#sciOlder').click();
        await wait(20);
        check('follow answered with More: Show older reaches what was left out', rows().some(r => /One/.test(r.textContent)), rows().map(r => r.textContent.slice(0, 40)).join(' / '));
        const one = rows().find(r => /One/.test(r.textContent)), before = rows().find(r => /Database is locked/.test(r.textContent));
        check('follow answered with More: Show older marks the rest written since following began, not what was there before', !!one && one.classList.contains('sciNew') &&
            !!before && !before.classList.contains('sciNew'), rows().map(r => r.textContent.slice(0, 20) + ':' + r.className).join(' / '));
        check('follow answered with More: no errors', errors.length === 0, errors.join(' | '));
        close();
    }
    {
        // A filter changed while following: the list read again keeps what was written since following began marked.
        const server = makeServer();
        const { w, doc, errors, rows, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(60);
        server.log.push(entry(500, 'Error', 'New error'));
        await until(() => rows().some(r => /New error/.test(r.textContent)));
        doc.querySelector('#sciLevel').value = 'Error';
        doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
        await wait(20);
        check('a filter changed while following: what was written since following began stays marked, the rest not', rows().length === 2 && /New error/.test(rows()[0].textContent) &&
            rows()[0].classList.contains('sciNew') && /Database is locked/.test(rows()[1].textContent) && !rows()[1].classList.contains('sciNew') && errors.length === 0,
            rows().map(r => r.textContent.slice(0, 20) + ':' + r.className).join(' / '));
        close();
    }
    {
        // The files listed while following, answered after the page was left and shown again (and the files listed afresh):
        // that older list isn't kept over the newer one.
        const server = makeServer();
        const { w, doc, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        let held = 0;
        server.hold = u => u.pathname.endsWith('/Log/Files') && !held++ ? 150 : 0;
        await until(() => held > 0);
        const pageEl = doc.querySelector('#SciLogPage');
        pageEl.dispatchEvent(new w.Event('pagehide'));
        server.files = [{ Name: tomorrow, Size: 1024, ModifiedUtc: new Date(Date.now() + 1000).toISOString(), Kind: 'server' }].concat(server.files); // the held answer keeps the old list
        pageEl.dispatchEvent(new w.Event('pageshow'));
        await wait(200);
        doc.querySelector('#sciLevel').value = 'Warning';
        doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
        await wait(20);
        check('the files listed while following, answered after they were listed afresh: the older list not kept (the earlier day\'s file not followable)', held > 0 &&
            doc.querySelector('#sciFile').value === today && doc.querySelector('#sciFollow').disabled, doc.querySelector('#sciFile').value + ' / ' + doc.querySelector('#sciFollow').disabled);
        close();
    }
    {
        // Shown, left and shown again with the first files list slow and a new day's file begun between the two: the first's
        // older list, answering last, isn't kept over the newer one.
        const server = makeServer();
        let held = 0;
        server.hold = u => u.pathname.endsWith('/Log/Files') && !held++ ? 150 : 0;
        const { w, doc, shown, errors, close } = await open(server);
        const pageEl = doc.querySelector('#SciLogPage');
        pageEl.dispatchEvent(new w.Event('pagehide'));
        server.files = [{ Name: tomorrow, Size: 1024, ModifiedUtc: new Date(Date.now() + 1000).toISOString(), Kind: 'server' }].concat(server.files); // the held answer keeps the old list
        pageEl.dispatchEvent(new w.Event('pageshow'));
        await wait(200);
        const options = [...doc.querySelectorAll('#sciFile option')].map(o => o.value);
        const newest = doc.querySelector('#sciFile').value;
        doc.querySelector('#sciFile').value = today;
        doc.querySelector('#sciFile').dispatchEvent(new w.Event('change'));
        await wait(20);
        check('shown again while the first files list is out, answering last with the older list: the newer list kept (the earlier day\'s file not followable)', held > 0 &&
            options[0] === tomorrow && newest === tomorrow && doc.querySelector('#sciFollow').disabled && shown.loading === 0 && errors.length === 0,
            options.join(',') + ' / ' + newest + ' / ' + doc.querySelector('#sciFollow').disabled);
        close();
    }
    {
        // Two follow requests out at once (a filter changed while a slow one was out: its dropped answer schedules the next
        // while the new list's is still out): the later answer isn't merged onto a list the other moved on, no entry twice.
        const server = makeServer();
        server.delay = u => u.searchParams.has('after') ? 150 : 0;
        const { w, doc, errors, rows, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await until(() => follows(server).length === 1);
        doc.querySelector('#sciLevel').value = 'Warning';
        doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
        await wait(10);
        server.log.push(entry(500, 'Error', 'New error'));
        await wait(600);
        const shownTexts = rows().map(r => r.querySelector('.sciMessage').textContent);
        check('two follow requests out at once: the later one\'s answer not merged onto the list the other moved on (no entry twice)', follows(server).length >= 3 &&
            shownTexts.join('|') === 'New error|Database is locked|Slow start' && errors.length === 0, follows(server).join(',') + ' / ' + shownTexts.join('|'));
        close();
    }
    {
        // Following trims the list to the newest 2000: the dropped ones can still be reached.
        const server = makeServer();
        server.limit = 1999;
        server.log = Array.from({ length: 1999 }, (_, i) => entry(i * 10, 'Information', 'Line ' + i));
        const { w, doc, rows, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(20);
        server.log.push(entry(20000, 'Error', 'New 1'), entry(20010, 'Error', 'New 2'), entry(20020, 'Error', 'New 3'));
        await wait(150);
        check('follow over 2000 entries: the newest 2000 kept, said so, Show older offered', rows().length === 2000 && /New 3/.test(rows()[0].textContent) &&
            /^The newest 2000 entries\./.test(doc.querySelector('#sciSummary').textContent) && !doc.querySelector('#sciOlder').classList.contains('hide'), doc.querySelector('#sciSummary').textContent);
        close();
    }
    {
        // Show older past the 2000 kept while following, errors only: what it brought stays through the follow answers that
        // come next (nothing new among errors, so nothing drawn), and a new error drops only the oldest, Show older offered
        // for it. A page of one entry, then one of 2100: jsdom takes half a second to draw a table that long.
        const server = makeServer();
        server.limit = 1;
        server.log = Array.from({ length: 2101 }, (_, i) => entry(i * 10, 'Error', 'Line ' + i)).concat([entry(30000, 'Information', 'Quiet')]);
        const { w, doc, errors, rows, close } = await open(server);
        doc.querySelector('#sciLevel').value = 'Error';
        doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(20);
        server.limit = 2100;
        doc.querySelector('#sciOlder').click();
        await until(() => rows().length === 2101);
        const brought = rows().length;
        await wait(150);
        const quiet = rows().length;
        server.log.push(entry(30010, 'Error', 'New 1'));
        await until(() => /New 1/.test(rows()[0].textContent));
        const message = r => r && r.querySelector('.sciMessage').textContent;
        check('follow, Show older past 2000: what it brought kept through the next follow answers, something new dropping only the oldest', brought === 2101 && quiet === 2101 &&
            rows().length === 2101 && message(rows()[0]) === 'New 1' && message(rows()[2100]) === 'Line 1' && !doc.querySelector('#sciOlder').classList.contains('hide') &&
            errors.length === 0, brought + ' / ' + quiet + ' / ' + rows().length + ' / ' + message(rows()[rows().length - 1]));
        close();
    }
    {
        // Left while a follow request is out: its answer schedules nothing more (jellyfin-web keeps the hidden page).
        const server = makeServer();
        const { w, doc, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(20);
        let n = null;
        server.delay = () => 30;
        server.onAsk = u => {
            if (n === null && u.searchParams.has('after')) {
                n = server.asked.length;
                doc.querySelector('#SciLogPage').dispatchEvent(new w.Event('pagehide'));
            }
        };
        await wait(300);
        check('follow: a request out when the page is left asks no more', n !== null && server.asked.length === n && doc.body.contains(doc.querySelector('#SciLogPage')),
            server.asked.slice(n || 0).map(u => u.pathname + u.search).join(' '));
        close();
    }
    {
        // Back on the page after a new day's file began: the file shown can't be followed, so following stops.
        const server = makeServer();
        const { w, doc, close } = await open(server);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(60);
        const pageEl = doc.querySelector('#SciLogPage');
        pageEl.dispatchEvent(new w.Event('pagehide'));
        server.files.unshift({ Name: tomorrow, Size: 1024, ModifiedUtc: new Date(Date.now() + 1000).toISOString(), Kind: 'server' });
        pageEl.dispatchEvent(new w.Event('pageshow'));
        await wait(30);
        const n = follows(server).length;
        await wait(120);
        check('back after a new day\'s file: Follow off and unchecked, not said, the old file not followed', doc.querySelector('#sciFile').value === today &&
            doc.querySelector('#sciFollow').disabled && !doc.querySelector('#sciFollow').checked && !/Following/.test(doc.querySelector('#sciSummary').textContent) &&
            follows(server).length === n, doc.querySelector('#sciSummary').textContent + ' / ' + (follows(server).length - n));
        close();
    }
    {
        // A follow still out as the page is left and shown again, answering before the files are listed afresh: it is of the
        // showing before, so it adds nothing and lists no files of its own.
        const server = makeServer();
        const { w, doc, errors, rows, close } = await open(server);
        const pageEl = doc.querySelector('#SciLogPage');
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        server.delay = u => u.searchParams.has('after') ? 40 : 100;
        await until(() => follows(server).length > 0, 500);
        pageEl.dispatchEvent(new w.Event('pagehide'));
        server.log.push(entry(510, 'Error', 'Written meanwhile'));
        server.files.unshift({ Name: tomorrow, Size: 1024, ModifiedUtc: new Date(Date.now() + 1000).toISOString(), Kind: 'server' });
        const n = server.asked.length;
        pageEl.dispatchEvent(new w.Event('pageshow'));
        await wait(70);
        const early = rows().length;
        await wait(200);
        const listings = server.asked.slice(n).filter(u => u.pathname.endsWith('/Log/Files')).length;
        check('back on the page with a follow still out: its answer isn\'t taken, the files listed once and the list read afresh', early === 2 && listings === 1 && rows().length === 2 &&
            /Written meanwhile/.test(rows()[0].textContent) && errors.length === 0, early + ' / ' + listings + ' / ' + rows().length);
        close();
    }
    {
        // Show older adds the older rows below the ones shown, which stay as they are (an open Details stays open, the
        // place read too), rather than the whole list drawn again; the table is then what a full draw shows.
        const server = makeServer();
        server.log[3].Detail = 'System.Exception: slow\n   at S()';
        const { w, doc, errors, rows, close } = await open(server);
        const before = rows();
        before[1].querySelector('details').open = true;
        doc.querySelector('#sciOlder').click();
        await until(() => rows().length === 4);
        const kept = rows()[0] === before[0] && rows()[1] === before[1] && before[1].querySelector('details').open && /Error downloading image/.test(rows()[2].textContent) &&
            /^The newest 4 entries\./.test(doc.querySelector('#sciSummary').textContent) && !doc.querySelector('#sciOlder').classList.contains('hide');
        doc.querySelector('#sciOlder').click();
        await until(() => rows().length === 5);
        const all = rows()[0] === before[0] && rows()[1] === before[1] && /Jellyfin version/.test(rows()[4].textContent) &&
            /^5 entries\./.test(doc.querySelector('#sciSummary').textContent) && doc.querySelector('#sciOlder').classList.contains('hide');
        before[1].querySelector('details').open = false;
        const shown = doc.querySelector('#sciEntries').innerHTML;
        server.limit = 10;
        doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
        await wait(20);
        check('Show older: the older rows added below the ones shown, which stay (an open Details stays open), as a full draw shows them', kept && all &&
            doc.querySelector('#sciEntries').innerHTML === shown && errors.length === 0, kept + ' / ' + all + ' / ' + rows().map(r => r.textContent.slice(0, 20)).join(' / '));
        close();
    }
    {
        // The rows shown not the list's (one gone from the table): Follow turned off and Show older draw the whole list
        // again, rather than unmarking or adding to rows that don't match it.
        const server = makeServer();
        const { w, doc, errors, rows, close } = await open(server);
        const body = () => doc.querySelector('#sciEntries tbody');
        const texts = () => rows().map(r => r.querySelector('.sciMessage').textContent).join('|');
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(20);
        server.log.push(entry(500, 'Error', 'New error'));
        await until(() => rows().length === 3);
        body().removeChild(rows()[2]);
        doc.querySelector('#sciFollow').checked = false;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        const off = texts() + (doc.querySelector('#sciEntries .sciNew') ? ' (marked)' : '');
        body().removeChild(rows()[1]);
        doc.querySelector('#sciOlder').click();
        await until(() => rows().length === 5);
        check('the rows shown not the list\'s: Follow off and Show older draw the whole list again', off === 'New error|Database is locked|Slow start' &&
            texts() === 'New error|Database is locked|Slow start|Error downloading image|quiet' && errors.length === 0, off + ' / ' + texts());
        close();
    }
    {
        // Show older pressed while a filter change loads: the older page asked against the old list isn't added to the new one.
        const server = makeServer();
        const { w, doc, rows, close } = await open(server);
        server.delay = u => u.searchParams.has('before') ? 60 : 20;
        doc.querySelector('#sciLevel').value = 'Error';
        doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
        doc.querySelector('#sciOlder').click();
        await wait(100);
        check('Show older during a filter change: the new list alone', rows().length === 2 && /Database is locked/.test(rows()[0].textContent) && /Error downloading image/.test(rows()[1].textContent) &&
            doc.querySelector('#sciOlder').classList.contains('hide'), rows().map(r => r.textContent.slice(0, 40)).join(' / '));
        close();
    }
    {
        // A read failing: nothing of the last list is offered or followed from; following reads it again once it can.
        const server = makeServer();
        const { w, doc, rows, close } = await open(server);
        server.failLoads = true;
        doc.querySelector('#sciLevel').value = 'Warning';
        doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
        await wait(20);
        check('read failed: says so, Show older gone', /Couldn't read the log/.test(doc.querySelector('#sciEntries').textContent) && doc.querySelector('#sciOlder').classList.contains('hide'));
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(10);
        doc.querySelector('#sciFollow').checked = false;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        check('read failed: Follow turned on and off, still says so', /Couldn't read the log/.test(doc.querySelector('#sciEntries').textContent) &&
            !/empty/.test(doc.querySelector('#sciSummary').textContent), doc.querySelector('#sciSummary').textContent);
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(120);
        check('read failed: following doesn\'t go on from the last list\'s place', follows(server).length === 0 && /Couldn't read the log/.test(doc.querySelector('#sciEntries').textContent),
            follows(server).join(','));
        server.failLoads = false;
        await wait(100);
        check('read failed: following reads the list again once the server answers', rows().length === 2 && /Database is locked/.test(rows()[0].textContent) &&
            /^The newest 2 entries: warnings and errors\. Following/.test(doc.querySelector('#sciSummary').textContent), doc.querySelector('#sciSummary').textContent);
        close();
    }
    {
        // Back on the page with the files failing to list: nothing of the last list is left (its summary, Show older).
        const server = makeServer();
        const { w, doc, rows, close } = await open(server);
        const pageEl = doc.querySelector('#SciLogPage');
        pageEl.dispatchEvent(new w.Event('pagehide'));
        server.fails = true;
        pageEl.dispatchEvent(new w.Event('pageshow'));
        await wait(20);
        check('back on the page, the files failing: says so, nothing of the last list left', /Couldn't list the log files/.test(doc.querySelector('#sciEntries').textContent) &&
            rows().length === 0 && doc.querySelector('#sciSummary').textContent === '' && doc.querySelector('#sciOlder').classList.contains('hide'), doc.querySelector('#sciSummary').textContent);
        close();
    }
    {
        // A day's log in parts (Jellyfin goes on in log_<day>_001.log once it is full): each part named, the first file
        // part 1, newest first as the server lists them; a day with one file named as before.
        const server = makeServer();
        const day = today.slice(0, -4);
        server.files = [{ Name: day + '_002.log', Size: 12 * 1024, ModifiedUtc: nowUtc(), Kind: 'server' },
            { Name: day + '_001.log', Size: 100000000, ModifiedUtc: new Date(Date.now() - 3600000).toISOString(), Kind: 'server' },
            { Name: today, Size: 100000000, ModifiedUtc: new Date(Date.now() - 7200000).toISOString(), Kind: 'server' },
            { Name: yesterday, Size: 2048, ModifiedUtc: new Date(Date.now() - 86400000).toISOString(), Kind: 'server' }];
        const { doc, close } = await open(server);
        const options = [...doc.querySelectorAll('#sciFile option')].map(o => o.textContent);
        check('files: a day in parts names each part (the first file part 1), a day of one file as before', options.join('|') ===
            'Today, part 3 (12 KB)|Today, part 2 (95.4 MB)|Today, part 1 (95.4 MB)|Yesterday (2 KB)' && doc.querySelector('#sciFile').value === day + '_002.log', options.join('|'));
        close();
    }
    {
        // The days in words are the server's: its newest log is today, whatever the browser's clock says.
        const server = makeServer();
        server.files = [{ Name: 'log_20200102.log', Size: 1024, ModifiedUtc: '2020-01-02T10:00:00Z', Kind: 'server' },
            { Name: 'log_20200101.log', Size: 2048, ModifiedUtc: '2020-01-01T23:59:00Z', Kind: 'server' }, { Name: 'log_20191230.log', Size: 2048, ModifiedUtc: '2019-12-30T23:59:00Z', Kind: 'server' }];
        const { doc, close } = await open(server);
        const options = [...doc.querySelectorAll('#sciFile option')].map(o => o.textContent);
        check('files: today and yesterday are the server\'s days (its newest log)', options[0] === 'Today (1 KB)' && options[1] === 'Yesterday (2 KB)' && !/day \(/.test(options[2]), options.join('|'));
        close();
    }
    {
        const server = makeServer();
        server.log = [{ Offset: 0, Message: '<b>ffmpeg</b> version 7.1' }, entry(10, 'Error', '<img src=x onerror=alert(1)>', { Detail: '<script>bad()</script>', FullSource: '"><b>' })];
        server.cut = true;
        const { w, doc, errors, rows, close } = await open(server);
        check('odd: escaped everywhere', !doc.querySelector('#sciEntries img, #sciEntries b, #sciEntries script') && /<img src=x/.test(rows()[0].textContent) && /<b>ffmpeg<\/b>/.test(rows()[1].textContent));
        check('odd: a line without time or level leaves those cells empty', rows()[1].querySelectorAll('.sciEmpty').length === 3);
        check('odd: a very large file says only its end is read', /only its last 64 MB are read/.test(doc.querySelector('#sciSummary').textContent));
        check('odd: everything shown: no word on lines without a level', !/no level/.test(doc.querySelector('#sciSummary').textContent));
        server.read = u => Promise.resolve({ Entries: u.searchParams.get('q') ? [] : server.log.slice().reverse(), More: false, Last: 10, Size: 60, Cut: true });
        doc.querySelector('#sciLevel').value = 'Warning';
        doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
        await wait(20);
        check('odd: a level asked for: says lines that name none are shown too', /: warnings and errors\. Lines that name no level are shown too\./.test(doc.querySelector('#sciSummary').textContent),
            doc.querySelector('#sciSummary').textContent);
        doc.querySelector('#sciSearch').value = 'x';
        doc.querySelector('#sciSearch').dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter' }));
        await wait(20);
        check('odd: nothing found in a very large file: still says only its end is read', /^No entries: .*only its last 64 MB are read/.test(doc.querySelector('#sciSummary').textContent),
            doc.querySelector('#sciSummary').textContent);
        check('odd: no errors', errors.length === 0, errors.join(' | '));
        close();
    }
    {
        // The date beside the time wherever the file isn't that day's: a log of another name can hold many days.
        const server = makeServer();
        server.files = [{ Name: 'log_20261207.log', Size: 1024, ModifiedUtc: '2026-12-07T10:00:00Z', Kind: 'server' }, { Name: 'mine.txt', Size: 1024, ModifiedUtc: '2026-12-07T10:00:00Z', Kind: 'other' }];
        const { w, doc, rows, close } = await open(server);
        const day = rows()[0].cells[0].textContent;
        doc.querySelector('#sciFile').value = 'mine.txt';
        doc.querySelector('#sciFile').dispatchEvent(new w.Event('change'));
        await wait(20);
        check('entries: the time alone in a day\'s log, with its date in any other file', day === '08:40:05' && rows()[0].cells[0].textContent === '2026-12-07 08:40:05', day + ' / ' + rows()[0].cells[0].textContent);
        close();
    }
    {
        // Show older failing: says so by the button, which keeps the focus; gone at the next try.
        const server = makeServer();
        const { doc, errors, rows, close } = await open(server);
        const button = doc.querySelector('#sciOlder'), failed = () => doc.querySelector('#sciOlderFailed').textContent;
        const press = async () => {
            button.focus();
            button.click();
            loseFocus(doc);
            await wait(20);
        };
        server.fails = true;
        await press();
        check('Show older failed: says so, the rows as they were, the focus back on it', /Couldn't read older entries/.test(failed()) && rows().length === 2 && doc.activeElement === button, failed());
        server.fails = false;
        await press();
        check('Show older failed, then again: the older rows, nothing said', failed() === '' && rows().length === 4 && doc.activeElement === button && errors.length === 0, failed() + ' ' + rows().length);
        close();
    }
    {
        // ...while following, a new line coming in doesn't take the words away; the list read again does.
        const server = makeServer();
        const { w, doc, rows, close } = await open(server);
        const failed = () => doc.querySelector('#sciOlderFailed').textContent;
        doc.querySelector('#sciFollow').checked = true;
        doc.querySelector('#sciFollow').dispatchEvent(new w.Event('change'));
        await wait(20);
        const read = server.read;
        server.read = u => u.searchParams.has('before') ? Promise.reject(new Error('500')) : read.call(server, u);
        doc.querySelector('#sciOlder').click();
        await wait(10);
        server.log.push(entry(500, 'Error', 'One more'));
        await until(() => /One more/.test(rows()[0].textContent), 500);
        const stays = /One more/.test(rows()[0].textContent) && failed() !== '';
        doc.querySelector('#sciLevel').value = 'Error';
        doc.querySelector('#sciLevel').dispatchEvent(new w.Event('change'));
        await wait(20);
        check('Show older failed: the words stay as new lines come in, and go when the list is read again', stays && failed() === '', stays + ' ' + failed());
        close();
    }
    {
        // Two logs of one's own written side by side (no day's log): the one followed stays, whichever was written last,
        // until the other was written a minute later.
        const server = makeServer();
        const file = (name, ms) => ({ Name: name, Size: 1024, ModifiedUtc: new Date(Date.now() + ms).toISOString(), Kind: 'server' });
        server.files = [file('a.log', 0), file('b.log', -50)];
        const { w, doc, close } = await open(server);
        const select = doc.querySelector('#sciFile'), box = doc.querySelector('#sciFollow');
        box.checked = true;
        box.dispatchEvent(new w.Event('change'));
        server.files = [file('b.log', 50), file('a.log', 0)];
        await wait(150);
        const stays = select.value === 'a.log' && box.checked;
        const pageEl = doc.querySelector('#SciLogPage');
        pageEl.dispatchEvent(new w.Event('pagehide'));
        pageEl.dispatchEvent(new w.Event('pageshow'));
        await wait(50);
        check('follow: two logs side by side: the one followed stays, back on the page too', stays && select.value === 'a.log' && box.checked && !box.disabled, stays + ' ' + select.value + ' ' + box.checked);
        server.files = [file('b.log', 0), file('a.log', -61000)];
        await until(() => select.value === 'b.log', 500);
        check('follow: another written a minute later takes over', select.value === 'b.log' && box.checked, select.value);
        close();
    }
    {
        // An empty file (a new day's log before its first line): its size says so, as the summary does, not "1 KB".
        const server = makeServer();
        server.files = [{ Name: today, Size: 0, ModifiedUtc: nowUtc(), Kind: 'server' }];
        server.log = [];
        const { doc, errors, close } = await open(server);
        const option = doc.querySelector('#sciFile option').textContent;
        check('files: an empty one says so, as the summary does', option === 'Today (empty)' && doc.querySelector('#sciSummary').textContent === 'The file is empty.' &&
            errors.length === 0, option + ' / ' + doc.querySelector('#sciSummary').textContent);
        close();
    }
    {
        const server = makeServer();
        server.files = [];
        const { doc, errors, close } = await open(server);
        check('no files: says so', doc.querySelector('#sciSummary').textContent === 'No log files.' && errors.length === 0);
        close();
    }
    {
        const server = makeServer();
        server.fails = true;
        const { doc, errors, shown, close } = await open(server);
        check('server error: says so, spinner gone', /Couldn't list the log files/.test(doc.querySelector('#sciEntries .sciError').textContent) && shown.loading === 0 && errors.length === 0);
        close();
    }
});
