// =========================================
// DAILY LOG (探索 · 每日记录)
// 面向用户本人的自动生活日记与备忘工具层：
// 只负责日期工具、纯 User 发言提取、双通道分流判定、Prompt 拼装、JSON 解析校验与防覆盖合并。
// 页面渲染、日历交互、API 调用和 IndexedDB 持久化留在 App 与 Storage 中。
//
// 函数目录：
//   - pad(num) / toDateKey(date) / fromDateKey(dateKey): 本地自然日 key 工具
//   - getTodayKey(now) / getYesterdayKey(now): 获取今天 / 昨天日期 key
//   - isValidDateKey(dateKey): 校验 YYYY-MM-DD 格式与合法日历日
//   - isEnabled() / getApiPresetIndex() / getEnabledSince(): 读取每日记录全局配置
//   - getDayRecord(dateKey) / ensureDayRecord(dateKey): 查找或创建某日记录壳数据
//   - getRecord(dateKey): getDayRecord 别名
//   - hasVisibleContent(record): 判断某天是否有可展示的条目
//   - parseMessageDateKey(msg) / parseLegacyDateParts(msg) / resolveHistoryDateKeys(history): 新旧时间戳解析与逆向跨年推演
//   - getMessageTimeLabel(msg) / cleanUserMessageContent(msg): 提取时间标签并清洗用户发言（兼容上古前缀）
//   - collectUserMessagesForDate(contacts, dateKey): 跨所有角色提取某天纯 User 发言及活跃角色列表
//   - getUserChatDateSetForMonth(contacts, year, month): 扫描某月存在 User 发言的日期集合（日历浅色圆点用）
//   - shouldAutoSettleDate(dateKey): 判断某天是否符合水位线且尚未自动结算
//   - evaluateGenerationChannel(contacts, characterMemories, dateKey): 双通道分流判定（顺风车 vs 独立纯 User）
//   - getPiggybackPromptLines(): 顺风车模式下附加给记忆总结的 JSON 字段与规则说明
//   - buildStandaloneMessages(contacts, dateKey): 构建独立纯 User 通道的生成 messages
//   - normalizeMood(rawMood) / normalizeItem(rawItem, index): 规范化状态戳与单条锚点快照
//   - extractDailyLogFromObject(data): 从已解析的 JSON 对象中提取每日记录（兼容顺风车与独立模式）
//   - parseAiDailyLog(rawText): 解析并校验独立通道返回的每日记录 JSON
//   - mergeAiResultIntoDay(dateKey, parsed): 合并 AI 结果并保留所有手动/星标防覆盖条目
//   - sortItems(items): 星标置顶（多星标按星标时间倒序），非星标保持原序
//   - addManualItem / updateItem / toggleItemStar / deleteItem / formatItemCopyText: 条目增删改、星标与复制
// =========================================

// ★★★★★ 每日记录 START：独立工具层 ★★★★★
const DailyLog = {
    maxRetry: 2,
    // ★ -2 表示默认跟随角色记忆的 API 预设（满足单角色条件时可搭顺风车）；
    //   -1 表示独立使用全局默认 API；>=0 表示使用对应索引的独立 API 预设。
    PRESET_FOLLOW_MEMORY: -2,
    PRESET_GLOBAL_DEFAULT: -1,

    pad(num) {
        return String(num).padStart(2, '0');
    },

    toDateKey(date) {
        return `${date.getFullYear()}-${this.pad(date.getMonth() + 1)}-${this.pad(date.getDate())}`;
    },

    fromDateKey(dateKey) {
        const [year, month, day] = String(dateKey || '').split('-').map(Number);
        return new Date(year || 1970, (month || 1) - 1, day || 1);
    },

    isValidDateKey(dateKey) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || ''))) return false;
        return this.toDateKey(this.fromDateKey(dateKey)) === dateKey;
    },

    getTodayKey(now = new Date()) {
        if (typeof CharacterMemory !== 'undefined' && typeof CharacterMemory.getTodayKey === 'function') {
            return CharacterMemory.getTodayKey(now);
        }
        const today = new Date(now);
        today.setHours(0, 0, 0, 0);
        return this.toDateKey(today);
    },

    getYesterdayKey(now = new Date()) {
        if (typeof CharacterMemory !== 'undefined' && typeof CharacterMemory.getYesterdayKey === 'function') {
            return CharacterMemory.getYesterdayKey(now);
        }
        const yesterday = this.fromDateKey(this.getTodayKey(now));
        yesterday.setDate(yesterday.getDate() - 1);
        return this.toDateKey(yesterday);
    },

    isEnabled() {
        return STATE?.settings?.DAILY_LOG_ENABLED === true;
    },

    getApiPresetIndex() {
        const raw = STATE?.settings?.DAILY_LOG_API_PRESET_INDEX;
        const parsed = Number.parseInt(raw, 10);
        return Number.isFinite(parsed) ? parsed : this.PRESET_FOLLOW_MEMORY;
    },

    getEnabledSince() {
        const val = String(STATE?.settings?.DAILY_LOG_ENABLED_SINCE || '').trim();
        return this.isValidDateKey(val) ? val : '';
    },

    ensureStore() {
        if (!STATE.dailyLogs || typeof STATE.dailyLogs !== 'object' || Array.isArray(STATE.dailyLogs)) {
            STATE.dailyLogs = {};
        }
        return STATE.dailyLogs;
    },

    getDayRecord(dateKey) {
        const store = this.ensureStore();
        const record = store[dateKey];
        if (!record || typeof record !== 'object') return null;
        if (!Array.isArray(record.items)) record.items = [];
        return record;
    },

    getRecord(dateKey) {
        return this.getDayRecord(dateKey);
    },

    ensureDayRecord(dateKey) {
        const store = this.ensureStore();
        if (!store[dateKey] || typeof store[dateKey] !== 'object') {
            store[dateKey] = {
                dateKey,
                settled: false,
                mood: null,
                items: [],
                error: '',
                isGenerating: false,
                updatedAt: Date.now()
            };
        }
        const record = store[dateKey];
        record.dateKey = dateKey;
        if (!Array.isArray(record.items)) record.items = [];
        record.items.forEach((item, index) => {
            if (!item || typeof item !== 'object') return;
            if (!item.id) item.id = `dlog_${dateKey}_${index}`;
            item.tag = String(item.tag || '').trim();
            item.detail = String(item.detail || '').trim();
            item.isStarred = item.isStarred === true;
            item.starredAt = item.isStarred ? (Number(item.starredAt) || Number(item.updatedAt) || 0) : 0;
            item.isManual = item.isManual === true;
        });
        return record;
    },

    hasVisibleContent(record) {
        return Boolean(record && Array.isArray(record.items) && record.items.length > 0);
    },

    // ★ 上古版本（2025.11底 ~ 2026.04.16）英文月份缩写映射，兼容带点/不带点及 Sept。
    LEGACY_MONTH_MAP: {
        jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
        jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12
    },

    parseLegacyDateParts(msg) {
        // ★ 兼容上古格式：msg.timestamp 中的 "Dec.13 00:25" 或 msg.content 开头的 "[Dec.13 00:25]"。
        const legacyRe = /^(?:(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)\.?\s*(\d{1,2})\s+(\d{1,2}):(\d{2}))/i;
        const timestamp = String(msg?.timestamp || '').trim();
        let match = timestamp.match(legacyRe);

        if (!match) {
            const content = String(msg?.content || '').trimStart();
            match = content.match(/^\[(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)\.?\s*(\d{1,2})\s+(\d{1,2}):(\d{2})\]/i);
        }
        if (!match) return null;

        const month = this.LEGACY_MONTH_MAP[match[1].toLowerCase()];
        const day = Number.parseInt(match[2], 10);
        const hour = Number.parseInt(match[3], 10);
        const minute = Number.parseInt(match[4], 10);
        if (!month || day < 1 || day > 31 || hour > 23 || minute > 59) return null;

        return {
            month,
            day,
            time: `${this.pad(hour)}:${this.pad(minute)}`
        };
    },

    resolveHistoryDateKeys(history = []) {
        // ★★★ 统一解析单角色历史记录的本地日期 YYYY-MM-DD（只读，不修改原消息）★★★
        // 1. 新格式消息直接取 YYYY-MM-DD；
        // 2. 上古无年份格式（2025.11底 ~ 2026.04.16，如 Dec.13 / Apr.16）从后往前按后续新格式锚点逆推年份，
        //    遇到月份倒挂（如 1 月前面是 12 月）自动跨年减 1；若全程无新格式锚点，则 1~6 月锚定 2026、7~12 月锚定 2025。
        const list = Array.isArray(history) ? history : [];
        const resolved = new Array(list.length).fill('');
        const legacyParts = new Array(list.length).fill(null);

        for (let i = 0; i < list.length; i++) {
            const msg = list[i];
            if (!msg) continue;
            const modern = this.parseMessageDateKey(msg);
            if (modern) {
                resolved[i] = modern;
            } else {
                legacyParts[i] = this.parseLegacyDateParts(msg);
            }
        }

        let anchor = null; // { year, month, day }
        for (let i = list.length - 1; i >= 0; i--) {
            if (resolved[i]) {
                const [y, m, d] = resolved[i].split('-').map(Number);
                anchor = { year: y, month: m, day: d };
                continue;
            }
            const legacy = legacyParts[i];
            if (!legacy) continue;

            let year;
            if (anchor) {
                year = anchor.year;
                // ★ 往前翻时若上古日期的月日反而晚于后面的锚点，说明跨回上一年。
                if (legacy.month > anchor.month || (legacy.month === anchor.month && legacy.day > anchor.day)) {
                    year -= 1;
                }
            } else {
                // ★ 纯上古沉睡角色无新格式锚点时，按 2025年底 ~ 2026年初历史窗口定锚。
                year = legacy.month <= 6 ? 2026 : 2025;
            }

            const dateKey = `${year}-${this.pad(legacy.month)}-${this.pad(legacy.day)}`;
            if (this.isValidDateKey(dateKey)) {
                resolved[i] = dateKey;
                anchor = { year, month: legacy.month, day: legacy.day };
            }
        }

        return resolved;
    },

    parseMessageDateKey(msg) {
        if (typeof CharacterMemory !== 'undefined' && typeof CharacterMemory.parseMessageDateKey === 'function') {
            return CharacterMemory.parseMessageDateKey(msg);
        }
        const timestamp = String(msg?.timestamp || '').trim();
        const direct = timestamp.match(/^(\d{4}-\d{2}-\d{2})\s+\d{2}:\d{2}/);
        if (direct) return direct[1];
        const content = String(msg?.content || '');
        const prefixed = content.match(/^\[(\d{4}-\d{2}-\d{2})\s+\d{2}:\d{2}\]/);
        return prefixed ? prefixed[1] : '';
    },

    getMessageTimeLabel(msg) {
        const modernTime = (typeof CharacterMemory !== 'undefined' && typeof CharacterMemory.getMessageTimeLabel === 'function')
            ? CharacterMemory.getMessageTimeLabel(msg)
            : '';
        if (modernTime && modernTime !== '--:--') return modernTime;

        const timestamp = String(msg?.timestamp || '').trim();
        const direct = timestamp.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})/);
        if (direct) return direct[2];
        const content = String(msg?.content || '');
        const prefixed = content.match(/^\[(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\]/);
        if (prefixed) return prefixed[2];

        const legacy = this.parseLegacyDateParts(msg);
        return legacy ? legacy.time : '--:--';
    },

    cleanUserMessageContent(msg) {
        // ★ 复用统一 AI 可见历史清洗逻辑，剔除系统标记、上古日期前缀与不可见内容，避免超长粘贴刷爆 token。
        let text = '';
        if (typeof HistoryVisibility !== 'undefined' && typeof HistoryVisibility.buildVisibleMessage === 'function') {
            const visible = HistoryVisibility.buildVisibleMessage(msg, {
                preserveTimestamp: false,
                includeImageDescription: true
            });
            text = visible ? String(visible.content || '') : '';
        } else {
            text = String(msg?.content || '');
        }
        text = text.replace(/^\[(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)\.?\s*\d{1,2}\s+\d{1,2}:\d{2}\]\s*/i, '');
        return text.replace(/\s+/g, ' ').trim().slice(0, 900);
    },

    collectUserMessagesForDate(contacts = STATE.contacts || [], dateKey) {
        const messages = [];
        const activeContactIdSet = new Set();

        (Array.isArray(contacts) ? contacts : []).forEach((contact, contactIndex) => {
            if (!contact || !Array.isArray(contact.history)) return;
            const dateKeys = this.resolveHistoryDateKeys(contact.history);
            contact.history.forEach((msg, msgIndex) => {
                if (!msg || msg.role !== 'user' || !msg.content) return;
                if (dateKeys[msgIndex] !== dateKey) return;
                const content = this.cleanUserMessageContent(msg);
                if (!content) return;

                const timeLabel = this.getMessageTimeLabel(msg);
                activeContactIdSet.add(contact.id);
                messages.push({
                    contactId: contact.id,
                    contactName: contact.name || '角色',
                    time: timeLabel,
                    content,
                    // ★ 同一分钟内按原消息顺序稳定排序，避免跨角色合并后顺序抖动。
                    sortOrder: `${timeLabel}_${String(contactIndex).padStart(4, '0')}_${String(msgIndex).padStart(6, '0')}`
                });
            });
        });

        messages.sort((a, b) => a.sortOrder.localeCompare(b.sortOrder));
        return {
            messages,
            activeContactIds: Array.from(activeContactIdSet)
        };
    },

    getUserChatDateSetForMonth(contacts = STATE.contacts || [], year, month) {
        // ★ month 为 1-12；扫描落在该月 YYYY-MM 前缀内的 user 消息（兼容上古英文月格式），供日历渲染浅色小圆点。
        const prefix = `${year}-${this.pad(month)}-`;
        const dateSet = new Set();

        (Array.isArray(contacts) ? contacts : []).forEach(contact => {
            if (!contact || !Array.isArray(contact.history)) return;
            const dateKeys = this.resolveHistoryDateKeys(contact.history);
            contact.history.forEach((msg, msgIndex) => {
                if (!msg || msg.role !== 'user' || !msg.content) return;
                const dateKey = dateKeys[msgIndex];
                if (!dateKey || !dateKey.startsWith(prefix) || dateSet.has(dateKey)) return;
                if (this.cleanUserMessageContent(msg)) {
                    dateSet.add(dateKey);
                }
            });
        });

        return dateSet;
    },

    shouldAutoSettleDate(dateKey, now = new Date()) {
        if (!this.isEnabled()) return false;
        if (!this.isValidDateKey(dateKey)) return false;
        // ★ 只自动结算已过去的日期；今天由用户手动点击【记录今天】或等跨过 00:00 后结算。
        if (dateKey >= this.getTodayKey(now)) return false;
        // ★ 水位线保护：绝不自动回溯开关开启日之前的历史老账，防止刷爆 Token。
        const enabledSince = this.getEnabledSince();
        if (enabledSince && dateKey < enabledSince) return false;

        const existing = this.getDayRecord(dateKey);
        if (existing && (existing.settled === true || existing.isGenerating === true)) {
            return false;
        }
        return true;
    },

    evaluateGenerationChannel(contacts = STATE.contacts || [], characterMemories = STATE.characterMemories || [], dateKey) {
        // ★★★ 双通道分流判定核心 ★★★
        // 1. 仅当每日记录开启、未结算、API 预设=跟随记忆预设、当天仅和 1 个角色有有效 User 发言、
        //    且该角色开启了记忆时，走【顺风车通道】与记忆同一次请求返回；
        // 2. 其余场景（记忆全关、多角色混聊、独立预设等）统一走【独立纯 User 通道】。
        const { messages, activeContactIds } = this.collectUserMessagesForDate(contacts, dateKey);
        if (!messages.length) {
            return { mode: 'skip', contactId: null, activeContactIds, messageCount: 0, reason: 'no_user_messages' };
        }

        const presetIndex = this.getApiPresetIndex();
        if (presetIndex !== this.PRESET_FOLLOW_MEMORY) {
            return { mode: 'standalone', contactId: null, activeContactIds, messageCount: messages.length, reason: 'custom_preset' };
        }

        if (activeContactIds.length !== 1) {
            return { mode: 'standalone', contactId: null, activeContactIds, messageCount: messages.length, reason: 'multi_character' };
        }

        const soleContactId = activeContactIds[0];
        const memory = (Array.isArray(characterMemories) ? characterMemories : [])
            .find(item => item && item.charId === soleContactId);
        if (!memory || memory.enabled !== true) {
            return { mode: 'standalone', contactId: null, activeContactIds, messageCount: messages.length, reason: 'memory_disabled' };
        }

        return {
            mode: 'piggyback',
            contactId: soleContactId,
            activeContactIds,
            messageCount: messages.length,
            reason: 'single_character_memory_enabled'
        };
    },

    getPiggybackPromptLines() {
        // ★ 顺风车模式下附加给记忆总结的 JSON 扩展约束：明确 mood 与事件分工，配显式黑名单防小模型记起居流水账。
        return [
            '',
            '【附加字段：用户的每日记录（服务于用户个人生活备忘）】',
            '请在同一个 JSON 中额外增加以下两个字段：',
            '- "mood": {"emoji":"单个贴切Emoji","label":"2到4字状态基调词"}，用于承载用户当天整体情绪或状态基调（如焦虑、疲惫、充实）；若当天全为虚构剧情则填 null。',
            '- "daily_log": [{"tag":"2到6字锚点标签","detail":"8到22字去主语大白话快照"}]。',
            '每日记录硬性要求：',
            '- 筛选尺子（一周后回看测试）：daily_log 只记录“一周后回头看仍知道今天具体干了什么/发生了什么”的现实实质事件（如具体餐食、推进/完成的工作学习事务、出门去了哪或见了谁、消费购物、看过的作品、具体小插曲、明确记下的备忘计划）。',
            '- 明确忽略（禁止写进 daily_log）：① 日常起居流水账（起床、洗漱、刚洗完澡、吹头发、躺床上、准备睡觉、喝水、日常犯困）；② 无具体导火索事件的泛泛情绪与碎碎念（睡前焦虑、好累、emo、好无聊、不想上班——这些只放进 mood，不占 daily_log 条目）；③ 寒暄闲聊与角色扮演（RP/虚构剧本）剧情，以及 AI 单方面的提议。',
            '- 宁缺毋滥：一件事独立占一条，条数 0~N 自然浮动，绝不拿琐事凑数；若当天只有起居流水账或纯情绪倾诉，daily_log 返回空数组 []，mood 可照常保留当日基调。',
            '- tag 不带 # 号；detail 禁止出现主语（不准写“用户/我/今天”），禁止抒情过渡词和电报式缩写。'
        ];
    },

    formatUserMessagesForPrompt(messages) {
        if (!messages.length) return '当天没有用户发言记录。';
        const multiContact = new Set(messages.map(item => item.contactId)).size > 1;
        return messages.map(msg => {
            const scope = multiContact ? `（对${msg.contactName}说）` : '';
            return `[${msg.time}]${scope} ${msg.content}`;
        }).join('\n');
    },

    buildStandaloneMessages(contacts, dateKey) {
        const { messages } = this.collectUserMessagesForDate(contacts, dateKey);
        const prompt = [
            '你是一个冷静、克制、重筛选的个人生活事件整理助手。',
            '下面提供了用户在某一天聊天中自己发出的所有发言（已省略对话方的回复）。',
            '请你从中只提炼出用户当天在【现实生活】中实际发生的实质事件，整理成“锚点标签 + 一句话快照”形式的每日记录，并单独用 mood 概括当日整体状态基调。',
            '请只返回合法 JSON，不要 Markdown 代码块，不要任何额外解释。',
            '',
            'JSON 格式必须是：',
            '{"mood":{"emoji":"🍵","label":"充实平静"},"daily_log":[{"tag":"季度PPT","detail":"熬到下午终于定稿提交"},{"tag":"螺蛳粉","detail":"中午点外卖加了炸蛋，很满足"}]}',
            '',
            '硬性要求：',
            '- 筛选尺子（一周后回看测试）：daily_log 只记录“一周后回头看，能让人想起今天具体干了什么、发生了什么”的实质事件——例如推进/完成的具体事务、出门去了哪或见了谁、吃了什么具体的饭菜、消费购物、看了什么作品、遇到的具体小插曲、明确记下的备忘计划。',
            '- mood 与 daily_log 严格分工：单纯的情绪与感受（如睡前焦虑、好累、emo、开心）只用来决定 mood，禁止单独作为条目写进 daily_log；只有当情绪绑定了具体导火索事件（如“被甲方临时改需求气到”）时，才记录那个事件本身。',
            '- 明确忽略（禁止写进 daily_log）：',
            '  1) 每天都会重复的日常起居流水账：起床、洗漱、刚洗完澡、吹头发、躺床上、准备睡觉、喝水、日常犯困；',
            '  2) 无具体事件支撑的泛泛情绪与碎碎念：睡前焦虑、好无聊、不想上班、单纯发呆；',
            '  3) 聊天寒暄与元对话：早安/晚安、在干嘛、随便聊聊；',
            '  4) 角色扮演（RP/虚构剧本/异世界设定）中的虚构剧情。',
            '- 宁缺毋滥：一件事独立占一条，条数 0~N 自然浮动，绝不拿琐事凑数，也绝不把多件事缩写硬塞进一条。若当天只有起居流水账或纯情绪倾诉而无具体事件，daily_log 返回 []（mood 可保留当日基调）；若全为虚构 RP 剧情，返回 {"mood":null,"daily_log":[]}。',
            '- tag 为 2~6 字核心名词或动宾短语锚点，不要带 # 号。',
            '- detail 为 8~22 字大白话快照，禁止写主语（禁止出现“用户/我/今天/ta”），禁止抒情连接词和生造简写。',
            '- 若用户在多段发言中重复提到同一件事，请自动合并去重为一条。',
            '- mood 的 emoji 只放 1 个贴切 Emoji，label 为 2~4 字中文状态词；无法判断或纯 RP 时 mood 为 null。',
            '',
            `日期：${dateKey}`,
            '',
            '【当天用户的全部发言】',
            this.formatUserMessagesForPrompt(messages)
        ].join('\n');

        return [{ role: 'system', content: prompt }];
    },

    normalizeText(text) {
        return String(text || '').replace(/\s+/g, ' ').trim();
    },

    normalizeMood(rawMood) {
        if (!rawMood || typeof rawMood !== 'object') return null;
        const emoji = this.normalizeText(rawMood.emoji).slice(0, 8);
        const label = this.normalizeText(rawMood.label).slice(0, 12);
        if (!emoji && !label) return null;
        return {
            emoji: emoji || '📝',
            label: label || '日常'
        };
    },

    normalizeItem(rawItem, index = 0) {
        if (!rawItem) return null;
        let tag = '';
        let detail = '';
        if (typeof rawItem === 'string') {
            detail = this.normalizeText(rawItem);
            tag = detail.slice(0, 6);
        } else if (typeof rawItem === 'object') {
            tag = this.normalizeText(rawItem.tag || rawItem.title || rawItem.label || '').replace(/^#+/, '');
            detail = this.normalizeText(rawItem.detail || rawItem.text || rawItem.content || '');
        }
        if (!tag && !detail) return null;
        if (!tag) tag = detail.slice(0, 6);
        if (!detail) detail = tag;
        return {
            id: `dlog_${Date.now()}_${index}_${Math.random().toString(36).slice(2, 6)}`,
            tag: tag.slice(0, 18),
            detail: detail.slice(0, 120),
            isStarred: false,
            isManual: false,
            updatedAt: Date.now()
        };
    },

    extractDailyLogFromObject(data) {
        if (!data || typeof data !== 'object') return null;
        const hasDailyField = Object.hasOwn(data, 'daily_log')
            || Object.hasOwn(data, 'dailyLog')
            || Object.hasOwn(data, 'items');
        if (!hasDailyField) return null;

        const rawList = Array.isArray(data.daily_log)
            ? data.daily_log
            : (Array.isArray(data.dailyLog) ? data.dailyLog : (Array.isArray(data.items) ? data.items : []));
        const items = rawList
            .map((entry, index) => this.normalizeItem(entry, index))
            .filter(Boolean);
        // ★ 允许“有当日情绪基调 mood，但没有实质事件 daily_log: []”的克制输出，不拿琐事凑数。
        const mood = this.normalizeMood(data.mood || data.daily_mood);
        return { mood, items };
    },

    parseAiDailyLog(rawText) {
        const cleaned = (typeof CharacterMemory !== 'undefined' && typeof CharacterMemory.stripLeadingThought === 'function')
            ? CharacterMemory.stripLeadingThought(rawText)
            : String(rawText || '').trim();
        const data = (typeof CharacterMemory !== 'undefined' && typeof CharacterMemory.extractJson === 'function')
            ? CharacterMemory.extractJson(cleaned)
            : JSON.parse(cleaned);
        const extracted = this.extractDailyLogFromObject(data);
        if (!extracted) {
            throw new Error('AI 返回缺少 daily_log 字段');
        }
        return extracted;
    },

    mergeAiResultIntoDay(dateKey, parsed) {
        const record = this.ensureDayRecord(dateKey);
        // ★ 防覆盖锁：保留所有用户手动新增/编辑过以及已星标的条目，仅刷新普通 AI 条目。
        const retained = (record.items || []).filter(item => item && (item.isManual === true || item.isStarred === true));
        const aiItems = Array.isArray(parsed?.items) ? parsed.items : [];
        record.items = [...aiItems, ...retained];
        record.mood = parsed?.mood || (record.items.length ? record.mood : null);
        record.settled = true;
        record.error = '';
        record.isGenerating = false;
        record.updatedAt = Date.now();
        return record;
    },

    sortItems(items = []) {
        // ★ 星标条目统一置顶，多个星标按星标时间倒序（最新星标的排在第一行）；非星标保持原有顺序。
        return (Array.isArray(items) ? items : [])
            .map((item, index) => ({ item, index }))
            .sort((a, b) => {
                const aStar = a.item?.isStarred === true ? 1 : 0;
                const bStar = b.item?.isStarred === true ? 1 : 0;
                if (aStar !== bStar) return bStar - aStar;
                if (aStar === 1) {
                    const aTime = Number(a.item?.starredAt) || Number(a.item?.updatedAt) || 0;
                    const bTime = Number(b.item?.starredAt) || Number(b.item?.updatedAt) || 0;
                    if (aTime !== bTime) return bTime - aTime;
                }
                return a.index - b.index;
            })
            .map(entry => entry.item);
    },

    addManualItem(dateKey, tag, detail) {
        const cleanTag = this.normalizeText(tag).replace(/^#+/, '');
        const cleanDetail = this.normalizeText(detail);
        if (!cleanTag && !cleanDetail) return null;
        const record = this.ensureDayRecord(dateKey);
        const item = {
            id: `dlog_${Date.now()}_manual_${Math.random().toString(36).slice(2, 6)}`,
            tag: (cleanTag || cleanDetail.slice(0, 6)).slice(0, 18),
            detail: (cleanDetail || cleanTag).slice(0, 120),
            isStarred: false,
            isManual: true,
            updatedAt: Date.now()
        };
        record.items.push(item);
        record.updatedAt = Date.now();
        return item;
    },

    updateItem(dateKey, itemId, tag, detail) {
        const record = this.getDayRecord(dateKey);
        const item = record?.items?.find(entry => entry && entry.id === itemId);
        if (!item) return null;
        const cleanTag = this.normalizeText(tag).replace(/^#+/, '');
        const cleanDetail = this.normalizeText(detail);
        if (!cleanTag && !cleanDetail) return null;
        item.tag = (cleanTag || cleanDetail.slice(0, 6)).slice(0, 18);
        item.detail = (cleanDetail || cleanTag).slice(0, 120);
        // ★ 手动修改过的条目自动加防覆盖锁，避免下次重生成覆盖用户措辞。
        item.isManual = true;
        item.updatedAt = Date.now();
        record.updatedAt = Date.now();
        return item;
    },

    toggleItemStar(dateKey, itemId, now = Date.now()) {
        const record = this.getDayRecord(dateKey);
        const item = record?.items?.find(entry => entry && entry.id === itemId);
        if (!item) return null;
        item.isStarred = item.isStarred !== true;
        // ★ 记录星标时间戳用于多星标倒序置顶；取消星标时清零。
        item.starredAt = item.isStarred ? now : 0;
        item.updatedAt = now;
        record.updatedAt = now;
        return item;
    },

    deleteItem(dateKey, itemId) {
        const record = this.getDayRecord(dateKey);
        if (!record) return false;
        const prevLen = record.items.length;
        record.items = record.items.filter(entry => entry && entry.id !== itemId);
        if (record.items.length === prevLen) return false;
        // ★ 删空后不重置 settled，避免跨天后再次自动把用户删掉的内容重新生成回来。
        record.updatedAt = Date.now();
        return true;
    },

    formatItemCopyText(item) {
        if (!item) return '';
        const tag = this.normalizeText(item.tag);
        const detail = this.normalizeText(item.detail);
        if (tag && detail && tag !== detail) return `【${tag}】${detail}`;
        return detail || tag;
    }
};
// ★★★★★ 每日记录 END：独立工具层 ★★★★★

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { DailyLog };
}
