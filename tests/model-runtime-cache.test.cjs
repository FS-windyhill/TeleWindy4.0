// ★ 运行配置缓存：执行真实解析器和请求入口，以解析次数验证复用，不依赖耗时猜测。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ModelApi = require('../js/model-api.js');

function trackedRuntime(limit) {
    const runtime = ModelApi.createRuntime(limit);
    const counts = { parse: 0, chat: 0 };
    const parse = runtime.parse, resolveBase = runtime.resolveBase;
    runtime.parse = function (raw) { counts.parse++; return parse.call(this, raw); };
    runtime.resolveBase = function (...args) { counts.chat++; return resolveBase.apply(this, args); };
    return { runtime, counts };
}

test('相同配置反复请求直接复用地址，文字、视觉、模型列表共享一次基础解析', () => {
    const { runtime, counts } = trackedRuntime();
    const raw = 'API.DEEPSEEK.COM';
    const endpoint = runtime.resolve(raw, 'auto', 'model');
    const models = runtime.models(raw);
    for (let i = 0; i < 100; i++) {
        assert.strictEqual(runtime.resolve(raw, 'auto', 'model'), endpoint);
        assert.strictEqual(runtime.models(raw), models);
        assert.equal(runtime.detect(raw), 'openai');
    }
    assert.deepEqual(counts, { parse: 1, chat: 1 });
    assert.ok(Object.isFrozen(endpoint));
    assert.ok(Object.isFrozen(models));
    assert.equal(Reflect.set(endpoint, 'url', 'https://wrong.example'), false);
    assert.equal(runtime.resolve(raw, 'auto', 'model').url, 'https://api.deepseek.com/v1/chat/completions');
});

test('配置按值匹配，settings 副本 / 切换预设不重复解析，也不改写原始配置', () => {
    const { runtime, counts } = trackedRuntime();
    const settings = Object.freeze({ url: 'api.deepseek.com', apiType: 'auto', model: 'model' });
    const before = JSON.stringify(settings);
    const endpoint = runtime.resolve(settings.url, settings.apiType, settings.model);
    const copy = { ...settings };
    assert.strictEqual(runtime.resolve(copy.url, copy.apiType, copy.model), endpoint);
    assert.equal(JSON.stringify(settings), before);
    assert.equal(JSON.stringify(copy), before);
    assert.deepEqual(counts, { parse: 1, chat: 1 });
});

test('修改地址或接口类型会生成新结果，切回原配置可以复用已有缓存', () => {
    const { runtime, counts } = trackedRuntime();
    const initial = runtime.resolve('https://relay.example/v1?route=one', 'openai', 'model');
    const changedUrl = runtime.resolve('https://relay.example/v1?route=two', 'openai', 'model');
    const changedType = runtime.resolve('https://relay.example/v1?route=one', 'claude', 'model');
    assert.notEqual(initial.url, changedUrl.url);
    assert.equal(changedType.url, 'https://relay.example/v1/messages?route=one');
    assert.strictEqual(runtime.resolve('https://relay.example/v1?route=one', 'openai', 'model'), initial);
    assert.deepEqual(counts, { parse: 3, chat: 3 });
});

test('Gemini 换模型只重建对应聊天地址，拉取模型与未填写模型的草稿都可正常使用', () => {
    const { runtime, counts } = trackedRuntime();
    const raw = 'generativelanguage.googleapis.com';
    assert.equal(runtime.models(raw).url, 'https://generativelanguage.googleapis.com/v1beta/models');
    assert.throws(() => runtime.resolve(raw), /模型名称/);
    const first = runtime.resolve(raw, 'auto', 'model-a');
    const second = runtime.resolve(raw, 'auto', 'model-b');
    assert.equal(first.url.endsWith('/model-a:generateContent'), true);
    assert.equal(second.url.endsWith('/model-b:generateContent'), true);
    assert.strictEqual(runtime.resolve(raw, 'auto', 'model-a'), first);
    assert.equal(counts.parse, 1);
});

test('缓存不持有请求头，换 Key 后沿用地址并使用新的鉴权', () => {
    const { runtime, counts } = trackedRuntime();
    const raw = 'api.anthropic.com';
    const endpoint = runtime.resolve(raw, 'auto', 'model');
    const oldHeaders = runtime.headers(endpoint.type, 'old-synthetic-key', endpoint);
    const newHeaders = runtime.headers(endpoint.type, 'new-synthetic-key', endpoint);
    assert.notStrictEqual(oldHeaders, newHeaders);
    assert.equal(newHeaders['x-api-key'], 'new-synthetic-key');
    assert.equal(oldHeaders['x-api-key'], 'old-synthetic-key');
    const parsed = counts.parse;
    runtime.headers(endpoint.type, 'third-synthetic-key', endpoint);
    assert.equal(counts.parse, parsed);
    assert.equal(counts.parse, 1);
    assert.strictEqual(runtime.resolve(raw, 'auto', 'model'), endpoint);
    assert.doesNotMatch(JSON.stringify([...runtime._runtimeCache]), /synthetic-key/);
});

test('浏览器自动启用缓存；刷新创建新实例，解析结果不会持久化', () => {
    const source = fs.readFileSync(require.resolve('../js/model-api.js'), 'utf8');
    const page = () => vm.runInNewContext(source + '\nModelApi;', { window: {}, document: {}, URL });
    const first = page(), nextPage = page();
    assert.strictEqual(first.resolve('api.deepseek.com'), first.resolve('api.deepseek.com'));
    assert.notStrictEqual(first.resolve('api.deepseek.com'), nextPage.resolve('api.deepseek.com'));
    assert.equal(ModelApi._runtimeCache, undefined);
    assert.equal(Object.keys(first).includes('_runtimeCache'), false);
});

test('缓存容量有界，淘汰后重建；地址错误不会留下失效结果', () => {
    const { runtime } = trackedRuntime(2);
    assert.throws(() => runtime.resolve('file:///invalid'), /地址格式/);
    const first = runtime.resolve('first.example');
    runtime.resolve('second.example');
    const rebuilt = runtime.resolve('first.example');
    assert.notStrictEqual(first, rebuilt);
    assert.equal(first.url, rebuilt.url);
    assert.ok(runtime._runtimeCache.size <= 2);
    assert.throws(() => ModelApi.createRuntime(0), RangeError);
});

for (const type of ['openai', 'claude', 'gemini']) {
    test(`${type} 真实聊天、连接测试、视觉和拉取入口复用同一配置，未保存表单也能使用`, async () => {
        const { runtime, counts } = trackedRuntime();
        const calls = [];
        const fetch = async (url, options) => {
            calls.push({ url, options });
            return Response.json({ choices: [{ message: { content: '回复' } }], data: [{ id: 'model' }],
                content: [{ type: 'text', text: '回复' }], candidates: [{ content: { parts: [{ text: '回复' }] } }],
                models: [{ name: 'models/model' }] });
        };
        const context = vm.createContext({ ChatImages: require('../js/chat-images.js'), ModelApi: runtime, URL, Date,
            console: { log() {}, warn() {}, error() {} }, window: { location: { href: 'https://app.example/' } },
            fetch, UsageStats: { fetch } });
        const source = fs.readFileSync(require.resolve('../script.js'), 'utf8');
        const start = source.indexOf('const API = {'), end = source.indexOf('\n};', start) + 3;
        const api = vm.runInContext(source.slice(start, end) + '\nAPI;', context);
        api.setLatestMainContextLog = () => {};
        const raw = { openai: 'api.deepseek.com', claude: 'api.anthropic.com', gemini: 'generativelanguage.googleapis.com' }[type];
        const settings = { API_URL: raw, API_TYPE: 'auto', MODEL: 'model', API_KEY: 'key',
            COUNT_AS_INTERACTION: false, ASYNC_BACKEND_ENABLED: false };
        const original = JSON.stringify(settings);
        for (let i = 0; i < 2; i++) {
            await api.chat([{ role: 'user', content: '你好' }], { ...settings });
            await api.testConnection(settings.API_URL, settings.API_KEY, settings.MODEL, settings.API_TYPE);
            await api.analyzeImage('data:image/png;base64,YQ==', { url: settings.API_URL, apiType: settings.API_TYPE,
                model: settings.MODEL, key: settings.API_KEY });
            await api.fetchModels(settings.API_URL, settings.API_KEY, settings.API_TYPE);
        }
        assert.equal(calls.length, 8);
        assert.deepEqual(counts, { parse: 1, chat: 1 });
        assert.equal(JSON.stringify(settings), original);
    });
}
