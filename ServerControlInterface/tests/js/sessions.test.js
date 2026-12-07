// The Sessions page (sessionsPage.html) in a simulated jellyfin-web dashboard (jsdom): the load tiles, who plays what
// and how, the Stop form, the message to everyone, refreshing, and odd answers from the server.
// Run: node sessions.test.js (jsdom from the repository's node_modules)
'use strict';
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const html = fs.readFileSync(path.join(__dirname, '../../Jellyfin.Plugin.ServerControlInterface/Configuration/sessionsPage.html'), 'utf8');

let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL', name, detail === undefined ? '' : detail); }
}
const wait = ms => new Promise(r => setTimeout(r, ms));
const iso = ms => new Date(ms).toISOString();
const T = 10000000; // ticks per second

const full = {
    Load: { JellyfinCpu: 12.4, FfmpegCpu: 61.2, FfmpegProcesses: 1, Cores: 8, JellyfinMemoryBytes: 734003200, MemoryTotalBytes: 4294967296, MemoryAvailableBytes: 2147483648, MemoryIsContainerLimit: true },
    Playing: 3, Transcoding: 1, TranscodeBitrate: 8000000,
    Sessions: [
        { Id: 's1', User: 'Sam', Device: 'Living room TV', Client: 'Jellyfin Android TV', ClientVersion: '0.18.1', Remote: true, CanControl: true, LastActivityUtc: iso(Date.now()),
            Playing: { Title: 'Pilot', Series: 'The Show', Type: 'Episode', PositionTicks: 754 * T, RuntimeTicks: 2700 * T, Paused: false, How: 'Transcode',
                VideoDirect: false, AudioDirect: true, FromVideoCodec: 'hevc', FromWidth: 3840, FromHeight: 2160, FromHdr: 'HDR10', FromAudioCodec: 'eac3', FromAudioChannels: 6,
                ToVideoCodec: 'h264', ToWidth: 1920, ToHeight: 1080, Bitrate: 8000000, Hardware: 'qsv', Reasons: ['VideoCodecNotSupported', 'ContainerBitrateExceedsLimit'] } },
        { Id: 's2', User: 'Alex', Device: 'Phone', Client: 'Jellyfin Web', CanControl: false, LastActivityUtc: iso(Date.now()),
            Playing: { Title: 'A Film', PositionTicks: 0, RuntimeTicks: 0, Paused: true, How: 'DirectPlay' } },
        { Id: 's3', User: 'Kim', Device: 'Laptop', CanControl: true, LastActivityUtc: iso(Date.now()),
            Playing: { Title: 'Song', How: 'Remux' } },
        { Id: 's4', User: 'Lee', Device: 'Tablet', LastActivityUtc: iso(Date.now() - 600000) }
    ]
};

async function open(answers, opts = {}) {
    const dom = new JSDOM(html, { url: 'http://srv/web/index.html#/configurationpage?name=ServerControlSessions', runScripts: 'outside-only', pretendToBeVisual: true });
    const w = dom.window;
    const shown = { loading: 0, alerts: [], ajax: [], gets: 0 };
    w.SCI_TEST_SESSIONS_EVERY = opts.every || 60000;
    w.Dashboard = { showLoadingMsg: () => { shown.loading++; }, hideLoadingMsg: () => { shown.loading--; }, alert: m => shown.alerts.push(m) };
    let i = 0;
    w.ApiClient = {
        getUrl: p => 'http://srv/' + p,
        getJSON: () => {
            shown.gets++;
            const a = Array.isArray(answers) ? answers[Math.min(i++, answers.length - 1)] : answers;
            return a instanceof Error ? Promise.reject(a) : Promise.resolve(JSON.parse(JSON.stringify(a)));
        },
        ajax: o => { shown.ajax.push(o); return opts.ajaxFails ? Promise.reject(new Error('404')) : Promise.resolve(opts.ajaxAnswer); }
    };
    const errors = [];
    w.addEventListener('error', e => errors.push(e.message));
    w.onunhandledrejection = e => errors.push(String(e.reason));
    for (const s of w.document.querySelectorAll('script')) { w.eval(s.textContent); }
    w.document.querySelector('#SciSessionsPage').dispatchEvent(new w.Event('pageshow'));
    await wait(50);
    return { w, doc: w.document, shown, errors, close: () => { w.document.querySelector('#SciSessionsPage').dispatchEvent(new w.Event('pagehide')); setTimeout(() => w.close(), 80); } };
}

(async () => {
    {
        const { w, doc, shown, errors, close } = await open(full);
        const tiles = [...doc.querySelectorAll('#sciLoad > div')].map(t => t.textContent);
        check('load: five tiles in words', tiles.join('|') === 'Playing3|Converting1|Jellyfin CPU12%|Converting CPU61%|Memory free2.0 GB', tiles.join('|'));
        const note = doc.querySelector('#sciLoadNote').textContent;
        check('load: the note names cores, memory and the container limit', /all 8 cores/.test(note) && /Jellyfin uses 700 MB of memory, of 4\.0 GB \(the container's limit\)/.test(note) && /8\.0 Mbps in all/.test(note), note);
        const rows = [...doc.querySelectorAll('#sciPlaying tbody tr')];
        check('playing: one row per player, idle ones apart', rows.length === 3 && doc.querySelectorAll('#sciIdle tbody tr').length === 1 && /Lee/.test(doc.querySelector('#sciIdle').textContent));
        const sam = rows[0].textContent;
        check('playing: who, device, app, over the internet', /Sam/.test(sam) && /Living room TV · Jellyfin Android TV 0\.18\.1/.test(sam) && /Over the internet/.test(sam), sam);
        check('playing: series and title, position of length', /The Show · Pilot/.test(sam) && /12:34 of 45:00/.test(sam), sam);
        check('playing: converting in words, with a dot', !!rows[0].querySelector('.sciDot') && /Video HEVC 4K HDR10 → H\.264 1080p/.test(sam) && /Audio kept \(Dolby Digital Plus 5\.1\)/.test(sam), sam);
        check('playing: bitrate and hardware', /8\.0 Mbps, by Intel Quick Sync/.test(sam), sam);
        check('playing: reasons in words, with a tip for the bitrate limit', /Because /.test(sam) && !/VideoCodecNotSupported/.test(sam) && /internet streaming limit/.test(sam), sam);
        check('playing: direct play, paused, no length', /Direct play/.test(rows[1].textContent) && /Paused/.test(rows[1].textContent) && !rows[1].querySelector('.sciDot'), rows[1].textContent);
        check('playing: a device that takes no commands has no Stop', !rows[1].querySelector('[data-stop]') && /Takes no commands/.test(rows[1].textContent));
        check('playing: repackaged', /Repackaged/.test(rows[2].textContent));
        check('phone labels: each cell after the first names its column', rows[0].querySelectorAll('.sciLabel').length === 2 && rows[0].querySelector('.sciLabel').textContent === 'Playing');
        check('spinner gone, no errors', shown.loading === 0 && errors.length === 0, errors.join(' | '));

        rows[0].querySelector('[data-stop]').click();
        const form = doc.querySelector('[data-stopform="s1"]');
        check('stop: a form opens under the row, focused on the message', !!form && doc.activeElement === form.querySelector('[data-stopmessage]'));
        form.querySelector('[data-keep]').click();
        check('stop: Keep playing closes it, nothing sent', !doc.querySelector('[data-stopform]') && shown.ajax.length === 0);
        doc.querySelector('[data-stop="s1"]').click();
        doc.querySelector('[data-stopmessage]').value = '  Time for bed  ';
        doc.querySelector('[data-stopform]').dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
        await wait(20);
        check('stop: POST to the session with the trimmed message', shown.ajax.length === 1 && shown.ajax[0].type === 'POST' && /Sessions\/s1\/Stop$/.test(shown.ajax[0].url) && JSON.parse(shown.ajax[0].data).Message === 'Time for bed', JSON.stringify(shown.ajax));
        check('stop: form closed, list loaded again', !doc.querySelector('[data-stopform]') && shown.gets === 2);

        doc.querySelector('#sciMessageText').value = '  ';
        doc.querySelector('#sciMessageForm').dispatchEvent(new w.Event('submit', { cancelable: true }));
        check('message: an empty one isn\'t sent', shown.ajax.length === 1);
        check('design: colours only from Jellyfin\'s theme', !/style="[^"]*color/.test(html) &&
            (html.match(/#[0-9a-fA-F]{6}\b|rgba?\(/g) || []).length === (html.match(/var\(--jf-palette-[\w-]+, (#[0-9a-fA-F]{6}|rgba?\()/g) || []).length);
        check('design: one style block scoped under the page id', (html.match(/<style>/g) || []).length === 1 &&
            html.split('<style>')[1].split('</style>')[0].split('\n').filter(l => /\{/.test(l) && !/@media/.test(l)).every(l => /#SciSessionsPage/.test(l)));
        close();
    }
    {
        const { w, doc, shown, close } = await open(full, { ajaxAnswer: { Sent: 3 } });
        doc.querySelector('#sciMessageText').value = ' Restarting at 2 ';
        doc.querySelector('#sciMessageForm').dispatchEvent(new w.Event('submit', { cancelable: true }));
        await wait(20);
        check('message: sent to everyone, the count said, the box emptied', /Sessions\/Message$/.test(shown.ajax[0].url) && JSON.parse(shown.ajax[0].data).Text === 'Restarting at 2' &&
            doc.querySelector('#sciMessageResult').textContent === 'Sent to 3 devices.' && doc.querySelector('#sciMessageText').value === '');
        close();
    }
    {
        const { w, doc, shown, close } = await open(full, { ajaxFails: true });
        doc.querySelector('[data-stop="s1"]').click();
        doc.querySelector('[data-stopform]').dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
        await wait(20);
        check('stop failed: says so', shown.alerts.length === 1 && /didn't stop/.test(shown.alerts[0]));
        doc.querySelector('#sciMessageText').value = 'x';
        doc.querySelector('#sciMessageForm').dispatchEvent(new w.Event('submit', { cancelable: true }));
        await wait(20);
        check('message failed: says so', /wasn't sent/.test(doc.querySelector('#sciMessageResult').textContent));
        close();
    }
    {
        // Refreshes on its own, but leaves an open Stop form alone.
        const second = JSON.parse(JSON.stringify(full));
        second.Sessions[0].Playing.Title = 'Second episode';
        second.Playing = 4;
        const { doc, shown, close } = await open([full, second, second, second], { every: 100 });
        doc.querySelector('[data-stop="s1"]').click();
        await wait(100);
        check('refresh: the tiles update while a Stop form is open', shown.gets >= 2 && /Playing4/.test(doc.querySelector('#sciLoad').textContent));
        check('refresh: the Playing table waits for the form', !!doc.querySelector('[data-stopform]') && /Pilot/.test(doc.querySelector('#sciPlaying').textContent), doc.querySelector('#sciPlaying').innerHTML.slice(0, 300));
        doc.querySelector('[data-keep]').click();
        check('refresh: closing the form shows the new state', /Second episode/.test(doc.querySelector('#sciPlaying').textContent));
        close();
        const gets = shown.gets;
        await wait(250);
        check('refresh: stops when the page is left', shown.gets === gets, shown.gets - gets);
    }
    {
        const { doc, errors, shown, close } = await open({ Sessions: [] });
        check('empty: nobody playing, faded', /Nobody is playing anything/.test(doc.querySelector('#sciPlaying .sciNothing').textContent) && /Nobody else/.test(doc.querySelector('#sciIdle').textContent));
        check('empty: tiles faded, no errors', doc.querySelectorAll('#sciLoad .sciNothing').length === 5 && errors.length === 0 && shown.loading === 0, errors.join(' | '));
        close();
    }
    {
        const odd = { Load: 'x', Sessions: [null, { Id: '"><b>x</b>', User: '<i>me</i>', CanControl: true, Playing: { Title: '<u>t</u>', How: 'Transcode', Reasons: 'x', Bitrate: 'fast' } }] };
        const { doc, errors, close } = await open(odd);
        check('odd: still draws, names escaped', doc.querySelectorAll('#sciPlaying tbody tr').length === 1 && !doc.querySelector('#sciPlaying i, #sciPlaying u, #sciPlaying b b') && /<i>me<\/i>/.test(doc.querySelector('#sciPlaying').textContent));
        check('odd: no errors', errors.length === 0, errors.join(' | '));
        close();
    }
    {
        const { doc, errors, shown, close } = await open(new Error('500'));
        check('server error: says so', /Couldn't load the sessions/.test(doc.querySelector('#sciPlaying .sciError').textContent) && shown.loading === 0 && errors.length === 0);
        close();
    }
    await wait(150);
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})();
