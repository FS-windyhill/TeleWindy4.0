const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadDailyLogEnv(initialState = {}) {
    const sandbox = {
        console,
        Math,
        Date,
        JSON,
        Set,
        Array,
        Object,
        Number,
        String,
        Boolean,
        RegExp,
        Error,
        STATE: {
            settings: {
                DAILY_LOG_ENABLED: true,
                DAILY_LOG_API_PRESET_INDEX: -2,
                DAILY_LOG_ENABLED_SINCE: '2026-12-20',
                ...(initialState.settings || {})
            },
            contacts: initialState.contacts || [],
            characterMemories: initialState.characterMemories || [],
            dailyLogs: initialState.dailyLogs || {}
        },
        HistoryVisibility: {
            buildVisibleMessage(msg) {
                if (!msg || !msg.content) return null;
                return { role: msg.role, content: String(msg.content) };
            }
        }
    };

    const root = path.resolve(__dirname, '..');
    const context = vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(root, 'js/character-memory.js'), 'utf8') + '\nthis.CharacterMemory = CharacterMemory;', context, {
        filename: 'js/character-memory.js'
    });
    vm.runInContext(fs.readFileSync(path.join(root, 'js/daily-log.js'), 'utf8') + '\nthis.DailyLog = DailyLog;', context, {
        filename: 'js/daily-log.js'
    });
    return context;
}

test('纯 User 发言提取：剥离 AI 回复与系统消息，按时间升序跨角色汇总并支持按月小圆点扫描', () => {
    const contacts = [
        {
            id: 'c1',
            name: '阿青',
            history: [
                { role: 'user', timestamp: '2026-12-29 09:10', content: '早八差点迟到' },
                { role: 'assistant', timestamp: '2026-12-29 09:11', content: 'AI的长篇大论回复不应被提取' },
                { role: 'system', timestamp: '2026-12-29 09:12', content: '系统消息' },
                { role: 'user', timestamp: '2026-12-28 21:00', content: '昨天看电影了' }
            ]
        },
        {
            id: 'c2',
            name: '小林',
            history: [
                { role: 'user', timestamp: '2026-12-29 12:30', content: '中午吃了螺蛳粉加炸蛋' },
                { role: 'assistant', timestamp: '2026-12-29 12:31', content: '听起来真香' }
            ]
        }
    ];
    const { DailyLog } = loadDailyLogEnv({ contacts });

    const res = DailyLog.collectUserMessagesForDate(contacts, '2026-12-29');
    assert.equal(res.messages.length, 2);
    assert.deepEqual(res.activeContactIds, ['c1', 'c2']);
    assert.equal(res.messages[0].content, '早八差点迟到');
    assert.equal(res.messages[1].content, '中午吃了螺蛳粉加炸蛋');

    const monthSet = DailyLog.getUserChatDateSetForMonth(contacts, 2026, 12);
    assert.equal(monthSet.has('2026-12-28'), true);
    assert.equal(monthSet.has('2026-12-29'), true);
    assert.equal(monthSet.has('2026-12-30'), false);
});

test('双通道分流判定：单角色同预设搭顺风车；记忆全关、多角色或独立预设自动切独立纯 User 通道', () => {
    const singleContact = [
        { id: 'c1', name: '阿青', history: [{ role: 'user', timestamp: '2026-12-29 10:00', content: '今天写完周报了' }] }
    ];
    const multiContacts = [
        { id: 'c1', name: '阿青', history: [{ role: 'user', timestamp: '2026-12-29 10:00', content: '今天写完周报了' }] },
        { id: 'c2', name: '小林', history: [{ role: 'user', timestamp: '2026-12-29 20:00', content: '晚上去跑步了' }] }
    ];

    // 1. 单角色 + 记忆开 + 跟随记忆预设 => 顺风车
    const env1 = loadDailyLogEnv({
        contacts: singleContact,
        characterMemories: [{ charId: 'c1', enabled: true, records: [] }]
    });
    const ch1 = env1.DailyLog.evaluateGenerationChannel(singleContact, env1.STATE.characterMemories, '2026-12-29');
    assert.equal(ch1.mode, 'piggyback');
    assert.equal(ch1.contactId, 'c1');

    // 2. 记忆全关 => 独立纯 User 通道
    const env2 = loadDailyLogEnv({
        contacts: singleContact,
        characterMemories: [{ charId: 'c1', enabled: false, records: [] }]
    });
    const ch2 = env2.DailyLog.evaluateGenerationChannel(singleContact, env2.STATE.characterMemories, '2026-12-29');
    assert.equal(ch2.mode, 'standalone');
    assert.equal(ch2.reason, 'memory_disabled');

    // 3. 多角色混聊 => 独立纯 User 通道（全局去重）
    const env3 = loadDailyLogEnv({
        contacts: multiContacts,
        characterMemories: [
            { charId: 'c1', enabled: true, records: [] },
            { charId: 'c2', enabled: true, records: [] }
        ]
    });
    const ch3 = env3.DailyLog.evaluateGenerationChannel(multiContacts, env3.STATE.characterMemories, '2026-12-29');
    assert.equal(ch3.mode, 'standalone');
    assert.equal(ch3.reason, 'multi_character');

    // 4. 指定独立 API 预设 => 独立纯 User 通道
    const env4 = loadDailyLogEnv({
        settings: { DAILY_LOG_API_PRESET_INDEX: 0 },
        contacts: singleContact,
        characterMemories: [{ charId: 'c1', enabled: true, records: [] }]
    });
    const ch4 = env4.DailyLog.evaluateGenerationChannel(singleContact, env4.STATE.characterMemories, '2026-12-29');
    assert.equal(ch4.mode, 'standalone');
    assert.equal(ch4.reason, 'custom_preset');
});

test('水位线保护：不自动回溯开启日前的历史旧账，也不自动结算当天', () => {
    const { DailyLog } = loadDailyLogEnv({
        settings: {
            DAILY_LOG_ENABLED: true,
            DAILY_LOG_ENABLED_SINCE: '2026-12-29'
        }
    });
    const now = new Date(2026, 11, 30, 10, 0, 0);
    assert.equal(DailyLog.shouldAutoSettleDate('2026-12-28', now), false);
    assert.equal(DailyLog.shouldAutoSettleDate('2026-12-29', now), true);
    assert.equal(DailyLog.shouldAutoSettleDate('2026-12-30', now), false);
});

test('顺风车 JSON 解析、防覆盖锁、星标、复制与删除后保留 settled', () => {
    const { CharacterMemory, DailyLog } = loadDailyLogEnv();

    const raw = `<think>先整理一下</think>{"memories":["记住了用户喜欢加炸蛋"],"comment":"明天见","mood":{"emoji":"🍜","label":"满足"},"daily_log":[{"tag":"#螺蛳粉","detail":"中午点外卖加了炸蛋，很满足"}]}`;
    const parsed = CharacterMemory.parseAiMemory(raw, { includeDailyLog: true });
    assert.equal(parsed.memories.length, 1);
    assert.equal(parsed.dailyLog.mood.emoji, '🍜');
    assert.equal(parsed.dailyLog.items[0].tag, '螺蛳粉');

    // 先手动加一条备忘，再合并 AI 结果：手动条目必须保留
    const manual = DailyLog.addManualItem('2026-12-29', '体检', '明天早上空腹');
    const merged = DailyLog.mergeAiResultIntoDay('2026-12-29', parsed.dailyLog);
    assert.equal(merged.settled, true);
    assert.equal(merged.items.length, 2);
    assert.equal(merged.items.some(item => item.id === manual.id && item.isManual === true), true);

    // 修改 AI 条目后自动加锁 isManual=true，再次重生成不会被覆盖
    const aiItem = merged.items.find(item => item.tag === '螺蛳粉');
    DailyLog.updateItem('2026-12-29', aiItem.id, '螺蛳粉', '加了双份炸蛋');
    DailyLog.toggleItemStar('2026-12-29', aiItem.id);
    assert.equal(aiItem.isStarred, true);
    assert.equal(DailyLog.formatItemCopyText(aiItem), '【螺蛳粉】加了双份炸蛋');

    const reMerged = DailyLog.mergeAiResultIntoDay('2026-12-29', { mood: null, items: [] });
    assert.equal(reMerged.items.length, 2);

    // 删空后依然保持 settled=true，防止次日重跑
    DailyLog.deleteItem('2026-12-29', aiItem.id);
    DailyLog.deleteItem('2026-12-29', manual.id);
    assert.equal(DailyLog.getDayRecord('2026-12-29').items.length, 0);
    assert.equal(DailyLog.getDayRecord('2026-12-29').settled, true);
});

test('星标防覆盖锁与置顶排序：未手动修改的星标项 reroll 不丢失，多星标按时间倒序排在最前', () => {
    const { DailyLog } = loadDailyLogEnv();

    DailyLog.mergeAiResultIntoDay('2026-12-29', {
        mood: { emoji: '🍵', label: '充实' },
        items: [
            { id: 'a1', tag: '早咖啡', detail: '楼下买了冰美式', isStarred: false, isManual: false },
            { id: 'a2', tag: '螺蛳粉', detail: '加了炸蛋很满足', isStarred: false, isManual: false },
            { id: 'a3', tag: '看电影', detail: '晚上二刷了老片', isStarred: false, isManual: false }
        ]
    });

    // 先星标 a2，再星标 a3（均未手动修改，isManual 仍为 false）
    DailyLog.toggleItemStar('2026-12-29', 'a2', 1000);
    DailyLog.toggleItemStar('2026-12-29', 'a3', 2000);

    // 排序检查：最新星标 a3 在第一行，其次 a2，最后非星标 a1
    const sorted = DailyLog.sortItems(DailyLog.getDayRecord('2026-12-29').items);
    assert.deepEqual(Array.from(sorted, item => item.id), ['a3', 'a2', 'a1']);

    // 重新生成（reroll）时：未星标的 a1 被替换，星标的 a2/a3 全部保留且继续置顶倒序
    DailyLog.mergeAiResultIntoDay('2026-12-29', {
        mood: { emoji: '☀️', label: '愉快' },
        items: [
            { id: 'b1', tag: '散步', detail: '饭后沿着河边走了半小时', isStarred: false, isManual: false }
        ]
    });
    const afterReroll = DailyLog.sortItems(DailyLog.getDayRecord('2026-12-29').items);
    assert.deepEqual(Array.from(afterReroll, item => item.id), ['a3', 'a2', 'b1']);

    // 纯情绪倾诉无具体事件时，允许保留当日 mood 状态戳且 daily_log 为空数组
    const moodOnly = DailyLog.parseAiDailyLog('{"mood":{"emoji":"🌧️","label":"睡前焦虑"},"daily_log":[]}');
    assert.equal(moodOnly.items.length, 0);
    assert.equal(moodOnly.mood.emoji, '🌧️');
    assert.equal(moodOnly.mood.label, '睡前焦虑');
});

test('上古时间戳兼容（2025.12.13 ~ 2026.04.16）：跨年逆推年份、剥离前缀、按月圆点与搜索精准区分年份', () => {
    const legacyContacts = [
        {
            id: 'c_old',
            name: '章章',
            history: [
                { role: 'user', content: '[Dec.13 00:07] 睡啦' },
                { role: 'user', content: '[Dec.13 00:25] 可以！！可以呀！！' },
                { role: 'assistant', timestamp: 'Dec.13 00:26', content: '晚安' },
                { role: 'user', timestamp: 'Dec.31 23:55', content: '跨年啦' },
                { role: 'user', content: '[Jan.01 00:05] 新年快乐' },
                { role: 'user', content: '[Apr.16 10:18] 上古格式最后一天' },
                { role: 'user', timestamp: '2026-04-16 18:00', content: '下午换成新格式了' }
            ]
        },
        {
            id: 'c_dormant',
            name: '沉睡老角色',
            history: [
                { role: 'user', content: '[Dec.20 14:00] 只有2025年底聊过' }
            ]
        }
    ];
    const { DailyLog } = loadDailyLogEnv({ contacts: legacyContacts });

    const resolved = DailyLog.resolveHistoryDateKeys(legacyContacts[0].history);
    assert.deepEqual(Array.from(resolved), [
        '2025-12-13',
        '2025-12-13',
        '2025-12-13',
        '2025-12-31',
        '2026-01-01',
        '2026-04-16',
        '2026-04-16'
    ]);

    // 沉睡纯上古角色：Dec 自动落到 2025，不会误判成 2026
    const dormantResolved = DailyLog.resolveHistoryDateKeys(legacyContacts[1].history);
    assert.deepEqual(Array.from(dormantResolved), ['2025-12-20']);

    // 日历按月圆点扫描：2025-12 命中 13/20/31，2026-12 不误命中
    const dec2025 = DailyLog.getUserChatDateSetForMonth(legacyContacts, 2025, 12);
    assert.equal(dec2025.has('2025-12-13'), true);
    assert.equal(dec2025.has('2025-12-20'), true);
    assert.equal(dec2025.has('2025-12-31'), true);
    const dec2026 = DailyLog.getUserChatDateSetForMonth(legacyContacts, 2026, 12);
    assert.equal(dec2026.has('2026-12-13'), false);

    // 提取 2025-12-13 纯 User 发言：自动剥离 [Dec.13 00:07] 前缀且保留准确时间标签
    const dec13Msgs = DailyLog.collectUserMessagesForDate(legacyContacts, '2025-12-13').messages;
    assert.equal(dec13Msgs.length, 2);
    assert.equal(dec13Msgs[0].time, '00:07');
    assert.equal(dec13Msgs[0].content, '睡啦');
    assert.equal(dec13Msgs[1].time, '00:25');
    assert.equal(dec13Msgs[1].content, '可以！！可以呀！！');

    // 2026-04-16 新旧混合同一天：两条都能一起捞出来
    const apr16Msgs = DailyLog.collectUserMessagesForDate(legacyContacts, '2026-04-16').messages;
    assert.equal(apr16Msgs.length, 2);
    assert.equal(apr16Msgs[0].content, '上古格式最后一天');
    assert.equal(apr16Msgs[1].content, '下午换成新格式了');
});
