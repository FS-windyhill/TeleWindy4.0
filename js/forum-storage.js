// =========================================
// 兴趣论坛：复用主数据库，分帖索引与独立楼层，不在首页加载正文。
// =========================================
const ForumStorage = {
    prefix: 'TW_FORUM_V1:',
    key(id, tail = 'meta') {
        return `${this.prefix}${id}:${tail}`;
    },
    async get(id, tail = 'meta') {
        return DB.get(this.key(id, tail));
    },
    async list() {
        // ★ 游标跳过正文键，不将全库楼层反序列化到首页。
        const db = await DB.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(DB.storeName, 'readonly');
            const store = tx.objectStore(DB.storeName);
            const rows = [];
            const request = store.openKeyCursor(IDBKeyRange.bound(this.prefix, this.prefix + '\uffff'));
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) return;
                const key = String(cursor.key);
                const id = key.slice(this.prefix.length).split(':', 1)[0];
                const meta = this.key(id);
                if (key === meta) {
                    const read = store.get(key);
                    read.onsuccess = () => rows.push(read.result);
                }
                // ★ 每个吧只停在首键和 meta。直接越过该吧余下的几万层回复，私聊读取资格也走此路径。
                const next = key < meta ? meta : this.key(id, '\uffff');
                if (key < next) cursor.continue(next);
                else cursor.continue();
            };
            tx.oncomplete = () => {
                db.close();
                resolve(rows.sort((a, b) => a.order - b.order));
            };
            tx.onabort = () => {
                db.close();
                reject(tx.error);
            };
        });
    },
    // ★ 所有条件与写入在同一读写事务内完成；请求期间绝不占用事务。
    async atomic(keys, change) {
        const db = await DB.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(DB.storeName, 'readwrite'),
                store = tx.objectStore(DB.storeName),
                values = {};
            let pending = keys.length,
                result;
            const run = () => {
                try {
                    result = change(values, store);
                } catch (e) {
                    tx.abort();
                    reject(e);
                }
            };
            keys.forEach((key) => {
                const r = store.get(key);
                r.onsuccess = () => {
                    values[key] = r.result;
                    if (!--pending) run();
                };
            });
            if (!pending) run();
            tx.oncomplete = () => {
                db.close();
                resolve(result);
            };
            tx.onabort = () => {
                db.close();
                reject(tx.error || Error('论坛保存失败，原存档未改变'));
            };
        });
    },
    async update(bar, change, extra = []) {
        const key = this.key(bar.id);
        // ★ 无联系人参与时不读取整份聊天记录。添加联系人时，调用方通过 extra 显式请求。
        const contactKeys = Object.keys(bar.links || {}).length ? [CONFIG.STORAGE_KEY] : [];
        return this.atomic(
            [...new Set([key, 'TW_FORUM_V1:settings', ...contactKeys, ...extra])],
            (values, store) => {
                const current = values[key];
                if (!current || current.instance !== bar.instance || current.version !== bar.version)
                    throw Error('存档已变化，请刷新后重试');
                change(current, store, values);
                current.version++;
                store.put(current, key);
                return current;
            }
        );
    },
    // ★ sequence 是补零后的连续编号，可直接定位分页起点。只读一页不需要把全帖先加载到 JS。
    async range(prefix, first = '', limit) {
        const db = await DB.open();
        try {
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(DB.storeName, 'readonly');
                const range = IDBKeyRange.bound(prefix + first, prefix + '\uffff');
                const request = tx.objectStore(DB.storeName).getAll(range, limit);
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
        } finally {
            db.close();
        }
    },
    async posts(id) {
        return this.range(this.key(id, 'post:'));
    },
    async replies(id, postId, start = 0, limit) {
        return this.range(this.key(id, `reply:${postId}:`), String(start).padStart(10, '0'), limit);
    },
    // ★ 未读只查询每个吧的已读位置，首页不用读取帖子和回复正文。
    async unreadReplies(bars) {
        const counts = await Promise.all(bars.filter((bar) => bar.noticeSequence).map(async (bar) => {
            const seen = await this.get(bar.id, 'notice-seen') || 0;
            return Math.max(0, bar.noticeSequence - seen);
        }));
        return counts.reduce((total, count) => total + count, 0);
    },
    async markRepliesSeen(bars) {
        const active = bars.filter((bar) => bar.noticeSequence);
        if (!active.length) return;
        const keys = active.flatMap((bar) => [this.key(bar.id), this.key(bar.id, 'notice-seen')]);
        await this.atomic(keys, (values, store) => {
            for (const bar of active) {
                if (values[this.key(bar.id)]?.instance !== bar.instance) continue;
                const key = this.key(bar.id, 'notice-seen');
                if ((values[key] || 0) < bar.noticeSequence) store.put(bar.noticeSequence, key);
            }
        });
    },
    // ★ 索引只存定位信息和短摘要，倒序取本页所需数量。
    async replyNotices(id, limit) {
        const db = await DB.open();
        const prefix = this.key(id, 'notice:');
        try {
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(DB.storeName, 'readonly');
                const request = tx.objectStore(DB.storeName)
                    .openCursor(IDBKeyRange.bound(prefix, prefix + '\uffff'), 'prev');
                const notices = [];
                request.onsuccess = () => {
                    const cursor = request.result;
                    if (!cursor) return;
                    notices.push(cursor.value);
                    if (notices.length < limit) cursor.continue();
                };
                tx.oncomplete = () => resolve(notices);
                tx.onabort = () => reject(tx.error);
            });
        } finally {
            db.close();
        }
    },
    // ★ 续楼只取近期内容与涉及的引用。新旧存档都从实际楼层数续编，不用模型返回的编号。
    async recent(id, post, target) {
        const start = post.directCount == null ? 0 : Math.max(0, post.replyCount - 32);
        const rows = await this.replies(id, post.id, start);
        if (!start) return rows;
        const missing = new Set([target, ...rows.slice(-25).map((r) => r.parent)].filter(Boolean));
        rows.forEach((r) => missing.delete(r.id));
        const refs = [];
        if (missing.size) {
            await this.scanReplies(id, post.id, (row) => {
                if (missing.delete(row.id)) refs.push(row);
                return missing.size > 0;
            });
        }
        return refs.concat(rows);
    },
    // ★ 倒序逐批补齐当前页的祖先。父楼总在子楼之前，只保留必要上下文，不加载全帖到内存。
    async replyContext(id, postId, visible, current = () => true) {
        const byId = new Map(visible.map((row) => [row.id, row]));
        const missing = new Set(visible.map((row) => row.parent).filter((parent) => parent && !byId.has(parent)));
        const size = 250;
        let start = Math.floor(Math.max(0, ...visible.map((row) => row.sequence)) / size) * size;
        for (; missing.size && start >= 0 && current(); start -= size) {
            const rows = await this.replies(id, postId, start, size);
            for (let i = rows.length - 1; i >= 0; i--) {
                const row = rows[i];
                if (!missing.delete(row.id)) continue;
                byId.set(row.id, row);
                if (row.parent && !byId.has(row.parent)) missing.add(row.parent);
            }
        }
        return byId;
    },
    // ★ 搜索和个人主页只留下命中结果，用户切页或改词后不再请求下一批。
    async scanReplies(id, postId, visit, current = () => true) {
        const size = 250;
        for (let start = 0; current(); start += size) {
            const rows = await this.replies(id, postId, start, size);
            for (const row of rows) {
                if (visit(row) === false) return;
            }
            if (rows.length < size) return;
        }
    },
    // ★ 清理页只统计大小和数量，不组装整吧快照。共用存储空间页的 JSON 字节估算方式。
    async usage(bar) {
        const db = await DB.open();
        const prefix = this.key(bar.id, '');
        const result = { total: 0, content: 0, community: 0, posts: 0, replies: 0, own: 0, lastAt: bar.createdAt };
        try {
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(DB.storeName, 'readonly');
                const request = tx.objectStore(DB.storeName).openCursor(IDBKeyRange.bound(prefix, prefix + '\uffff'));
                request.onsuccess = () => {
                    const cursor = request.result;
                    if (!cursor) return;
                    const key = cursor.key.slice(prefix.length),
                        row = cursor.value;
                    const size = StorageSpace.bytes(row);
                    result.total += size;
                    if (key === 'meta') result.community += size;
                    if (key.startsWith('post:') || key.startsWith('reply:')) {
                        result.content += size;
                        if (row.author === 'player') result.own++;
                        if (key.startsWith('post:')) {
                            result.posts++;
                            result.lastAt = Math.max(result.lastAt, row.lastAt);
                        } else result.replies++;
                    }
                    cursor.continue();
                };
                tx.oncomplete = () => resolve(result);
                tx.onabort = () => reject(tx.error);
            });
        } finally {
            db.close();
        }
    },
    async lease(bar, kind) {
        const key = this.key(bar.id, `op:${kind}`),
            owner = ForumEngine.id(),
            now = Date.now();
        await this.atomic([key, this.key(bar.id)], (v, s) => {
            if (!v[this.key(bar.id)] || v[this.key(bar.id)].instance !== bar.instance) throw Error('该论坛存档已移除');
            if (v[this.key(bar.id)].version !== bar.version) throw Error('论坛已更新，请重新进入后再试');
            if (v[key]?.until > now) throw Error('此操作正在另一个页面进行，请稍后刷新');
            s.put({ owner, until: now + 180000 }, key);
        });
        return { key, owner };
    },
    async release(lease) {
        await this.atomic([lease.key], (v, s) => {
            if (v[lease.key]?.owner === lease.owner) s.delete(lease.key);
        });
    },
    async snapshot(id) {
        // ★ 同一只读事务游标取一致快照，导出不会跨越一次回帖提交。
        const db = await DB.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(DB.storeName, 'readonly'),
                rows = {};
            const prefix = this.key(id, '');
            const r = tx.objectStore(DB.storeName).openCursor(IDBKeyRange.bound(prefix, prefix + '\uffff'));
            r.onsuccess = () => {
                const c = r.result;
                if (c) {
                    rows[String(c.key).slice(prefix.length)] = c.value;
                    c.continue();
                }
            };
            tx.oncomplete = () => {
                db.close();
                resolve(rows);
            };
            tx.onerror = () => reject(tx.error);
        });
    },
    async clearPosts(bar) {
        const key = this.key(bar.id);
        return this.atomic([key], (values, store) => {
            const latest = values[key];
            if (latest?.instance !== bar.instance || latest.version !== bar.version)
                throw Error('存档已变化，请刷新后重新确认');
            // ★ 同一事务清除正文、楼层、待注入片段和旧请求锁。版本递增后，迟到的生成无法插回帖子。
            for (const kind of ['post:', 'reply:', 'batch:', 'op:', 'notice:']) {
                const prefix = this.key(bar.id, kind);
                store.delete(IDBKeyRange.bound(prefix, prefix + '\uffff'));
            }
            latest.version++;
            latest.settledAt = Date.now();
            if (latest.noticeSequence) store.put(latest.noticeSequence, this.key(bar.id, 'notice-seen'));
            store.put(latest, key);
            return latest;
        });
    },
    async remove(bar) {
        const key = this.key(bar.id);
        const prefix = this.key(bar.id, '');
        return this.atomic([key], (values, store) => {
            const latest = values[key];
            if (latest?.instance !== bar.instance || latest.version !== bar.version)
                throw Error('存档已变化，请刷新后重新确认');
            store.delete(IDBKeyRange.bound(prefix, prefix + '\uffff'));
        });
    }
};
