// =========================================
// 存储相关：IndexedDB 基础封装 + 本地数据读写
// 手动备份、云同步恢复，最终都会走这里的数据层函数
//
// 1.5. DB UTILS
//   - DB.open(): 打开 IndexedDB
//   - DB.get(key): 读取指定 key（事务完成后自动关闭连接句柄）
//   - DB.set(key, value, waitForCommit = true): 写入指定 key（默认等待 tx.oncomplete 真正落盘）
//   - DB.guardedSet(key, value, revMetaKey, expectedRev): 同事务校验版本世代锁并原子递增版本号，拦截旧标签页过期覆盖
//   - DB.patchRecord(key, revMetaKey, patcher): 同事务读取最新磁盘记录做局部子字段更新并递增版本号
//   - DB.addDurations(deltas): 同一事务内累加每日前台时长
//   - DB.addDesktopActivity(key, dateKey, delta): 同一事务内原子累加桌面每日互动次数
//   - DB.remove(key): 删除指定 key
//   - DB.clear(): 清空当前 store
//   - DB.replaceAll(entries, revMetaKey): 同一事务内清库回填，并递增所有键版本号防止其他未刷新旧窗口回写覆盖
//   - DB.exportAll(): 导出 store 内全部 key-value
//
// 2. STORAGE SERVICE
//   - Storage.load(): 读取设置、桌面互动日志、联系人、世界书、心迹、TO DO、倒数日等数据，并初始化跨窗口版本同步
//   - Storage.syncStaleKeysFromDB(keys): 切回前台或打开设置前轻量核对版本元数据，补同步冻结期间漏收的变更
//   - Storage.patchSettings(patcher): 供天气缓存、主动消息运行态等后台任务局部更新 settings，绝不覆写用户预设与外观配置
//   - Storage.importSettingsOnlyFromBackup(rawData): 仅从备份恢复全局设置、所有预设与桌面互动日志（完整保留现有聊天与记忆等业务数据）
//   - Storage.importInteractionDataOnlyFromBackup(rawData): 仅从备份恢复聊天、群聊、记忆、心笺、心迹、论坛、世界书等全部交互内容数据（完整保留现有全局设置与预设）
//   - Storage.incrementDesktopActivity(dateKey, delta): 串行提交每日互动增量并同步内存态
//   - Storage.syncDesktopActivityFromDB(): 从 IndexedDB 同步其他窗口写入的最新互动计数
//   - Storage.saveContacts(): 保存联系人
//   - Storage.saveGroupChats(nextGroups): 保存群聊列表（受跨标签页版本世代锁保护）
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
            tx.oncomplete = () => db.close?.();
            tx.onabort = () => db.close?.();
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => { db.close?.(); reject(req.error); };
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
            tx.oncomplete = () => db.close?.();
            tx.onabort = () => db.close?.();
            req.onsuccess = () => {
                const cursor = req.result;
                if (!cursor) return resolve(rows);
                rows[String(cursor.key).slice(prefix.length)] = cursor.value;
                cursor.continue();
            };
            req.onerror = () => { db.close?.(); reject(req.error); };
        });
    },

    // ★ 前台时长只提交增量；读与累加在同一事务内，多标签快速切换不会覆盖彼此的记录。
    async addDurations(deltas) {
        if (typeof Storage !== 'undefined' && Storage._frozenForReload) return;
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

    // ★ 桌面互动日志只提交单日增量；读与累加在同一 readwrite 事务内完成，多窗口并存绝不互相冲掉历史数据。
    async addDesktopActivity(key, dateKey, delta = 1) {
        if (typeof Storage !== 'undefined' && Storage._frozenForReload) return null;
        if (!key || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || '')) || !Number.isFinite(delta) || delta <= 0) {
            return null;
        }
        const db = await this.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.storeName, 'readwrite');
            const store = tx.objectStore(this.storeName);
            let nextRecord = null;
            const req = store.get(key);
            req.onsuccess = () => {
                const raw = req.result && typeof req.result === 'object' && !Array.isArray(req.result)
                    ? req.result
                    : {};
                const rawDays = raw.days && typeof raw.days === 'object' && !Array.isArray(raw.days)
                    ? raw.days
                    : {};
                const days = { ...rawDays };
                const previous = Math.floor(Number(days[dateKey] || 0));
                days[dateKey] = (Number.isFinite(previous) && previous > 0 ? previous : 0) + Math.floor(delta);
                nextRecord = { days };
                store.put(nextRecord, key);
            };
            req.onerror = () => reject(req.error);
            tx.oncomplete = () => { db.close?.(); resolve(nextRecord); };
            tx.onabort = () => { db.close?.(); reject(tx.error || new Error('互动日志保存事务已取消')); };
        });
    },

    // ★ 默认统一等待 tx.oncomplete 真正提交磁盘后才返回成功；防止 put 刚进队列就提前弹窗“已保存”，实则因配额/中止回滚。
    async set(key, value, waitForCommit = true) {
        if (typeof Storage !== 'undefined' && Storage._frozenForReload) return;
        const db = await this.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.storeName, 'readwrite');
            const store = tx.objectStore(this.storeName);
            const req = store.put(value, key);
            req.onsuccess = () => { if (!waitForCommit) resolve(); };
            req.onerror = () => reject(req.error);
            tx.oncomplete = () => { db.close?.(); if (waitForCommit) resolve(); };
            tx.onabort = () => { db.close?.(); reject(tx.error || new Error('保存事务已取消')); };
        });
    },

    _canUseTransaction() {
        return typeof indexedDB !== 'undefined' || this.open !== this._defaultOpen;
    },

    // ★ 带版本世代锁的同事务原子写入：
    //   在同一 readwrite 事务内先核对磁盘最新版本号 diskRev；
    //   若 expectedRev < diskRev（当前标签页是未刷新的旧内存快照），直接拒绝覆盖并读回磁盘最新值供本页对齐。
    async guardedSet(key, value, revMetaKey, expectedRev) {
        if (typeof Storage !== 'undefined' && Storage._frozenForReload) {
            return { conflict: false, nextRev: typeof expectedRev === 'number' ? expectedRev : 1, frozen: true };
        }
        if (!revMetaKey || typeof expectedRev !== 'number') {
            await this.set(key, value, true);
            return { conflict: false, nextRev: 1 };
        }
        if (!this._canUseTransaction()) {
            const rawMeta = (await this.get(revMetaKey)) || {};
            const diskRev = Math.max(0, Math.floor(Number(rawMeta[key] || 0)));
            if (expectedRev < diskRev) {
                return { conflict: true, diskRev, latestValue: await this.get(key) };
            }
            const nextRev = diskRev + 1;
            await this.set(key, value, true);
            await this.set(revMetaKey, { ...rawMeta, [key]: nextRev }, true);
            return { conflict: false, nextRev };
        }
        const db = await this.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.storeName, 'readwrite');
            const store = tx.objectStore(this.storeName);
            let outcome = null;

            const metaReq = store.get(revMetaKey);
            metaReq.onsuccess = () => {
                const rawMeta = metaReq.result && typeof metaReq.result === 'object' && !Array.isArray(metaReq.result)
                    ? metaReq.result
                    : {};
                const diskRev = Math.max(0, Math.floor(Number(rawMeta[key] || 0)));

                if (expectedRev < diskRev) {
                    const latestReq = store.get(key);
                    latestReq.onsuccess = () => {
                        outcome = {
                            conflict: true,
                            diskRev,
                            latestValue: latestReq.result
                        };
                    };
                    latestReq.onerror = () => reject(latestReq.error);
                    return;
                }

                const nextRev = diskRev + 1;
                store.put(value, key);
                store.put({ ...rawMeta, [key]: nextRev }, revMetaKey);
                outcome = { conflict: false, nextRev };
            };
            metaReq.onerror = () => reject(metaReq.error);

            tx.oncomplete = () => {
                db.close?.();
                resolve(outcome || { conflict: false, nextRev: expectedRev + 1 });
            };
            tx.onabort = () => {
                db.close?.();
                reject(tx.error || new Error('保存事务已取消'));
            };
        });
    },

    // ★ 同事务局部更新对象记录：先从磁盘读出最新对象，仅修改指定运行态子字段并递增版本号，绝不用当前标签页旧快照覆盖其它字段。
    async patchRecord(key, revMetaKey, patcher, fallbackBase = {}) {
        if (typeof Storage !== 'undefined' && Storage._frozenForReload) return null;
        if (!this._canUseTransaction()) {
            const diskVal = await this.get(key);
            const base = diskVal && typeof diskVal === 'object' && !Array.isArray(diskVal) ? diskVal : fallbackBase;
            const nextValue = { ...base };
            patcher(nextValue);
            let prevDiskRev = 0;
            let nextRev = 1;
            await this.set(key, nextValue, true);
            if (revMetaKey) {
                const rawMeta = (await this.get(revMetaKey)) || {};
                prevDiskRev = Math.max(0, Math.floor(Number(rawMeta[key] || 0)));
                nextRev = prevDiskRev + 1;
                await this.set(revMetaKey, { ...rawMeta, [key]: nextRev }, true);
            }
            return { nextValue, prevDiskRev, nextRev };
        }
        const db = await this.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.storeName, 'readwrite');
            const store = tx.objectStore(this.storeName);
            let result = null;

            const valReq = store.get(key);
            valReq.onsuccess = () => {
                const diskVal = valReq.result && typeof valReq.result === 'object' && !Array.isArray(valReq.result)
                    ? valReq.result
                    : fallbackBase;
                const nextValue = { ...diskVal };
                patcher(nextValue);

                if (!revMetaKey) {
                    store.put(nextValue, key);
                    result = { nextValue, prevDiskRev: 0, nextRev: 1 };
                    return;
                }

                const metaReq = store.get(revMetaKey);
                metaReq.onsuccess = () => {
                    const rawMeta = metaReq.result && typeof metaReq.result === 'object' && !Array.isArray(metaReq.result)
                        ? metaReq.result
                        : {};
                    const prevDiskRev = Math.max(0, Math.floor(Number(rawMeta[key] || 0)));
                    const nextRev = prevDiskRev + 1;
                    store.put(nextValue, key);
                    store.put({ ...rawMeta, [key]: nextRev }, revMetaKey);
                    result = { nextValue, prevDiskRev, nextRev };
                };
                metaReq.onerror = () => reject(metaReq.error);
            };
            valReq.onerror = () => reject(valReq.error);

            tx.oncomplete = () => {
                db.close?.();
                resolve(result);
            };
            tx.onabort = () => {
                db.close?.();
                reject(tx.error || new Error('局部更新事务已取消'));
            };
        });
    },

    async remove(key) {
        const db = await this.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.storeName, 'readwrite');
            const store = tx.objectStore(this.storeName);
            const req = store.delete(key);
            req.onerror = () => reject(req.error);
            tx.oncomplete = () => { db.close?.(); resolve(); };
            tx.onabort = () => { db.close?.(); reject(tx.error || new Error('删除事务已取消')); };
        });
    },
    
    async clear() {
        const db = await this.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(this.storeName, 'readwrite');
            const store = tx.objectStore(this.storeName);
            const req = store.clear();
            req.onerror = () => reject(req.error);
            tx.oncomplete = () => { db.close?.(); resolve(); };
            tx.onabort = () => { db.close?.(); reject(tx.error || new Error('清空事务已取消')); };
        });
    },

    // ★ 恢复使用同一笔事务清库和回填；若传入 revMetaKey，会同步抬高所有数据键版本号，防止其他未刷新的旧窗口在恢复后反向覆盖。
    async replaceAll(entries, revMetaKey = '') {
        const db = await this.open();
        try {
            await new Promise((resolve, reject) => {
                const tx = db.transaction(this.storeName, 'readwrite');
                tx.oncomplete = () => resolve();
                tx.onabort = () => reject(tx.error || new Error('恢复事务已取消'));
                const store = tx.objectStore(this.storeName);

                const performReplace = (prevMeta = {}) => {
                    try {
                        store.clear();
                        const nextMeta = {};
                        for (const [k, v] of Object.entries(prevMeta || {})) {
                            nextMeta[k] = Math.max(0, Math.floor(Number(v || 0))) + 1;
                        }
                        for (const [key, value] of entries) {
                            if (revMetaKey && key === revMetaKey) continue;
                            store.put(value, key);
                            if (revMetaKey) {
                                nextMeta[key] = Math.max(0, Math.floor(Number(prevMeta?.[key] || 0))) + 1;
                            }
                        }
                        if (revMetaKey) {
                            store.put(nextMeta, revMetaKey);
                        }
                    } catch (error) {
                        tx.abort();
                        reject(error);
                    }
                };

                if (revMetaKey && typeof store.get === 'function') {
                    const metaReq = store.get(revMetaKey);
                    metaReq.onsuccess = () => {
                        const prevMeta = metaReq.result && typeof metaReq.result === 'object' && !Array.isArray(metaReq.result)
                            ? metaReq.result
                            : {};
                        performReplace(prevMeta);
                    };
                    metaReq.onerror = () => performReplace({});
                } else {
                    performReplace({});
                }
            });
        } finally {
            db.close?.();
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
            tx.oncomplete = () => db.close?.();
            tx.onabort = () => db.close?.();
            
            const data = {};

            request.onsuccess = (event) => {
                const cursor = event.target.result;
                if (cursor) {
                    data[cursor.key] = cursor.value; 
                    cursor.continue();
                } else {
                    resolve(data); 
                }
            };
            
            request.onerror = (e) => { db.close?.(); reject(e.target.error); };
        });
    }
    
};
DB._defaultOpen = DB.open;

// =========================================
// 2. STORAGE SERVICE (本地持久化 - IndexedDB 版)
// =========================================
const Storage = {
    _desktopActivityQueue: Promise.resolve(),
    _pendingDesktopActivityDeltas: {},
    _keyWriteQueues: {},
    _keyRevs: {},
    _deferredReloadKeys: new Set(),
    _revGuardReady: false,
    // ★ 备份恢复落盘并等待页面刷新期间冻结当前页一切 DB 写入，防止定时器或误点覆盖刚恢复的数据。
    _frozenForReload: false,
    _tabId: `tab_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    _syncChannel: null,

    // ★ 按数据键串行化本标签页内的写入与同步，既保证落盘顺序，也避免同页连续保存误判成跨窗口版本冲突。
    _enqueueKeyWrite(key, taskFn) {
        const prev = this._keyWriteQueues[key] || Promise.resolve();
        const next = prev.then(taskFn);
        this._keyWriteQueues[key] = next.catch(() => {});
        return next;
    },

    // ★ 初始化浏览器原生 BroadcastChannel：任一窗口保存设置/预设/互动日志/核心列表后，其余打开的同源窗口自动热同步。
    initCrossTabSync() {
        if (this._syncChannel || typeof BroadcastChannel !== 'function') return;
        try {
            this._syncChannel = new BroadcastChannel('telewindy_storage_sync_v1');
            this._syncChannel.onmessage = (event) => {
                const msg = event?.data;
                if (!msg || msg.tabId === this._tabId) return;
                if (msg.type === 'key_updated' && msg.key) {
                    const localRev = Math.max(0, Math.floor(Number(this._keyRevs[msg.key] || 0)));
                    if (typeof msg.rev === 'number' && msg.rev <= localRev && msg.key !== CONFIG.DESKTOP_ACTIVITY_KEY) return;
                    // ★ 大体量联系人与群聊记录（含聊天原图时可达 40MB+）在后台隐藏标签页先只标记待同步，等切回前台再一次性读取，避免手机端后台占内存。
                    if ((msg.key === CONFIG.STORAGE_KEY || msg.key === CONFIG.GROUP_CHAT_KEY) && typeof document !== 'undefined' && document.hidden) {
                        this._deferredReloadKeys.add(msg.key);
                        return;
                    }
                    this.reloadKeyFromDB(msg.key).catch(err => console.warn('[Storage] 跨标签页同步失败:', err));
                } else if (msg.type === 'full_restore') {
                    // 其他窗口执行了整库恢复时，将本页已加载版本号置零，确保本页未刷新前绝不能用旧内存覆盖新库。
                    for (const k of Object.keys(this._keyRevs)) {
                        this._keyRevs[k] = -1;
                    }
                }
            };
            if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
                document.addEventListener('visibilitychange', () => {
                    if (!document.hidden && this._deferredReloadKeys.size > 0) {
                        const pendingKeys = [...this._deferredReloadKeys];
                        this._deferredReloadKeys.clear();
                        pendingKeys.forEach(k => {
                            this.reloadKeyFromDB(k).catch(err => console.warn('[Storage] 前台补同步失败:', err));
                        });
                    }
                });
            }
        } catch (error) {
            console.warn('[Storage] BroadcastChannel 初始化跳过:', error);
        }
    },

    _broadcastKeyUpdate(key, rev) {
        if (!this._syncChannel) return;
        try {
            this._syncChannel.postMessage({ type: 'key_updated', tabId: this._tabId, key, rev });
        } catch (_) {}
    },

    _isSettingsModalEditing() {
        if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return false;
        const mainModal = document.getElementById('main-modal');
        return Boolean(mainModal && !mainModal.classList?.contains?.('hidden'));
    },

    _applyLoadedSettingsToMemory(loadedSettings) {
        const incoming = loadedSettings && typeof loadedSettings === 'object' && !Array.isArray(loadedSettings)
            ? loadedSettings
            : {};
        const merged = { ...CONFIG.DEFAULT, ...incoming };
        merged.PROACTIVE_MESSAGES = {
            ...JSON.parse(JSON.stringify(CONFIG.DEFAULT.PROACTIVE_MESSAGES)),
            ...(incoming.PROACTIVE_MESSAGES && typeof incoming.PROACTIVE_MESSAGES === 'object'
                ? incoming.PROACTIVE_MESSAGES
                : {})
        };
        if (!Array.isArray(merged.API_PRESETS)) merged.API_PRESETS = [];
        if (!Array.isArray(merged.SYSTEM_PROMPT_PRESETS)) merged.SYSTEM_PROMPT_PRESETS = [];
        if (!Array.isArray(merged.CSS_PRESETS)) merged.CSS_PRESETS = [];
        if (merged.SYSTEM_PROMPT === undefined) merged.SYSTEM_PROMPT = CONFIG.SYSTEM_PROMPT;
        delete merged.DESKTOP_ACTIVITY;
        STATE.settings = merged;
    },

    _refreshUIAfterKeySync(key) {
        if (key === CONFIG.SETTINGS_KEY) {
            if (typeof UI !== 'undefined') {
                UI.applyAppearance?.();
                UI.renderPresetMenu?.();
                UI.renderRequestBodyPresetMenu?.();
                UI.renderSystemPromptPresetMenu?.();
                UI.renderCssPresetMenu?.();
                UI.renderVisionPresetMenu?.();
            }
            if (typeof App !== 'undefined') {
                App.renderDesktopSignature?.();
                App.renderDesktopSwitches?.();
                App.updateDesktopClock?.();
                App.syncDailyLogToggles?.();
            }
        } else if (key === CONFIG.DESKTOP_ACTIVITY_KEY) {
            if (STATE.currentMainView === 'desktop' && typeof App !== 'undefined' && typeof App.renderDesktopActivity === 'function') {
                App.renderDesktopActivity(true);
            }
        } else if (key === CONFIG.STORAGE_KEY) {
            if (typeof UI !== 'undefined') UI.renderContacts?.();
            if (typeof App !== 'undefined') App.renderDesktopRecentContacts?.();
        } else if (key === CONFIG.GROUP_CHAT_KEY) {
            if (typeof UI !== 'undefined') UI.renderContacts?.();
            if (globalThis.GroupChat?.currentId) {
                globalThis.GroupChat.renderMessages?.(globalThis.GroupChat.currentId);
            }
        } else if (key === CONFIG.DAILY_LOGS_KEY) {
            if (typeof App !== 'undefined' && typeof document !== 'undefined') {
                if (document.getElementById('view-daily-log')?.style?.display === 'flex') {
                    App.renderDailyLogPage?.();
                }
            }
        } else if (key === CONFIG.XI_SHI_KEY) {
            if (typeof XiShi !== 'undefined' && typeof document !== 'undefined') {
                if (document.getElementById('view-xi-shi')?.style?.display === 'flex') XiShi.render('xi-shi');
                else if (document.getElementById('view-xi-shi-detail')?.style?.display === 'flex') XiShi.render('xi-shi-detail');
            }
        }
    },

    // ★ 收到其他窗口更新通知时，按单键轻量重读最新磁盘记录；若用户正打开主设置弹窗编辑草稿，暂不强刷表单，保留旧版本号由保存锁兜底。
    async reloadKeyFromDB(key) {
        if (!key) return false;
        if (key === CONFIG.SETTINGS_KEY && this._isSettingsModalEditing()) {
            return false;
        }
        if (key === CONFIG.DESKTOP_ACTIVITY_KEY) {
            const changed = await this.syncDesktopActivityFromDB();
            if (changed) this._refreshUIAfterKeySync(key);
            return changed;
        }

        return this._enqueueKeyWrite(key, async () => {
            const [latestValue, revMeta] = await Promise.all([
                DB.get(key),
                CONFIG.STORAGE_REV_KEY ? DB.get(CONFIG.STORAGE_REV_KEY) : Promise.resolve(null)
            ]);
            if (latestValue === undefined) return false;

            if (key === CONFIG.SETTINGS_KEY) {
                this._applyLoadedSettingsToMemory(latestValue);
            } else if (key === CONFIG.STORAGE_KEY && Array.isArray(latestValue)) {
                // 若当前窗口正在等待聊天回复，不强行替换内存数组引用，留待版本锁保护。
                if (STATE.chatRequestActive || STATE.typingContactId) return false;
                STATE.contacts = latestValue;
            } else if (key === CONFIG.GROUP_CHAT_KEY && Array.isArray(latestValue)) {
                if (!globalThis.GroupChat || globalThis.GroupChat.turns?.size) return false;
                globalThis.GroupChat.groups = latestValue;
                globalThis.GroupChat.lastSentAt = Math.max(0, ...latestValue.map(group => group?.history?.at?.(-1)?.sentAt || 0));
            } else if (key === CONFIG.WORLD_INFO_KEY && Array.isArray(latestValue)) {
                STATE.worldInfoBooks = latestValue;
            } else if (key === CONFIG.MOMENTS_KEY && Array.isArray(latestValue)) {
                STATE.moments = latestValue;
            } else if (key === CONFIG.MOMENTS_SETTINGS_KEY && latestValue && typeof latestValue === 'object') {
                STATE.momentsSettings = { ...JSON.parse(JSON.stringify(CONFIG.DEFAULT.MOMENTS_SETTINGS)), ...latestValue };
            } else if (key === CONFIG.TODO_PLANS_KEY && Array.isArray(latestValue)) {
                STATE.todoPlans = latestValue;
            } else if (key === CONFIG.COUNTDOWN_DAYS_KEY && Array.isArray(latestValue)) {
                STATE.countdownDays = latestValue;
            } else if (key === CONFIG.CHARACTER_SCHEDULES_KEY && Array.isArray(latestValue)) {
                STATE.characterSchedules = latestValue;
            } else if (key === CONFIG.CHARACTER_MEMORIES_KEY && Array.isArray(latestValue)) {
                STATE.characterMemories = latestValue;
            } else if (key === CONFIG.DAILY_LOGS_KEY && latestValue && typeof latestValue === 'object' && !Array.isArray(latestValue)) {
                STATE.dailyLogs = latestValue;
            } else if (key === CONFIG.CHARACTER_HEART_NOTES_KEY && Array.isArray(latestValue)) {
                STATE.characterHeartNotes = latestValue;
            } else if (key === CONFIG.XI_SHI_KEY && Array.isArray(latestValue)) {
                STATE.xiShiRecords = this.prepareXiShiRecords(latestValue);
            }

            if (revMeta && typeof revMeta === 'object') {
                this._keyRevs[key] = Math.max(0, Math.floor(Number(revMeta[key] || 0)));
            }
            this._refreshUIAfterKeySync(key);
            return true;
        });
    },

    // ★ 切回前台或打开主设置前轻量核对本机版本元数据：弥补后台冻结期间丢失的 BroadcastChannel 通知，平时无变更时 0 大包读取。
    async syncStaleKeysFromDB(keys = [CONFIG.SETTINGS_KEY]) {
        if (this._frozenForReload || !this._revGuardReady || !CONFIG.STORAGE_REV_KEY) return false;
        const targetKeys = (Array.isArray(keys) ? keys : [keys]).filter(Boolean);
        if (!targetKeys.length) return false;

        let revMeta = null;
        try {
            revMeta = await DB.get(CONFIG.STORAGE_REV_KEY);
        } catch (error) {
            console.warn('[Storage] 核对版本元数据失败:', error);
            return false;
        }
        if (!revMeta || typeof revMeta !== 'object' || Array.isArray(revMeta)) return false;

        let anySynced = false;
        for (const key of targetKeys) {
            const diskRev = Math.max(0, Math.floor(Number(revMeta[key] || 0)));
            const localRev = Math.floor(Number(this._keyRevs[key] ?? 0));
            if (diskRev > localRev) {
                const synced = await this.reloadKeyFromDB(key);
                if (synced) anySynced = true;
            }
        }
        return anySynced;
    },

    // ★ 受版本世代锁保护的通用写库入口：
    //   若当前标签页长期未刷新、版本号落后于磁盘（expectedRev < diskRev），立即拦截覆盖并将磁盘最新数据拉回本页内存。
    async _saveGuarded(key, valueGetter, onConflictSync, options = {}) {
        if (this._frozenForReload) {
            return { conflict: false, frozen: true };
        }
        if (!this._revGuardReady || !CONFIG.STORAGE_REV_KEY || !Object.hasOwn(this._keyRevs, key)) {
            const val = typeof valueGetter === 'function' ? valueGetter() : valueGetter;
            await DB.set(key, val, true);
            return { conflict: false };
        }

        return this._enqueueKeyWrite(key, async () => {
            const expectedRev = Math.floor(Number(this._keyRevs[key] ?? 0));
            const val = typeof valueGetter === 'function' ? valueGetter() : valueGetter;
            const res = await DB.guardedSet(key, val, CONFIG.STORAGE_REV_KEY, expectedRev);

            if (res.conflict) {
                console.warn(`[Storage] 已拦截过期标签页覆盖 ${key} (localRev=${expectedRev}, diskRev=${res.diskRev})`);
                if (res.latestValue !== undefined && typeof onConflictSync === 'function') {
                    onConflictSync(res.latestValue);
                }
                this._keyRevs[key] = res.diskRev;
                this._refreshUIAfterKeySync(key);
                if (!options.silentConflict && typeof Toast !== 'undefined' && typeof Toast.show === 'function') {
                    Toast.show('其他窗口已更新过数据，已自动同步最新内容以防旧页覆盖', {
                        icon: 'triangle-exclamation-point',
                        duration: 2800
                    });
                }
                if (options.throwOnConflict) {
                    const conflictErr = new Error('其他窗口已更新过数据，已自动同步最新内容以防旧页覆盖');
                    conflictErr.code = 'STALE_TAB_CONFLICT';
                    throw conflictErr;
                }
                return { conflict: true, diskRev: res.diskRev };
            }

            this._keyRevs[key] = res.nextRev;
            this._broadcastKeyUpdate(key, res.nextRev);
            return { conflict: false, nextRev: res.nextRev };
        });
    },

    // ★ 供天气缓存、主动消息运行态等后台定时/唤醒任务使用的局部更新接口：
    //   在同一事务内基于磁盘最新 settings 只改运行态子字段，物理上绝不覆盖其他窗口刚整理好的 API_PRESETS / 请求体预设 / CSS。
    async patchSettings(patcher) {
        if (typeof patcher !== 'function') return STATE.settings;
        if (this._frozenForReload) return STATE.settings;
        if (!this._revGuardReady || !CONFIG.STORAGE_REV_KEY) {
            patcher(STATE.settings);
            await DB.set(CONFIG.SETTINGS_KEY, STATE.settings, true);
            return STATE.settings;
        }

        return this._enqueueKeyWrite(CONFIG.SETTINGS_KEY, async () => {
            if (this._frozenForReload) return STATE.settings;
            const localRev = Math.floor(Number(this._keyRevs[CONFIG.SETTINGS_KEY] ?? 0));
            const res = await DB.patchRecord(
                CONFIG.SETTINGS_KEY,
                CONFIG.STORAGE_REV_KEY,
                (latest) => {
                    // 确保默认项齐全且剔除已拆分的旧 DESKTOP_ACTIVITY 冗余字段
                    Object.assign(latest, { ...CONFIG.DEFAULT, ...latest });
                    delete latest.DESKTOP_ACTIVITY;
                    patcher(latest);
                },
                { ...CONFIG.DEFAULT, ...STATE.settings }
            );
            if (res && res.nextValue) {
                const prevDiskRev = Math.max(0, Math.floor(Number(res.prevDiskRev ?? 0)));
                if (localRev >= prevDiskRev) {
                    // ★ 本页原本就是磁盘最新态：只在内存原地应用运行态补丁，不整包替换 STATE.settings，避免冲掉同页正排队等待 saveSettings() 的最新修改。
                    patcher(STATE.settings);
                    this._keyRevs[CONFIG.SETTINGS_KEY] = res.nextRev;
                } else if (!this._isSettingsModalEditing()) {
                    // ★ 本页已落后于磁盘且主设置弹窗未打开：同步最新磁盘配置并刷新界面后再推进版本号。
                    this._applyLoadedSettingsToMemory(res.nextValue);
                    this._keyRevs[CONFIG.SETTINGS_KEY] = res.nextRev;
                    this._refreshUIAfterKeySync(CONFIG.SETTINGS_KEY);
                } else {
                    // ★ 本页已落后于磁盘且主设置弹窗正开着：只补内存运行态子项，严禁推进 _keyRevs[SETTINGS_KEY]，保留落后版本号供 _saveGuarded 拦截旧页覆盖。
                    patcher(STATE.settings);
                }
                this._broadcastKeyUpdate(CONFIG.SETTINGS_KEY, res.nextRev);
            }
            return STATE.settings;
        });
    },

    getLocalDateKey(now = new Date()) {
        return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    },

    // ★ 统一清洗互动日志结构：只保留合法 YYYY-MM-DD 的正整数计数，剔除历史遗留的 lastRenderDate 等 UI 缓存字段。
    normalizeDesktopActivity(raw) {
        const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
        const rawDays = source.days && typeof source.days === 'object' && !Array.isArray(source.days)
            ? source.days
            : {};
        const days = {};
        for (const [dateKey, count] of Object.entries(rawDays)) {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) continue;
            const value = Math.floor(Number(count));
            if (Number.isFinite(value) && value > 0) {
                days[dateKey] = value;
            }
        }
        return { days };
    },

    // ★ 把已落盘记录与当前标签页仍在排队写入的增量叠加，避免连续高频发送时内存数字短暂回跳。
    _applyDesktopActivityWithPending(baseRecord) {
        const normalized = this.normalizeDesktopActivity(baseRecord);
        for (const [dateKey, pending] of Object.entries(this._pendingDesktopActivityDeltas)) {
            const extra = Math.floor(Number(pending || 0));
            if (extra > 0) {
                normalized.days[dateKey] = Number(normalized.days[dateKey] || 0) + extra;
            }
        }
        return normalized;
    },

    _areDesktopActivityDaysEqual(daysA = {}, daysB = {}) {
        const keysA = Object.keys(daysA).filter(k => Number(daysA[k] || 0) > 0);
        const keysB = Object.keys(daysB).filter(k => Number(daysB[k] || 0) > 0);
        if (keysA.length !== keysB.length) return false;
        return keysA.every(key => Number(daysA[key] || 0) === Number(daysB[key] || 0));
    },

    // ★ 加载并迁移桌面互动日志：独立存储于 DESKTOP_ACTIVITY_KEY，兼容旧版 settings.DESKTOP_ACTIVITY 平滑迁入。
    async loadDesktopActivity(legacySettingsActivity = null) {
        this._pendingDesktopActivityDeltas = {};
        if (!CONFIG.DESKTOP_ACTIVITY_KEY) {
            STATE.desktopActivity = this.normalizeDesktopActivity(legacySettingsActivity);
            return STATE.desktopActivity;
        }

        const storedRaw = await DB.get(CONFIG.DESKTOP_ACTIVITY_KEY);
        const hasStoredRecord = Boolean(storedRaw && typeof storedRaw === 'object' && !Array.isArray(storedRaw));
        const activity = this.normalizeDesktopActivity(storedRaw);
        let shouldPersist = !hasStoredRecord;

        // 兼容老版本或旧备份里的 settings.DESKTOP_ACTIVITY：按日期取较大值合并，绝不用空/旧快照冲掉已有记录。
        const legacy = this.normalizeDesktopActivity(legacySettingsActivity);
        for (const [dateKey, count] of Object.entries(legacy.days)) {
            if (count > Number(activity.days[dateKey] || 0)) {
                activity.days[dateKey] = count;
                shouldPersist = true;
            }
        }

        if (shouldPersist) {
            await DB.set(CONFIG.DESKTOP_ACTIVITY_KEY, activity, true);
        }

        // ★ 独立 key 已稳妥落盘后，清理 settings 里的历史冗余字段，避免后续每次保存设置携带旧副本。
        if (STATE.settings && Object.hasOwn(STATE.settings, 'DESKTOP_ACTIVITY')) {
            delete STATE.settings.DESKTOP_ACTIVITY;
            await this.patchSettings(latest => { delete latest.DESKTOP_ACTIVITY; });
        }

        STATE.desktopActivity = activity;
        STATE.desktopActivityRenderedDate = '';
        return activity;
    },

    // ★ 串行提交每日互动 +1：不读写整包 STATE.settings，仅更新几 KB 的独立计数记录。
    incrementDesktopActivity(dateKey, delta = 1) {
        const cleanDelta = Math.floor(Number(delta || 0));
        if (!CONFIG.DESKTOP_ACTIVITY_KEY || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || '')) || cleanDelta <= 0) {
            return Promise.resolve(STATE.desktopActivity);
        }
        this._pendingDesktopActivityDeltas[dateKey] = Number(this._pendingDesktopActivityDeltas[dateKey] || 0) + cleanDelta;

        const task = this._desktopActivityQueue.then(async () => {
            try {
                const saved = await DB.addDesktopActivity(CONFIG.DESKTOP_ACTIVITY_KEY, dateKey, cleanDelta);
                this._pendingDesktopActivityDeltas[dateKey] = Math.max(
                    0,
                    Number(this._pendingDesktopActivityDeltas[dateKey] || 0) - cleanDelta
                );
                if (!this._pendingDesktopActivityDeltas[dateKey]) {
                    delete this._pendingDesktopActivityDeltas[dateKey];
                }
                if (saved) {
                    STATE.desktopActivity = this._applyDesktopActivityWithPending(saved);
                    this._broadcastKeyUpdate(CONFIG.DESKTOP_ACTIVITY_KEY, Date.now());
                }
                return STATE.desktopActivity;
            } catch (error) {
                this._pendingDesktopActivityDeltas[dateKey] = Math.max(
                    0,
                    Number(this._pendingDesktopActivityDeltas[dateKey] || 0) - cleanDelta
                );
                if (!this._pendingDesktopActivityDeltas[dateKey]) {
                    delete this._pendingDesktopActivityDeltas[dateKey];
                }
                throw error;
            }
        });
        this._desktopActivityQueue = task.catch(error => console.warn('[DesktopActivity] 互动计数保存失败:', error));
        return task;
    },

    // ★ 多标签页 / 分屏窗口回到前台或切回桌面时轻量对齐最新互动日志；若其他窗口有新增计数则返回 true 供 UI 刷新。
    async syncDesktopActivityFromDB() {
        if (!CONFIG.DESKTOP_ACTIVITY_KEY) return false;
        let changed = false;
        const task = this._desktopActivityQueue.then(async () => {
            const storedRaw = await DB.get(CONFIG.DESKTOP_ACTIVITY_KEY);
            if (!storedRaw || typeof storedRaw !== 'object') return false;
            const merged = this._applyDesktopActivityWithPending(storedRaw);
            const prevDays = STATE.desktopActivity?.days || {};
            if (!this._areDesktopActivityDaysEqual(prevDays, merged.days)) {
                changed = true;
                STATE.desktopActivityRenderedDate = '';
            }
            STATE.desktopActivity = merged;
            return changed;
        });
        this._desktopActivityQueue = task.catch(error => console.warn('[DesktopActivity] 同步最新互动日志失败:', error));
        await this._desktopActivityQueue;
        return changed;
    },

    // 初始化/加载数据
    async load() {
        // ------------------------------------------------
        // 0. 初始化跨标签页版本世代锁与同步通道
        // ------------------------------------------------
        this._frozenForReload = false;
        this._keyRevs = {};
        this._revGuardReady = false;
        let initialRevs = {};
        if (CONFIG.STORAGE_REV_KEY) {
            try {
                const storedRevs = await DB.get(CONFIG.STORAGE_REV_KEY);
                if (storedRevs && typeof storedRevs === 'object' && !Array.isArray(storedRevs)) {
                    initialRevs = storedRevs;
                }
            } catch (e) {
                console.warn('[Storage] 读取版本元数据跳过:', e);
            }
        }
        const trackedKeys = [
            CONFIG.SETTINGS_KEY, CONFIG.STORAGE_KEY, CONFIG.GROUP_CHAT_KEY, CONFIG.WORLD_INFO_KEY,
            CONFIG.MOMENTS_KEY, CONFIG.MOMENTS_SETTINGS_KEY, CONFIG.TODO_PLANS_KEY,
            CONFIG.COUNTDOWN_DAYS_KEY, CONFIG.CHARACTER_SCHEDULES_KEY,
            CONFIG.CHARACTER_MEMORIES_KEY, CONFIG.DAILY_LOGS_KEY, CONFIG.CHARACTER_HEART_NOTES_KEY, CONFIG.XI_SHI_KEY
        ].filter(Boolean);
        for (const k of trackedKeys) {
            this._keyRevs[k] = Math.max(0, Math.floor(Number(initialRevs[k] || 0)));
        }
        this._revGuardReady = Boolean(CONFIG.STORAGE_REV_KEY);
        this.initCrossTabSync();

        // ------------------------------------------------
        // 1. 加载设置 (Settings)
        // ------------------------------------------------
        // 优先从 IDB 读取
        let loadedSettings = await DB.get(CONFIG.SETTINGS_KEY);
        const hadIdbSettings = Boolean(loadedSettings && typeof loadedSettings === 'object');
        let migratedSettingsFromLs = false;

        // [数据迁移]: 如果 IDB 为空，尝试从 LocalStorage 读取旧数据
        if (!loadedSettings) {
            const lsSettings = localStorage.getItem(CONFIG.SETTINGS_KEY);
            if (lsSettings) {
                try {
                    loadedSettings = JSON.parse(lsSettings);
                    if (loadedSettings && typeof loadedSettings === 'object') {
                        migratedSettingsFromLs = true;
                    }
                } catch (e) {}
            }
        }
        loadedSettings = loadedSettings || {};

        // 兼容旧版 Theme (检查 LocalStorage，因为这是历史遗留位置)
        const legacyTheme = localStorage.getItem('appTheme');
        if (legacyTheme) {
            loadedSettings.THEME = legacyTheme;
            localStorage.removeItem('appTheme');
        }

        const legacyDesktopActivity = loadedSettings.DESKTOP_ACTIVITY && typeof loadedSettings.DESKTOP_ACTIVITY === 'object'
            ? JSON.parse(JSON.stringify(loadedSettings.DESKTOP_ACTIVITY))
            : null;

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
        if (Object.keys(loadedSettings).length === 0) {
            const oldUserAvatar = localStorage.getItem('fs_user_avatar');
            const oldWallpaper = localStorage.getItem('fs_wallpaper');
            if (oldUserAvatar) {
                STATE.settings.USER_AVATAR = oldUserAvatar;
                migratedSettingsFromLs = true;
            }
            if (oldWallpaper) {
                STATE.settings.WALLPAPER = oldWallpaper;
                migratedSettingsFromLs = true;
            }
        }

        // ★ 初始主题与旧版 localStorage 迁移的落库放在旧头像/壁纸检查之后，落盘完成后立即清理上古 localStorage 残留，杜绝异常时复活旧配置。
        if (cssPresetSeeded || migratedSettingsFromLs) await this.saveSettings();
        if (hadIdbSettings || migratedSettingsFromLs) {
            try {
                localStorage.removeItem?.(CONFIG.SETTINGS_KEY);
                localStorage.removeItem?.('fs_user_avatar');
                localStorage.removeItem?.('fs_wallpaper');
            } catch (_) {}
        }

        // ★ 桌面互动日志独立加载、旧字段迁移与一次性历史请求次数保守回填。
        try {
            await this.loadDesktopActivity(legacyDesktopActivity);
        } catch (error) {
            console.warn('读取桌面互动日志失败，已回退内存默认值:', error);
            STATE.desktopActivity = this.normalizeDesktopActivity(legacyDesktopActivity);
        }

        // ------------------------------------------------
        // 2. 加载联系人 (Contacts)
        // ------------------------------------------------
        let contactsData = await DB.get(CONFIG.STORAGE_KEY);
        const hadIdbContacts = Array.isArray(contactsData);
        let migratedContactsFromLs = false;
        
        // [数据迁移]: IDB 无数据，尝试读取 LS
        if (!contactsData) {
            const lsContacts = localStorage.getItem(CONFIG.STORAGE_KEY);
            if (lsContacts) {
                try {
                    contactsData = JSON.parse(lsContacts);
                    if (Array.isArray(contactsData)) migratedContactsFromLs = true;
                } catch (e) {}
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
        if (bubbleMigrationChanged || migratedContactsFromLs) await DB.set(CONFIG.STORAGE_KEY, STATE.contacts);
        // ★ IndexedDB 已有联系人数据或迁移落盘后，清理旧时代 localStorage 联系人残留。
        if (hadIdbContacts || migratedContactsFromLs) {
            try { localStorage.removeItem?.(CONFIG.STORAGE_KEY); } catch (_) {}
        }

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
        const hadIdbWi = Boolean(wiData);
        let migratedWiV2FromLs = false;

        // [数据迁移]: IDB 无数据，尝试读取 LS 的 V2 数据
        if (!wiData) {
            const lsWiV2 = localStorage.getItem(CONFIG.WORLD_INFO_KEY);
            if (lsWiV2) {
                try {
                    wiData = JSON.parse(lsWiV2);
                    if (wiData) migratedWiV2FromLs = true;
                } catch (e) {}
            }
        }

        if (wiData) {
            STATE.worldInfoBooks = wiData;
            if (migratedWiV2FromLs) await this.saveWorldInfo();
            if (hadIdbWi || migratedWiV2FromLs) {
                try {
                    localStorage.removeItem?.(CONFIG.WORLD_INFO_KEY);
                    localStorage.removeItem?.('teleWindy_world_info_v1');
                } catch (_) {}
            }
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
                        // 立即保存到 IDB 以完成迁移，并清理旧版 localStorage 残留
                        await this.saveWorldInfo();
                        try { localStorage.removeItem?.('teleWindy_world_info_v1'); } catch (_) {}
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

            const dailyLogs = await DB.get(CONFIG.DAILY_LOGS_KEY);
            STATE.dailyLogs = (dailyLogs && typeof dailyLogs === 'object' && !Array.isArray(dailyLogs)) ? dailyLogs : {};
            // ★ 生成中只是前端运行态；刷新/重开后重置为 false，避免某日卡死在生成中。
            Object.values(STATE.dailyLogs).forEach(record => {
                if (record && typeof record === 'object') record.isGenerating = false;
            });
        } catch (e) {
            console.warn("读取 TO DO / 倒数日 / 角色日程 / 角色记忆 / 每日记录数据失败 (可能是第一次运行):", e);
            STATE.todoPlans = [];
            STATE.countdownDays = [];
            STATE.characterSchedules = [];
            STATE.characterMemories = [];
            STATE.characterHeartNotes = [];
            STATE.dailyLogs = {};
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

        // ★ 启动期的迁移可能写入过若干键值；在 load 收尾重新对齐一次磁盘最新版本号快照。
        if (CONFIG.STORAGE_REV_KEY) {
            try {
                const latestRevs = await DB.get(CONFIG.STORAGE_REV_KEY);
                if (latestRevs && typeof latestRevs === 'object' && !Array.isArray(latestRevs)) {
                    for (const k of trackedKeys) {
                        this._keyRevs[k] = Math.max(0, Math.floor(Number(latestRevs[k] || 0)));
                    }
                }
            } catch (_) {}
        }
        console.log('Storage loaded via IndexedDB.');
    },

    // 保存联系人
    async saveContacts() {
        // IndexedDB 可以直接存对象，不需要 JSON.stringify
        // ★ 外部链路也会改正文；落库前同步气泡身份和兼容用的隐藏下标。
        STATE.contacts.forEach(contact => (contact.history || []).forEach(message => ChatBubbles.ensure(message)));
        return await this._saveGuarded(
            CONFIG.STORAGE_KEY,
            () => STATE.contacts,
            (latest) => { if (Array.isArray(latest)) STATE.contacts = latest; }
        );
    },

    // ★ 保存群聊列表：受跨标签页版本世代锁保护；若旧页面版本落后则自动同步最新群聊并抛错中止旧快照提交。
    async saveGroupChats(nextGroups) {
        if (!CONFIG.GROUP_CHAT_KEY) return { conflict: false };
        return await this._saveGuarded(
            CONFIG.GROUP_CHAT_KEY,
            () => nextGroups,
            (latest) => {
                if (Array.isArray(latest) && globalThis.GroupChat) {
                    globalThis.GroupChat.groups = latest;
                    globalThis.GroupChat.lastSentAt = Math.max(0, ...latest.map(g => g?.history?.at?.(-1)?.sentAt || 0));
                }
            },
            { throwOnConflict: true }
        );
    },

    // 保存设置（用户显式修改配置/预设时调用；受跨标签页版本世代锁保护，返回 { conflict } 供调用方判断是否落盘）
    async saveSettings(options = {}) {
        if (STATE.settings && Object.hasOwn(STATE.settings, 'DESKTOP_ACTIVITY')) {
            delete STATE.settings.DESKTOP_ACTIVITY;
        }
        return await this._saveGuarded(
            CONFIG.SETTINGS_KEY,
            () => STATE.settings,
            (latest) => this._applyLoadedSettingsToMemory(latest),
            options
        );
    },

    // 保存世界书
    async saveWorldInfo() {
        await this._saveGuarded(
            CONFIG.WORLD_INFO_KEY,
            () => STATE.worldInfoBooks,
            (latest) => { if (Array.isArray(latest)) STATE.worldInfoBooks = latest; }
        );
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
            // ★ 本机版本锁元数据、论坛加载锁和发言索引都属于本机运行态，备份只保留纯业务记录。
            if (CONFIG.STORAGE_REV_KEY && key === CONFIG.STORAGE_REV_KEY) continue;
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
        const objectKeys = new Set([CONFIG.SETTINGS_KEY, CONFIG.DESKTOP_ACTIVITY_KEY, CONFIG.MOMENTS_SETTINGS_KEY, CONFIG.POMODORO_KEY,
            CONFIG.DAILY_LOGS_KEY,
            CONFIG.MAIN_CONTEXT_LOG_KEY, CONFIG.AGENT_CONTEXT_LOG_KEY, CONFIG.PROACTIVE_CONTEXT_LOG_KEY]);
        const entries = Object.entries(data).filter(([key]) =>
            (!CONFIG.STORAGE_REV_KEY || key !== CONFIG.STORAGE_REV_KEY)
            && (typeof ForumStorage === 'undefined' || !ForumStorage.isLocalOnlyKey(key)));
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
        await DB.replaceAll(entries, CONFIG.STORAGE_REV_KEY || '');
        // ★ 整库恢复落盘后立即冻结当前页一切 DB 写入，防止刷新前的定时器、pagehide 或误点把旧内存写回新库。
        this._frozenForReload = true;
        if (this._syncChannel) {
            try { this._syncChannel.postMessage({ type: 'full_restore', tabId: this._tabId }); } catch (_) {}
        }
        console.log('备份恢复成功，已写入记录数：', entries.length);
    },

    // ★ 仅从备份恢复「全局设置、全部预设（API/请求体/系统提示词/CSS/视觉）及桌面互动日志」：
    //   完全保留当前数据库里的聊天记录、群聊、角色记忆、日程、心迹、世界书、论坛、夕拾与待办，
    //   且桌面互动日志按日期与当前库取较大值合并，今天已产生的新互动也不会丢失。
    async importSettingsOnlyFromBackup(rawData) {
        const data = rawData?.app === 'TeleWindy' ? rawData.data : rawData;
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            throw new Error('导入失败：备份格式不正确');
        }
        if (!Object.hasOwn(data, CONFIG.SETTINGS_KEY)) {
            throw new Error('导入失败：该备份中未找到设置与预设记录（' + CONFIG.SETTINGS_KEY + '）');
        }

        let parsedSettings = data[CONFIG.SETTINGS_KEY];
        if (typeof parsedSettings === 'string') {
            try {
                parsedSettings = JSON.parse(parsedSettings);
            } catch {
                throw new Error('导入失败：备份中的设置记录不是有效 JSON');
            }
        }
        if (!parsedSettings || typeof parsedSettings !== 'object' || Array.isArray(parsedSettings) || !Object.keys(parsedSettings).length) {
            throw new Error('导入失败：备份中的设置记录为空或格式不正确');
        }

        let cleanSettings = { ...parsedSettings };
        if (typeof cleanSettings.GIST_TOKEN === 'string' && cleanSettings.GIST_TOKEN.startsWith('ENC_')) {
            cleanSettings.GIST_TOKEN = atob(cleanSettings.GIST_TOKEN.slice(4));
        }

        // 同时兼容新版独立互动日志键与老备份（如 12.26 备份）中嵌在 settings.DESKTOP_ACTIVITY 里的真实互动日志
        let backupIndependentActivity = CONFIG.DESKTOP_ACTIVITY_KEY ? data[CONFIG.DESKTOP_ACTIVITY_KEY] : null;
        if (typeof backupIndependentActivity === 'string') {
            try { backupIndependentActivity = JSON.parse(backupIndependentActivity); } catch { backupIndependentActivity = null; }
        }
        const legacyEmbeddedActivity = cleanSettings.DESKTOP_ACTIVITY;
        delete cleanSettings.DESKTOP_ACTIVITY;

        const currentActivityRaw = CONFIG.DESKTOP_ACTIVITY_KEY ? await DB.get(CONFIG.DESKTOP_ACTIVITY_KEY) : null;
        const currentDiskSettings = await DB.get(CONFIG.SETTINGS_KEY);
        const mergedActivity = this.normalizeDesktopActivity(currentActivityRaw);
        // ★ 同时并入当前磁盘独立键、当前磁盘旧 settings 嵌套字段、当前内存缓存以及备份中的互动日志，按天取最大值，确保 12.27/12.28 等近期新数据 100% 不丢失。
        for (const candidate of [
            STATE.desktopActivity,
            currentDiskSettings?.DESKTOP_ACTIVITY,
            legacyEmbeddedActivity,
            backupIndependentActivity
        ]) {
            const norm = this.normalizeDesktopActivity(candidate);
            for (const [dateKey, count] of Object.entries(norm.days)) {
                if (count > Number(mergedActivity.days[dateKey] || 0)) {
                    mergedActivity.days[dateKey] = count;
                }
            }
        }

        // ★ 在同一读写事务内原子写入 settings、合并后的互动日志，并递增版本号拦住其他未刷新旧窗口。
        const db = await DB.open();
        let nextSettingsRev = 1;
        try {
            await new Promise((resolve, reject) => {
                const tx = db.transaction(DB.storeName, 'readwrite');
                tx.oncomplete = () => resolve();
                tx.onabort = () => reject(tx.error || new Error('恢复设置事务已取消'));
                const store = tx.objectStore(DB.storeName);

                const commitRecords = (rawMeta = {}) => {
                    store.put(cleanSettings, CONFIG.SETTINGS_KEY);
                    if (CONFIG.DESKTOP_ACTIVITY_KEY) {
                        store.put(mergedActivity, CONFIG.DESKTOP_ACTIVITY_KEY);
                    }
                    if (CONFIG.STORAGE_REV_KEY) {
                        nextSettingsRev = Math.max(0, Math.floor(Number(rawMeta[CONFIG.SETTINGS_KEY] || 0))) + 1;
                        const nextActivityRev = CONFIG.DESKTOP_ACTIVITY_KEY
                            ? Math.max(0, Math.floor(Number(rawMeta[CONFIG.DESKTOP_ACTIVITY_KEY] || 0))) + 1
                            : 1;
                        const nextMeta = { ...rawMeta, [CONFIG.SETTINGS_KEY]: nextSettingsRev };
                        if (CONFIG.DESKTOP_ACTIVITY_KEY) nextMeta[CONFIG.DESKTOP_ACTIVITY_KEY] = nextActivityRev;
                        store.put(nextMeta, CONFIG.STORAGE_REV_KEY);
                    }
                };

                if (CONFIG.STORAGE_REV_KEY && typeof store.get === 'function') {
                    const metaReq = store.get(CONFIG.STORAGE_REV_KEY);
                    metaReq.onsuccess = () => {
                        const rawMeta = metaReq.result && typeof metaReq.result === 'object' && !Array.isArray(metaReq.result)
                            ? metaReq.result
                            : {};
                        commitRecords(rawMeta);
                    };
                    metaReq.onerror = () => commitRecords({});
                } else {
                    commitRecords({});
                }
            });
        } finally {
            db.close?.();
        }

        this._applyLoadedSettingsToMemory(cleanSettings);
        STATE.desktopActivity = mergedActivity;
        STATE.desktopActivityRenderedDate = '';
        this._keyRevs[CONFIG.SETTINGS_KEY] = nextSettingsRev;
        // ★ 仅恢复设置落盘后立即冻结当前页写库，等待 location.reload() 应用最新配置。
        this._frozenForReload = true;
        this._broadcastKeyUpdate(CONFIG.SETTINGS_KEY, nextSettingsRev);
        if (CONFIG.DESKTOP_ACTIVITY_KEY) {
            this._broadcastKeyUpdate(CONFIG.DESKTOP_ACTIVITY_KEY, Date.now());
        }
        return {
            apiPresetCount: Array.isArray(cleanSettings.API_PRESETS) ? cleanSettings.API_PRESETS.length : 0,
            requestBodyPresetCount: Array.isArray(cleanSettings.REQUEST_BODY_PRESETS) ? cleanSettings.REQUEST_BODY_PRESETS.length : 0,
            activityDayCount: Object.keys(mergedActivity.days).length
        };
    },

    // ★ 仅从备份恢复「聊天、群聊、角色记忆、心笺、日程、夕拾、心迹（朋友圈）、兴趣论坛、世界书、待办、倒数日与番茄钟」等全部交互内容数据：
    //   100% 保留当前数据库中的全局设置与所有预设（API / 请求体 / System Prompt / CSS / 视觉、壁纸、后台与云同步配置等）及 API 用量账本，
    //   桌面互动日志按天取较大值合并，并在单笔事务内同步清理旧论坛残余楼层与递增版本号，拦截其他未刷新的旧标签页回写覆盖。
    async importInteractionDataOnlyFromBackup(rawData) {
        const data = rawData?.app === 'TeleWindy' ? rawData.data : rawData;
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            throw new Error('导入失败：备份格式不正确');
        }

        const interactionListKeys = new Set([
            CONFIG.STORAGE_KEY,
            CONFIG.GROUP_CHAT_KEY,
            CONFIG.WORLD_INFO_KEY,
            CONFIG.MOMENTS_KEY,
            CONFIG.TODO_PLANS_KEY,
            CONFIG.COUNTDOWN_DAYS_KEY,
            CONFIG.CHARACTER_SCHEDULES_KEY,
            CONFIG.CHARACTER_MEMORIES_KEY,
            CONFIG.CHARACTER_HEART_NOTES_KEY,
            CONFIG.XI_SHI_KEY
        ].filter(Boolean));
        const interactionObjectKeys = new Set([
            CONFIG.MOMENTS_SETTINGS_KEY,
            CONFIG.POMODORO_KEY,
            CONFIG.DAILY_LOGS_KEY
        ].filter(Boolean));
        const forumPrefix = (typeof ForumStorage !== 'undefined' && ForumStorage.prefix)
            ? ForumStorage.prefix
            : 'TW_FORUM_V1:';
        const isForumBusinessKey = (key) =>
            String(key).startsWith(forumPrefix)
            && (typeof ForumStorage === 'undefined' || !ForumStorage.isLocalOnlyKey(key));

        const entries = Object.entries(data).filter(([key]) =>
            interactionListKeys.has(key)
            || interactionObjectKeys.has(key)
            || isForumBusinessKey(key)
        );
        if (!entries.length) {
            throw new Error('导入失败：该备份中未找到聊天、记忆、论坛或世界书等交互记录');
        }

        const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
        for (const entry of entries) {
            const [key, raw] = entry;
            let value = raw;
            if (typeof raw === 'string') {
                try { value = JSON.parse(raw); } catch {
                    // ★ 附加记录兼容旧版纯文本；已知业务记录会在下面按结构严格校验。
                }
            }
            if ((interactionListKeys.has(key) && (!Array.isArray(value) || !value.every(isRecord)))
                || (interactionObjectKeys.has(key) && !isRecord(value))) {
                throw new Error('导入失败：备份记录格式不正确（' + key + '）');
            }
            if (key === CONFIG.STORAGE_KEY || key === CONFIG.GROUP_CHAT_KEY) {
                for (const contact of value) {
                    if (!Array.isArray(contact.history) || !contact.history.every(isRecord)) {
                        throw new Error('导入失败：聊天记录格式不正确');
                    }
                }
            }
            if (key === CONFIG.XI_SHI_KEY) {
                value = this.prepareXiShiRecords(value);
            }
            entry[1] = value;
        }

        const hasData = entries.some(([, value]) => {
            if (Array.isArray(value)) return value.length > 0;
            if (isRecord(value)) return Object.keys(value).length > 0;
            return value != null && value !== '';
        });
        if (!hasData) {
            throw new Error('导入失败：备份中的交互数据为空，已取消导入');
        }

        // ★ 写库前先校验论坛主楼与回复楼层完整性，避免断楼数据污染现有存档。
        if (typeof ForumRules !== 'undefined') {
            ForumRules.validateBackup(entries);
        }

        // ★ 顺带合并备份中的桌面互动日志（兼容新版独立键与旧版嵌在 settings 内的 DESKTOP_ACTIVITY），但不触碰 settings 其余任何配置。
        let backupIndependentActivity = CONFIG.DESKTOP_ACTIVITY_KEY ? data[CONFIG.DESKTOP_ACTIVITY_KEY] : null;
        if (typeof backupIndependentActivity === 'string') {
            try { backupIndependentActivity = JSON.parse(backupIndependentActivity); } catch { backupIndependentActivity = null; }
        }
        let legacyEmbeddedActivity = null;
        if (Object.hasOwn(data, CONFIG.SETTINGS_KEY)) {
            let backupSettings = data[CONFIG.SETTINGS_KEY];
            if (typeof backupSettings === 'string') {
                try { backupSettings = JSON.parse(backupSettings); } catch { backupSettings = null; }
            }
            legacyEmbeddedActivity = backupSettings?.DESKTOP_ACTIVITY || null;
        }

        const currentActivityRaw = CONFIG.DESKTOP_ACTIVITY_KEY ? await DB.get(CONFIG.DESKTOP_ACTIVITY_KEY) : null;
        const currentDiskSettings = await DB.get(CONFIG.SETTINGS_KEY);
        const mergedActivity = this.normalizeDesktopActivity(currentActivityRaw);
        for (const candidate of [
            STATE.desktopActivity,
            currentDiskSettings?.DESKTOP_ACTIVITY,
            legacyEmbeddedActivity,
            backupIndependentActivity
        ]) {
            const norm = this.normalizeDesktopActivity(candidate);
            for (const [dateKey, count] of Object.entries(norm.days)) {
                if (count > Number(mergedActivity.days[dateKey] || 0)) {
                    mergedActivity.days[dateKey] = count;
                }
            }
        }

        const managedFixedKeys = [...interactionListKeys, ...interactionObjectKeys];
        const entriesMap = new Map(entries);
        const bumpedRevKeys = [
            ...managedFixedKeys,
            ...(CONFIG.DESKTOP_ACTIVITY_KEY ? [CONFIG.DESKTOP_ACTIVITY_KEY] : [])
        ];

        const db = await DB.open();
        try {
            await new Promise((resolve, reject) => {
                const tx = db.transaction(DB.storeName, 'readwrite');
                tx.oncomplete = () => resolve();
                tx.onabort = () => reject(tx.error || new Error('恢复交互数据事务已取消'));
                const store = tx.objectStore(DB.storeName);

                const applyInteractionWrites = (forumKeysToDelete = [], rawMeta = {}) => {
                    // 1. 先清理旧论坛全部键（含旧版个人发言本地索引），防止当前库多余帖子与备份楼层混杂
                    for (const oldForumKey of forumKeysToDelete) {
                        store.delete(oldForumKey);
                    }
                    // 2. 原子对齐所有固定交互模块键（备份有的覆写，备份未创建的旧键清空回备份时点；绝不触碰 SETTINGS_KEY 与用量账本）
                    for (const fixedKey of managedFixedKeys) {
                        if (entriesMap.has(fixedKey)) {
                            store.put(entriesMap.get(fixedKey), fixedKey);
                        } else {
                            store.delete(fixedKey);
                        }
                    }
                    // 3. 写入备份中的全部论坛业务记录
                    for (const [key, val] of entries) {
                        if (String(key).startsWith(forumPrefix)) {
                            store.put(val, key);
                        }
                    }
                    // 4. 写入按天取较大值合并后的桌面互动日志
                    if (CONFIG.DESKTOP_ACTIVITY_KEY) {
                        store.put(mergedActivity, CONFIG.DESKTOP_ACTIVITY_KEY);
                    }
                    // 5. 递增所有交互数据键的版本世代号（保留 SETTINGS_KEY 当前版本号不动），封堵未刷新旧窗口回写覆盖
                    if (CONFIG.STORAGE_REV_KEY) {
                        const nextMeta = { ...rawMeta };
                        for (const k of bumpedRevKeys) {
                            nextMeta[k] = Math.max(0, Math.floor(Number(nextMeta[k] || 0))) + 1;
                        }
                        store.put(nextMeta, CONFIG.STORAGE_REV_KEY);
                    }
                };

                const readMetaAndCommit = (forumKeysToDelete = []) => {
                    if (CONFIG.STORAGE_REV_KEY && typeof store.get === 'function') {
                        const metaReq = store.get(CONFIG.STORAGE_REV_KEY);
                        metaReq.onsuccess = () => {
                            const rawMeta = metaReq.result && typeof metaReq.result === 'object' && !Array.isArray(metaReq.result)
                                ? metaReq.result
                                : {};
                            applyInteractionWrites(forumKeysToDelete, rawMeta);
                        };
                        metaReq.onerror = () => applyInteractionWrites(forumKeysToDelete, {});
                    } else {
                        applyInteractionWrites(forumKeysToDelete, {});
                    }
                };

                // 游标扫描当前库已有的 TW_FORUM_V1:* 键（优先用 openKeyCursor 跳过正文反序列化）
                if (typeof IDBKeyRange !== 'undefined' && (typeof store.openKeyCursor === 'function' || typeof store.openCursor === 'function')) {
                    const forumKeysToDelete = [];
                    const range = IDBKeyRange.bound(forumPrefix, forumPrefix + '\uffff');
                    const cursorReq = typeof store.openKeyCursor === 'function'
                        ? store.openKeyCursor(range)
                        : store.openCursor(range);
                    cursorReq.onsuccess = () => {
                        const cursor = cursorReq.result;
                        if (cursor) {
                            forumKeysToDelete.push(String(cursor.key));
                            cursor.continue();
                        } else {
                            readMetaAndCommit(forumKeysToDelete);
                        }
                    };
                    cursorReq.onerror = () => reject(cursorReq.error);
                } else {
                    readMetaAndCommit([]);
                }
            });
        } finally {
            db.close?.();
        }

        // ★ 交互数据恢复落盘后立即冻结当前页写库，等待页面刷新加载新数据。
        this._frozenForReload = true;
        if (this._syncChannel) {
            try { this._syncChannel.postMessage({ type: 'full_restore', tabId: this._tabId }); } catch (_) {}
        }

        const forumBarIds = new Set();
        for (const [key] of entries) {
            const match = /^TW_FORUM_V1:([^:]+):meta$/.exec(key);
            if (match) forumBarIds.add(match[1]);
        }

        return {
            contactCount: Array.isArray(entriesMap.get(CONFIG.STORAGE_KEY)) ? entriesMap.get(CONFIG.STORAGE_KEY).length : 0,
            groupCount: Array.isArray(entriesMap.get(CONFIG.GROUP_CHAT_KEY)) ? entriesMap.get(CONFIG.GROUP_CHAT_KEY).length : 0,
            memoryCharCount: Array.isArray(entriesMap.get(CONFIG.CHARACTER_MEMORIES_KEY)) ? entriesMap.get(CONFIG.CHARACTER_MEMORIES_KEY).length : 0,
            heartNoteCharCount: Array.isArray(entriesMap.get(CONFIG.CHARACTER_HEART_NOTES_KEY)) ? entriesMap.get(CONFIG.CHARACTER_HEART_NOTES_KEY).length : 0,
            momentCount: Array.isArray(entriesMap.get(CONFIG.MOMENTS_KEY)) ? entriesMap.get(CONFIG.MOMENTS_KEY).length : 0,
            worldBookCount: Array.isArray(entriesMap.get(CONFIG.WORLD_INFO_KEY)) ? entriesMap.get(CONFIG.WORLD_INFO_KEY).length : 0,
            forumBarCount: forumBarIds.size,
            xiShiCount: Array.isArray(entriesMap.get(CONFIG.XI_SHI_KEY)) ? entriesMap.get(CONFIG.XI_SHI_KEY).length : 0
        };
    },

    /* ===================== 心迹 ===================== */

    // 1. 保存心迹列表
    async saveMoments() {
        if (!CONFIG.MOMENTS_KEY) {
            console.error("CONFIG.MOMENTS_KEY 未定义！请检查配置。");
            return { conflict: false };
        }
        return await this._saveGuarded(
            CONFIG.MOMENTS_KEY,
            () => STATE.moments,
            (latest) => { if (Array.isArray(latest)) STATE.moments = latest; }
        );
    },

    // 2. 保存心迹设置
    async saveMomentsSettings() {
        if (!CONFIG.MOMENTS_SETTINGS_KEY) {
            console.error("CONFIG.MOMENTS_SETTINGS_KEY 未定义！请检查配置。");
            return;
        }
        await this._saveGuarded(
            CONFIG.MOMENTS_SETTINGS_KEY,
            () => STATE.momentsSettings,
            (latest) => {
                if (latest && typeof latest === 'object') {
                    STATE.momentsSettings = { ...JSON.parse(JSON.stringify(CONFIG.DEFAULT.MOMENTS_SETTINGS)), ...latest };
                }
            }
        );
    },

    /* ===================== 探索 TO DO / 倒数日 ===================== */

    // ★ 保存计划表列表：默认直接保存 STATE.todoPlans；导入合并时支持传入候选列表并等待事务提交后再切换内存。
    async saveTodoPlans(records = STATE.todoPlans, waitForCommit = true) {
        if (!CONFIG.TODO_PLANS_KEY) {
            console.error("CONFIG.TODO_PLANS_KEY 未定义！请检查配置。");
            return;
        }
        if (records !== STATE.todoPlans) {
            await DB.set(CONFIG.TODO_PLANS_KEY, records, waitForCommit);
            return;
        }
        await this._saveGuarded(
            CONFIG.TODO_PLANS_KEY,
            () => STATE.todoPlans,
            (latest) => { if (Array.isArray(latest)) STATE.todoPlans = latest; }
        );
    },

    // 保存倒数日/正数日列表
    async saveCountdownDays() {
        if (!CONFIG.COUNTDOWN_DAYS_KEY) {
            console.error("CONFIG.COUNTDOWN_DAYS_KEY 未定义！请检查配置。");
            return;
        }
        await this._saveGuarded(
            CONFIG.COUNTDOWN_DAYS_KEY,
            () => STATE.countdownDays,
            (latest) => { if (Array.isArray(latest)) STATE.countdownDays = latest; }
        );
    },

    // 保存角色日程列表
    async saveCharacterSchedules() {
        if (!CONFIG.CHARACTER_SCHEDULES_KEY) {
            console.error("CONFIG.CHARACTER_SCHEDULES_KEY 未定义！请检查配置。");
            return;
        }
        await this._saveGuarded(
            CONFIG.CHARACTER_SCHEDULES_KEY,
            () => STATE.characterSchedules,
            (latest) => { if (Array.isArray(latest)) STATE.characterSchedules = latest; }
        );
    },

    // 保存角色记忆列表
    async saveCharacterMemories() {
        if (!CONFIG.CHARACTER_MEMORIES_KEY) {
            console.error("CONFIG.CHARACTER_MEMORIES_KEY 未定义！请检查配置。");
            return;
        }
        await this._saveGuarded(
            CONFIG.CHARACTER_MEMORIES_KEY,
            () => STATE.characterMemories,
            (latest) => { if (Array.isArray(latest)) STATE.characterMemories = latest; }
        );
    },

    // ★ 保存探索页每日记录字典（按自然日 YYYY-MM-DD 索引）。
    async saveDailyLogs() {
        if (!CONFIG.DAILY_LOGS_KEY) {
            console.error("CONFIG.DAILY_LOGS_KEY 未定义！请检查配置。");
            return;
        }
        await this._saveGuarded(
            CONFIG.DAILY_LOGS_KEY,
            () => STATE.dailyLogs,
            (latest) => {
                if (latest && typeof latest === 'object' && !Array.isArray(latest)) {
                    STATE.dailyLogs = latest;
                }
            }
        );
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

    // ★ 夕拾先写入候选列表，成功后由模块提交内存；已启用版本世代锁时拦截过期旧页面覆盖并自动对齐最新收藏列表。
    async saveXiShi(records = STATE.xiShiRecords) {
        const prepared = this.prepareXiShiRecords(records);
        if (!this._revGuardReady || !CONFIG.STORAGE_REV_KEY || !Object.hasOwn(this._keyRevs, CONFIG.XI_SHI_KEY)) {
            await DB.set(CONFIG.XI_SHI_KEY, prepared, true);
            return { conflict: false };
        }
        return await this._saveGuarded(
            CONFIG.XI_SHI_KEY,
            () => prepared,
            (latest) => {
                if (Array.isArray(latest)) {
                    STATE.xiShiRecords = this.prepareXiShiRecords(latest);
                }
            },
            { throwOnConflict: true }
        );
    },

    // 保存角色心笺列表
    async saveCharacterHeartNotes() {
        if (!CONFIG.CHARACTER_HEART_NOTES_KEY) {
            console.error("CONFIG.CHARACTER_HEART_NOTES_KEY 未定义！请检查配置。");
            return;
        }
        await this._saveGuarded(
            CONFIG.CHARACTER_HEART_NOTES_KEY,
            () => STATE.characterHeartNotes,
            (latest) => { if (Array.isArray(latest)) STATE.characterHeartNotes = latest; }
        );
    },




};

