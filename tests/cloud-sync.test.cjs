// ★ 云同步与本地文件恢复回归测试：验证加密压缩云备份本地导入、.gz 解压、Gist 多分片拼合及上传/拉取实时进度与桌面卡片联动。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const zlib = require('node:zlib');
const { webcrypto } = require('node:crypto');

function createHarness() {
    const elements = new Map();
    const ls = new Map();
    const dbData = new Map();
    const desktopHistory = [];
    const modalStatusHistory = [];
    const modalProgressHistory = [];

    class MockElement {
        constructor(id = '') {
            this.id = id;
            this.value = '';
            this.type = 'text';
            this.checked = false;
            this.style = {};
            this.events = new Map();
            const classes = new Set(id === 'gist-progress' || id.includes('modal') ? ['hidden'] : []);
            this._text = id === 'gist-status' ? '准备就绪' : '';
            this.className = '';
            this.classList = {
                add: (...names) => names.forEach(n => classes.add(n)),
                remove: (...names) => names.forEach(n => classes.delete(n)),
                toggle: (name, force) => {
                    const shouldAdd = force === undefined ? !classes.has(name) : Boolean(force);
                    if (shouldAdd) classes.add(name);
                    else classes.delete(name);
                },
                contains: (name) => classes.has(name),
                [Symbol.iterator]: () => classes[Symbol.iterator]()
            };
        }
        get textContent() { return this._text; }
        set textContent(val) {
            this._text = String(val ?? '');
            if (this.id === 'gist-status') modalStatusHistory.push(this._text);
            if (this.id === 'gist-progress') modalProgressHistory.push({ text: this._text, hidden: this.classList.contains('hidden') });
        }
        addEventListener(type, fn) {
            if (!this.events.has(type)) this.events.set(type, new Set());
            this.events.get(type).add(fn);
        }
        removeEventListener(type, fn) {
            this.events.get(type)?.delete(fn);
        }
        dispatch(type, event = {}) {
            for (const fn of Array.from(this.events.get(type) || [])) {
                fn({ target: this, currentTarget: this, ...event });
            }
        }
        focus() {}
        querySelectorAll() { return []; }
    }

    const getEl = (id) => {
        if (!elements.has(id)) elements.set(id, new MockElement(id));
        return elements.get(id);
    };

    [
        'sync-provider', 'custom-url', 'gist-id-input', 'gist-token',
        'gist-status', 'gist-progress', 'group-custom-url', 'group-gist-id',
        'group-gist-tutorial', 'auth-label', 'sync-forget-passphrase',
        'sync-passphrase-modal', 'sync-passphrase-title', 'sync-passphrase-desc',
        'sync-passphrase-input', 'sync-passphrase-confirm-wrap', 'sync-passphrase-confirm',
        'sync-passphrase-remember', 'sync-passphrase-error', 'sync-passphrase-forget',
        'sync-passphrase-cancel', 'sync-passphrase-confirm-btn', 'desktop-sync-text'
    ].forEach(getEl);

    getEl('sync-provider').value = 'custom';
    getEl('custom-url').value = 'https://vps.example.com/api/backup';
    getEl('gist-token').value = 'secret-123';

    let nextPassphraseAction = { type: 'confirm', value: 'my-master-pass' };
    let customFetchImpl = async () => { throw new Error('unexpected fetch'); };
    let customXhrHandler = null;

    class MockXMLHttpRequest {
        constructor() {
            this.headers = {};
            this.upload = {};
            this.status = 0;
            this.statusText = '';
            this.responseText = '';
        }
        open(method, url) {
            this.method = method;
            this.url = url;
        }
        setRequestHeader(k, v) {
            this.headers[k] = v;
        }
        send(body) {
            if (customXhrHandler) {
                customXhrHandler(this, body);
            } else {
                this.status = 200;
                this.responseText = '{"ok":true}';
                this.onload?.();
            }
        }
    }

    let fakeNow = 1766800000000;
    const MockDate = class extends Date {
        constructor(...args) {
            super(...(args.length ? args : [fakeNow]));
        }
        static now() { return fakeNow; }
    };

    const context = {
        console,
        Date: MockDate,
        Blob,
        Response,
        TextEncoder,
        TextDecoder,
        Uint8Array,
        ArrayBuffer,
        CompressionStream,
        DecompressionStream,
        XMLHttpRequest: MockXMLHttpRequest,
        atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
        setTimeout: (fn) => { fn(); return 1; },
        clearTimeout: () => {},
        confirm: () => true,
        location: { reload() { context._reloaded = true; } },
        crypto: webcrypto,
        localStorage: {
            getItem: (k) => ls.has(k) ? ls.get(k) : null,
            setItem: (k, v) => ls.set(k, String(v)),
            removeItem: (k) => ls.delete(k)
        },
        document: {
            getElementById: (id) => getEl(id),
            addEventListener: () => {},
            removeEventListener: () => {}
        },
        fetch: (...args) => customFetchImpl(...args),
        STATE: { settings: {} },
        App: {
            renderDesktopCloudSyncStatus() {
                const textEl = getEl('desktop-sync-text');
                const sourceEl = getEl('gist-status');
                const overrideText = (context.window?.CloudSync && typeof context.window.CloudSync.desktopStatusOverride === 'string')
                    ? context.window.CloudSync.desktopStatusOverride.trim()
                    : '';
                const text = overrideText || (sourceEl.textContent || '').trim();
                const isReadyText = !overrideText && text === '准备就绪';
                textEl.textContent = isReadyText ? 'SYNC - 云端同步' : (text || 'SYNC - 云端同步');
                desktopHistory.push(textEl.textContent);
            }
        }
    };
    context.window = context;
    context.globalThis = context;

    vm.createContext(context);
    vm.runInContext(fs.readFileSync('js/config.js', 'utf8'), context);
    const CONFIG = vm.runInContext('CONFIG', context);
    context.CONFIG = CONFIG;

    // 注入与 Storage 真实备份键值结构一致的导出/导入桩，专注验证 CloudSync 加密压缩与分片链路。
    const sampleRawBackup = {
        [CONFIG.STORAGE_KEY]: JSON.stringify([
            { id: 'c1', name: '小真蛸', avatar: '😊', prompt: '你好呀'.repeat(300), history: [{ role: 'assistant', content: '欢迎回来' }] }
        ]),
        [CONFIG.SETTINGS_KEY]: JSON.stringify({ THEME: 'light', GIST_TOKEN: 'ENC_' + Buffer.from('ghp_abc123').toString('base64') }),
        [CONFIG.WORLD_INFO_KEY]: JSON.stringify([{ id: 'b1', name: '默认世界书', entries: [] }])
    };

    context.Storage = {
        async exportAllForBackup() {
            return JSON.parse(JSON.stringify(sampleRawBackup));
        },
        async importFromBackup(data) {
            dbData.clear();
            for (const [k, v] of Object.entries(data)) {
                dbData.set(k, typeof v === 'string' ? JSON.parse(v) : v);
            }
        }
    };

    vm.runInContext(fs.readFileSync('js/cloud-sync.js', 'utf8'), context);
    const CloudSync = context.window.CloudSync;
    // init() 默认按 localStorage 初始化为 gist；测试默认切到 custom 私有云模式。
    getEl('sync-provider').value = 'custom';
    CloudSync.toggleMode();

    // 拦截主密码弹窗打开动作，用预设行为驱动确认或取消，覆盖真实 _openPassphraseModal 交互。
    const origOpenModal = CloudSync._openPassphraseModal.bind(CloudSync);
    CloudSync._openPassphraseModal = (actionText, confirmTwice) => {
        const promise = origOpenModal(actionText, confirmTwice);
        if (nextPassphraseAction.type === 'cancel') {
            getEl('sync-passphrase-cancel').dispatch('click');
        } else {
            getEl('sync-passphrase-input').value = nextPassphraseAction.value;
            if (confirmTwice) getEl('sync-passphrase-confirm').value = nextPassphraseAction.value;
            getEl('sync-passphrase-confirm-btn').dispatch('click');
        }
        return promise;
    };

    return {
        context,
        CloudSync,
        getEl,
        dbData,
        sampleRawBackup,
        desktopHistory,
        modalStatusHistory,
        modalProgressHistory,
        setPassphrase(value) { nextPassphraseAction = { type: 'confirm', value }; },
        setCancelPassphrase() { nextPassphraseAction = { type: 'cancel' }; },
        setFetch(fn) { customFetchImpl = fn; },
        setXhr(fn) { customXhrHandler = fn; },
        advanceTime(ms) { fakeNow += ms; }
    };
}

function makeFile(name, contentBytesOrText) {
    const bytes = typeof contentBytesOrText === 'string'
        ? new TextEncoder().encode(contentBytesOrText)
        : new Uint8Array(contentBytesOrText);
    return {
        name,
        size: bytes.byteLength,
        async arrayBuffer() {
            return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        }
    };
}

test('本地文件恢复：兼容明文 JSON、云端加密+Gzip 备份、原始 .gz 文件及取消/错误密码保护', async () => {
    const h = createHarness();
    h.setPassphrase('correct-horse-battery');

    // 1. 生成真实的云端加密 + Gzip 压缩备份 payload
    const encryptedPayload = await h.CloudSync._preparePayload();
    assert.equal(encryptedPayload.encrypted, true);
    assert.equal(encryptedPayload.crypto.compression, 'gzip');
    const encryptedJsonText = JSON.stringify(encryptedPayload);

    // 2. 用正确密码从单个云端加密备份文件解包
    const resolvedEncrypted = await h.CloudSync.resolveLocalBackupFiles([
        makeFile('vps-cloud-backup.json', encryptedJsonText)
    ]);
    assert.equal(resolvedEncrypted.encrypted, true);
    assert.ok(resolvedEncrypted.data[h.context.CONFIG.STORAGE_KEY]);

    // 3. 兼容直接从 VPS 磁盘拷出的 .json.gz（外层再套一层 gzip 二进制头 0x1f 0x8b）
    const outerGzBytes = zlib.gzipSync(Buffer.from(encryptedJsonText, 'utf8'));
    const resolvedGz = await h.CloudSync.resolveLocalBackupFiles([
        makeFile('vps-cloud-backup.json.gz', outerGzBytes)
    ]);
    assert.deepEqual(
        JSON.parse(JSON.stringify(resolvedGz.data)),
        JSON.parse(JSON.stringify(resolvedEncrypted.data))
    );

    // 4. 兼容本地“导出配置”生成的普通明文 JSON（不触发密码校验，即使当前密码设为错误也照常导入）
    h.setPassphrase('wrong-passphrase');
    const resolvedPlain = await h.CloudSync.resolveLocalBackupFiles([
        makeFile('TeleWindy-Backup.json', JSON.stringify(h.sampleRawBackup))
    ]);
    assert.equal(resolvedPlain.encrypted, false);
    assert.deepEqual(JSON.parse(JSON.stringify(resolvedPlain.data)), h.sampleRawBackup);

    // 5. 错误的同步主密码必须拒绝解密并报错
    await assert.rejects(
        () => h.CloudSync.resolveLocalBackupFiles([makeFile('vps-cloud-backup.json', encryptedJsonText)]),
        /同步主密码错误/
    );

    // 6. 用户在主密码弹窗点击取消时携带 isUserCancelled 标记
    h.setCancelPassphrase();
    await assert.rejects(
        () => h.CloudSync.resolveLocalBackupFiles([makeFile('vps-cloud-backup.json', encryptedJsonText)]),
        (err) => err.isUserCancelled === true
    );
});

test('本地文件恢复：支持 GitHub Gist 大备份多分片全选自动拼合，并对漏选分片给出清晰提示', async () => {
    const h = createHarness();
    h.setPassphrase('gist-chunk-pass');

    // 把分片阈值临时调小到 300 字节，模拟超过 4MB 的 Gist 多分片备份结构
    h.CloudSync.gistChunkSize = 300;
    const encryptedPayload = await h.CloudSync._preparePayload();
    const contentText = JSON.stringify(encryptedPayload);
    const built = h.CloudSync._buildGistBackupFiles(contentText, {});
    assert.equal(built.chunked, true);
    assert.ok(built.chunkCount >= 3);

    const allFiles = Object.entries(built.files).map(([name, meta]) => makeFile(name, meta.content));

    // 1. 只选单个 part 文件或只选 manifest 时给出明确操作指引
    const onlyPart = allFiles.find(f => f.name.startsWith('telewindy-backup-part-'));
    await assert.rejects(
        () => h.CloudSync.resolveLocalBackupFiles([onlyPart]),
        /Gist 分片备份的一部分/
    );

    const onlyManifest = allFiles.find(f => f.name === 'telewindy-backup-manifest.json');
    await assert.rejects(
        () => h.CloudSync.resolveLocalBackupFiles([onlyManifest]),
        /Gist 分片备份的清单文件/
    );

    // 2. 漏选某一个 part 分片时精准指出缺失文件名
    const missingOne = allFiles.filter(f => f.name !== 'telewindy-backup-part-002.txt');
    await assert.rejects(
        () => h.CloudSync.resolveLocalBackupFiles(missingOne),
        /缺少分片文件：telewindy-backup-part-002\.txt/
    );

    // 3. 全选 manifest + 全部 part 文件（顺序打乱也能按 manifest 正确拼合）
    const shuffled = [...allFiles].reverse();
    const resolved = await h.CloudSync.resolveLocalBackupFiles(shuffled);
    assert.equal(resolved.chunked, true);
    assert.equal(resolved.encrypted, true);
    assert.ok(resolved.data[h.context.CONFIG.STORAGE_KEY]);
});

test('上传与拉取实时进度：设置页两行/单行切换与桌面卡片紧凑进度联动', async () => {
    const h = createHarness();
    h.setPassphrase('progress-pass');

    // 1. 测试私有云上传：MainModal 第一行保留体积详情，第二行显示进度，Desktop 显示单行“正在上传: ...”
    const progressSnapshotsDuringUpload = [];
    h.setXhr((xhr, body) => {
        const total = Buffer.byteLength(body, 'utf8');
        const half = Math.floor(total / 2);
        h.advanceTime(500);
        xhr.upload.onprogress?.({ loaded: half, total, lengthComputable: true });
        progressSnapshotsDuringUpload.push({
            modalLine1: h.getEl('gist-status').textContent,
            modalLine2: h.getEl('gist-progress').textContent,
            modalLine2Hidden: h.getEl('gist-progress').classList.contains('hidden'),
            desktopLine: h.getEl('desktop-sync-text').textContent
        });
        xhr.upload.onload?.();
        xhr.status = 200;
        xhr.responseText = '{"ok":true}';
        xhr.onload?.();
    });

    await h.CloudSync.updateBackup();

    assert.equal(progressSnapshotsDuringUpload.length, 1);
    assert.match(progressSnapshotsDuringUpload[0].modalLine1, /正在上传到私有云\.\.\. 备份体积/);
    assert.equal(progressSnapshotsDuringUpload[0].modalLine2Hidden, false);
    assert.match(progressSnapshotsDuringUpload[0].modalLine2, /\/ .+, .+B\/s/);
    assert.match(progressSnapshotsDuringUpload[0].desktopLine, /^正在上传: .+ \/ .+, .+B\/s$/);

    // 上传结束后第二行自动收起，桌面与设置页同步回到完成状态
    assert.equal(h.getEl('gist-progress').classList.contains('hidden'), true);
    assert.match(h.getEl('gist-status').textContent, /^私有云同步成功！/);
    assert.equal(h.getEl('desktop-sync-text').textContent, h.getEl('gist-status').textContent);

    // 2. 测试私有云流式拉取：紧凑单行“正在拉取: X / Y, Z KB/s”，第二行始终隐藏
    const encryptedPayload = await h.CloudSync._preparePayload();
    const payloadBytes = new TextEncoder().encode(JSON.stringify(encryptedPayload));
    const mid = Math.floor(payloadBytes.byteLength / 2);
    const pullSnapshots = [];

    h.setFetch(async () => {
        let step = 0;
        return {
            ok: true,
            status: 200,
            headers: {
                get: (k) => k.toLowerCase() === 'content-length' ? String(payloadBytes.byteLength) : null
            },
            body: {
                getReader() {
                    return {
                        async read() {
                            step++;
                            if (step === 1) {
                                h.advanceTime(500);
                                return { done: false, value: payloadBytes.slice(0, mid) };
                            }
                            if (step === 2) {
                                pullSnapshots.push({
                                    modalLine1: h.getEl('gist-status').textContent,
                                    modalLine2Hidden: h.getEl('gist-progress').classList.contains('hidden'),
                                    desktopLine: h.getEl('desktop-sync-text').textContent
                                });
                                return { done: false, value: payloadBytes.slice(mid) };
                            }
                            return { done: true };
                        }
                    };
                }
            }
        };
    });

    await h.CloudSync.restoreBackup();

    assert.equal(pullSnapshots.length, 1);
    assert.match(pullSnapshots[0].modalLine1, /^正在拉取: .+ \/ .+, .+B\/s$/);
    assert.equal(pullSnapshots[0].modalLine2Hidden, true);
    assert.equal(pullSnapshots[0].desktopLine, pullSnapshots[0].modalLine1);
    assert.match(h.getEl('gist-status').textContent, /^恢复成功！/);
    assert.ok(h.dbData.has(h.context.CONFIG.STORAGE_KEY));
});

test('云同步防呆加固：GET 禁用 HTTP 缓存、拉取持久化地址与 Gist ID、同名 Gist 选最新、拉取更旧备份弹二次确认', async () => {
    const h = createHarness();
    h.setPassphrase('guard-pass');

    // 1. Gist 自动查找存在多个同名备份时：必须加 cache: no-store，按 updated_at 选最新并提示数量
    h.getEl('sync-provider').value = 'gist';
    h.CloudSync.toggleMode();
    const fetchCalls = [];
    h.setFetch(async (url, opts = {}) => {
        fetchCalls.push({ url, cache: opts.cache });
        return {
            ok: true,
            status: 200,
            async json() {
                return [
                    { id: 'old_gist_1111', description: 'TeleWindy Backup', updated_at: '2026-10-01T00:00:00Z' },
                    { id: 'new_gist_9999', description: 'TeleWindy Backup', updated_at: '2026-12-29T10:00:00Z' }
                ];
            }
        };
    });
    await h.CloudSync.findBackup();
    assert.equal(fetchCalls[0].cache, 'no-store');
    assert.equal(h.getEl('gist-id-input').value, 'new_gist_9999');
    assert.equal(h.context.localStorage.getItem(h.context.CONFIG.GIST_ID_KEY), 'new_gist_9999');
    assert.match(h.getEl('gist-status').textContent, /发现 2 个同名备份/);

    // 2. 手动修改 Gist ID / 私有云地址与拉取持久化
    h.CloudSync.updateGistId('  manual_gist_2026  ');
    assert.equal(h.context.localStorage.getItem(h.context.CONFIG.GIST_ID_KEY), 'manual_gist_2026');
    h.CloudSync.updateCustomUrl('  https://new-sync.example.com/api  ');
    assert.equal(h.context.localStorage.getItem('SYNC_CUSTOM_URL'), 'https://new-sync.example.com/api');

    // 3. 私有云拉取：携带 cache: no-store，且云端 backup_at 早于本机 TW_LAST_CLOUD_BACKUP_AT 时触发旧备份确认并允许取消
    h.getEl('sync-provider').value = 'custom';
    h.CloudSync.toggleMode();
    h.getEl('custom-url').value = 'https://fresh-vps.example.com/backup';
    const olderPayload = await h.CloudSync._preparePayload();
    olderPayload.backup_at = '2026-11-01T00:00:00.000Z';
    h.context.localStorage.setItem(h.CloudSync.lastBackupAtKey, '2026-12-29T12:00:00.000Z');

    const confirmMessages = [];
    let confirmStep = 0;
    h.context.confirm = (msg) => {
        confirmMessages.push(msg);
        confirmStep++;
        // 第一次“确认覆盖吗？”同意，第二次“检测到云端备份较旧”点取消
        return confirmStep === 1;
    };

    const customFetchCalls = [];
    h.setFetch(async (url, opts = {}) => {
        customFetchCalls.push({ url, cache: opts.cache });
        return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            async text() { return JSON.stringify(olderPayload); }
        };
    });

    await h.CloudSync.restoreBackup();
    assert.equal(customFetchCalls[0].cache, 'no-store');
    assert.equal(h.context.localStorage.getItem('SYNC_CUSTOM_URL'), 'https://fresh-vps.example.com/backup');
    assert.equal(confirmMessages.length, 2);
    assert.match(confirmMessages[1], /检测到云端备份较旧/);
    assert.equal(h.getEl('gist-status').textContent, '已取消恢复较旧的云端备份');
    assert.equal(h.dbData.size, 0);
});
