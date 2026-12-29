// The Updates page (updatesPage.html) in a simulated jellyfin-web dashboard (jsdom): the verdict and findings, Jellyfin's
// version, the plugins' table, an update installed through Jellyfin's own installer (and one that wasn't), Restart…, and
// odd answers. Run: node updates.test.js (jsdom from the repository's node_modules)
'use strict';
const fs = require('fs');
const path = require('path');
const { pageChecks, wait, until, loseFocus, mark } = require('./pages');

const html = fs.readFileSync(path.join(__dirname, '../../Jellyfin.Plugin.ServerControlInterface/Configuration/updatesPage.html'), 'utf8');
const { check, run, pageWindow, start } = pageChecks();

const MINE = 'https://example.org/m.json';
const version = (v, more) => Object.assign({ Version: v, Package: 'Pack & Co', ReleasedUtc: '2026-10-01T12:00:00Z', Changes: 'Changes in ' + v, Repositories: [{ Name: 'Mine', Url: MINE }] }, more);
const plugin = (id, name, more) => Object.assign({ Id: id, Name: name, Version: '1.0.0.0', Running: '1.0.0.0', Listed: true, Notes: [] }, more);
const newest = { Version: '12.4', ReleasedUtc: '2026-10-26T21:22:00Z', NotesUrl: 'https://github.com/jellyfin/jellyfin/releases/tag/v12.4', Newer: false, Major: false };
const base = { CheckedUtc: '2026-12-22T08:00:00Z', ServerVersion: '12.4.0', NewestServer: newest, Plugins: [plugin('a1', 'Alpha')], Repositories: 1, Unread: [], BootId: 'boot-1' };
const some = Object.assign({}, base, {
    Plugins: [
        plugin('a1', 'Alpha', { AutoUpdate: true }),
        plugin('b2', 'Beta <b>', { Update: version('1.2.0.0'), Notes: [version('1.2.0.0', { Changes: '<img src=x> new' }), version('1.1.0.0', { Changes: null })] }),
        plugin('c3', 'Gamma', { Version: '2.0.0.0', Waiting: true }),
        plugin('d4', 'Delta', { Disabled: true, Running: null, Update: version('3.0.0.0', { Repositories: [{ Name: 'Stable', Url: 'https://repo.jellyfin.org/files/plugin/manifest.json' }] }), Notes: [version('3.0.0.0')] }),
        plugin('e5', 'Epsilon', { Listed: false }),
        plugin('f6', 'Zeta', { NeedsServer: version('4.0.0.0', { Needs: '13.0.0.0' }) }),
        plugin('g7', 'Eta', { Removed: true, Waiting: true }),
        plugin('h8', 'Theta', { AutoUpdate: true, Update: version('1.5.0.0'), Notes: [version('1.5.0.0')] })
    ]
});
const copy = x => JSON.parse(JSON.stringify(x));
const after = (id, v) => { const r = copy(some); const p = r.Plugins.find(x => x.Id === id); Object.assign(p, { Version: v, Waiting: true, Update: null, Notes: [] }); return r; };

async function open(...answers) {
    const w = pageWindow(html, 'ServerControlUpdates');
    // shown.post: what Jellyfin's installer answers (a status, or null for no answer); shown.release lets it answer.
    const shown = { loading: 0, gets: [], posts: [], alerts: [], post: 204, hold: null, held: null };
    w.Dashboard = { showLoadingMsg: () => { shown.loading++; }, hideLoadingMsg: () => { shown.loading--; }, alert: m => shown.alerts.push(m) };
    let i = 0;
    w.ApiClient = {
        getUrl: (p, q) => 'http://srv/' + p + (q ? '?' + new URLSearchParams(q) : ''),
        getJSON: url => {
            shown.gets.push(url);
            const a = shown.down ? new Error('down') : answers[Math.min(i++, answers.length - 1)];
            if (shown.hold) { return new Promise(r => { shown.held = () => r(copy(a)); }); }
            return a instanceof Error ? Promise.reject(a) : Promise.resolve(copy(a));
        },
        ajax: o => new Promise((resolve, reject) => {
            shown.posts.push(o);
            shown.release = () => shown.post === 204 ? resolve({ status: 204 }) : reject(shown.post ? { status: shown.post, json: async () => ({ BootId: 'boot-2' }) } : new TypeError('Failed to fetch'));
        })
    };
    const errors = await start(w, 'SciUpdatesPage');
    const doc = w.document;
    const row = name => [...doc.querySelectorAll('#sciPlugins tbody tr')].find(r => r.cells[0].textContent === name);
    const text = id => doc.querySelector('#' + id).textContent;
    return { w, doc, shown, errors, row, text, update: id => doc.querySelector(`[data-update="${id}"]`), close: () => setTimeout(() => w.close(), 80) };
}

// Opens the plugin's form, installs, and lets Jellyfin answer.
async function install(page, id, status) {
    page.shown.post = status;
    page.update(id).click();
    page.doc.querySelector('[data-updateform] [type="submit"]').click();
    const during = { text: page.text('sciResult'), button: page.update(id).textContent, disabled: [...page.doc.querySelectorAll('[data-update]')].every(b => b.disabled) && page.doc.querySelector('#sciCheck').disabled };
    page.shown.release();
    await until(() => !/^Installing/.test(page.text('sciResult')));
    return during;
}

run(async () => {
    {
        const { doc, shown, errors, row, text, close } = await open(some, base);
        check('asks the Updates endpoint once', shown.gets.length === 1 && /ServerControlInterface\/Updates$/.test(shown.gets[0]));
        check('verdict: the updates counted', text('sciVerdict') === '3 updates available', text('sciVerdict'));
        check('when it was checked', /^Checked /.test(text('sciChecked')));
        const names = [...doc.querySelectorAll('#sciPlugins tbody tr')].map(r => r.cells[0].textContent).join(',');
        check('plugins: updates first, then those waiting, then the rest', names === 'Beta <b>,Delta,Theta,Gamma,Eta,Alpha,Epsilon,Zeta', names);
        const beta = row('Beta <b>');
        check('an update: its version, repository and day', /1\.2\.0\.0/.test(beta.cells[2].textContent) && /From Mine, .*2026/.test(beta.cells[2].textContent) && !!beta.cells[2].querySelector('.sciDot'), beta.cells[2].textContent);
        check('an update: each version\'s changes under What\'s new, as text', /What's new1\.2\.0\.0<img src=x> new1\.1\.0\.0It doesn't say\./.test(beta.cells[2].textContent) && !doc.querySelector('img'), beta.cells[2].textContent);
        check('a plugin\'s name opens Jellyfin\'s page for it', beta.querySelector('a').getAttribute('href') === '#/dashboard/plugins/b2?name=Beta%20%3Cb%3E');
        check('a plugin Jellyfin updates by itself says so, with an update or without', /Automatic$/.test(row('Theta').cells[2].textContent) && /Up to date · Automatic$/.test(row('Alpha').cells[2].textContent) && !/Automatic/.test(row('Delta').textContent));
        check('...and what that means, once, under the table', (text('sciPlugins').match(/Automatic: Jellyfin's Update Plugins task updates the plugin by itself\./g) || []).length === 1);
        check('verdict: the updates\' icon', mark(doc) === 'system_update_alt sciNews', mark(doc));
        check('a plugin turned off says so', /Turned off/.test(row('Delta').cells[1].textContent));
        check('up to date, in no repository, and a version for a newer Jellyfin', /Up to date/.test(row('Alpha').textContent) && /In none of your repositories/.test(row('Epsilon').textContent) &&
            /4\.0\.0\.0 needs Jellyfin 13\.0\.0\.0 or later/.test(row('Zeta').textContent) && !/Up to date/.test(row('Zeta').textContent));
        check('waiting for a restart: with the version that runs now', /Waiting for a restart1\.0\.0\.0 runs now\./.test(row('Gamma').textContent), row('Gamma').textContent);
        check('removed: at the next restart, nothing to install', /Removed at the next restart/.test(row('Eta').textContent) && !row('Eta').querySelector('button'));
        check('how many wait, with Restart…', text('sciWaitingText') === '2 plugins wait for a restart.' && !doc.querySelector('#sciWaiting').classList.contains('hide'));
        check('Jellyfin: up to date, with its release notes, no word on updating', /12\.4\.0/.test(text('sciJellyfin')) && doc.querySelector('#sciJellyfin a').getAttribute('href') === newest.NotesUrl && !/Docker/.test(text('sciJellyfin')));
        check('phone labels on the table', beta.querySelectorAll('.sciLabel').length === 2);
        doc.querySelector('#sciCheck').click();
        check('Check again: the last verdict\'s icon goes while checking', text('sciVerdict') === 'Checking…' && mark(doc) === 'hourglass_empty', mark(doc));
        await wait(20);
        check('Check again: everything up to date, no restart line', text('sciVerdict') === 'Everything is up to date' && mark(doc) === 'check_circle sciGood' && doc.querySelector('#sciWaiting').classList.contains('hide') && !doc.querySelector('#sciFindings li'));
        check('no errors, spinner gone', shown.loading === 0 && errors.length === 0, errors.join(' | '));
        close();
    }
    {
        const page = await open(some, after('b2', '1.2.0.0'));
        const { doc, shown, errors, row, text, update, close } = page;
        update('b2').click();
        const form = doc.querySelector('[data-updateform]');
        check('Update… opens a form under its row, across the table, the focus on Install update', row('Beta <b>').nextSibling.contains(form) && form.closest('td').colSpan === 4 && doc.activeElement.textContent === 'Install update');
        check('the form names the plugin, version, repository and its address, says the settings are copied first, and when it takes effect', /Install Beta <b> 1\.2\.0\.0 from Mine\? https:\/\/example\.org\/m\.json/.test(form.textContent) && /Your settings are copied first\./.test(form.textContent) && /next restart/.test(form.textContent), form.textContent);
        check('the form warns of a repository that isn\'t Jellyfin\'s own', /isn't Jellyfin's own repository/.test(form.textContent));
        check('nothing is installed by opening it', shown.posts.length === 0);
        doc.querySelector('[data-keep]').click();
        check('Keep closes it, the focus back on Update…', !doc.querySelector('[data-updateform]') && doc.activeElement === update('b2') && shown.posts.length === 0);
        update('d4').click();
        const off = doc.querySelector('[data-updateform]').textContent;
        check('a plugin turned off: the form says the update turns it on, and Jellyfin\'s own repository has no warning', /turns it on again/.test(off) && !/isn't Jellyfin's own/.test(off), off);

        const during = await install(page, 'b2', 204);
        const post = new URL(shown.posts[0].url);
        check('Install update asks Jellyfin\'s installer for that version, by its name in the repository', shown.posts.length === 1 && shown.posts[0].type === 'POST' && post.pathname === '/Packages/Installed/Pack%20%26%20Co' &&
            post.searchParams.get('assemblyGuid') === 'b2' && post.searchParams.get('version') === '1.2.0.0' && post.searchParams.get('repositoryUrl') === MINE, shown.posts[0].url);
        check('while it installs: said, and no other button to press', during.text === 'Installing Beta <b> 1.2.0.0…' && during.button === 'Installing…' && during.disabled, JSON.stringify(during));
        check('installed: checked again and said', shown.gets.length === 2 && text('sciResult') === 'Beta <b> 1.2.0.0 is installed. It takes effect at Jellyfin\'s next restart.' && !doc.querySelector('#sciResult').className, text('sciResult'));
        check('installed: its row waits, the other updates can be installed', /Waiting for a restart/.test(row('Beta <b>').textContent) && !update('b2') && !update('h8').disabled && !doc.querySelector('#sciCheck').disabled);
        check('installing: no errors', errors.length === 0, errors.join(' | '));
        close();
    }
    for (const [status, words, name] of [
        [204, /1\.2\.0\.0 wasn't installed\. The server's log says why\./, 'a 204 that installed nothing (Jellyfin only logs a package that isn\'t a zip)'],
        [404, /wasn't installed: Jellyfin didn't find it in the repositories\./, 'a 404'],
        [500, /wasn't installed\. The server's log says why\./, 'a 500'],
        [null, /No answer about Beta <b> 1\.2\.0\.0: Jellyfin may still be installing it\./, 'no answer'],
        [504, /No answer about/, 'a proxy that gave up']
    ]) {
        const page = await open(some);
        await install(page, 'b2', status);
        check('not installed, said in error text: ' + name, words.test(page.text('sciResult')) && page.doc.querySelector('#sciResult').className === 'sciError' && !page.update('b2').disabled, page.text('sciResult'));
        page.close();
    }
    {
        const page = await open(some, after('b2', '1.2.0.0'));
        await install(page, 'b2', null);
        check('no answer, but installed: what the server has counts', / is installed\./.test(page.text('sciResult')), page.text('sciResult'));
        page.close();
        const lost = await open(some, new Error('down'));
        await install(lost, 'b2', 204);
        check('the server gone after an install: not known, said', /Couldn't see whether/.test(lost.text('sciResult')) && lost.text('sciVerdict') === 'Couldn\'t check for updates' && lost.errors.length === 0, lost.text('sciResult'));
        lost.close();
    }
    {
        // Left and shown again while an update installs: still installing, no second one.
        const page = await open(some);
        page.update('b2').click();
        page.doc.querySelector('[data-updateform] [type="submit"]').click();
        page.doc.querySelector('#SciUpdatesPage').dispatchEvent(new page.w.Event('pageshow'));
        await wait(20);
        check('shown again while it installs: still said, nothing to press', /^Installing/.test(page.text('sciResult')) && page.update('b2').textContent === 'Installing…' && page.update('h8').disabled && page.doc.querySelector('#sciCheck').disabled);
        // Restart… meanwhile, refused as Jellyfin has restarted since: what installs is still said.
        const installed = page.shown.release;
        page.w.confirm = () => true;
        page.doc.querySelector('#sciRestart').click();
        page.shown.post = 412;
        page.shown.release();
        await wait(20);
        check('Restart… refused while it installs: still said', /already restarted/.test(page.shown.alerts[0]) && /^Installing/.test(page.text('sciResult')), page.text('sciResult'));
        page.shown.post = 204;
        installed();
        await wait(20);
        check('and settled once it is done', !/^Installing/.test(page.text('sciResult')) && !page.doc.querySelector('#sciCheck').disabled);
        page.close();
        // Shown again while the look after an install is still out: that look is dropped, and the newer one says how it went.
        const late = await open(some, some, after('b2', '1.2.0.0'));
        late.update('b2').click();
        late.doc.querySelector('[data-updateform] [type="submit"]').click();
        late.shown.hold = true;
        late.shown.release();
        await until(() => late.shown.gets.length === 2);
        const dropped = late.shown.held;
        late.doc.querySelector('#SciUpdatesPage').dispatchEvent(new late.w.Event('pageshow'));
        dropped();
        await wait(20);
        check('shown again before the look after an install is in: nothing said of the old state', !/wasn't/.test(late.text('sciResult')), late.text('sciResult'));
        late.shown.held();
        await wait(20);
        check('and the newer look says it is installed', / is installed\./.test(late.text('sciResult')), late.text('sciResult'));
        late.close();
    }
    {
        const report = Object.assign({}, base, { NewestServer: Object.assign({}, newest, { Version: '13.0', Newer: true, Major: true }), Unread: [{ Name: 'Gone', Url: 'https://gone/m.json' }], Plugins: [plugin('e5', 'Epsilon', { Listed: false })] });
        const { doc, text, errors, close } = await open(report);
        check('a newer Jellyfin counts and is a finding', text('sciVerdict') === '1 update available' && /Jellyfin 13\.0 is out: this server runs 12\.4\.0/.test(text('sciFindings')));
        check('a major version: how to update, and to check the plugins first', /pull the new image/.test(text('sciJellyfin')) && /new major version/.test(text('sciJellyfin')));
        check('findings: each with the warning icon', [...doc.querySelectorAll('#sciFindings li')].every(li => li.firstChild.className === 'material-icons warning sciIcon sciWarn'), doc.querySelector('#sciFindings').innerHTML);
        check('a repository that couldn\'t be read is named, and a plugin it may list isn\'t said to be in none', /"Gone" couldn't be read, or lists no plugins.*https:\/\/gone\/m\.json/.test(text('sciFindings')) && /Not found in the repositories that could be read/.test(text('sciPlugins')), text('sciPlugins'));
        check('no errors with those', errors.length === 0, errors.join(' | '));
        close();
        const blind = await open(Object.assign({}, base, { NewestServer: null, Plugins: null }));
        check('not everything read: not said to be up to date', blind.text('sciVerdict') === 'No updates found, but not everything could be checked' && mark(blind.doc) === 'warning sciWarn' && /Unknown/.test(blind.text('sciJellyfin')) && /Check again/.test(blind.text('sciFindings')) && blind.text('sciPlugins') === 'Unknown.', blind.text('sciFindings'));
        blind.close();
        const off = await open(Object.assign({}, base, { Repositories: 0, Plugins: [plugin('e5', 'Epsilon', { Listed: false })] }));
        check('no repository turned on: said, not said to be up to date', /No plugin repository is turned on/.test(off.text('sciFindings')) && !/up to date/.test(off.text('sciVerdict')), off.text('sciVerdict'));
        off.close();
        const apart = await open(Object.assign({}, base, { Plugins: [plugin('a1', 'Alpha'), plugin('e5', 'Epsilon', { Listed: false }), plugin('g7', 'Eta', { Listed: false, Removed: true, Waiting: true })] }));
        check('a plugin in none of the repositories: said, and not everything is up to date', apart.text('sciVerdict') === 'No updates found, but not everything could be checked' && apart.text('sciFindings') === '1 plugin is in none of your repositories, so its updates can\'t be seen here.', apart.text('sciVerdict') + apart.text('sciFindings'));
        apart.close();
        const beside = await open(Object.assign({}, base, { Plugins: [plugin('a1', 'Alpha', { Held: '2.5.0.0', AutoUpdate: true, Beside: [{ Name: 'Alpha', Version: '3.0.0.0', Status: 'Malfunctioned' }, { Name: 'Alpha', Version: '2.0.0.0', Status: 'Disabled' }] })] }));
        const cells = beside.row('Alpha').cells;
        check('newer versions installed beside the one that runs: failed, or turned off, and not said to be up to date', /3\.0\.0\.0 is installed too, but failed to load\..*2\.0\.0\.0 is installed too, but turned off\./.test(cells[1].textContent) &&
            /Nothing newer than 3\.0\.0\.0 · Automatic\s*2\.5\.0\.0 isn't offered: a newer version, 3\.0\.0\.0, is installed\.$/.test(cells[2].textContent) && beside.text('sciVerdict') === 'No updates found', beside.row('Alpha').textContent + beside.text('sciVerdict'));
        beside.close();
        const back = await open(Object.assign({}, base, { Plugins: [plugin('a1', 'Alpha', { Waiting: true, Running: '2.0.0.0', Beside: [{ Name: 'Alpha', Version: '2.0.0.0', Status: 'Superseded' }] }),
            plugin('b2', 'Both', { Version: '2.0.0.0', Running: '1.0.0.0' })] }));
        check('an older version installed over a newer one: Jellyfin goes back to the newer', /2\.0\.0\.0 is installed too, and Jellyfin goes back to it within two restarts\.Waiting for a restart2\.0\.0\.0 runs now\.$/.test(back.row('Alpha').cells[1].textContent), back.row('Alpha').textContent);
        check('the older copy that runs for one start beside the newer is said to', /2\.0\.0\.01\.0\.0\.0 runs now\./.test(back.row('Both').cells[1].textContent), back.row('Both').textContent);
        back.close();
        const none = await open(Object.assign({}, base, { Plugins: [] }));
        check('no plugins', none.text('sciPlugins') === 'No plugins installed.', none.text('sciPlugins'));
        none.close();
        for (const odd of [new Error('500'), null, 'x']) {
            const page = await open(odd);
            check('odd answer: said, no errors (' + odd + ')', page.text('sciVerdict') === 'Couldn\'t check for updates' && page.errors.length === 0 && !page.doc.querySelector('#sciCheck').disabled, page.errors.join(' | '));
            page.close();
        }
    }
    {
        // Jellyfin says what it is installing: started from another page, or before this one was opened again.
        const busy = copy(some);
        busy.Plugins.find(p => p.Id === 'b2').Installing = true;
        const page = await open(busy);
        check('already installing on the server: said, not offered again, the others are', page.update('b2').disabled && page.update('b2').textContent === 'Installing…' && !page.update('h8').disabled);
        page.close();
        const slow = await open(some, busy);
        await install(slow, 'b2', 504);
        check('a proxy that gave up while Jellyfin goes on: still installing, not to be pressed again', slow.text('sciResult') === 'Jellyfin is still installing Beta <b> 1.2.0.0. Check again in a minute.' &&
            !slow.doc.querySelector('#sciResult').className && slow.update('b2').disabled, slow.text('sciResult'));
        slow.close();
    }
    {
        // Jellyfin chooses among the repositories that list a version, whichever is asked for: each is named.
        const JELLYFINS = 'https://repo.jellyfin.org/files/plugin/manifest.json';
        const two = Object.assign({}, base, { Plugins: [plugin('a1', 'Alpha', { Update: version('2.0.0.0', { Repositories: [{ Name: 'Stable', Url: JELLYFINS }, { Name: 'Mine', Url: MINE }] }), Notes: [version('2.0.0.0')] })] });
        const page = await open(two);
        page.update('a1').click();
        const both = page.doc.querySelector('[data-updateform]').textContent;
        check('a version two repositories list: both named, with the warning when one isn\'t Jellyfin\'s own', /from Stable\? .*Mine .*https:\/\/example\.org\/m\.json.*Jellyfin chooses/.test(both) && /aren't all Jellyfin's own/.test(both), both);
        page.close();
        const one = Object.assign({}, base, { Unread: [{ Name: 'Gone', Url: 'https://gone/m.json' }], Plugins: [plugin('a1', 'Alpha', { Update: version('2.0.0.0', { Repositories: [{ Name: 'Stable', Url: JELLYFINS }] }), Notes: [version('2.0.0.0')] })] });
        const blind = await open(one);
        blind.update('a1').click();
        const may = blind.doc.querySelector('[data-updateform]').textContent;
        check('a repository that couldn\'t be read may list it too: said, with the warning', /Gone .*https:\/\/gone\/m\.json.*couldn't be read/.test(may) && /aren't all Jellyfin's own/.test(may), may);
        blind.close();
    }
    {
        const { w, doc, shown, text, close } = await open(some);
        let opened = 0;
        w.ServerControlInterface = { openRestartDialog: () => { opened++; return true; } };
        doc.querySelector('#sciRestart').click();
        check('Restart… opens the restart dialog', opened === 1 && shown.posts.length === 0);
        w.ServerControlInterface = { openRestartDialog: () => false };
        w.confirm = () => true;
        doc.querySelector('#sciRestart').click();
        shown.release();
        await wait(20);
        check('without the dialog it asks, then restarts', /ServerControlInterface\/Restart$/.test(shown.posts[0].url) && text('sciResult') === 'Restarting now.');
        shown.post = 409;
        doc.querySelector('#sciRestart').click();
        shown.release();
        await wait(20);
        check('a restart already under way is said', /already restarting/.test(shown.alerts[0]));
        shown.post = null;
        doc.querySelector('#sciRestart').click();
        shown.release();
        await wait(20);
        check('a restart whose answer is lost: it may be restarting', /may be restarting/.test(shown.alerts[1]), shown.alerts[1]);
        shown.post = 412;
        shown.down = true; // nor can the versions be read again
        doc.querySelector('#sciRestart').click();
        shown.release();
        await wait(20);
        check('Jellyfin restarted since the page was drawn (412): it isn\'t again, said', shown.posts.every(p => JSON.parse(p.data).BootId === 'boot-1') && /already restarted/.test(shown.alerts[2]) && !/Restarting/.test(text('sciResult')), text('sciResult') + JSON.stringify(shown.posts[0]) + shown.alerts[2]);
        doc.querySelector('#sciRestart').click();
        const again = shown.posts[shown.posts.length - 1].data;
        shown.release();
        await wait(20);
        check('...asked again: of the start that refused it, as the page couldn\'t read it', JSON.parse(again).BootId === 'boot-2', again);
        close();
    }
    {
        // A newer version Jellyfin's installer can't install: named, with why, not "up to date".
        const { doc, row, text, close } = await open(Object.assign({}, base, { Plugins: [plugin('a1', 'Alpha <b>', { Blocked: '1.3.0.0', BlockedBy: '1.2.0.0' }), plugin('b2', 'Beta')] }));
        check('a version that can\'t be installed: said by its plugin, no Update…', /1\.3\.0\.0Jellyfin can't install it/.test(row('Alpha <b>').textContent) && !/Up to date/.test(row('Alpha <b>').textContent) &&
            !doc.querySelector('[data-update]') && /Up to date/.test(row('Beta').textContent), row('Alpha <b>').textContent);
        check('a version that can\'t be installed: the verdict, and why', text('sciVerdict') === '1 newer version found, but Jellyfin can\'t install it' &&
            /Alpha <b> 1\.3\.0\.0 can't be installed: .*which Jellyfin 1\.2\.0\.0 needs/.test(text('sciFindings')) && !doc.querySelector('#sciFindings b'), text('sciVerdict') + ' / ' + text('sciFindings'));
        close();
    }
    {
        // A form opened while a check is out stays when its answer offers the same update, with the focus in it; with
        // another update, it goes, and the focus is on Update….
        const other = copy(some);
        other.Plugins.find(p => p.Id === 'b2').Update.Version = '1.3.0.0';
        const taken = copy(other);
        taken.Plugins.find(p => p.Id === 'b2').Installing = true;
        const { doc, shown, update, close } = await open(some, some, other, taken);
        const button = doc.querySelector('#sciCheck');
        shown.hold = true;
        button.focus();
        button.click();
        loseFocus(doc);
        update('b2').click();
        doc.querySelector('[data-keep]').focus();
        shown.held();
        await wait(10);
        check('checked again with a form open: the same update: it stays, the focus in it', !!doc.querySelector('[data-updateform="b2"]') && doc.activeElement === doc.querySelector('[data-keep]'),
            doc.activeElement.outerHTML.slice(0, 100));
        button.click();
        shown.held();
        await wait(10);
        check('checked again with a form open: another update: it goes, the focus on Update…', !doc.querySelector('[data-updateform]') && doc.activeElement === update('b2'), doc.activeElement.outerHTML.slice(0, 100));
        // Jellyfin installing it since (another administrator, its own task): a second install would run beside the first.
        update('b2').click();
        doc.querySelector('[type="submit"]').focus();
        button.click();
        shown.held();
        await wait(10);
        check('checked again with a form open: Jellyfin installs it meanwhile: the form goes, the focus not lost', !doc.querySelector('[data-updateform]') && update('b2').disabled &&
            doc.activeElement === doc.querySelector('#sciResult'), doc.activeElement.outerHTML.slice(0, 100));
        doc.activeElement.blur();
        button.focus();
        button.click();
        loseFocus(doc);
        shown.held();
        await wait(10);
        check('Check again: the focus back on it', doc.activeElement === button && !button.disabled, doc.activeElement.outerHTML.slice(0, 100));
        close();
    }
});
