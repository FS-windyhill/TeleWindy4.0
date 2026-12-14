const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// ★ 直接执行真实论坛调用与分页助手，使用内存数据验证手动刷新不干扰自动结算。
function setup() {
    let next = 0;
    const ctx = vm.createContext({
        console, structuredClone, Date, Math,
        document: { addEventListener() {} },
        CONFIG: { STORAGE_KEY: 'contacts' },
        STATE: { contacts: [] },
        ForumEngine: { id: () => 'new-' + ++next, participate() {} },
        ForumRules: require('../js/forum-rules.js'),
        App: { bindProbabilityPair() {} },
        ForumModel: {}
    });
    for (const file of ['js/forum-storage.js', 'js/forum.js']) vm.runInContext(fs.readFileSync(file, 'utf8'), ctx);
    const forum = vm.runInContext('Forum', ctx), storage = vm.runInContext('ForumStorage', ctx);
    return { ctx, forum, storage };
}

test('分页与搜索命中深层楼中楼时补齐跨页祖先，并归入同一根楼', async () => {
    const { forum, storage } = setup();
    const rows = Array.from({ length: 620 }, (_, sequence) => ({ id: 'r' + sequence, sequence, parent: null }));
    rows[270].parent = 'r10';
    rows[510].parent = 'r270';
    rows[600].parent = 'r510';
    rows[619].parent = 'r600';
    const reads = [];
    storage.replies = async (_id, _post, start, limit) => {
        reads.push(limit);
        return rows.slice(start, start + limit);
    };
    const visible = [rows[600], rows[619]];
    const context = await storage.replyContext('bar', 'post', visible);
    assert.deepEqual([...context.keys()].sort(), ['r10', 'r270', 'r510', 'r600', 'r619']);
    assert.ok(reads.every((limit) => limit === 250));
    const groups = forum.groupReplies(visible, context);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].root.id, 'r10');
    assert.deepEqual(Array.from(groups[0].rows, (row) => row.id), ['r270', 'r510', 'r600', 'r619']);
    let readsAfterCancel = 0;
    storage.replies = async () => { readsAfterCancel++; return []; };
    await storage.replyContext('bar', 'post', visible, () => false);
    assert.equal(readsAfterCancel, 0);
});

test('看帖 Markdown 缓存只复用完全相同的原文，等长修改仍重新净化', () => {
    const { ctx, forum } = setup();
    let parses = 0;
    ctx.parseCustomMarkdown = (text, options) => {
        assert.equal(options.forumPost, true);
        parses++;
        return '<p>' + text + '</p>';
    };
    assert.equal(forum.renderMarkdown('第一段', ''), '<p>第一段</p>');
    assert.equal(forum.renderMarkdown('第一段', ''), '<p>第一段</p>');
    assert.equal(forum.renderMarkdown('第二段', ''), '<p>第二段</p>');
    assert.equal(parses, 2);
});

test('看帖局部更新保留主楼和未变回复，加载失败可原地重试', () => {
    const { ctx, forum } = setup();
    const nodes = [];
    const root = {
        get firstChild() { return nodes[0] ?? null; },
        replaceChildren() { nodes.splice(0); },
        insertBefore(node, anchor) {
            if (nodes.includes(node)) node.remove();
            nodes.splice(anchor ? nodes.indexOf(anchor) : nodes.length, 0, node);
        }
    };
    ctx.document.createElement = () => ({
        content: {},
        set innerHTML(html) {
            this.content.firstElementChild = {
                html, attributes: new Map(),
                get nextSibling() { return nodes[nodes.indexOf(this) + 1] ?? null; },
                setAttribute(name, value) { this.attributes.set(name, value); },
                removeAttribute(name) { this.attributes.delete(name); },
                remove() { nodes.splice(nodes.indexOf(this), 1); }
            };
        }
    });
    ctx.App.escapeHtml = String;
    const bar = { id: 'bar', instance: 'i' }, id = 'post';
    Object.assign(forum, { mode: 'post', post: { id } });
    const key = forum.postLoadKey(bar, id);
    const parts = new Map([['main', '<article>主楼</article>'], ['load', forum.loadPostButton(id, false)]]);
    forum.renderPostParts(root, key, parts);
    const [main, load] = nodes;
    forum.updatePostLoading(bar, id, true);
    assert.equal(load.disabled, true);
    assert.equal(load.attributes.get('aria-busy'), 'true');
    forum.updatePostLoading(bar, id, false);
    assert.equal(load.disabled, false);
    assert.equal(load.attributes.has('aria-busy'), false);

    parts.delete('load');
    parts.set('reply:a', '<article>旧回复</article>');
    parts.set('reply:b', '<article>另一条回复</article>');
    forum.renderPostParts(root, key, parts);
    const [, first, second] = nodes;
    parts.set('reply:b', '<article>另一条回复及楼中楼</article>');
    forum.renderPostParts(root, key, parts);
    assert.equal(nodes[0], main);
    assert.equal(nodes[1], first);
    assert.notEqual(nodes[2], second);
    assert.equal(nodes.length, 3);
});

test('暂停时手动刷新可重复生成，含未展开标题去重且不推进自动结算时间', async () => {
    const { ctx, forum, storage } = setup();
    const notice = { textContent: '' };
    let saved = { id: 'bar', instance: 'i', version: 1, paused: true, settledAt: 123, links: {},
        members: [{ id: 'speaker', days: [] }], projects: [], relations: [] };
    let rendered = 0, calls = 0, released = 0;
    const written = [];
    forum.bar = structuredClone(saved);
    forum.settings = { enabledContacts: [] };
    forum.route = 1;
    forum.$ = () => notice;
    forum.render = async () => rendered++;
    forum.report = (error) => { throw error; };
    storage.posts = async () => Array.from({ length: 25 }, (_, i) => ({ id: 'p' + i, title: '旧帖' + i, expanded: false, createdAt: i }));
    storage.lease = async () => ({ key: 'lock', owner: 'owner' });
    storage.release = async () => released++;
    storage.update = async (bar, change) => {
        assert.equal(bar.version, saved.version);
        const draft = structuredClone(saved);
        change(draft, { put: (row) => written.push(structuredClone(row)) }, { lock: { owner: 'owner' } });
        draft.version++;
        saved = draft;
        return structuredClone(saved);
    };
    ctx.ForumModel.refresh = async (_settings, _bar, posts) => {
        calls++;
        assert.equal(posts.length, 20);
        assert.equal(posts[0].title, '旧帖24');
        assert.equal(posts[19].expanded, false);
        return { speakers: [{ id: 'speaker', alias: 'm0' }], events: [{ type: 'new', author: 'm0', title: '新帖', body: '正文', replies: [] }] };
    };
    await forum.catchup();
    assert.equal(calls, 0);
    await forum.catchup(true);
    await forum.catchup(true);
    assert.equal(calls, 2);
    assert.equal(rendered, 2);
    assert.equal(released, 2);
    assert.equal(saved.paused, true);
    assert.equal(saved.settledAt, 123);
    assert.equal(written.filter((row) => row.title === '新帖').length, 2);
    forum.busy = true;
    await forum.catchup(true);
    assert.equal(calls, 2);
});

// ★ 子页只模拟 DOM 边界，执行真实监听器与表单提交，覆盖异步返回和草稿隔离。
function contactPage(env, options = {}) {
    const { ctx, forum } = env;
    const contact = options.contact || { id: 'c', name: '角色', prompt: '完整设定', forumNickname: '旧网名', personaSummary: '原归纳' };
    const fields = new Map(Object.entries(options.fields || { enabled: 'on', publicPersona: '原公开设定' }));
    const draft = { summaryOnly: true, publicPersona: fields.get('publicPersona') || '', ...options.draft };
    const nodes = new Map();
    const node = (selector) => {
        if (!nodes.has(selector)) nodes.set(selector, { listeners: {}, value: '', hidden: true,
            focus() {}, scrollIntoView() {}, addEventListener(type, fn) { this.listeners[type] = fn; } });
        return nodes.get(selector);
    };
    node('#edit-persona-summary').value = draft.personaSummary ?? contact.personaSummary ?? '';
    node('[name=forumNickname]').value = draft.forumNickname ?? contact.forumNickname ?? '';
    const publicPersona = node('[name=publicPersona]');
    Object.defineProperty(publicPersona, 'value', { get: () => fields.get('publicPersona'), set: value => fields.set('publicPersona', value) });
    let saved;
    const editor = { isConnected: true, setAttribute() {}, remove() { this.isConnected = false; }, querySelector: node };
    const dialogEvents = new Map();
    const dialog = { open: true, appendChild() {}, addEventListener(type, fn) { dialogEvents.set(type, fn); }, removeEventListener(type) { dialogEvents.delete(type); } };
    const preset = { value: options.preset ?? '当前论坛预设' };
    const parent = { querySelector: selector => selector === '[name=preset]' ? preset : { scrollTop: 1 } };
    ctx.document.createElement = () => editor;
    ctx.FormData = class { get(key) { return fields.get(key); } has(key) { return fields.has(key); } };
    ctx.confirm = () => true;
    forum.esc = String;
    forum.editContactSettings(dialog, parent, contact, options.noEntry ? null : ['member', {}],
        { persona: fields.get('publicPersona') }, draft, { focus() {} }, value => { saved = value; });
    return { editor, contact, dialog, dialogEvents, fields, preset, node, saved: () => saved,
        generate: () => node('#generate-persona-summary').listeners.click(),
        input(value) { node('#edit-persona-summary').value = value; node('#edit-persona-summary').listeners.input(); },
        save() { editor.onsubmit({ preventDefault() {} }); },
        cancel() { node('.cancel-btn').onclick(); } };
}

test('分吧页只填入总设置的统一昵称与完整人设，不能生成或改写另一份资料', () => {
    const { ctx, forum } = setup();
    const summary = '超长归纳😀'.repeat(200);
    const page = contactPage({ ctx, forum }, {
        contact: { forumNickname: '花间客', personaSummary: summary },
        draft: { summaryOnly: false }
    });
    page.node('.forum-contact-fill-summary').listeners.click();
    assert.equal(page.fields.get('publicPersona'), summary);
    assert.equal(page.node('[name=alias]').value, '花间客');
    assert.equal(page.node('#generate-persona-summary').listeners.click, undefined);
    page.save();
    assert.equal(page.saved().applyProfile, true);
    assert.equal(page.saved().summaryChanged, false);
    assert.equal(page.node('[role=alert]').hidden, true);
});

test('归纳可使用全局 API 或当前选中的预设，空设定或取消确认不调用', async () => {
    const env = setup();
    let calls = 0;
    const long = '完整生成😀'.repeat(400);
    env.ctx.ForumModel.summarizePersona = async (settings, prompt) => {
        calls++;
        assert.equal(settings.preset, calls === 1 ? '' : '新选预设');
        assert.equal(prompt, '完整设定');
        return { nickname: '苔痕', persona: long };
    };
    const page = contactPage(env, { preset: '' });
    await page.generate();
    assert.equal(calls, 1);
    page.preset.value = '新选预设';
    page.contact.prompt = '';
    await page.generate();
    assert.equal(calls, 1);
    page.contact.prompt = '完整设定';
    env.ctx.confirm = () => false;
    await page.generate();
    assert.equal(calls, 1);
    env.ctx.confirm = () => true;
    await page.generate();
    assert.equal(calls, 2);
    assert.equal(page.node('#edit-persona-summary').value, long);
    assert.equal(page.node('[name=forumNickname]').value, '苔痕');
    assert.equal(page.node('#persona-summary-count').textContent, `${Array.from(long).length} 字`);
    assert.equal(page.fields.get('publicPersona'), '原公开设定');
    assert.equal(page.contact.personaSummary, '原归纳');
});

test('归纳请求防重；手写、取消、离页、设定改变后丢弃迟到结果', async () => {
    for (const change of ['input', 'nickname', 'cancel', 'close', 'detach', 'prompt', 'value']) {
        const env = setup();
        let resolve, calls = 0;
        env.ctx.ForumModel.summarizePersona = () => { calls++; return new Promise(done => { resolve = done; }); };
        const page = contactPage(env);
        const pending = page.generate();
        assert.equal(page.node('#generate-persona-summary').disabled, true);
        await page.generate();
        assert.equal(calls, 1);
        if (change === 'input') page.input('手工内容');
        if (change === 'cancel') page.cancel();
        if (change === 'close') page.dialog.open = false;
        if (change === 'detach') page.editor.isConnected = false;
        if (change === 'prompt') page.contact.prompt = '新设定';
        if (change === 'value') page.node('#edit-persona-summary').value = '外部改写';
        if (change === 'nickname') page.node('[name=forumNickname]').value = '手写网名';
        const current = page.node('#edit-persona-summary').value;
        resolve({ nickname: '迟到网名', persona: '迟到归纳' });
        await pending;
        assert.equal(page.node('#edit-persona-summary').value, current, change);
        assert.equal(page.contact.personaSummary, '原归纳');
    }
});

test('总设置的统一资料可暂存和取消，分吧页不产生全局资料修改', () => {
    const env = setup();
    for (const summaryOnly of [true]) {
        const page = contactPage(env, { noEntry: true, fields: {}, draft: { summaryOnly } });
        page.input('仅归纳');
        page.save();
        assert.equal(page.saved().personaSummary, '仅归纳');
        assert.equal(page.saved().summaryChanged, true);
        assert.equal(page.saved().enabled, false);
        assert.equal(page.contact.personaSummary, '原归纳');
    }
    const page = contactPage(env);
    page.input('取消的内容');
    page.cancel();
    assert.equal(page.saved(), undefined);
    assert.equal(page.contact.personaSummary, '原归纳');
});

test('首页与本吧共用好友行，返回子页恢复已确认草稿，未编辑联系人不产生草稿', () => {
    for (const bar of [null, { links: {}, members: [] }]) {
        const { ctx, forum } = setup();
        const rows = [];
        const hint = { hidden: true };
        const list = { appendChild(row) { rows.push(row); } };
        const parent = { querySelector: selector => selector === '.forum-contact-list' ? list : hint };
        ctx.document.createElement = tag => ({ tagName: tag.toUpperCase(), setAttribute() {}, append(...children) { this.children = children; } });
        ctx.STATE.contacts = [
            { id: 'one', name: '第一人', avatar: '💬', personaSummary: '旧归纳' },
            { id: 'two', name: '第二人', avatar: 'assets/avatar.svg' }
        ];
        const opened = [];
        forum.editContactSettings = (_dialog, _parent, contact, _entry, _member, draft, _row, save) => opened.push({ contact, draft, save });
        const drafts = forum.configureContacts({ querySelector: () => parent }, bar);
        assert.equal(rows.length, 2);
        assert.equal(rows[0].className, 'forum-contact-row');
        assert.equal(rows[1].children[0].tagName, 'IMG');
        assert.equal(drafts.size, 0);
        rows[0].onclick();
        assert.equal(opened[0].draft.summaryOnly, !bar);
        assert.equal(opened[0].draft.personaSummary, '旧归纳');
        const next = { ...opened[0].draft, personaSummary: '已确认草稿', summaryChanged: true };
        opened[0].save(next);
        assert.equal(hint.hidden, false);
        rows[0].onclick();
        assert.equal(opened[1].draft, next);
        assert.equal(drafts.size, 1);
        assert.equal(ctx.STATE.contacts[0].personaSummary, '旧归纳');
    }
});

// ★ 外层走真实保存回调，存储替身模拟事务快照与回滚，验证聊天并发与归纳提交互不覆盖。
async function settingsPage({ changed = true, missing = false, fail = false, bar = false, linked = false } = {}) {
    const env = setup();
    const { ctx, forum, storage } = env;
    const contact = { id: 'c', name: '角色', forumNickname: '旧网名', personaSummary: '原归纳', history: ['内存聊天'] };
    const untouched = { id: 'other', personaSummary: '另一归纳', history: [] };
    ctx.STATE.contacts = [contact, untouched];
    ctx.STATE.settings = { API_PRESETS: [] };
    const nodes = new Map();
    const node = selector => {
        if (!nodes.has(selector)) nodes.set(selector, { hidden: true, scrollIntoView() {}, addEventListener() {} });
        return nodes.get(selector);
    };
    const form = node('form');
    form.fields = new Map(Object.entries({ name: '我', signature: '', preset: '预设', friendMode: 'request', 'forum-avatar': '0' }));
    form.querySelector = node;
    const dialog = { open: false, querySelector: node, querySelectorAll: () => [],
        showModal() { this.open = true; }, close() { this.open = false; } };
    ctx.FormData = class {
        constructor(value) { this.fields = value.fields; }
        get(key) { return this.fields.get(key) ?? null; }
        getAll() { return []; }
    };
    forum.$ = () => dialog;
    forum.esc = String;
    forum.avatar = () => 'avatar';
    forum.settings = { name: '我', avatar: 0 };
    ctx.ForumEngine.text = value => String(value);
    const originalBar = { id: 'bar', instance: 'i', version: 1, links: {}, members: [{ id: 'player', name: '我', avatar: 0, signature: '' }] };
    if (linked) {
        originalBar.members.push({ id: 'stable-one', name: '旧号一', persona: '旧人设一', days: ['2026-12-01'] });
        originalBar.links['stable-one'] = { contactId: 'c', enabled: false, token: 'token-one', recognize: true, recognized: false };
    }
    const second = structuredClone(originalBar);
    second.id = 'second';
    second.instance = 'second-instance';
    if (linked) {
        second.members[1].id = 'stable-two';
        second.members[1].name = '旧号二';
        second.links = { 'stable-two': { ...second.links['stable-one'], enabled: true, token: 'token-two', recognize: false, recognized: true } };
    }
    forum.bar = bar ? structuredClone(originalBar) : null;
    const drafts = new Map(changed ? [['c', { summaryOnly: true, forumNickname: '新网名', personaSummary: '新归纳', summaryChanged: true }]] : []);
    forum.configureContacts = () => drafts;
    forum.render = async () => {};
    storage.list = async () => linked ? [originalBar, second] : bar ? [originalBar] : [];
    let records = { contacts: missing ? undefined : [
        { ...contact, history: ['最新并发聊天'], unrelated: '保留' },
        { ...untouched, personaSummary: '另一最新归纳' }
    ], [storage.key('bar')]: structuredClone(originalBar), [storage.key('second')]: second,
        [storage.key('bar', 'post:history')]: { id: 'history', author: 'stable-one', body: '旧帖原文' } };
    let keys, writes = [];
    storage.atomic = async (requested, callback) => {
        keys = requested;
        const snapshot = structuredClone(records);
        const pending = [];
        const result = callback(snapshot, { put(value, key) { pending.push([key, structuredClone(value)]); } });
        if (fail) throw Error('模拟事务失败');
        for (const [key, value] of pending) records[key] = value;
        writes = pending;
        return result;
    };
    await forum.configure();
    return { env, contact, untouched, dialog, form, node, drafts, records: () => records, keys: () => keys, writes: () => writes,
        save: () => form.onsubmit({ target: form, preventDefault() {} }) };
}

test('外层确定原子合并最新联系人，原位更新归纳且保留并发聊天和其他归纳', async () => {
    for (const bar of [false, true]) {
        const page = await settingsPage({ bar });
        assert.equal(page.contact.personaSummary, '原归纳');
        await page.save();
        assert.ok(page.keys().includes('contacts'));
        const saved = page.records().contacts;
        assert.equal(saved[0].personaSummary, '新归纳');
        assert.equal(saved[0].forumNickname, '新网名');
        assert.deepEqual(saved[0].history, ['最新并发聊天']);
        assert.equal(saved[0].unrelated, '保留');
        assert.equal(saved[1].personaSummary, '另一最新归纳');
        assert.equal(page.env.ctx.STATE.contacts[0], page.contact);
        assert.equal(page.contact.personaSummary, '新归纳');
        assert.deepEqual(page.contact.history, ['内存聊天']);
        assert.equal(page.untouched.personaSummary, '另一归纳');
        for (const [key, value] of page.writes()) {
            if (key !== 'contacts') assert.ok(!JSON.stringify(value).includes('新归纳'));
        }
        if (bar) assert.equal(page.records()[page.env.storage.key('bar')].members.length, 1);
    }
});

test('统一资料原子同步所有关联吧，停用账号也更新，保留 ID、互认、token 和旧帖', async () => {
    const page = await settingsPage({ linked: true });
    const previous = structuredClone(page.records());
    await page.save();
    const { storage } = page.env;
    for (const id of ['bar', 'second']) {
        const key = storage.key(id), saved = page.records()[key], old = previous[key];
        assert.equal(saved.members[1].name, '新网名');
        assert.equal(saved.members[1].persona, '新归纳');
        assert.equal(saved.members[1].id, old.members[1].id);
        assert.deepEqual(saved.members[1].days, old.members[1].days);
        assert.deepEqual(saved.links, old.links);
        assert.equal(saved.version, old.version + 1);
    }
    assert.deepEqual(page.records()[storage.key('bar', 'post:history')], previous[storage.key('bar', 'post:history')]);
    const failed = await settingsPage({ linked: true, fail: true });
    const snapshot = structuredClone(failed.records());
    await failed.save();
    assert.deepEqual(failed.records(), snapshot);
    assert.equal(failed.contact.forumNickname, '旧网名');
});

test('分吧保存采用最新的全局预设和加好友模式，只有总设置可改写', async () => {
    const sub = await settingsPage({ changed: false, bar: true });
    const key = sub.env.storage.prefix + 'settings';
    sub.env.forum.settings.preset = '旧预设';
    sub.env.forum.settings.friendMode = 'request';
    sub.records()[key] = { preset: '其他页面选的新预设', friendMode: 'free' };
    await sub.save();
    assert.equal(sub.records()[key].preset, '其他页面选的新预设');
    assert.equal(sub.records()[key].friendMode, 'free');
    const home = await settingsPage({ changed: false });
    home.records()[key] = { preset: '旧预设', friendMode: 'free' };
    await home.save();
    assert.equal(home.records()[key].preset, '预设');
    assert.equal(home.records()[key].friendMode, 'request');
});

test('论坛头像只在总设置显示，分吧保存沿用最新的全局头像', async () => {
    const sub = await settingsPage({ changed: false, bar: true });
    const { forum, storage } = sub.env;
    const key = storage.prefix + 'settings';
    const avatar = 'data:image/png;base64,abc';
    sub.records()[key] = { ...forum.settings, avatar: 8, customAvatar: avatar };
    assert.doesNotMatch(sub.dialog.innerHTML, /选择论坛头像|name="forum-avatar"/);
    await sub.save();
    assert.equal(sub.records()[key].avatar, 8);
    assert.equal(sub.records()[key].customAvatar, avatar);
    assert.equal(sub.records()[storage.key('bar')].members[0].avatar, 8);
    const home = await settingsPage({ changed: false });
    assert.match(home.dialog.innerHTML, /选择论坛头像/);
    assert.match(home.dialog.innerHTML, /<div class="forum-settings-avatar">/);
    assert.doesNotMatch(home.dialog.innerHTML, /<details[^>]+forum-settings-avatar/);
});

test('外层取消不提交，未修改归纳不读联系人，事务失败不污染内存，旧档缺键可保存', async () => {
    const cancel = await settingsPage();
    cancel.node('#forum-settings-cancel').onclick();
    assert.equal(cancel.keys(), undefined);
    assert.equal(cancel.contact.personaSummary, '原归纳');
    const unchanged = await settingsPage({ changed: false });
    await unchanged.save();
    assert.ok(!unchanged.keys().includes('contacts'));
    assert.equal(unchanged.contact.personaSummary, '原归纳');
    const failed = await settingsPage({ fail: true });
    await failed.save();
    assert.equal(failed.contact.personaSummary, '原归纳');
    assert.equal(failed.records().contacts[0].personaSummary, '原归纳');
    assert.match(failed.node('[role=alert]').textContent, /模拟事务失败/);
    const missing = await settingsPage({ missing: true });
    await missing.save();
    assert.equal(missing.records().contacts[0].personaSummary, '新归纳');
    assert.deepEqual(missing.records().contacts[0].history, ['内存聊天']);
});
