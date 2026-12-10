// ★ Worker 与浏览器必须使用同一份规则，兼容单文件自动部署；外部网络全部模拟。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const workerSource = await readFile(new URL('../backend/worker.js', import.meta.url), 'utf8');
// ★ 共享协议本体保持一致，Node 专用导出不能进入 ES module 的 Worker。
const modelSource = (await readFile(new URL('../js/model-api.js', import.meta.url), 'utf8')).trim()
    .replace(/\nif \(typeof module[^\n]+$/, '').trimEnd();
const { ModelApi, fetchChatCompletion, sanitizeVisionPayload, sanitizeAgentPayload, sanitizeProactiveCapsule, analyzeVisionImage } = await import(
    `data:text/javascript;base64,${Buffer.from(workerSource + '\nexport { ModelApi, fetchChatCompletion, sanitizeVisionPayload, sanitizeAgentPayload, sanitizeProactiveCapsule, analyzeVisionImage };').toString('base64')}`
);

test('Worker 不在全局缓存不同任务的运行配置', () => {
    assert.equal(ModelApi._runtimeCache, undefined);
    assert.notStrictEqual(ModelApi.resolve('api.deepseek.com'), ModelApi.resolve('api.deepseek.com'));
});

test('Worker 内嵌协议工具与单一源文件一致', () => {
    assert.doesNotMatch(workerSource, /\bmodule\.exports\b/, 'Worker 不能包含 CommonJS 导出');
    assert.ok(workerSource.includes(`// ★★★★★ 模型接口工具（自动同步）START ★★★★★\n${modelSource}\n// ★★★★★ 模型接口工具（自动同步）END ★★★★★`),
        '请运行 node scripts/sync-model-api.cjs');
});
for (const type of ['gemini', 'claude']) {
    test(`Worker 自定义中转 ${type} 使用所选原生协议，并保留禁止跳转保护`, async () => {
        const originalFetch = globalThis.fetch;
        let request;
        globalThis.fetch = async (url, options) => {
            request = { url, options, body: JSON.parse(options.body) };
            assert.equal(options.redirect, 'manual');
            return Response.json(type === 'gemini' ? { candidates: [{ content: { parts: [{ text: '原生回复' }] } }],
                usageMetadata: { promptTokenCount: 12 } } : { content: [{ type: 'text', text: '原生回复' }], usage: { input_tokens: 12 } });
        };
        try {
            const response = await fetchChatCompletion({ url: 'https://relay.example/v1', apiType: type, apiKey: 'worker-key' },
                { model: 'test-model', messages: [{ role: 'user', content: [
                    { type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,YQ==' } }
                ] }], max_tokens: 100 }, 'test');
            const data = await response.json();
            assert.equal(data.choices[0].message.content, '原生回复');
            assert.equal(data.usage.promptTokenCount || data.usage.input_tokens, 12);
            if (type === 'gemini') {
                assert.equal(request.options.headers['x-goog-api-key'], 'worker-key');
                assert.equal(request.body.contents[0].parts[1].inlineData.data, 'YQ==');
            } else {
                assert.equal(request.options.headers['x-api-key'], 'worker-key');
                assert.equal(request.body.messages[0].content[1].source.data, 'YQ==');
            }
        } finally { globalThis.fetch = originalFetch; }
    });
}
test('识图、Agent 和主动消息持久化时保留显式接口类型', () => {
    assert.equal(sanitizeVisionPayload({ image: 'data:image/png;base64,YQ==', api_type: 'gemini' }, 'client_key').apiType, 'gemini');
    assert.equal(sanitizeAgentPayload({ todo_manager: { enabled: true, api_type: 'claude' } }, 'client_key').todoManager.apiType, 'claude');
    assert.equal(sanitizeProactiveCapsule({ apiType: 'gemini' }).apiType, 'gemini');
});

// ★ 后台独立识图也必须完整保留三张图，且继续兼容旧单图请求。
test('Worker 多图视觉载荷校验与旧单图兼容', () => {
    const picture = 'data:image/png;base64,YQ==';
    const base = { url: 'https://vision.example', model: 'vision', image: picture };
    assert.equal(sanitizeVisionPayload(base).image, picture);
    assert.deepEqual(sanitizeVisionPayload({ ...base, image: [picture, picture, picture] }).image, [picture, picture, picture]);
    assert.throws(() => sanitizeVisionPayload({ ...base, image: [picture, picture, picture, picture] }), /invalid_vision_images/);
});
for (const apiType of ['openai', 'claude', 'gemini']) {
    test(`Worker ${apiType} 独立识图逐张请求并保留三份描述`, async () => {
        const original = globalThis.fetch;
        const captured = [];
        globalThis.fetch = async (_url, options) => {
            captured.push(JSON.parse(options.body));
            return Response.json({ choices: [{ message: { content: '三图描述' } }],
                content: [{ type: 'text', text: '三图描述' }], candidates: [{ content: { parts: [{ text: '三图描述' }] } }] });
        };
        try {
            const vision = sanitizeVisionPayload({ url: 'https://vision.example', model: 'vision', key: 'test-key', api_type: apiType,
                image: ['YQ==', 'Yg==', 'Yw=='].map(data => 'data:image/png;base64,' + data), image_keys: ['first', 'second', 'third'] });
            const result = await analyzeVisionImage(vision, {});
            assert.deepEqual(JSON.parse(result.description), ['first', 'second', 'third'].map(key => ({ key, description: '三图描述' })));
            let count = 0;
            const walk = value => {
                if (!value || typeof value !== 'object') return;
                if (value.type === 'image_url' || value.type === 'image' || value.inlineData) count++;
                Object.values(value).forEach(walk);
            };
            walk(captured);
            assert.equal(count, 3);
        } finally { globalThis.fetch = original; }
    });
}
