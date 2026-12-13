const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

// ★ 通过模拟响应与内存事务验证规则；测试不会连接任何 API。
function setup() {
    const data = new Map();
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
        const result = fn(values, { put: (v, k) => draft.set(k, structuredClone(v)), delete: (k) => draft.delete(k) });
        data.clear();
        for (const [k, v] of draft) data.set(k, v);
        return result;
    };
    storage.list = async () =>
        [...data].filter(([k]) => /^TW_FORUM_V1:[^:]+:meta$/.test(k)).map(([, v]) => structuredClone(v));
    const forum = get('Forum');
    forum.settings = { preset: '独立', enabledContacts: ['cid'] };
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
    h.forum.settings.enabledContacts = [];
    assert.throws(() => h.forum.checkSpeakers(b, [{ id: b.members[1].id }]));
});
test('楼层与楼中楼连续编号，批次按接收方独立保存', () => {
    const h = setup(),
        b = bar(h),
        m = b.members[1],
        second = h.engine.member({ name: '第二人', persona: '人物' }, Date.now());
    b.members.push(second);
    b.links[second.id] = { contactId: 'cid2', enabled: true };
    h.forum.settings.enabledContacts.push('cid2');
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
    await h.storage.markRepliesSeen([b]);
    await h.storage.markRepliesSeen([initial]);
    assert.equal(await h.storage.unreadReplies([b]), 0);
});
test('在全局取消参与后，仅有本吧勾选不能再为该联系人记录私聊背景', () => {
    const h = setup(),
        b = bar(h),
        m = b.members[1],
        records = [];
    h.forum.settings.enabledContacts = [];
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
    h.forum.settings.enabledContacts = [];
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
    await assert.rejects(h.model.expand({ preset: '独立', enabledContacts: ['cid'] }, b, p));
    assert.equal(calls, 1);
    await assert.rejects(h.model.expand({ preset: '独立', enabledContacts: [] }, b, p));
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
