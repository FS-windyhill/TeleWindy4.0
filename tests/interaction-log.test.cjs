// 互动日志与全库防旧窗口覆盖回归测试：
// 验证计数口径、互动日志独立存储、patchSettings 局部运行态隔离、版本世代锁拦截旧页面覆盖、BroadcastChannel 热同步及「仅恢复设置与预设」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rootDir = path.resolve(__dirname, '..');
const appSource = fs.readFileSync(path.join(rootDir, 'script.js'), 'utf8');
const pomodoroSource = fs.readFileSync(path.join(rootDir, 'js', 'pomodoro.js'), 'utf8');
const htmlSource = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
const configSource = fs.readFileSync(path.join(rootDir, 'js', 'config.js'), 'utf8');
const storageSource = fs.readFileSync(path.join(rootDir, 'js', 'storage.js'), 'utf8');
const todoContextSource = fs.readFileSync(path.join(rootDir, 'js', 'todo-countdown-context.js'), 'utf8');

const sliceFunction = (start, end) => {
    const startIndex = appSource.indexOf(start);
    const endIndex = appSource.indexOf(end, startIndex + start.length);
    assert.ok(startIndex >= 0 && endIndex > startIndex, `找不到代码区段：${start}`);
    return appSource.slice(startIndex, endIndex);
};

function extractMethod(source, signature) {
    const query = `\n    ${signature}`;
    const found = source.indexOf(query);
    assert.notEqual(found, -1, `Method not found: ${signature}`);
    const start = found + 5;
    const bodyStart = source.indexOf('{', start);
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let inTemplate = false;
    let escaped = false;
    for (let i = bodyStart; i < source.length; i++) {
        const ch = source[i];
        if (escaped) { escaped = false; continue; }
        if (ch === '\\') { escaped = true; continue; }
        if (!inDouble && !inTemplate && ch === '\'') { inSingle = !inSingle; continue; }
        if (!inSingle && !inTemplate && ch === '"') { inDouble = !inDouble; continue; }
        if (!inSingle && !inDouble && ch === '`') { inTemplate = !inTemplate; continue; }
        if (inSingle || inDouble || inTemplate) continue;
        if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) return source.slice(start, i + 1);
        }
    }
    throw new Error(`Unclosed method: ${signature}`);
}

// ★ 构造共享底层 Map 与可选 BroadcastChannel 总线的内存环境，真实复现多标签页并发与休眠旧标签页唤醒场景。
function createSharedEnvironment(backingMap = new Map()) {
    let writeHistory = [];
    const channelsByName = new Map();

    const IDBKeyRange = {
        bound(lower, upper) {
            return { lower, upper };
        }
    };

    const clone = val => val === undefined ? undefined : JSON.parse(JSON.stringify(val));

    function makeBroadcastChannelClass(options = {}) {
        return class FakeBroadcastChannel {
            constructor(name) {
                this.name = name;
                this.onmessage = null;
                this.frozen = Boolean(options.frozen);
                if (!channelsByName.has(name)) channelsByName.set(name, new Set());
                channelsByName.get(name).add(this);
            }
            postMessage(data) {
                const peers = channelsByName.get(this.name) || new Set();
                for (const peer of peers) {
                    if (peer === this || peer.frozen) continue;
                    queueMicrotask(() => {
                        if (!peer.frozen && typeof peer.onmessage === 'function') {
                            peer.onmessage({ data: clone(data) });
                        }
                    });
                }
            }
            close() {
                channelsByName.get(this.name)?.delete(this);
            }
        };
    }

    const indexedDB = {
        open() {
            const req = {};
            queueMicrotask(() => {
                const db = {
                    objectStoreNames: { contains: () => true },
                    createObjectStore() {},
                    close() {},
                    transaction(_storeName, mode = 'readonly') {
                        const tx = { error: null, oncomplete: null, onabort: null, onerror: null };
                        let pendingOps = 0;
                        let finished = false;
                        const checkDone = () => {
                            if (!finished && pendingOps === 0) {
                                finished = true;
                                queueMicrotask(() => tx.oncomplete && tx.oncomplete());
                            }
                        };
                        const store = {
                            get(key) {
                                pendingOps++;
                                const r = {};
                                queueMicrotask(() => {
                                    r.result = clone(backingMap.get(String(key)));
                                    r.onsuccess && r.onsuccess({ target: r });
                                    pendingOps--;
                                    checkDone();
                                });
                                return r;
                            },
                            put(value, key) {
                                pendingOps++;
                                const r = {};
                                if (mode !== 'readonly') {
                                    backingMap.set(String(key), clone(value));
                                    writeHistory.push({ op: 'put', key: String(key), value: clone(value) });
                                }
                                queueMicrotask(() => {
                                    r.onsuccess && r.onsuccess({ target: r });
                                    pendingOps--;
                                    checkDone();
                                });
                                return r;
                            },
                            delete(key) {
                                pendingOps++;
                                const r = {};
                                backingMap.delete(String(key));
                                writeHistory.push({ op: 'delete', key: String(key) });
                                queueMicrotask(() => {
                                    r.onsuccess && r.onsuccess({ target: r });
                                    pendingOps--;
                                    checkDone();
                                });
                                return r;
                            },
                            clear() {
                                pendingOps++;
                                const r = {};
                                backingMap.clear();
                                writeHistory.push({ op: 'clear' });
                                queueMicrotask(() => {
                                    r.onsuccess && r.onsuccess({ target: r });
                                    pendingOps--;
                                    checkDone();
                                });
                                return r;
                            },
                            openCursor(range = null) {
                                pendingOps++;
                                const r = {};
                                const sortedKeys = [...backingMap.keys()]
                                    .filter(k => !range || (k >= range.lower && k <= range.upper))
                                    .sort();
                                let idx = 0;
                                const step = () => {
                                    if (idx < sortedKeys.length) {
                                        const k = sortedKeys[idx++];
                                        r.result = {
                                            key: k,
                                            value: clone(backingMap.get(k)),
                                            continue: () => queueMicrotask(step)
                                        };
                                        r.onsuccess && r.onsuccess({ target: r });
                                    } else {
                                        r.result = null;
                                        r.onsuccess && r.onsuccess({ target: r });
                                        pendingOps--;
                                        checkDone();
                                    }
                                };
                                queueMicrotask(step);
                                return r;
                            }
                        };
                        tx.objectStore = () => store;
                        tx.abort = () => {
                            finished = true;
                            queueMicrotask(() => tx.onabort && tx.onabort());
                        };
                        queueMicrotask(checkDone);
                        return tx;
                    }
                };
                req.result = db;
                req.onsuccess && req.onsuccess({ target: req });
            });
            return req;
        }
    };

    return {
        backingMap,
        indexedDB,
        IDBKeyRange,
        makeBroadcastChannelClass,
        getWrites: () => writeHistory,
        clearWrites: () => { writeHistory = []; }
    };
}

function createWindowContext(sharedEnv, initialDateIso = '2026-12-27T21:30:00+08:00', opts = {}) {
    let currentNowMs = new Date(initialDateIso).getTime();
    let intervalCallback = null;
    const toasts = [];

    const RealDate = Date;
    class FakeDate extends RealDate {
        constructor(...args) {
            if (args.length === 0) super(currentNowMs);
            else super(...args);
        }
        static now() { return currentNowMs; }
    }

    const todayEl = { textContent: '今天 0 次' };
    const mainModalEl = {
        _hidden: true,
        classList: {
            contains(name) { return name === 'hidden' ? mainModalEl._hidden : false; }
        }
    };
    const gridEl = {
        children: [],
        _innerHTML: '',
        get innerHTML() { return this._innerHTML; },
        set innerHTML(val) {
            this._innerHTML = val;
            if (val === '') this.children = [];
        },
        appendChild(node) {
            this.children.push(node);
            return node;
        },
        querySelector(selector) {
            const match = /^\[data-date-key="([^"]+)"\]$/.exec(selector);
            if (!match) return null;
            return this.children.find(child => child.dataset?.dateKey === match[1]) || null;
        }
    };

    const BC = sharedEnv.makeBroadcastChannelClass({ frozen: opts.frozenBroadcast });

    const sandbox = {
        console: { info() {}, log() {}, warn() {}, error() {} },
        Date: FakeDate,
        Math,
        Number,
        String,
        Boolean,
        Array,
        Object,
        Set,
        Map,
        RegExp,
        JSON,
        Error,
        Promise,
        Blob,
        AbortController,
        BroadcastChannel: BC,
        atob: s => Buffer.from(s, 'base64').toString('binary'),
        btoa: s => Buffer.from(s, 'binary').toString('base64'),
        indexedDB: sharedEnv.indexedDB,
        IDBKeyRange: sharedEnv.IDBKeyRange,
        localStorage: opts.localStorage || { getItem: () => null, setItem() {}, removeItem() {} },
        setInterval(fn) { intervalCallback = fn; return 101; },
        clearInterval() { intervalCallback = null; },
        setTimeout(fn) { fn(); return 1; },
        clearTimeout() {},
        Toast: { show(msg) { toasts.push(msg); } },
        ChatBubbles: { ensure: () => false },
        document: {
            getElementById(id) {
                if (id === 'desktop-activity-grid') return gridEl;
                if (id === 'desktop-activity-today') return todayEl;
                if (id === 'main-modal') return mainModalEl;
                return null;
            },
            createElement(tag) {
                return { tagName: tag.toUpperCase(), className: '', title: '', dataset: {} };
            },
            querySelector() { return null; }
        }
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;

    vm.createContext(sandbox);
    vm.runInContext(configSource, sandbox);
    vm.runInContext(todoContextSource, sandbox);
    vm.runInContext(storageSource, sandbox);

    const recordMethod = extractMethod(appSource, 'recordDesktopInteractionCount()');
    const appMethods = [
        extractMethod(appSource, 'getDesktopDateKey(date = new Date())'),
        extractMethod(appSource, 'startDesktopClock()'),
        extractMethod(appSource, 'async syncDesktopActivityOnForeground()'),
        extractMethod(appSource, 'renderDesktopActivity(force = false)'),
        extractMethod(appSource, 'hideDesktopActivityTip()'),
        extractMethod(appSource, 'renderDesktopActivityToday(activity = null, todayKey = TodoContext.getTodayKey())'),
        extractMethod(appSource, 'getDesktopActivityLevel(count)')
    ].join(',\n');

    vm.runInContext(`
        const STATE = {
            settings: {},
            contacts: [],
            worldInfoBooks: [],
            moments: [],
            momentsSettings: {},
            todoPlans: [],
            countdownDays: [],
            characterSchedules: [],
            characterMemories: [],
            characterHeartNotes: [],
            xiShiRecords: [],
            desktopClockTimer: null,
            desktopLastDateKey: '',
            desktopActivityRenderedDate: '',
            desktopActivity: { days: {} },
            currentMainView: 'desktop'
        };
        const API = {
            ${recordMethod}
        };
        let countdownRefreshCount = 0;
        let clockUpdateCount = 0;
        let presetMenuRefreshCount = 0;
        const UI = {
            applyAppearance() {},
            renderPresetMenu() { presetMenuRefreshCount++; },
            renderRequestBodyPresetMenu() {},
            renderSystemPromptPresetMenu() {},
            renderCssPresetMenu() {},
            renderVisionPresetMenu() {},
            renderContacts() {}
        };
        const App = {
            ensureWorldSenseWeatherReady() { return Promise.resolve(); },
            updateDesktopClock() { clockUpdateCount++; },
            renderDesktopCountdown() { countdownRefreshCount++; },
            renderDesktopSignature() {},
            renderDesktopSwitches() {},
            renderDesktopRecentContacts() {},
            ${appMethods}
        };
        globalThis.STATE = STATE;
        globalThis.API = API;
        globalThis.UI = UI;
        globalThis.App = App;
        globalThis.DB = DB;
        globalThis.Storage = Storage;
        globalThis.CONFIG = CONFIG;
        globalThis.__getStats = () => ({ countdownRefreshCount, clockUpdateCount, presetMenuRefreshCount });
    `, sandbox);

    return {
        sandbox,
        STATE: sandbox.STATE,
        API: sandbox.API,
        UI: sandbox.UI,
        App: sandbox.App,
        Storage: sandbox.Storage,
        DB: sandbox.DB,
        CONFIG: sandbox.CONFIG,
        gridEl,
        todayEl,
        mainModalEl,
        toasts,
        setNow(iso) { currentNowMs = new Date(iso).getTime(); },
        setBroadcastFrozen(val) {
            if (sandbox.Storage._syncChannel) sandbox.Storage._syncChannel.frozen = Boolean(val);
        },
        async tickClock() {
            if (intervalCallback) {
                intervalCallback();
                await new Promise(resolve => setTimeout(resolve, 10));
            }
        },
        getStats: () => sandbox.__getStats()
    };
}

test('API.chat 默认计入互动日志，记忆/日程/自动动态/番茄钟四类系统请求显式跳过', () => {
    const apiChat = sliceFunction('    async chat(messages, settings) {', '    // 在 chat(messages, settings) 函数后面添加：');
    assert.match(apiChat, /settings\.COUNT_AS_INTERACTION !== false/);
    assert.match(apiChat, /recordDesktopInteractionCount\(\)/);

    const memorySettings = sliceFunction('    buildMemoryRequestSettings(contact) {', '    async generateCharacterMemory(');
    const scheduleSettings = sliceFunction('    buildScheduleRequestSettings(contact) {', '    async generateCharacterSchedule(');
    const autoMoment = sliceFunction('    async maybeGenerateCharacterMoment(', '    // ★★★★★ 角色自动动态 END ★★★★★');
    assert.match(memorySettings, /COUNT_AS_INTERACTION:\s*false/);
    assert.match(scheduleSettings, /COUNT_AS_INTERACTION:\s*false/);
    assert.match(autoMoment, /apiConfig\.COUNT_AS_INTERACTION\s*=\s*false/);
    assert.match(pomodoroSource, /COUNT_AS_INTERACTION:\s*false/);

    const momentComments = sliceFunction('    async triggerAIComments(targetMoment) {', '    // ★★★★★ 角色自动动态 START ★★★★★');
    const commentReply = sliceFunction('    async executeCommentReply() {', '    getMomentsContextForChat(');
    assert.doesNotMatch(momentComments, /COUNT_AS_INTERACTION:\s*false/);
    assert.doesNotMatch(commentReply, /COUNT_AS_INTERACTION:\s*false/);
    assert.match(htmlSource, />互动日志<\/span>/);
    assert.match(htmlSource, /importSettingsOnlyData\(this\)/);
});

test('版本世代锁 + patchSettings 局部更新 + BroadcastChannel：深度休眠旧标签页绝不能冲掉新窗口整理的 API 预设、请求体预设与聊天记录', async () => {
    const env = createSharedEnvironment();
    env.backingMap.set('teleWindy_settings_v1', {
        THEME: 'dark',
        API_PRESETS: [{ name: '旧预设_1210', url: 'https://old.example.com', key: 'k1', model: 'm1' }],
        REQUEST_BODY_PRESETS: [],
        DESKTOP_ACTIVITY: { days: { '2026-12-10': 50, '2026-12-13': 84 } }
    });
    env.backingMap.set('teleWindy_char_data_v1', [
        { id: 'c1', name: '小真蛸', history: [{ role: 'user', content: '12.10 的旧消息' }] }
    ]);

    // 1. 旧窗口 A 在 12.10 打开，随后被浏览器深度冻结（错过了后续所有 BroadcastChannel 通知）
    const staleTabA = createWindowContext(env, '2026-12-10T10:00:00+08:00', { frozenBroadcast: true });
    await staleTabA.Storage.load();

    // 2. 活跃窗口 B 与 C 在 12.23 打开：窗口 B 整理了 API_PRESETS 和 REQUEST_BODY_PRESETS，并产生了新聊天与互动
    const activeTabB = createWindowContext(env, '2026-12-23T20:00:00+08:00');
    const liveTabC = createWindowContext(env, '2026-12-23T20:00:00+08:00');
    await activeTabB.Storage.load();
    await liveTabC.Storage.load();

    activeTabB.STATE.settings.API_PRESETS = [
        { name: '1223_精简主力预设', url: 'https://new.example.com', key: 'k2', model: 'claude-sonnet' }
    ];
    activeTabB.STATE.settings.REQUEST_BODY_PRESETS = [
        { name: '高推理参数', body_json: '{"reasoning_effort":"high"}' }
    ];
    activeTabB.STATE.settings.CUSTOM_CSS = '.desktop-activity-cell { width: 18px; }';
    await activeTabB.Storage.saveSettings();

    activeTabB.STATE.contacts[0].history.push({ role: 'assistant', content: '12.26 的最新碳基聊天记录' });
    await activeTabB.Storage.saveContacts();
    activeTabB.API.recordDesktopInteractionCount();
    await activeTabB.Storage._desktopActivityQueue;

    // BroadcastChannel 热同步：同处于活跃态的窗口 C 自动收到新预设
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(liveTabC.STATE.settings.API_PRESETS[0].name, '1223_精简主力预设');
    assert.equal(liveTabC.STATE.settings.REQUEST_BODY_PRESETS[0].name, '高推理参数');

    // 3. 12.26 深夜：冻结了半个月的旧窗口 A 突然醒来！
    // 3a. 旧窗口 A 后台定时刷天气或主动消息唤醒（走 patchSettings）：只更新天气缓存，磁盘上的 12.23 预设毫发无损
    await staleTabA.Storage.patchSettings(latest => {
        latest.WORLD_SENSE_WEATHER_CACHE = { cityName: '杭州', weatherText: '小雪' };
    });
    const afterPatchSettings = await activeTabB.DB.get('teleWindy_settings_v1');
    assert.equal(afterPatchSettings.API_PRESETS[0].name, '1223_精简主力预设');
    assert.equal(afterPatchSettings.REQUEST_BODY_PRESETS[0].name, '高推理参数');
    assert.equal(afterPatchSettings.WORLD_SENSE_WEATHER_CACHE.weatherText, '小雪');

    // 3b. 模拟极端情况：另一个彻底过期（localRev 落后）的冻结标签页 D 企图强行调 saveSettings() 和 saveContacts() 整包覆盖！
    const frozenTabD = createWindowContext(env, '2026-12-10T10:00:00+08:00', { frozenBroadcast: true });
    await frozenTabD.Storage.load();
    // 伪造 frozenTabD 持有的版本号落后于窗口 B 的新写入
    frozenTabD.Storage._keyRevs[frozenTabD.CONFIG.SETTINGS_KEY] = 0;
    frozenTabD.Storage._keyRevs[frozenTabD.CONFIG.STORAGE_KEY] = 0;
    frozenTabD.STATE.settings.API_PRESETS = [{ name: '被污染的远古预设' }];
    frozenTabD.STATE.contacts = [{ id: 'c1', name: '小真蛸', history: [{ role: 'user', content: '远古聊天' }] }];

    await frozenTabD.Storage.saveSettings();
    await frozenTabD.Storage.saveContacts();

    // 验证版本世代锁成功拦截！磁盘与新打开窗口 E 里的 12.23 预设、12.26 聊天、12.13 互动日志全部 100% 完好！
    assert.equal(frozenTabD.toasts.length >= 1, true);
    assert.equal(frozenTabD.STATE.settings.API_PRESETS[0].name, '1223_精简主力预设');
    assert.equal(frozenTabD.STATE.contacts[0].history.length, 2);

    const freshTabE = createWindowContext(env, '2026-12-27T22:00:00+08:00');
    await freshTabE.Storage.load();
    assert.equal(freshTabE.STATE.settings.API_PRESETS.length, 1);
    assert.equal(freshTabE.STATE.settings.API_PRESETS[0].name, '1223_精简主力预设');
    assert.equal(freshTabE.STATE.settings.REQUEST_BODY_PRESETS[0].name, '高推理参数');
    assert.equal(freshTabE.STATE.settings.CUSTOM_CSS, '.desktop-activity-cell { width: 18px; }');
    assert.equal(freshTabE.STATE.contacts[0].history.at(-1).content, '12.26 的最新碳基聊天记录');
    assert.equal(freshTabE.STATE.desktopActivity.days['2026-12-13'], 84);
    assert.equal(freshTabE.STATE.desktopActivity.days['2026-12-23'], 1);
});

test('仅从备份恢复设置与预设（importSettingsOnlyFromBackup）：精准找回 12.26 备份里的预设/CSS/真实热力图，且 100% 保留今天的最新聊天与角色记忆', async () => {
    const env = createSharedEnvironment();
    // 当前数据库现场：有 12.27 最新聊天记录、最新角色记忆、以及今天新聊的 18 次互动，但 settings 不幸退回到了旧版
    env.backingMap.set('teleWindy_char_data_v1', [
        { id: 'c1', name: '林深', history: [{ role: 'user', content: '12.27 今晚刚聊的新消息' }] }
    ]);
    env.backingMap.set('teleWindy_character_memories_v1', [
        { contactId: 'c1', records: [{ dateKey: '2026-12-26', summary: '昨晚的珍贵记忆' }] }
    ]);
    env.backingMap.set('teleWindy_settings_v1', {
        THEME: 'light',
        API_PRESETS: [{ name: '退回的旧预设' }],
        REQUEST_BODY_PRESETS: [],
        CUSTOM_CSS: ''
    });
    env.backingMap.set('teleWindy_desktop_activity_v1', {
        days: { '2026-12-07': 80, '2026-12-27': 18 }
    });

    const win = createWindowContext(env, '2026-12-27T22:45:00+08:00');
    await win.Storage.load();

    // 模拟从 telewindy-data9.json（12.26 16:27 解密后的云备份对象）执行「仅恢复设置与预设」
    const decryptedData9Backup = {
        backup_at: '2026-12-26T08:27:41.000Z',
        app: 'TeleWindy',
        data: {
            teleWindy_char_data_v1: JSON.stringify([
                { id: 'c1', name: '林深', history: [{ role: 'user', content: '12.26 下午的旧聊天快照（不应覆盖当前聊天）' }] }
            ]),
            teleWindy_character_memories_v1: JSON.stringify([]),
            teleWindy_settings_v1: JSON.stringify({
                THEME: 'custom',
                GIST_TOKEN: 'ENC_' + Buffer.from('ghp_secret_999').toString('base64'),
                API_PRESETS: [
                    { name: '1223_主力Claude', url: 'https://api.a.com', key: 'k1', model: 'claude' },
                    { name: '1223_备用DeepSeek', url: 'https://api.b.com', key: 'k2', model: 'deepseek' }
                ],
                REQUEST_BODY_PRESETS: [
                    { name: '1223_思考预算', body_json: '{"thinking":{"budget_tokens":4096}}' }
                ],
                CUSTOM_CSS: '.desktop-activity-cell { width: 22px; }',
                // 12.26 备份中互动日志仍嵌在 settings.DESKTOP_ACTIVITY 里
                DESKTOP_ACTIVITY: {
                    days: {
                        '2026-12-07': 80,
                        '2026-12-13': 84,
                        '2026-12-18': 66,
                        '2026-12-26': 52
                    }
                }
            })
        }
    };

    const summary = await win.Storage.importSettingsOnlyFromBackup(decryptedData9Backup);
    assert.equal(summary.apiPresetCount, 2);
    assert.equal(summary.requestBodyPresetCount, 1);

    // 重新加载验证：预设、请求体、CSS、GIST_TOKEN 与 12.13~12.26 真实热力图全部恢复，且今天 12.27 的聊天、记忆和 18 次互动毫发无损！
    const verifyWin = createWindowContext(env, '2026-12-27T22:46:00+08:00');
    await verifyWin.Storage.load();

    assert.equal(verifyWin.STATE.settings.API_PRESETS.length, 2);
    assert.equal(verifyWin.STATE.settings.API_PRESETS[0].name, '1223_主力Claude');
    assert.equal(verifyWin.STATE.settings.REQUEST_BODY_PRESETS[0].name, '1223_思考预算');
    assert.equal(verifyWin.STATE.settings.CUSTOM_CSS, '.desktop-activity-cell { width: 22px; }');
    assert.equal(verifyWin.STATE.settings.GIST_TOKEN, 'ghp_secret_999');

    assert.equal(verifyWin.STATE.desktopActivity.days['2026-12-13'], 84);
    assert.equal(verifyWin.STATE.desktopActivity.days['2026-12-18'], 66);
    assert.equal(verifyWin.STATE.desktopActivity.days['2026-12-26'], 52);
    assert.equal(verifyWin.STATE.desktopActivity.days['2026-12-27'], 18);

    assert.equal(verifyWin.STATE.contacts[0].history[0].content, '12.27 今晚刚聊的新消息');
    assert.equal(verifyWin.STATE.characterMemories[0].records[0].summary, '昨晚的珍贵记忆');

    // 导出备份时不包含内部版本锁元数据键 __teleWindy_meta_revs_v1
    const exported = await verifyWin.Storage.exportAllForBackup();
    assert.equal(Object.hasOwn(exported, verifyWin.CONFIG.STORAGE_REV_KEY), false);
});

test('桌面渲染 0 写库、跨零点自动翻页刷新与整库备份导入导出完整兼容', async () => {
    const env = createSharedEnvironment();
    const winA = createWindowContext(env, '2026-12-27T23:59:30+08:00');
    await winA.Storage.load();

    winA.API.recordDesktopInteractionCount();
    await winA.Storage._desktopActivityQueue;
    env.clearWrites();

    // 1. 渲染桌面热力图：生成 91 格，更新内存 desktopActivityRenderedDate，触发 0 次数据库写入
    winA.App.renderDesktopActivity();
    assert.equal(winA.gridEl.children.length, 91);
    assert.equal(winA.todayEl.textContent, '今天 1 次');
    assert.equal(winA.STATE.desktopActivityRenderedDate, '2026-12-27');
    assert.equal(env.getWrites().length, 0);

    // 2. 跨过 0 点（进入 2026-12-28）：分钟时钟自动翻新桌面热力图与倒数日，且依然 0 写库
    winA.STATE.desktopLastDateKey = '2026-12-27';
    winA.setNow('2026-12-28T00:00:10+08:00');
    winA.App.startDesktopClock();
    await winA.tickClock();
    assert.equal(winA.STATE.desktopLastDateKey, '2026-12-28');
    assert.equal(winA.STATE.desktopActivityRenderedDate, '2026-12-28');
    assert.equal(winA.todayEl.textContent, '今天 0 次');
    assert.equal(winA.getStats().countdownRefreshCount, 1);
    assert.equal(env.getWrites().length, 0);

    // 3. 另一窗口 B 在 12-28 新增互动后，窗口 A 前台同步立即对齐 UI
    const winB = createWindowContext(env, '2026-12-28T00:05:00+08:00');
    await winB.Storage.load();
    winB.API.recordDesktopInteractionCount();
    winB.API.recordDesktopInteractionCount();
    await winB.Storage._desktopActivityQueue;

    await winA.App.syncDesktopActivityOnForeground();
    assert.equal(winA.todayEl.textContent, '今天 2 次');

    // 4. 整库导出与导入兼容独立互动日志键，且整库恢复后会递增版本号拦住旧窗口覆盖
    const exported = await winA.Storage.exportAllForBackup();
    assert.ok(exported[winA.CONFIG.DESKTOP_ACTIVITY_KEY]);
    await winA.Storage.importFromBackup(exported);
    const reloaded = await winA.DB.get(winA.CONFIG.DESKTOP_ACTIVITY_KEY);
    assert.equal(reloaded.days['2026-12-27'], 1);
    assert.equal(reloaded.days['2026-12-28'], 2);
});

test('群聊、夕拾与后台回复恢复三处防覆盖闭环：旧页面不可覆盖新群聊/新夕拾，且拦截冲突时绝不误删 Worker 待取回回复', async () => {
    const env = createSharedEnvironment();
    env.backingMap.set('teleWindy_char_data_v1', [
        { id: 'c1', name: '林深', history: [{ role: 'user', messageId: 'u1', content: '旧窗口初始消息' }] }
    ]);
    env.backingMap.set('teleWindy_moments_v1', [
        { id: 'm1', authorId: 'user', text: '看雪', comments: [] }
    ]);
    env.backingMap.set('teleWindy_group_chat_v1', [
        { id: 'g1', name: '三人小群', memberIds: ['c1'], history: [{ role: 'user', content: '初始群消息', sentAt: 100 }] }
    ]);
    env.backingMap.set('teleWindy_xi_shi_v1', [
        { id: 'x1', contactId: 'c1', text: '第一条夕拾收藏' }
    ]);

    const staleWin = createWindowContext(env, '2026-12-20T10:00:00+08:00', { frozenBroadcast: true });
    const activeWin = createWindowContext(env, '2026-12-27T20:00:00+08:00');
    staleWin.sandbox.GroupChat = { groups: [], turns: new Map(), async load() {} };
    activeWin.sandbox.GroupChat = { groups: [], turns: new Map(), async load() {} };

    await staleWin.Storage.load();
    await activeWin.Storage.load();

    // 1. 活跃窗口更新了群聊、夕拾、单聊与心迹
    const updatedGroups = [
        { id: 'g1', name: '三人小群', memberIds: ['c1'], history: [
            { role: 'user', content: '初始群消息', sentAt: 100 },
            { role: 'assistant', content: '12.27 最新群聊回复', sentAt: 200 }
        ] }
    ];
    await activeWin.Storage.saveGroupChats(updatedGroups);
    activeWin.sandbox.GroupChat.groups = updatedGroups;

    const updatedXiShi = [
        { id: 'x1', contactId: 'c1', text: '第一条夕拾收藏' },
        { id: 'x2', contactId: 'c1', text: '12.27 新收藏的夕拾' }
    ];
    await activeWin.Storage.saveXiShi(updatedXiShi);
    activeWin.STATE.xiShiRecords = updatedXiShi;

    activeWin.STATE.contacts[0].history.push({ role: 'assistant', messageId: 'a_new', content: '12.27 活跃窗口刚聊的内容' });
    await activeWin.Storage.saveContacts();

    activeWin.STATE.moments[0].comments.push({ id: 'cm_new', senderId: 'c1', text: '12.27 活跃窗口新评论' });
    await activeWin.Storage.saveMoments();

    // 2. 冻结旧窗口企图用过期数组覆盖群聊和夕拾：均抛出 STALE_TAB_CONFLICT 并自动把最新记录拉回内存
    await assert.rejects(
        () => staleWin.Storage.saveGroupChats([{ id: 'g1', name: '三人小群', history: [] }]),
        err => err.code === 'STALE_TAB_CONFLICT'
    );
    assert.equal(staleWin.sandbox.GroupChat.groups[0].history.length, 2);

    await assert.rejects(
        () => staleWin.Storage.saveXiShi([{ id: 'x1', contactId: 'c1', text: '过期夕拾' }]),
        err => err.code === 'STALE_TAB_CONFLICT'
    );
    assert.equal(staleWin.STATE.xiShiRecords.length, 2);

    // 3. 验证 resumePendingChatJobs 冲突保护：旧窗口抢先拉到 Worker 完成的聊天/朋友圈 job 时，绝不调用 deleteChatJob 或 forgetPendingJob
    const resumeMethod = extractMethod(appSource, 'async resumePendingChatJobs()');
    const applyMomentMethod = extractMethod(appSource, 'async applyAsyncMomentJob(context, job, jobId)');
    const deletedJobIds = [];
    let pendingList = [
        { jobId: 'chat_job_1', contactId: 'c1', userMessageId: 'u1', backendUrl: 'https://w.example.com', token: 't', status: 'running' },
        { jobId: 'moment_job_1', backendUrl: 'https://w.example.com', token: 't', status: 'running', context: { scope: 'moments', momentId: 'm1', charId: 'c1' } }
    ];

    // 让 staleWin 的 contacts 和 moments 版本重新处于落后态，模拟旧页面刚被 visibilitychange 唤醒就跑 resumePendingChatJobs
    staleWin.Storage._keyRevs[staleWin.CONFIG.STORAGE_KEY] = 0;
    staleWin.Storage._keyRevs[staleWin.CONFIG.MOMENTS_KEY] = 0;

    Object.assign(staleWin.API, {
        loadPendingJobs: () => pendingList.slice(),
        asyncJobLogId: id => id,
        async getChatJob(_url, jobId) {
            if (jobId === 'chat_job_1') return { status: 'done', result: '来自 Worker 的新后台回复' };
            return { status: 'done', result: '来自 Worker 的朋友圈评论' };
        },
        updateAsyncBackendLogWithVision() {},
        rememberResumedAsyncJobResult() {},
        async deleteChatJob(_url, jobId) { deletedJobIds.push(jobId); },
        forgetPendingJob(jobId) { pendingList = pendingList.filter(j => j.jobId !== jobId); },
        isAsyncBackendRecoverablePollError: () => false
    });
    staleWin.sandbox.Pomodoro = { async consume() {} };
    staleWin.sandbox.ProactiveMessages = { makeId: p => `${p}_id`, async onAssistantMessage() {} };
    staleWin.sandbox.formatTimestamp = () => '2026-12-27 22:50';
    Object.assign(staleWin.UI, {
        refreshChatPresence() {},
        touchContactPresence() {},
        renderChatHistory() {},
        setLoading() {}
    });
    vm.runInContext(`
        Object.assign(App, {
            isAsyncBackendJobStale: () => false,
            getPendingOnlineChatJobs: () => [],
            isViewingContactChat: () => false,
            isOfflineChatOpen: () => false,
            markContactIncomingMessage() {},
            renderMomentsUI() {},
            showMomentReplyNotice() {},
            renderAsyncBackendPendingJobs() {},
            async consumeWorkerPostAgentResult() { return true; },
            ${applyMomentMethod},
            ${resumeMethod}
        });
    `, staleWin.sandbox);

    // 第一次在落后旧窗口执行：被版本锁拦截，最新聊天与朋友圈已拉回内存，且远端 Worker 任务 0 删除！
    const stillRunning = await staleWin.App.resumePendingChatJobs();
    assert.equal(stillRunning, true);
    assert.equal(deletedJobIds.length, 0);
    assert.equal(pendingList.length, 2);

    // 第二次紧接着在同一窗口执行（此时内存与版本号已对齐到最新）：安全把两条 Worker 回复追加到最新历史并正常清理任务！
    const secondRun = await staleWin.App.resumePendingChatJobs();
    assert.equal(secondRun, false);
    assert.deepEqual(deletedJobIds, ['chat_job_1', 'moment_job_1']);
    assert.equal(pendingList.length, 0);

    const finalContacts = await activeWin.DB.get('teleWindy_char_data_v1');
    assert.equal(finalContacts[0].history.some(m => m.content === '12.27 活跃窗口刚聊的内容'), true);
    assert.equal(finalContacts[0].history.some(m => m.content === '来自 Worker 的新后台回复'), true);

    const finalMoments = await activeWin.DB.get('teleWindy_moments_v1');
    assert.equal(finalMoments[0].comments.length, 2);
});

test('仅恢复聊天、记忆等交互数据：完整恢复聊天/群聊/记忆/心笺/心迹/世界书/论坛并清理旧论坛残留，100% 保留当前全局设置与预设且拦截旧标签页覆盖', async () => {
    const env = createSharedEnvironment();
    // 当前数据库里已有整理好的最新全局设置与预设、今日热力与一条多余的旧论坛吧
    env.backingMap.set('teleWindy_settings_v1', {
        API_URL: 'https://api.new-provider.example/v1/chat/completions',
        MODEL: 'claude-4-sonnet',
        WALLPAPER: 'https://img.example/current-wallpaper.png',
        API_PRESETS: [{ name: '当前最新主力预设', url: 'https://a', model: 'm1' }, { name: '当前备用预设', url: 'https://b', model: 'm2' }],
        REQUEST_BODY_PRESETS: [{ name: '当前思考参数', body: '{"thinking":true}' }]
    });
    env.backingMap.set('teleWindy_desktop_activity_v1', {
        days: { '2026-12-27': 42, '2026-12-28': 15 }
    });
    env.backingMap.set('TW_USAGE_V1:prices', { 'claude-4-sonnet': { input: 3, output: 15 } });
    env.backingMap.set('teleWindy_char_data_v1', [
        { id: 'c_temp', name: '临时测试角色', history: [{ role: 'user', content: '将被覆盖' }] }
    ]);
    env.backingMap.set('teleWindy_group_chat_v1', [
        { id: 'g_orphan', name: '备份时尚未创建的临时群', history: [] }
    ]);
    env.backingMap.set('TW_FORUM_V1:oldbar:meta', { id: 'oldbar', name: '旧残余贴吧' });
    env.backingMap.set('TW_FORUM_V1:oldbar:post:p_old', { id: 'p_old', title: '应被清理的残余帖' });

    const staleWin = createWindowContext(env, '2026-12-28T19:00:00+08:00', { frozenBroadcast: true });
    const activeWin = createWindowContext(env, '2026-12-28T20:15:00+08:00');
    await staleWin.Storage.load();
    await activeWin.Storage.load();

    // 构造一份带旧设置（不应覆盖当前设置）与完整交互数据的备份包
    const backupPayload = {
        app: 'TeleWindy',
        data: {
            teleWindy_settings_v1: JSON.stringify({
                API_URL: 'https://old-broken-settings.example',
                WALLPAPER: 'old-wallpaper.png',
                API_PRESETS: [{ name: '旧版未整理预设' }],
                DESKTOP_ACTIVITY: { days: { '2026-12-13': 84, '2026-12-27': 10 } }
            }),
            teleWindy_char_data_v1: JSON.stringify([
                { id: 'c1', name: '沈星回', history: [{ role: 'user', content: '好久不见' }, { role: 'assistant', content: '一直在等你' }] }
            ]),
            teleWindy_character_memories_v1: JSON.stringify([
                { characterId: 'c1', enabled: true, records: [{ id: 'mem1', date: '2026-12-25', summary: '一起看初雪' }] }
            ]),
            teleWindy_character_heart_notes_v1: JSON.stringify([
                { characterId: 'c1', notes: [{ id: 'hn1', content: '记得她喜欢热可可' }] }
            ]),
            teleWindy_moments_v1: JSON.stringify([
                { id: 'm1', authorId: 'c1', text: '今晚月色很好', comments: [] }
            ]),
            teleWindy_world_info_v2: JSON.stringify([
                { id: 'wb1', name: '临空市设定集', entries: [{ id: 'e1', keys: ['临空'], content: '主舞台城市' }] }
            ]),
            teleWindy_xi_shi_v1: JSON.stringify([
                { id: 'xs1', contactId: 'c1', text: '珍藏对话', images: ['data:image/png;base64,AAA'] }
            ]),
            'TW_FORUM_V1:astro:meta': JSON.stringify({ id: 'astro', name: '观星吧', order: 0, links: {} }),
            'TW_FORUM_V1:astro:post:p1': JSON.stringify({ id: 'p1', author: 'player', title: '今晚猎户座很亮', expanded: true })
        }
    };

    const summary = await activeWin.Storage.importInteractionDataOnlyFromBackup(backupPayload);
    assert.equal(summary.contactCount, 1);
    assert.equal(summary.groupCount, 0);
    assert.equal(summary.memoryCharCount, 1);
    assert.equal(summary.heartNoteCharCount, 1);
    assert.equal(summary.momentCount, 1);
    assert.equal(summary.worldBookCount, 1);
    assert.equal(summary.forumBarCount, 1);
    assert.equal(summary.xiShiCount, 1);

    // 1. 当前全局设置、预设与用量价格 100% 完好保留，未被备份里的旧设置污染
    const preservedSettings = await activeWin.DB.get('teleWindy_settings_v1');
    assert.equal(preservedSettings.WALLPAPER, 'https://img.example/current-wallpaper.png');
    assert.equal(preservedSettings.API_PRESETS.length, 2);
    assert.equal(preservedSettings.API_PRESETS[0].name, '当前最新主力预设');
    assert.equal(preservedSettings.REQUEST_BODY_PRESETS[0].name, '当前思考参数');
    assert.deepEqual(await activeWin.DB.get('TW_USAGE_V1:prices'), { 'claude-4-sonnet': { input: 3, output: 15 } });

    // 2. 聊天、记忆、心笺、朋友圈、世界书、夕拾（自动剥离原图）、论坛均精准恢复，且旧残余群聊与残余贴吧已被干净清理
    const restoredContacts = await activeWin.DB.get('teleWindy_char_data_v1');
    assert.equal(restoredContacts.length, 1);
    assert.equal(restoredContacts[0].name, '沈星回');
    assert.equal(await activeWin.DB.get('teleWindy_group_chat_v1'), undefined);
    assert.equal((await activeWin.DB.get('teleWindy_character_memories_v1'))[0].records[0].summary, '一起看初雪');
    assert.equal((await activeWin.DB.get('teleWindy_character_heart_notes_v1'))[0].notes[0].content, '记得她喜欢热可可');
    assert.equal((await activeWin.DB.get('teleWindy_moments_v1'))[0].text, '今晚月色很好');
    assert.equal((await activeWin.DB.get('teleWindy_world_info_v2'))[0].name, '临空市设定集');
    const restoredXiShi = await activeWin.DB.get('teleWindy_xi_shi_v1');
    assert.equal(restoredXiShi[0].text, '珍藏对话');
    assert.equal(Object.hasOwn(restoredXiShi[0], 'images'), false);
    assert.equal((await activeWin.DB.get('TW_FORUM_V1:astro:meta')).name, '观星吧');
    assert.equal(await activeWin.DB.get('TW_FORUM_V1:oldbar:meta'), undefined);
    assert.equal(await activeWin.DB.get('TW_FORUM_V1:oldbar:post:p_old'), undefined);

    // 3. 桌面互动日志按天 Math.max 合并：备份的 12-13 (84) 找回，当前的 12-27 (42 > 10) 与 12-28 (15) 保留
    const mergedActivity = await activeWin.DB.get('teleWindy_desktop_activity_v1');
    assert.equal(mergedActivity.days['2026-12-13'], 84);
    assert.equal(mergedActivity.days['2026-12-27'], 42);
    assert.equal(mergedActivity.days['2026-12-28'], 15);

    // 4. 冻结旧窗口尝试用过期内存回写联系人时被版本世代锁拦截，新恢复的对话毫发无伤
    staleWin.STATE.contacts = [{ id: 'c_stale', name: '过期旧角色', history: [] }];
    const conflictRes = await staleWin.Storage.saveContacts();
    assert.equal(conflictRes.conflict, true);
    assert.equal((await activeWin.DB.get('teleWindy_char_data_v1'))[0].name, '沈星回');
});

test('修复回归：patchSettings 不洗白打开弹窗旧页的版本号、不冲掉同页排队保存，支持冻结页唤醒对齐与恢复后冻结写库', async () => {
    const env = createSharedEnvironment();
    env.backingMap.set('teleWindy_settings_v1', {
        THEME: 'dark',
        WALLPAPER: 'data:image/png;base64,OLD_WP',
        API_PRESETS: [{ name: '上古预设', url: 'https://old.example', key: 'k0', model: 'm0' }]
    });

    // 1. 旧窗口 A 打开设置弹窗后滞留，新窗口 B 更新预设与壁纸
    const staleModalWin = createWindowContext(env, '2026-12-28T10:00:00+08:00', { frozenBroadcast: true });
    const activeWin = createWindowContext(env, '2026-12-28T12:00:00+08:00');
    await staleModalWin.Storage.load();
    await activeWin.Storage.load();

    // 模拟旧窗口 A 主设置弹窗处于打开状态
    staleModalWin.mainModalEl._hidden = false;

    activeWin.STATE.settings.API_PRESETS = [{ name: '最新主力预设', url: 'https://new.example', key: 'k1', model: 'm1' }];
    activeWin.STATE.settings.WALLPAPER = 'data:image/png;base64,NEW_WP';
    const saveOk = await activeWin.Storage.saveSettings();
    assert.equal(saveOk.conflict, false);

    // 1a. 旧窗口 A 在弹窗开启状态下触发后台 patchSettings（例如天气刷新或主动消息唤醒）
    const revBeforePatch = staleModalWin.Storage._keyRevs[staleModalWin.CONFIG.SETTINGS_KEY];
    await staleModalWin.Storage.patchSettings(latest => {
        latest.WORLD_SENSE_WEATHER_CACHE = { cityName: '上海', weatherText: '晴' };
    });
    // 版本号严禁被洗白推进到磁盘最新 rev！
    assert.equal(staleModalWin.Storage._keyRevs[staleModalWin.CONFIG.SETTINGS_KEY], revBeforePatch);

    // 1b. 旧窗口 A 尝试提交旧弹窗里的上古预设和壁纸 -> 必须被 _saveGuarded 拦住并返回 conflict: true！
    const saveConflict = await staleModalWin.Storage.saveSettings();
    assert.equal(saveConflict.conflict, true);
    const diskAfterConflict = await activeWin.DB.get('teleWindy_settings_v1');
    assert.equal(diskAfterConflict.API_PRESETS[0].name, '最新主力预设');
    assert.equal(diskAfterConflict.WALLPAPER, 'data:image/png;base64,NEW_WP');
    assert.equal(diskAfterConflict.WORLD_SENSE_WEATHER_CACHE.weatherText, '晴');

    // 2. 同页竞态保护：最新页先发 patchSettings，在事务完成前用户同步修改 STATE.settings 并排队 saveSettings，patchSettings 不得抹掉用户刚改的预设
    const patchPromise = activeWin.Storage.patchSettings(latest => {
        latest.WORLD_SENSE_WEATHER_CACHE = { cityName: '北京', weatherText: '多云' };
    });
    activeWin.STATE.settings.API_PRESETS.push({ name: '刚刚新增的预设', url: 'https://added.example', key: 'k2', model: 'm2' });
    const queuedSavePromise = activeWin.Storage.saveSettings();
    await Promise.all([patchPromise, queuedSavePromise]);

    const diskAfterRace = await activeWin.DB.get('teleWindy_settings_v1');
    assert.equal(diskAfterRace.API_PRESETS.length, 2);
    assert.equal(diskAfterRace.API_PRESETS[1].name, '刚刚新增的预设');
    assert.equal(diskAfterRace.WORLD_SENSE_WEATHER_CACHE.cityName, '北京');

    // 3. 冻结旧窗口切回前台 / 打开设置前调用 syncStaleKeysFromDB，立即对齐最新磁盘设置
    const frozenWin = createWindowContext(env, '2026-12-28T10:00:00+08:00', { frozenBroadcast: true });
    await frozenWin.Storage.load();
    frozenWin.Storage._keyRevs[frozenWin.CONFIG.SETTINGS_KEY] = 0;
    frozenWin.STATE.settings.API_PRESETS = [{ name: '冻结前的旧内存' }];
    const synced = await frozenWin.Storage.syncStaleKeysFromDB([frozenWin.CONFIG.SETTINGS_KEY]);
    assert.equal(synced, true);
    assert.equal(frozenWin.STATE.settings.API_PRESETS.length, 2);
    assert.equal(frozenWin.STATE.settings.API_PRESETS[1].name, '刚刚新增的预设');

    // 4. 备份恢复落盘后立即冻结当前页一切 DB 写入，阻止刷新前定时器或误点覆盖新库
    const backup = await activeWin.Storage.exportAllForBackup();
    await frozenWin.Storage.importFromBackup(backup);
    assert.equal(frozenWin.Storage._frozenForReload, true);
    frozenWin.STATE.settings.API_PRESETS = [{ name: '刷新前误点写入的污染配置' }];
    const frozenSaveRes = await frozenWin.Storage.saveSettings();
    assert.equal(frozenSaveRes.frozen, true);
    await frozenWin.DB.set('teleWindy_settings_v1', { API_PRESETS: [{ name: '裸DB写入也应被拦截' }] });
    const diskAfterFrozenWrites = await activeWin.DB.get('teleWindy_settings_v1');
    assert.equal(diskAfterFrozenWrites.API_PRESETS.length, 2);
    assert.equal(diskAfterFrozenWrites.API_PRESETS[0].name, '最新主力预设');
});

test('修复回归：Storage.load 确认 IDB 已有数据后自动清理 localStorage 上古迁移残留，且完整保留现役云同步键', async () => {
    const env = createSharedEnvironment();
    env.backingMap.set('teleWindy_settings_v1', { THEME: 'dark', WALLPAPER: 'data:image/png;base64,CURRENT' });
    env.backingMap.set('teleWindy_char_data_v1', [{ id: 'c1', name: '小真蛸', history: [] }]);
    env.backingMap.set('teleWindy_world_info_v2', [{ id: 'b1', name: '默认世界书', entries: [] }]);

    const lsMap = new Map([
        ['teleWindy_settings_v1', '{"WALLPAPER":"ancient-ls.jpg"}'],
        ['fs_wallpaper', 'ancient-fs-wallpaper.jpg'],
        ['fs_user_avatar', 'ancient-avatar.jpg'],
        ['teleWindy_char_data_v1', '[{"id":"old"}]'],
        ['teleWindy_world_info_v2', '[]'],
        ['teleWindy_world_info_v1', '[]'],
        ['SYNC_MODE', 'custom'],
        ['SYNC_CUSTOM_URL', 'https://sync.example.com/api/data'],
        ['telewindy-gist-id', 'gist_keep_me']
    ]);
    const mockLs = {
        getItem: k => lsMap.has(k) ? lsMap.get(k) : null,
        setItem: (k, v) => lsMap.set(k, String(v)),
        removeItem: k => lsMap.delete(k)
    };

    const win = createWindowContext(env, '2026-12-29T20:00:00+08:00', { localStorage: mockLs });
    await win.Storage.load();

    // 上古迁移键全部清理完毕
    assert.equal(lsMap.has('teleWindy_settings_v1'), false);
    assert.equal(lsMap.has('fs_wallpaper'), false);
    assert.equal(lsMap.has('fs_user_avatar'), false);
    assert.equal(lsMap.has('teleWindy_char_data_v1'), false);
    assert.equal(lsMap.has('teleWindy_world_info_v2'), false);
    assert.equal(lsMap.has('teleWindy_world_info_v1'), false);
    // 现役设备同步键完好保留
    assert.equal(lsMap.get('SYNC_MODE'), 'custom');
    assert.equal(lsMap.get('SYNC_CUSTOM_URL'), 'https://sync.example.com/api/data');
    assert.equal(lsMap.get('telewindy-gist-id'), 'gist_keep_me');
});
