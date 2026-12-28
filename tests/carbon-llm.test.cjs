const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rootDir = path.resolve(__dirname, '..');
const scriptSource = fs.readFileSync(path.join(rootDir, 'script.js'), 'utf8');
const chatImagesSource = fs.readFileSync(path.join(rootDir, 'js', 'chat-images.js'), 'utf8');
const chatBubblesSource = fs.readFileSync(path.join(rootDir, 'js', 'chat-bubbles.js'), 'utf8');
const historyVisibilitySource = fs.readFileSync(path.join(rootDir, 'js', 'history-visibility.js'), 'utf8');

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

function createHarness(overrides = {}) {
    const apiChatCalls = [];
    const visionCalls = [];
    const workerVisionJobs = [];
    const deletedJobs = [];
    const appendedGroups = [];
    const appendedErrorBubbles = [];
    const toastCalls = [];
    const recordedVisionJobs = [];
    const storageMap = new Map();
    let saveCount = 0;
    let interactionCount = 0;
    let syncBarCount = 0;
    let resumeScheduleCalls = 0;
    let offlineOpenDOM = false;

    const fakeInput = { value: '', style: { height: '' }, placeholder: '说点什么...', blur() {} };
    const fakePreview = { style: { display: 'none' }, replaceChildren() {} };
    const fakeRerollBtn = { style: { opacity: '1' }, disabled: false, title: '重新生成' };
    const fakeOfflineView = { style: { display: 'none' } };
    const fakeAppContainer = {
        _classes: new Set(),
        classList: {
            add(c) { fakeAppContainer._classes.add(c); if (c === 'in-offline-mode') offlineOpenDOM = true; },
            remove(c) { fakeAppContainer._classes.delete(c); if (c === 'in-offline-mode') offlineOpenDOM = false; },
            contains(c) { return fakeAppContainer._classes.has(c); }
        }
    };

    const contact = {
        id: 'c1',
        name: '林深',
        avatar: './assets/images/char.jpg',
        linkedPresetName: '__carbon_llm__',
        history: [],
        ...overrides.contact
    };

    const localStorage = {
        getItem(k) { return storageMap.has(k) ? storageMap.get(k) : null; },
        setItem(k, v) { storageMap.set(k, String(v)); },
        removeItem(k) { storageMap.delete(k); }
    };

    const sandbox = {
        console,
        Date,
        Math,
        Set,
        Map,
        Array,
        Object,
        String,
        Number,
        Boolean,
        JSON,
        Promise,
        AbortController,
        localStorage,
        getComputedStyle(el) { return { display: el?.style?.display || 'block' }; },
        window: { innerWidth: 1200 },
        document: {
            createElement(tag) {
                return {
                    tagName: tag.toUpperCase(),
                    className: '',
                    dataset: {},
                    children: [],
                    appendChild(node) { this.children.push(node); return node; }
                };
            },
            getElementById(id) {
                if (id === 'app-container') return fakeAppContainer;
                return null;
            }
        },
        CONFIG: {
            CHAT_PAGE_SIZE: 15,
            DEFAULT: {
                CONTEXT_LIMIT: 5,
                HISTORY_WINDOW_STRATEGY: 'cache_friendly',
                HISTORY_WINDOW_MAX_CONTEXT: 25,
                DYNAMIC_CONTEXT_INSERT_MODE: 'auto',
                ASYNC_BACKEND_KEY_MODE: 'client_key',
                ASYNC_BACKEND_TTL_HOURS: 24
            }
        },
        STATE: {
            currentContactId: contact.id,
            contacts: [contact],
            chatMode: 'normal',
            visibleMsgCount: 15,
            pendingImage: null,
            imageReadToken: null,
            carbonSpeakerByContact: {},
            settings: {
                API_URL: 'https://api.example.com/v1/chat/completions',
                API_TYPE: 'openai',
                API_KEY: 'mock-global-key',
                MODEL: 'gpt-global',
                IMAGE_API_MODE: 'separate',
                VISION_URL: 'https://vision.example.com/v1/chat/completions',
                VISION_KEY: 'mock-vision-key',
                VISION_MODEL: 'vision-model',
                VISION_PROMPT: '描述这张图片',
                API_PRESETS: [
                    { name: '硅基预设', model: 'claude-test', url: 'https://p.example.com', key: 'mock-preset-key' }
                ],
                ...overrides.settings
            }
        },
        Toast: { show(msg, opts) { toastCalls.push({ msg, opts }); } },
        OfflineChat: {
            ensureFields(c) { if (!Array.isArray(c.offlineHistory)) c.offlineHistory = []; },
            isOffline(c) { return c?.chatMode === 'offline'; },
            armBridge() {},
            armRecap() {}
        },
        UsageStats: {
            recordVisionOnlyJob(job) { recordedVisionJobs.push(job); }
        },
        ProactiveMessages: {
            _seq: 0,
            makeId(prefix) { return `${prefix}_msg_${++this._seq}`; }
        },
        Storage: {
            async saveContacts() { saveCount++; }
        },
        UI: {
            els: {
                input: fakeInput,
                offlineInput: { value: '', style: {} },
                viewOfflineChat: fakeOfflineView,
                previewContainer: fakePreview,
                rerollBtn: fakeRerollBtn
            },
            getUserAvatar() { return './assets/images/user.jpg'; },
            touchContactPresence() {},
            createSingleBubble(html, sender, avatar, ts, idx, animate, partIdx, imgSrc) {
                return { html, sender, avatar, ts, idx, partIdx, imgSrc };
            },
            appendMessageBubble(text, sender) { appendedErrorBubbles.push({ text, sender }); },
            appendChatMessageGroup(group, ts) { appendedGroups.push({ group, ts }); },
            scrollToBottom() {},
            renderChatHistory() {},
            renderOfflineChatHistory() {},
            clearTransientOfflineErrors() {},
            autoGrowComposer() {},
            setLoading() {},
            renderContacts() {},
            syncCarbonSpeakerBar() { syncBarCount++; }
        },
        formatTimestamp() { return '2026-12-21 20:10'; },
        normalizeChatQuoteBreaks(text) { return text; },
        splitMessageIntoBubbleParts(text) {
            return String(text || '').trim() ? String(text).split(/\n\n+/).filter(Boolean) : [];
        },
        parseCustomMarkdown(text) { return text; },
        __onResumeScheduled() { resumeScheduleCalls++; },
        __onRecordInteraction() { interactionCount++; },
        __onChatCall(...args) { apiChatCalls.push(args); return 'should-not-happen'; },
        __onVisionCall(images, settings) {
            visionCalls.push({ images, settings });
            return overrides.visionResult || '一只晒太阳的橘猫';
        },
        __onCreateVisionOnlyJob(images, settings, backendSettings) {
            workerVisionJobs.push({ images, settings, backendSettings });
            if (overrides.workerVisionError) throw overrides.workerVisionError;
            return {
                jobId: `vision_job_${workerVisionJobs.length}`,
                backendUrl: backendSettings.ASYNC_BACKEND_URL,
                token: backendSettings.ASYNC_BACKEND_TOKEN
            };
        },
        __onPollJob(backendUrl, jobId) {
            if (overrides.pollJobResult) return overrides.pollJobResult(jobId);
            return {
                status: 'done',
                result: '',
                image_description: '桌上一杯冰美式',
                vision_usage: { site: 'https://vision.example.com', model: 'vision-pro', usage: { prompt_tokens: 10, completion_tokens: 5 } }
            };
        },
        __onDeleteJob(backendUrl, jobId) { deletedJobs.push(jobId); }
    };

    vm.createContext(sandbox);
    vm.runInContext(chatImagesSource, sandbox);
    vm.runInContext(chatBubblesSource, sandbox);
    vm.runInContext(historyVisibilitySource, sandbox);

    // ★ 提取 script.js 中真实的 API.rememberPendingJob / loadPendingJobs 等方法，拒绝用假签名 Mock 掩盖真实契约。
    const apiMethods = [
        extractMethod(scriptSource, 'shouldUseAsyncBackend(settings)'),
        extractMethod(scriptSource, 'asyncJobLogId(jobId)'),
        extractMethod(scriptSource, 'loadPendingJobs()'),
        extractMethod(scriptSource, 'savePendingJobs(jobs)'),
        extractMethod(scriptSource, 'rememberPendingJob(jobId, settings)'),
        extractMethod(scriptSource, 'forgetPendingJob(jobId)'),
        extractMethod(scriptSource, 'markPendingJobFailed(jobId, error)')
    ].join(',\n');

    const appMethods = [
        extractMethod(scriptSource, 'isCarbonLlmPreset(presetValue)'),
        extractMethod(scriptSource, 'isCarbonLlmContact(contact)'),
        extractMethod(scriptSource, 'getCarbonSpeakerRole(contactId)'),
        extractMethod(scriptSource, 'setCarbonSpeakerRole(contactId, role)'),
        extractMethod(scriptSource, 'async describeCarbonImagesInBackground(contact, targetMsg, images)'),
        extractMethod(scriptSource, 'async handleCarbonSend(contact)'),
        extractMethod(scriptSource, 'buildChatVisionSettings(signal)'),
        extractMethod(scriptSource, 'buildChatRequestSettings(contact)'),
        extractMethod(scriptSource, 'getCharPresetOptions(selectedValue = \'\')'),
        extractMethod(scriptSource, 'openOfflineChat(contact)'),
        extractMethod(scriptSource, 'hideOfflineChat()'),
        extractMethod(scriptSource, 'isOfflineChatOpen(contactId = STATE.currentContactId)'),
        extractMethod(scriptSource, 'applyChatModeChange(contact, mode)'),
        extractMethod(scriptSource, 'async resumePendingChatJobs()'),
        extractMethod(scriptSource, 'async markAsyncBackendJobStale(pending)'),
        extractMethod(scriptSource, 'async handleSend(isReroll = false)')
    ].join(',\n');

    const updateRerollMethod = extractMethod(scriptSource, 'updateRerollState(contact, isLoading =');
    vm.runInContext(`
        const API = {
            pendingJobStorageKey() { return 'telewindy_pending_jobs_test'; },
            isAsyncBackendRecoverablePollError() { return false; },
            recordDesktopInteractionCount() { globalThis.__onRecordInteraction(); },
            async chat(...args) { return globalThis.__onChatCall(...args); },
            async analyzeImage(images, settings) { return globalThis.__onVisionCall(images, settings); },
            async createVisionOnlyJob(images, settings, backendSettings) { return globalThis.__onCreateVisionOnlyJob(images, settings, backendSettings); },
            async getChatJob(backendUrl, jobId) { return globalThis.__onPollJob(backendUrl, jobId); },
            async deleteChatJob(backendUrl, jobId) { return globalThis.__onDeleteJob(backendUrl, jobId); },
            ${apiMethods}
        };
        const App = {
            CARBON_LLM_PRESET_VALUE: '__carbon_llm__',
            isViewingContactChat(id) { return STATE.currentContactId === id; },
            isAsyncBackendJobStale() { return false; },
            exitOfflineSelectMode() {},
            enterChat() {},
            renderAsyncBackendPendingJobs() {},
            scheduleAsyncBackendResumeCheck() { globalThis.__onResumeScheduled(); },
            ${appMethods}
        };
        UI.updateRerollState = ({ ${updateRerollMethod} }).updateRerollState;
        this.API = API;
        this.App = App;
        this.HistoryVisibility = HistoryVisibility;
    `, sandbox);

    return {
        sandbox,
        API: sandbox.API,
        App: sandbox.App,
        UI: sandbox.UI,
        STATE: sandbox.STATE,
        HistoryVisibility: sandbox.HistoryVisibility,
        contact,
        apiChatCalls,
        visionCalls,
        workerVisionJobs,
        deletedJobs,
        appendedGroups,
        appendedErrorBubbles,
        toastCalls,
        recordedVisionJobs,
        getSaveCount: () => saveCount,
        getInteractionCount: () => interactionCount,
        getSyncBarCount: () => syncBarCount,
        getResumeScheduleCalls: () => resumeScheduleCalls,
        isOfflineOpen: () => offlineOpenDOM
    };
}

test('碳基大模型下拉项包含两行副标题，保留已删除旧预设绑定，且切到线下见面时立即 Toast 提示而不逐句刷屏', () => {
    const { App, contact, toastCalls } = createHarness();
    const options = App.getCharPresetOptions('已删掉的旧预设');
    assert.equal(options[0].value, '');
    assert.deepEqual({ ...options[1] }, {
        value: '__carbon_llm__',
        main: '碳基大模型',
        sub: '“我替心中的ta发声”'
    });
    assert.equal(options[2].value, '硅基预设');
    assert.deepEqual({ ...options[3] }, {
        value: '已删掉的旧预设',
        main: '已删掉的旧预设',
        sub: '（预设已删除，请重新选择）'
    });

    // 从线上切到线下模式保存时：当场立即弹出双行 + triangle-exclamation-point 图标的 Toast！
    App.applyChatModeChange(contact, 'offline');
    assert.equal(contact.chatMode, 'offline');
    assert.equal(toastCalls.length, 1);
    assert.equal(toastCalls[0].msg, '碳基大模型仅在线上单聊生效\n线下见面将使用全局默认模型');
    assert.equal(toastCalls[0].opts?.icon, 'triangle-exclamation-point');

    // 已经在线下见面页内发消息组装配置时：回退全局模型但不再重复刷同一条 Toast
    const req = App.buildChatRequestSettings(contact);
    assert.equal(req.MODEL, 'gpt-global');
    assert.equal(toastCalls.length, 1);
});

test('碳基大模型发送不调用对话模型，user 与 char 交替自动切换并写入标准历史格式，Reroll 置灰禁用', async () => {
    const { App, UI, contact, apiChatCalls, appendedGroups } = createHarness();

    UI.updateRerollState(contact);
    assert.equal(UI.els.rerollBtn.disabled, true);
    assert.equal(UI.els.rerollBtn.style.opacity, '0.35');

    UI.els.input.value = '今晚吃什么？';
    await App.handleSend(false);
    assert.equal(apiChatCalls.length, 0);
    assert.equal(contact.history.length, 1);
    assert.equal(contact.history[0].role, 'user');
    assert.equal(contact.history[0].content, '[2026-12-21 20:10] 今晚吃什么？');
    assert.equal(App.getCarbonSpeakerRole(contact.id), 'assistant');

    UI.els.input.value = '去吃寿喜锅吧\n\n顺便买杯热奶茶';
    await App.handleSend(false);
    assert.equal(apiChatCalls.length, 0);
    assert.equal(contact.history.length, 2);
    assert.equal(contact.history[1].role, 'assistant');
    assert.equal(contact.history[1].content, '去吃寿喜锅吧\n\n顺便买杯热奶茶');
    assert.equal(App.getCarbonSpeakerRole(contact.id), 'user');
    assert.equal(appendedGroups.length, 2);
    assert.equal(appendedGroups[1].group.dataset.sender, 'ai');
    assert.equal(appendedGroups[1].group.children.length, 2);

    await App.handleSend(true);
    assert.equal(apiChatCalls.length, 0);
    assert.equal(contact.history.length, 2);
});

test('独立识图模式下，无论 user 还是 char 发图都会调用独立识图 API 持久化描述并进入后续硅基上下文', async () => {
    const { App, UI, STATE, HistoryVisibility, contact, apiChatCalls, visionCalls } = createHarness({
        settings: { IMAGE_API_MODE: 'separate' },
        visionResult: '一张夜景摩天轮照片'
    });

    STATE.pendingImage = ['data:image/jpeg;base64,USER_IMG'];
    UI.els.input.value = '你看这里';
    await App.handleSend(false);

    STATE.pendingImage = ['data:image/jpeg;base64,CHAR_IMG'];
    UI.els.input.value = '我也拍了一张';
    await App.handleSend(false);

    await new Promise(resolve => setImmediate(resolve));

    assert.equal(apiChatCalls.length, 0);
    assert.equal(visionCalls.length, 2);
    assert.equal(contact.history[0].image_description, '一张夜景摩天轮照片');
    assert.equal(contact.history[1].image_description, '一张夜景摩天轮照片');

    const visibleUser = HistoryVisibility.buildVisibleMessage(contact.history[0], { preserveTimestamp: true });
    const visibleChar = HistoryVisibility.buildVisibleMessage(contact.history[1], { preserveTimestamp: true });
    assert.match(visibleUser.content, /\[System Info: 对方发送了一张图片，图片内容描述: 一张夜景摩天轮照片\]/);
    assert.match(visibleChar.content, /\[System Info: 你发送了一张图片，图片内容描述: 一张夜景摩天轮照片\]/);
});

test('图文使用同一 API 模式下，碳基大模型发图不调用任何视觉或对话大模型', async () => {
    const { App, UI, STATE, contact, apiChatCalls, visionCalls } = createHarness({
        settings: { IMAGE_API_MODE: 'multimodal' }
    });

    STATE.pendingImage = ['data:image/jpeg;base64,USER_IMG'];
    UI.els.input.value = '发张图';
    await App.handleSend(false);

    STATE.pendingImage = ['data:image/jpeg;base64,CHAR_IMG'];
    UI.els.input.value = '回张图';
    await App.handleSend(false);

    await new Promise(resolve => setImmediate(resolve));

    assert.equal(apiChatCalls.length, 0);
    assert.equal(visionCalls.length, 0);
    assert.equal(contact.history.length, 2);
    assert.equal(contact.history[0].image_description, null);
    assert.equal(contact.history[1].image_description, null);
});

test('真实 rememberPendingJob 双参契约下，碳基发图建 /jobs 任务、polling 回填描述并记录视觉账单', async () => {
    const { API, App, UI, STATE, contact, apiChatCalls, visionCalls, workerVisionJobs, deletedJobs, recordedVisionJobs, getResumeScheduleCalls } = createHarness({
        settings: {
            IMAGE_API_MODE: 'separate',
            VISION_KEY: '',
            API_KEY: '',
            ASYNC_BACKEND_ENABLED: true,
            ASYNC_BACKEND_URL: 'https://worker.example.com/',
            ASYNC_BACKEND_TOKEN: 'tok-secret',
            ASYNC_BACKEND_KEY_MODE: 'server_secret'
        }
    });

    STATE.pendingImage = ['data:image/jpeg;base64,CARBON_WORKER_IMG'];
    UI.els.input.value = '喝咖啡';
    await App.handleSend(false);
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(apiChatCalls.length, 0);
    assert.equal(visionCalls.length, 0);
    assert.equal(workerVisionJobs.length, 1);
    const savedPending = API.loadPendingJobs();
    assert.equal(savedPending.length, 1);
    assert.equal(savedPending[0].jobId, 'vision_job_1');
    assert.equal(savedPending[0].backendUrl, 'https://worker.example.com');
    assert.equal(savedPending[0].context.scope, 'carbon_vision');
    assert.equal(getResumeScheduleCalls(), 1);

    await App.resumePendingChatJobs();
    assert.equal(contact.history[0].image_description, '桌上一杯冰美式');
    assert.equal(contact.history.length, 1);
    assert.equal(API.loadPendingJobs().length, 0);
    assert.deepEqual(deletedJobs, ['vision_job_1']);
    assert.equal(recordedVisionJobs.length, 1);
    assert.equal(recordedVisionJobs[0].vision_usage.model, 'vision-pro');
});

test('碳基后台纯识图任务遇 404 或 30 分钟超时 stale 时，轻提示原图已保留且绝不往聊天窗口伪造角色失败气泡或红点', async () => {
    const err404 = Object.assign(new Error('not_found'), { status: 404 });
    const { API, App, UI, STATE, contact, appendedErrorBubbles, toastCalls } = createHarness({
        settings: {
            IMAGE_API_MODE: 'separate',
            VISION_KEY: '',
            ASYNC_BACKEND_ENABLED: true,
            ASYNC_BACKEND_URL: 'https://worker.example.com',
            ASYNC_BACKEND_TOKEN: 'tok-secret',
            ASYNC_BACKEND_KEY_MODE: 'server_secret'
        },
        pollJobResult: () => { throw err404; }
    });

    STATE.pendingImage = ['data:image/jpeg;base64,IMG_1'];
    UI.els.input.value = '图一';
    await App.handleSend(false);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(API.loadPendingJobs().length, 1);

    // 1. 404 分支：移除 pendingJob、轻提示「后台识图未完成，原图已保留」，不插 AI 错误气泡
    await App.resumePendingChatJobs();
    assert.equal(API.loadPendingJobs().length, 0);
    assert.equal(appendedErrorBubbles.length, 0);
    assert.equal(contact.history.length, 1);
    assert.ok(!contact.hasNewMsg);
    assert.equal(toastCalls.filter(t => t.msg === '后台识图未完成，原图已保留').length, 1);

    // 2. Stale 超时分支：标任务 failed、同样轻提示「后台识图未完成，原图已保留」，不插 AI 错误气泡
    API.rememberPendingJob('stale_vision_job', {
        ...STATE.settings,
        CONTACT_ID: contact.id,
        ASYNC_BACKEND_CONTEXT: { scope: 'carbon_vision', contactId: contact.id, messageId: contact.history[0].messageId }
    });
    await App.markAsyncBackendJobStale(API.loadPendingJobs()[0]);
    assert.equal(contact.history.length, 1);
    assert.equal(API.loadPendingJobs()[0].status, 'failed');
    assert.equal(toastCalls.filter(t => t.msg === '后台识图未完成，原图已保留').length, 2);
});

test('碳基大模型按“一轮对话”计入桌面互动日志（口径 A）：char 回复非 assistant 上文时记 1 次，双方连发多条不重复累加', async () => {
    const { App, UI, contact, getInteractionCount } = createHarness();

    // user 连发 2 条短句气泡：尚未形成角色回应，不计数
    UI.els.input.value = '在吗？';
    await App.handleSend(false);
    App.setCarbonSpeakerRole(contact.id, 'user');
    UI.els.input.value = '今天看到超好看的晚霞';
    await App.handleSend(false);
    assert.equal(getInteractionCount(), 0);

    // char 回复第 1 条：上一条有效消息是 user，完成一轮互动，记 1 次
    App.setCarbonSpeakerRole(contact.id, 'assistant');
    UI.els.input.value = '我在呢，快发给我看看';
    await App.handleSend(false);
    assert.equal(getInteractionCount(), 1);

    // char 紧接着连发第 2 条补充气泡（中间即便夹了 system/临时错误消息也识别上一条有效角色为 assistant）：不重复计数
    contact.history.push({ role: 'system', content: '系统分隔' });
    App.setCarbonSpeakerRole(contact.id, 'assistant');
    UI.els.input.value = '我这边天边也是粉紫色的';
    await App.handleSend(false);
    assert.equal(getInteractionCount(), 1);

    // 开启下一轮 user → char：再记 1 次（累计 2 次）
    UI.els.input.value = '下次一起去江边看';
    await App.handleSend(false);
    assert.equal(getInteractionCount(), 1);

    UI.els.input.value = '一言为定';
    await App.handleSend(false);
    assert.equal(getInteractionCount(), 2);
});
