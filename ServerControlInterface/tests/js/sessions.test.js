// The Sessions page (sessionsPage.html) in a simulated jellyfin-web dashboard (jsdom): the load tiles, who plays what
// and how, the Stop form, the message to everyone, refreshing, and odd answers from the server.
// Run: node sessions.test.js (jsdom from the repository's node_modules)
'use strict';
const fs = require('fs');
const path = require('path');
const { pageChecks, wait, until, loseFocus } = require('./pages');

const html = fs.readFileSync(path.join(__dirname, '../../Jellyfin.Plugin.ServerControlInterface/Configuration/sessionsPage.html'), 'utf8');

const { check, run, pageWindow, start } = pageChecks();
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
    const w = pageWindow(html, 'ServerControlSessions');
    // shown.hold: each /Sessions request waits for the test to answer it (shown.held[i](answer or Error)).
    const shown = { loading: 0, alerts: [], ajax: [], gets: 0, hold: false, held: [] };
    w.SCI_TEST_SESSIONS_EVERY = opts.every || 60000;
    w.Dashboard = { showLoadingMsg: () => { shown.loading++; }, hideLoadingMsg: () => { shown.loading--; }, alert: m => shown.alerts.push(m) };
    let i = 0;
    w.ApiClient = {
        getUrl: p => 'http://srv/' + p,
        getJSON: () => {
            shown.gets++;
            if (shown.hold) {
                return new Promise((resolve, reject) => shown.held.push(x => x instanceof Error ? reject(x) : resolve(JSON.parse(JSON.stringify(x)))));
            }
            const a = Array.isArray(answers) ? answers[Math.min(i++, answers.length - 1)] : answers;
            const answer = () => a instanceof Error ? Promise.reject(a) : Promise.resolve(JSON.parse(JSON.stringify(a)));
            return opts.delay ? wait(opts.delay).then(answer) : answer();
        },
        ajax: o => {
            shown.ajax.push(o);
            const answer = () => opts.ajaxFails ? Promise.reject(opts.ajaxFails === true ? { status: 404 } : opts.ajaxFails) : Promise.resolve(opts.ajaxAnswer);
            return opts.ajaxDelay ? wait(opts.ajaxDelay).then(answer) : answer();
        }
    };
    const errors = await start(w, 'SciSessionsPage');
    // The next /Sessions request, once made, answered with x (shown.hold set), and its answer drawn.
    const answer = async x => {
        const n = shown.held.length;
        await until(() => shown.held.length === n + 1);
        shown.held[n](x);
        await wait(10);
    };
    return { w, doc: w.document, shown, answer, errors, close: () => { w.document.querySelector('#SciSessionsPage').dispatchEvent(new w.Event('pagehide')); setTimeout(() => w.close(), 80); } };
}

run(async () => {
    {
        // The subtitles' tip only where they are the only reason: with another, the stream would still be converted. And no
        // word of tone mapping, which Jellyfin leaves off by default (EncodingOptions.cs:33-35 in 12.4).
        const because = async reasons => {
            const { doc, close } = await open(Object.assign({}, full, { Sessions: [{ Id: 'r', User: 'Sam', Playing: { Title: 'Film', How: 'Transcode', Reasons: reasons } }] }));
            const text = doc.querySelector('#SciSessionsPage tbody tr').textContent;
            close();
            return text;
        };
        const file = await because(['ContainerBitrateExceedsLimit']);
        const video = await because(['VideoBitrateNotSupported']);
        const audio = await because(['AudioBitrateNotSupported']);
        check('playing: over a limit, the tip says whose; a bitrate the device can\'t take isn\'t a limit', /over the limit.*The limit is the app's quality setting/.test(file) &&
            /the video's bitrate is beyond the device\.$/.test(video.replace(/Takes no commands$/, '')) && /the audio's bitrate is beyond the device\.$/.test(audio.replace(/Takes no commands$/, '')),
        [file, video, audio].join(' / '));
        const alone = await because(['SubtitleCodecNotSupported']);
        const both = await because(['SubtitleCodecNotSupported', 'VideoCodecNotSupported']);
        const hdr = await because(['VideoRangeTypeNotSupported']);
        check('playing: converted for the subtitles alone: the tip; with another reason: no tip that says it would play without', /would play without converting/.test(alone) && /burned into the picture/.test(both) &&
            !/would play without/.test(both), alone + ' / ' + both);
        check('playing: an HDR video the device can\'t show: not said to be tone-mapped', /HDR video/.test(hdr) && !/tone/.test(hdr), hdr);
    }
    {
        const { w, doc, shown, errors, close } = await open(full);
        const tiles = [...doc.querySelectorAll('#sciLoad > div')].map(t => t.textContent);
        check('load: five tiles in words', tiles.join('|') === 'Playing3|Converting1|Jellyfin CPU12%|Converting CPU61%|Memory free2.0 GB', tiles.join('|'));
        const bars = [...doc.querySelectorAll('#sciLoad > div')].map(t => { const b = t.querySelector('.sciBar > div'); return b ? b.style.width : '-'; });
        check('load: bars for the two CPU shares and the memory in use, none for the counts', bars.join() === '-,-,12%,61%,50%', bars.join());
        const note = doc.querySelector('#sciLoadNote').textContent;
        check('load: the note names cores, memory and the container limit', /all 8 cores/.test(note) && /Jellyfin uses 700 MB of memory, of 4\.0 GB \(the container's limit\)/.test(note) && /8\.0 Mbps in all/.test(note), note);
        const rows = [...doc.querySelectorAll('#sciPlaying tbody tr')];
        check('playing: one row per player, idle ones apart', rows.length === 3 && doc.querySelectorAll('#sciIdle tbody tr').length === 1 && /Lee/.test(doc.querySelector('#sciIdle').textContent));
        const sam = rows[0].textContent;
        check('playing: who, device, app, over the internet', /Sam/.test(sam) && /Living room TV · Jellyfin Android TV 0\.18\.1/.test(sam) && /Over the internet/.test(sam), sam);
        check('playing: series and title, position of length', /The Show · Pilot/.test(sam) && /12:34 of 45:00/.test(sam), sam);
        check('playing: a bar for how far it is, none without a length', rows[0].querySelector('.sciBar > div').style.width === '27.9%' && !rows[1].querySelector('.sciBar'), rows[0].cells[1].innerHTML);
        check('playing: converting in words, with a dot', !!rows[0].querySelector('.sciDot') && /Video HEVC 4K HDR10 → H\.264 1080p/.test(sam) && /Audio kept \(Dolby Digital Plus 5\.1\)/.test(sam), sam);
        check('playing: bitrate and the hardware acceleration setting', /8\.0 Mbps, hardware acceleration: Intel Quick Sync/.test(sam), sam);
        check('playing: reasons in words, with a tip for the bitrate limit', /Because /.test(sam) && !/VideoCodecNotSupported/.test(sam) && /internet streaming limit/.test(sam), sam);
        check('playing: direct play, paused, no length', /Direct play/.test(rows[1].textContent) && /Paused/.test(rows[1].textContent) && !rows[1].querySelector('.sciDot'), rows[1].textContent);
        check('playing: a device that takes no commands has no Stop', !rows[1].querySelector('[data-stop]') && /Takes no commands/.test(rows[1].textContent));
        check('playing: repackaged', /Repackaged/.test(rows[2].textContent));
        check('phone labels: each cell after the first names its column', rows[0].querySelectorAll('.sciLabel').length === 2 && rows[0].querySelector('.sciLabel').textContent === 'Playing');
        check('spinner gone, no errors', shown.loading === 0 && errors.length === 0, errors.join(' | '));

        rows[0].querySelector('[data-stop]').click();
        const form = doc.querySelector('[data-stopform="s1"]');
        check('stop: a form opens under the row, focused on the message', !!form && doc.activeElement === form.querySelector('[data-stopmessage]'));
        form.querySelector('[data-keep]').focus();
        form.querySelector('[data-keep]').click();
        check('stop: Keep playing closes it, nothing sent', !doc.querySelector('[data-stopform]') && shown.ajax.length === 0);
        check('stop: Keep playing (a keyboard\'s, a TV remote\'s) puts the focus back on that session\'s Stop…', doc.activeElement === doc.querySelector('[data-stop="s1"]'),
            doc.activeElement && doc.activeElement.outerHTML.slice(0, 100));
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
        const press = doc.querySelector('[data-stopform] [type="submit"]');
        press.focus();
        doc.querySelector('[data-stopform]').dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
        // A browser takes the focus from the button once the submit disables it; jsdom blurs no disabled button.
        press.disabled = false;
        press.blur();
        press.disabled = true;
        await wait(20);
        check('stop failed: says so', shown.alerts.length === 1 && /didn't stop/.test(shown.alerts[0]));
        check('stop failed: the focus, lost with the disabled Stop playback, goes back to that session\'s Stop…', doc.activeElement === doc.querySelector('[data-stop="s1"]'),
            doc.activeElement && doc.activeElement.outerHTML.slice(0, 100));
        doc.querySelector('#sciMessageText').value = 'x';
        doc.querySelector('#sciMessageForm').dispatchEvent(new w.Event('submit', { cancelable: true }));
        await wait(20);
        check('message failed: says so', /wasn't sent/.test(doc.querySelector('#sciMessageResult').textContent));
        close();
    }
    for (const [how, answer] of [['no answer', new TypeError('Failed to fetch')], ['a proxy\'s 504', { status: 504 }]]) {
        // The server may have done it all the same: a message sent again would show twice on every device.
        const { w, doc, shown, close } = await open(full, { ajaxFails: answer });
        doc.querySelector('[data-stop="s1"]').click();
        doc.querySelector('[data-stopform]').dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
        doc.querySelector('#sciMessageText').value = 'x';
        doc.querySelector('#sciMessageForm').dispatchEvent(new w.Event('submit', { cancelable: true }));
        await wait(20);
        check('stop and message, ' + how + ': says it may have been done', /may or may not have stopped/.test(shown.alerts[0]) && /may or may not have been sent/.test(doc.querySelector('#sciMessageResult').textContent),
            shown.alerts[0] + ' / ' + doc.querySelector('#sciMessageResult').textContent);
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
        // A refresh failing while a Stop form is open: the form stays, with what is typed in it, and the page says so; once
        // it is closed, the table goes, and the next answer draws it.
        const second = JSON.parse(JSON.stringify(full));
        second.Sessions[0].Playing.Title = 'Second episode';
        const { doc, shown, answer, errors, close } = await open(full, { every: 20 });
        shown.hold = true;
        doc.querySelector('[data-stop="s1"]').click();
        const message = doc.querySelector('[data-stopmessage]');
        message.value = 'Time for bed';
        await answer(new Error('500'));
        check('refresh failed with a Stop form open: says so, the load from before gone, the form as it was', /Couldn't load the sessions/.test(doc.querySelector('#sciLoad .sciError').textContent) &&
            doc.querySelector('#sciLoadNote').textContent === '' && doc.querySelector('[data-stopmessage]') === message && message.value === 'Time for bed' && doc.activeElement === message,
        doc.querySelector('#sciLoad').textContent + ' / ' + doc.querySelector('#sciPlaying').textContent.slice(0, 80));
        doc.querySelector('[data-stop="s3"]').click();
        check('refresh failed with a Stop form open: another session\'s Stop… opens its form', !!doc.querySelector('[data-stopform="s3"]'));
        doc.querySelector('[data-keep]').click();
        check('refresh failed, the Stop form closed: the table from before goes', /^Couldn't load the sessions\.$/.test(doc.querySelector('#sciPlaying').textContent) && errors.length === 0,
            doc.querySelector('#sciPlaying').textContent.slice(0, 80) + errors.join(' | '));
        await answer(second);
        check('refresh failed with a Stop form open: the next answer draws the Playing table', /Second episode/.test(doc.querySelector('#sciPlaying').textContent) &&
            !doc.querySelector('[data-stopform]'), doc.querySelector('#sciPlaying').textContent.slice(0, 100));
        close();
    }
    {
        // A Stop form left open when the page is left: back on the page, the table is drawn afresh.
        const second = JSON.parse(JSON.stringify(full));
        second.Sessions[0].Playing.Title = 'Second episode';
        const { w, doc, close } = await open([full, second]);
        doc.querySelector('[data-stop="s1"]').click();
        const pageEl = doc.querySelector('#SciSessionsPage');
        pageEl.dispatchEvent(new w.Event('pagehide'));
        pageEl.dispatchEvent(new w.Event('pageshow'));
        await wait(30);
        check('back on the page with a Stop form left open: the Playing table drawn afresh', /Second episode/.test(doc.querySelector('#sciPlaying').textContent) &&
            !doc.querySelector('[data-stopform]'), doc.querySelector('#sciPlaying').textContent.slice(0, 100));
        close();
    }
    {
        // Left while a request is out: its answer schedules nothing more (jellyfin-web keeps the hidden page in the document).
        const { w, doc, shown } = await open(full, { every: 50, delay: 60 });
        doc.querySelector('#SciSessionsPage').dispatchEvent(new w.Event('pagehide'));
        const gets = shown.gets;
        await wait(300);
        check('refresh: a request out when the page is left schedules no more', shown.gets === gets && doc.body.contains(doc.querySelector('#SciSessionsPage')), shown.gets - gets);
        setTimeout(() => w.close(), 80);
    }
    {
        // A second press while the request is out sends nothing more; the button is back once it settles.
        const { w, doc, shown, close } = await open(full, { ajaxAnswer: { Sent: 1 }, ajaxDelay: 40 });
        const submit = () => doc.querySelector('#sciMessageForm').dispatchEvent(new w.Event('submit', { cancelable: true }));
        doc.querySelector('#sciMessageText').value = 'Restarting';
        submit();
        submit();
        check('message: a second press while it is out sends nothing', shown.ajax.length === 1 && doc.querySelector('#sciMessageForm [type="submit"]').disabled, shown.ajax.length);
        await wait(60);
        doc.querySelector('#sciMessageText').value = 'Again';
        submit();
        check('message: once it settles, Send works again', shown.ajax.length === 2 && JSON.parse(shown.ajax[1].data).Text === 'Again', shown.ajax.length);
        close();
    }
    {
        // Two refreshes out (the timer's, and the one after Stop), the second answering first: the first's older answer
        // isn't drawn over it.
        const second = JSON.parse(JSON.stringify(full));
        second.Sessions[0].Playing.Title = 'Second episode';
        const { w, doc, shown, errors, close } = await open(full, { every: 150 });
        shown.hold = true;
        await until(() => shown.held.length === 1);
        doc.querySelector('[data-stop="s3"]').click();
        doc.querySelector('[data-stopform]').dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
        await until(() => shown.held.length === 2);
        shown.held[1](second);
        await wait(10);
        shown.held[0](full);
        await wait(10);
        const playing = doc.querySelector('#sciPlaying').textContent;
        check('two refreshes out, the second answering first: the first\'s older answer not drawn over it', shown.held.length >= 2 && /Second episode/.test(playing) &&
            !/Pilot/.test(playing) && errors.length === 0, playing.slice(0, 100));
        close();
    }
    {
        // Stop sent for one session, then another's Stop form opened (words typed in it): the first's answer leaves it open.
        const { w, doc, shown, errors, close } = await open(full, { ajaxDelay: 40 });
        doc.querySelector('[data-stop="s1"]').click();
        doc.querySelector('[data-stopform]').dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
        doc.querySelector('[data-stop="s3"]').click();
        check('stop: another session\'s Stop form opened while one is sent', !doc.querySelector('[data-stopform="s1"]') && !!doc.querySelector('[data-stopform="s3"]'));
        doc.querySelector('[data-stopform="s3"] [data-stopmessage]').value = 'Dinner';
        await wait(70);
        const form = doc.querySelector('[data-stopform="s3"]');
        check('stop: the first one\'s answer leaves the other session\'s form open, with its words', shown.ajax.length === 1 && shown.gets === 2 && !!form &&
            form.querySelector('[data-stopmessage]').value === 'Dinner' && errors.length === 0, shown.gets + ' / ' + (form && form.querySelector('[data-stopmessage]').value));
        close();
    }
    {
        // Stop sent for a session, then its Stop form opened again while that is out (its row still offers Stop), words
        // typed in it: the first one's answer leaves the new form open.
        const { w, doc, shown, errors, close } = await open(full, { ajaxDelay: 40 });
        doc.querySelector('[data-stop="s1"]').click();
        const first = doc.querySelector('[data-stopform="s1"]');
        first.dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
        doc.querySelector('[data-stop="s1"]').click();
        const again = doc.querySelector('[data-stopform="s1"]');
        check('stop: the same session\'s Stop form opened again while one is sent', !!again && again !== first && !again.querySelector('[type="submit"]').disabled);
        again.querySelector('[data-stopmessage]').value = 'Bedtime';
        await wait(70);
        const form = doc.querySelector('[data-stopform="s1"]');
        check('stop: the first one\'s answer leaves the same session\'s reopened form open, with its words', shown.ajax.length === 1 && shown.gets === 2 && form === again &&
            form.querySelector('[data-stopmessage]').value === 'Bedtime' && errors.length === 0, shown.gets + ' / ' + (form && form.querySelector('[data-stopmessage]').value));
        close();
    }
    {
        // A message sent, the next one typed while it is out: its answer leaves the new words in the box.
        const { w, doc, close } = await open(full, { ajaxAnswer: { Sent: 2 }, ajaxDelay: 40 });
        doc.querySelector('#sciMessageText').value = 'Restarting at 2';
        doc.querySelector('#sciMessageForm').dispatchEvent(new w.Event('submit', { cancelable: true }));
        doc.querySelector('#sciMessageText').value = 'Back at 3';
        await wait(60);
        check('message: the next one typed while it is out stays in the box', doc.querySelector('#sciMessageResult').textContent === 'Sent to 2 devices.' &&
            doc.querySelector('#sciMessageText').value === 'Back at 3', doc.querySelector('#sciMessageText').value);
        close();
    }
    {
        const { w, doc, shown, close } = await open(full, { ajaxFails: true, ajaxDelay: 40 });
        doc.querySelector('[data-stop="s1"]').click();
        const submit = () => doc.querySelector('[data-stopform]').dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
        submit();
        submit();
        await wait(60);
        check('stop: a second press while it is out sends nothing (one request, one alert)', shown.ajax.length === 1 && shown.alerts.length === 1, shown.ajax.length + ' / ' + shown.alerts.length);
        close();
    }
    {
        // Only the audio converted, as Jellyfin 12.4 reports it (a film with its video copied, a song with no video): light
        // work, so no warning dot, and counted apart from the video conversions.
        const audio = {
            Load: { FfmpegCpu: 3, FfmpegProcesses: 2, Cores: 8 }, Playing: 2, Transcoding: 0, AudioTranscoding: 2,
            Sessions: [
                { Id: 'a1', User: 'Sam', Device: 'Browser', CanControl: true, LastActivityUtc: iso(Date.now()),
                    Playing: { Title: 'A Film', How: 'AudioTranscode', VideoDirect: true, AudioDirect: false, FromVideoCodec: 'h264', FromWidth: 1920, FromHeight: 1080,
                        FromAudioCodec: 'ac3', FromAudioChannels: 6, ToVideoCodec: 'h264', ToAudioCodec: 'aac', Bitrate: 6000000, Hardware: 'qsv', Reasons: ['AudioCodecNotSupported'] } },
                { Id: 'a2', User: 'Kim', Device: 'Phone', CanControl: true, LastActivityUtc: iso(Date.now()),
                    Playing: { Title: 'Song', Type: 'Audio', How: 'AudioTranscode', VideoDirect: false, AudioDirect: false, FromAudioCodec: 'flac', FromAudioChannels: 2,
                        ToAudioCodec: 'aac', Bitrate: 256000, Hardware: 'qsv' } }
            ]
        };
        const { doc, errors, close } = await open(audio);
        const rows = doc.querySelectorAll('#sciPlaying tbody tr');
        const film = rows[0] ? rows[0].textContent : '', song = rows[1] ? rows[1].textContent : '';
        check('audio only: "Converting the audio", with no warning dot', /Converting the audio/.test(film) && /Converting the audio/.test(song) && !doc.querySelector('#sciPlaying .sciDot'), film + ' / ' + song);
        check('audio only: the video kept, the audio in words, the reason', /Video kept \(H\.264 1080p\)/.test(film) && /Audio Dolby Digital 5\.1 → AAC/.test(film) && /Because /.test(film), film);
        check('audio only: a song names no video, and no hardware (that converts video)', !/Video/.test(song) && /Audio FLAC stereo → AAC/.test(song) && !/Intel/.test(film + song), song);
        const tiles = [...doc.querySelectorAll('#sciLoad > div')].map(t => t.textContent);
        const note = doc.querySelector('#sciLoadNote').textContent;
        check('audio only: the Converting tile counts the video conversions, the note the audio ones', tiles[1] === 'Converting0' && /2 streams convert only their audio: light work\./.test(note), tiles[1] + ' / ' + note);
        check('audio only: no errors', errors.length === 0, errors.join(' | '));
        close();
    }
    {
        // A video conversion and an audio-only one, both CPUs under 1%, hardware acceleration `none` (the setting, or what
        // Jellyfin writes into the live session when a non-administrator lists sessions), a song and a silent video repackaged.
        const now = iso(Date.now());
        const mixed = {
            Load: { JellyfinCpu: 0.4, FfmpegCpu: 0.6, FfmpegProcesses: 2, Cores: 4 }, Playing: 4, Transcoding: 1, AudioTranscoding: 1, TranscodeBitrate: 8000000,
            Sessions: [
                { Id: 'm1', User: 'Sam', Device: 'TV', CanControl: true, LastActivityUtc: now, Playing: { Title: 'A Film', How: 'Transcode', VideoDirect: false,
                    AudioDirect: true, FromVideoCodec: 'hevc', ToVideoCodec: 'h264', Bitrate: 8000000, Hardware: 'none' } },
                { Id: 'm2', User: 'Kim', Device: 'Phone', CanControl: true, LastActivityUtc: now, Playing: { Title: 'Song', Type: 'Audio', How: 'AudioTranscode',
                    VideoDirect: false, AudioDirect: false, FromAudioCodec: 'flac', ToAudioCodec: 'aac', Bitrate: 256000, Hardware: 'none' } },
                { Id: 'm3', User: 'Lee', Device: 'Laptop', CanControl: true, LastActivityUtc: now, Playing: { Title: 'Another song', Type: 'Audio', How: 'Remux',
                    FromAudioCodec: 'flac', ToAudioCodec: 'flac' } },
                { Id: 'm4', User: 'Max', Device: 'Tablet', CanControl: true, LastActivityUtc: now, Playing: { Title: 'A silent film', How: 'Remux',
                    FromVideoCodec: 'h264', ToVideoCodec: 'h264' } }
            ]
        };
        const { doc, errors, close } = await open(mixed);
        const tiles = [...doc.querySelectorAll('#sciLoad > div')];
        const words = tiles.map(t => t.textContent);
        const note = doc.querySelector('#sciLoadNote').textContent;
        check('load: the bitrate in the note is the video conversions\', as the Converting tile counts them, the audio-only one apart', words[1] === 'Converting1' &&
            /Video conversions send 8\.0 Mbps in all\. 1 stream converts only its audio: light work\./.test(note), words[1] + ' / ' + note);
        check('load: a CPU under 1% says so (not a faded 0%, not 1%)', words[2] === 'Jellyfin CPUUnder 1%' && words[3] === 'Converting CPUUnder 1%' &&
            !tiles[2].querySelector('.sciNothing') && !tiles[3].querySelector('.sciNothing'), words.join('|'));
        const rows = [...doc.querySelectorAll('#sciPlaying tbody tr')].map(r => r.textContent);
        check('playing: hardware acceleration `none` left out, not "the CPU" (unknown: the setting, or a non-administrator\'s listing)', rows.length === 4 &&
            /8\.0 Mbps/.test(rows[0]) && !/CPU|hardware/i.test(rows[0]), rows[0]);
        check('playing: a song repackaged names only its audio, a silent video only its video', /The same audio in a file type the device takes/.test(rows[2]) &&
            /The same video in a file type the device takes/.test(rows[3]), rows[2] + ' / ' + rows[3]);
        check('mixed: no errors', errors.length === 0, errors.join(' | '));
        close();
    }
    {
        // Stop… pressed on a row the open Stop form kept from updating, its session stopped since: the Playing table
        // doesn't stop updating for good (a new stream shows at the next refresh).
        const now = iso(Date.now());
        const sam = { Id: 's1', User: 'Sam', Device: 'TV', CanControl: true, LastActivityUtc: now, Playing: { Title: 'Pilot', How: 'DirectPlay' } };
        const alex = { Id: 's2', User: 'Alex', Device: 'Phone', CanControl: true, LastActivityUtc: now };
        const one = { Load: {}, Playing: 2, Sessions: [sam, Object.assign({ Playing: { Title: 'A Film', How: 'DirectPlay' } }, alex)] };
        const two = { Load: {}, Playing: 1, Sessions: [sam, alex] };
        const three = { Load: {}, Playing: 2, Sessions: [sam, alex, { Id: 's3', User: 'Kim', Device: 'Laptop', CanControl: true, LastActivityUtc: now, Playing: { Title: 'New stream', How: 'DirectPlay' } }] };
        const { doc, shown, answer, errors, close } = await open(one, { every: 30 });
        shown.hold = true;
        doc.querySelector('[data-stop="s1"]').click();
        await answer(two);
        const stale = doc.querySelector('[data-stop="s2"]');
        check('stop on a stale row: the open form kept the stopped session\'s row', !!stale && !!doc.querySelector('[data-stopform="s1"]'));
        if (stale) { stale.click(); }
        await answer(three);
        const playing = doc.querySelector('#sciPlaying').textContent;
        check('stop on a stale row whose session stopped: the Playing table goes on updating (the new stream shown)', /New stream/.test(playing) && !/A Film/.test(playing) &&
            !doc.querySelector('[data-stopform]') && errors.length === 0, playing.slice(0, 200));
        close();
    }
    {
        // Refreshes, each answered by the test: the same answer draws the same, a changed one shows in every part, a failed
        // one says so, and the answer after it draws every part again (also when it is the one drawn before the failure).
        const later = JSON.parse(JSON.stringify(full));
        later.Playing = 4;
        later.Sessions[0].Playing.PositionTicks = 759 * T;
        later.Sessions[3].LastActivityUtc = iso(Date.now() - 7200000);
        const { doc, shown, answer, errors, close } = await open(full, { every: 20 });
        const parts = () => ['#sciLoad', '#sciLoadNote', '#sciPlaying', '#sciIdle'].map(id => doc.querySelector(id).innerHTML);
        const nodes = () => ['#sciLoad div', '#sciPlaying table', '#sciIdle table'].map(sel => doc.querySelector(sel));
        shown.hold = true;
        const before = parts(), kept = nodes();
        await answer(full);
        check('refresh: the same answer draws the same, every part left as it was (the same elements)', JSON.stringify(parts()) === JSON.stringify(before) &&
            nodes().every((n, i) => n && n === kept[i]));
        await answer(later);
        const after = parts();
        check('refresh: a changed answer shows in every part', /Playing4/.test(doc.querySelector('#sciLoad').textContent) &&
            /12:39 of 45:00/.test(doc.querySelector('#sciPlaying').textContent) && /2h 0m ago/.test(doc.querySelector('#sciIdle').textContent), after.join(' | ').slice(0, 300));
        check('refresh: the bar moves on with the position, the table left as it was', doc.querySelector('#sciPlaying .sciBar > div').style.width === '28.1%' && doc.querySelector('#sciPlaying table') === kept[1],
            doc.querySelector('#sciPlaying .sciBar > div').outerHTML);
        await answer(new Error('500'));
        check('refresh failed: says so, the other parts emptied', /Couldn't load the sessions/.test(doc.querySelector('#sciPlaying').textContent) &&
            doc.querySelector('#sciLoad').innerHTML === '' && doc.querySelector('#sciIdle').innerHTML === '');
        await answer(later);
        check('refresh after a failure: the answer drawn before it is drawn again in every part', JSON.stringify(parts()) === JSON.stringify(after) && errors.length === 0);
        close();
    }
    {
        // Focus kept where a refresh can't take it: in the message box (outside the parts drawn), and not moved onto another
        // session's Stop… once the focused one's session has stopped.
        const later = JSON.parse(JSON.stringify(full));
        later.Sessions[0].Playing.PositionTicks = 759 * T;
        const gone = JSON.parse(JSON.stringify(later));
        delete gone.Sessions[2].Playing;
        const { doc, shown, answer, errors, close } = await open(full, { every: 20 });
        shown.hold = true;
        doc.querySelector('#sciMessageText').focus();
        await answer(later);
        check('focus: in the message box, a refresh leaves it there', doc.activeElement === doc.querySelector('#sciMessageText'));
        doc.querySelector('[data-stop="s3"]').focus();
        await answer(gone);
        check('focus: on a Stop… whose session stopped, on the Playing title, not on another session\'s Stop…', !doc.querySelector('[data-stop="s3"]') &&
            doc.activeElement === doc.querySelector('#sciPlayingTitle') && errors.length === 0, doc.activeElement && doc.activeElement.outerHTML.slice(0, 100));
        close();
    }
    {
        // Stop playback sent and done, the focus lost with its disabled button: on the Playing title, not on that session's
        // Stop… while it still plays (Enter pressed once too often would stop it again), and there with the last session gone.
        const alone = Object.assign({}, full, { Sessions: [full.Sessions[0]] });
        const { w, doc, errors, close } = await open([alone, alone, Object.assign({}, full, { Sessions: [] })], { every: 300 });
        doc.querySelector('[data-stop="s1"]').click();
        doc.querySelector('[data-stopform] [type="submit"]').focus();
        doc.querySelector('[data-stopform]').dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
        loseFocus(doc);
        await until(() => !doc.querySelector('[data-stopform]'), 500);
        const title = doc.querySelector('#sciPlayingTitle'), still = !!doc.querySelector('[data-stop="s1"]') && doc.activeElement === title;
        await until(() => /Nobody is playing/.test(doc.querySelector('#sciPlaying').textContent), 500);
        check('stop done: the focus on the Playing title, while that session still plays and after', still && doc.activeElement === title && errors.length === 0,
            still + ' ' + doc.activeElement.outerHTML.slice(0, 100));
        close();
    }
    {
        // The same sent with Enter in the message's field, which keeps the focus meanwhile.
        const alone = Object.assign({}, full, { Sessions: [full.Sessions[0]] });
        const { w, doc, errors, close } = await open([alone, alone], { every: 300 });
        doc.querySelector('[data-stop="s1"]').click();
        const field = doc.activeElement === doc.querySelector('[data-stopmessage]');
        doc.querySelector('[data-stopform]').dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
        await until(() => !doc.querySelector('[data-stopform]'), 500);
        check('stop done, sent from the message\'s field: the focus on the Playing title too', field && !!doc.querySelector('[data-stop="s1"]') && doc.activeElement === doc.querySelector('#sciPlayingTitle') && errors.length === 0,
            doc.activeElement.outerHTML.slice(0, 100));
        close();
    }
    {
        // A failed refresh takes the table, and the focus on a Stop… with it: the next answer gives it back.
        const { doc, shown, answer, errors, close } = await open(full, { every: 20 });
        shown.hold = true;
        doc.querySelector('[data-stop="s3"]').focus();
        await answer(new Error('500'));
        const gone = !doc.querySelector('[data-stop]');
        await answer(full);
        check('focus: on a Stop… a failed refresh took away, given back by the next answer', gone && doc.activeElement === doc.querySelector('[data-stop="s3"]') && errors.length === 0,
            doc.activeElement && doc.activeElement.outerHTML.slice(0, 100));
        close();
    }
    {
        // A Stop that fails after the page was left: no focus moved on the hidden page.
        const { w, doc, shown, close } = await open(full, { ajaxFails: true, ajaxDelay: 30 });
        doc.querySelector('[data-stop="s1"]').click();
        const press = doc.querySelector('[data-stopform] [type="submit"]');
        press.focus();
        doc.querySelector('[data-stopform]').dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
        press.disabled = false; // as above: the focus a browser takes from the disabled button
        press.blur();
        press.disabled = true;
        doc.querySelector('#SciSessionsPage').dispatchEvent(new w.Event('pagehide'));
        await wait(80);
        check('stop failed after the page was left: no focus moved there', shown.alerts.length === 1 && doc.activeElement === doc.body, doc.activeElement && doc.activeElement.outerHTML.slice(0, 100));
        close();
    }
    {
        // A keyboard or TV remote on a Stop… button: a refresh that changes nothing, or only where something plays, leaves
        // the button (and the focus) alone, and one that changes the table (another session starts above it) puts the focus
        // back on that session's Stop….
        const moved = JSON.parse(JSON.stringify(full));
        moved.Sessions[0].Playing.PositionTicks = 759 * T;
        Object.assign(moved.Sessions[1].Playing, { Paused: false, PositionTicks: 60 * T }); // 'Paused', now '1:00'
        const later = JSON.parse(JSON.stringify(moved));
        later.Sessions.unshift({ Id: 's5', User: 'Max', Device: 'Tablet', CanControl: true, LastActivityUtc: iso(Date.now()), Playing: { Title: 'New stream', How: 'DirectPlay' } });
        const { w, doc, shown, answer, errors, close } = await open(full, { every: 20 });
        const focusedWith = []; // each focus() call's options
        const focus = w.HTMLElement.prototype.focus;
        w.HTMLElement.prototype.focus = function (o) { focusedWith.push(o); return focus.call(this, o); };
        shown.hold = true;
        const button = doc.querySelector('[data-stop="s3"]');
        button.focus();
        await answer(full);
        await answer(full);
        check('focus: on a Stop…, two refreshes that change nothing leave it there', doc.activeElement === button && button.isConnected, doc.activeElement && doc.activeElement.outerHTML.slice(0, 100));
        await answer(moved);
        const rows = doc.querySelectorAll('#sciPlaying tbody tr');
        check('focus: on a Stop…, a refresh where only positions move on leaves it there, the new positions shown in place', doc.activeElement === button && button.isConnected &&
            /12:39 of 45:00/.test(rows[0].textContent) && /1:00/.test(rows[1].textContent) && !/Paused/.test(rows[1].textContent), doc.activeElement && doc.activeElement.outerHTML.slice(0, 100));
        await answer(later);
        const now = doc.querySelector('[data-stop="s3"]');
        check('focus: on a Stop…, a refresh that changes the table puts it back on that session\'s Stop…', /New stream/.test(doc.querySelector('#sciPlaying').textContent) &&
            !button.isConnected && doc.activeElement === now && errors.length === 0, doc.activeElement && doc.activeElement.outerHTML.slice(0, 100));
        const put = focusedWith[focusedWith.length - 1];
        check('focus: put back without scrolling to it (the page may have been scrolled away from it)', focusedWith.length === 2 && !!put && put.preventScroll === true, JSON.stringify(focusedWith));
        close();
    }
    {
        // A conversion Jellyfin says little about: what is known is named, the rest is "converted" or left out.
        const sparse = {
            Load: {}, Playing: 2, Transcoding: 2,
            Sessions: [
                { Id: 'b1', User: 'Sam', Device: 'TV', CanControl: true, LastActivityUtc: iso(Date.now()),
                    Playing: { Title: 'A Film', How: 'Transcode', VideoDirect: false, AudioDirect: true, FromVideoCodec: 'hevc', Hardware: 'vaapi' } },
                { Id: 'b2', User: 'Kim', Device: 'Phone', CanControl: true, LastActivityUtc: iso(Date.now()),
                    Playing: { Title: 'Another', How: 'Transcode', VideoDirect: false, AudioDirect: false } }
            ]
        };
        const { doc, errors, close } = await open(sparse);
        const rows = doc.querySelectorAll('#sciPlaying tbody tr');
        const film = rows[0] ? rows[0].textContent : '', other = rows[1] ? rows[1].textContent : '';
        check('sparse: the video from what it was to "converted", the audio kept with nothing to name, the hardware',
            /Video HEVC → converted/.test(film) && /Audio kept(?! \()/.test(film) && /hardware acceleration: VAAPI/.test(film), film);
        check('sparse: nothing known of either part names neither', /Converting/.test(other) && !/Video|Audio/.test(other), other);
        // Its conversion not reported yet: what the file has, nothing said of what becomes of it.
        const early = await open({ Load: {}, Sessions: [{ Id: 'e', User: 'Sam', Playing: { Title: 'A Film', How: 'Transcode', VideoDirect: null, AudioDirect: null, FromVideoCodec: 'hevc', FromAudioCodec: 'aac' } }] });
        const words = early.doc.querySelector('#sciPlaying tbody tr').textContent;
        early.close();
        check('sparse: a conversion not reported yet: no part said to be converted or kept', /ConvertingVideo HEVCAudio AAC/.test(words) && !/→|kept/.test(words), words);
        check('sparse: no errors', errors.length === 0, errors.join(' | '));
        close();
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
        // A browser takes the focus from a button as it is disabled: back on Send once the message went.
        const { w, doc, close } = await open(full, { ajaxDelay: 20 });
        const form = doc.querySelector('#sciMessageForm'), send = form.querySelector('[type="submit"]');
        doc.querySelector('#sciMessageText').value = 'Hello';
        send.focus();
        form.dispatchEvent(new w.Event('submit', { cancelable: true }));
        loseFocus(doc);
        await until(() => !send.disabled);
        check('message: the focus back on Send once it settles', doc.activeElement === send, doc.activeElement.outerHTML.slice(0, 80));
        close();
    }
    {
        const { doc, errors, shown, close } = await open(new Error('500'));
        check('server error: says so', /Couldn't load the sessions/.test(doc.querySelector('#sciPlaying .sciError').textContent) && shown.loading === 0 && errors.length === 0);
        close();
    }
});
