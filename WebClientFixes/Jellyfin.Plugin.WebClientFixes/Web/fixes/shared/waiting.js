// ================================================================== shared: waiting for jellyfin-web's objects
// Calls fn as soon as window[name] is set: at once if it already is, else from the assignment itself (a one-off
// setter that turns back into a plain property at the first value that isn't empty: null or undefined first is kept
// as it is, and waited past). Saves polling for globals jellyfin-web and the app set as they start.
var waiting = {}; // name -> callbacks waiting for it (several fixes may wait for the same global)

function whenSet(name, fn) {
    if (window[name]) {
        fn(window[name]);
        return;
    }
    if (waiting[name]) {
        waiting[name].push(fn);
        return;
    }
    var desc = Object.getOwnPropertyDescriptor(window, name);
    if (desc && !desc.configurable) {
        return;
    }
    waiting[name] = [fn];
    var empty = desc ? desc.value : undefined;
    Object.defineProperty(window, name, {
        configurable: true,
        enumerable: true,
        get: function () { return empty; },
        set: function (value) {
            if (!value) {
                empty = value;
                return;
            }
            Object.defineProperty(window, name, { value: value, writable: true, configurable: true, enumerable: true });
            var fns = waiting[name];
            delete waiting[name];
            callEach(fns, [value], 'window.' + name);
        }
    });
}

// One of jellyfin-web's objects that isn't a global (playbackManager, the query cache): the first fn waiting for it
// starts look(found), which calls found(object) once it has it; then each waiting fn(object) runs, and any later one
// at once. W.found[flag] says it was found, for checking on a device.
function waitFor(flag, what, look) {
    var value = null, waiters = null;
    return function (fn) {
        if (value) {
            fn(value);
            return;
        }
        if (waiters) {
            waiters.push(fn);
            return;
        }
        waiters = [fn];
        look(function (found) {
            value = found;
            W.found[flag] = true;
            var fns = waiters;
            waiters = [];
            callEach(fns, [found], what);
        });
    };
}
