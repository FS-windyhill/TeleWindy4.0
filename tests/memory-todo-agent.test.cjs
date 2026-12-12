// 记忆与 TODO 回归：验证断聊补足日期、旧任务定位，以及长文本批量改期不会被截断。
// 运行：node --test tests/memory-todo-agent.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
function harness() {
    const STATE = { todoPlans: [], settings: { AGENT_TODO_MANAGER_ENABLED: true } };
    const context = vm.createContext({ STATE, Date, console: { log() {}, warn() {}, groupCollapsed() {}, groupEnd() {} } });
    for (const file of ['js/character-memory.js', 'js/agent-todo-manager.js']) vm.runInContext(read(file), context);
    return { STATE, context, memory: vm.runInContext('CharacterMemory', context), manager: vm.runInContext('AgentTodoManager', context) };
}
function methods(context, names) {
    const source = read('script.js');
    return vm.runInContext('({' + names.map(([start, end]) => {
        const a = source.indexOf(start);
        const b = source.indexOf(end, a);
        assert.ok(a >= 0 && b > a);
        return source.slice(a, b);
    }).join('\n') + '})', context);
}

test('最近三个非空记忆日期：跳过断聊、空白文本，长期记住额外保留且不重复', () => {
    const { memory } = harness();
    const records = [
        { dateKey: '2026-11-01', memories: [{ text: '长期记忆', alwaysInject: true }, '普通旧记忆'] },
        ...['06', '07', '08'].map(day => ({ dateKey: `2026-11-${day}`, memories: [`记忆${day}`] })),
        { dateKey: '2026-11-11', memories: [] },
        { dateKey: '2026-11-12', memories: [' ', { text: '' }, null] },
        { dateKey: '2026-11-14', memories: ['今天'] },
        { dateKey: '2026-11-15', memories: ['未来'] }
    ];
    const result = memory.getInjectRecords({ enabled: true, injectDays: 3, records }, new Date(2026, 10, 14));
    assert.deepEqual(Array.from(result, r => r.dateKey), ['2026-11-01', '2026-11-06', '2026-11-07', '2026-11-08']);
    assert.equal(result[0].memories.length, 1);
    assert.equal(records[0].memories.length, 2); // 注入筛选不改原始数据。
    assert.equal(memory.getInjectRecords({ enabled: true, injectDays: 10, records }, new Date(2026, 10, 14)).length, 4);
    assert.equal(memory.getInjectRecords({ enabled: false, records }).length, 0);
});

// ★ 每日总结先清理思考链，里面即使有完整 JSON 或代码围栏，也不能当作正式记忆保存。
test('每日记忆跳过思考中的 JSON 草稿，兼容正式 JSON 的代码围栏', () => {
    const { memory } = harness();
    const draft = '<think>先拟草稿：```json\n{"memories":["草稿记忆"],"comment":"草稿寄语"}\n```\n</think>\n';
    const json = JSON.stringify({ memories: ['正式记忆'], comment: '正式寄语' });
    for (const body of [json, '```json\n' + json + '\n```', '整理结果如下：\n' + json]) {
        const result = memory.parseAiMemory(draft + body);
        assert.deepEqual(Array.from(result.memories, item => item.text), ['正式记忆']);
        assert.equal(result.comment, '正式寄语');
    }
});

test('每日记忆清理多个不同大小写的开头思考块，保留正式记忆中的字面标签', () => {
    const { memory } = harness();
    const text = '讨论了 <think>示例</think> 和 {"key":"value"}。';
    const raw = ' \n<THINK data-source="model">{"memories":["草稿"]}</THINK>\n'
        + '<thinking>另一段推理</thinking>\n<thought>最后确认</thought>\n'
        + JSON.stringify({ memories: [text], comment: '记住这次讨论' });
    assert.equal(memory.parseAiMemory(raw).memories[0].text, text);
});

test('每日记忆拒绝未闭合或仅有思考的返回，不能把完整草稿当成正式结果', () => {
    const { memory } = harness();
    const draft = '{"memories":["草稿记忆"],"comment":"草稿寄语"}';
    for (const raw of ['<think>' + draft, '<thinking>' + draft + '</thinking>',
        '<thought>已完成的思考</thought><THINK>' + draft]) {
        assert.throws(() => memory.parseAiMemory(raw), /思考/);
    }
});

test('每日记忆生成入口只保存正式总结，解析思考失败时保留已有记忆', async () => {
    for (const truncated of [false, true]) {
        const { STATE, context, memory } = harness();
        // ★ 生成入口读取真实的 AI 可见聊天，连同消息清洗依赖一起加载。
        for (const file of ['js/chat-bubbles.js', 'js/history-visibility.js']) vm.runInContext(read(file), context);
        const dateKey = '2026-11-26';
        STATE.contacts = [{ id: 'daily', name: '角色', history: [
            { role: 'user', content: '今天一起看了电影', timestamp: dateKey + ' 12:00' }
        ] }];
        const record = memory.ensureRecord(memory.ensureMemory('daily'), dateKey);
        record.memories = [{ text: '已有记忆' }, { text: '手动记忆', createdManually: true },
            { text: '已取消记忆', cancelled: true, alwaysInject: true }];
        record.comment = '已有寄语';
        const draft = '<think>```json\n{"memories":["草稿记忆"]}\n```';
        context.API = { async chat() {
            return truncated ? draft : draft + '</think>\n{"memories":["正式记忆","已取消记忆"],"comment":"正式寄语"}';
        } };
        let saved;
        context.Storage = { async saveCharacterMemories() { saved = JSON.parse(JSON.stringify(record)); } };
        context.MemoryImpression = { schedule() {}, render() {} };
        const app = methods(context, [['    async generateCharacterMemory(', '    async toggleCharacterMemoryEnabled(']]);
        Object.assign(app, {
            buildMemoryRequestSettings() { return { API_URL: 'mock', API_KEY: 'mock', MODEL: 'mock' }; },
            renderCharacterMemoryList() {}, renderCharacterMemoryDetail() {}
        });
        assert.equal(await app.generateCharacterMemory('daily', dateKey, { silent: true }), !truncated);
        assert.deepEqual(saved.memories.map(item => item.text), truncated
            ? ['已有记忆', '手动记忆', '已取消记忆'] : ['正式记忆', '手动记忆', '已取消记忆']);
        assert.equal(saved.memories.at(-1).cancelled, true); // 重总结同文条目也不能恢复注入。
        assert.equal(saved.comment, truncated ? '已有寄语' : '正式寄语');
        assert.equal(saved.isGenerating, false);
        if (truncated) assert.match(saved.error, /思考标签未闭合/);
    }
});

// ★ cancel 必须贯穿真实按钮操作、保存、视图和聊天注入，不能只在 UI 上划线。
test('取消记忆保留原文与星标、保存后排除注入，再次点击恢复', async () => {
    const { STATE, context, memory } = harness();
    STATE.currentMemoryContactId = 'cancel-test';
    const data = memory.ensureMemory(STATE.currentMemoryContactId);
    data.enabled = true;
    data.injectDays = 1;
    const record = memory.ensureRecord(data, '2026-11-08');
    const item = { id: 'hidden', text: '暂时不想给 AI 看的记忆', alwaysInject: true };
    record.memories.push(item);
    memory.ensureRecord(data, record.dateKey);
    assert.equal(item.cancelled, false); // 旧记录无需数据库迁移。
    data.records.push({ dateKey: '2026-11-01', memories: ['更早的记忆'] });
    let saved;
    context.Storage = { async saveCharacterMemories() { saved = JSON.parse(JSON.stringify(data)); } };
    context.document = { createElement: () => ({ dataset: {} }) };
    const app = methods(context, [
        ['    async toggleMemoryItemCancelled(', '    async toggleMemoryItemPin('],
        ['    createCharacterMemoryCard(', '    renderCharacterMemoryDetail('],
        ['    getCharacterMemoryDetailRecords(', '    createCharacterMemoryCard(']
    ]);
    Object.assign(app, { renderCharacterMemoryDetail() {}, renderCharacterMemoryList() {},
        escapeHtml: text => text, matchesSearch: () => true, renderSearchableText: text => text });
    await app.toggleMemoryItemCancelled(record.dateKey, item.id);
    assert.equal(saved.records[0].memories[0].cancelled, true);
    assert.equal(item.alwaysInject, true);
    assert.equal(record.memories[0], item);
    assert.equal(item.text, '暂时不想给 AI 看的记忆');
    const now = new Date(2026, 10, 14);
    assert.doesNotMatch(memory.buildChatPrompt(data.charId, now), /暂时不想/);
    assert.deepEqual(Array.from(memory.getInjectRecords(data, now), r => r.dateKey), ['2026-11-01']);
    STATE.characterMemoryViewMode = 'all';
    assert.equal(app.getCharacterMemoryDetailRecords(data).length, 2);
    STATE.characterMemoryViewMode = 'injected';
    assert.equal(app.getCharacterMemoryDetailRecords(data).some(r => r.memories.includes(item)), false);
    const card = app.createCharacterMemoryCard(record);
    assert.match(card.innerHTML, /character-memory-item cancelled/);
    assert.match(card.innerHTML, /character-memory-cancel-btn active/);
    assert.match(card.innerHTML, /恢复记忆/);
    assert.doesNotMatch(card.innerHTML, /heart-note-cancel-btn/);
    await app.toggleMemoryItemCancelled(record.dateKey, item.id);
    assert.equal(saved.records[0].memories[0].cancelled, false);
    assert.match(memory.buildChatPrompt(data.charId, now), /暂时不想/);
    assert.doesNotMatch(app.createCharacterMemoryCard(record).innerHTML, /character-memory-item cancelled/);
});

test('近期待办超过80项仍完整保留，ID 不被复述名称或猜测日期筛掉，无效 ID 不猜目标', () => {
    const { STATE, manager } = harness();
    STATE.todoPlans = Array.from({ length: 100 }, (_, i) => ({ id: `id${i}`, text: `旧任务${i}`, dateKey: '2026-11-06' }));
    assert.equal(manager.buildTodoSnapshot(new Date(2026, 10, 14)).length, 100);
    assert.equal(manager.findTodoCandidates({ action: 'complete', targetTodoId: 'id0', targetText: '另一种说法', dateKey: '2026-11-14' })[0].id, 'id0');
    assert.equal(manager.findTodoCandidates({ action: 'complete', targetTodoId: 'missing', targetText: '旧任务0' }).length, 0);
    STATE.todoPlans[0].done = true;
    assert.equal(manager.findTodoCandidates({ action: 'complete', targetTodoId: 'id0' }).length, 0);
    STATE.todoPlans[0].cancelled = true;
    assert.equal(manager.findTodoCandidates({ action: 'restore', targetTodoId: 'id0' }).length, 1);
});

test('长段自然语言意图完整送达 API，十项改期全部进入确认条，歧义和未找到逐项保留', async () => {
    const { STATE, context, manager } = harness();
    STATE.todoPlans = Array.from({ length: 10 }, (_, i) => ({ id: `id${i}`, text: `任务${i}`, dateKey: '2026-11-01' }));
    STATE.todoPlans.push({ id: 'same1', text: '同名任务', dateKey: '2026-11-02' }, { id: 'same2', text: '同名任务', dateKey: '2026-11-03' });
    const operations = STATE.todoPlans.slice(0, 10).map(item => ({ action: 'reschedule', targetTodoId: item.id, newDateKey: '2026-11-20' }));
    operations.push({ action: 'complete', targetText: '同名任务' }, { action: 'complete', targetText: '不存在的任务' });
    const longIntent = '请把下列十个任务全部改到11月20日：' + STATE.todoPlans.slice(0, 10).map(item => `${item.text}，原因是${'需要调整时间安排'.repeat(8)}`).join('；');
    assert.ok(longIntent.length > 200);
    let apiInput;
    context.API = { async chat(messages) { apiInput = messages; return JSON.stringify({ intent: 'MANAGE_TODO', operations }); } };
    const app = methods(context, [
        ['    normalizeAgentPostTodoSuggestions(', '    buildTodoPatchFromOperation('],
        ['    buildTodoPatchFromOperation(', '    getAgentTodoOperationVerb('],
        ['    getAgentTodoOperationVerb(', '    buildAgentTodoOperationLabel('],
        ['    async runAgentTodoIntentOperations(', '    async runAgentHeartNoteIntentOperations(']
    ]);
    let state;
    let shown;
    Object.assign(app, {
        buildTodoDuplicateKey(text, date) { return `${date}:${text}`; },
        getAgentExecutionState() { return state; },
        async setAgentExecutionState(contact, message, type, value) { state = value; },
        buildAgentTodoManagerRequestSettings() { return { API_URL: 'mock', API_KEY: 'mock', MODEL: 'mock' }; },
        showAgentPostTodoSuggestionNotice(contact, message, suggestions) { shown = suggestions; },
        showTodoTopNotice() {}
    });
    await app.runAgentTodoIntentOperations({ name: '角色' }, [longIntent], {});
    assert.ok(apiInput[1].content.includes(longIntent));
    assert.equal(state.status, 'suggested');
    assert.equal(shown.length, 10);
    assert.ok(shown.every(item => item.patch.dateKey === '2026-11-20'));
    assert.equal(state.failures.length, 2);
    assert.match(state.failures[0], /目标不唯一.*2026-11-02.*2026-11-03/);
    assert.match(state.failures[1], /未找到/);
    assert.equal(STATE.todoPlans[0].dateKey, '2026-11-01'); // 解析只提建议，等待原有确认流程。
    const messages = manager.buildExecutorMessages({}, '改期任务');
    assert.match(messages[0].content, /原日期/);
});
// 候选范围回归：历史数据保留在本地，按本轮任务点名补入，候选筛选不截断批量数量。
test('默认排除上古及已完成记录，点名、引号片段和明确全量请求按需补入', () => {
    const { STATE, manager } = harness();
    STATE.todoPlans = [
        { id: 'recent', text: '最近待办', dateKey: '2026-11-06' },
        { id: 'future', text: '未来待办', dateKey: '2026-12-01' },
        { id: 'ancient', text: '整理旧相册', dateKey: '2026-01-01' },
        { id: 'finished', text: '已经写完的论文', dateKey: '2026-11-01', done: true },
        { id: 'cancelled', text: '取消的行程', dateKey: '2026-11-01', cancelled: true }
    ];
    const now = new Date(2026, 10, 14);
    const ids = intent => Array.from(manager.buildTodoSnapshot(now, intent), item => item.id);
    assert.deepEqual(ids('新增买菜'), ['recent', 'future']);
    assert.ok(ids('完成整理旧相册').includes('ancient'));
    assert.ok(ids('把“旧相册”改到明天').includes('ancient'));
    assert.ok(ids('恢复 cancelled').includes('cancelled'));
    assert.ok(ids('将所有未完成任务改到明天').includes('ancient'));
    assert.ok(!ids('将所有未完成任务改到明天').includes('finished'));
    assert.ok(!ids('将所有未完成任务改到明天').includes('cancelled'));
    assert.ok(ids('恢复所有已取消的任务').includes('cancelled'));
    assert.equal(STATE.todoPlans.length, 5);
    const prompt = manager.buildExecutorMessages({}, '完成整理旧相册', now)[1].content;
    assert.ok(prompt.includes('ancient'));
    assert.ok(!prompt.includes('finished'));
});

// ★ 十天边界：11 月 14 日默认能看到 11 月 4 日，11 月 3 日则须按需点名补入。
test('默认候选仅回看十天，边界外任务仍可点名召回', () => {
    const { STATE, manager } = harness();
    STATE.todoPlans = [
        { id: 'boundary', text: '边界待办', dateKey: '2026-11-04' },
        { id: 'older', text: '更早待办', dateKey: '2026-11-03' }
    ];
    const now = new Date(2026, 10, 14);
    assert.deepEqual(Array.from(manager.buildTodoSnapshot(now), item => item.id), ['boundary']);
    assert.ok(manager.buildTodoSnapshot(now, '完成更早待办').some(item => item.id === 'older'));
});
