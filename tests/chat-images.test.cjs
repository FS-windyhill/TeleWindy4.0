// ★ 多图回归：按张数清理、追加原子性、整组隐藏身份，以及群聊读取批次隔离。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const images = require('../js/chat-images.js');

test('跨消息只保留最新三张，部分清理保留正文、描述和气泡身份', () => {
    const history = [
        { content: '旧文字', images: ['a'], image_description: '旧描述', imageBubbleKey: 'old' },
        { content: '中间文字', images: ['b', 'c', 'd'], image_description: '三图描述', imageBubbleKey: 'middle' },
        { content: '新文字', images: ['e', 'f'] }
    ];
    assert.equal(images.prune(history), true);
    assert.equal(history[0].images, null);
    assert.deepEqual(history[1].images, [null, null, 'd']);
    assert.deepEqual(history[2].images, ['e', 'f']);
    assert.equal(history[0].image_description, '旧描述');
    assert.equal(history[1].image_description, '三图描述');
    assert.equal(history[1].content, '中间文字');
    assert.equal(history[1].imageBubbleKey, 'middle');
    assert.deepEqual(images.display(history[1]), ['d', 'expired']);
    assert.equal(images.display(history[0]), 'expired');
    assert.equal(images.prune(history), false);
});

test('多选和追加共用三张上限，超量与读取失败不会改动旧草稿', async () => {
    const current = ['a'];
    let reads = 0;
    const file = { type: 'image/png' };
    assert.deepEqual(await images.append(current, [file, file], async () => String(++reads)), ['a', '1', '2']);
    await assert.rejects(images.append(current, [file, file, file], () => { throw Error('不应读取'); }), /最多/);
    await assert.rejects(images.append(current, [{ type: 'text/plain' }], () => {}), /图片文件/);
    await assert.rejects(images.append(current, [file], async () => { throw Error('读取失败'); }), /读取失败/);
    assert.deepEqual(current, ['a']);
});
test('大图只编码一次，长边限制为 2560，只有更小的结果进入附件', async () => {
    const original = new Blob([new Uint8Array(1024 * 1024)], { type: 'image/jpeg' });
    let encoded = new Blob(['smaller'], { type: 'image/jpeg' });
    const size = [], revoked = [];
    const canvas = {
        getContext: () => ({ drawImage: (...args) => size.push(args.slice(-2)) }),
        toBlob(callback, type, quality) {
            assert.equal(type, 'image/jpeg');
            assert.equal(quality, 0.92);
            callback(encoded);
        }
    };
    const context = vm.createContext({
        document: { createElement: () => canvas },
        URL: { createObjectURL: () => 'blob:sample', revokeObjectURL: (url) => revoked.push(url) },
        Image: class { naturalWidth = 3200; naturalHeight = 1600; async decode() {} }
    });
    const helper = vm.runInContext(fs.readFileSync('js/chat-images.js', 'utf8') + '\nChatImages', context);
    const compressed = await helper.append([], [original], async (file) => file === encoded ? 'compressed-url' : 'original-url');
    assert.deepEqual(Array.from(compressed), ['compressed-url']);
    assert.deepEqual(size[0], [2560, 1280]);
    assert.deepEqual(revoked, ['blob:sample']);
    encoded = new Blob([new Uint8Array(original.size + 1)], { type: 'image/jpeg' });
    const unchanged = await helper.append([], [original], async (file) => file === original ? 'original-url' : 'compressed-url');
    assert.deepEqual(Array.from(unchanged), ['original-url']);
});

function groupHarness() {
    const notices = [];
    const context = vm.createContext({ ChatImages: images, console, Toast: { show: text => notices.push(text) } });
    vm.runInContext(fs.readFileSync('js/group-chat.js', 'utf8'), context);
    const group = context.GroupChat;
    group.currentId = 'a';
    group.el = () => ({ focus() {} });
    group.renderImagePreview = () => {};
    return { group, context, notices };
}

test('群聊取消后的迟到读取不复活草稿，切群后不污染另一群', async () => {
    const { group, context } = groupHarness();
    let resolve;
    context.App = { readFile: () => new Promise(done => { resolve = done; }) };
    const pending = group.selectImage([{ type: 'image/png' }]);
    group.imageDrafts.delete('a');
    group.currentId = 'b';
    resolve('late');
    await pending;
    assert.equal(group.imageDrafts.has('a'), false);
    assert.equal(group.imageDrafts.has('b'), false);
});

test('群聊多图预览保留全部图片，每张可以独立移除', () => {
    const { group } = groupHarness();
    group.imageDrafts.set('a', { image: ['a', 'b', 'c'] });
    const original = images.preview;
    let shown, remove;
    images.preview = (_container, list, callback) => { shown = list; remove = callback; };
    // ★ 从实际模块重新取方法，避免桩替换遮住要验证的预览逻辑。
    const context = vm.createContext({ ChatImages: images });
    vm.runInContext(fs.readFileSync('js/group-chat.js', 'utf8'), context);
    group.renderImagePreview = context.GroupChat.renderImagePreview;
    group.el = () => ({ classList: { toggle() {} } });
    group.renderStatus = () => {};
    try {
        group.renderImagePreview();
        assert.deepEqual(shown, ['a', 'b', 'c']);
        remove(1);
        assert.deepEqual(Array.from(group.imageDrafts.get('a').image), ['a', 'c']);
    } finally { images.preview = original; }
});

// ★ 执行实际 API 入口，确认三张图全部进入各服务商请求，而不是只剩第一张。
for (const type of ['openai', 'claude', 'gemini']) {
    test(`${type} 直连多模态、独立识图及 Worker 创建都携带完整三张图`, async () => {
        const calls = [];
        const fetch = async (_url, options) => {
            calls.push(JSON.parse(options.body));
            return Response.json({ jobId: 'job', events: [], choices: [{ message: { content: '回复' } }],
                content: [{ type: 'text', text: '回复' }], candidates: [{ content: { parts: [{ text: '回复' }] } }] });
        };
        const context = vm.createContext({ ChatImages: images, ModelApi: require('../js/model-api.js'), URL, Date, Blob,
            console: { log() {}, warn() {}, error() {}, info() {} }, window: { location: { href: 'https://app.example/' } },
            fetch, UsageStats: { fetch } });
        const source = fs.readFileSync('script.js', 'utf8');
        const start = source.indexOf('const API = {'), end = source.indexOf('\n};', start) + 3;
        const api = vm.runInContext(source.slice(start, end) + '\nAPI;', context);
        api.setLatestMainContextLog = () => {};
        api.mergeAsyncBackendJobEvents = () => {};
        const pictures = ['YQ==', 'Yg==', 'Yw=='].map(data => 'data:image/png;base64,' + data);
        const settings = { API_URL: 'https://model.example', API_TYPE: type, MODEL: 'model', API_KEY: 'key',
            COUNT_AS_INTERACTION: false, ASYNC_BACKEND_ENABLED: false, IMAGE_API_MODE: 'multimodal',
            MULTIMODAL_IMAGE: pictures, MULTIMODAL_MESSAGE_INDEX: 1 };
        const messages = [{ role: 'user', content: '历史' }, { role: 'user', content: '对比三张图' }];
        await api.chat(messages, settings);
        const descriptions = await api.analyzeImage(pictures, { url: settings.API_URL, apiType: type, model: 'model', key: 'key', imageKeys: ['one', 'two', 'three'] });
        assert.deepEqual(JSON.parse(descriptions), ['one', 'two', 'three'].map(key => ({ key, description: '回复' })));
        const countImages = body => {
            let count = 0;
            const walk = value => {
                if (!value || typeof value !== 'object') return;
                if (value.type === 'image_url' || value.type === 'image' || value.inlineData) count++;
                Object.values(value).forEach(walk);
            };
            walk(body); return count;
        };
        assert.equal(countImages(calls[0]), 3);
        assert.deepEqual(calls.slice(1, 4).map(countImages), [1, 1, 1]);
        for (const body of calls.slice(1, 4)) {
            assert.match(JSON.stringify(body), /如果有多张图片，也请只输出图片的客观内容，不要追加评论和总结/);
            assert.doesNotMatch(JSON.stringify(body), /说明图片之间的联系/);
        }
        assert.equal(messages[0].content, '历史');
        await api.createChatJob('https://worker.example', messages, { ...settings, ASYNC_BACKEND_TOKEN: 'token' });
        assert.equal(countImages(calls[4]), 3);
        assert.equal(calls[4].messages[0].content, '历史');
        await api.createChatJob('https://worker.example', messages, { ...settings, IMAGE_API_MODE: 'separate',
            ASYNC_BACKEND_VISION: { image: pictures, imageKeys: ['one', 'two', 'three'], url: settings.API_URL, apiType: type, model: 'vision' } });
        assert.deepEqual(calls[5].vision.image, pictures);
        assert.deepEqual(calls[5].vision.image_keys, ['one', 'two', 'three']);
    });
}

test('群聊重生成带齐三张图，整组隐藏后不会把任何原图送回模型', async () => {
    const { group, context } = groupHarness();
    vm.runInContext(fs.readFileSync('js/chat-bubbles.js', 'utf8'), context);
    context.API = {};
    const pictures = ['a', 'b', 'c'];
    const message = { role: 'user', content: '', images: pictures, sentAt: 1 };
    const settings = { IMAGE_API_MODE: 'multimodal' };
    const controller = new AbortController();
    const prepared = await group.prepareImage('a', [message], settings, controller.signal);
    assert.equal(prepared.attached, true);
    assert.deepEqual(Array.from(settings.MULTIMODAL_IMAGE), pictures);
    const bubbles = vm.runInContext('ChatBubbles', context);
    for (const key of message.imageBubbleKeys) bubbles.setHidden(message, key, true);
    assert.equal(await group.prepareImage('a', [message], { IMAGE_API_MODE: 'multimodal' }, controller.signal), null);
});

test('群聊清理后逐图复制描述，预览和发送后的图片气泡数量保持一致', () => {
    const { group, context } = groupHarness();
    vm.runInContext(fs.readFileSync('js/chat-bubbles.js', 'utf8'), context);
    const bubbles = vm.runInContext('ChatBubbles', context);
    const message = { role: 'user', content: '', images: ['a', 'b', 'c'], sentAt: 1 };
    bubbles.ensure(message);
    bubbles.setImageDescriptions(message, message.imageBubbleKeys.map((key, index) => ({ key, description: `图${index + 1}` })));
    images.prune([message, { images: ['d', 'e', 'f'] }]);
    assert.equal(group.messageParts(message).length, 3);
    assert.ok(group.messageParts(message).every(part => part.image === 'expired'));
    group.groups = [{ id: 'a', history: [message] }];
    for (let index = 0; index < 3; index++) {
        assert.equal(group.bubbleText({ groupId: 'a', sentAt: 1, key: message.imageBubbleKeys[index] }), `[图片描述: 图${index + 1}]`);
    }
});
