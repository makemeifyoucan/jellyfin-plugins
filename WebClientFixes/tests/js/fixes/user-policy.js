// ================================================================ user-policy
'use strict';
const {
    appliedCount, checks, checksOf, fakeRequests, jellyfinQueries, logDetail, modeOf, mountQuery, refuseInvalidate,
    renderReact, setup, test, wait, xhrFetch
} = require('../shared');

// Dashboard › Users › a user, as jellyfin-web 12.4 has it: the page holds the user in the query cache
// (['User', id]). Access and Parental Control read the user afresh and save its policy, through the API client
// (fetch, 12.4) or the SDK (XMLHttpRequest, master), and don't mark the cached user stale. Profile saves the cached
// user's policy through the SDK, Jellyfin's own mutations marking the user stale after each request (useUpdateUser,
// useUpdateUserPolicy). The page holds the user through one observer for as long as it is open, whatever the tab
// (users/edit.tsx's useUser), so a user marked stale is fetched again at once, and Profile shows what it has.
// opts.fixed: a Jellyfin whose Access and Parental Control tabs mark the user stale themselves, that many ms after
// the server's answer.
async function userPage(fixes, opts = {}) {
    const server = { policy: { EnableAllDevices: true, MaxParentalRating: null, IsAdministrator: false }, saves: 0, refuse: false };
    const getUser = () => Promise.resolve({ Id: 'u1', Name: 'bob', Policy: JSON.parse(JSON.stringify(server.policy)) });
    const answer = (method, url, body) => {
        if (method === 'POST' && /\/Users\/[^/]+\/Policy$/.test(url)) {
            if (server.refuse) { return { ok: false, status: 500 }; }
            server.saves++;
            if (/\/Users\/u1\//.test(url)) { server.policy = JSON.parse(body); }
        }
        return { ok: true, status: 204 };
    };
    let fetchStub = null, openStub = null;
    const s = await setup(fixes, {
        hash: '#/dashboard/users/u1/profile',
        react: true,
        before: win => {
            ({ fetchStub, openStub } = fakeRequests(win, answer));
            if (opts.polyfill) { delete win.fetch; }
        }
    });
    if (opts.polyfill) { s.w.fetch = xhrFetch(s.w); } // no fetch when the script started; jellyfin-web's polyfill after it
    const client = jellyfinQueries(s.w);
    const jellyfins = [client.fetchQuery, client.invalidateQueries, client.getQueryCache];
    mountQuery(client, { queryKey: ['User', 'u1'], queryFn: getUser }); // the page opens: its useUser, which holds the user until it closes
    renderReact(s.w, client);
    await wait(20);
    const tab = name => { s.w.location.hash = '#/dashboard/users/u1/' + name; };
    const refreshed = () => { if (opts.fixed !== undefined) { setTimeout(() => client.invalidateQueries({ queryKey: ['User', 'u1'] }), opts.fixed); } };
    // The SDK's request (axios): its own handler (on loadend) comes after the load listeners added as it opened.
    const sdkPost = (url, body) => xhrFetch(s.w)(url, { method: 'POST', body }).then(r => r.status);
    // 12.4's Access tab: ApiClient.getUser, then ApiClient.updateUserPolicy (ajax, through fetch).
    // Each save makes the same change: the user kept to chosen devices (Access), a maximum rating (Parental Control).
    const accessSave = async (user = 'u1') => {
        tab('access');
        const u = await getUser();
        u.Policy.EnableAllDevices = false;
        const r = await s.w.fetch('http://srv/Users/' + user + '/Policy', { method: 'POST', body: JSON.stringify(u.Policy), headers: { 'Content-Type': 'application/json' } });
        if (r.ok) { refreshed(); }
    };
    // master's Parental Control tab: the SDK's getUserById, then its updateUserPolicy.
    const parentalSave = async () => {
        tab('parentalcontrol');
        const u = await getUser();
        u.Policy.MaxParentalRating = 7;
        if (await sdkPost('http://srv/Users/u1/Policy', JSON.stringify(u.Policy)) === 204) { refreshed(); }
    };
    const userQuery = () => client.getQueryCache().find({ queryKey: ['User', 'u1'] });
    // Profile: the user the page holds, saved back with the changes made there (none here).
    const profileSave = async () => {
        tab('profile');
        await wait(10);
        const u = userQuery().state.data;
        await sdkPost('http://srv/Users/u1', JSON.stringify(u));
        client.invalidateQueries({ queryKey: ['User', 'u1'] }); // useUpdateUser
        await sdkPost('http://srv/Users/u1/Policy', JSON.stringify(u.Policy));
        client.invalidateQueries({ queryKey: ['User', 'u1'] }); // useUpdateUserPolicy
    };
    // The fix's own marks: that query only (exact).
    const marked = () => client.invalidations.filter(f => f.exact && JSON.stringify(f.queryKey) === '["User","u1"]').length;
    const untouched = () => [client.fetchQuery, client.invalidateQueries, client.getQueryCache].every((f, i) => f === jellyfins[i]);
    return Object.assign(s, { server, client, fetchStub, openStub, tab, accessSave, parentalSave, profileSave, userQuery, marked, untouched, pageFetches: () => client.fetched.filter(k => JSON.stringify(k) === '["User","u1"]').length, count: () => appliedCount(s.w, 'user-policy') });
}
const POLICY_JUDGED = 600; // judged half a second after the server's answer
test('user-policy', async check => {
    const p = await userPage(['user-policy']);
    await p.accessSave();
    check('user-policy: 12.4\'s Access tab (the API client, fetch) saved to the server', p.server.policy.EnableAllDevices === false);
    await wait(POLICY_JUDGED);
    check('user-policy: ...and left the user cached as before: marked stale, that query only, and the page fetched it again at once', p.marked() === 1 && p.pageFetches() === 2 && p.userQuery().state.data.Policy.EnableAllDevices === false, JSON.stringify(p.client.invalidations) + ' ' + p.pageFetches());
    await p.profileSave();
    check('user-policy: ...so saving Profile afterwards keeps the Access change', p.server.policy.EnableAllDevices === false && p.server.saves === 2);
    check('user-policy: counted, naming the tab', p.count() === 1 && /^Access tab saved: /.test(logDetail(p.w, 0)), JSON.stringify(p.w.__webClientFixes.log));
});
test('user-policy', async check => {
    // The fix's own invalidate failing: the user cached as before, nothing counted, the failure listed.
    const p = await userPage(['user-policy']);
    refuseInvalidate(p.client);
    await p.accessSave();
    await wait(POLICY_JUDGED);
    const failed = p.w.__webClientFixes.failed;
    check('user-policy: the fix\'s invalidate failing: nothing counted, the failure listed', p.count() === 0 && failed.includes('could not hook the user\'s policy: no invalidate'), p.count() + ' ' + failed.join(' | '));
});
test('user-policy', async check => {
    const p = await userPage(['user-policy']);
    await p.parentalSave();
    await wait(POLICY_JUDGED);
    await p.profileSave();
    check('user-policy: master\'s Parental Control tab (the SDK, XMLHttpRequest): saving Profile afterwards keeps the maximum rating', p.server.policy.MaxParentalRating === 7 && p.marked() === 1 && p.count() === 1 && /^Parental Control tab saved/.test(logDetail(p.w, 0)), JSON.stringify(p.server.policy));
});
test('user-policy', async check => {
    // The fix's own mark goes through the client's own invalidateQueries, under the other fixes' hooks on it
    // (home-rows'), which hear Jellyfin's marks alone.
    const p = await userPage(['user-policy', 'home-rows']);
    const hooked = p.client.invalidateQueries, wrapped = !p.untouched(), heard = [];
    p.client.invalidateQueries = function (f) { heard.push(f); return hooked.apply(this, arguments); };
    await p.accessSave();
    await wait(POLICY_JUDGED);
    check('user-policy: its mark made under the other fixes\' invalidateQueries hooks, not through them', wrapped && p.marked() === 1 && !heard.length, JSON.stringify(heard));
});
test('user-policy', async check => {
    const p = await userPage([]);
    check('user-policy: off: fetch and XMLHttpRequest left alone', p.w.fetch === p.fetchStub && p.w.XMLHttpRequest.prototype.open === p.openStub);
    await p.accessSave();
    await p.parentalSave();
    await wait(POLICY_JUDGED);
    await p.profileSave();
    check('user-policy: off: saving Profile puts the old access and parental settings back (the bug the fix is for)', p.server.policy.EnableAllDevices === true && p.server.policy.MaxParentalRating === null && p.marked() === 0);
});
test('user-policy', async check => {
    // parental-refusal hears every answer through the same hook, and registers first (user-policy waits for the
    // query client): each save still reaches user-policy, through fetch and through XMLHttpRequest.
    const [viaFetch, viaXhr] = await Promise.all([userPage(['user-policy', 'parental-refusal']), userPage(['user-policy', 'parental-refusal'])]);
    await viaFetch.accessSave();
    await viaXhr.parentalSave();
    await wait(POLICY_JUDGED);
    await viaFetch.profileSave();
    await viaXhr.profileSave();
    check('user-policy: with parental-refusal on too: the Access save (fetch) is kept', viaFetch.server.policy.EnableAllDevices === false && viaFetch.marked() === 1 && viaFetch.count() === 1, JSON.stringify(viaFetch.server.policy));
    check('user-policy: ...and the Parental Control save (XMLHttpRequest)', viaXhr.server.policy.MaxParentalRating === 7 && viaXhr.marked() === 1 && viaXhr.count() === 1, JSON.stringify(viaXhr.server.policy));
});
test('user-policy', async check => {
    // A Jellyfin that marks the user stale itself after the save, a moment later (the fix waits for it).
    const runs = await Promise.all([userPage(['user-policy'], { fixed: 0 }), userPage(['user-policy'], { fixed: 100 })]);
    for (const p of runs) {
        await p.accessSave();
        await wait(POLICY_JUDGED);
        await p.profileSave();
    }
    check('user-policy: Jellyfin marking the user stale itself: nothing done', runs.every(p => p.marked() === 0 && p.count() === 0 && p.server.policy.EnableAllDevices === false), runs.map(p => p.marked() + '/' + p.count()).join(' '));
});
test('user-policy', async check => {
    const p = await userPage(['user-policy']);
    await p.accessSave('u2');
    await wait(POLICY_JUDGED);
    check('user-policy: another user\'s policy, not cached: nothing done', p.marked() === 0 && p.count() === 0 && p.server.saves === 1);
    p.server.refuse = true;
    await p.accessSave();
    await wait(POLICY_JUDGED);
    check('user-policy: a save the server refused: nothing done', p.marked() === 0 && p.count() === 0 && p.server.policy.EnableAllDevices === true);
    p.server.refuse = false;
    p.userQuery().state.fetchStatus = 'fetching'; // the page fetching the user anew as the answer comes
    await p.accessSave();
    await wait(POLICY_JUDGED);
    check('user-policy: Jellyfin fetching the user anew already: nothing done', p.marked() === 0 && p.count() === 0 && p.server.policy.EnableAllDevices === false);
    p.userQuery().state.fetchStatus = 'idle';
    await p.profileSave();
    await wait(POLICY_JUDGED);
    check('user-policy: Profile\'s own save (Jellyfin marks the user stale before and after it): nothing done', p.marked() === 0 && p.count() === 0 && p.server.saves === 3);
});
test('user-policy', async check => {
    const runs = await Promise.all([userPage('f=&c=user-policy'), userPage('f=&c=user-policy', { fixed: 0 })]);
    const [buggy, fixed] = runs;
    await buggy.accessSave();
    await fixed.parentalSave();
    await wait(POLICY_JUDGED);
    check('user-policy check: the user left cached after an Access save is the bug (and repaired)', checksOf(buggy) === 'user-policy:bug' && buggy.marked() === 1, checksOf(buggy));
    check('user-policy check: Jellyfin marking it stale after a Parental Control save is a clean pass, nothing done', checksOf(fixed) === 'user-policy:clean' && fixed.marked() === 0, checksOf(fixed));
    await buggy.profileSave();
    check('user-policy check: ...the repaired one keeps the Access change through a Profile save', buggy.server.policy.EnableAllDevices === false);
});
test('user-policy', async check => {
    // No fetch when the script starts (old TVs' Chrome): jellyfin-web's polyfill, set later, sends each save through
    // an XMLHttpRequest of its own, which isn't heard a second time.
    const runs = await Promise.all([userPage('f=&c=user-policy', { polyfill: true }), userPage('f=&c=user-policy', { polyfill: true, fixed: 0 })]);
    const [buggy, fixed] = runs;
    await buggy.accessSave();
    await fixed.accessSave();
    await wait(POLICY_JUDGED);
    check('user-policy check: through a fetch polyfill set after the script, each save heard once (the bug; a clean pass)', checksOf(buggy) === 'user-policy:bug' && checksOf(fixed) === 'user-policy:clean', `${checks(buggy.posts)} | ${checks(fixed.posts)}`);
});
test('user-policy', async check => {
    // No fetch when the script starts (old TVs' Chrome), ui-language on too: jellyfin-web's polyfill, set later, is
    // wrapped once for both, and its own XMLHttpRequest isn't heard a second time.
    const p = await userPage(['user-policy', 'ui-language'], { polyfill: true });
    await p.accessSave();
    await wait(POLICY_JUDGED);
    await p.profileSave();
    check('user-policy: a fetch polyfill set after the script, ui-language on too: wrapped, the save heard once (marked stale once)', p.server.policy.EnableAllDevices === false && p.marked() === 1 && p.count() === 1, `${JSON.stringify(p.server.policy)} ${p.marked()} ${p.count()}`);
});
test('user-policy', async check => {
    // Profile's own save isn't the situation; nor is a policy save from anywhere else, but leaving the user cached
    // after one is still the bug.
    const runs = await Promise.all([userPage('f=&c=user-policy'), userPage('f=&c=user-policy', { fixed: 0 }), userPage('f=&c=user-policy')]);
    const [profile, elsewhereFixed, elsewhereBuggy] = runs;
    await profile.profileSave();
    for (const p of [elsewhereFixed, elsewhereBuggy]) {
        p.w.location.hash = '#/dashboard/users';
        const r = await p.w.fetch('http://srv/Users/u1/Policy', { method: 'POST', body: JSON.stringify(Object.assign({}, p.server.policy, { EnableAllDevices: false })) });
        if (r.ok && p === elsewhereFixed) { p.client.invalidateQueries({ queryKey: ['User', 'u1'] }); }
    }
    await wait(POLICY_JUDGED);
    check('user-policy check: Profile\'s own save: nothing told', !checks(profile.posts).length, checksOf(profile));
    check('user-policy check: a save from another page that Jellyfin followed with a refresh: no clean pass', !checks(elsewhereFixed.posts).length, checksOf(elsewhereFixed));
    check('user-policy check: ...one it didn\'t: the bug', checksOf(elsewhereBuggy) === 'user-policy:bug' && elsewhereBuggy.marked() === 1, checksOf(elsewhereBuggy));
});
test('user-policy', async check => {
    // The page was fetching the user anew already (the window got the focus back) as the save's answer came, and
    // that fetch lands within the half second: what it brought can't be told from Jellyfin refreshing the user
    // after the save, so it isn't a clean pass.
    const p = await userPage('f=&c=user-policy');
    p.userQuery().state.fetchStatus = 'fetching';
    await p.accessSave();
    Object.assign(p.userQuery().state, { fetchStatus: 'idle', dataUpdatedAt: Date.now() + 1 });
    await wait(POLICY_JUDGED);
    check('user-policy check: a fetch under way as the answer came: nothing told', !checks(p.posts).length && p.marked() === 0, checksOf(p));
});
test('user-policy', async check => {
    const runs = await Promise.all([userPage('f=&w=user-policy'), userPage('f=&w=user-policy', { fixed: 0 })]);
    const [buggy, fixed] = runs;
    check('user-policy watch: saves looked at, Jellyfin\'s query cache left as it is', buggy.w.fetch !== buggy.fetchStub && buggy.untouched());
    await fixed.accessSave();
    await buggy.accessSave();
    await wait(POLICY_JUDGED);
    check('user-policy watch: Jellyfin refreshing the user itself: nothing told, the fix stays off', !fixed.posts.length && modeOf(fixed.w, 'user-policy') === 'watch' && fixed.marked() === 0);
    check('user-policy watch: the bug reported, the fix back on, the user marked stale', checksOf(buggy) === 'user-policy:bug' && modeOf(buggy.w, 'user-policy') === 'fix' && buggy.marked() === 1 && buggy.count() === 1, checksOf(buggy));
    await buggy.profileSave();
    check('user-policy watch: ...so saving Profile keeps the change', buggy.server.policy.EnableAllDevices === false);
});
