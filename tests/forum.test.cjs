const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

// ★ 通过模拟响应与内存事务验证规则；测试不会连接任何 API。
function setup() {
    const data = new Map();
    const rangeKeys = (records, { first, last }) => [...records.keys()].filter((key) => key >= first && key <= last).sort();
    const ctx = vm.createContext({
        crypto: webcrypto,
        console,
        Date,
        Math,
        structuredClone,
        setTimeout,
        clearTimeout,
        Blob,
        document: { addEventListener() {} },
        IDBKeyRange: { bound: (first, last) => ({ first, last }) },
        CONFIG: { FORUM_INJECT_COUNT: 3, FORUM_RECENT_REPLY_LIMIT: 5, STORAGE_KEY: 'contacts' },
        STATE: {
            settings: { API_PRESETS: [{ name: '独立', url: 'https://test.invalid', key: 'test', model: 'fake' }] },
            contacts: [{ id: 'cid', history: [] }]
        },
        App: {
            escapeHtml: (v) => String(v),
            buildChatRequestSettings: (c) => ({
                API_URL: 'https://test.invalid',
                API_KEY: 'test',
                MODEL: 'fake',
                ASYNC_BACKEND_ENABLED: true
            })
        },
        DB: {
            storeName: 'store',
            async open() {
                return {
                    close() {},
                    transaction() {
                        const tx = {};
                        let queued = 0;
                        const request = (read) => {
                            const req = {};
                            queued++;
                            queueMicrotask(() => {
                                req.result = read();
                                req.onsuccess();
                                if (!--queued) tx.oncomplete?.();
                            });
                            return req;
                        };
                        tx.objectStore = () => ({
                            get: (key) => request(() => data.get(key)),
                            count: (range) => request(() => rangeKeys(data, range).length),
                            getAll: (range, limit) => request(() => rangeKeys(data, range).slice(0, limit).map((key) => data.get(key)))
                        });
                        return tx;
                    }
                };
            },
            async get(key) {
                return structuredClone(data.get(key));
            },
            async set(key, v) {
                data.set(key, structuredClone(v));
            },
            async getByPrefix(prefix) {
                return Object.fromEntries(
                    [...data]
                        .filter(([k]) => k.startsWith(prefix))
                        .map(([k, v]) => [k.slice(prefix.length), structuredClone(v)])
                );
            }
        },
        API: {
            async chat() {
                throw Error('未配置模拟响应');
            }
        }
    });
    // ★ 和页面一样加载真实记忆工具，验证论坛清理思考块时没有另写一套规则。
    vm.runInContext(fs.readFileSync('js/character-memory.js', 'utf8'), ctx);
    for (const name of ['rules', 'engine', 'storage', 'model', 'context', '']) {
        vm.runInContext(fs.readFileSync(`js/forum${name ? '-' + name : ''}.js`, 'utf8'), ctx);
    }
    const get = (expr) => vm.runInContext(expr, ctx);
    const storage = get('ForumStorage');
    storage.atomic = async (keys, fn) => {
        const draft = new Map(structuredClone([...data]));
        const values = Object.fromEntries(keys.map((k) => [k, structuredClone(draft.get(k))]));
        const pending = [];
        const result = fn(values, {
            put: (value, key) => draft.set(key, structuredClone(value)),
            delete: (key) => typeof key === 'string' ? draft.delete(key) : rangeKeys(draft, key).forEach((item) => draft.delete(item)),
            openCursor(range) {
                const request = {};
                const keys = rangeKeys(draft, range);
                const visit = () => {
                    const key = keys.shift();
                    request.result = key ? {
                        value: structuredClone(draft.get(key)), delete: () => draft.delete(key), continue: () => pending.push(visit)
                    } : null;
                    request.onsuccess();
                };
                pending.push(visit);
                return request;
            }
        });
        while (pending.length) pending.shift()();
        data.clear();
        for (const [k, v] of draft) data.set(k, v);
        return result;
    };
    storage.list = async () =>
        [...data].filter(([k]) => /^TW_FORUM_V1:[^:]+:meta$/.test(k)).map(([, v]) => structuredClone(v));
    const forum = get('Forum');
    forum.settings = { preset: '独立' };
    return {
        ctx,
        get,
        data,
        storage,
        forum,
        engine: get('ForumEngine'),
        model: get('ForumModel'),
        context: get('ForumContext')
    };
}
function bar(h) {
    const m = h.engine.member({ name: '网友', persona: '种花的人' }, Date.now(), () => 0.4);
    const b = {
        id: 'bar',
        instance: 'instance',
        version: 1,
        name: '种花吧',
        description: '',
        culture: '安静种花',
        activity: 'low',
        createdAt: Date.now(),
        settledAt: Date.now(),
        order: 0,
        projects: [],
        relations: [],
        paused: false,
        links: { [m.id]: { contactId: 'cid', enabled: true, recognize: false, recognized: false, token: 'token' } },
        members: [{ id: 'player', name: '玩家', signature: '', avatar: 0, cover: 1, joinedAt: Date.now(), days: [] }, m]
    };
    h.data.set(h.storage.key(b.id), structuredClone(b));
    return b;
}
test('昵称归一化、参与日去重和等级不受浏览影响', () => {
    const { engine } = setup();
    assert.equal(engine.normalizeName('  苔藓吧吧  '), '苔藓吧');
    const m = { days: [] };
    engine.participate(m, Date.now());
    engine.participate(m, Date.now());
    assert.equal(m.days.length, 1);
    assert.equal(engine.level(m.days), 1);
    assert.equal(engine.level(['a', 'b']), 2);
});
test('无效作者、跨帖引用和超预算整批拒绝，同文不同成员保留', () => {
    const { engine } = setup();
    assert.throws(() => engine.validateReplies([{ author: 'player', text: '冒充' }], ['m0'], []));
    assert.throws(() => engine.validateReplies([{ author: 'm0', text: '内容', parent: 'foreign' }], ['m0'], []));
    assert.throws(() =>
        engine.validateReplies(
            Array.from({ length: 6 }, () => ({ author: 'm0', text: '顶' })),
            ['m0'],
            []
        )
    );
    assert.equal(
        engine.validateReplies(
            [
                { author: 'm0', text: '顶' },
                { author: 'm1', text: '顶' }
            ],
            ['m0', 'm1'],
            []
        ).length,
        2
    );
});
test('初始化一次生成12成员8种子，保留头像和封面引用', async () => {
    const h = setup();
    h.ctx.API.chat = async () =>
        JSON.stringify({
            culture: '安静讨论',
            activity: 'low',
            members: Array.from({ length: 12 }, (_, i) => ({ name: '成员' + i, persona: '长期养花' })),
            projects: [],
            posts: Array.from({ length: 8 }, (_, i) => ({ author: i, title: '主题' + i, summary: '已发生的公开事实' }))
        });
    const result = await h.model.initialize({ preset: '独立' }, '花吧', '');
    assert.equal(result.members.length, 12);
    assert.equal(result.posts.length, 8);
    assert.ok(result.members.every((m) => m.avatar >= 0 && m.avatar < 20 && m.cover >= 1 && m.cover <= 8));
    assert.ok(result.posts.every((p) => !p.expanded && p.historyCount >= 3 && p.historyCount <= 5));
});
test('独立预设删除与非法JSON均抛错，不回退主API、不启用后台', async () => {
    const h = setup();
    let calls = 0;
    h.ctx.API.chat = async (messages, config) => {
        calls++;
        assert.equal(config.ASYNC_BACKEND_ENABLED, false);
        return '截断JSON';
    };
    await assert.rejects(h.model.request({ preset: '删除了' }, '测试', {}, '{}'));
    assert.equal(calls, 0);
    await assert.rejects(h.model.request({ preset: '独立' }, '测试', {}, '{}'));
    assert.equal(calls, 1);
});
test('论坛只解析思考块后的正式 JSON，保留回帖正文里的字面标签和代码示例', async () => {
    const h = setup();
    const draft = '{"replies":[{"author":"m0","text":"草稿"}]}';
    const text = '示例 <think>原样保留</think> 和 ```json\n{"a":1}\n```';
    const body = JSON.stringify({ replies: [{ author: 'm0', text }] });
    const prefix = '  <THINK source="model">```json\n' + draft + '\n```</THINK>\n'
        + '<thinking>' + draft + '</thinking>\n<thought>检查格式</thought>\n';
    for (const raw of [body, prefix + body, prefix + '```JSON\n' + body + '\n```']) {
        h.ctx.API.chat = async () => raw;
        const result = await h.model.request({ preset: '独立' }, '回帖', {}, '{}');
        assert.equal(result.replies[0].text, text);
    }
});
test('论坛生成只有草稿、思考截断、正式正文损坏时都不取草稿兜底', async () => {
    const h = setup();
    const draft = '<think>```json\n{"decision":"accept"}\n```';
    for (const [raw, error] of [
        [draft, /思考标签未闭合/],
        [draft + '</think>', /没有正式 JSON/],
        [draft + '</think><thought>{"decision":"accept"}', /思考标签未闭合/],
        [draft + '</think>{"decision":', /生成格式错误/],
        [draft + '</think>{"decision":"accept"}{"decision":"decline"}', /生成格式错误/]
    ]) {
        h.ctx.API.chat = async () => raw;
        await assert.rejects(h.model.request({ preset: '独立' }, '好友申请', {}, '{}'), error);
    }
    assert.equal(h.data.size, 0);
});
test('过期实例、版本冲突、取消授权均不允许旧结果覆盖', async () => {
    const h = setup(),
        b = bar(h),
        old = structuredClone(b);
    b.version++;
    h.data.set(h.storage.key(b.id), b);
    await assert.rejects(
        h.storage.update(old, (b) => {
            b.name = '覆盖';
        })
    );
    assert.equal(h.data.get(h.storage.key(b.id)).name, '种花吧');
    b.links[b.members[1].id].enabled = false;
    assert.throws(() => h.forum.checkSpeakers(b, [{ id: b.members[1].id }]));
});
test('旧全局名单只迁移一次，保留各吧实际开启的账号', async () => {
    const h = setup(), b = bar(h);
    const disabled = 'other-member';
    b.links[disabled] = { contactId: 'legacy-disabled', enabled: true, recognized: true };
    h.data.set(h.storage.key(b.id), structuredClone(b));
    const key = h.storage.prefix + 'settings';
    h.data.set(key, { name: '玩家', enabledContacts: ['cid'] });
    const settings = await h.storage.migrateContactPermissions();
    assert.equal(settings.enabledContacts, undefined);
    const saved = h.data.get(h.storage.key(b.id));
    assert.equal(saved.links[b.members[1].id].enabled, true);
    assert.deepEqual(saved.links[disabled], { contactId: 'legacy-disabled', enabled: false, recognized: true });
    assert.equal(saved.version, b.version + 1);
    await h.storage.migrateContactPermissions();
    assert.equal(h.data.get(h.storage.key(b.id)).version, saved.version);
});
test('发帖后留在吧内列表，空标题留在编辑器；进入帖子后仍可发布楼中楼', async () => {
    const h = setup(), b = bar(h);
    const nodes = new Map(), node = (id) => {
        if (!nodes.has(id)) nodes.set(id, { value: '', hidden: false, textContent: '', scrollTop: 0, focus() {} });
        return nodes.get(id);
    };
    const dialog = node('forum-dialog'), form = node('form');
    let fields = {}, simulation, publishedId;
    h.ctx.FormData = class { *[Symbol.iterator]() { yield* Object.entries(fields); } };
    h.ctx.Toast = { show(message, options) { node('toast').value = { message, options }; } };
    Object.assign(dialog, {
        querySelector: node,
        showModal() { this.open = true; },
        close() { this.open = false; this.onclose(); }
    });
    form.querySelector = node;
    h.forum.$ = node;
    h.forum.render = async () => {};
    h.forum.simulate = async (target, bar, post) => {
        simulation = target;
        publishedId = post.id;
        assert.ok(await h.storage.get(bar.id, 'post:' + publishedId));
    };
    h.forum.mode = 'bar'; h.forum.bar = b; h.forum.route = 1;
    h.ctx.App.inlineSearchStates = { forum: { ownerId: 'old-filter' } };
    const submit = () => form.onsubmit({ preventDefault() {} });
    const publishing = h.forum.compose();
    fields = { title: ' ', text: '第一篇正文' };
    await submit();
    assert.equal(dialog.open, true);
    assert.match(node('[role=alert]').textContent, /标题/);
    assert.equal(node('toast').value.options.icon, 'triangle-exclamation-point');
    fields.title = '我的第一帖';
    await submit();
    await publishing;
    const first = await h.storage.get(b.id, 'post:' + publishedId);
    assert.equal(first.author, 'player');
    assert.equal(first.title, fields.title);
    assert.equal(h.forum.mode, 'bar');
    assert.equal(h.forum.post, null);
    assert.equal(h.forum.route, 1);
    assert.equal(h.ctx.App.inlineSearchStates.forum.ownerId, null);
    assert.equal(simulation.parent, null);
    assert.equal(dialog.open, false);

    await h.forum.read(publishedId);
    h.storage.recent = async () => [...h.data].filter(([key]) => key.startsWith(h.storage.key(b.id, 'reply:'))).map(([, row]) => row);
    h.forum.settings.replyProbability = 0;
    simulation = undefined;
    fields = { text: '回主楼' };
    const reply = h.forum.compose();
    await submit(); await reply;
    const [mainReply] = await h.storage.recent();
    fields = { text: '回楼中楼' };
    const nested = h.forum.compose(mainReply.id);
    await submit(); await nested;
    const rows = await h.storage.recent();
    assert.equal(rows[1].parent, mainReply.id);
    assert.equal(h.forum.post.generatedReplies, false);
    assert.equal(simulation, undefined);
});
test('新帖自动生成回复时刷新吧内列表，保持当前页面和滚动位置', async () => {
    const h = setup(), b = bar(h);
    const post = { id: 'published', title: '新主题', body: '正文', author: 'player', expanded: true, replyCount: 0 };
    h.data.set(h.storage.key(b.id, 'post:' + post.id), structuredClone(post));
    const notice = { textContent: '' };
    h.forum.$ = () => notice;
    Object.assign(h.forum, { bar: b, mode: 'bar', route: 1, page: 1 });
    h.storage.recent = async () => [];
    h.model.simulate = async () => ({
        replies: [{ author: 'm0', parent: null, text: '吧友回复', alias: 'r0' }],
        speakers: [{ id: b.members[1].id, alias: 'm0' }]
    });
    let rendered = 0, refreshed = 0;
    h.forum.refreshReplyBadge = async () => { refreshed++; };
    h.forum.render = async () => {
        rendered++;
        const saved = await h.storage.get(b.id, 'post:' + post.id);
        assert.equal(saved.replyCount, 1);
        assert.equal(saved.generatedReplies, true);
    };
    await h.forum.simulate({ parent: null }, b, post);
    assert.equal(rendered, 1);
    assert.equal(refreshed, 1);
    assert.equal(h.forum.mode, 'bar');
    assert.equal(h.forum.post, null);
    assert.equal(h.forum.page, 1);
});
test('探索页显示论坛未读回复数，旧查询不能覆盖读完后的角标', async () => {
    const h = setup(), b = bar(h);
    let hidden = true, label, finishOld;
    const badge = { textContent: '', classList: { toggle(_class, value) { hidden = value; } } };
    const entry = { setAttribute(_name, value) { label = value; } };
    h.forum.$ = (id) => id === 'explore-forum-unread-dot' ? badge : entry;
    const bars = [b];
    h.storage.list = async () => bars;
    h.storage.unreadReplies = async (input) => {
        assert.equal(input, bars);
        return 3;
    };
    await h.forum.refreshReplyBadge();
    assert.equal(badge.textContent, '3');
    assert.equal(hidden, false);
    assert.match(label, /3 条未读回复/);
    let startOld;
    const started = new Promise((resolve) => { startOld = resolve; });
    h.storage.unreadReplies = () => new Promise((resolve) => { finishOld = resolve; startOld(); });
    const old = h.forum.refreshReplyBadge();
    await started;
    h.storage.unreadReplies = async () => 0;
    await h.forum.refreshReplyBadge();
    finishOld(3);
    await old;
    assert.equal(badge.textContent, '');
    assert.equal(hidden, true);
    assert.equal(label, '兴趣论坛');
});
test('卡片空白区与标题同路由，保留置顶、作者和搜索命中楼层的入口', () => {
    const h = setup(), calls = [];
    h.forum.action = async (...args) => { calls.push(args); };
    h.forum.read = async (...args) => { calls.push(args); };
    const click = ({ primary, child, interactive = false }) => {
        const card = { querySelector: () => ({ dataset: primary }) };
        const target = { closest(selector) {
            if (selector === '[data-forum]') return child && { dataset: child };
            if (selector === '.forum-link-card') return card;
            if (selector.startsWith('a, button')) return interactive ? {} : null;
            return null;
        } };
        h.forum.handleBodyClick({ target });
    };
    const bar = { forum: 'bar', id: 'bar' }, post = { forum: 'post', id: 'post' };
    click({ primary: bar });
    click({ primary: bar, child: { forum: 'up', id: bar.id }, interactive: true });
    click({ primary: post });
    click({ primary: post, child: { forum: 'member', id: 'author' }, interactive: true });
    click({ primary: { forum: 'profile-post', id: 'post', row: 'row', sequence: '52', bar: 'bar' } });
    click({ primary: post, interactive: true });
    h.ctx.document.getSelection = () => ({ type: 'Range', containsNode: () => true });
    click({ primary: post });
    assert.deepEqual(calls, [
        ['bar', 'bar'], ['up', 'bar'], ['post', 'post'], ['member', 'author'], ['post', 'row', 52, 'bar']
    ]);
});
test('创建或重复加入都是在首页显示吧，只有新吧调用生成', async () => {
    const h = setup();
    const surface = { style: { display: 'flex' }, textContent: '' };
    h.forum.$ = () => surface;
    h.forum.mode = 'home';
    h.forum.route = 1;
    h.forum.inputForm = async () => ({ name: '新主题吧', description: '' });
    h.forum.enter = () => assert.fail('加入后直接进入了吧');
    let calls = 0, renders = 0;
    h.model.initialize = async () => {
        calls++;
        return { culture: '交流', activity: 'low', members: [], projects: [], relations: [], posts: [] };
    };
    h.forum.render = async () => {
        renders++;
        assert.equal((await h.storage.list())[0].name, '新主题吧');
    };
    await h.forum.joinDialog();
    await h.forum.joinDialog();
    assert.equal(calls, 1);
    assert.equal(renders, 1);
    assert.equal(h.forum.mode, 'home');
    assert.equal(h.forum.route, 1);
    assert.equal(h.forum.bar, null);
});
test('正文最多并行三帖，重复请求合并，换页和吧版本更新不影响其他帖保存', async () => {
    const h = setup(), b = bar(h);
    const seed = (id) => ({
        id, title: id, summary: '摘要', author: b.members[1].id, createdAt: 1,
        lastAt: 2, historyCount: 1, replyCount: 1, expanded: false
    });
    const ids = ['one', 'two', 'three', 'four'];
    const postKey = (id) => h.storage.key(b.id, 'post:' + id);
    ids.forEach((id) => h.data.set(postKey(id), seed(id)));
    const node = { style: { display: 'flex' }, textContent: '' };
    const toasts = [];
    h.ctx.Toast = { show: (message, options) => toasts.push([message, options.icon]) };
    h.forum.$ = () => node;
    h.forum.render = async () => {};
    Object.assign(h.forum, { bar: b, mode: 'post', route: 0, busy: true });

    // ★ 模拟多个实际在途模型请求，手动控制返回顺序和切页时机。
    const requests = new Map(), started = new Map();
    ids.forEach((id) => {
        started.set(id, new Promise((resolve) => requests.set(id, { start: resolve, calls: 0 })));
    });
    h.model.expand = async (_settings, _bar, post) => {
        const request = requests.get(post.id);
        request.calls++;
        request.start();
        return new Promise((resolve) => {
            request.finish = () => resolve({
                body: '正文 ' + post.id,
                speakers: [{ id: b.members[1].id, alias: 'm0' }],
                replies: [{ author: 'm0', parent: null, text: '历史回复', alias: 'r0' }]
            });
        });
    };
    const load = (id) => {
        h.forum.post = seed(id);
        h.forum.route++;
        return h.forum.loadPost();
    };
    const first = load('one');
    await load('one');
    const second = load('two'), third = load('three');
    await Promise.all(ids.slice(0, 3).map((id) => started.get(id)));
    await load('four');
    assert.deepEqual(toasts.at(-1), ['最多同时加载3处帖子', 'triangle-exclamation-point']);
    assert.equal(requests.get('one').calls, 1);
    assert.equal(requests.get('four').calls, 0);
    await assert.rejects(h.storage.beginPostExpansion(b, 'four'), /最多同时加载3处帖子/);
    await assert.rejects(h.storage.beginPostExpansion(b, 'one'), /另一个页面加载/);

    await h.storage.update(b, (current) => { current.paused = true; });
    requests.get('two').finish();
    await second;
    assert.equal(h.forum.post.id, 'four');
    const fourth = load('four');
    await started.get('four');
    h.data.delete(postKey('three'));
    requests.get('three').finish();
    requests.get('one').finish();
    await Promise.all([third, first]);
    assert.equal(h.forum.post.id, 'four');
    requests.get('four').finish();
    await fourth;
    assert.equal(h.forum.post.body, '正文 four');
    assert.equal(h.data.has(postKey('three')), false);
    for (const id of ['one', 'two', 'four']) {
        assert.equal(h.data.get(postKey(id)).generatedReplies, true);
        assert.equal(h.data.get(h.storage.key(b.id, `reply:${id}:0000000000`)).text, '历史回复');
    }
    assert.equal(h.data.get(h.storage.key(b.id)).version, b.version + 1);
    assert.equal(h.data.has(h.storage.expansionSlotsKey), false);
    assert.equal(h.forum.loadingPosts.size, 0);
});
test('正文在途时撤销角色权限，结果不入库且释放名额', async () => {
    const h = setup(), b = bar(h), member = b.members[1];
    const post = { id: 'seed', author: member.id, expanded: false, historyCount: 0 };
    const key = h.storage.key(b.id, 'post:' + post.id);
    h.data.set(key, structuredClone(post));
    const node = { style: { display: 'flex' }, textContent: '' };
    h.forum.$ = () => node;
    h.forum.render = async () => {};
    Object.assign(h.forum, { bar: b, mode: 'post', post, route: 1 });
    h.model.expand = async () => {
        await h.storage.update(b, (saved) => { saved.links[member.id].enabled = false; });
        return { body: '迟到的正文', replies: [], speakers: [{ id: member.id, alias: 'op' }] };
    };
    await h.forum.loadPost();
    assert.equal(h.data.get(key).expanded, false);
    assert.match(node.textContent, /参与权限已变化/);
    assert.equal(h.data.has(h.storage.expansionSlotsKey), false);
});
test('命中的回复必须指向本次发言，0% 的续写过滤掉直接回复玩家的分支', async () => {
    const h = setup(), b = bar(h);
    const post = { title: '主题', body: '正文', author: 'player' };
    const row = { id: 'my-reply', text: '玩家的新楼层', author: 'player', parent: null };
    const old = { id: 'other-reply', text: '吧友的旧发言', author: b.members[1].id, parent: null };
    let responseParent = row.id;
    h.model.request = async () => ({ replies: [{ text: '模型回复', parent: responseParent }] });
    const target = { parent: row.id };
    const direct = await h.model.simulate({}, b, post, [old, row], target);
    assert.equal(direct.replies[0].parent, row.id);
    responseParent = old.id;
    await assert.rejects(h.model.simulate({}, b, post, [old, row], target), /本次的发言/);
    const ambient = await h.model.simulate({ replyProbability: 0 }, b, post, [old, row]);
    assert.equal(ambient.replies[0].parent, old.id);
    responseParent = null;
    const muted = await h.model.simulate({ replyProbability: 0 }, b, post, [old, row]);
    assert.equal(muted.replies.length, 0);
});
test('楼层与楼中楼连续编号，批次按接收方独立保存', () => {
    const h = setup(),
        b = bar(h),
        m = b.members[1],
        second = h.engine.member({ name: '第二人', persona: '人物' }, Date.now());
    b.members.push(second);
    b.links[second.id] = { contactId: 'cid2', enabled: true };
    h.ctx.STATE.contacts.push({ id: 'cid2' });
    const p = { id: 'post', title: '测试', author: m.id, createdAt: Date.now(), lastAt: Date.now(), replyCount: 0 };
    const records = new Map();
    h.forum.writeReplies(
        b,
        p,
        [
            { author: 'a', text: '正文', alias: 'r0', parent: null },
            { author: 'b', text: '回应', alias: 'r1', parent: 'r0' }
        ],
        [
            { alias: 'a', id: m.id },
            { alias: 'b', id: second.id }
        ],
        { put: (v, k) => records.set(k, v) },
        []
    );
    const rows = [...records].filter(([k]) => k.includes(':reply:')).map(([, v]) => v);
    assert.equal(rows[0].floor, 2);
    assert.equal(rows[1].parent, rows[0].id);
    assert.equal(rows[1].floor, null);
    assert.equal([...records.keys()].filter((k) => k.includes(':batch:')).length, 3);
});
test('只为直接回复玩家的已保存发言记录通知，读到旧位置时仍保留后来的一条', async () => {
    const h = setup(), b = bar(h), member = b.members[1];
    const p = { id: 'my-post', title: '我的主题', author: 'player', createdAt: Date.now(), lastAt: Date.now(), replyCount: 0 };
    const speakers = [{ alias: 'my', id: 'player' }, { alias: 'friend', id: member.id }];
    const store = { put: (value, key) => h.data.set(key, structuredClone(value)) };
    h.forum.writeReplies(b, p, [
        { author: 'my', text: '玩家自己的回复', alias: 'r0', parent: null },
        { author: 'friend', text: '回复主题', alias: 'r1', parent: null },
        { author: 'friend', text: '回复玩家楼层', alias: 'r2', parent: 'r0' },
        { author: 'friend', text: '回复其他吧友', alias: 'r3', parent: 'r1' }
    ], speakers, store, []);
    assert.equal(b.noticeSequence, 2);
    const notices = [...h.data].filter(([key]) => key.startsWith(h.storage.key(b.id, 'notice:'))).map(([, row]) => row);
    assert.deepEqual(notices.map((row) => row.excerpt), ['回复主题', '回复玩家楼层']);
    const indexedReply = h.data.get(h.storage.key(b.id, 'reply:my-post:0000000002'));
    assert.equal(notices[1].id, indexedReply.id);
    assert.equal(notices[1].sequence, indexedReply.sequence);
    const initial = structuredClone(b);
    h.forum.writeReplies(b, p, [{ author: 'friend', text: '晚到的回帖', alias: 'r0', parent: null }], speakers, store, []);
    store.put(b, h.storage.key(b.id));
    await h.storage.markRepliesSeen([initial]);
    assert.equal(await h.storage.unreadReplies([b]), 1);
    h.data.delete(h.storage.key(b.id, 'notice:000000000003'));
    assert.equal(await h.storage.unreadReplies([b]), 0, '删除通知后不把序号空洞算作未读');
    await h.storage.markRepliesSeen([b]);
    await h.storage.markRepliesSeen([initial]);
    assert.equal(await h.storage.unreadReplies([b]), 0);
});
test('单帖清回复或删除只清本帖记录和通知，旧生成快照不能写回', async () => {
    const h = setup(), b = bar(h);
    const post = { id: 'target', expanded: true, body: '保留正文', createdAt: 1, lastAt: 2, replyCount: 1 };
    const key = (tail) => h.storage.key(b.id, tail);
    for (const [tail, value] of [
        ['post:target', post], ['post:other', { id: 'other' }],
        ['reply:target:0000000000', { id: 'old-reply', postId: 'target', author: 'player', createdAt: 2, sequence: 0, text: '目标' }],
        ['reply:other:0000000000', { id: 'other-reply', postId: 'other', author: 'player', createdAt: 2, sequence: 0, text: '另一个帖子' }],
        ['batch:legacy', { id: 'member:old-reply' }], ['batch:new', { postId: 'target' }], ['batch:other', { postId: 'other' }],
        ['notice:000000000001', { postId: 'target' }], ['notice:000000000002', { postId: 'other' }],
        ['op:reply:target', { owner: 'old-request' }]
    ]) h.data.set(key(tail), structuredClone(value));
    assert.equal(await h.storage.authorReplyCount(b, 'player'), 2);
    const updated = await h.storage.removePostContent(b, post, false);
    const saved = h.data.get(key('post:target'));
    assert.equal(saved.body, post.body);
    assert.equal(saved.replyCount, 0);
    assert.equal(saved.generatedReplies, false);
    assert.equal(h.data.has(key('reply:target:0000000000')), false);
    assert.equal(h.data.has(key('batch:legacy')), false);
    assert.equal(h.data.has(key('batch:new')), false);
    assert.equal(h.data.has(key('notice:000000000001')), false);
    assert.equal(h.data.has(key('op:reply:target')), false);
    assert.deepEqual(Array.from(await h.storage.authorReplies(updated, 'player'), (row) => row.id), ['other-reply']);
    await assert.rejects(h.storage.update(b, () => assert.fail('旧版本仍可写入')), /存档已变化/);
    await h.storage.removePostContent(updated, saved, true);
    assert.equal(h.data.has(key('post:target')), false);
    for (const tail of ['post:other', 'reply:other:0000000000', 'batch:other', 'notice:000000000002'])
        assert.equal(h.data.has(key(tail)), true);
});
test('单吧开关独立控制能否为联系人记录私聊背景', () => {
    const h = setup(),
        b = bar(h),
        m = b.members[1],
        records = [];
    b.links[m.id].enabled = false;
    h.forum.addBatch(b, { title: '旧主题', author: m.id }, { id: 'r', author: 'player', text: '玩家发言' }, [], {
        put: (v) => records.push(v)
    });
    assert.equal(records.length, 0);
});
test('三轮表：重生成与失败不多扣，新批次独立持续，第四轮无旧背景', async () => {
    const h = setup(),
        b = bar(h),
        mid = b.members[1].id,
        key = 'TW_FORUM_V1:bar:batch:A';
    h.data.set(key, {
        id: 'A',
        barId: 'bar',
        memberId: mid,
        contactId: 'cid',
        text: 'A内容',
        createdAt: 1,
        remaining: 3,
        consumed: []
    });
    let one = await h.context.context('cid', 'one');
    await h.context.consume(one);
    await h.context.consume(one);
    assert.equal(h.data.get(key).remaining, 2);
    one = await h.context.context('cid', 'one');
    assert.ok(one.prompt.includes('A内容'));
    assert.equal(h.data.get(key).remaining, 2);
    const two = await h.context.context('cid', 'two');
    assert.equal(h.data.get(key).remaining, 2);
    await h.context.consume(two);
    assert.equal(h.data.get(key).remaining, 1);
    h.data.set('TW_FORUM_V1:bar:batch:B', {
        ...h.data.get(key),
        id: 'B',
        text: 'B内容',
        createdAt: 2,
        remaining: 3,
        consumed: []
    });
    const three = await h.context.context('cid', 'three');
    await h.context.consume(three);
    assert.equal(h.data.get(key).remaining, 0);
    const reroll = await h.context.context('cid', 'three');
    assert.ok(reroll.prompt.includes('A内容'));
    const four = await h.context.context('cid', 'four');
    assert.ok(!four.prompt.includes('A内容'));
    assert.ok(four.prompt.includes('B内容'));
    b.links[mid].enabled = false;
    h.data.set(h.storage.key(b.id), structuredClone(b));
    assert.equal(await h.context.context('cid', 'three'), null);
});
test('没有论坛来源时零写入，0轮关闭，快照只存引用', async () => {
    const h = setup();
    assert.equal(await h.context.context('cid', 'one'), null);
    assert.equal(h.data.size, 0);
    const b = bar(h);
    h.data.set('TW_FORUM_V1:bar:batch:A', {
        id: 'A',
        barId: 'bar',
        memberId: b.members[1].id,
        contactId: 'cid',
        text: '秘密原文',
        createdAt: 1,
        remaining: 3,
        consumed: []
    });
    await h.context.context('cid', 'one');
    assert.ok(!JSON.stringify(h.data.get('TW_FORUM_V1:turn:cid:one')).includes('秘密原文'));
    h.ctx.CONFIG.FORUM_INJECT_COUNT = 0;
    assert.equal(await h.context.context('cid', 'two'), null);
});
test('已有绑定时普通写入不取联系人，仅关联发言者使用事务内最新联系人校验', async () => {
    const h = setup(), b = bar(h);
    const atomic = h.storage.atomic;
    const reads = [];
    h.storage.atomic = (keys, change) => {
        reads.push([...keys]);
        return atomic(keys, change);
    };
    const changed = await h.storage.update(b, (saved) => { saved.paused = true; });
    assert.deepEqual(reads[0], [h.storage.key(b.id)]);
    assert.equal(h.forum.speakerContactKeys(b, [{ id: 'player' }]).length, 0);

    // ★ 模拟另一页删掉联系人，本页内存里仍有旧角色。模型结果必须回滚。
    h.data.set('contacts', []);
    const speakers = [{ id: b.members[1].id }];
    await assert.rejects(h.storage.update(changed, (latest, _store, values) => {
        h.forum.checkSpeakers(latest, speakers, values);
    }, h.forum.speakerContactKeys(changed, speakers)), /参与权限已变化/);
    assert.deepEqual(reads[1], [h.storage.key(b.id), 'contacts']);
    assert.equal(h.data.get(h.storage.key(b.id)).version, changed.version);
});

test('旧发言补索引后按作者分页，全文搜索命中摘要之外，清吧同时清除索引', async () => {
    const h = setup(), b = bar(h), member = b.members[1].id;
    const posts = [{ id: 'a', title: '旧帖', expanded: true }, { id: 'b', title: '新帖', expanded: true }];
    for (const post of posts) h.data.set(h.storage.key(b.id, 'post:' + post.id), post);
    const rows = [
        { id: 'older', postId: 'a', sequence: 0, createdAt: 10, author: 'player', text: '较早' },
        { id: 'latest', postId: 'b', sequence: 0, createdAt: 20, author: 'player', text: '较晚' },
        { id: 'member', postId: 'b', sequence: 1, createdAt: 21, author: member, text: '正文'.repeat(120) + '末尾关键词' }
    ];
    for (const row of rows) h.data.set(h.storage.replyKey(b.id, row.postId, row.sequence), row);
    h.ctx.App.matchesSearch = (text, keyword) => text.includes(keyword);
    h.storage.scanReplies = () => assert.fail('个人主页不应逐帖扫楼');
    assert.equal(await h.storage.authorReplyCount(b, member), 1);
    const activity = await h.forum.myActivity([b], 'replies', 1, () => true);
    assert.deepEqual(Array.from(activity, ({ reply, post }) => [reply.id, post.title]), [['latest', '新帖'], ['older', '旧帖']]);
    assert.equal((await h.storage.authorReplies(b, 'player', 1))[0].id, 'latest');
    const results = await h.forum.memberReplyActivity(b, member, posts, '末尾关键词', 1, () => true);
    assert.equal(results.hits, 1);
    assert.equal(results.items[0].reply.excerpt.includes('末尾关键词'), false);
    assert.equal(results.items[0].text, rows[2].text);
    assert.equal([...h.data.keys()].filter((key) => h.storage.isLocalOnlyKey(key)).length, 4);
    await h.storage.clearPosts(b);
    assert.equal(await h.storage.authorReplyCount(b, member), 0);
    assert.equal((await h.storage.authorReplies(b, 'player')).length, 0);
});

test('失效的空私聊快照不启动写事务或清理聊天历史', async () => {
    const h = setup();
    h.storage.atomic = () => assert.fail('空快照不应启动事务');
    h.context.prune = () => assert.fail('空快照不应清理聊天历史');
    await h.context.consume({ turnId: 'old', contactId: 'cid', items: [] });
});

test('20个独立本地SVG头像及8张既有封面均在发布清单', () => {
    const manifest = fs.readFileSync('publish-files.txt', 'utf8');
    const distinct = new Set();
    for (let i = 1; i <= 20; i++) {
        const name = `assets/forum/avatar-${String(i).padStart(2, '0')}.svg`,
            svg = fs.readFileSync(name, 'utf8');
        assert.ok(svg.includes('viewBox="0 0 256 256"'));
        assert.ok(!svg.includes('<text'));
        assert.ok(manifest.includes(name));
        distinct.add(svg);
    }
    assert.equal(distinct.size, 20);
    for (let i = 1; i <= 8; i++)
        assert.ok(fs.existsSync(`assets/images/moments-cover-${String(i).padStart(2, '0')}.webp`));
});

test('实际单吧导出导入往返排除私人资料，冻结保留原帖时间且不调用模型', async () => {
    const h = setup(),
        b = bar(h),
        m = b.members[1];
    m.kind = 'contact';
    m.customAvatar = 'data:image/png;base64,private';
    const post = {
        id: 'post',
        author: m.id,
        title: '封存',
        body: '正文',
        expanded: true,
        createdAt: Date.now() - 200000,
        lastAt: Date.now() - 200000,
        replyCount: 0,
        historyCount: 0
    };
    h.data.set(h.storage.key(b.id), b);
    h.data.set(h.storage.key(b.id, 'post:post'), post);
    h.storage.snapshot = async (id) =>
        Object.fromEntries(
            [...h.data]
                .filter(([k]) => k.startsWith(h.storage.key(id, '')))
                .map(([k, v]) => [k.slice(h.storage.key(id, '').length), structuredClone(v)])
        );
    let blob,
        downloaded = false;
    h.ctx.URL = {
        createObjectURL(value) {
            blob = value;
            return 'blob:test';
        },
        revokeObjectURL() {}
    };
    h.ctx.document.createElement = () => ({
        click() {
            downloaded = true;
        }
    });
    await h.forum.exportBar(b.id);
    assert.ok(downloaded);
    const exported = JSON.parse(await blob.text());
    assert.ok(!JSON.stringify(exported).includes('cid'));
    assert.ok(!JSON.stringify(exported).includes('data:image'));
    assert.ok(!JSON.stringify(exported).includes('contactId'));
    assert.equal(exported.records.meta.members[1].kind, 'local');
    h.forum.validateImport(exported);
    h.forum.$ = () => ({ value: '' });
    h.forum.chooseRestore = async () => 'freeze';
    h.forum.render = async () => {};
    await h.forum.importFile({ size: 1000, text: async () => JSON.stringify(exported) });
    const restored = [...h.data].filter(([k, v]) => k.endsWith(':meta') && v.id !== 'bar').map(([, v]) => v)[0];
    assert.ok(restored);
    assert.notEqual(restored.instance, b.instance);
    assert.ok(restored.settledAt >= b.settledAt);
    assert.equal(restored.links[m.id].contactId, 'cid');
    assert.equal(restored.links[m.id].enabled, false);
    const restoredPost = h.data.get(h.storage.key(restored.id, 'post:post'));
    assert.equal(restoredPost.createdAt, post.createdAt);
});
test('种子首次展开严格保留历史回复数，撤销联系人不发送公开人设', async () => {
    const h = setup(),
        b = bar(h),
        m = b.members[1];
    let calls = 0;
    h.ctx.API.chat = async () => {
        calls++;
        return JSON.stringify({ body: '历史正文', replies: [] });
    };
    const p = { id: 'seed', author: m.id, title: '旧帖', summary: '公开梗概', historyCount: 1 };
    await assert.rejects(h.model.expand({ preset: '独立' }, b, p));
    assert.equal(calls, 1);
    b.links[m.id].enabled = false;
    await assert.rejects(h.model.expand({ preset: '独立' }, b, p));
    assert.equal(calls, 1);
});
test('动态事件拒绝重复目标，零活动合法，发言人数不足时不补人或重复发言', async () => {
    const h = setup(),
        b = bar(h);
    const p = { id: 'post', author: b.members[1].id, title: '主题', body: '正文', expanded: true };
    h.ctx.API.chat = async () =>
        JSON.stringify({
            events: [
                { type: 'reply', post: 'p0', replies: [{ text: '第一批' }] },
                { type: 'reply', post: 'p0', replies: [{ text: '第二批' }] }
            ]
        });
    await assert.rejects(h.model.events(h.forum.settings, b, [p], new Map([['post', []]])), /重复/);
    h.ctx.API.chat = async () => JSON.stringify({ events: [] });
    assert.equal((await h.model.events(h.forum.settings, b, [], new Map())).events.length, 0);
    h.ctx.API.chat = async () =>
        JSON.stringify({
            replies: [
                { author: 'm0', text: '一' },
                { author: 'm0', text: '二' }
            ],
            passerby: null
        });
    await assert.rejects(h.model.simulate(h.forum.settings, b, p, []), /需要 1 条/);
});

// ★ 同一份程序名单贯穿提示词、校验和落库。模型只有正文和回复目标的选择权。
test('续楼和手动刷新各请求一次，按加权名单逐条绑定，禁止换人和重复标题', async () => {
    const h = setup(), b = bar(h), settings = h.forum.settings;
    for (let i = 0; i < 12; i++)
        b.members.push(h.engine.member({ name: '花友' + i, persona: '爱养花' }, Date.now()));
    let calls = 0;
    h.ctx.API.chat = async (messages) => {
        calls++;
        const { speakers } = JSON.parse(messages[1].content);
        assert.ok(speakers.length >= 3 && speakers.length <= 5);
        return JSON.stringify({ title: '新花盆', body: '买了花盆', replies: speakers.map((s, i) =>
            ({ text: s.name, parent: i === 1 ? 'r0' : null })) });
    };
    const post = { title: '花盆', author: 'player', body: '哪种好' };
    const result = await h.model.simulate(settings, b, post, []);
    assert.equal(new Set(result.speakers.map((s) => s.id)).size, result.replies.length);
    result.replies.forEach((r, i) => {
        assert.equal(r.author, result.speakers[i].alias);
        assert.equal(r.text, result.speakers[i].name);
    });
    assert.throws(() => h.model.plannedReplies([{ author: 'm1', text: '抢话' }], [{ alias: 'm0' }]), /顺序/);
    const fresh = await h.model.refresh(settings, b, [post]);
    assert.equal(fresh.events[0].replies.length, fresh.speakers.length - 1);
    assert.equal(calls, 2);
    await assert.rejects(h.model.refresh(settings, b, [{ title: '新花盆' }]), /重复/);
});

test('零回复种子只生成主楼，旧七层种子精确还原，数量和类型报错分开', async () => {
    const h = setup(), b = bar(h);
    for (let i = 0; i < 8; i++) b.members.push(h.engine.member({ name: '老友' + i, persona: '养花' }, Date.now()));
    const p = { author: b.members[1].id, title: '旧帖', historyCount: 0 };
    h.ctx.API.chat = async (messages) => {
        assert.equal(JSON.parse(messages[1].content).speakers.length, 0);
        assert.match(messages[0].content, /"replies":\[\]/);
        return '{"body":"主楼"}';
    };
    assert.equal((await h.model.expand(h.forum.settings, b, p)).replies.length, 0);
    p.historyCount = 7;
    h.ctx.API.chat = async () => JSON.stringify({ body: '主楼', replies: Array(7).fill({ text: '赞同' }) });
    assert.equal((await h.model.expand(h.forum.settings, b, p)).replies.length, 7);
    assert.throws(() => h.model.plannedReplies({}, []), /数组/);
    assert.throws(() => h.model.plannedReplies([{}], []), /需要 0 条.*1 条/);
});

test('归纳建议字数不截断，论坛只发送用户确认的本吧资料', async () => {
    const h = setup(), b = bar(h), summary = '花'.repeat(2600) + '完整结尾';
    h.ctx.API.chat = async () => JSON.stringify({ nickname: '种花的', persona: summary });
    const profile = await h.model.summarizePersona(h.forum.settings, '私有设定');
    assert.equal(profile.nickname, '种花的');
    assert.equal(profile.persona, summary);
    h.ctx.API.chat = async () => JSON.stringify({ nickname: '', persona: summary });
    await assert.rejects(h.model.summarizePersona(h.forum.settings, '私有设定'));
    assert.equal(h.engine.member({ name: '网友', persona: summary }, Date.now(), Math.random, 'contact').persona, summary);
    Object.assign(h.ctx.STATE.contacts[0], { prompt: '私有设定', personaSummary: '未经公开的归纳' });
    b.members[1].persona = summary;
    h.ctx.API.chat = async (messages) => {
        assert.doesNotMatch(messages[1].content, /私有设定|未经公开的归纳/);
        assert.equal(JSON.parse(messages[1].content).speakers[0].persona, summary);
        return '{"replies":[{"text":"好"}]}';
    };
    await h.model.simulate(h.forum.settings, b, { title: '问题', author: 'player' }, []);
});
