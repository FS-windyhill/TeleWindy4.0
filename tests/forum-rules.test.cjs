const test = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../js/forum-rules.js');

// ★ 用同一条随机序列比较情境变化，避免测试偶尔因为运气不同而失败。
function sequence(seed = 317) {
    return () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 4294967296;
    };
}

test('论坛人物只接受有效的行为编号，偏好没有重复或相互冲突', () => {
    const prefs = rules.traits({ traits: {
        knowledge: '木工', often: [1, 1, 8, 30], rare: [0, 1, 27, '5'], hidden: '私聊内容'
    } });
    assert.equal(rules.behaviors.length, 28);
    assert.equal(prefs.knowledge, '木工');
    assert.deepEqual(prefs.often, [1, 8]);
    assert.deepEqual(prefs.rare, [27]);
    assert.equal(prefs.hidden, undefined);
});

test('抽样排除玩家、未授权与淡出者，候选不足不造人，回归后可重新出现', () => {
    const bar = {
        members: [{ id: 'player' }, { id: 'old', awayUntil: 100 }, { id: 'disabled' }, { id: 'normal' }],
        links: { disabled: { enabled: false } }
    };
    assert.deepEqual(rules.candidates(bar, {}, sequence(), 99).map(m => m.id), ['normal']);
    assert.deepEqual(rules.candidates(bar, {}, sequence(), 100).map(m => m.id).sort(), ['normal', 'old']);
    assert.equal(rules.replyCount(() => 0), 3);
    assert.equal(rules.replyCount(() => 0.999), 5);
});

test('兴趣和有方向的关系提高候选机会，连续刷屏降低机会，阅读历史不参与抽样', () => {
    const members = Array.from({ length: 12 }, (_, i) => ({ id: 'u' + i }));
    members[1].interests = '手工、收音机';
    const bar = { members, relations: [{ from: 'u2', to: 'u0' }] };
    const post = { title: '收音机的天线', author: 'u0', lastAuthor: 'u3' };
    const counts = members.map(() => 0);
    const random = sequence();
    for (let i = 0; i < 1000; i++) {
        const selected = rules.candidates(bar, post, random);
        assert.ok(selected.length >= 3 && selected.length <= 5);
        assert.equal(new Set(selected).size, selected.length);
        for (const m of selected) counts[members.indexOf(m)]++;
    }
    assert.ok(counts[1] > counts[4] && counts[2] > counts[4] && counts[3] < counts[4]);
    assert.deepEqual(rules.candidates(bar, post, sequence()), rules.candidates(bar, { ...post, clicks: 500 }, sequence()));
});

test('爱玩梗的人在求助帖也会认真答疑；没有依据时不建议冒充吧务、挖坟或修正观点', () => {
    const member = { id: 'a', traits: { often: [14], rare: [8] } };
    function collect(title, old) {
        const random = sequence();
        const result = [];
        for (let i = 0; i < 800; i++) {
            const post = { title, createdAt: 1, author: old ? 'a' : 'b' };
            const bar = { projects: old ? [{ owner: 'a' }] : [] };
            result.push(...rules.suggest(member, post, bar, [], random, old ? 40 * 86400000 : 100));
        }
        return result;
    }
    const casual = collect('刚到的包裹', false);
    const help = collect('请教怎么接天线', true);
    assert.ok(help.filter(x => x === '热心答疑').length > casual.filter(x => x === '热心答疑').length);
    assert.ok(help.includes('玩梗吐槽') && !help.includes('吧务提醒'));
    for (const behavior of ['长期研究更新', '承认错误或修正观点', '挖坟补充']) {
        assert.ok(!casual.includes(behavior) && help.includes(behavior));
    }
});

// ★ 导出文件中的记录不一定排好序。楼中楼按本帖 sequence 检查，不信任导入时的对象枚举顺序。
function archive() {
    const members = ['player', 'friend'].map(id => ({
        id, name: id, avatar: 0, cover: 8, days: ['2026-12-13'], joinedAt: 1
    }));
    const records = {
        meta: {
            id: 'bar', name: '手工吧', description: '', activity: 'low', culture: '交流经验',
            members, projects: [], relations: [], createdAt: 1, settledAt: 2
        },
        'post:one': { id: 'one', author: 'player', title: '进展', body: '做好了', createdAt: 1, lastAt: 3, expanded: true, replyCount: 2 },
        'reply:one:0000000001': { id: 'b', postId: 'one', sequence: 1, author: 'player', text: '谢谢', parent: 'a', createdAt: 3, floor: null },
        'reply:one:0000000000': { id: 'a', postId: 'one', sequence: 0, author: 'friend', text: '不错', parent: null, createdAt: 2, floor: 2 }
    };
    return { format: 'TeleWindyForum', version: 1, exportedAt: 3, records, links: [{ memberId: 'friend', token: 'opaque' }] };
}

test('整库恢复兼容无论坛旧档，检查本机绑定和缺失楼层，不改写源备份', () => {
    rules.validateBackup([['contacts', []]]);
    const records = archive().records;
    records.meta.links = {friend: {contactId:'private', token:'opaque'}};
    const entries = Object.entries(records).map(([key, value]) => ['TW_FORUM_V1:bar:' + key, value]);
    rules.validateBackup(entries);
    assert.equal(records.meta.links.friend.contactId, 'private');
    assert.throws(() => rules.validateBackup(entries.slice(0, -1)));
});

test('单吧恢复接受乱序记录，拒绝无效引用、重复楼号、隐私资料与不属于论坛的键', () => {
    const original = archive();
    assert.deepEqual(rules.validateImport(original), archive());
    for (const breakRecord of [
        r => r['reply:one:0000000001'].parent = 'b',
        r => r['reply:one:0000000000'].floor = 1,
        r => r['post:one'].replyCount = 1,
        r => r['post:one'].expanded = false,
        r => r.meta.members[0].customAvatar = 'data:image/png;base64,abc',
        r => r.meta.members[1].contactId = 'private',
        r => r.meta.members[1].cover = 9,
        r => r.meta.relations.push({ from: 'friend', to: 'absent' }),
        r => r['batch:unknown'] = { text: '不是可导入的记录' }
    ]) {
        const file = archive();
        breakRecord(file.records);
        assert.throws(() => rules.validateImport(file));
    }
});
