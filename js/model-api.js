// =========================================
// 模型接口协议与地址工具：只生成请求副本，不改用户输入、预设或存储。
// Worker 需要保持单文件部署；修改后运行 node scripts/sync-model-api.cjs 同步内嵌副本。
// =========================================
const ModelApi = (() => {
    const api = {
        types: ['auto', 'openai', 'gemini', 'claude'],

        normalizeType(type) { return this.types.includes(type) ? type : 'auto'; },

        // ★ 浏览器共享一个有界内存缓存，按配置值复用；调用方每次重建 settings 副本也不会重复解析。
        // Worker 默认保持无状态，不能把不同任务的运行配置留在全局；测试可创建独立实例验证复用。
        createRuntime(limit = 256) {
            if (!Number.isInteger(limit) || limit < 1 || limit > 4096) throw new RangeError('运行配置缓存容量不正确');
            const runtime = Object.create(this);
            Object.defineProperties(runtime, {
                _runtimeCache: { value: new Map() },
                _runtimeCacheLimit: { value: limit }
            });
            return runtime;
        },

        cached(key, build) {
            const cache = this._runtimeCache;
            if (!cache) return build();
            if (cache.has(key)) {
                const value = cache.get(key);
                // ★ 最近使用的条目移到末尾；超过容量才淘汰，长期切换预设也不会无限占用内存。
                cache.delete(key);
                cache.set(key, value);
                return value;
            }
            const value = Object.freeze(build());
            cache.set(key, value);
            if (cache.size > this._runtimeCacheLimit) cache.delete(cache.keys().next().value);
            return value;
        },

        // ★ 只规范标准版本段；自定义路径和查询参数可能区分大小写，不能把整个地址转小写。
        path(url) {
            return url.pathname.replace(/\/+$/, '').replace(/\/v(\d+(?:beta\d*)?)(?=\/|$)/gi,
                (_, version) => `/v${version.toLowerCase()}`);
        },

        parse(raw) {
            const text = String(raw || '').trim();
            if (!text) throw new Error('请填写 API 地址');
            const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`);
            if (!['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
                throw new Error('API 地址格式不正确，请填写 http 或 https 地址');
            }
            url.hash = '';
            return url;
        },

        detect(raw, selected = 'auto') {
            return this.base(raw, selected).type;
        },

        detectParsed(url, selected) {
            const type = this.normalizeType(selected);
            if (type !== 'auto') return type;
            const path = url.pathname.replace(/\/+$/, '');
            // ★ 路径优先于官方域名：Google 自己也提供 OpenAI 兼容接口，不能仅凭模型名称判断。
            if (/\/chat\/completions?$/i.test(path) || /\/openai(?:\/|$)/i.test(path)) return 'openai';
            if (/\/messages$/i.test(path)) return 'claude';
            if (/:(?:generateContent|streamGenerateContent)$/i.test(path)) return 'gemini';
            if (/\/v\d+beta\d*\/models$/i.test(path)) return 'gemini';
            if (url.hostname === 'api.anthropic.com') return 'claude';
            if (url.hostname === 'generativelanguage.googleapis.com') return 'gemini';
            return 'openai';
        },

        // ★ 基础配置只解析一次，同时准备模型列表地址；拉取模型不依赖尚未填写的 Gemini 模型名。
        base(raw, selected = 'auto') {
            const input = String(raw || '').trim();
            const selectedType = this.normalizeType(selected);
            return this.cached(JSON.stringify(['base', input, selectedType]), () => {
                const url = this.parse(input);
                const type = this.detectParsed(url, selectedType);
                const path = this.path(url);
                let modelsPath = path;
                if (type === 'gemini') {
                    modelsPath = modelsPath.replace(/\/models\/[^/]+:(?:generateContent|streamGenerateContent)$/, '/models');
                    if (!modelsPath) modelsPath = '/v1beta/models';
                    else if (!/\/models$/.test(modelsPath)) modelsPath += '/models';
                } else {
                    modelsPath = modelsPath.replace(/\/(?:chat\/completions?|messages)$/i, '/models');
                    if (!modelsPath) modelsPath = '/v1/models';
                    else if (!/\/models$/.test(modelsPath)) modelsPath += '/models';
                }
                return Object.freeze({ type, path, origin: url.origin, search: url.search, hostname: url.hostname,
                    models: Object.freeze({ type, url: url.origin + modelsPath + url.search, hostname: url.hostname }) });
            });
        },

        resolve(raw, selected = 'auto', model = '') {
            const input = String(raw || '').trim();
            const selectedType = this.normalizeType(selected);
            const modelName = String(model || '');
            return this.cached(JSON.stringify(['chat', input, selectedType, modelName]), () =>
                this.resolveBase(this.base(input, selectedType), modelName));
        },

        resolveBase(base, model) {
            const type = base.type;
            let path = base.path;
            const append = suffix => { path += suffix; };
            if (type === 'gemini') {
                if (!/:(?:generateContent|streamGenerateContent)$/.test(path)) {
                    if (!path) path = '/v1beta/models';
                    else if (/\/v\d+(?:beta\d*)?$/i.test(path)) append('/models');
                    else if (!/\/models$/.test(path)) append('/models');
                    const name = String(model || '').replace(/^models\//, '');
                    if (!name) throw new Error('请填写 Gemini 模型名称');
                    append(`/${encodeURIComponent(name)}:generateContent`);
                }
            } else if (type === 'claude') {
                if (!path || /\/v\d+$/i.test(path)) append(!path ? '/v1/messages' : '/messages');
            } else if (!/\/chat\/completions?$/i.test(path)) {
                // ★ 只有域名时补默认版本；用户填写了 /beta、/proxy/v1 等前缀时保留原路径。
                if (!path || /\/(?:v\d+(?:beta\d*)?|openai|beta)$/i.test(path)) {
                    append(!path ? '/v1/chat/completions' : '/chat/completions');
                }
            } else {
                path = path.replace(/\/chat\/completion$/i, '/chat/completions');
            }
            return Object.freeze({ type, url: base.origin + path + base.search, hostname: base.hostname });
        },

        models(raw, selected = 'auto') {
            return this.base(raw, selected).models;
        },

        headers(type, key, browserEndpoint = null) {
            const headers = { 'Content-Type': 'application/json' };
            if (type === 'claude') Object.assign(headers, { 'x-api-key': key, 'anthropic-version': '2023-06-01' });
            else if (type === 'gemini') headers['x-goog-api-key'] = key;
            else headers.Authorization = `Bearer ${key}`;
            // ★ 官方 Claude 浏览器直连需要此声明；Worker 和自定义中转不额外发送，避免扩大预检要求。
            // ★ 请求入口直接传已准备的地址描述，不再为判断官方域名重新解析 URL；字符串兼容旧调用方。
            const hostname = type === 'claude' && browserEndpoint
                ? (typeof browserEndpoint === 'string' ? this.base(browserEndpoint, type).hostname : browserEndpoint.hostname) : '';
            if (hostname === 'api.anthropic.com') {
                headers['anthropic-dangerous-direct-browser-access'] = 'true';
            }
            return headers;
        },

        // ★ 内部统一使用 OpenAI 消息结构，发送前才转换；原生视觉与 Worker 复用同一份适配。
        body(payload, type) {
            if (type === 'openai') return payload;
            const { messages = [], model, max_tokens, temperature, stream, ...extra } = payload;
            const text = content => Array.isArray(content)
                ? content.filter(block => block.type === 'text').map(block => block.text || '').join('\n') : String(content || '');
            const system = messages.filter(m => ['system', 'developer'].includes(m.role)).map(m => text(m.content)).join('\n\n');
            const turns = messages.filter(m => ['user', 'assistant'].includes(m.role));
            const blocks = content => (Array.isArray(content) ? content : [{ type: 'text', text: String(content || '') }]).map(block => {
                if (block.type === 'text') return type === 'claude' ? { type: 'text', text: block.text || '' } : { text: block.text || '' };
                if (block.type !== 'image_url') return null;
                const src = String(block.image_url?.url || '');
                const image = src.match(/^data:(image\/[\w.+-]+);base64,([\s\S]+)$/i);
                if (image) return type === 'claude'
                    ? { type: 'image', source: { type: 'base64', media_type: image[1], data: image[2] } }
                    : { inlineData: { mimeType: image[1], data: image[2] } };
                if (type === 'claude' && /^https?:\/\//i.test(src)) return { type: 'image', source: { type: 'url', url: src } };
                throw new Error('原生视觉接口需要 base64 图片，请重新上传图片');
            }).filter(Boolean);
            if (type === 'claude') return { ...extra, model, system,
                messages: turns.map(m => ({ role: m.role, content: blocks(m.content) })),
                max_tokens: max_tokens || 2048, ...(temperature != null ? { temperature } : {}), stream: false };
            return { ...extra, contents: turns.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: blocks(m.content) })),
                ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
                generationConfig: { maxOutputTokens: max_tokens || 2048, ...(temperature != null ? { temperature } : {}),
                    ...(extra.generationConfig || {}) } };
        },

        // ★ Worker 下游仍接收统一结果结构；原始用量字段保留，兼容已有账本与缓存统计。
        response(data, type) {
            if (type === 'openai') return data;
            const blocks = type === 'claude' ? data.content : data.candidates?.[0]?.content?.parts;
            const content = (blocks || []).map(block => block.type === 'thinking' || block.thought
                ? `<think>\n${block.thinking || block.text || ''}\n</think>` : block.text || '').filter(Boolean).join('\n\n');
            if (!content) throw new Error('模型没有返回有效内容，请检查接口格式或服务商返回结果');
            return { choices: [{ message: { role: 'assistant', content } }], usage: data.usage || data.usageMetadata };
        }
    };
    // ★ 缓存只属于当前浏览器页面；刷新后自然重建，不进入 IndexedDB / 预设 / 云备份。
    return typeof window !== 'undefined' && typeof document !== 'undefined' ? api.createRuntime() : api;
})();
if (typeof module !== 'undefined' && module.exports) module.exports = ModelApi;
