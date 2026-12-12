'use strict';
// Turns maintenance mode on or off in the real Jellyfin tools/live-server.sh started, as its administrator: for the
// start-up check with maintenance on (CLAUDE.md *Budgets*), where the sign-in page sci.js loads on asks the server
// for the maintenance message as it starts (signInNotice, from start()).
//   node ServerControlInterface/tools/maintenance.js on|off
// "on" lasts an hour at most (Hours: 1), so a check that ends without its "off" doesn't leave it on for good.
const SERVER = 'http://127.0.0.1:8096';
const PASSWORD = process.env.JELLYFIN_LIVE_PASSWORD || 'live-test';
const AUTH = 'MediaBrowser Client="SCI live check", Device="Check", DeviceId="sci-live-maintenance-switch", Version="1.0"';

async function call(method, url, token, body) {
    const r = await fetch(SERVER + url, {
        method,
        headers: { Authorization: AUTH + (token ? `, Token="${token}"` : ''), 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined
    });
    if (!r.ok) throw new Error(`${method} ${url}: ${r.status} ${await r.text()}`);
    const text = await r.text();
    return text ? JSON.parse(text) : null;
}

async function main(which) {
    if (which !== 'on' && which !== 'off') throw new Error('usage: node ServerControlInterface/tools/maintenance.js on|off');
    const token = (await call('POST', '/Users/AuthenticateByName', null, { Username: 'admin', Pw: PASSWORD })).AccessToken;
    if (which === 'on') {
        await call('POST', '/ServerControlInterface/Maintenance', token, { Message: 'Start-up check', Mode: 'now', Hours: 1 });
    } else {
        await call('DELETE', '/ServerControlInterface/Maintenance', token);
    }
    const on = (await call('GET', '/ServerControlInterface/Maintenance', token)).On;
    if (on !== (which === 'on')) throw new Error('maintenance mode is ' + (on ? 'on' : 'off') + ', not ' + which);
    console.log('maintenance mode ' + which);
}

main(process.argv[2]).catch(e => {
    console.error(e.message);
    process.exit(1);
});
