// Teams Status (local) - shared logic for main.html and config.html.
//
// Source: the local Service Worker cache of the new Teams client (see 'reading status').


const DEFAULT_CONFIG = {
    refreshIntervalSeconds: 5,
    ledMode: 'on',          // 'on' | 'off'
    showText: 'on',         // 'on' | 'off'
    // Teams colors (Fluent)
    colorAvailable: '#13A10E',
    colorBusy: '#D13438',
    colorDnd: '#D13438',
    colorAway: '#EAA300',
    colorOffline: '#8A8886',
    colorOof: '#C239B3'
};

// Default colors of v1.0/v1.1. A saved config with exactly these values was never
// changed by the user -> migrate to the new defaults.
const OLD_DEFAULT_COLORS = {
    colorAvailable: '#00c853',
    colorBusy: '#ff1744',
    colorDnd: '#b00020',
    colorAway: '#ffc400',
    colorOffline: '#424242'
};

// Teams value -> category
const STATUS_MAP = {
    available: 'available',
    availableidle: 'available',
    busy: 'busy',
    busyidle: 'busy',
    inacall: 'busy',
    inameeting: 'busy',
    inaconferencecall: 'busy',
    donotdisturb: 'dnd',
    dnd: 'dnd',
    presenting: 'dnd',
    focusing: 'dnd',
    urgentinterruptionsonly: 'dnd',
    away: 'away',
    berightback: 'away',
    brb: 'away',
    offline: 'offline',
    appearoffline: 'offline',
    presenceunknown: 'offline',
    unknown: 'offline',
    offwork: 'away',
    inactive: 'away'
};

const LABELS = {
    available: 'Available',
    busy: 'Busy',
    dnd: 'Do not disturb',
    away: 'Away',
    offline: 'Offline'
};

const DETAIL_LABELS = {
    berightback: 'Be right back',
    brb: 'Be right back',
    presenting: 'Presenting',
    inacall: 'In a call',
    inameeting: 'In a meeting',
    focusing: 'Focus',
    inaconferencecall: 'In a meeting',
    urgentinterruptionsonly: 'Urgent only',
    offwork: 'Off work',
    inactive: 'Away'
};

function loadConfiguration(input) {
    const merged = Object.assign({}, DEFAULT_CONFIG, input || {});
    Object.keys(OLD_DEFAULT_COLORS).forEach(function (k) {
        if (String(merged[k] || '').toLowerCase() === OLD_DEFAULT_COLORS[k]) merged[k] = DEFAULT_CONFIG[k];
    });
    merged.refreshIntervalSeconds = Math.max(2, parseInt(merged.refreshIntervalSeconds, 10) || 5);
    return merged;
}

function categoryColor(category, config) {
    switch (category) {
        case 'available': return config.colorAvailable;
        case 'busy': return config.colorBusy;
        case 'dnd': return config.colorDnd;
        case 'away': return config.colorAway;
        case 'oof': return config.colorOof;
        default: return config.colorOffline;
    }
}

// ---------------------------------------------------------------- reading status
//
// Source: the Service Worker cache of the new Teams client. Per user, Teams stores an
// entry "cdl-worker-aggregated-user-data/<objectId>" containing presence.availability and
// presence.activity, among others. Unlike the active log files, these files are readable.
//  - own objectId:   ecs_request_param.json -> userId
//  - Teams running?  EBWebView/lockfile is locked while Teams is running

const TEAMS_ROOT = '%LOCALAPPDATA%/Packages/MSTeams_8wekyb3d8bbwe/LocalCache/Microsoft/MSTeams';
const USER_FILE = TEAMS_ROOT + '/ecs_request_param.json';
const LOCK_FILE = TEAMS_ROOT + '/EBWebView/lockfile';
const CACHE_ROOT = TEAMS_ROOT + '/EBWebView/WV2Profile_tfw/Service Worker/CacheStorage';
const ENTRY_KEY = 'cdl-worker-aggregated-user-data/';
const MAX_FILES_PER_CACHE_DIR = 200;   // skip large caches (images etc.)
const USER_ID_TTL_MS = 10 * 60 * 1000;
const ENTRY_RESCAN_MS = 5 * 60 * 1000;   // periodically re-locate the cache entry (it can move)
const FS_TIMEOUT_MS = 10 * 1000;         // abort file-bridge calls that hang

let _userId = null, _userIdAt = 0;
let _entryPath = null, _entryFoundAt = 0;

// File-bridge calls with timeout: a promise that never settles must not block polling.
function withTimeout(promise, what) {
    let t;
    return Promise.race([
        promise,
        new Promise(function (_, reject) {
            t = setTimeout(function () { reject(new Error('Timeout while ' + what)); }, FS_TIMEOUT_MS);
        })
    ]).finally(function () { clearTimeout(t); });
}
function fsReadText(path) { return withTimeout(busyTagPlugin.fs.readText(path), 'reading file'); }
function fsListDir(path) { return withTimeout(busyTagPlugin.fs.listDir(path), 'listing directory'); }

function errMsg(err) { return err && err.message ? err.message : String(err); }

function requireBridge() {
    if (!window.busyTagPlugin || !busyTagPlugin.fs) {
        throw new Error('File bridge not available in this Busy Tag version.');
    }
}

function entryName(e) {
    let s = '';
    if (typeof e === 'string') s = e;
    else if (e && typeof e === 'object') s = e.name || e.Name || e.fileName || e.FileName || e.path || e.Path || e.fullName || e.FullName || '';
    const parts = String(s).split(/[\\/]/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
}

async function listNames(path) {
    const entries = await fsListDir(path);
    return (entries || []).map(entryName).filter(Boolean);
}

// true = Teams is running, false = Teams is closed.
async function isTeamsRunning() {
    try {
        await fsReadText(LOCK_FILE);
        return false;                       // lockfile free -> Teams not running
    } catch (err) {
        const m = errMsg(err);
        if (/being used by another process|used by another|sharing violation/i.test(m)) return true;
        if (/NotFound|not find|does not exist/i.test(m)) return false;
        if (/^Timeout/.test(m)) throw err;
        return true;                        // unknown error: do not wrongly show "closed"
    }
}

async function getUserId() {
    if (_userId && Date.now() - _userIdAt < USER_ID_TTL_MS) return _userId;
    let text;
    try {
        text = await fsReadText(USER_FILE);
    } catch (err) {
        throw new Error('Cannot determine Teams user (ecs_request_param.json): ' + errMsg(err));
    }
    const m = /"userId"\s*:\s*"([0-9a-fA-F-]{36})"/.exec(text || '');
    if (!m) throw new Error('No userId found in ecs_request_param.json.');
    if (_userId && _userId !== m[1].toLowerCase()) _entryPath = null;   // different account
    _userId = m[1].toLowerCase();
    _userIdAt = Date.now();
    return _userId;
}

// Searches CacheStorage/<origin>/<cache>/<file> for this user's entry.
async function findPresenceEntry(userId) {
    const needle = ENTRY_KEY + userId;
    let origins;
    try {
        origins = await listNames(CACHE_ROOT);
    } catch (err) {
        throw new Error('Cannot open Teams cache: ' + errMsg(err));
    }
    for (const o of origins) {
        let caches;
        try { caches = await listNames(CACHE_ROOT + '/' + o); } catch (e) { continue; }
        for (const c of caches) {
            const dir = CACHE_ROOT + '/' + o + '/' + c;
            let files;
            try { files = await listNames(dir); } catch (e) { continue; }
            if (files.length > MAX_FILES_PER_CACHE_DIR) continue;
            for (const f of files) {
                if (!/_0$/.test(f)) continue;
                try {
                    const t = await fsReadText(dir + '/' + f);
                    if (t && t.toLowerCase().indexOf(needle) >= 0) return dir + '/' + f;
                } catch (e) { /* file is being rewritten or is binary; skip */ }
            }
        }
    }
    return null;
}

// Extracts the JSON object right after the cache key from the (partly binary) cache entry.
function extractJsonAfter(text, needle) {
    const lower = text.toLowerCase();
    let i = lower.indexOf(needle);
    if (i < 0) return null;
    i = text.indexOf('{', i);
    if (i < 0) return null;
    let depth = 0, inStr = false, esc = false;
    for (let j = i; j < text.length; j++) {
        const ch = text[j];
        if (inStr) {
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
            continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) {
                try { return JSON.parse(text.substring(i, j + 1)); } catch (e) { return null; }
            }
        }
    }
    return null;
}

function normaliseStatus(availability, activity, isOutOfOffice) {
    const aKey = String(availability || '').toLowerCase();
    const actKey = String(activity || '').toLowerCase();
    let category = STATUS_MAP[aKey] || STATUS_MAP[actKey] || 'offline';
    let label = DETAIL_LABELS[actKey] || LABELS[category];
    if (isOutOfOffice || actKey === 'outofoffice') {
        category = 'oof';
        label = 'Out of office';
    }
    return {
        raw: availability + (activity && activity !== availability ? ' / ' + activity : ''),
        category: category,
        label: label
    };
}

// Main function: determines the current Teams status.
async function readTeamsStatus(config) {
    requireBridge();

    if (!(await isTeamsRunning())) {
        const st = normaliseStatus('Offline', 'Offline', false);
        st.label = 'Teams closed';
        st.source = 'teams-not-running';
        return st;
    }

    const userId = await getUserId();
    if (_entryPath && Date.now() - _entryFoundAt > ENTRY_RESCAN_MS) _entryPath = null;
    if (!_entryPath) {
        _entryPath = await findPresenceEntry(userId);
        _entryFoundAt = Date.now();
        if (!_entryPath) {
            throw new Error('Status not found in Teams cache yet (user ' + userId + '). Change your Teams status once.');
        }
    }

    let text;
    try {
        text = await fsReadText(_entryPath);
    } catch (err) {
        _entryPath = null;                  // entry moved/rewritten -> search again next time
        throw new Error('Cache entry temporarily unreadable: ' + errMsg(err));
    }
    const obj = extractJsonAfter(text || '', ENTRY_KEY + userId);
    const p = obj && obj.presence && obj.presence.presence;
    if (!p || !p.availability) {
        _entryPath = null;
        throw new Error('Cache entry no longer contains a status; searching again.');
    }
    const st = normaliseStatus(p.availability, p.activity, p.calendarData && p.calendarData.isOutOfOffice);
    st.source = _entryPath.split('/').slice(-2).join('/');
    st.userId = userId;
    return st;
}

// ---------------------------------------------------------------- drawing

function isLight(hex) {
    const h = hex.replace('#', '');
    const r = parseInt(h.substr(0, 2), 16), g = parseInt(h.substr(2, 2), 16), b = parseInt(h.substr(4, 2), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) > 160;
}

function fitFont(ctx, text, maxWidth, startPx, weight) {
    let px = startPx;
    do {
        ctx.font = weight + ' ' + px + 'px Arial';
        if (ctx.measureText(text).width <= maxWidth) break;
        px -= 2;
    } while (px > 12);
    return px;
}

function renderToCanvas(canvas, status, config) {
    const ctx = canvas.getContext('2d');
    const w = canvas.width, h = canvas.height;
    const category = status ? status.category : 'offline';
    const bg = categoryColor(category, config);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    if (config.showText === 'off') return;

    const fg = isLight(bg) ? '#111111' : '#FFFFFF';
    ctx.fillStyle = fg;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    // The top 30px are overwritten by the firmware status bar.
    const cy = 30 + (h - 30) / 2;
    const label = status ? status.label : '…';
    fitFont(ctx, label, w - 24, 40, 'bold');
    ctx.fillText(label, w / 2, cy - 8);

    ctx.font = '14px Arial';
    ctx.globalAlpha = 0.8;
    ctx.fillText('Teams', w / 2, cy + 30);
    ctx.globalAlpha = 1;
}

function canvasToBase64Png(canvas) {
    const dataUrl = canvas.toDataURL('image/png');
    const comma = dataUrl.indexOf(',');
    return comma >= 0 ? dataUrl.substring(comma + 1) : dataUrl;
}

function ledColorFor(status, config) {
    if (config.ledMode === 'off') return null;
    if (!status || status.category === 'offline') return '#000000';
    return categoryColor(status.category, config);
}
