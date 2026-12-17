// =========================================
// 存储相关：IndexedDB 基础封装 + 本地数据读写
// 手动备份、云同步恢复，最终都会走这里的数据层函数
//
// 1.5. DB UTILS
//   - DB.open(): 打开 IndexedDB
//   - DB.get(key): 读取指定 key
//   - DB.set(key, value): 写入指定 key
//   - DB.addDurations(deltas): 同一事务内累加每日前台时长
//   - DB.remove(key): 删除指定 key
//   - DB.clear(): 清空当前 store
//   - DB.exportAll(): 导出 store 内全部 key-value
//
// 2. STORAGE SERVICE
//   - Storage.load(): 读取设置、联系人、世界书、心迹、TO DO、倒数日等数据
//   - Storage.saveContacts(): 保存联系人
//   - Storage.saveSettings(): 保存设置
//   - Storage.saveWorldInfo(): 保存世界书
//   - Storage.exportAllForBackup(): 导出备份
//   - Storage.importFromBackup(rawData): 导入备份
//   - Storage.saveMoments(): 保存心迹列表
//   - Storage.saveMomentsSettings(): 保存心迹设置
//   - Storage.saveTodoPlans(): 保存探索页 TO DO 计划列表
//   - Storage.saveCountdownDays(): 保存探索页倒数日 / 正数日列表
//   - Storage.saveCharacterSchedules(): 保存探索页角色日程
//   - Storage.saveCharacterMemories(): 保存探索页角色记忆
// =========================================

// =========================================
// 1.5. DB UTILS (IndexedDB 简易封装)
// =========================================
const DB = {
    dbName: 'TeleWindyDB',
    storeName: 'store',
    version: 1,
    
    open() {
        return new Promise((resolve, reject) => {
            const request = indexedDB.open(this.dbName, this.version);
            request.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains(this.storeName)) {
                    db.createObjectStore(this.storeName);
                }
            };
            request.onsuccess = (e) => resolve(e.target.result);
            request.onerror = (e) => reject(e.target.error);
        });
    },

    async get(key) {
        const db = await this.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.storeName, 'readonly');
            const store = tx.objectStore(this.storeName);
            const req = store.get(key);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    },

    // ★ 用量统计按日期前缀读取轻量请求记录，避免每来一笔都重写整天的对象。
    async getByPrefix(prefix) {
        const db = await this.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.storeName, 'readonly');
            const store = tx.objectStore(this.storeName);
            const rows = {};
            const req = store.openCursor(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
            req.onsuccess = () => {
                const cursor = req.result;
                if (!cursor) return resolve(rows);
                rows[String(cursor.key).slice(prefix.length)] = cursor.value;
                cursor.continue();
            };
            req.onerror = () => reject(req.error);
        });
    },

    // ★ 前台时长只提交增量；读与累加在同一事务内，多标签快速切换不会覆盖彼此的记录。
    async addDurations(deltas) {
        const db = await this.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.storeName, 'readwrite');
            const store = tx.objectStore(this.storeName);
            Object.entries(deltas).forEach(([key, delta]) => {
                if (!Number.isFinite(delta) || delta <= 0) return;
                const req = store.get(key);
                req.onsuccess = () => {
                    const previous = Number.isFinite(req.result) && req.result >= 0 ? req.result : 0;
                    store.put(previous + delta, key);
                };
            });
            tx.oncomplete = () => { db.close(); resolve(); };
            tx.onabort = () => { db.close(); reject(tx.error || new Error('时长保存事务已取消')); };
        });
    },

    async set(key, value, waitForCommit = false) {
        const db = await this.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.storeName, 'readwrite');
            const store = tx.objectStore(this.storeName);
            const req = store.put(value, key);
            // ★ 覆盖夕拾等操作需要等事务提交；put 成功后仍可能因配额/事务中止而回滚。
            req.onsuccess = () => { if (!waitForCommit) resolve(); };
            req.onerror = () => reject(req.error);
            tx.oncomplete = () => { db.close(); if (waitForCommit) resolve(); };
            tx.onabort = () => { db.close(); reject(tx.error || new Error('保存事务已取消')); };
        });
    },

    async remove(key) {
        const db = await this.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.storeName, 'readwrite');
            const store = tx.objectStore(this.storeName);
            const req = store.delete(key);
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        });
    },
    
    async clear() {
        const db = await this.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.storeName, 'readwrite');
            const store = tx.objectStore(this.storeName);
            const req = store.clear();
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        });
    },

    // ★ 恢复使用同一笔事务清库和回填；只有提交完成才刷新，配额不足或写入失败会整笔回滚。
    async replaceAll(entries) {
        const db = await this.open();
        try {
            await new Promise((resolve, reject) => {
                const tx = db.transaction(this.storeName, 'readwrite');
                tx.oncomplete = () => resolve();
                tx.onabort = () => reject(tx.error || new Error('恢复事务已取消'));
                const store = tx.objectStore(this.storeName);
                try {
                    store.clear();
                    for (const [key, value] of entries) store.put(value, key);
                } catch (error) {
                    tx.abort();
                    reject(error);
                }
            });
        } finally {
            db.close();
        }
    },

    // 导出所有数据用于备份 (修复版：使用游标一次性读取)
    async exportAll() {
        const db = await this.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.storeName, 'readonly');
            const store = tx.objectStore(this.storeName);
            // 打开游标遍历所有数据
            const request = store.openCursor();
            
            const data = {};

            request.onsuccess = (event) => {
                const cursor = event.target.result;
                if (cursor) {
                    // cursor.key 是键名 (如 'contacts')
                    // cursor.value 是存的数据 (如 [...数组])
                    data[cursor.key] = cursor.value; 
                    cursor.continue(); // 继续读下一条
                } else {
                    // 游标为空说明读完了，此时 data 已经装满了
                    resolve(data); 
                }
            };
            
            request.onerror = (e) => reject(e.target.error);
        });
    }
    
};

// =========================================
// 2. STORAGE SERVICE (本地持久化 - IndexedDB 版)
// =========================================
const Storage = {
    // 初始化/加载数据
    async load() {
        // ------------------------------------------------
        // 1. 加载设置 (Settings)
        // ------------------------------------------------
        // 优先从 IDB 读取
        let loadedSettings = await DB.get(CONFIG.SETTINGS_KEY);

        // [数据迁移]: 如果 IDB 为空，尝试从 LocalStorage 读取旧数据
        if (!loadedSettings) {
            const lsSettings = localStorage.getItem(CONFIG.SETTINGS_KEY);
            if (lsSettings) {
                try { loadedSettings = JSON.parse(lsSettings); } catch (e) {}
            }
        }
        loadedSettings = loadedSettings || {};

        // 兼容旧版 Theme (检查 LocalStorage，因为这是历史遗留位置)
        const legacyTheme = localStorage.getItem('appTheme');
        if (legacyTheme) {
            loadedSettings.THEME = legacyTheme;
            localStorage.removeItem('appTheme');
        }

        STATE.settings = { ...CONFIG.DEFAULT, ...loadedSettings };
        // ★ 主动消息设置是嵌套对象；老备份只有部分字段时也要逐项补默认值，不能被浅合并整块覆盖。
        STATE.settings.PROACTIVE_MESSAGES = {
            ...JSON.parse(JSON.stringify(CONFIG.DEFAULT.PROACTIVE_MESSAGES)),
            ...(loadedSettings.PROACTIVE_MESSAGES && typeof loadedSettings.PROACTIVE_MESSAGES === 'object'
                ? loadedSettings.PROACTIVE_MESSAGES
                : {})
        };
        // ★ 旧版主动消息直接借用后台回复的 Key 模式；只在字段缺失时迁移一次，之后两项功能各自管理。
        if (loadedSettings.PROACTIVE_MESSAGES?.followFrontendApiKey === undefined) {
            STATE.settings.PROACTIVE_MESSAGES.followFrontendApiKey = loadedSettings.ASYNC_BACKEND_KEY_MODE !== 'server_secret';
        }
        // ★ 主动消息 v3 把“浏览器运行 / 私人 Worker / Worker Secret”拆开；旧布尔值按原语义无损迁移。
        if (loadedSettings.PROACTIVE_MESSAGES?.executionMode === undefined) {
            STATE.settings.PROACTIVE_MESSAGES.executionMode = STATE.settings.PROACTIVE_MESSAGES.followFrontendApiKey
                ? 'frontend'
                : 'server_secret';
        }
        // ★ 旧版只有一个 Agent 总开关；升级后它只迁移给 TODO，心笺保持默认关闭。
        if (loadedSettings.AGENT_TODO_MANAGER_ENABLED === undefined) {
            STATE.settings.AGENT_TODO_MANAGER_ENABLED = loadedSettings.AGENT_SKILL_ROUTER_ENABLED === true;
        }
        if (!Array.isArray(STATE.settings.API_PRESETS)) {
            STATE.settings.API_PRESETS = [];
        }
        if (!Array.isArray(STATE.settings.SYSTEM_PROMPT_PRESETS)) {
            STATE.settings.SYSTEM_PROMPT_PRESETS = [];
        }
        if (!Array.isArray(STATE.settings.CSS_PRESETS)) {
            STATE.settings.CSS_PRESETS = [];
        }
        // ★ 初始绿泡泡主题只注入一次；用户删掉后不会每次启动又回来。
        //   原文来自 js/css-presets.js 的 CONFIG.INITIAL_CUSTOM_CSS，不写进 CONFIG.DEFAULT。
        let cssPresetSeeded = false;
        if (!STATE.settings.CSS_PRESETS_SEEDED && CONFIG.INITIAL_CUSTOM_CSS) {
            const seedName = CONFIG.INITIAL_CUSTOM_CSS_PRESET_NAME || '绿泡泡';
            if (!STATE.settings.CSS_PRESETS.some(preset => preset && preset.name === seedName)) {
                STATE.settings.CSS_PRESETS.unshift({ name: seedName, css: CONFIG.INITIAL_CUSTOM_CSS });
            }
            STATE.settings.CSS_PRESETS_SEEDED = true;
            cssPresetSeeded = true;
        }
        // 空字符串是合法设置，代表不发送全局 system prompt；只有旧数据缺字段时才补默认值。
        if (STATE.settings.SYSTEM_PROMPT === undefined) {
            STATE.settings.SYSTEM_PROMPT = CONFIG.SYSTEM_PROMPT;
        }

        // 兼容旧头像壁纸 (同样检查 LocalStorage)
        // 注意：一旦保存过一次新版，这些旧数据其实就不需要了，但为了安全保留检查
        if (Object.keys(loadedSettings).length === 0) {
            const oldUserAvatar = localStorage.getItem('fs_user_avatar');
            const oldWallpaper = localStorage.getItem('fs_wallpaper');
            if (oldUserAvatar) STATE.settings.USER_AVATAR = oldUserAvatar;
            if (oldWallpaper) STATE.settings.WALLPAPER = oldWallpaper;
        }

        // ★ 初始主题的落库放在旧头像/壁纸迁移之后，避免迁移值还没写进 STATE 就被保存。
        if (cssPresetSeeded) await this.saveSettings();

        // ------------------------------------------------
        // 2. 加载联系人 (Contacts)
        // ------------------------------------------------
        let contactsData = await DB.get(CONFIG.STORAGE_KEY);
        
        // [数据迁移]: IDB 无数据，尝试读取 LS
        if (!contactsData) {
            const lsContacts = localStorage.getItem(CONFIG.STORAGE_KEY);
            if (lsContacts) {
                try { contactsData = JSON.parse(lsContacts); } catch (e) {}
            }
        }

        if (Array.isArray(contactsData)) {
            STATE.contacts = contactsData;
            // ★ 修复旧版保存的默认头像绝对路径：移动文件夹或从备份恢复后仍读取当前工程的图片。
            STATE.contacts.forEach(contact => {
                if (/^file:.*\/assets\/images\/char\.jpg(?:[?#].*)?$/i.test(contact.avatar || '')) {
                    contact.avatar = './assets/images/char.jpg';
                }
            });
        } else {
            STATE.contacts = [];
        }

        // ★ 线下见面字段兜底：旧备份/旧数据缺 chatMode/offlineHistory 时补默认值并落库。
        let offlineFieldsChanged = false;
        if (typeof OfflineChat !== 'undefined') {
            STATE.contacts.forEach(contact => {
                if (OfflineChat.ensureFields(contact)) offlineFieldsChanged = true;
            });
        }
        if (offlineFieldsChanged) await DB.set(CONFIG.STORAGE_KEY, STATE.contacts);

        // ★ 旧聊天只存 hiddenIndices；加载时一次迁移到气泡 key，立即落库以免刷新后重新分配身份。
        let bubbleMigrationChanged = false;
        STATE.contacts.forEach(contact => (contact.history || []).forEach(message => {
            if (ChatBubbles.ensure(message)) bubbleMigrationChanged = true;
        }));
        if (bubbleMigrationChanged) await DB.set(CONFIG.STORAGE_KEY, STATE.contacts);

        // 兜底默认联系人
        if (STATE.contacts.length === 0) {
            STATE.contacts.push({
                id: Date.now().toString(),
                name: '小真蛸',
                avatar: '😊',
                prompt: '你是一个温柔可爱的助手小真蛸，说话请带上颜文字。',
                history: [],
                presenceLastActiveAt: Date.now()
            });
        }

        // ------------------------------------------------
        // 3. ★★★ 加载世界书 (World Info)
        // ------------------------------------------------
        let wiData = await DB.get(CONFIG.WORLD_INFO_KEY);

        // [数据迁移]: IDB 无数据，尝试读取 LS 的 V2 数据
        if (!wiData) {
            const lsWiV2 = localStorage.getItem(CONFIG.WORLD_INFO_KEY);
            if (lsWiV2) {
                try { wiData = JSON.parse(lsWiV2); } catch (e) {}
            }
        }

        if (wiData) {
            STATE.worldInfoBooks = wiData;
        } else {
            // [旧版迁移]: 检查 LS 中的 V1 数据 (散乱条目)
            const wiRawV1 = localStorage.getItem('teleWindy_world_info_v1');
            STATE.worldInfoBooks = [];
            
            if (wiRawV1) {
                try {
                    const oldEntries = JSON.parse(wiRawV1);
                    if (Array.isArray(oldEntries) && oldEntries.length > 0) {
                        console.log("Detecting old WI format in LS, migrating to DB...");
                        const defaultBook = {
                            id: 'book_default_' + Date.now(),
                            name: '默认世界书 (旧数据迁移)',
                            characterId: '', 
                            characterIds: [],
                            entries: oldEntries
                        };
                        STATE.worldInfoBooks.push(defaultBook);
                        // 立即保存到 IDB 以完成迁移
                        await this.saveWorldInfo();
                    }
                } catch (e) {
                    console.error("Migration failed", e);
                }
            }
        }

        // 确保至少有一本书
        if (STATE.worldInfoBooks.length === 0) {
            STATE.worldInfoBooks.push({
                id: 'book_' + Date.now(),
                name: '新建世界书',
                characterId: '',
                characterIds: [],
                entries: []
            });
        }
        
        // 默认选中第一本
        STATE.currentBookId = STATE.worldInfoBooks[0].id;


        // ★★★ 新增：加载心迹数据 ★★★
        try {
            const moments = await DB.get(CONFIG.MOMENTS_KEY);
            if (moments) STATE.moments = moments;

            const mSettings = await DB.get(CONFIG.MOMENTS_SETTINGS_KEY);
            if (mSettings) {
                // ★ 心迹设置允许平滑加字段：老备份没有角色动态开关/概率时，补默认值而不是整份覆盖。
                STATE.momentsSettings = {
                    ...JSON.parse(JSON.stringify(CONFIG.DEFAULT.MOMENTS_SETTINGS)),
                    ...mSettings
                };
            } else {
                // 【修复点 1】：必须从 CONFIG.DEFAULT.MOMENTS_SETTINGS 获取
                // 并且建议深拷贝，防止引用污染
                STATE.momentsSettings = JSON.parse(JSON.stringify(CONFIG.DEFAULT.MOMENTS_SETTINGS));
            }
        } catch (e) {
            console.warn("读取心迹数据失败 (可能是第一次运行):", e);
            // 【修复点 2】：Catch 块里也要修复
            STATE.momentsSettings = JSON.parse(JSON.stringify(CONFIG.DEFAULT.MOMENTS_SETTINGS));
        }

        // ★★★★★ 探索 TO DO / 倒数日 / 角色日程 / 角色记忆 START ★★★★★
        // 这几块是用户自己的静态前端内容，单独放 IndexedDB。
        // 开关仍跟内容一起保存，关闭功能也不丢已生成/编辑过的内容。
        try {
            const todoPlans = await DB.get(CONFIG.TODO_PLANS_KEY);
            STATE.todoPlans = Array.isArray(todoPlans) ? todoPlans : [];

            const countdownDays = await DB.get(CONFIG.COUNTDOWN_DAYS_KEY);
            STATE.countdownDays = Array.isArray(countdownDays) ? countdownDays : [];

            const characterSchedules = await DB.get(CONFIG.CHARACTER_SCHEDULES_KEY);
            STATE.characterSchedules = Array.isArray(characterSchedules) ? characterSchedules : [];
            // 生成中只是前端运行态；刷新/重开后应回到“待生成”，避免旧状态卡住。
            STATE.characterSchedules.forEach(item => {
                if (item) item.isGenerating = false;
            });

            const characterMemories = await DB.get(CONFIG.CHARACTER_MEMORIES_KEY);
            STATE.characterMemories = Array.isArray(characterMemories) ? characterMemories : [];
            // 生成中只是前端运行态；刷新/重开后应回到可重试状态。
            STATE.characterMemories.forEach(memory => {
                if (!memory) return;
                memory.isGenerating = false;
                if (Array.isArray(memory.records)) {
                    memory.records.forEach(record => {
                        if (record) record.isGenerating = false;
                    });
                }
            });

            const characterHeartNotes = await DB.get(CONFIG.CHARACTER_HEART_NOTES_KEY);
            STATE.characterHeartNotes = Array.isArray(characterHeartNotes) ? characterHeartNotes : [];
        } catch (e) {
            console.warn("读取 TO DO / 倒数日 / 角色日程 / 角色记忆数据失败 (可能是第一次运行):", e);
            STATE.todoPlans = [];
            STATE.countdownDays = [];
            STATE.characterSchedules = [];
            STATE.characterMemories = [];
            STATE.characterHeartNotes = [];
        }
        // ★ 夕拾独立加载，旧备份缺字段时默认为空；其它探索数据异常也不清掉已存收藏。
        try {
            const xiShiRecords = await DB.get(CONFIG.XI_SHI_KEY);
            const records = Array.isArray(xiShiRecords) ? xiShiRecords : [];
            STATE.xiShiRecords = this.prepareXiShiRecords(records);
            // ★ 旧夕拾只清理收藏副本中的原图，聊天图片不动；先保留文字与描述，迁移落盘失败也不清空列表。
            if (records.some((record, index) => record !== STATE.xiShiRecords[index])) {
                try { await this.saveXiShi(STATE.xiShiRecords); }
                catch (error) { console.warn('清理夕拾旧图片失败，将在下次保存时重试:', error); }
            }
        } catch (error) {
            console.warn('读取夕拾失败:', error);
            STATE.xiShiRecords = [];
        }
        // ★★★★★ 探索 TO DO / 倒数日 / 角色日程 / 角色记忆 END ★★★★★



        
        // ★ 群聊独立于角色；老备份没有群聊键时按空列表打开。
        if (globalThis.GroupChat) await GroupChat.load();
        console.log('Storage loaded via IndexedDB.');
    },

    // 保存联系人
    async saveContacts() {
        // IndexedDB 可以直接存对象，不需要 JSON.stringify
        // ★ 外部链路也会改正文；落库前同步气泡身份和兼容用的隐藏下标。
        STATE.contacts.forEach(contact => (contact.history || []).forEach(message => ChatBubbles.ensure(message)));
        await DB.set(CONFIG.STORAGE_KEY, STATE.contacts);
    },

    // 保存设置
    async saveSettings() {
        await DB.set(CONFIG.SETTINGS_KEY, STATE.settings);
    },

    // 保存世界书
    async saveWorldInfo() {
        await DB.set(CONFIG.WORLD_INFO_KEY, STATE.worldInfoBooks);
    },
    
    // 导出备份逻辑 (改为从 DB 获取)
    async exportAllForBackup() {
        // 1. 获取 DB 中所有数据
        const data = await DB.exportAll(); // 使用 1.5 中定义的 exportAll

        // 2. 特殊处理：Token 加密 (为了安全)
        if (data[CONFIG.SETTINGS_KEY]) {
            // 注意：从 DB 拿出来的是对象，不是字符串
            let settings = data[CONFIG.SETTINGS_KEY]; 
            
            // 为了不修改原始对象引用，我们浅拷贝一份
            const safeSettings = { ...settings };

            if (safeSettings.GIST_TOKEN && !safeSettings.GIST_TOKEN.startsWith('ENC_')) {
                safeSettings.GIST_TOKEN = 'ENC_' + btoa(safeSettings.GIST_TOKEN);
                // 替换掉原数据中的设置对象
                data[CONFIG.SETTINGS_KEY] = safeSettings;
            }
        }
        
        // 3. (可选) 导出时将对象转为 JSON 字符串，方便保存为文件
        // 如果你的 import 逻辑 期望的是 value 为字符串，这里需要 stringify
        // 通常为了保持原来的行为一致性，我们在这里把对象转回字符串给下载文件用
        const exportData = {};
        for (const [key, val] of Object.entries(data)) {
            // ★ 加载锁和发言索引都属于本机。备份只保留恢复时需要的原始记录。
            if (typeof ForumStorage !== 'undefined' && ForumStorage.isLocalOnlyKey(key)) continue;
            exportData[key] = (typeof val === 'object') ? JSON.stringify(val) : val;
        }

        return exportData;
    },

    // ★ 先在内存中解析所有记录，兼容手动导出和旧云备份外壳；遇到错误时不触碰当前数据库。
    async importFromBackup(rawData) {
        const data = rawData?.app === 'TeleWindy' ? rawData.data : rawData;
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            throw new Error('导入失败：备份格式不正确');
        }

        const listKeys = new Set([CONFIG.STORAGE_KEY, CONFIG.GROUP_CHAT_KEY, CONFIG.WORLD_INFO_KEY,
            CONFIG.MOMENTS_KEY, CONFIG.TODO_PLANS_KEY, CONFIG.COUNTDOWN_DAYS_KEY, CONFIG.CHARACTER_SCHEDULES_KEY,
            CONFIG.CHARACTER_MEMORIES_KEY, CONFIG.CHARACTER_HEART_NOTES_KEY, CONFIG.XI_SHI_KEY]);
        const objectKeys = new Set([CONFIG.SETTINGS_KEY, CONFIG.MOMENTS_SETTINGS_KEY, CONFIG.POMODORO_KEY,
            CONFIG.MAIN_CONTEXT_LOG_KEY, CONFIG.AGENT_CONTEXT_LOG_KEY, CONFIG.PROACTIVE_CONTEXT_LOG_KEY]);
        const entries = Object.entries(data).filter(([key]) =>
            typeof ForumStorage === 'undefined' || !ForumStorage.isLocalOnlyKey(key));
        if (!entries.some(([key]) => listKeys.has(key) || objectKeys.has(key) || /^TW_USAGE_V[12]:/.test(key))) {
            throw new Error('导入失败：没有找到 TeleWindy 备份记录');
        }
        const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
        for (const entry of entries) {
            const [key, raw] = entry;
            let value = raw;
            if (typeof raw === 'string') {
                try { value = JSON.parse(raw); } catch {
                    // ★ 附加记录兼容旧版纯文本；已知业务记录会在下面按结构校验。
                }
            }
            if ((listKeys.has(key) && (!Array.isArray(value) || !value.every(isRecord)))
                || (objectKeys.has(key) && !isRecord(value))) {
                throw new Error('导入失败：备份记录格式不正确（' + key + '）');
            }
            if (key === CONFIG.STORAGE_KEY || key === CONFIG.GROUP_CHAT_KEY) {
                for (const contact of value) {
                    if (!Array.isArray(contact.history) || !contact.history.every(isRecord)) {
                        throw new Error('导入失败：聊天记录格式不正确');
                    }
                }
            }
            if (key === CONFIG.SETTINGS_KEY && typeof value.GIST_TOKEN === 'string' && value.GIST_TOKEN.startsWith('ENC_')) {
                value = { ...value, GIST_TOKEN: atob(value.GIST_TOKEN.slice(4)) };
            }
            entry[1] = value;
        }

        // ★ 空壳即使带有合法键名，也不能覆盖本机现有数据。
        const hasData = entries.some(([, value]) => {
            if (Array.isArray(value)) return value.length > 0;
            if (isRecord(value)) return Object.keys(value).length > 0;
            return value != null && value !== '';
        });
        if (!hasData) throw new Error('导入失败：备份内容为空，已取消导入');

        // ★ 手动导入和云端恢复共用此处。旧备份没有论坛记录时不增加迁移步骤。
        if (typeof ForumRules !== 'undefined') ForumRules.validateBackup(entries);
        await DB.replaceAll(entries);
        console.log('备份恢复成功，已写入记录数：', entries.length);
    },

    /* ===================== 心迹 ===================== */

    // 1. 保存心迹列表
    async saveMoments() {
        // ★★★ 关键：显式传入 CONFIG.MOMENTS_KEY ★★★
        // 如果 CONFIG.MOMENTS_KEY 是 undefined，就会报刚才那个 DataError 错
        if (!CONFIG.MOMENTS_KEY) {
            console.error("CONFIG.MOMENTS_KEY 未定义！请检查配置。");
            return;
        }
        await DB.set(CONFIG.MOMENTS_KEY, STATE.moments);
    },

    // 2. 保存心迹设置
    async saveMomentsSettings() {
        // ★★★ 关键：显式传入 CONFIG.MOMENTS_SETTINGS_KEY ★★★
        if (!CONFIG.MOMENTS_SETTINGS_KEY) {
            console.error("CONFIG.MOMENTS_SETTINGS_KEY 未定义！请检查配置。");
            return;
        }
        await DB.set(CONFIG.MOMENTS_SETTINGS_KEY, STATE.momentsSettings);
    },

    /* ===================== 探索 TO DO / 倒数日 ===================== */

    // ★ 保存计划表列表：默认直接保存 STATE.todoPlans；导入合并时支持传入候选列表并等待事务提交后再切换内存。
    async saveTodoPlans(records = STATE.todoPlans, waitForCommit = false) {
        if (!CONFIG.TODO_PLANS_KEY) {
            console.error("CONFIG.TODO_PLANS_KEY 未定义！请检查配置。");
            return;
        }
        await DB.set(CONFIG.TODO_PLANS_KEY, records, waitForCommit);
    },

    // 保存倒数日/正数日列表
    async saveCountdownDays() {
        if (!CONFIG.COUNTDOWN_DAYS_KEY) {
            console.error("CONFIG.COUNTDOWN_DAYS_KEY 未定义！请检查配置。");
            return;
        }
        await DB.set(CONFIG.COUNTDOWN_DAYS_KEY, STATE.countdownDays);
    },

    // 保存角色日程列表
    async saveCharacterSchedules() {
        if (!CONFIG.CHARACTER_SCHEDULES_KEY) {
            console.error("CONFIG.CHARACTER_SCHEDULES_KEY 未定义！请检查配置。");
            return;
        }
        await DB.set(CONFIG.CHARACTER_SCHEDULES_KEY, STATE.characterSchedules);
    },

    // 保存角色记忆列表
    async saveCharacterMemories() {
        if (!CONFIG.CHARACTER_MEMORIES_KEY) {
            console.error("CONFIG.CHARACTER_MEMORIES_KEY 未定义！请检查配置。");
            return;
        }
        await DB.set(CONFIG.CHARACTER_MEMORIES_KEY, STATE.characterMemories);
    },

    // ★ 所有夕拾写入都剔除原图附件及过期标记，兼容旧收藏和旧备份，不修改传入对象。
    prepareXiShiRecords(records) {
        return records.map(record => {
            if (!record || typeof record !== 'object'
                || (!Object.hasOwn(record, 'images') && !Object.hasOwn(record, 'imageExpired'))) return record;
            const { images, imageExpired, ...snapshot } = record;
            return snapshot;
        });
    },

    // ★ 夕拾先写入候选列表，成功后由模块提交内存；沿用整库备份，无需新建 objectStore。
    async saveXiShi(records = STATE.xiShiRecords) {
        await DB.set(CONFIG.XI_SHI_KEY, this.prepareXiShiRecords(records), true);
    },

    // 保存角色心笺列表
    async saveCharacterHeartNotes() {
        if (!CONFIG.CHARACTER_HEART_NOTES_KEY) {
            console.error("CONFIG.CHARACTER_HEART_NOTES_KEY 未定义！请检查配置。");
            return;
        }
        await DB.set(CONFIG.CHARACTER_HEART_NOTES_KEY, STATE.characterHeartNotes);
    },




};

