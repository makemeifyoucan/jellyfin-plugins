'use strict';
// Runs a command with maintenance mode on, in the real Jellyfin tools/live-server.sh started, as its administrator: for
// the start-up check with maintenance on (CLAUDE.md *Budgets*), where the sign-in page sci.js loads on asks the server
// for the maintenance message as it starts (signInNotice, from start()).
//   node ServerControlInterface/tools/maintenance.js <command> [args...]
// Turns it on (for an hour at most, should this be killed outright), runs the command, and turns it off however the
// command ends, exiting with the command's status. It stops before running anything when maintenance mode is already
// on, so it never ends a maintenance someone else turned on.
const { spawnSync } = require('child_process');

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

async function main(command) {
    if (!command.length) throw new Error('usage: node ServerControlInterface/tools/maintenance.js <command> [args...]');
    const token = (await call('POST', '/Users/AuthenticateByName', null, { Username: 'admin', Pw: PASSWORD })).AccessToken;
    const isOn = async () => (await call('GET', '/ServerControlInterface/Maintenance', token)).On;
    if (await isOn()) throw new Error('maintenance mode is already on: turn it off first');
    await call('POST', '/ServerControlInterface/Maintenance', token, { Message: 'Start-up check', Mode: 'now', Hours: 1 });
    if (!(await isOn())) throw new Error('maintenance mode did not turn on');
    console.log('maintenance mode on');
    // Ctrl-C reaches the command too: let it end, then turn maintenance off below.
    const ignore = () => {};
    process.on('SIGINT', ignore).on('SIGTERM', ignore);
    let result;
    try {
        result = spawnSync(command[0], command.slice(1), { stdio: 'inherit' });
    } finally {
        await call('DELETE', '/ServerControlInterface/Maintenance', token);
        console.log('maintenance mode off');
    }
    if (result.error) throw result.error;
    return result.status === null ? 1 : result.status;
}

main(process.argv.slice(2)).then(status => process.exit(status), e => {
    console.error(e.message);
    process.exit(1);
});
