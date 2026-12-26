// ================================================================ playing-favorite (jellyfin #14981)
'use strict';
const { fakeRequests, setup, test } = require('../shared');

// On the server alone (Web/PlayingFavorite.cs, tested in tests/Tests/Program.cs): the script has nothing for it.
test('playing-favorite', async check => {
    let stubs = null;
    const s = await setup('f=playing-favorite&c=&w=', { before: win => { stubs = fakeRequests(win, () => ({ ok: true, status: 204 })); } });
    check('0.17.1 playing-favorite: on the server alone: on, the script leaves fetch and XMLHttpRequest alone', s.w.__webClientFixes.fixes['playing-favorite'] === true && s.w.fetch === stubs.fetchStub && s.w.XMLHttpRequest.prototype.open === stubs.openStub);
});
