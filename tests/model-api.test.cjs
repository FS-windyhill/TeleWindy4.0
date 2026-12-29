// ★ 请求真实解析器与前端 API 方法，网络统一模拟；输入原文与请求地址分别断言。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ModelApi = require('../js/model-api.js');
const source = fs.readFileSync(require.resolve('../script.js'), 'utf8');

for (const [raw, type, expected] of [
    ['API.DEEPSEEK.COM', 'auto', 'https://api.deepseek.com/v1/chat/completions'],
    ['API.DEEPSEEK.COM/V1', 'auto', 'https://api.deepseek.com/v1/chat/completions'],
    ['https://proxy.example/proxy/v1/', 'auto', 'https://proxy.example/proxy/v1/chat/completions'],
    ['https://proxy.example/beta', 'openai', 'https://proxy.example/beta/chat/completions'],
    ['http://proxy.example/v1/chat/completion', 'openai', 'http://proxy.example/v1/chat/completions'],
    ['https://proxy.example/custom-endpoint?region=cn', 'openai', 'https://proxy.example/custom-endpoint?region=cn'],
    ['generativelanguage.googleapis.com', 'auto', 'https://generativelanguage.googleapis.com/v1beta/models/test-model:generateContent'],
    ['https://proxy.example/v1beta/models', 'gemini', 'https://proxy.example/v1beta/models/test-model:generateContent'],
    ['https://generativelanguage.googleapis.com/v1beta/openai', 'auto', 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'],
    ['api.anthropic.com', 'auto', 'https://api.anthropic.com/v1/messages'],
    ['https://proxy.example/native/v1', 'claude', 'https://proxy.example/native/v1/messages'],
    ['https://proxy.example/v1/messages?route=one', 'auto', 'https://proxy.example/v1/messages?route=one']
]) {
    test(`内部补全 ${raw}（${type}）且重复解析不追加路径`, () => {
        const config = { url: raw, apiType: type };
        const snapshot = JSON.stringify(config);
        const result = ModelApi.resolve(config.url, config.apiType, 'test-model');
        assert.equal(result.url, expected);
        assert.equal(ModelApi.resolve(result.url, type, 'test-model').url, expected);
        assert.equal(JSON.stringify(config), snapshot);
    });
}

test('模型列表保留自定义前缀和查询参数，原生接口使用各自的列表地址', () => {
    assert.equal(ModelApi.models('API.DEEPSEEK.COM/V1').url, 'https://api.deepseek.com/v1/models');
    assert.equal(ModelApi.models('https://proxy.example/proxy/v1?region=cn').url, 'https://proxy.example/proxy/v1/models?region=cn');
    assert.equal(ModelApi.models('api.anthropic.com').url, 'https://api.anthropic.com/v1/models');
    assert.equal(ModelApi.models('generativelanguage.googleapis.com').url, 'https://generativelanguage.googleapis.com/v1beta/models');
    assert.equal(ModelApi.detect('https://anthropic.example/v1'), 'openai');
    assert.equal(ModelApi.headers('claude', 'key', 'https://api.anthropic.com/v1/messages')['anthropic-dangerous-direct-browser-access'], 'true');
    assert.equal(ModelApi.headers('claude', 'key')['anthropic-dangerous-direct-browser-access'], undefined);
    assert.throws(() => ModelApi.resolve('file:///etc/passwd'), /地址格式/);
});

test('未保存设置时，文字和视觉的测试 / 拉取按钮直接使用各自选择的接口类型', async () => {
    const calls = [];
    const elements = new Map([['custom-api-type', { value: 'claude' }], ['vision-api-type', { value: 'gemini' }],
        ['test-api-status', {}], ['test-api-btn', {}]]);
    const els = { settingUrl: { value: 'TEXT.EXAMPLE.COM/v1' }, settingKey: { value: 'key' }, settingModel: { value: 'text' },
        settingVisionUrl: { value: 'VISION.EXAMPLE.COM/v1beta/models' }, settingVisionKey: { value: 'vkey' },
        settingVisionModel: { value: 'vision' }, visionStatus: {}, testVisionBtn: {}, fetchBtn: {}, fetchVisionBtn: {} };
    const context = vm.createContext({ ChatImages: require('../js/chat-images.js'), UI: { els }, document: { getElementById: id => elements.get(id) }, console,
        API: { testConnection: async (...args) => calls.push(['test', ...args]),
            fetchModels: async (...args) => { calls.push(['models', ...args]); return { data: [{ id: 'model' }] }; } }, alert() {} });
    const methods = ['async handleTestConnection', 'async handleVisionTestConnection', 'async fetchModelsForUI', 'async fetchVisionModelsForUI'];
    const definitions = methods.map(name => {
        const i = source.indexOf('\n    ' + name + '(') + 1;
        return source.slice(i, source.indexOf('\n    },', i) + 7);
    }).join('\n');
    const app = vm.runInContext('({' + definitions + '})', context);
    app.openModelPicker = () => {};
    await app.handleTestConnection();
    await app.handleVisionTestConnection();
    await app.fetchModelsForUI();
    await app.fetchVisionModelsForUI();
    assert.equal(calls[0][4], 'claude');
    assert.equal(calls[1][4], 'gemini');
    assert.equal(calls[2][3], 'claude');
    assert.equal(calls[3][3], 'gemini');
    assert.equal(els.settingUrl.value, 'TEXT.EXAMPLE.COM/v1');
    assert.equal(els.settingVisionUrl.value, 'VISION.EXAMPLE.COM/v1beta/models');
});

function harness(responseData) {
    const calls = [];
    const context = vm.createContext({ ChatImages: require('../js/chat-images.js'), ModelApi, URL, console: { log() {}, warn() {}, error() {} },
        window: { location: { href: 'https://app.example/' } }, Date,
        UsageStats: { fetch: async (url, options) => { calls.push({ url, options }); return Response.json(responseData); } },
        fetch: async (url, options) => { calls.push({ url, options }); return Response.json(responseData); } });
    const start = source.indexOf('const API = {');
    const end = source.indexOf('\n};', start) + 3;
    const api = vm.runInContext(source.slice(start, end) + '\nAPI;', context);
    api.setLatestMainContextLog = () => {};
    return { api, calls, context };
}

// ★ 从论坛选预设一路走到真实的请求体转换，只模拟网络，避免只检查中途的 settings 而漏掉后续覆盖。
function forumRequest(type, response, extra) {
    const { context, calls } = harness(response);
    const preset = { name: '论坛', url: 'https://proxy.example/v1', apiType: type, key: 'test-key',
        model: 'test-model', max_tokens: 16234, temperature: 0, extra_body_json: JSON.stringify(extra) };
    context.STATE = { settings: { MAX_TOKENS: 512, TEMPERATURE: 1.2, API_PRESETS: [preset] } };
    context.CONFIG = { DEFAULT: {} };
    const start = source.indexOf('    buildChatRequestSettings(contact) {');
    const end = source.indexOf('\n    },', start) + 7;
    vm.runInContext('const App = {' + source.slice(start, end) + '};', context);
    for (const name of ['character-memory', 'forum-rules', 'forum-model']) {
        vm.runInContext(fs.readFileSync(require.resolve('../js/' + name + '.js'), 'utf8'), context);
    }
    return { calls, request: () => vm.runInContext("ForumModel.request({preset:'论坛'}, '回帖', {}, '{}')", context) };
}

for (const type of ['openai', 'claude', 'gemini']) {
    test(type + ' 论坛沿用独立预设的最大输出、零温度和附加参数，分离推理与正式正文', async () => {
        const answer = '{"replies":[]}';
        const response = {
            openai: { choices: [{ message: { reasoning_content: '草稿', content: answer } }] },
            claude: { content: [{ type: 'thinking', thinking: '草稿' }, { type: 'text', text: answer }] },
            gemini: { candidates: [{ content: { parts: [{ thought: true, text: '草稿' }, { text: answer }] } }] }
        }[type];
        const extra = type === 'gemini' ? { generationConfig: { thinkingConfig: { thinkingBudget: 600 } } } : { top_p: 0.75 };
        const { request, calls } = forumRequest(type, response, extra);
        assert.equal((await request()).replies.length, 0);
        assert.equal(calls.length, 1);
        const body = JSON.parse(calls[0].options.body);
        if (type === 'gemini') {
            assert.deepEqual(body.generationConfig, { maxOutputTokens: 16234, temperature: 0, thinkingConfig: { thinkingBudget: 600 } });
        } else {
            assert.equal(body.max_tokens, 16234);
            assert.equal(body.temperature, 0);
            assert.equal(body.top_p, 0.75);
        }
    });
}

test('论坛只在接口明确报告长度截断时提示输出上限，不读取推理中的 JSON 或自动重试', async () => {
    const response = { choices: [{ finish_reason: 'length', message: { reasoning_content: '{"replies":[]}', content: '' } }] };
    const { request, calls } = forumRequest('openai', response, {});
    await assert.rejects(request(), /输出上限/);
    assert.equal(calls.length, 1);
});
const nativeResult = type => type === 'gemini' ? { candidates: [{ content: { parts: [{ text: '图片里有一只猫' }] } }] }
    : type === 'claude' ? { content: [{ type: 'text', text: '图片里有一只猫' }] }
        : { choices: [{ message: { content: '图片里有一只猫' } }] };

for (const type of ['openai', 'gemini', 'claude']) {
    test(`${type} 文字与独立视觉生成正确的地址、鉴权和图片结构，配置不被改写`, async () => {
        const { api, calls } = harness(nativeResult(type));
        const settings = { API_URL: 'https://proxy.example/v1', API_TYPE: type, API_KEY: 'test-key', MODEL: 'test-model',
            COUNT_AS_INTERACTION: false, ASYNC_BACKEND_ENABLED: false };
        const original = JSON.stringify(settings);
        const messages = [{ role: 'system', content: '角色设定' }, { role: 'user', content: '上一轮问题' },
            { role: 'assistant', content: '上一轮回答' }, { role: 'user', content: '这是什么' }];
        assert.equal(await api.chat(messages, settings), '图片里有一只猫');
        const image = 'data:image/png;base64,YQ==';
        const vision = { url: settings.API_URL, apiType: type, key: 'test-key', model: 'test-model' };
        const visionOriginal = JSON.stringify(vision);
        assert.equal(await api.analyzeImage(image, vision), '图片里有一只猫');
        assert.equal(JSON.stringify(vision), visionOriginal);
        assert.equal(JSON.stringify(settings), original);
        const textBody = JSON.parse(calls[0].options.body), imageBody = JSON.parse(calls[1].options.body);
        assert.equal(calls[0].url, ModelApi.resolve(settings.API_URL, type, settings.MODEL).url);
        assert.equal(calls[1].url, calls[0].url);
        if (type === 'gemini') {
            assert.equal(calls[0].options.headers['x-goog-api-key'], 'test-key');
            assert.equal(textBody.contents.length, 3);
            assert.equal(imageBody.contents[0].parts[1].inlineData.data, 'YQ==');
        } else if (type === 'claude') {
            assert.equal(calls[0].options.headers['x-api-key'], 'test-key');
            assert.equal(textBody.messages.length, 3);
            assert.equal(imageBody.messages[0].content[1].source.data, 'YQ==');
        } else {
            assert.equal(calls[0].options.headers.Authorization, 'Bearer test-key');
            assert.equal(imageBody.messages[0].content[1].image_url.url, image);
        }
        await api.testConnection(settings.API_URL, settings.API_KEY, settings.MODEL, type);
        assert.equal(calls[2].url, calls[0].url);
    });
}

test('原生 Gemini 模型列表转成统一模型 id；Claude 拉取模型使用原生鉴权', async () => {
    const gemini = harness({ models: [{ name: 'models/test-model', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/embedding', supportedGenerationMethods: ['embedContent'] }] });
    const data = await gemini.api.fetchModels('generativelanguage.googleapis.com', 'key');
    assert.equal(data.data.length, 1);
    assert.equal(data.data[0].id, 'test-model');
    const claude = harness({ data: [{ id: 'test-claude' }] });
    await claude.api.fetchModels('api.anthropic.com', 'key');
    assert.equal(claude.calls[0].options.headers['x-api-key'], 'key');
});

test('保存文字和视觉预设时保留地址原文，并分别保存接口类型', async () => {
    const elements = new Map();
    const element = id => elements.get(id) || null;
    elements.set('custom-api-type', { value: 'claude' });
    elements.set('vision-api-type', { value: 'gemini' });
    const els = { settingUrl: { value: 'API.EXAMPLE.COM/V1' }, settingKey: { value: 'key' }, settingModel: { value: 'text-model' },
        settingVisionUrl: { value: 'VISION.EXAMPLE.COM/v1beta/models' }, settingVisionKey: { value: 'vkey' },
        settingVisionModel: { value: 'vision-model' }, settingVisionPrompt: { value: '描述图片' },
        presetSelect: { value: '' }, visionPresetSelect: { value: '' } };
    const state = { settings: {} };
    const context = vm.createContext({ ChatImages: require('../js/chat-images.js'), ModelApi, CONFIG: { DEFAULT: {} }, STATE: state,
        UI: { els, renderPresetMenu() {}, renderVisionPresetMenu() {} }, Storage: { async saveSettings() {} },
        document: { getElementById: element }, prompt: () => '测试预设', confirm: () => true, alert() {} });
    const method = name => {
        const i = source.indexOf('\n    ' + name + '(') + 1, j = source.indexOf('\n    },', i) + 7;
        // ★ 取定义位置而非目录注释 / 调用点。
        const start = source.lastIndexOf('\n', i) + 1;
        return source.slice(start, j);
    };
    const app = vm.runInContext('({' + method('async handleSavePreset') + method('async handleSaveVisionPreset') + '})', context);
    await app.handleSavePreset();
    await app.handleSaveVisionPreset();
    assert.equal(state.settings.API_PRESETS[0].url, 'API.EXAMPLE.COM/V1');
    assert.equal(state.settings.API_PRESETS[0].apiType, 'claude');
    assert.equal(state.settings.VISION_PRESETS[0].url, 'VISION.EXAMPLE.COM/v1beta/models');
    assert.equal(state.settings.VISION_PRESETS[0].apiType, 'gemini');
    assert.equal(els.settingUrl.value, state.settings.API_PRESETS[0].url);
});

test('手机诊断日志展示 Worker 返回的具体失败原因，并隐藏常见 Key', () => {
    const { api } = harness({});
    assert.match(api.describeAsyncBackendEvent('job_run_error', { error: 'vision_user_message_missing' }), /vision_user_message_missing/);
    assert.match(api.describeAsyncBackendEvent('vision_analyze_failed', { error: 'vision_upstream_401' }), /vision_upstream_401/);
    assert.doesNotMatch(api.describeAsyncBackendEvent('job_run_error', { error: 'Bearer secret-token sk-private-key' }), /secret-token|sk-private-key/);
});
