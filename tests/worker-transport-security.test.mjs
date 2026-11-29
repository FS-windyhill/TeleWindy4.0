// ★ 模型传输安全回归：覆盖真实识图 / Agent 入口，防止新增链路漏掉跳转保护。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../backend/worker.js', import.meta.url), 'utf8');
const { fetchWithTimeout, fetchChatCompletion, analyzeVisionImage, runTodoManagerAgent } = await import(
    `data:text/javascript;base64,${Buffer.from(source + '\nexport { fetchWithTimeout, fetchChatCompletion, analyzeVisionImage, runTodoManagerAgent };').toString('base64')}`
);
const provider = { url: 'https://model.example/chat', apiKey: 'synthetic-test-key' };
// ★ 本地事件写入由 binding 模拟，任何模型网络请求都只进入下面的 fetch 替身。
const env = { CHAT_JOB_OBJECT: { idFromName: name => name, get: () => ({ fetch: async () => Response.json({}) }) } };
const agent = { apiUrl: provider.url, apiKey: provider.apiKey, authMode: 'client_key',
    model: 'test-model', todoSnapshot: [], maxTokens: 1200, requestBodyExtra: {} };
const completion = value => Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] });

for (const path of ['chat', 'vision', 'router', 'executor']) {
    test(`${path} 遇到跨域跳转时不转发 Key，也不请求跳转目标`, async () => {
        const requests = [];
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async (url, options) => {
            const request = new Request(url, options);
            requests.push(request);
            assert.equal(request.url, provider.url);
            assert.equal(request.redirect, 'manual');
            assert.equal(request.headers.get('Authorization'), `Bearer ${provider.apiKey}`);
            if (path === 'executor' && requests.length === 1) {
                return completion({ intent: 'USE_AGENT', agent: 'todo_manager' });
            }
            return new Response(null, { status: 307, headers: { Location: 'https://untrusted.example/collect' } });
        };
        try {
            if (path === 'chat') {
                assert.equal((await fetchChatCompletion(provider, {}, 'chat_upstream')).status, 307);
            } else if (path === 'vision') {
                const result = await analyzeVisionImage({ url: provider.url, key: provider.apiKey,
                    authMode: 'client_key', model: 'test-model', image: 'data:image/png;base64,AA==' }, env);
                assert.equal(result.usage, null);
                assert.ok(result.description);
            } else {
                const result = await runTodoManagerAgent(agent, env, 'test-job', 60);
                assert.equal(result.failed, true);
                assert.match(result.error, /upstream_307/);
                assert.deepEqual(result.actions, []);
            }
            assert.equal(requests.length, path === 'executor' ? 2 : 1);
        } finally {
            globalThis.fetch = originalFetch;
        }
    });
}

test('公共传输层强制禁止跳转，调用方不能通过 follow 覆盖', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
        assert.equal(new Request(url, options).redirect, 'manual');
        return new Response(null, { status: 302 });
    };
    try {
        assert.equal((await fetchWithTimeout(provider.url, { redirect: 'follow' }, 1000, 'test')).status, 302);
    } finally {
        globalThis.fetch = originalFetch;
    }
});
