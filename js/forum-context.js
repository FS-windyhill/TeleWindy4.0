// =========================================
// 兴趣论坛：按稳定用户轮次绑定临时背景，成功回复后幂等消费。
// =========================================
const ForumContext = {
    async context(contactId, turnId) {
        if (!CONFIG.FORUM_INJECT_COUNT || !CONFIG.FORUM_RECENT_REPLY_LIMIT || !turnId) return null;
        const bars = await ForumStorage.list(),
            eligible = new Map();
        for (const bar of bars) {
            for (const [mid, link] of Object.entries(bar.links)) {
                if (
                    link.enabled &&
                    (Forum.settings.enabledContacts || []).includes(contactId) &&
                    link.contactId === contactId &&
                    STATE.contacts.some((c) => c.id === contactId)
                )
                    eligible.set(bar.id + ':' + mid, bar);
            }
        }
        if (!eligible.size) return null;
        const key = 'TW_FORUM_V1:turn:' + contactId + ':' + turnId;
        const previous = await DB.get(key);
        let items = [];
        if (previous) {
            for (const ref of previous.items) {
                const batch = await DB.get(ForumStorage.key(ref.barId, 'batch:' + ref.id));
                if (batch) items.push(batch);
            }
        } else {
            for (const bar of new Set(eligible.values())) {
                const batches = Object.values(await DB.getByPrefix(ForumStorage.key(bar.id, 'batch:')));
                items.push(...batches.filter((r) => r.contactId === contactId && r.remaining > 0));
            }
            items.sort((a, b) => b.createdAt - a.createdAt);
            const dropped = items.slice(CONFIG.FORUM_RECENT_REPLY_LIMIT);
            items = items.slice(0, CONFIG.FORUM_RECENT_REPLY_LIMIT);
            if (!items.length) return null;
            const keys = dropped.map((r) => ForumStorage.key(r.barId, 'batch:' + r.id));
            await ForumStorage.atomic(keys, (values, store) => {
                // ★ 超过当前限额的旧批次永久到期，不能等新批次用完后复活。
                for (const dropKey of keys) {
                    const batch = values[dropKey];
                    if (batch) {
                        batch.remaining = 0;
                        store.put(batch, dropKey);
                    }
                }
                store.put(
                    {
                        items: items.map((r) => ({ barId: r.barId, id: r.id, memberId: r.memberId })),
                        createdAt: Date.now()
                    },
                    key
                );
            });
        }
        // ★ 撤销授权优先于历史快照，重生成不能绕过删除或关系变更。
        items = items.filter((r) => eligible.has(r.barId + ':' + r.memberId));
        return {
            contactId,
            turnId,
            items: items.map((r) => ({ barId: r.barId, id: r.id, memberId: r.memberId })),
            prompt: items.length
                ? '=== 近期论坛公开发言（只知道公开网名；不要猜测匿名账号真实身份） ===\n' +
                  items
                      .map((r) => {
                          const b = eligible.get(r.barId + ':' + r.memberId),
                              link = b.links[r.memberId],
                              player = b.members.find((m) => m.id === 'player');
                          return (
                              r.text +
                              (link.recognized
                                  ? '\n你认得本吧网名「' + player.name + '」是当前正在与你私聊的用户。'
                                  : '')
                          );
                      })
                      .join('\n\n')
                : ''
        };
    },
    async prune(contactId) {
        const contact = STATE.contacts.find((c) => c.id === contactId);
        if (!contact) return;
        const turns = new Set(
            (contact.history || [])
                .filter((m) => m.role === 'user' && m.momentInjectionTurnId)
                .map((m) => m.momentInjectionTurnId)
        );
        // ★ 只清理已经从聊天记录删除的轮次；仍可重生成的快照和来源永远保留。
        if (!turns.size) return;
        const prefix = 'TW_FORUM_V1:turn:' + contactId + ':';
        const snapshots = await DB.getByPrefix(prefix);
        const keep = new Set(),
            remove = [];
        for (const [turn, snapshot] of Object.entries(snapshots)) {
            if (!turns.has(turn)) remove.push(prefix + turn);
            else snapshot.items.forEach((ref) => keep.add(ForumStorage.key(ref.barId, 'batch:' + ref.id)));
        }
        for (const bar of await ForumStorage.list()) {
            const batchPrefix = ForumStorage.key(bar.id, 'batch:');
            const batches = await DB.getByPrefix(batchPrefix);
            for (const [suffix, batch] of Object.entries(batches)) {
                const key = batchPrefix + suffix;
                if (batch.contactId === contactId && batch.remaining <= 0 && !keep.has(key)) remove.push(key);
            }
        }
        if (remove.length)
            await ForumStorage.atomic(remove, (values, store) => remove.forEach((key) => store.delete(key)));
    },
    async consume(snapshot) {
        if (!snapshot?.turnId) return;
        const keys = snapshot.items.map((r) => ForumStorage.key(r.barId, 'batch:' + r.id));
        const metaKeys = [...new Set(snapshot.items.map((r) => ForumStorage.key(r.barId)))];
        await ForumStorage.atomic([...keys, ...metaKeys], (v, s) => {
            snapshot.items.forEach((item, i) => {
                const batch = v[keys[i]],
                    bar = v[ForumStorage.key(item.barId)],
                    link = bar?.links[item.memberId];
                if (
                    !batch ||
                    !link?.enabled ||
                    !(Forum.settings.enabledContacts || []).includes(snapshot.contactId) ||
                    link.contactId !== snapshot.contactId ||
                    batch.consumed.includes(snapshot.turnId)
                )
                    return;
                batch.remaining = Math.max(0, batch.remaining - 1);
                batch.consumed.push(snapshot.turnId);
                s.put(batch, keys[i]);
            });
        });
        await this.prune(snapshot.contactId);
    }
};
