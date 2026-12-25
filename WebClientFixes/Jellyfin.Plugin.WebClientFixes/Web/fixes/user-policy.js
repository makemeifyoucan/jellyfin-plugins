// ================================================================== fix: user-policy: not reported
//
// Dashboard › Users › a user: after the Access tab (libraries, channels, devices) or the Parental Control tab
// (maximum rating, tags, schedules) is saved, saving the Profile tab in the same visit silently puts those settings
// back on the server, parental limits included. The user page (routes/users/edit.tsx) loads the user once through
// the query cache (useUser, key ['User', id]); its tabs are one route (users/:userId/:tab), so it stays mounted and
// doesn't fetch the user again. Profile (Profile.tsx) saves that cached user with its whole Policy (POST /Users/<id>,
// then /Users/<id>/Policy). Access and Parental Control read the user afresh and save its policy (12.4:
// ApiClient.updateUserPolicy, through fetch; master: the SDK's updateUserPolicy, through XMLHttpRequest) without
// marking ['User', id] stale, so Profile sends back the policy from before. The cache keeps an answer a minute and
// across reloads, so coming back to the user within that does the same. Not reported to Jellyfin.
// Here a policy save the server accepted is looked at again half a second after its answer: the user's cached answer
// still the one it was when the answer came, not marked stale and not being fetched, is marked stale (Jellyfin's own
// invalidateQueries, that query only), so the page, while it shows, fetches the user again and Profile saves what
// the server has. A user not cached, or one Jellyfin was already fetching anew or had marked stale when the answer
// came (Profile's own save, whose first request does that), is left alone and tells nothing.
// Checking: a policy save from the Access or Parental Control tab (the page's address says which) is the situation;
// Jellyfin marking the user stale, fetching it or changing it within that half second is a clean pass. The answer
// from before still cached is the bug (and it is marked stale, as the fix always does), after a policy save from
// anywhere. Watching (off): the bug is reported and repaired, and the fix is on from then on.
var POLICY_URL = /\/Users\/([^/?#]+)\/Policy(?:[?#]|$)/i;
// after the save's answer: Jellyfin's own refresh comes within it (microtasks)
var POLICY_JUDGE_AFTER = 500;
// The user page's tabs that save policies (the address's last part), as their buttons name them.
var POLICY_TABS = { access: 'Access', parentalcontrol: 'Parental Control' };

// The user's own query (['User', id]) with an answer cached, or null.
function cachedUser(client, userId) {
    return userQueries(client, userId, function (key) {
        return Array.isArray(key) && key.length === 2;
    }).filter(function (q) { return q.state.data; })[0] || null;
}

// A request being sent, if it saves a user's policy: whose, and the name of the user page's tab it is sent from (''
// from anywhere else). Null for any other request.
function policySave(method, url) {
    var m = method === 'POST' && POLICY_URL.exec(url);
    if (!m) {
        return null;
    }
    var id = m[1], tab = /#\/dashboard\/users\/[^/?#]+\/([^/?#]+)/i.exec(window.location.hash || '');
    try {
        id = decodeURIComponent(id);
    } catch (e) { /* as it is */ }
    tab = tab && tab[1].toLowerCase();
    return { user: idOf(id), tab: (tab && Object.prototype.hasOwnProperty.call(POLICY_TABS, tab) && POLICY_TABS[tab]) || '' };
}

// The server accepted a policy save: the user's cached answer is noted as it is now, before Jellyfin hears of it,
// and judged POLICY_JUDGE_AFTER on.
function policySaved(client, save) {
    var q = cachedUser(client, save.user);
    if (!q || refreshing(q)) {
        // nothing cached, or Jellyfin is getting it anew already
        return;
    }
    var answer = q.state.dataUpdatedAt;
    setTimeout(function () {
        judgePolicySave(client, save, answer);
    }, POLICY_JUDGE_AFTER);
}

function judgePolicySave(client, save, answer) {
    var q = cachedUser(client, save.user), tab = save.tab;
    if (!q) {
        return;
    }
    if (refreshing(q) || q.state.dataUpdatedAt !== answer) {
        if (tab) {
            evidence('user-policy', 'clean', 'Jellyfin refreshed the user after a save on the ' + tab + ' tab');
        }
        return;
    }
    if (!bug('user-policy', 'a policy save' + (tab ? ' on the ' + tab + ' tab' : '') + ' left the user cached as before it')) {
        return;
    }
    try {
        ignoreFailure(ownInvalidate(client, { queryKey: q.queryKey, exact: true }));
    } catch (e) {
        hookFailed('the user\'s policy', e); // cached as before
        return;
    }
    applied('user-policy', (tab ? tab + ' tab saved' : 'a policy saved') + ': the user loaded again, so saving Profile won\'t undo it');
}

// Policy saves come from jellyfin-web's API client (fetch: 12.4's Access and Parental Control tabs) and from its SDK
// (XMLHttpRequest: Profile, and the other tabs on master).
FIXES['user-policy'] = function () {
    withQueryClient(function (client) {
        onResponse(policySave, function (save, status) {
            if (status >= 200 && status < 300) {
                policySaved(client, save);
            }
        });
    });
};
