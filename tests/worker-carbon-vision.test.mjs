import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const workerSource = await readFile(new URL('../backend/worker.js', import.meta.url), 'utf8');
const workerMod = await import(
    `data:text/javascript;base64,${Buffer.from(workerSource).toString('base64')}`
);
const worker = workerMod.default;

function createMockEnv() {
    const kv = new Map();
    const doStore = new Map();
    const queued = [];

    const env = {
        APP_TOKEN: 'test-client-token',
        SILICONFLOW_API_KEY: 'mock-server-vision-key',
        CHAT_JOBS: {
            async put(key, value) { kv.set(key, value); },
            async get(key, type) {
                if (!kv.has(key)) return null;
                const val = kv.get(key);
                return type === 'json' && typeof val === 'string' ? JSON.parse(val) : val;
            },
            async delete(key) { kv.delete(key); }
        },
        CHAT_JOB_QUEUE: {
            async send(msg) { queued.push(msg); }
        },
        CHAT_JOB_OBJECT: {
            idFromName(name) { return name; },
            get(id) {
                return {
                    async fetch(req, init) {
                        const rawUrl = typeof req === 'string' ? req : req.url;
                        const method = (init?.method || req?.method || 'GET').toUpperCase();
                        const readBody = async () => init?.body ? JSON.parse(init.body) : await req.json();
                        const url = new URL(rawUrl);
                        if (url.pathname === '/init' && method === 'POST') {
                            const body = await readBody();
                            doStore.set(id, body.job || body);
                            return Response.json({ job: doStore.get(id) });
                        }
                        if (url.pathname === '/job' && method === 'GET') {
                            const data = doStore.get(id);
                            return data ? Response.json(data) : new Response('not_found', { status: 404 });
                        }
                        if (url.pathname === '/patch' && method === 'POST') {
                            const { nextJob = {}, event } = await readBody();
                            const prev = doStore.get(id) || { events: [] };
                            const next = { ...prev, ...nextJob };
                            if (event) next.events = [...(prev.events || []), event];
                            doStore.set(id, next);
                            return Response.json(next);
                        }
                        if (url.pathname === '/delete' && method === 'POST') {
                            doStore.delete(id);
                            return Response.json({ deleted: true });
                        }
                        return new Response('not_found', { status: 404 });
                    }
                };
            }
        }
    };
    return { env, queued, kv, doStore };
}

test('Worker POST /jobs vision_only 支持 server_secret 排队、后台识图并由 GET /jobs/:id 取回描述', async () => {
    const originalFetch = globalThis.fetch;
    const upstreamRequests = [];
    globalThis.fetch = async (url, options) => {
        upstreamRequests.push({ url, options, body: JSON.parse(options.body) });
        return Response.json({
            choices: [{ message: { content: '窗台上一盆绿萝' } }],
            usage: { prompt_tokens: 120, completion_tokens: 18 }
        });
    };

    try {
        const { env, queued } = createMockEnv();
        const createReq = new Request('https://worker.example.com/jobs', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer test-client-token'
            },
            body: JSON.stringify({
                vision_only: true,
                auth_mode: 'server_secret',
                ttl_hours: 24,
                vision: {
                    image: 'data:image/png;base64,YQ==',
                    url: 'https://api.siliconflow.cn/v1/chat/completions',
                    api_type: 'openai',
                    key: '',
                    model: 'vision-pro',
                    prompt: '描述这张图片',
                    auth_mode: 'server_secret'
                }
            })
        });

        const createRes = await worker.fetch(createReq, env);
        assert.equal(createRes.status, 202);
        const created = await createRes.json();
        assert.ok(created.job_id);
        assert.equal(queued.length, 1);
        assert.equal(queued[0].jobId, created.job_id);

        // 模拟 Queue 消费后台纯识图任务
        await worker.queue({
            messages: [{ body: queued[0], ack() {}, retry() {} }]
        }, env);

        // 只调用了 1 次视觉模型，没有调用对话主模型
        assert.equal(upstreamRequests.length, 1);
        assert.equal(upstreamRequests[0].options.headers.Authorization, 'Bearer mock-server-vision-key');

        // 前端切回前台后 polling GET /jobs/:id 拿到结果
        const pollReq = new Request(`https://worker.example.com/jobs/${created.job_id}`, {
            method: 'GET',
            headers: { 'Authorization': 'Bearer test-client-token' }
        });
        const pollRes = await worker.fetch(pollReq, env);
        assert.equal(pollRes.status, 200);
        const job = await pollRes.json();
        assert.equal(job.status, 'done');
        assert.equal(job.result, '');
        assert.equal(job.image_description, '窗台上一盆绿萝');
        assert.equal(job.vision_usage.model, 'vision-pro');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('Worker POST /jobs vision_only 支持多图按 image_keys 返回对应描述数组 JSON', async () => {
    const originalFetch = globalThis.fetch;
    let callCount = 0;
    globalThis.fetch = async () => {
        callCount++;
        return Response.json({
            choices: [{ message: { content: `第${callCount}张图描述` } }],
            usage: { prompt_tokens: 50, completion_tokens: 10 }
        });
    };

    try {
        const { env, queued } = createMockEnv();
        const createReq = new Request('https://worker.example.com/jobs', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer test-client-token'
            },
            body: JSON.stringify({
                vision_only: true,
                auth_mode: 'server_secret',
                vision: {
                    image: ['data:image/png;base64,MQ==', 'data:image/png;base64,Mg=='],
                    image_keys: ['img_k1', 'img_k2'],
                    url: 'https://api.siliconflow.cn/v1/chat/completions',
                    api_type: 'openai',
                    key: '',
                    model: 'vision-pro',
                    auth_mode: 'server_secret'
                }
            })
        });

        const createRes = await worker.fetch(createReq, env);
        assert.equal(createRes.status, 202);
        const created = await createRes.json();
        await worker.queue({
            messages: [{ body: queued[0], ack() {}, retry() {} }]
        }, env);

        const pollRes = await worker.fetch(new Request(`https://worker.example.com/jobs/${created.job_id}`, {
            method: 'GET',
            headers: { 'Authorization': 'Bearer test-client-token' }
        }), env);
        const job = await pollRes.json();
        assert.equal(job.status, 'done');
        assert.deepEqual(JSON.parse(job.image_description), [
            { key: 'img_k1', description: '第1张图描述' },
            { key: 'img_k2', description: '第2张图描述' }
        ]);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('Worker POST /jobs vision_only 在上游识图失败时标记 failed，不把面向对话模型的系统提示词兜底写进气泡描述', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('upstream_down', { status: 502 });

    try {
        const { env, queued } = createMockEnv();
        const createRes = await worker.fetch(new Request('https://worker.example.com/jobs', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer test-client-token'
            },
            body: JSON.stringify({
                vision_only: true,
                auth_mode: 'server_secret',
                vision: {
                    image: 'data:image/png;base64,YQ==',
                    url: 'https://api.siliconflow.cn/v1/chat/completions',
                    api_type: 'openai',
                    key: '',
                    model: 'vision-pro',
                    auth_mode: 'server_secret'
                }
            })
        }), env);
        const created = await createRes.json();
        await worker.queue({
            messages: [{ body: queued[0], ack() {}, retry() {} }]
        }, env);

        const pollRes = await worker.fetch(new Request(`https://worker.example.com/jobs/${created.job_id}`, {
            method: 'GET',
            headers: { 'Authorization': 'Bearer test-client-token' }
        }), env);
        const job = await pollRes.json();
        assert.equal(job.status, 'failed');
        assert.equal(job.image_description, undefined);
    } finally {
        globalThis.fetch = originalFetch;
    }
});
