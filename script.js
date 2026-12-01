// Teams Status (lokaal) - gedeelde logica voor main.html en config.html.
//
// Bron: de lokale Service Worker-cache van de nieuwe Teams (zie 'status lezen').


const DEFAULT_CONFIG = {
    refreshIntervalSeconds: 5,
    ledMode: 'on',          // 'on' | 'off'
    showText: 'on',         // 'on' | 'off'
    // Teams-kleuren (Fluent)
    colorAvailable: '#13A10E',
    colorBusy: '#D13438',
    colorDnd: '#D13438',
    colorAway: '#EAA300',
    colorOffline: '#8A8886',
    colorOof: '#C239B3'
};

// Standaardkleuren van v1.0/v1.1. Een opgeslagen config met precies deze waarden
// heeft de gebruiker nooit aangepast -> overzetten naar de nieuwe standaard.
const OLD_DEFAULT_COLORS = {
    colorAvailable: '#00c853',
    colorBusy: '#ff1744',
    colorDnd: '#b00020',
    colorAway: '#ffc400',
    colorOffline: '#424242'
};

// Teams-waarde -> categorie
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
    available: 'Beschikbaar',
    busy: 'Bezet',
    dnd: 'Niet storen',
    away: 'Afwezig',
    offline: 'Offline'
};

const DETAIL_LABELS = {
    berightback: 'Zo terug',
    brb: 'Zo terug',
    presenting: 'Presenteren',
    inacall: 'In gesprek',
    inameeting: 'In vergadering',
    focusing: 'Focus',
    inaconferencecall: 'In vergadering',
    urgentinterruptionsonly: 'Alleen urgent',
    offwork: 'Vrij',
    inactive: 'Afwezig'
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

// ---------------------------------------------------------------- status lezen
//
// Bron: de Service Worker-cache van de nieuwe Teams. Teams bewaart daar per gebruiker een
// entry "cdl-worker-aggregated-user-data/<objectId>" met o.a. presence.availability en
// presence.activity. Die bestanden zijn (anders dan de actieve logbestanden) wel te lezen.
//  - eigen objectId: ecs_request_param.json -> userId
//  - draait Teams?   EBWebView/lockfile zit op slot zolang Teams draait

const TEAMS_ROOT = '%LOCALAPPDATA%/Packages/MSTeams_8wekyb3d8bbwe/LocalCache/Microsoft/MSTeams';
const USER_FILE = TEAMS_ROOT + '/ecs_request_param.json';
const LOCK_FILE = TEAMS_ROOT + '/EBWebView/lockfile';
const CACHE_ROOT = TEAMS_ROOT + '/EBWebView/WV2Profile_tfw/Service Worker/CacheStorage';
const ENTRY_KEY = 'cdl-worker-aggregated-user-data/';
const MAX_FILES_PER_CACHE_DIR = 200;   // grote caches (afbeeldingen e.d.) overslaan
const USER_ID_TTL_MS = 10 * 60 * 1000;
const ENTRY_RESCAN_MS = 5 * 60 * 1000;   // cache-entry periodiek opnieuw zoeken (kan verhuizen)
const FS_TIMEOUT_MS = 10 * 1000;         // file-bridge-call die blijft hangen afbreken

let _userId = null, _userIdAt = 0;
let _entryPath = null, _entryFoundAt = 0;

// File-bridge-calls met timeout: een belofte die nooit terugkomt mag de polling niet blokkeren.
function withTimeout(promise, what) {
    let t;
    return Promise.race([
        promise,
        new Promise(function (_, reject) {
            t = setTimeout(function () { reject(new Error('Timeout bij ' + what)); }, FS_TIMEOUT_MS);
        })
    ]).finally(function () { clearTimeout(t); });
}
function fsReadText(path) { return withTimeout(busyTagPlugin.fs.readText(path), 'lezen'); }
function fsListDir(path) { return withTimeout(busyTagPlugin.fs.listDir(path), 'map lezen'); }

function errMsg(err) { return err && err.message ? err.message : String(err); }

function requireBridge() {
    if (!window.busyTagPlugin || !busyTagPlugin.fs) {
        throw new Error('File bridge niet beschikbaar in deze Busy Tag-versie.');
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

// true = Teams draait, false = Teams dicht.
async function isTeamsRunning() {
    try {
        await fsReadText(LOCK_FILE);
        return false;                       // lockfile vrij -> Teams niet actief
    } catch (err) {
        const m = errMsg(err);
        if (/being used by another process|used by another|sharing violation/i.test(m)) return true;
        if (/NotFound|not find|does not exist/i.test(m)) return false;
        if (/^Timeout/.test(m)) throw err;
        return true;                        // onbekende fout: niet ten onrechte "dicht" tonen
    }
}

async function getUserId() {
    if (_userId && Date.now() - _userIdAt < USER_ID_TTL_MS) return _userId;
    let text;
    try {
        text = await fsReadText(USER_FILE);
    } catch (err) {
        throw new Error('Kan Teams-gebruiker niet bepalen (ecs_request_param.json): ' + errMsg(err));
    }
    const m = /"userId"\s*:\s*"([0-9a-fA-F-]{36})"/.exec(text || '');
    if (!m) throw new Error('Geen userId gevonden in ecs_request_param.json.');
    if (_userId && _userId !== m[1].toLowerCase()) _entryPath = null;   // ander account
    _userId = m[1].toLowerCase();
    _userIdAt = Date.now();
    return _userId;
}

// Doorzoekt CacheStorage/<origin>/<cache>/<bestand> naar de entry van deze gebruiker.
async function findPresenceEntry(userId) {
    const needle = ENTRY_KEY + userId;
    let origins;
    try {
        origins = await listNames(CACHE_ROOT);
    } catch (err) {
        throw new Error('Kan Teams-cache niet openen: ' + errMsg(err));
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
                } catch (e) { /* bestand wordt net herschreven of is binair; overslaan */ }
            }
        }
    }
    return null;
}

// Haalt het JSON-object direct na de cache-sleutel uit de (deels binaire) cache-entry.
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
        label = 'Buiten kantoor';
    }
    return {
        raw: availability + (activity && activity !== availability ? ' / ' + activity : ''),
        category: category,
        label: label
    };
}

// Hoofdfunctie: bepaalt huidige Teams-status.
async function readTeamsStatus(config) {
    requireBridge();

    if (!(await isTeamsRunning())) {
        const st = normaliseStatus('Offline', 'Offline', false);
        st.label = 'Teams dicht';
        st.source = 'teams-not-running';
        return st;
    }

    const userId = await getUserId();
    if (_entryPath && Date.now() - _entryFoundAt > ENTRY_RESCAN_MS) _entryPath = null;
    if (!_entryPath) {
        _entryPath = await findPresenceEntry(userId);
        _entryFoundAt = Date.now();
        if (!_entryPath) {
            throw new Error('Status nog niet in Teams-cache gevonden (gebruiker ' + userId + '). Wijzig je Teams-status één keer.');
        }
    }

    let text;
    try {
        text = await fsReadText(_entryPath);
    } catch (err) {
        _entryPath = null;                  // entry verplaatst/herschreven -> volgende keer opnieuw zoeken
        throw new Error('Cache-entry tijdelijk niet leesbaar: ' + errMsg(err));
    }
    const obj = extractJsonAfter(text || '', ENTRY_KEY + userId);
    const p = obj && obj.presence && obj.presence.presence;
    if (!p || !p.availability) {
        _entryPath = null;
        throw new Error('Cache-entry bevat geen status (meer); opnieuw zoeken.');
    }
    const st = normaliseStatus(p.availability, p.activity, p.calendarData && p.calendarData.isOutOfOffice);
    st.source = _entryPath.split('/').slice(-2).join('/');
    st.userId = userId;
    return st;
}

// ---------------------------------------------------------------- tekenen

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

    // Bovenste 30px worden door de firmware-statusbalk overschreven.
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
