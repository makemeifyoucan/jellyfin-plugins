'use strict';
// Runs a command with maintenance mode on, in the real Jellyfin tools/live-server.sh started, as its administrator: for
// the start-up check with maintenance on (CLAUDE.md *Budgets*), where the sign-in page sci.js loads on asks the server
// for the maintenance message as it starts (signInNotice, from start()).
//   node ServerControlInterface/tools/maintenance.js <command> [args...]
// Turns it on (for an hour at most, should this be killed outright), runs the command, and turns it off however the
// command ends, exiting with the command's status. It stops before running anything when maintenance mode is already
// on, so it never ends a maintenance someone else turned on.
const { spawnSync } = require('child_process');
const { PASSWORD, apiAs } = require('./live-common.js');

// A device of its own: a sign-in on another tool's device would end that tool's token.
const { api } = apiAs('Maintenance switch');
const call = (method, url, token, body) => api(method, url, { token, body });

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
