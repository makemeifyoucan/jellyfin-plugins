// ================================================================== fix: landing-tab: jellyfin-web #8814, jellyfin #18159
//
// Every web client, in the modern layout: the "Default screen" chosen for a library (Settings, Home) counts only on
// the device it was chosen on. userSettings.set saves it on the server and on the device (userSettings.js v12.4
// 107-121), and the Home settings show the server's, but the modern layout reads the device's own copy only
// (libraries/utils/path.ts 26: get('landing-' + libraryId, false)), so any other device opens the library on Jellyfin's
// own first tab, or on the one it was told before. The legacy layout reads the server's (musicrecommended.js 196).
// Closed as not planned.
// Here, as the server answers with the user's settings (setUserInfo, at sign-in and page load, before a library shows),
// the default screens in them are copied to the device, where the modern layout reads them. Taken from the answer as it
// comes, never from jellyfin-web's cache of it: that is kept a minute and across reloads, and would put back the screen
// from before a change just made here. The server's choice always wins, as in the Home settings: one made here whose save
// never reached the server goes, and one it hadn't written yet as it answered comes back at a later load.
// Not checked: a Jellyfin that reads the server's own changes nothing this could see.
var USER_SETTINGS_URL = /\/DisplayPreferences\/usersettings\?(?:.*&)?userId=([0-9a-f-]+)/i;

// The device's default screens (appSettings.js 6-12: <user id>-landing-<library>) made the server's. One the server
// doesn't have was set back to the library's usual screen (saved as an empty value, which the server drops,
// DisplayPreferencesController.cs v12.4 197-201), so the device's goes too, but for Music Videos: the server refuses
// that one (ViewType.cs has no such screen), so only the device can keep it. Live TV's Series was refused before 12 too,
// but is stored now: one from then is chosen once more, as sparing it would keep a Series set back elsewhere for good.
function copyLandings(userId, prefs) {
    var own = window.localStorage, start = userId + '-', changed = 0;
    Object.keys(prefs).forEach(function (name) {
        var value = prefs[name];
        if (/^landing-/.test(name) && value && own.getItem(start + name) !== value) {
            own.setItem(start + name, value);
            changed++;
        }
    });
    Object.keys(own).forEach(function (key) {
        var value = own.getItem(key);
        if (key.indexOf(start + 'landing-') === 0 && !prefs[key.slice(start.length)] && value && value !== 'musicvideos') {
            own.removeItem(key);
            changed++;
        }
    });
    if (changed) {
        applied('landing-tab', 'took the default screens of ' + changed + (changed === 1 ? ' library' : ' libraries') + ' from the server');
    }
}

FIXES['landing-tab'] = function () {
    onResponse(function (method, url) {
        var user = method === 'GET' && USER_SETTINGS_URL.exec(url);
        return user ? user[1] : null;
    }, function (userId, status, header, method, url, text) {
        var prefs = status === 200 && text && JSON.parse(text()).CustomPrefs;
        if (prefs) {
            copyLandings(userId, prefs);
        }
    });
};
