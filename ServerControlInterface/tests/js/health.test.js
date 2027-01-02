// The Server health page (healthPage.html) in a simulated jellyfin-web dashboard (jsdom): the verdict and findings,
// storage, failed tasks, log errors and server facts drawn from a report, Check again, and odd answers.
// Run: node health.test.js (jsdom from the repository's node_modules)
'use strict';
const fs = require('fs');
const path = require('path');
const { pageChecks, wait, loseFocus, mark } = require('./pages');

const html = fs.readFileSync(path.join(__dirname, '../../Jellyfin.Plugin.ServerControlInterface/Configuration/healthPage.html'), 'utf8');

const { check, run, pageWindow, start } = pageChecks();
const iso = ms => new Date(ms).toISOString();
const G = 1073741824;
const now = Date.now();

const sick = {
    CheckedUtc: iso(now), LogNewestUtc: iso(now - 6e4),
    Findings: [
        { Level: 'Error', Area: 'Libraries', Text: 'Shows: /media/shows isn\'t there.' },
        { Level: 2, Area: 'Storage', Text: 'The disk with Transcodes has 1.0 GB free.' },
        { Level: 'Warning', Area: 'Tasks', Text: 'The scheduled task "Scan" failed.' }
    ],
    Disks: [
        { Id: 'a', StorageType: 'ext4', FreeBytes: G, TotalBytes: 100 * G, Level: 'Error', Folders: [{ Label: 'Transcodes', Path: '/cache/transcodes', Server: true }] },
        { Id: 'b', FreeBytes: 500 * G, TotalBytes: 4096 * G, Level: 'Ok', Folders: [{ Label: 'Movies', Path: '/media/movies' }, { Label: 'Music', Path: '/media/music' }] }
    ],
    Missing: [{ Label: 'Shows', Path: '/media/shows', Found: false }],
    StorageTimedOut: false,
    FailedTasks: [{ Name: 'Scan Media Library', EndUtc: iso(now - 3600000), Error: 'Access denied' }],
    LogErrors: [
        { Source: 'Main', Message: 'Database is locked', Count: 1, LastUtc: iso(now - 60000), Fatal: true },
        { Source: 'ProviderManager', Message: 'Error downloading image', Exception: 'System.Net.Http.HttpRequestException: Connection refused', Count: 14, LastUtc: iso(now - 120000), Fatal: false }
    ],
    FfmpegPath: '/usr/lib/jellyfin-ffmpeg/ffmpeg', FfmpegVersion: '7.1.1',
    HardwareAcceleration: 'none', ServerVersion: '12.4.0', StartedUtc: iso(now - (26 * 3600000 + 5 * 60000)), UncleanStarts: 2
};
const fine = { CheckedUtc: iso(now), Findings: [], LogNewestUtc: iso(now - 6e4), Disks: [{ Id: 'a', FreeBytes: 400 * G, TotalBytes: 1000 * G, Level: 0, Folders: [{ Label: 'Server data', Path: '/config', Server: true }] }],
    Missing: [], FailedTasks: [], LogErrors: [], FfmpegPath: '/ffmpeg', FfmpegVersion: '7.1', HardwareAcceleration: 'qsv', ServerVersion: '12.4.0', StartedUtc: iso(now - 30000), UncleanStarts: 0 };

async function open(answers) {
    const w = pageWindow(html, 'ServerControlHealth');
    // shown.hold: each check waits for the test to answer it (shown.held[i](report or Error)).
    const shown = { loading: 0, gets: [], hold: false, held: [] };
    w.Dashboard = { showLoadingMsg: () => { shown.loading++; }, hideLoadingMsg: () => { shown.loading--; } };
    let i = 0;
    w.ApiClient = {
        getUrl: p => 'http://srv/' + p,
        getJSON: url => {
            shown.gets.push(url);
            if (shown.hold) {
                return new Promise((resolve, reject) => shown.held.push(x => x instanceof Error ? reject(x) : resolve(JSON.parse(JSON.stringify(x)))));
            }
            const a = Array.isArray(answers) ? answers[Math.min(i++, answers.length - 1)] : answers;
            return a instanceof Error ? Promise.reject(a) : Promise.resolve(JSON.parse(JSON.stringify(a)));
        }
    };
    const errors = await start(w, 'SciHealthPage');
    return { w, doc: w.document, shown, errors, close: () => setTimeout(() => w.close(), 80) };
}

run(async () => {
    {
        const { doc, shown, errors, close } = await open([sick, fine]);
        check('asks the Health endpoint', /ServerControlInterface\/Health$/.test(shown.gets[0]));
        check('verdict: problems and things to look at counted', doc.querySelector('#sciVerdict').textContent === '2 problems and 1 thing to look at', doc.querySelector('#sciVerdict').textContent);
        const items = [...doc.querySelectorAll('#sciFindings li')];
        const icons = items.map(li => li.querySelector('.material-icons').className);
        check('findings: errors in error text with its icon, warnings with theirs (levels as names or numbers)', items.length === 3 && items.slice(0, 2).every(li => li.querySelector('span.sciError:not(.material-icons)')) &&
            !items[2].querySelector('.sciError') && icons.join() === 'material-icons error sciIcon sciError,material-icons error sciIcon sciError,material-icons warning sciIcon sciWarn', icons.join());
        check('verdict: the worst finding\'s icon, hidden from screen readers (the words say it)', mark(doc) === 'error sciError' && doc.querySelector('#sciMark').getAttribute('aria-hidden') === 'true', mark(doc));
        check('findings: when it was checked', /^Checked /.test(doc.querySelector('#sciChecked').textContent));
        const disks = [...doc.querySelectorAll('#sciStorage tbody tr')];
        check('storage: one row a disk, free of total with a share', disks.length === 2 && /1\.0 GB of 100\.0 GB \(1%\)/.test(disks[0].textContent) && /500\.0 GB of 4\.0 TB \(12%\)/.test(disks[1].textContent), disks.map(d => d.textContent).join(' / '));
        check('storage: the full disk in error text, the fine one plain', !!disks[0].querySelector('.sciError') && !disks[1].querySelector('.sciError, .sciDot'));
        const bars = disks.map(d => d.querySelector('.sciBar > div'));
        check('storage: a bar with the share used, in its level\'s colour', bars[0].style.width === '99%' && bars[0].className === 'sciBad' && bars[1].style.width === '88%' && bars[1].className === 'sciGood',
            bars.map(b => b.outerHTML).join(' / '));
        check('storage: folders with their paths, the file system named', /Transcodes/.test(disks[0].textContent) && /\/cache\/transcodes/.test(disks[0].textContent) && /ext4/.test(disks[0].textContent) && /Movies.*Music/.test(disks[1].textContent));
        check('storage: the description gives both levels for a disk with only libraries, as the server judges it (HealthRules.DiskLevel)',
            /A disk with only libraries is a problem under 1 GB, and worth a look under 5 GB\./.test(doc.querySelector('#sciStorage .fieldDescription').textContent),
            doc.querySelector('#sciStorage .fieldDescription').textContent);
        check('storage: missing folders named, in error text', /Not there/.test(doc.querySelector('#sciStorage').textContent) && [...doc.querySelectorAll('#sciStorage p.sciError')].some(p => /Shows \/media\/shows/.test(p.textContent)));
        check('tasks: name and error', /Scan Media Library/.test(doc.querySelector('#sciTasks').textContent) && /Access denied/.test(doc.querySelector('#sciTasks .sciError').textContent));
        const log = [...doc.querySelectorAll('#sciLog tbody tr')];
        check('log: groups with counts, fatal marked, exception shown', log.length === 2 && /Fatal: Database is locked/.test(log[0].textContent) && /14/.test(log[1].textContent) &&
            /HttpRequestException/.test(log[1].textContent), log.map(r => r.textContent).join(' / '));
        check('log: points at the Server log page', /Server log \(in the side panel\)/.test(doc.querySelector('#sciLog').textContent));
        const server = doc.querySelector('#sciServer').textContent;
        check('server: version, uptime, ffmpeg, acceleration in words, crashes', /12\.4\.0/.test(server) && /1 day 2h/.test(server) && /7\.1\.1/.test(server) && /jellyfin-ffmpeg/.test(server) &&
            /None: converting uses the CPU/.test(server) && /Crashes in 30 days.*2/.test(server), server);
        check('server: facts without a header row, kept two columns on phones', !doc.querySelector('#sciServer thead') && !!doc.querySelector('#sciServer.sciFacts'));
        check('server: crashes marked with a dot', !!doc.querySelector('#sciServer .sciDot'));
        check('phone labels on the tables', doc.querySelectorAll('#sciLog tbody tr')[0].querySelectorAll('.sciLabel').length === 3);
        check('spinner gone, no errors', shown.loading === 0 && errors.length === 0, errors.join(' | '));

        doc.querySelector('#sciCheck').click();
        check('Check again: off while checking', doc.querySelector('#sciCheck').disabled && doc.querySelector('#sciVerdict').textContent === 'Checking…' && mark(doc) === 'hourglass_empty', mark(doc));
        await wait(20);
        check('Check again: draws the new report', shown.gets.length === 2 && doc.querySelector('#sciVerdict').textContent === 'Nothing wrong found' && mark(doc) === 'check_circle sciGood' && !doc.querySelector('#sciCheck').disabled);
        check('fine: nothing listed, faded words', doc.querySelectorAll('#sciFindings li').length === 0 && /^None failed the last time they ran\.$/.test(doc.querySelector('#sciTasks .sciNothing').textContent) &&
            /^None found\.$/.test(doc.querySelector('#sciLog .sciNothing').textContent) && /None/.test(doc.querySelector('#sciServer .sciNothing').textContent));
        check('fine: no missing folders, acceleration in the Sessions page\'s words', !/Not there/.test(doc.querySelector('#sciStorage').textContent) &&
            /Hardware acceleration.*Intel Quick Sync/.test(doc.querySelector('#sciServer').textContent) && !/qsv/.test(doc.querySelector('#sciServer').textContent) &&
            /Under 1m/.test(doc.querySelector('#sciServer').textContent), doc.querySelector('#sciServer').textContent);
        const unread = await open([Object.assign({}, sick, { FailedTasks: [], UnreadTasks: [{ Name: 'Scan <b>' }] }), Object.assign({}, sick, { UnreadTasks: [{ Name: 'Clean' }] })]);
        const tasks = () => unread.doc.querySelector('#sciTasks').textContent;
        const alone = tasks();
        unread.doc.querySelector('#sciCheck').click();
        await wait(20);
        check('tasks: one whose last result couldn\'t be read is said, not taken as fine', /Scan <b>: its last result couldn't be read/.test(alone) && !/None failed/.test(alone) &&
            /Clean: its last result/.test(tasks()) && /Scan Media Library/.test(tasks()), alone + ' / ' + tasks());
        unread.close();
        check('design: colours only from Jellyfin\'s theme', !/style="[^"]*color/.test(html) &&
            (html.match(/#[0-9a-fA-F]{6}\b|rgba?\(/g) || []).length === (html.match(/var\(--jf-palette-[\w-]+, (#[0-9a-fA-F]{6}|rgba?\()/g) || []).length);
        check('design: one style block scoped under the page id', (html.match(/<style>/g) || []).length === 1 &&
            html.split('<style>')[1].split('</style>')[0].split('\n').filter(l => /\{/.test(l) && !/@media/.test(l)).every(l => /#SciHealthPage/.test(l)));
        close();
    }
    {
        const { doc, errors, close } = await open({ Findings: [{ Level: 1, Text: 'x' }], Disks: [], Missing: [], StorageTimedOut: true, FfmpegPath: null });
        check('timed out: said, with a dot', /didn't answer in time/.test(doc.querySelector('#sciStorage').textContent) && !!doc.querySelector('#sciStorage .sciDot') && !/No disks reported/.test(doc.querySelector('#sciStorage').textContent));
        check('no ffmpeg: in error text', /Not found/.test(doc.querySelector('#sciServer .sciError').textContent));
        check('one warning in words, with its icon', doc.querySelector('#sciVerdict').textContent === '1 thing to look at' && mark(doc) === 'warning sciWarn', mark(doc));
        check('timed out: no errors', errors.length === 0, errors.join(' | '));
        close();
    }
    {
        // The storage check failed: its finding says so at the top; below, a faded line says it wasn't checked, not "No disks
        // reported".
        const { doc, errors, close } = await open({ Findings: [{ Level: 1, Text: 'The storage check failed (x)' }], Disks: [], Missing: [], StorageError: 'x' });
        const storage = doc.querySelector('#sciStorage');
        check('storage failed: not "No disks reported"', !/No disks reported/.test(storage.textContent), storage.textContent);
        check('storage failed: a faded line says the disks and library folders weren\'t checked', [...storage.querySelectorAll('p.sciNothing')].map(p => p.textContent).join('|') ===
            'The storage check failed: the disks and library folders weren\'t checked.' && errors.length === 0, storage.innerHTML);
        close();
    }
    {
        // The server sets StorageError whenever the check failed, an empty message included (HealthService: StorageError is { }).
        const { doc, close } = await open({ Findings: [{ Level: 1, Text: 'The storage check failed (): the disks and library folders weren\'t checked.' }], Disks: [], Missing: [], StorageError: '' });
        const storage = doc.querySelector('#sciStorage');
        check('storage failed with an empty message: said as failed, not "No disks reported"', !/No disks reported/.test(storage.textContent) &&
            /The storage check failed: the disks and library folders weren't checked\./.test(storage.textContent), storage.textContent);
        close();
    }
    {
        // No disks and the check fine (the server's null): said as such, no failure.
        const { doc, close } = await open({ Findings: [], Disks: [], Missing: [], StorageTimedOut: false, StorageError: null });
        const storage = doc.querySelector('#sciStorage');
        check('no disks, the check fine: "No disks reported.", no failure', /No disks reported\./.test(storage.textContent) && !/storage check failed/.test(storage.textContent), storage.textContent);
        close();
    }
    {
        // A folder whose free space the system doesn't give; no entry read from the log, then one, with and without errors.
        const some = Object.assign({}, fine, { Disks: [], Unmeasured: [{ Label: 'Shows', Path: '/media/shows' }], LogNewestUtc: null });
        const { doc, errors, close } = await open([some, fine, sick, Object.assign({}, fine, { LogReadUtc: iso(now - 12e4) })]);
        const text = id => doc.querySelector(id).textContent;
        check('storage: a folder whose free space isn\'t known is named, not "No disks reported"', /Free space not known:Shows \/media\/shows/.test(text('#sciStorage')) && !/No disks reported/.test(text('#sciStorage')), text('#sciStorage'));
        const looks = 'Looks at the last 24 hours of Jellyfin\'s log, in its usual format: at most the last 4 MB of a file, 16 MB in all. ';
        check('log: no entry read: says so, and why it can be', text('#sciLog').startsWith('None found.' + looks + 'It found no entry to read: Jellyfin may log only errors'), text('#sciLog'));
        doc.querySelector('#sciCheck').click();
        await wait(20);
        const none = text('#sciLog');
        doc.querySelector('#sciCheck').click();
        await wait(20);
        const read = looks + 'The newest entry it read is from ' + new Date(now - 6e4).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + '.';
        check('log: says what it looks at and the newest entry it read, with none found and with some', none === 'None found.' + read &&
            /Database is locked/.test(text('#sciLog')) && text('#sciLog').endsWith(read) && errors.length === 0, none + ' / ' + text('#sciLog'));
        doc.querySelector('#sciCheck').click();
        await wait(20);
        check('log: read for an earlier check: says when', /\. It was read for the check begun at .*\d.*\.$/.test(text('#sciLog')), text('#sciLog'));
        close();
    }
    {
        // The log's drive or share didn't answer, or is slow: not read is not "none found".
        for (const [LogSlow, words] of [[false, 'The log wasn\'t read: the drive or share it is on isn\'t answering.'],
            [true, 'The log is still being read: the drive or share it is on is slow. Check again in a minute.']]) {
            const { doc, errors, close } = await open(Object.assign({}, fine, { LogTimedOut: true, LogSlow, LogNewestUtc: null }));
            const log = doc.querySelector('#sciLog').textContent;
            check('log: not read in time, ' + (LogSlow ? 'its drive slow' : 'its drive silent') + ': says so, not that none was found', log === words && errors.length === 0, log);
            close();
        }
    }
    {
        const odd = { Findings: 'x', Disks: [{ FreeBytes: 'lots', Folders: null, Level: 'Weird' }, null].filter(Boolean), Missing: [{ Label: '<b>x</b>', Path: '<i>p</i>' }],
            FailedTasks: [{ Name: '<u>t</u>', EndUtc: 'never' }], LogErrors: [{ Message: '<script>alert(1)</script>', Count: 'many' }], StartedUtc: 'soon', ServerVersion: '<s>v</s>' };
        const { doc, errors, shown, close } = await open(odd);
        check('odd: still draws, everything escaped', !doc.querySelector('#SciHealthPage .content-primary b, #SciHealthPage .content-primary i, #SciHealthPage .content-primary u, #SciHealthPage .content-primary s, #sciLog script') &&
            /<script>alert\(1\)<\/script>/.test(doc.querySelector('#sciLog').textContent));
        check('odd: no errors, spinner gone', errors.length === 0 && shown.loading === 0, errors.join(' | '));
        close();
    }
    {
        // Check again failing after a report: nothing of the last report is left, its time included.
        const { doc, close } = await open([sick, new Error('500')]);
        doc.querySelector('#sciCheck').click();
        await wait(20);
        check('Check again failing: the last report\'s time gone too', doc.querySelector('#sciVerdict').textContent === 'Couldn\'t check the server' &&
            doc.querySelector('#sciChecked').textContent === '', doc.querySelector('#sciChecked').textContent);
        close();
    }
    {
        // Shown again while a check is out (left and back), the second check answering first: the first's older report
        // isn't drawn over it.
        const { w, doc, shown, errors, close } = await open(sick);
        shown.hold = true;
        doc.querySelector('#SciHealthPage').dispatchEvent(new w.Event('pageshow'));
        doc.querySelector('#SciHealthPage').dispatchEvent(new w.Event('pageshow'));
        shown.held[1](fine);
        await wait(10);
        shown.held[0](sick);
        await wait(10);
        check('two checks out, the second answering first: the first\'s older report not drawn over it', shown.held.length === 2 &&
            doc.querySelector('#sciVerdict').textContent === 'Nothing wrong found' && !doc.querySelector('#sciCheck').disabled && shown.loading === 0 && errors.length === 0,
            doc.querySelector('#sciVerdict').textContent + ' / ' + shown.loading);
        close();
    }
    {
        // A browser takes the focus from a button as it is disabled: back on Check again once it is, unless it went elsewhere.
        const { doc, shown, close } = await open(fine);
        const button = doc.querySelector('#sciCheck');
        shown.hold = true;
        button.focus();
        button.click();
        loseFocus(doc);
        shown.held[0](fine);
        await wait(10);
        const back = doc.activeElement === button;
        button.click();
        const link = doc.body.appendChild(doc.createElement('button'));
        link.focus();
        shown.held[1](fine);
        await wait(10);
        check('Check again: the focus back on it once the report is in, not taken from elsewhere', back && doc.activeElement === link, back + ' ' + doc.activeElement.outerHTML);
        close();
    }
    {
        const { doc, errors, shown, close } = await open(new Error('500'));
        check('server error: says so, nothing else drawn', doc.querySelector('#sciVerdict').textContent === 'Couldn\'t check the server' && doc.querySelector('#sciStorage').innerHTML === '' &&
            shown.loading === 0 && errors.length === 0 && !doc.querySelector('#sciCheck').disabled);
        close();
    }
});
