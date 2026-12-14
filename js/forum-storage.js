// =========================================
// 兴趣论坛：复用主数据库，分帖索引与独立楼层，不在首页加载正文。
// =========================================
const ForumStorage = {
    prefix: 'TW_FORUM_V1:',
    expansionLimit: 3,
    get expansionLimitHint() {
        return `最多同时加载${this.expansionLimit}处帖子`;
    },
    get expansionSlotsKey() {
        return this.prefix + 'expand-slots';
    },
    isLocalOnlyKey(key) {
        return key === this.expansionSlotsKey || /^TW_FORUM_V1:[^:]+:(?:op:expand:|author-reply:|author-replies-v1$)/.test(key);
    },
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
        // ★ 联系人和私聊同存一键。只有确实要检查发言权限或修改联系人时才显式读取。
        return this.atomic(
            [...new Set([key, ...extra])],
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
    async migrateContactPermissions() {
        const settingsKey = this.prefix + 'settings';
        const keys = (await this.list()).map((bar) => this.key(bar.id));
        return this.atomic([settingsKey, ...keys], (values, store) => {
            const settings = values[settingsKey];
            if (!Array.isArray(settings?.enabledContacts)) return settings;
            // ★ 取消全局开关时保留旧档实际生效的权限，曾被全局停用的账号等玩家在本吧重新启用。
            const allowed = new Set(settings.enabledContacts);
            for (const key of keys) {
                const bar = values[key];
                if (!bar) continue;
                const revoked = Object.values(bar.links).filter((link) => link.enabled && !allowed.has(link.contactId));
                if (!revoked.length) continue;
                revoked.forEach((link) => { link.enabled = false; });
                bar.version++;
                store.put(bar, key);
            }
            delete settings.enabledContacts;
            store.put(settings, settingsKey);
            return settings;
        });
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
    // ===== 个人发言索引 START =====
    replyKey(barId, postId, sequence) {
        return this.key(barId, `reply:${postId}:${String(sequence).padStart(10, '0')}`);
    },
    replyActivityKey(barId, row) {
        // ★ 时间倒序，同一时刻仍按原本的帖子键和楼层顺序排列。
        const time = String(Number.MAX_SAFE_INTEGER - row.createdAt).padStart(16, '0');
        const sequence = String(row.sequence).padStart(10, '0');
        return this.key(barId, `author-reply:${row.author}:${time}:${row.postId}:${sequence}`);
    },
    activityExcerpt(text) {
        const chars = Array.from(text.trim().slice(0, 360));
        return chars.length > 180 ? chars.slice(0, 180).join('') + '…' : chars.join('');
    },
    indexReply(barId, row, store) {
        // ★ 索引只保存跳转位置和短摘要，搜索全文时再按位置取原楼层。
        const { id, postId, sequence, createdAt, text } = row;
        store.put({ id, postId, sequence, createdAt, excerpt: this.activityExcerpt(text) }, this.replyActivityKey(barId, row));
    },
    markReplyActivityReady(barId, store) {
        store.put(true, this.key(barId, 'author-replies-v1'));
    },
    async ensureReplyActivity(bar) {
        const marker = this.key(bar.id, 'author-replies-v1');
        if ((await this.readActivityRecords([marker])).get(marker)) return;
        const barKey = this.key(bar.id), prefix = this.key(bar.id, 'reply:');
        return this.atomic([marker, barKey], (values, store) => {
            if (values[marker] || values[barKey]?.instance !== bar.instance) return;
            // ★ 旧档首次浏览发言时补索引。楼层、索引和完成标记在同一事务内，失败后可重试。
            const request = store.openCursor(IDBKeyRange.bound(prefix, prefix + '\uffff'));
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) {
                    this.markReplyActivityReady(bar.id, store);
                    return;
                }
                this.indexReply(bar.id, cursor.value, store);
                cursor.continue();
            };
        });
    },
    async authorReplies(bar, author, limit) {
        await this.ensureReplyActivity(bar);
        return this.range(this.key(bar.id, `author-reply:${author}:`), '', limit);
    },
    async authorReplyCount(bar, author) {
        await this.ensureReplyActivity(bar);
        const prefix = this.key(bar.id, `author-reply:${author}:`);
        const db = await DB.open();
        try {
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(DB.storeName, 'readonly');
                const request = tx.objectStore(DB.storeName).count(IDBKeyRange.bound(prefix, prefix + '\uffff'));
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
        } finally {
            db.close();
        }
    },
    async readActivityRecords(keys) {
        const db = await DB.open();
        try {
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(DB.storeName, 'readonly');
                const store = tx.objectStore(DB.storeName), rows = new Map();
                for (const key of new Set(keys)) {
                    const request = store.get(key);
                    request.onsuccess = () => { if (request.result) rows.set(key, request.result); };
                }
                tx.oncomplete = () => resolve(rows);
                tx.onabort = () => reject(tx.error);
            });
        } finally {
            db.close();
        }
    },
    // ===== 个人发言索引 END =====
    async hasGeneratedReplies(id, post, current) {
        if (!post.expanded || !post.replyCount) return false;
        if (typeof post.generatedReplies === 'boolean') return post.generatedReplies;
        if (post.historyCount || (post.lastAuthor && post.lastAuthor !== 'player')) return true;
        // ★ 老存档没有标记时只检查这页会展示的帖子，作者匹配即停止读取。
        let generated = false;
        await this.scanReplies(id, post.id, (row) => {
            generated = row.author !== 'player';
            return !generated;
        }, current);
        return generated;
    },
    // ★ 只在通知索引里按已读位置计数，首页不用读取帖子和回复正文。
    async unreadReplies(bars) {
        const active = bars.filter((bar) => bar.noticeSequence);
        if (!active.length) return 0;
        const db = await DB.open();
        try {
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(DB.storeName, 'readonly');
                const store = tx.objectStore(DB.storeName);
                let total = 0;
                for (const bar of active) {
                    const seen = store.get(this.key(bar.id, 'notice-seen'));
                    seen.onsuccess = () => {
                        const next = (seen.result || 0) + 1;
                        if (next > bar.noticeSequence) return;
                        // ★ 删帖会留下序号空洞，只数仍存在的通知。
                        const key = (n) => this.key(bar.id, 'notice:' + String(n).padStart(12, '0'));
                        const count = store.count(IDBKeyRange.bound(key(next), key(bar.noticeSequence)));
                        count.onsuccess = () => { total += count.result; };
                    };
                }
                tx.oncomplete = () => resolve(total);
                tx.onabort = () => reject(tx.error);
            });
        } finally {
            db.close();
        }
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
    async beginPostExpansion(bar, postId) {
        const barKey = this.key(bar.id);
        const postKey = this.key(bar.id, 'post:' + postId);
        const key = this.key(bar.id, 'op:expand:' + postId);
        const slotKey = this.expansionSlotsKey;
        const owner = ForumEngine.id();
        return this.atomic([barKey, postKey, key, slotKey], (values, store) => {
            const latest = values[barKey], post = values[postKey];
            if (latest?.instance !== bar.instance || !post) throw Error('帖子已删除');
            if (post.expanded) return { bar: latest, post };
            const now = Date.now();
            if (values[key]?.until > now) throw Error('这个帖子已在另一个页面加载');
            // ★ 限额和单帖锁在同一事务内分配，多个标签页也共用三个名额。
            const active = (values[slotKey] || []).filter((item) => item.until > now);
            if (active.length >= this.expansionLimit) throw Error(this.expansionLimitHint);
            const lock = { owner, until: now + 180000 };
            store.put(lock, key);
            store.put([...active, lock], slotKey);
            return { bar: latest, post, lease: { key, owner, slotKey } };
        });
    },
    async finishPostExpansion(bar, postId, lease, write, extra = []) {
        const barKey = this.key(bar.id), postKey = this.key(bar.id, 'post:' + postId);
        return this.atomic([barKey, postKey, lease.key, ...extra], (values, store) => {
            const latest = values[barKey], post = values[postKey], lock = values[lease.key];
            if (latest?.instance !== bar.instance || !post) throw Error('帖子已删除');
            if (post.expanded) return post;
            if (lock?.owner !== lease.owner || lock.until <= Date.now()) throw Error('帖子加载已过期，请重试');
            // ★ 历史展开只改这一帖和它的楼层。吧版本留给社区资料和实时动态，其他帖可独立提交。
            write(latest, post, store, values);
            store.put(post, postKey);
            return post;
        });
    },
    async release(lease) {
        const keys = lease.slotKey ? [lease.key, lease.slotKey] : [lease.key];
        await this.atomic(keys, (v, s) => {
            if (v[lease.key]?.owner === lease.owner) s.delete(lease.key);
            if (lease.slotKey) {
                const now = Date.now();
                const active = (v[lease.slotKey] || []).filter((item) => item.owner !== lease.owner && item.until > now);
                if (active.length) s.put(active, lease.slotKey);
                else s.delete(lease.slotKey);
            }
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
            for (const kind of ['post:', 'reply:', 'batch:', 'op:', 'notice:', 'author-reply:']) {
                const prefix = this.key(bar.id, kind);
                store.delete(IDBKeyRange.bound(prefix, prefix + '\uffff'));
            }
            latest.version++;
            latest.settledAt = Date.now();
            this.markReplyActivityReady(bar.id, store);
            if (latest.noticeSequence) store.put(latest.noticeSequence, this.key(bar.id, 'notice-seen'));
            store.put(latest, key);
            return latest;
        });
    },
    async removePostContent(bar, post, deletePost) {
        const postKey = this.key(bar.id, 'post:' + post.id);
        const range = (kind) => {
            const prefix = this.key(bar.id, kind);
            return IDBKeyRange.bound(prefix, prefix + '\uffff');
        };
        return this.update(bar, (latest, store, values) => {
            const saved = values[postKey];
            if (!saved) throw Error('帖子已删除');
            if (!deletePost && !saved.expanded) throw Error('请先加载帖子内容');
            if (deletePost) store.delete(postKey);
            else {
                saved.replyCount = saved.directCount = saved.historyCount = 0;
                saved.lastAt = saved.createdAt;
                saved.generatedReplies = false;
                delete saved.older;
                delete saved.lastAuthor;
                store.put(saved, postKey);
            }
            // ★ 通知和注入片段跟楼层同事务删除。旧片段靠回复 ID 关联，没有 postId。
            const replyIds = new Set();
            const replies = store.openCursor(range(`reply:${post.id}:`));
            replies.onsuccess = () => {
                const row = replies.result;
                if (row) {
                    replyIds.add(row.value.id);
                    store.delete(this.replyActivityKey(bar.id, row.value));
                    row.delete();
                    row.continue();
                    return;
                }
                const batches = store.openCursor(range('batch:'));
                batches.onsuccess = () => {
                    const cursor = batches.result;
                    if (!cursor) return;
                    const batch = cursor.value;
                    if (batch.postId === post.id || (!batch.postId && replyIds.has(batch.id.split(':').at(-1))))
                        cursor.delete();
                    cursor.continue();
                };
            };
            const notices = store.openCursor(range('notice:'));
            notices.onsuccess = () => {
                const row = notices.result;
                if (!row) return;
                if (row.value.postId === post.id) row.delete();
                row.continue();
            };
            // ★ 吧版本随事务递增，已发出的旧生成请求不能把删除内容写回。
            store.delete(this.key(latest.id, 'op:reply:' + post.id));
            store.delete(this.key(latest.id, 'op:expand:' + post.id));
        }, [postKey]);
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
