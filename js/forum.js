// =========================================
// 兴趣论坛：本地阅读、论坛身份、事务提交与页面交互。
// ★ 公开身份与联系人映射分离；只有设置页可查看映射。
// =========================================
const Forum = {
    settings: null,
    bar: null,
    post: null,
    profileId: null,
    tab: 'posts',
    mode: 'home',
    page: 0,
    serial: 0,
    busy: false,
    loadingPosts: new Set(),
    avatar(m) {
        return (
            (m.id === 'player' ? this.settings?.customAvatar : null) ||
            m.customAvatar ||
            `./assets/forum/avatar-${String((m.avatar || 0) + 1).padStart(2, '0')}.svg`
        );
    },
    cover(m) {
        return `./assets/images/moments-cover-${String(m.cover || 1).padStart(2, '0')}.webp`;
    },
    esc(v) {
        return App.escapeHtml(String(v ?? ''));
    },
    $(id) {
        return document.getElementById(id);
    },
    async init() {
        const key = ForumStorage.prefix + 'settings';
        this.settings = await ForumStorage.atomic([key], (values, store) => {
            if (values[key]) return values[key];
            // ★ 两个标签同时首次打开也只分配一次论坛头像和主页封面。
            const initial = {
                name: '路过的人',
                signature: '',
                avatar: Math.floor(Math.random() * 20),
                cover: Math.floor(Math.random() * 8) + 1,
                preset: '',
                replyProbability: 100,
                friendMode: 'request'
            };
            store.put(initial, key);
            return initial;
        });
        if (Array.isArray(this.settings.enabledContacts))
            this.settings = await ForumStorage.migrateContactPermissions();
        this.$('explore-forum-btn').onclick = () => this.open();
        this.$('explore-forum-btn').onkeydown = (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                this.open();
            }
        };
        this.$('storage-forum-btn').onclick = () => this.open('manage');
        this.$('forum-back').onclick = () => this.back();
        this.$('forum-settings').onclick = () =>
            (this.mode === 'post' ? this.configurePost() : this.configure()).catch((e) => this.report(e));
        this.$('forum-add').onclick = () => this.joinDialog().catch((e) => this.report(e));
        this.$('forum-body').addEventListener('click', (e) => this.handleBodyClick(e));
        this.$('forum-import').onchange = (e) =>
            this.importFile(e.target.files[0])
                .catch((e) => this.report(e))
                .finally(() => {
                    e.target.value = '';
                });
        this.$('forum-avatar-upload').onchange = (e) =>
            this.uploadAvatar(e.target.files[0]).catch((e) => this.report(e));
        // ★ 页面恢复只检查当前吧，不设后台轮询；失败不推进成功结算时间。
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) return;
            if (this.$('view-explore')?.style.display === 'flex') void this.refreshReplyBadge();
            if (this.mode === 'bar' && this.isVisible() && !this.$('forum-dialog').open)
                this.catchup().catch((e) => this.report(e));
        });
        void this.refreshReplyBadge();
    },
    handleBodyClick(event) {
        const target = event.target;
        const copy = target.closest('.forum-markdown .code-copy-btn');
        if (copy) {
            copyMarkdownCode(copy);
            return;
        }
        let el = target.closest('[data-forum]');
        if (!el) {
            const card = target.closest('.forum-link-card');
            // ★ 卡片空白区沿用标题按钮的入口。原有按钮、正文链接和文本选择优先。
            if (!card || target.closest('a, button, input, textarea, select, label, summary, [contenteditable="true"]')) return;
            const selection = document.getSelection?.();
            if (selection?.type === 'Range' && selection.containsNode(card, true)) return;
            el = card.querySelector('[data-forum="bar"], [data-forum="post"], [data-forum="profile-post"]');
        }
        if (el?.dataset.forum === 'profile-post') {
            this.read(el.dataset.id, el.dataset.row, Number(el.dataset.sequence), el.dataset.bar).catch((e) => this.report(e));
        } else if (el) this.action(el.dataset.forum, el.dataset.id).catch((e) => this.report(e));
    },
    async refreshReplyBadge() {
        const badge = this.$('explore-forum-unread-dot'), entry = this.$('explore-forum-btn');
        if (!badge || !entry) return;
        const serial = this.replyBadgeSerial = (this.replyBadgeSerial || 0) + 1;
        try {
            // ★ 探索页与「回复我的」共用回帖索引，多个入口同时刷新时只采用最新一次读取。
            const unread = await ForumStorage.unreadReplies(await ForumStorage.list());
            if (serial !== this.replyBadgeSerial) return;
            badge.textContent = unread ? String(unread) : '';
            badge.classList.toggle('hidden', !unread);
            entry.setAttribute('aria-label', unread ? `兴趣论坛，${unread} 条未读回复` : '兴趣论坛');
        } catch (e) {
            console.warn('[兴趣论坛] 未读回复读取失败:', e);
        }
    },
    report(e, dialog) {
        const message = e?.message || String(e || '操作失败，请重试');
        if (!dialog?.open) this.$('forum-notice').textContent = message;
        if (typeof Toast !== 'undefined')
            Toast.show(message, { icon: 'triangle-exclamation-point', duration: 2800, dialog });
    },
    isVisible() {
        return this.$('view-forum').style.display !== 'none';
    },
    // ★ 路径中只存 ID、筛选词和滚动位置。返回时重读对应记录，不把旧帖子副本留在栈里。
    remember() {
        this.path ||= [];
        this.path.push({
            mode: this.mode,
            barId: this.bar?.id,
            postId: this.post?.id,
            profile: this.profileId,
            tab: this.tab,
            page: this.page,
            query: this.$('forum-search-input').value,
            top: this.$('forum-body').scrollTop
        });
        this.route++;
        this.$('forum-body').scrollTop = 0;
        this.$('forum-notice').textContent = '';
    },
    async open(mode = 'home') {
        this.path = [];
        this.route = (this.route || 0) + 1;
        this.mode = mode;
        this.bar = null;
        this.post = null;
        this.profileId = null;
        this.page = 0;
        this.$('forum-notice').textContent = '';
        UI.switchView('forum');
        await this.render();
    },
    async back() {
        this.serial++;
        const route = ++this.route;
        const saved = this.path?.pop();
        this.$('forum-notice').textContent = '';
        if (!saved) {
            UI.switchView(this.mode === 'manage' ? 'storage-space' : 'explore');
            return;
        }
        const bar = saved.barId ? await ForumStorage.get(saved.barId) : null;
        const post = bar && saved.postId ? await ForumStorage.get(bar.id, 'post:' + saved.postId) : null;
        if (route !== this.route) return;
        if (saved.barId && !bar) return this.open();
        // ★ 另一页清除帖子后，返回该吧时直接回到列表。
        const missingPost = saved.mode === 'post' && !post;
        this.mode = missingPost ? 'bar' : saved.mode;
        this.bar = bar;
        this.post = post;
        this.profileId = saved.profile;
        this.tab = saved.tab;
        this.page = missingPost ? 0 : saved.page;
        const state = App.inlineSearchStates?.forum;
        if (state && !missingPost) {
            state.ownerId = [saved.mode, saved.barId, saved.profile, saved.mode === 'post' ? saved.postId : ''].join(
                ':'
            );
            state.keyword = saved.query.trim();
            this.$('forum-search-input').value = saved.query;
        }
        await this.render();
        if (route === this.route) this.$('forum-body').scrollTop = saved.top;
    },
    async action(action, id) {
        if (action === 'bar') return this.enter(id);
        if (action === 'post') return this.read(id);
        if (action === 'load-post') return this.loadPost();
        if (action === 'me') {
            const route = this.route;
            const bars = await ForumStorage.list();
            const unread = await ForumStorage.unreadReplies(bars);
            if (route !== this.route) return;
            this.remember();
            this.mode = 'my-profile';
            this.tab = unread ? 'inbox' : 'posts';
            this.page = 0;
            return this.render(bars);
        }
        if (action === 'member') {
            this.remember();
            this.profileId = id;
            this.mode = 'profile';
            this.tab = 'posts';
            this.page = 0;
            return this.render();
        }
        if (action === 'tab') {
            this.page = 0;
            this.tab = id;
            return this.render();
        }
        if (action === 'new') return this.compose();
        if (action === 'reply') return this.compose(id || null);
        if (action === 'more' || action === 'previous') {
            this.page = Math.max(0, this.page + (action === 'more' ? 1 : -1));
            if (this.mode === 'post') this.$('forum-body').scrollTop = 0;
            return this.render();
        }
        if (action === 'sort') {
            this.sort = id;
            return this.render();
        }
        if (action === 'simulate') return this.simulate();
        if (action === 'refresh-posts') return this.catchup(true);
        if (action === 'friend') return this.friend(id);
        if (action === 'export') return this.exportBar(id);
        if (action === 'delete') return this.deleteBar(id);
        if (action === 'import') {
            this.$('forum-import').click();
            return;
        }
        if (action === 'pause') {
            this.bar = await ForumStorage.update(this.bar, (b) => {
                b.paused = !b.paused;
                b.settledAt = Date.now();
            });
            return this.render();
        }
        if (action === 'up') {
            const bars = await ForumStorage.list(),
                i = bars.findIndex((b) => b.id === id);
            if (i > 0) {
                const prev = bars[i - 1],
                    cur = bars[i];
                await ForumStorage.atomic([ForumStorage.key(cur.id), ForumStorage.key(prev.id)], (v, s) => {
                    const a = v[ForumStorage.key(cur.id)],
                        b = v[ForumStorage.key(prev.id)];
                    [a.order, b.order] = [b.order, a.order];
                    a.version++;
                    b.version++;
                    s.put(a, ForumStorage.key(a.id));
                    s.put(b, ForumStorage.key(b.id));
                });
            }
            return this.render();
        }
    },
    async enter(id) {
        const route = this.route;
        const next = await ForumStorage.get(id);
        if (route !== this.route) return;
        this.remember();
        this.bar = next;
        if (!this.bar) throw Error('论坛存档不存在');
        this.mode = 'bar';
        this.post = null;
        this.page = 0;
        this.$('forum-notice').textContent = '';
        await this.render();
        await this.catchup();
    },
    async inputForm(title, fields, submit = '确定', save) {
        // ★ 应用内表单支持多行与草稿；保存失败时保留输入，不让键盘确认意外丢稿。
        const dialog = this.$('forum-dialog');
        dialog.innerHTML = `<form ${save ? 'novalidate' : ''}><h2>${this.esc(title)}</h2>${fields
            .map(
                (f) =>
                    `<label>${this.esc(f.label)}${
                        f.multiline
                            ? `<textarea name="${f.name}" rows="7" maxlength="${f.max || 12000}" ${f.required ? 'required' : ''}>${this.esc(
                                  f.value || ''
                              )}</textarea>`
                            : `<input name="${f.name}" maxlength="${f.max || 200}" value="${this.esc(f.value || '')}" ${f.required ? 'required' : ''}>`
                    }</label>`
            )
            .join(
                ''
            )}<p class="forum-form-error" role="alert" hidden></p><div class="forum-toolbar"><button type="button" data-cancel>取消</button><button type="submit">${this.esc(
            submit
        )}</button></div></form>`;
        return new Promise((resolve) => {
            const form = dialog.querySelector('form');
            const cancel = form.querySelector('[data-cancel]');
            const submitButton = form.querySelector('[type=submit]');
            const error = form.querySelector('[role=alert]');
            let submitted = false, saving = false;
            dialog.onclose = () => {
                dialog.oncancel = null;
                if (!submitted) resolve(null);
            };
            dialog.oncancel = (e) => { if (saving) e.preventDefault(); };
            cancel.onclick = () => dialog.close();
            form.onsubmit = async (e) => {
                e.preventDefault();
                if (saving) return;
                saving = true;
                cancel.disabled = submitButton.disabled = true;
                error.hidden = true;
                try {
                    const values = Object.fromEntries(new FormData(form));
                    const result = save ? await save(values) : values;
                    submitted = true;
                    dialog.close();
                    resolve(result);
                } catch (e) {
                    error.textContent = e.message || String(e);
                    error.hidden = false;
                    this.report(e, dialog);
                } finally {
                    saving = false;
                    cancel.disabled = submitButton.disabled = false;
                }
            };
            dialog.showModal();
            dialog.querySelector('input,textarea')?.focus();
        });
    },
    async joinDialog() {
        if (this.busy) return;
        const draft = await this.inputForm(
            '加入论坛 · 首次创建需要一次生成',
            [
                { name: 'name', label: '吧名', max: 60, value: this.joinDraft?.name },
                { name: 'description', label: '描述（可选）', multiline: true, max: 2000, value: this.joinDraft?.description }
            ],
            '加入'
        );
        if (!draft?.name.trim()) return;
        this.joinDraft = draft;
        const name = draft.name;
        const normalized = ForumEngine.normalizeName(name),
            existing = (await ForumStorage.list()).find((b) => b.name === normalized);
        if (existing) {
            this.joinDraft = null;
            if (typeof Toast !== 'undefined') Toast.show('「' + normalized + '」已在列表中');
            return;
        }
        const description = draft.description;
        await this.run(async () => {
            // ★ 命名锁跨标签合并首次创建；重复加入不会重抽人物。
            const lockKey = 'TW_FORUM_V1:join:' + normalized,
                owner = ForumEngine.id();
            await ForumStorage.atomic([lockKey], (v, s) => {
                if (v[lockKey]?.until > Date.now()) throw Error('该论坛正在创建');
                s.put({ owner, until: Date.now() + 180000 }, lockKey);
            });
            try {
                const data = await ForumModel.initialize(this.settings, normalized, description),
                    id = ForumEngine.id(),
                    now = Date.now();
                const player = {
                    name: this.settings.name,
                    signature: this.settings.signature,
                    avatar: this.settings.avatar,
                    cover: this.settings.cover,
                    id: 'player',
                    kind: 'player',
                    joinedAt: now,
                    days: [],
                    persona: '',
                    interests: ''
                };
                const bar = {
                    id,
                    instance: ForumEngine.id(),
                    version: 1,
                    name: normalized,
                    description: description.slice(0, 2000),
                    createdAt: now,
                    settledAt: now,
                    order: now,
                    paused: false,
                    culture: data.culture,
                    activity: data.activity,
                    members: [player, ...data.members],
                    projects: data.projects,
                    links: {},
                    relations: data.relations
                };
                await ForumStorage.atomic([lockKey], (v, s) => {
                    if (v[lockKey]?.owner !== owner) throw Error('创建已过期');
                    s.put(bar, ForumStorage.key(id));
                    ForumStorage.markReplyActivityReady(id, s);
                    data.posts.forEach((p) => s.put(p, ForumStorage.key(id, 'post:' + p.id)));
                    s.delete(lockKey);
                });
                this.joinDraft = null;
                // ★ 已在首页就重读列表；其他页面保持原位置，下次回首页会读到新吧。
                if (this.mode === 'home' && this.isVisible()) {
                    await this.render();
                    if (this.mode === 'home' && typeof Toast !== 'undefined') Toast.show('已加入「' + normalized + '」');
                }
            } finally {
                await ForumStorage.atomic([lockKey], (v, s) => {
                    if (v[lockKey]?.owner === owner) s.delete(lockKey);
                });
            }
        });
    },
    async run(fn) {
        if (this.busy) return;
        this.busy = true;
        const route = this.route;
        this.requestRoute = route;
        this.$('forum-notice').textContent = '正在处理…';
        try {
            await fn();
            if (this.$('forum-notice').textContent === '正在处理…') this.$('forum-notice').textContent = '';
        } catch (e) {
            if (route === this.route) this.report(e);
        } finally {
            this.busy = false;
        }
    },
    // ★ 返回或切页不影响已发出的模型请求所属的吧，晚到的结果不能把新界面切走。
    async commit(bar, change, keys) {
        const route = this.requestRoute;
        const saved = await ForumStorage.update(bar, change, keys);
        if (saved.noticeSequence > (bar.noticeSequence || 0)) void this.refreshReplyBadge();
        if (route !== this.route) throw Error('页面已切换');
        return saved;
    },
    async read(id, focusId, sequence = 0, barId) {
        const before = this.route;
        const bar = barId ? await ForumStorage.get(barId) : this.bar;
        const next = bar && await ForumStorage.get(bar.id, 'post:' + id);
        if (before !== this.route) return;
        if (!next) throw Error('帖子不存在，可能已被清除');
        if (this.mode !== 'post') this.remember();
        const opened = this.route;
        this.bar = bar;
        this.post = next;
        this.mode = 'post';
        this.page = Number.isSafeInteger(sequence) && sequence >= 0 ? Math.floor(sequence / 50) : 0;
        await this.render();
        if (focusId && opened === this.route) {
            this.$('forum-row-' + focusId)?.scrollIntoView({ block: 'center' });
        }
    },
    async loadPost() {
        const original = this.bar, initial = this.post, route = this.route;
        if (!original || !initial || initial.expanded) return;
        const id = initial.id, key = this.postLoadKey(original, id);
        if (this.loadingPosts.has(key)) return;
        if (this.loadingPosts.size >= ForumStorage.expansionLimit) {
            this.report(Error(ForumStorage.expansionLimitHint));
            return;
        }
        this.loadingPosts.add(key);
        const currentBar = () => this.bar?.id === original.id && this.bar.instance === original.instance && this.isVisible();
        const reading = () => this.mode === 'post' && this.post?.id === id;
        let lease, saved;
        try {
            if (currentBar()) this.updatePostLoading(original, id, true);
            const { bar, post, lease: lock } = await ForumStorage.beginPostExpansion(original, id);
            lease = lock;
            if (!lease) saved = post;
            else {
                const data = await ForumModel.expand(this.settings, bar, post);
                saved = await ForumStorage.finishPostExpansion(bar, id, lease, (latest, seed, store, values) => {
                    if (data.speakers.some(({ id: speaker }) => latest.links[speaker]?.contactId !== bar.links[speaker]?.contactId))
                        throw Error('发言者身份关联已变化，请重新加载');
                    this.checkSpeakers(latest, data.speakers, values);
                    seed.body = data.body;
                    seed.expanded = true;
                    this.writeReplies(latest, seed, data.replies, data.speakers, store, [], true);
                }, this.speakerContactKeys(bar, data.speakers));
            }
        } catch (e) {
            if (currentBar() && (route === this.route || reading())) this.report(e);
        } finally {
            if (lease) await ForumStorage.release(lease).catch((e) => console.warn('[兴趣论坛] 帖子加载锁释放失败:', e));
            this.loadingPosts.delete(key);
            if (currentBar() && (reading() || this.mode === 'bar')) {
                // ★ 后到的结果只刷新所属卡片或当前打开的原帖，保留用户已经切换到的页面。
                if (saved) {
                    if (reading()) this.post = saved;
                    await this.render();
                } else this.updatePostLoading(original, id, false);
            }
        }
    },
    postLoadKey(bar, postId) {
        return `${bar.id}:${bar.instance}:${postId}`;
    },
    loadPostButton(postId, loading) {
        return `<button type="button" data-forum="load-post" data-id="${this.esc(postId)}"${loading
            ? ' disabled aria-busy="true">加载中…' : '>加载帖子内容'}</button>`;
    },
    updatePostLoading(bar, id, loading) {
        // ★ 等模型期间只改按钮或列表提示，失败可原地重试，阅读内容和滚动位置不受影响。
        const key = this.postLoadKey(bar, id);
        if (this.mode === 'post' && this.post?.id === id && this.postParts?.key === key) {
            const part = this.postParts.parts.get('load');
            if (!part) return;
            part.node.disabled = loading;
            if (loading) part.node.setAttribute('aria-busy', 'true');
            else part.node.removeAttribute('aria-busy');
            part.node.textContent = loading ? '加载中…' : '加载帖子内容';
            part.html = this.loadPostButton(id, loading);
        } else if (this.mode === 'bar') {
            const labels = this.$('forum-body').querySelectorAll?.('[data-forum-load-status]') || [];
            for (const label of labels) {
                if (label.dataset.forumLoadStatus === key) label.textContent = loading ? ' · 加载中…' : ' · 未展开';
            }
        }
    },
    speakerContactKeys(bar, speakers) {
        // ★ 模型结果只校验本次参与者。绑定了其他吧友的论坛也可以走轻量写入。
        return speakers.some(({ id }) => bar.links?.[id]) ? [CONFIG.STORAGE_KEY] : [];
    },
    checkSpeakers(bar, speakers, values = {}) {
        const contacts = values[CONFIG.STORAGE_KEY] || STATE.contacts;
        for (const sp of speakers) {
            const m = bar.members.find((m) => m.id === sp.id);
            if (
                !m ||
                (bar.links[m.id] &&
                    (!bar.links[m.id].enabled ||
                        !contacts.some((c) => c.id === bar.links[m.id].contactId)))
            )
                throw Error('参与权限已变化，请刷新');
        }
    },
    writeReplies(bar, post, rows, speakers, store, existing, historical = false) {
        const refs = new Map(),
            committedRows = [...existing],
            base = historical ? 0 : post.replyCount;
        let floor = (historical ? 0 : post.directCount ?? existing.filter((r) => !r.parent).length) + 2;
        rows.forEach((r, i) => {
            const speaker = speakers.find((s) => s.alias === r.author),
                member = bar.members.find((m) => m.id === speaker?.id);
            if (!member) throw Error('发言者已不存在');
            const id = ForumEngine.id(),
                parent = refs.get(r.parent) || r.parent || null;
            const at = historical ? post.createdAt + (i + 1) * 3600000 : Math.max(Date.now(), post.lastAt || 0) + i;
            const row = {
                id,
                postId: post.id,
                author: member.id,
                text: r.text,
                parent,
                sequence: base + i,
                floor: parent ? null : floor++,
                createdAt: at
            };
            refs.set(r.alias, id);
            store.put(row, ForumStorage.replyKey(bar.id, post.id, row.sequence));
            ForumStorage.indexReply(bar.id, row, store);
            if (!historical) {
                member.lastActiveAt = at;
                post.lastAuthor = member.id;
                ForumEngine.participate(member, at);
                this.addBatch(bar, post, row, committedRows, store);
                this.addReplyNotice(bar, post, row, committedRows, store);
            }
            committedRows.push(row);
        });
        post.directCount = floor - 2;
        // ★ 只在老楼离开最近窗口时留几个公开摘录，供后续生成衔接话题，不改写原文。
        if (rows.length && base + rows.length > 25) {
            post.older = [
                ...(post.older || []),
                ...committedRows
                    .filter((r) => r.sequence >= base - 25 && r.sequence < base + rows.length - 25)
                    .map((r) => ({
                        name: bar.members.find((m) => m.id === r.author)?.name,
                        text: r.text.slice(0, 120)
                    }))
            ].slice(-6);
        }
        post.replyCount = base + rows.length;
        if (rows.some((row) => row.author !== 'player')) post.generatedReplies = true;
        else if (!base) post.generatedReplies = false;
        if (rows.length)
            post.lastAt = historical
                ? post.createdAt + rows.length * 3600000
                : Math.max(Date.now(), post.lastAt || 0) + rows.length - 1;
        return committedRows.at(-1);
    },
    addReplyNotice(bar, post, row, existing, store) {
        if (row.author === 'player') return;
        const target = row.parent ? existing.find((r) => r.id === row.parent) : post;
        if (target?.author !== 'player') return;
        // ★ 与回帖同事务写入。递增序号独立于系统时间，读取时不会吞掉刚写入的通知。
        bar.noticeSequence = (bar.noticeSequence || 0) + 1;
        const key = ForumStorage.key(bar.id, 'notice:' + String(bar.noticeSequence).padStart(12, '0'));
        store.put({
            id: row.id,
            sequence: row.sequence,
            author: row.author,
            postId: post.id,
            title: post.title,
            excerpt: row.text.length > 160 ? row.text.slice(0, 160) + '…' : row.text,
            createdAt: row.createdAt
        }, key);
    },
    addBatch(bar, post, row, existing, store) {
        // ★ 只记录本人发言与直接互动；批次存引用和短原文，不复制整帖或私聊。
        Object.entries(bar.links).forEach(([mid, link]) => {
            if (!link.enabled) return;
            const target = existing.find((r) => r.id === row.parent);
            if (row.author !== mid && target?.author !== mid && !(post.author === mid && !row.parent)) return;
            store.put(
                {
                    id: mid + ':' + row.id,
                    barId: bar.id,
                    memberId: mid,
                    postId: post.id,
                    contactId: link.contactId,
                    text: `${bar.name} · ${post.title}\n${
                        bar.members.find((m) => m.id === row.author)?.name
                    }：${row.text.slice(0, 700)}`,
                    createdAt: row.createdAt,
                    remaining: CONFIG.FORUM_INJECT_COUNT,
                    consumed: []
                },
                ForumStorage.key(bar.id, 'batch:' + mid + ':' + row.id)
            );
        });
    },
    async compose(parent = null) {
        if (!this.bar) return;
        if (this.busy) {
            this.report(Error('论坛正在更新，请稍后发布'));
            return;
        }
        const origin = this.bar, postId = this.mode === 'post' ? this.post?.id : null, route = this.route;
        const fields = [
            ...(postId ? [] : [{ name: 'title', label: '标题', max: 150, required: true }]),
            { name: 'text', label: parent ? '回复该楼层' : '正文', multiline: true, required: true }
        ];
        const saved = await this.inputForm(postId ? '回复帖子' : '发新帖', fields, '保存并发布', async (draft) => {
            const title = postId ? '' : draft.title.trim();
            const text = draft.text.trim();
            if (!postId && !title) throw Error('请填写帖子标题');
            if (!text) throw Error('请填写正文');
            // ★ 弹窗可能打开很久。每次提交从存档读最新版本，写入失败时保留表单，可直接重试。
            const bar = await ForumStorage.get(origin.id);
            if (bar?.instance !== origin.instance) throw Error('这个吧的存档已经移除');
            let post = postId ? await ForumStorage.get(bar.id, 'post:' + postId) : null;
            if (postId && !post?.expanded) throw Error('帖子已删除或尚未加载正文');
            const rows = post ? await ForumStorage.recent(bar.id, post, parent) : [];
            let target = null;
            const updated = await ForumStorage.update(bar, (b, s) => {
                const player = b.members.find((m) => m.id === 'player');
                if (!player) throw Error('这个吧缺少你的论坛身份');
                ForumEngine.participate(player, Date.now());
                if (post) {
                    if (parent && !rows.some((r) => r.id === parent)) throw Error('目标楼层不存在');
                    target = this.writeReplies(
                        b,
                        post,
                        [{ author: 'player', text, parent, alias: 'r0' }],
                        [{ alias: 'player', id: 'player', name: player.name }],
                        s,
                        rows
                    ).id;
                } else {
                    post = {
                        id: ForumEngine.id(),
                        author: 'player',
                        title: ForumEngine.text(title, 150),
                        body: text,
                        expanded: true,
                        createdAt: Date.now(),
                        lastAt: Date.now(),
                        replyCount: 0,
                        historyCount: 0,
                        generatedReplies: false
                    };
                }
                s.put(post, ForumStorage.key(b.id, 'post:' + post.id));
            });
            return { bar: updated, post, target };
        });
        if (!saved || route !== this.route) return;
        this.bar = saved.bar;
        if (postId) {
            this.post = saved.post;
            this.page = Math.max(0, Math.floor((saved.post.replyCount - 1) / 50));
        } else {
            // ★ 发完主题留在吧内列表，重置筛选和分页，让刚发布的帖子可见。
            this.page = 0;
            const search = App.inlineSearchStates?.forum;
            if (search) search.ownerId = null;
        }
        if (typeof Toast !== 'undefined') Toast.show(postId ? '回复已发布' : '帖子已发布');
        await this.render();
        if (!postId && route === this.route) this.$('forum-body').scrollTop = 0;
        // ★ 原文先提交。每次发言只抽一次，命中时把回复定位到本次的主楼或新楼层。
        if (Math.random() * 100 < ForumRules.replyProbability(this.settings.replyProbability))
            await this.simulate({ parent: saved.target }, saved.bar, saved.post);
    },
    async simulate(target, bar = this.bar, sourcePost = this.post) {
        if (!bar || !sourcePost?.expanded || this.busy) return;
        const route = this.route;
        await this.run(async () => {
            const post = structuredClone(sourcePost);
            const lease = await ForumStorage.lease(bar, 'reply:' + post.id);
            try {
                const rows = await ForumStorage.recent(bar.id, post, target?.parent),
                    data = await ForumModel.simulate(this.settings, bar, post, rows, target);
                const updated = await ForumStorage.update(
                    bar,
                    (b, s, v) => {
                        if (v[lease.key]?.owner !== lease.owner) throw Error('操作已过期');
                        this.checkSpeakers(b, data.speakers, v);
                        this.writeReplies(b, post, data.replies, data.speakers, s, rows);
                        s.put(post, ForumStorage.key(b.id, 'post:' + post.id));
                    },
                    [lease.key, ...this.speakerContactKeys(bar, data.speakers)]
                );
                if (updated.noticeSequence > (bar.noticeSequence || 0)) void this.refreshReplyBadge();
                // ★ 续楼按已发布的帖子提交。列表只更新卡片，路过的其他页面不改当前内容。
                if (this.bar?.id !== bar.id || this.bar.instance !== bar.instance || this.bar.version > updated.version) return;
                this.bar = updated;
                const reading = this.mode === 'post' && this.post?.id === post.id;
                if (reading) {
                    this.post = post;
                    if (route === this.route && data.replies.length && !this.$('forum-search-input').value)
                        this.page = Math.floor((post.replyCount - 1) / 50);
                }
                if (data.replies.length && (reading || this.mode === 'bar')) await this.render();
                if (reading && route === this.route && !data.replies.length)
                    this.$('forum-notice').textContent = '暂时没有新回复';
            } finally {
                await ForumStorage.release(lease);
            }
        });
    },
    async catchup(manual = false) {
        const bar = this.bar;
        if (!bar || this.busy || (!manual && (bar.paused || Date.now() - bar.settledAt < 6 * 3600000))) return;
        await this.run(async () => {
            const lease = await ForumStorage.lease(bar, 'catchup');
            try {
                // ★ 手动刷新与自动结算共用占用锁；去重包含尚未展开的标题，不改变自动结算时钟。
                const posts = (await ForumStorage.posts(bar.id))
                    .filter((p) => manual || p.expanded)
                    .sort((a, b) => manual ? b.createdAt - a.createdAt : b.lastAt - a.lastAt)
                    .slice(0, manual ? 20 : 8);
                const rowsByPost = new Map();
                if (!manual)
                    for (const post of posts) rowsByPost.set(post.id, await ForumStorage.recent(bar.id, post));
                const data = manual
                    ? await ForumModel.refresh(this.settings, bar, posts)
                    : await ForumModel.events(this.settings, bar, posts, rowsByPost);
                this.bar = await this.commit(
                    bar,
                    (b, store, values) => {
                        if (values[lease.key]?.owner !== lease.owner || (!manual && (b.settledAt !== bar.settledAt || b.paused)))
                            throw Error('结算条件已变化');
                        this.checkSpeakers(b, data.speakers, values);
                        const member = (alias) =>
                            b.members.find((m) => m.id === data.speakers.find((s) => s.alias === alias)?.id);
                        for (const event of data.events) {
                            if (event.type === 'new' || event.type === 'reply') {
                                const post =
                                    event.type === 'new'
                                        ? {
                                              id: ForumEngine.id(),
                                              author: member(event.author).id,
                                              title: event.title,
                                              body: event.body,
                                              expanded: true,
                                              createdAt: Date.now(),
                                              lastAt: Date.now(),
                                              replyCount: 0,
                                              historyCount: 0
                                          }
                                        : structuredClone(posts.find((p) => p.id === event.postId));
                                if (event.type === 'new') ForumEngine.participate(member(event.author), post.createdAt);
                                this.writeReplies(
                                    b,
                                    post,
                                    event.replies,
                                    data.speakers,
                                    store,
                                    event.type === 'new' ? [] : rowsByPost.get(post.id)
                                );
                                store.put(post, ForumStorage.key(b.id, 'post:' + post.id));
                            } else if (event.type === 'project') {
                                const project = b.projects.find((p) => p.id === event.projectId);
                                project.stage = event.stage;
                                project.source = event.source;
                            } else if (event.type === 'status') {
                                member(event.author).awayUntil =
                                    event.state === 'away' ? Date.now() + 7 * 86400000 : null;
                            } else {
                                const from = member(event.from).id,
                                    to = member(event.to).id;
                                const relation = b.relations.find((r) => r.from === from && r.to === to);
                                if (relation)
                                    Object.assign(relation, { description: event.description, source: event.source });
                                else
                                    b.relations.push({
                                        from,
                                        to,
                                        description: event.description,
                                        source: event.source
                                    });
                            }
                        }
                        if (!manual) b.settledAt = Math.max(Date.now(), b.settledAt);
                    },
                    [lease.key, ...this.speakerContactKeys(bar, data.speakers)]
                );
                if (manual) {
                    // ★ 主动刷出新主题后回到列表顶部，避免新帖被先前的关键词过滤。
                    if (this.$('forum-search-input').value) App.inlineSearchStates.forum.ownerId = null;
                    this.$('forum-body').scrollTop = 0;
                    await this.render();
                    return;
                }
                if (data.events.length)
                    this.$('forum-notice').innerHTML =
                        '有新动态 <button type="button" id="forum-refresh">刷新列表</button>';
                this.$('forum-refresh')?.addEventListener('click', () => {
                    this.$('forum-notice').textContent = '';
                    this.render();
                });
            } finally {
                await ForumStorage.release(lease);
            }
        });
    },
    // ★ 搜索或分页可能从楼中楼开始。把命中楼与祖先归回根楼，祖先只作为阅读上下文。
    groupReplies(visible, byId) {
        const groups = new Map();
        for (const row of visible) {
            const path = [row], seen = new Set([row.id]);
            let root = row;
            while (root.parent) {
                const parent = byId.get(root.parent);
                if (!parent || seen.has(parent.id)) {
                    root = null;
                    break;
                }
                seen.add(parent.id);
                path.push(parent);
                root = parent;
            }
            const key = root?.id || '';
            if (!groups.has(key)) groups.set(key, { root, rows: new Map() });
            const group = groups.get(key);
            for (const item of path) if (item.id !== root?.id) group.rows.set(item.id, item);
        }
        return [...groups.values()].map(({ root, rows }) => ({
            root,
            rows: [...rows.values()].sort((a, b) => a.sequence - b.sequence)
        }));
    },
    renderMarkdown(text, keyword) {
        text = String(text ?? '');
        // ★ 只缓存净化后的正文。原文相同才复用，搜索高亮随本次关键词计算。
        this.markdownCache ||= new Map();
        const cache = this.markdownCache;
        const cached = cache.get(text);
        const html = cached ?? parseCustomMarkdown(text, { forumPost: true });
        if (cached !== undefined) cache.delete(text);
        if (text.length + html.length <= 16000) {
            cache.set(text, html);
            if (cache.size > 96) cache.delete(cache.keys().next().value);
        }
        if (!keyword) return html;
        // ★ Markdown 解析后只高亮文字节点，保留链接、公式和代码框结构。
        const template = document.createElement('template');
        template.innerHTML = html;
        const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
        const matches = [];
        while (walker.nextNode()) {
            const node = walker.currentNode;
            if (!node.parentElement?.closest('.katex, .code-block-toolbar') && App.matchesSearch(node.nodeValue, keyword))
                matches.push(node);
        }
        for (const node of matches) {
            const markedText = document.createElement('template');
            markedText.innerHTML = App.highlightSearchText(node.nodeValue, keyword);
            node.replaceWith(markedText.content);
        }
        return template.innerHTML;
    },
    async myActivity(bars, tab, limit, current) {
        if (tab === 'inbox') {
            const lists = await Promise.all(bars.map(async (bar) => {
                if (!bar.noticeSequence) return [];
                const notices = await ForumStorage.replyNotices(bar.id, limit + 1);
                return notices.map((notice) => ({ bar, notice, createdAt: notice.createdAt }));
            }));
            return lists.flat().sort((a, b) => b.createdAt - a.createdAt).slice(0, limit + 1);
        }
        if (tab === 'replies') {
            // ★ 每吧只读可能进入本页的回帖，再合并时间顺序，只查入选项的主楼标题。
            const lists = await Promise.all(bars.map(async (bar) => {
                const replies = await ForumStorage.authorReplies(bar, 'player', limit + 1);
                return replies.map((reply) => ({ bar, reply, createdAt: reply.createdAt }));
            }));
            if (!current()) return [];
            const activity = lists.flat().sort((a, b) => b.createdAt - a.createdAt).slice(0, limit + 1);
            if (!activity.length) return [];
            const postKey = ({ bar, reply }) => ForumStorage.key(bar.id, 'post:' + reply.postId);
            const posts = await ForumStorage.readActivityRecords(activity.map(postKey));
            return activity.flatMap((item) => {
                const post = posts.get(postKey(item));
                return post ? [{ ...item, post }] : [];
            });
        }
        const activity = [];
        for (const bar of bars) {
            const posts = await ForumStorage.posts(bar.id);
            if (!current()) return [];
            for (const post of posts) {
                if (post.author === 'player') activity.push({ bar, post, createdAt: post.createdAt });
            }
        }
        return activity.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit + 1);
    },
    activityPreview(text, keyword, excerpt) {
        // ★ 主页卡片保留可选中的纯文本摘要；命中在正文后面时展示原文中的命中片段。
        const preview = keyword && text ? App.buildSearchResultPreview(text, keyword) : '';
        return `<div class="forum-text forum-activity-excerpt">${preview || App.highlightSearchText(
            excerpt ?? ForumStorage.activityExcerpt(text || '未展开的主题'), keyword
        )}</div>`;
    },
    async memberReplyActivity(bar, author, posts, keyword, limit, current) {
        const replies = await ForumStorage.authorReplies(bar, author);
        const byId = new Map(posts.map((post, index) => [post.id, { post, index }]));
        // ★ 沿用主页原来的展示顺序：先按帖子最后活动，再按帖内楼层。
        const entries = replies.flatMap((reply) => {
            const item = byId.get(reply.postId);
            return item?.post.expanded ? [{ ...item, reply }] : [];
        }).sort((a, b) => a.index - b.index || a.reply.sequence - b.reply.sequence);
        if (!keyword) return { count: entries.length, hits: entries.length, items: entries.slice(0, limit) };

        // ★ 只有搜索需要原文，分批只读该吧友的楼层。保留全文命中和精确的匹配总数。
        const items = [];
        const key = ({ reply }) => ForumStorage.replyKey(bar.id, reply.postId, reply.sequence);
        let hits = 0;
        for (let start = 0; start < entries.length && current(); start += 100) {
            const batch = entries.slice(start, start + 100);
            const rows = await ForumStorage.readActivityRecords(batch.map(key));
            for (const item of batch) {
                const row = rows.get(key(item));
                if (row?.id !== item.reply.id || !App.matchesSearch(item.post.title + ' ' + row.text, keyword)) continue;
                if (++hits <= limit) items.push({ ...item, text: row.text });
            }
        }
        return { count: entries.length, hits, items };
    },
    renderPostParts(root, key, htmlParts) {
        // ★ 主楼、每个母楼和翻页按钮各自更新。分页或续楼时，未变化的节点保留文本选择和焦点。
        const samePost = this.postParts?.key === key && this.postParts.root === root;
        const previous = samePost ? this.postParts.parts : new Map();
        if (!samePost) root.replaceChildren();
        for (const [id, part] of previous) {
            if (htmlParts.get(id) !== part.html) part.node.remove();
        }
        const parts = new Map();
        const template = document.createElement('template');
        let next = root.firstChild;
        for (const [id, html] of htmlParts) {
            let part = previous.get(id);
            if (part?.html !== html) {
                template.innerHTML = html;
                part = { html, node: template.content.firstElementChild };
            }
            if (part.node !== next) root.insertBefore(part.node, next);
            next = part.node.nextSibling;
            parts.set(id, part);
        }
        this.postParts = { root, key, parts };
    },
    async render(profileBars) {
        const serial = ++this.serial,
            mode = this.mode,
            bar = this.bar,
            profile = this.profileId;
        const root = this.$('forum-body'),
            current = () => serial === this.serial;
        this.$('forum-title').textContent =
            { home: '兴趣论坛', manage: '管理兴趣论坛', profile: '吧友主页', 'my-profile': '我的主页' }[mode] || bar?.name || '兴趣论坛';
        this.$('forum-add').hidden = mode !== 'home';
        this.$('forum-settings').hidden = mode === 'manage';
        this.$('forum-settings').setAttribute('aria-label', mode === 'post' ? '帖子设置' : bar ? '论坛设置' : '论坛总设置');
        const canSearch = mode === 'bar' || mode === 'post' || mode === 'profile';
        this.$('forum-search').hidden = !canSearch;
        const owner = [mode, bar?.id, profile, mode === 'post' ? this.post?.id : ''].join(':');
        const search = this.$('forum-search-input');
        search.placeholder =
            { post: '搜索本帖楼层…', profile: '搜索公开发言…' }[
                mode
            ] || '搜索帖子、回复或吧友…';
        // ★ 首页和管理页直接列出已加入的吧。搜索留给吧内和具体帖子。
        const searchKeyword = App.getInlineSearch('forum', owner, () => {
            this.page = 0;
            this.render().catch((e) => this.report(e));
        });
        const keyword = canSearch ? searchKeyword : '';
        const h = (v) => App.highlightSearchText(String(v ?? ''), keyword),
            match = (v) => App.matchesSearch(v, keyword);
        const body = (text) => `<div class="forum-text forum-markdown">${this.renderMarkdown(text, keyword)}</div>`;
        const button = (label, action, id = '') =>
            `<button type="button" data-forum="${action}" data-id="${this.esc(id)}">${label}</button>`;
        const jump = (post, reply, barId) =>
            `<button type="button" data-forum="profile-post" data-id="${this.esc(post.id)}" data-row="${this.esc(
                reply?.id || ''
            )}" data-sequence="${this.esc(reply?.sequence ?? '')}" data-bar="${this.esc(barId || '')}">${h(post.title)}</button>`;
        let html = '',
            hits = 0;
        let seenBars, postParts;
        if (mode === 'my-profile') {
            const bars = profileBars || await ForumStorage.list();
            if (!current()) return;
            const tab = this.tab;
            const limit = (this.page + 1) * 30;
            const activity = await this.myActivity(bars, tab, limit, current);
            if (!current()) return;
            const me = { ...this.settings, id: 'player' };
            html = `<section class="forum-profile">
                <img class="forum-cover" src="${this.esc(this.cover(me))}" alt="主页封面">
                <img class="forum-profile-avatar" src="${this.esc(this.avatar(me))}" alt="${this.esc(me.name)}">
                <h2>${this.esc(me.name)}</h2><p>${this.esc(me.signature)}</p>
            </section>
            <div class="forum-toolbar">${button('我的主题', 'tab', 'posts')}${button('我的回帖', 'tab', 'replies')}${button('回复我的', 'tab', 'inbox')}</div>`;
            if (!activity.length) {
                const empty = { posts: '还没有发布主题', replies: '还没有发布回帖', inbox: '暂时没有人回复你' };
                html += `<p class="forum-empty">${empty[tab]}</p>`;
            }
            for (const item of activity.slice(0, limit)) {
                const { bar, post, reply, notice, createdAt } = item;
                if (notice) {
                    const author = bar.members.find((m) => m.id === notice.author);
                    html += `<button type="button" class="forum-card forum-activity-notice" data-forum="profile-post"
                        data-bar="${this.esc(bar.id)}" data-id="${this.esc(notice.postId)}" data-row="${this.esc(notice.id)}" data-sequence="${this.esc(notice.sequence)}">
                        <strong>${this.esc(author?.name || '吧友')} 回复了你</strong>
                        <small>${this.esc(bar.name)} · ${this.date(createdAt)}</small>
                        <span class="forum-activity-title">${this.esc(notice.title)}</span>
                        <span class="forum-activity-excerpt">${this.esc(notice.excerpt)}</span>
                    </button>`;
                } else {
                    html += `<article class="forum-card forum-link-card">${jump(post, reply, bar.id)}
                        <small>${this.esc(bar.name)} · ${this.date(createdAt)}</small>
                        ${this.activityPreview(post.body, '', reply?.excerpt)}</article>`;
                }
            }
            if (activity.length > limit) html += button('查看更多', 'more');
            if (tab === 'inbox') seenBars = bars;
        } else if (mode === 'home' || mode === 'manage') {
            const bars = await ForumStorage.list();
            if (!current()) return;
            if (mode === 'home') {
                const unread = await ForumStorage.unreadReplies(bars);
                if (!current()) return;
                html += `<button type="button" class="forum-me" data-forum="me"><img src="${this.esc(
                    this.avatar(this.settings)
                )}" alt=""><span class="forum-me-text"><strong>${this.esc(this.settings.name)}</strong><small>${this.esc(
                    this.settings.signature || '我加入的论坛'
                )}</small></span>${unread ? `<span class="explore-moments-unread-indicator has-reply-count"
                    aria-label="${unread} 条未读回复">${unread > 99 ? '99+' : unread}</span>` : ''}
                    <span class="arrow" aria-hidden="true">
                        <svg width="1.5em" height="1.5em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6L16 12L9 18"/></svg>
                    </span></button>`;
            }
            if (mode === 'home' && !bars.length)
                html +=
                    '<div class="forum-empty"><h2>用后人类技术复兴<br>前算法时代的人文生活。</h2><p>去自己感兴趣的地方，读想读的帖子。社区也可以一周没有动静。</p>' +
                    button('加入第一个论坛', 'join') +
                    '</div>';
            if (mode === 'manage') {
                html +=
                    button('导入单吧存档', 'import') +
                    '<p>论坛公共资料约 ' +
                    StorageSpace.formatBytes(StorageSpace.bytes(this.settings)) +
                    '</p>';
                for (const b of bars) {
                    b.usage = await ForumStorage.usage(b);
                    if (!current()) return;
                }
                bars.sort((a, b) => b.usage.total - a.usage.total);
            }
            for (const b of bars) {
                if (!match(b.name + ' ' + b.description)) continue;
                hits++;
                const stats = b.usage,
                    bytes = (n) => StorageSpace.formatBytes(n);
                if (mode === 'manage') {
                    html += `<article class="forum-card"><h2>${h(b.name)} · ${bytes(stats.total)}</h2>
                        <small>${stats.posts} 主题 · ${stats.replies} 回复 · ${this.date(stats.lastAt)}</small>
                        <details><summary>占用明细</summary><p>帖子及回复 ${bytes(
                            stats.content
                        )}<br>成员及社区资料 ${bytes(stats.community)}<br>其他记录 ${bytes(
                        stats.total - stats.content - stats.community
                    )}</p></details>
                        <div class="forum-card-actions">${button('导出', 'export', b.id)}${button('删除本地存档', 'delete', b.id)}</div></article>`;
                } else {
                    html += `<article class="forum-card forum-link-card"><div>${button(h(b.name), 'bar', b.id)}${
                        b !== bars[0] && !keyword ? button('↑', 'up', b.id) : ''
                    }</div>${b.paused ? '已暂停' : ''}<p>${h(b.description)}</p></article>`;
                }
            }
        } else {
            const members = new Map(bar.members.map((m) => [m.id, m]));
            const member = (id) => members.get(id);
            const identity = (id) => {
                const m = member(id);
                const link = bar.links[id];
                const known = link?.recognize && STATE.contacts.find((c) => c.id === link.contactId);
                return m
                    ? `<button class="forum-identity" data-forum="member" data-id="${this.esc(
                          id
                      )}"><img src="${this.esc(this.avatar(m))}" alt="">${h(m.name)} <small>Lv.${ForumEngine.level(
                          m.days
                      )}</small>${known ? ' · ' + this.esc(known.name) : ''}</button>`
                    : '未知作者';
            };
            const posts = mode === 'post' ? [] : await ForumStorage.posts(bar.id);
            if (!current()) return;
            const onRow = (r) => match(r.text + ' ' + (member(r.author)?.name || ''));
            if (mode === 'bar') {
                html = `<p class="forum-description">${this.esc(
                    bar.description
                )}</p><div class="forum-toolbar forum-bar-actions">${button('发帖', 'new')}${button('刷新帖子', 'refresh-posts')}${button(
                    '最后回复',
                    'sort',
                    'activity'
                )}${button('最新发布', 'sort', 'new')}</div>`;
                posts.sort((a, b) => (this.sort === 'new' ? b.createdAt - a.createdAt : b.lastAt - a.lastAt));
                for (const p of posts) {
                    let found = match(p.title + ' ' + (member(p.author)?.name || '') + ' ' + (p.body || '')),
                        first;
                    if (!found && p.expanded) {
                        await ForumStorage.scanReplies(
                            bar.id,
                            p.id,
                            (r) => {
                                if (onRow(r)) {
                                    first = r;
                                    return false;
                                }
                            },
                            current
                        );
                        if (!current()) return;
                    }
                    if (!found && !first) continue;
                    hits++;
                    if (hits > (this.page + 1) * 30) continue;
                    const generated = await ForumStorage.hasGeneratedReplies(bar.id, p, current);
                    if (!current()) return;
                    const loading = this.loadingPosts.has(this.postLoadKey(bar, p.id));
                    html += `<article class="forum-card forum-thread-card forum-link-card">${generated
                        ? `<span class="forum-generated-badge" role="img" aria-label="已有吧友回复" title="已有吧友回复">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>
                        </span>` : ''}${
                        first ? jump(p, first) : button(h(p.title), 'post', p.id)
                    }<div class="forum-floor-meta forum-thread-meta">
                        ${identity(p.author)}<small class="forum-floor-time">· ${this.date(p.createdAt)}</small>
                    </div>
                        ${first ? '<blockquote>' + h(first.text.slice(0, 160)) + '</blockquote>' : ''}
                        <small>${p.replyCount} 回复 · ${this.date(p.lastAt)}${p.expanded ? '' :
                        `<span data-forum-load-status="${this.esc(this.postLoadKey(bar, p.id))}">${
                            loading ? ' · 加载中…' : ' · 未展开'
                        }</span>`}</small></article>`;
                }
                if (hits > (this.page + 1) * 30) html += button('更多帖子', 'more');
            } else if (mode === 'post') {
                const p = this.post;
                const floorNumber = (floor) =>
                    `<span class="forum-floor-number" aria-label="第 ${this.esc(floor)} 楼">#${this.esc(floor)}</span>`;
                // ★ 楼号独占右侧，长标题或昵称换行时仍然留在卡片右上角。
                postParts = new Map();
                postParts.set('main', `<article class="forum-card">
                    <header class="forum-floor-heading"><h2>${h(p.title)}</h2>${floorNumber(1)}</header>
                    <div class="forum-floor-meta">${identity(p.author)}<small class="forum-floor-time">${this.date(p.createdAt)}</small></div>
                    ${body(
                    p.body || (p.expanded ? '' : '帖子正文尚未加载。')
                )}</article>`);
                if (!p.expanded) {
                    postParts.set('load', this.loadPostButton(p.id, this.loadingPosts.has(this.postLoadKey(bar, p.id))));
                }
                else {
                    // ★ 阅读只取当前页，全文搜索逐批扫描。通过个人主页跳转时直接取目标页。
                    const start = this.page * 50,
                        visible = [];
                    if (keyword) {
                        await ForumStorage.scanReplies(
                            bar.id,
                            p.id,
                            (r) => {
                                if (onRow(r)) {
                                    if (hits >= start && hits < start + 50) visible.push(r);
                                    hits++;
                                }
                            },
                            current
                        );
                    } else {
                        visible.push(...(await ForumStorage.replies(bar.id, p.id, start, 50)));
                        hits = p.replyCount;
                    }
                    if (!current()) return;
                    const byId = await ForumStorage.replyContext(bar.id, p.id, visible, current);
                    if (!current()) return;
                    const selected = new Set(visible.map((row) => row.id));
                    const rowContent = (row) => {
                        // ★ 楼中楼归在母楼卡片内，省去重复引用和回复对象提示。
                        return `<header class="forum-floor-heading">
                            <div class="forum-floor-meta">${identity(row.author)}
                                <small class="forum-floor-time">${row.floor ? '' : '楼中楼 · '}${this.date(row.createdAt)}</small>
                                ${selected.has(row.id) ? '' : '<small class="forum-context-note">本页上下文</small>'}
                            </div>
                            ${row.floor ? floorNumber(row.floor) : ''}
                            </header>
                            ${body(row.text)}${button('回复', 'reply', row.id)}`;
                    };
                    if (this.page) postParts.set('previous', button('上一页', 'previous'));
                    for (const group of this.groupReplies(visible, byId)) {
                        const nested = group.rows.length ? `<div class="forum-nested-list" aria-label="楼中楼">${group.rows.map((row) =>
                            `<section id="forum-row-${this.esc(row.id)}" class="forum-nested">${rowContent(row)}</section>`
                        ).join('')}</div>` : '';
                        if (group.root) {
                            postParts.set('reply:' + group.root.id, `<article id="forum-row-${this.esc(group.root.id)}" class="forum-card">${rowContent(group.root)}${nested}</article>`);
                        } else {
                            // ★ 损坏旧档的缺失引用也收在主楼内，不能把楼中楼当作独立楼层。
                            postParts.set('main', postParts.get('main').replace('</article>', nested + '</article>'));
                        }
                    }
                    if (hits > start + 50) postParts.set('next', button('下一页', 'more'));
                    if (keyword && match(p.title + ' ' + p.body + ' ' + member(p.author)?.name)) hits++;
                    postParts.set('toolbar', `<div class="forum-toolbar">${button('回复主楼', 'reply')}${button(
                        '看看新回复',
                        'simulate'
                    )}</div>`);
                }
            } else if (mode === 'profile') {
                const m = member(profile);
                if (!m) return;
                const own = posts.filter((p) => p.author === m.id).sort((a, b) => b.createdAt - a.createdAt);
                const limit = (this.page + 1) * 30;
                let count, items;
                if (this.tab === 'posts') {
                    count = await ForumStorage.authorReplyCount(bar, m.id);
                    const list = own.filter((p) => match(p.title + ' ' + (p.body || '')));
                    hits = list.length;
                    items = list.slice(0, limit).map((post) => ({ post, text: post.body }));
                } else {
                    ({ count, hits, items } = await this.memberReplyActivity(
                        bar, m.id, posts.sort((a, b) => b.lastAt - a.lastAt), keyword, limit, current
                    ));
                }
                if (!current()) return;
                const link = bar.links[m.id];
                const canChat =
                    link?.recognize && link.recognized && STATE.contacts.some((c) => c.id === link.contactId);
                html = `<section class="forum-profile"><img class="forum-cover" src="${this.esc(
                    this.cover(m)
                )}" alt="主页封面">
                    <img class="forum-profile-avatar" src="${this.esc(this.avatar(m))}" alt="${this.esc(m.name)}">
                    <h2>${this.esc(m.name)}</h2><p>${this.esc(m.signature)}</p>
                    <p>Lv.${ForumEngine.level(m.days)} · 加入 ${Math.max(
                    0,
                    Math.floor((Date.now() - m.joinedAt) / 86400000)
                )} 天 · ${own.length} 主题 · ${count} 回复</p>
                    ${m.id === 'player' ? '' : button(canChat ? '发消息' : '加为联系人', 'friend', m.id)}</section>
                    <div class="forum-toolbar">${button('主题帖', 'tab', 'posts')}${button(
                    '回复',
                    'tab',
                    'replies'
                )}</div>`;
                for (const { post, reply, text } of items)
                    html += `<article class="forum-card forum-link-card">${jump(post, reply)}${this.activityPreview(
                        text, keyword, reply?.excerpt
                    )}</article>`;
                if (hits > limit) html += button('更多发言', 'more');
            }
        }
        if (!current()) return;
        if (postParts) this.renderPostParts(root, this.postLoadKey(bar, this.post.id), postParts);
        else {
            this.postParts = null;
            root.innerHTML = html || '<p class="forum-empty">暂时没有内容</p>';
        }
        root.querySelector('[data-forum="join"]')?.addEventListener('click', () =>
            this.joinDialog().catch((e) => this.report(e))
        );
        const active = mode === 'bar' ? this.sort || 'activity' : this.tab;
        root.querySelectorAll('[data-forum="sort"],[data-forum="tab"]').forEach((el) =>
            el.setAttribute('aria-pressed', String(el.dataset.id === active))
        );
        App.setInlineSearchStatus('forum', keyword, `${hits} 项匹配 · 仅搜索已保存的内容`);
        // ★ 只在摘要显示后确认本次读取的通知位置，晚到的回帖仍保留未读状态。
        if (seenBars) {
            await ForumStorage.markRepliesSeen(seenBars);
            void this.refreshReplyBadge();
        }
    },
    date(at) {
        const date = new Date(at);
        const pad = (part) => String(part).padStart(2, '0');
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    },
    configureContacts(dialog, bar) {
        const drafts = new Map();
        const parentForm = dialog.querySelector('form');
        const list = parentForm.querySelector('.forum-contact-list');
        if (!list) return drafts;
        // ★ 首页与本吧共用联系人草稿；只有子页确认后才纳入外层原子提交。
        const links = new Map();
        for (const entry of Object.entries(bar?.links || {})) {
            if (!links.has(entry[1].contactId)) links.set(entry[1].contactId, entry);
        }
        const contactStatus = (contact) => {
            const link = links.get(contact.id)?.[1];
            const draft = drafts.get(contact.id);
            if (!bar) {
                if (!String(draft?.personaSummary ?? contact.personaSummary ?? '').trim()) return '未填写';
                return String(draft?.forumNickname ?? contact.forumNickname ?? '').trim() ? '已设置' : '待补昵称';
            }
            return (draft?.enabled ?? link?.enabled) ? '已开启' : link ? '已关闭' : '本吧未设置';
        };
        if (!STATE.contacts.length) list.innerHTML = '<p class="no-data-hint">暂无联系人</p>';
        STATE.contacts.forEach((contact) => {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'forum-contact-row';
            // ★ 图片地址直接赋给 DOM，避免长 base64 进入模板；本地论坛头像同样按图片展示。
            const source = String(contact.avatar || '');
            const avatar = document.createElement(/^(data:|https?:|blob:|\.?\.?\/|\/?assets\/)/i.test(source) ? 'img' : 'span');
            avatar.className = 'forum-contact-avatar';
            if (avatar.tagName === 'IMG') {
                avatar.src = source;
                avatar.alt = '';
                avatar.loading = 'lazy';
            } else avatar.textContent = source || '💬';
            const name = document.createElement('span');
            name.className = 'forum-contact-name';
            name.textContent = contact.name || '未命名角色';
            const status = document.createElement('span');
            status.className = 'forum-contact-status';
            status.textContent = contactStatus(contact);
            const arrow = document.createElement('span');
            arrow.className = 'forum-contact-arrow';
            arrow.setAttribute('aria-hidden', 'true');
            row.append(avatar, name, status, arrow);
            list.appendChild(row);
            row.onclick = () => {
                const entry = links.get(contact.id);
                const member = bar?.members.find((m) => m.id === entry?.[0]);
                const draft = drafts.get(contact.id) || {
                    summaryOnly: !bar,
                    forumNickname: String(contact.forumNickname || ''),
                    personaSummary: String(contact.personaSummary || ''),
                    enabled: !!entry?.[1].enabled,
                    recognize: !!entry?.[1].recognize,
                    recognized: !!entry?.[1].recognized,
                    publicPersona: member?.persona || ''
                };
                this.editContactSettings(dialog, parentForm, contact, entry, member, draft, row, (next) => {
                    drafts.set(contact.id, next);
                    status.textContent = contactStatus(contact);
                    parentForm.querySelector('.forum-contact-draft-hint').hidden = false;
                });
            };
        });
        return drafts;
    },
    editContactSettings(dialog, parentForm, contact, entry, member, draft, row, onSave) {
        const scroll = parentForm.querySelector('.m-modal-scroll-container');
        const scrollTop = scroll.scrollTop;
        const summaryOnly = !!draft.summaryOnly;
        // ★ 单人页是兄弟表单，父表单保留原 DOM，返回时恢复输入、滚动和焦点。
        const editor = document.createElement('form');
        editor.method = 'dialog';
        editor.className = 'moments-settings-panel forum-settings-panel forum-contact-editor';
        editor.setAttribute('aria-labelledby', 'forum-contact-editor-title');
        editor.innerHTML = `
            <h3 id="forum-contact-editor-title" tabindex="-1">${this.esc(contact.name || '未命名角色')}</h3>
            <div class="m-modal-scroll-container">
                ${summaryOnly ? `
                <div class="input-group">
                    <label for="forum-unified-nickname">统一论坛昵称</label>
                    <input id="forum-unified-nickname" name="forumNickname" maxlength="40" value="${this.esc(draft.forumNickname ?? contact.forumNickname ?? '')}" placeholder="所有吧共用的网名">
                </div>
                <!-- ★ 统一资料只在总设置编辑，具体吧只使用这份资料。 -->
                <section class="input-group forum-summary-editor" aria-labelledby="forum-summary-title">
                    <div class="forum-summary-heading">
                        <label id="forum-summary-title" for="edit-persona-summary">人设归纳</label>
                        <span id="persona-summary-count"></span>
                    </div>
                    <textarea id="edit-persona-summary" name="personaSummary" rows="5" aria-label="人设归纳" placeholder="写下对方的兴趣、性格和说话习惯，也可以用论坛预设生成。"></textarea>
                    <button type="button" id="generate-persona-summary">生成昵称和人设</button>
                    <p id="persona-summary-hint" class="moments-setting-hint" role="status">昵称和人设供所有吧共用。保存后会同步已关联的各吧账号。</p>
                </section>
                ` : `
                    <div class="input-group">
                        <label for="forum-contact-alias">统一论坛昵称</label>
                        <input id="forum-contact-alias" name="alias" readonly value="${this.esc(member?.name || '')}">
                    </div>
                    <div class="input-group">
                        <label for="forum-contact-persona">可公开人设</label>
                        <textarea id="forum-contact-persona" name="publicPersona" rows="5" readonly>${this.esc(draft.publicPersona)}</textarea>
                        <button type="button" class="forum-contact-fill-summary">填入人设归纳</button>
                        <p class="moments-setting-hint">使用总设置保存的统一昵称和人设。修改或重新归纳，请返回论坛首页的总设置。</p>
                    </div>
                <div class="checkbox-group forum-settings-identity-options">
                    <label class="checkbox-item moments-character-choice"><input type="checkbox" name="enabled" ${draft.enabled ? 'checked' : ''}><span class="char-name">允许参加</span></label>
                    <label class="checkbox-item moments-character-choice"><input type="checkbox" name="recognize" ${draft.recognize ? 'checked' : ''}><span class="char-name">我认得对方</span></label>
                    <label class="checkbox-item moments-character-choice"><input type="checkbox" name="recognized" ${draft.recognized ? 'checked' : ''}><span class="char-name">对方认得我</span></label>
                </div>`}
                <p class="moments-setting-hint forum-settings-error" role="alert" hidden></p>
            </div>
            <div class="modal-buttons fixed-footer">
                <button type="button" class="cancel-btn">取消</button>
                <button type="submit" class="save-btn">确定</button>
            </div>`;
        const summary = editor.querySelector('#edit-persona-summary');
        const nickname = editor.querySelector('[name=forumNickname]');
        let alive = true, generating = false, revision = 0, applyProfile = !!draft.applyProfile;
        if (summaryOnly) {
            const count = editor.querySelector('#persona-summary-count');
            const generate = editor.querySelector('#generate-persona-summary');
            const hint = editor.querySelector('#persona-summary-hint');
            summary.value = draft.personaSummary ?? contact.personaSummary ?? '';
            const updateCount = () => { count.textContent = `${Array.from(summary.value).length} 字`; };
            updateCount();
            summary.addEventListener('input', () => { revision++; updateCount(); });
            nickname.addEventListener('input', () => revision++);
            // ★ 网名和人设同批生成；任一输入被修改、子页关闭或角色设定改变后都丢弃迟到结果。
            generate.addEventListener('click', async () => {
                if (generating || !alive) return;
                const preset = parentForm.querySelector('[name=preset]')?.value || '';
                if (!String(contact.prompt || '').trim()) {
                    hint.textContent = '该联系人尚未填写完整角色设定，请先填写。';
                    this.report(Error(hint.textContent), dialog);
                    return;
                }
                const apiLabel = preset ? `论坛预设「${preset}」` : '全局默认 API';
                if (!confirm(`将完整角色设定发送给${apiLabel}生成统一昵称和人设，不含私聊记录。结果会替换当前草稿，继续吗？`)) return;
                const started = revision, original = summary.value, originalName = nickname.value, prompt = contact.prompt;
                generating = true;
                generate.disabled = true;
                hint.textContent = '正在生成昵称和人设…';
                try {
                    const result = await ForumModel.summarizePersona({ preset }, prompt);
                    if (!alive || !editor.isConnected || !dialog.open) return;
                    if (revision !== started || summary.value !== original || nickname.value !== originalName || contact.prompt !== prompt) {
                        hint.textContent = '内容已变化，已保留你的修改。';
                        return;
                    }
                    nickname.value = result.nickname;
                    summary.value = result.persona;
                    updateCount();
                    hint.textContent = '已生成。请检查内容，回到论坛设置后点「确定」保存并同步各吧。';
                } catch (error) {
                    if (alive) {
                        hint.textContent = error.message || '生成失败，请重试。';
                        this.report(error, dialog);
                    }
                } finally {
                    generating = false;
                    if (alive) generate.disabled = false;
                }
            });
        } else {
            // ★ 分吧页只填入总设置的统一资料，不再编辑另一份人设。
            const fill = editor.querySelector('.forum-contact-fill-summary');
            fill.disabled = !contact.forumNickname?.trim() || !contact.personaSummary?.trim();
            fill.addEventListener('click', () => {
                editor.querySelector('[name=alias]').value = contact.forumNickname;
                editor.querySelector('[name=publicPersona]').value = contact.personaSummary;
                applyProfile = true;
            });
            if (applyProfile) {
                editor.querySelector('[name=alias]').value = contact.forumNickname || '';
                editor.querySelector('[name=publicPersona]').value = contact.personaSummary || '';
            }
        }
        const finish = (restore = true) => {
            alive = false;
            dialog.removeEventListener('cancel', cancel);
            editor.remove();
            parentForm.hidden = false;
            dialog.removeEventListener('close', closed);
            if (restore) {
                row.focus({ preventScroll: true });
                scroll.scrollTop = scrollTop;
            }
        };
        const cancel = (event) => {
            event.preventDefault();
            finish();
        };
        const closed = () => finish(false);
        editor.querySelector('.cancel-btn').onclick = () => finish();
        editor.onsubmit = (event) => {
            event.preventDefault();
            const data = new FormData(editor);
            const nextDraft = {
                summaryOnly,
                forumNickname: summaryOnly ? nickname.value.trim() : contact.forumNickname || '',
                personaSummary: summaryOnly ? summary.value : contact.personaSummary || '',
                summaryChanged: summaryOnly && (summary.value !== String(contact.personaSummary || '') ||
                    nickname.value.trim() !== String(contact.forumNickname || '')),
                enabled: data.has('enabled'),
                recognize: data.has('recognize'),
                recognized: data.has('recognized'),
                applyProfile
            };
            let error = '';
            if (nextDraft.summaryChanged && (!nextDraft.forumNickname || !nextDraft.personaSummary.trim()))
                error = '请填写统一论坛昵称和人设。';
            else if (!summaryOnly && (nextDraft.enabled || applyProfile) &&
                (!contact.forumNickname?.trim() || !contact.personaSummary?.trim()))
                error = '请先在论坛首页的总设置中保存统一昵称和人设，再填入本吧。';
            if (error) {
                const hint = editor.querySelector('[role=alert]');
                hint.hidden = false;
                hint.textContent = error;
                hint.scrollIntoView({ block: 'nearest' });
                this.report(Error(error), dialog);
                return;
            }
            onSave(nextDraft);
            finish();
        };
        parentForm.hidden = true;
        dialog.appendChild(editor);
        dialog.addEventListener('cancel', cancel);
        dialog.addEventListener('close', closed);
        editor.querySelector('h3').focus();
    },
    async configure() {
        const dialog = this.$('forum-dialog'),
            bar = this.bar,
            settings = this.settings;
        this.pendingAvatar = '';
        const presets = STATE.settings.API_PRESETS || [];
        const replyProbability = ForumRules.replyProbability(settings.replyProbability);
        const avatars = bar ? '' : Array.from(
            { length: 20 },
            (_, i) =>
                `<label class="forum-avatar-option"><input type="radio" name="forum-avatar" value="${i}" ${
                    !settings.customAvatar && settings.avatar === i ? 'checked' : ''
                }><img src="${this.avatar({ avatar: i })}" alt="头像 ${i + 1}"></label>`
        ).join('');
        // ★ 设置结构与朋友圈一致：只有内容区滚动，标题与确定/取消始终可见。
        // 标题接收初始焦点，避免手机打开设置时直接弹出输入键盘。
        dialog.innerHTML = `
            <form method="dialog" class="moments-settings-panel forum-settings-panel" aria-labelledby="forum-settings-title">
                <h3 id="forum-settings-title" autofocus tabindex="-1">${bar ? '论坛设置' : '论坛总设置'}</h3>
                <div class="m-modal-scroll-container">
                    ${bar ? '' : `<div class="input-group">
                        <label for="forum-setting-name">论坛昵称</label>
                        <input id="forum-setting-name" name="name" maxlength="40" value="${this.esc(settings.name)}" required>
                    </div>
                    <div class="input-group">
                        <label for="forum-setting-signature">签名</label>
                        <input id="forum-setting-signature" name="signature" maxlength="200" value="${this.esc(settings.signature)}">
                    </div>
                    <!-- ★ 昵称、签名和头像只从总设置修改，所有吧共用。 -->
                    <div class="input-group">
                        <span id="forum-avatar-label" class="forum-settings-label">选择论坛头像</span>
                        <div class="forum-settings-avatar">
                            <div class="forum-avatar-grid" role="radiogroup" aria-labelledby="forum-avatar-label">${avatars}</div>
                            <button id="forum-custom-avatar" type="button">上传自定义头像</button>
                        </div>
                    </div>
                    <div class="input-group">
                        <label for="forum-setting-preset">API 预设</label>
                        <select id="forum-setting-preset" name="preset">
                            <option value="">-- 跟随全局默认设置 --</option>
                            ${settings.preset && !presets.some((p) => p.name === settings.preset)
                                ? `<option value="${this.esc(settings.preset)}" selected>已删除的预设 · ${this.esc(settings.preset)}</option>` : ''}
                            ${presets.map((p) => `
                                <option value="${this.esc(p.name)}" ${p.name === settings.preset ? 'selected' : ''}>${this.esc(p.name)}</option>
                            `).join('')}
                        </select>
                    </div>
                    <div class="input-group">
                        <label for="forum-setting-friend-mode">加好友模式</label>
                        <select id="forum-setting-friend-mode" name="friendMode">
                            <option value="request">真实申请</option>
                            <option value="free" ${settings.friendMode === 'free' ? 'selected' : ''}>自由添加</option>
                        </select>
                    </div>
                    <div class="input-group">
                        <div class="forum-probability-card">
                            <div class="forum-probability-heading">
                                <label for="forum-reply-probability">吧友回复我的概率</label>
                                <span class="forum-probability-value">
                                    <input id="forum-reply-probability" name="replyProbability" type="number" min="0" max="100" step="1" inputmode="numeric" value="${replyProbability}" required><em>%</em>
                                </span>
                            </div>
                            <div class="forum-probability-control">
                                <input id="forum-reply-probability-range" type="range" min="0" max="100" step="1" value="${replyProbability}" aria-label="吧友回复我的概率">
                            </div>
                            <p class="moments-setting-hint">发帖、回主楼或回楼中楼后，各抽取一次是否收到吧友回复。</p>
                        </div>
                    </div>`}
                    ${bar ? `
                        <div class="input-group">
                            <h4 class="forum-settings-section-title">${this.esc(bar.name)}</h4>
                            <button type="button" id="forum-toggle-pause" aria-describedby="forum-pause-hint">${bar.paused ? '恢复动态' : '暂停动态'}</button>
                            <p id="forum-pause-hint" class="moments-setting-hint">暂停时仍可阅读。恢复从恢复时刻起算。</p>
                        </div>
                        <div class="input-group forum-settings-mappings">
                            <h4 class="forum-settings-section-title">联系人公开账号与身份映射</h4>
                            <p class="moments-setting-hint">点击联系人，填入统一昵称和人设，设置本吧参与及互认关系。</p>
                            <div class="forum-contact-list" aria-label="联系人公开账号与身份映射"></div>
                            <p class="moments-setting-hint forum-contact-draft-hint" role="status" hidden>已暂存，回到论坛设置点「确定」即可保存。</p>
                        </div>
                        <!-- ★ 危险操作独立确认，不随表单里的设置一起提交。 -->
                        <div class="modal-danger-zone forum-danger-zone" role="group" aria-label="危险操作">
                            <button type="button" class="danger-btn outline" id="forum-clear-posts">清除所有帖子</button>
                            <button type="button" class="danger-btn" id="forum-delete-bar">删除该贴吧</button>
                        </div>
                    ` : `
                        <details class="input-group forum-contact-summaries forum-settings-fold">
                            <summary class="forum-settings-fold-header">
                                <span class="forum-settings-fold-arrow" aria-hidden="true">▼</span>
                                <span>联系人的统一论坛资料</span>
                            </summary>
                            <div class="forum-settings-fold-content">
                            <div class="forum-contact-list" aria-label="联系人的统一论坛资料"></div>
                            <p class="moments-setting-hint forum-contact-draft-hint" role="status" hidden>已暂存，回到论坛设置点「确定」即可保存。</p>
                            </div>
                        </details>
                    `}
                    <p class="moments-setting-hint forum-settings-error" role="alert" hidden></p>
                </div>
                <div class="modal-buttons fixed-footer">
                    <button type="button" class="cancel-btn" id="forum-settings-cancel">取消</button>
                    <button type="submit" class="save-btn" id="forum-settings-save">确定</button>
                </div>
            </form>
        `;
        // ★ 联系人编辑只修改本次草稿，外层确定才参与同一笔事务；取消不会污染吧数据。
        const contactDrafts = this.configureContacts(dialog, bar);
        if (!bar) {
            App.bindProbabilityPair(dialog.querySelector('#forum-reply-probability-range'), dialog.querySelector('#forum-reply-probability'));
            const upload = dialog.querySelector('#forum-custom-avatar');
            dialog.querySelectorAll('[name=forum-avatar]').forEach((radio) => {
                radio.onchange = () => {
                    this.pendingAvatar = '';
                    upload.textContent = '上传自定义头像';
                };
            });
            upload.onclick = () => this.$('forum-avatar-upload').click();
        }
        dialog.querySelector('#forum-settings-cancel').onclick = () => dialog.close();
        dialog
            .querySelector('#forum-toggle-pause')
            ?.addEventListener('click', () => this.action('pause').then(() => dialog.close()));
        const form = dialog.querySelector('form');
        const showError = (error) => {
            const hint = form.querySelector('[role=alert]');
            hint.hidden = false;
            hint.textContent = error.message;
            hint.scrollIntoView({ block: 'nearest' });
            this.report(error, dialog);
        };
        let saving = false;
        let removing = false;
        if (bar) {
            const dangerButtons = [dialog.querySelector('#forum-clear-posts'), dialog.querySelector('#forum-delete-bar')];
            const runDangerAction = async (action) => {
                if (saving || removing) return;
                removing = true;
                dangerButtons.forEach((button) => { button.disabled = true; });
                try {
                    if (await action() && dialog.open && dialog.querySelector('form') === form) dialog.close();
                } catch (error) {
                    showError(error);
                } finally {
                    removing = false;
                    dangerButtons.forEach((button) => { button.disabled = false; });
                }
            };
            dangerButtons[0].onclick = () => runDangerAction(() => this.clearBarPosts(bar));
            dangerButtons[1].onclick = () => runDangerAction(() => this.deleteBar(bar.id, bar));
        }
        form.onsubmit = async (e) => {
            e.preventDefault();
            if (saving || removing) return;
            saving = true;
            try {
                const data = new FormData(form);
                const changes = {};
                if (!bar) {
                    changes.name = ForumEngine.text(data.get('name'), 40);
                    changes.signature = String(data.get('signature'));
                    changes.preset = String(data.get('preset') || '');
                    changes.friendMode = String(data.get('friendMode'));
                    changes.replyProbability = ForumRules.replyProbability(data.get('replyProbability'));
                }
                const avatar = bar ? null : data.get('forum-avatar');
                const pendingAvatar = bar ? '' : this.pendingAvatar;
                // ★ 联系人的统一公开资料与各吧快照同笔提交，保留原成员 ID、历史楼层和互认关系。
                const bars = await ForumStorage.list();
                const settingsKey = ForumStorage.prefix + 'settings';
                const summaryChanges = new Map(Array.from(contactDrafts).filter(([, draft]) => draft.summaryChanged));
                const profileIds = new Set(Array.from(contactDrafts).filter(([, d]) =>
                    d.summaryChanged || d.applyProfile || (!d.summaryOnly && d.enabled)).map(([id]) => id));
                const { active, next } = await ForumStorage.atomic(
                    [settingsKey, ...bars.map((b) => ForumStorage.key(b.id)), ...(contactDrafts.size ? [CONFIG.STORAGE_KEY] : [])],
                    (values, store) => {
                        // ★ 分吧从事务快照沿用统一身份资料，避免旧弹窗覆盖另一页刚改的头像、昵称或签名。
                        const next = { ...settings, ...values[settingsKey], ...changes };
                        delete next.enabledContacts;
                        if (pendingAvatar) next.customAvatar = pendingAvatar;
                        else if (avatar !== null) {
                            next.avatar = Number(avatar);
                            delete next.customAvatar;
                        }
                        const contacts = values[CONFIG.STORAGE_KEY] || structuredClone(STATE.contacts);
                        if (summaryChanges.size) {
                            for (const [cid, draft] of summaryChanges) {
                                const contact = contacts.find((c) => c.id === cid);
                                if (!contact) throw Error('联系人已移除，请重新打开设置');
                                contact.forumNickname = ForumEngine.text(draft.forumNickname, 40);
                                ForumEngine.text(draft.personaSummary, Infinity);
                                contact.personaSummary = draft.personaSummary;
                            }
                            store.put(contacts, CONFIG.STORAGE_KEY);
                        }
                        const profiles = new Map();
                        for (const id of profileIds) {
                            const contact = contacts.find((c) => c.id === id);
                            if (!contact) throw Error('联系人已移除，请重新打开设置');
                            profiles.set(id, {
                                name: ForumEngine.text(contact.forumNickname, 40),
                                persona: ForumEngine.text(contact.personaSummary, Infinity)
                            });
                        }
                        let current;
                        for (const saved of bars) {
                            const key = ForumStorage.key(saved.id),
                                b = values[key];
                            if (!b) continue;
                            const player = b.members.find((m) => m.id === 'player');
                            const changed =
                                player.name !== next.name ||
                                player.signature !== next.signature ||
                                player.avatar !== next.avatar ||
                                player.cover !== next.cover;
                            const linkedProfiles = Object.values(b.links).some((l) => profiles.has(l.contactId));
                            if (!changed && !linkedProfiles && b.id !== bar?.id) continue;
                            Object.assign(player, {
                                name: next.name,
                                signature: next.signature,
                                avatar: next.avatar,
                                cover: next.cover
                            });
                            if (b.id === bar?.id) {
                                if (b.instance !== bar.instance || b.version !== bar.version)
                                    throw Error('论坛已更新，请重新进入后再设置');
                                const links = new Map();
                                for (const entry of Object.entries(b.links)) {
                                    if (!links.has(entry[1].contactId)) links.set(entry[1].contactId, entry);
                                }
                                for (const [cid, draft] of contactDrafts) {
                                    if (draft.summaryOnly) continue;
                                    const entry = links.get(cid);
                                    const enabled = draft.enabled;
                                    let mid = entry?.[0];
                                    if (!mid && enabled) {
                                        const profile = profiles.get(cid);
                                        if (!profile) throw Error('请先保存统一论坛昵称和人设');
                                        const m = ForumEngine.member(profile, Date.now(), Math.random, 'contact');
                                        m.joinedAt = Date.now();
                                        b.members.push(m);
                                        mid = m.id;
                                    }
                                    if (mid)
                                        b.links[mid] = {
                                            contactId: cid,
                                            enabled,
                                            recognize: draft.recognize,
                                            recognized: draft.recognized,
                                            token: entry?.[1].token || ForumEngine.id()
                                        };
                                }
                                current = b;
                            }
                            // ★ 停用账号也同步统一资料，重新启用时沿用同一昵称和人设。
                            for (const [mid, link] of Object.entries(b.links)) {
                                const profile = profiles.get(link.contactId);
                                if (!profile) continue;
                                const member = b.members.find((m) => m.id === mid);
                                if (!member) throw Error('关联账号不存在，请重新进入后再设置');
                                Object.assign(member, profile);
                            }
                            b.version++;
                            store.put(b, key);
                        }
                        if (bar && !current) throw Error('论坛存档已移除');
                        store.put(next, settingsKey);
                        return { active: current, next };
                    }
                );
                // ★ 事务成功后原位更新内存中的同一联系人对象，不替换列表或回写过期聊天快照。
                for (const [cid, draft] of summaryChanges) {
                    const contact = STATE.contacts.find((c) => c.id === cid);
                    if (contact) {
                        contact.forumNickname = draft.forumNickname;
                        contact.personaSummary = draft.personaSummary;
                    }
                }
                if (active) this.bar = active;
                this.settings = next;
                dialog.close();
                await this.render();
            } catch (err) {
                showError(err);
            } finally {
                saving = false;
            }
        };
        dialog.showModal();
    },
    async configurePost() {
        const dialog = this.$('forum-dialog'), bar = this.bar, post = this.post, route = this.route;
        if (!bar || !post || dialog.open) return;
        // ★ 与夕拾导入导出共用标题和底板样式。原生弹窗保留焦点返回和 Esc 关闭。
        dialog.innerHTML = `
            <section class="forum-post-settings-panel">
                <header class="forum-post-settings-header">
                    <h3 id="forum-post-settings-title">帖子设置</h3>
                    <button type="button" class="forum-post-settings-close" title="关闭" aria-label="关闭帖子设置" autofocus>
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
                    </button>
                </header>
                <div class="forum-post-settings-body">
                    <div class="modal-danger-zone forum-danger-zone forum-post-actions" role="group" aria-label="帖子清理">
                        <button type="button" class="danger-btn outline" data-clear ${!post.expanded || !post.replyCount ? 'disabled' : ''}>清除所有回复</button>
                        <button type="button" class="danger-btn" data-delete>删除该帖子</button>
                    </div>
                    <p class="moments-setting-hint forum-settings-error" role="alert" hidden></p>
                </div>
            </section>`;
        const panel = dialog.querySelector('.forum-post-settings-panel');
        const clear = panel.querySelector('[data-clear]'), remove = panel.querySelector('[data-delete]');
        const close = panel.querySelector('.forum-post-settings-close');
        const hint = panel.querySelector('[role=alert]');
        const change = async (deletePost) => {
            const message = deletePost ? '确定删除该帖子及所有回复？' : '确定清除本帖的所有回复？';
            if (!confirm(message)) return;
            clear.disabled = remove.disabled = close.disabled = true;
            hint.hidden = true;
            try {
                const saved = await ForumStorage.removePostContent(bar, post, deletePost);
                void this.refreshReplyBadge();
                if (dialog.open && panel.isConnected) dialog.close();
                if (route !== this.route) return;
                if (deletePost) await this.back();
                else {
                    const latest = await ForumStorage.get(bar.id, 'post:' + post.id);
                    if (route !== this.route) return;
                    if (!latest) return this.back();
                    this.bar = saved;
                    this.post = latest;
                    this.page = 0;
                    await this.render();
                }
                this.$('forum-notice').textContent = deletePost ? '帖子已删除' : '已清除本帖回复';
            } catch (error) {
                hint.textContent = error.message || String(error);
                hint.hidden = false;
                this.report(error, dialog);
            } finally {
                clear.disabled = !post.expanded || !post.replyCount;
                remove.disabled = close.disabled = false;
            }
        };
        clear.onclick = () => change(false);
        remove.onclick = () => change(true);
        close.onclick = () => dialog.close();
        const dismissBackdrop = (event) => {
            if (event.target === dialog && !close.disabled) dialog.close();
        };
        const dismissEsc = (event) => { if (close.disabled) event.preventDefault(); };
        dialog.setAttribute('aria-labelledby', 'forum-post-settings-title');
        dialog.addEventListener('click', dismissBackdrop);
        dialog.addEventListener('cancel', dismissEsc);
        dialog.addEventListener('close', () => {
            dialog.removeAttribute('aria-labelledby');
            dialog.removeEventListener('click', dismissBackdrop);
            dialog.removeEventListener('cancel', dismissEsc);
        }, { once: true });
        dialog.showModal();
    },
    async uploadAvatar(file) {
        if (!file) return;
        const dialog = this.$('forum-dialog');
        const upload = dialog.querySelector('#forum-custom-avatar');
        if (!dialog.open || !upload) return;
        this.$('forum-avatar-upload').value = '';
        if (!/^image\/(png|jpeg|webp)$/.test(file.type) || file.size > 2 * 1024 * 1024)
            throw Error('请选择不超过 2 MB 的 PNG、JPEG 或 WebP 图片');
        const value = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(reader.error || Error('无法读取头像'));
            reader.readAsDataURL(file);
        });
        // ★ 读图稍晚完成时，若设置已关闭或切换，就不把旧结果带进新表单。
        if (!dialog.open || !upload.isConnected) return;
        this.pendingAvatar = value;
        dialog.querySelectorAll('[name=forum-avatar]').forEach((r) => (r.checked = false));
        upload.textContent = '已选择图片，保存后生效';
    },
    async friend(mid) {
        const bar = this.bar,
            m = bar.members.find((m) => m.id === mid),
            link = bar.links[mid];
        if (link?.recognize && link?.recognized && STATE.contacts.some((c) => c.id === link.contactId)) {
            App.enterChat(link.contactId);
            return;
        }
        if (!confirm(`将 ${m.name} 加为联系人？成功后双方会认识彼此的本吧账号。`)) return;
        const draft =
            this.settings.friendMode === 'free'
                ? { reason: '' }
                : await this.inputForm(
                      '好友申请',
                      [
                          {
                              name: 'reason',
                              label: '申请理由（可留空）',
                              multiline: true,
                              max: 1000,
                              value: this.friendDraft || ''
                          }
                      ],
                      '发送申请'
                  );
        if (!draft) return;
        const reason = draft.reason;
        this.friendDraft = reason;
        await this.run(async () => {
            const lease = await ForumStorage.lease(bar, 'friend:' + mid);
            try {
                if (this.settings.friendMode !== 'free') {
                    const shared = (await ForumStorage.posts(bar.id))
                        .filter((p) => p.expanded && [mid, 'player'].includes(p.author))
                        .sort((a, b) => b.lastAt - a.lastAt)
                        .slice(0, 6);
                    const interactions = [];
                    for (const post of shared) {
                        const rows = await ForumStorage.recent(bar.id, post);
                        const other = post.author === mid ? 'player' : mid;
                        const replies = rows.filter((r) => r.author === other);
                        if (replies.length)
                            interactions.push({
                                title: post.title,
                                replies: replies.slice(-2).map((r) => r.text.slice(0, 180))
                            });
                    }
                    const result = await ForumModel.request(
                        this.settings,
                        '根据公开性格、已有互动和申请理由，建议接受或婉拒好友申请。拒绝不制造敌意。',
                        {
                            member: { name: m.name, persona: m.persona },
                            interactions,
                            reason,
                            player: bar.members.find((x) => x.id === 'player').name
                        },
                        '{"decision":"accept|decline","reply":"可选短回复"}'
                    );
                    if (
                        !result ||
                        !['accept', 'decline'].includes(result.decision) ||
                        typeof result.reply !== 'string' ||
                        result.reply.length > 500
                    )
                        throw Error('好友申请返回格式错误');
                    if (result.decision === 'decline') {
                        this.$('forum-notice').textContent = result.reply || '对方暂时婉拒了申请';
                        return;
                    }
                }
                const contactsKey = CONFIG.STORAGE_KEY;
                // ★ 角色、绑定、全局许可一起写。任何一步失败，都不能留下一个没有论坛身份的重复联系人。
                const updated = await ForumStorage.update(
                    bar,
                    (b, s, v) => {
                        if (v[lease.key]?.owner !== lease.owner) throw Error('申请已过期');
                        const contacts = v[contactsKey] || structuredClone(STATE.contacts),
                            old = b.links[mid];
                        let contact = contacts.find((c) => c.id === old?.contactId);
                        if (!contact) {
                            const projects = b.projects
                                .filter((p) => p.owner === mid)
                                .map((p) => p.topic + '（' + p.stage + '）');
                            const connections = b.relations
                                .filter((r) => r.from === mid && r.description)
                                .slice(-5)
                                .map((r) => r.description);
                            const facts = [
                                m.persona,
                                '在' + b.name + '相识。论坛签名：' + m.signature,
                                m.interests,
                                ...projects,
                                ...connections
                            ];
                            contact = {
                                id: ForumEngine.id(),
                                name: m.name,
                                forumNickname: m.name,
                                personaSummary: m.persona,
                                avatar: this.avatar(m),
                                prompt: facts.filter(Boolean).join('\n'),
                                history: [],
                                presenceLastActiveAt: Date.now(),
                                linkedPresetName: '',
                                linkedSystemPromptPresetName: '',
                                phonePresetName: ''
                            };
                            contacts.push(contact);
                        }
                        b.links[mid] = {
                            contactId: contact.id,
                            enabled: true,
                            recognize: true,
                            recognized: true,
                            token: old?.token || ForumEngine.id()
                        };
                        s.put(contacts, contactsKey);
                    },
                    [contactsKey, lease.key]
                );
                const contacts = await DB.get(contactsKey);
                // 保留现有角色对象引用，避免替换正在私聊或等待后台结果的角色。
                const added = contacts.find((c) => c.id === updated.links[mid].contactId);
                if (added && !STATE.contacts.some((c) => c.id === added.id)) STATE.contacts.push(added);
                UI.renderContacts();
                this.friendDraft = '';
                if (this.requestRoute === this.route) {
                    this.bar = updated;
                    await this.render();
                }
            } finally {
                await ForumStorage.release(lease);
            }
        });
    },
    async exportBar(id) {
        const snapshot = await ForumStorage.snapshot(id),
            meta = snapshot.meta;
        if (!meta) throw Error('存档不存在');
        // ★ 白名单投影：单吧文件永不包含内部联系人ID、凭据、操作锁或私聊批次。
        const links = Object.entries(meta.links).map(([memberId, l]) => ({ memberId, token: l.token }));
        const publicMeta = {
            ...meta,
            links: {},
            members: meta.members.map(({ customAvatar, ...m }) => ({
                ...m,
                kind: m.id === 'player' ? 'player' : 'local'
            }))
        };
        delete publicMeta.instance;
        // ★ 通知和已读位置属于本机，单吧导出只保留公开帖子。
        delete publicMeta.noticeSequence;
        const records = { meta: publicMeta };
        for (const [key, value] of Object.entries(snapshot)) {
            if (key.startsWith('post:') || key.startsWith('reply:')) records[key] = value;
        }
        const file = { format: 'TeleWindyForum', version: 1, exportedAt: Date.now(), links, records };
        // 本机映射单独留在库里，文件只有不透明令牌，绝不按名字猜联系人。
        await DB.set(
            'TW_FORUM_V1:tokens:' + id,
            Object.fromEntries(Object.values(meta.links).map((l) => [l.token, l.contactId])),
            true
        );
        const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' })),
            a = document.createElement('a');
        a.href = url;
        a.download = meta.name + '.forum.json';
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
    validateImport(file) {
        return ForumRules.validateImport(file);
    },
    // ★ 用单独的确认框区分「取消导入」和「冻结导入」，按回车不会意外触发下一次付费补算。
    async chooseRestore(name) {
        const dialog = this.$('forum-dialog');
        dialog.innerHTML = `<form method="dialog">
            <h2>恢复「${this.esc(name)}」</h2>
            <p>新建独立存档，保留原帖时间。导入本身不调用 API。</p>
            <label><input type="radio" name="time" value="freeze" checked> 冻结期间不补算</label>
            <label><input type="radio" name="time" value="resume"> 首次进吧时有限补算一次</label>
            <div class="forum-toolbar"><button type="button">取消</button><button type="submit" value="restore">恢复</button></div>
        </form>`;
        dialog.returnValue = '';
        dialog.querySelector('button').onclick = () => dialog.close();
        return new Promise(resolve => {
            dialog.onclose = () => resolve(dialog.returnValue === 'restore' ? dialog.querySelector('input:checked').value : null);
            dialog.showModal();
        });
    },
    async importFile(file) {
        if (!file) return;
        const parsed = this.validateImport(JSON.parse(await file.text())),
            records = parsed.records,
            oldId = records.meta.id;
        const existing = await ForumStorage.list();
        // ★ 同名导入只新增副本，不覆盖正在使用的存档。
        if (existing.some((item) => item.name === records.meta.name)) {
            const original = records.meta.name.slice(0, 50);
            let n = 1;
            do {
                records.meta.name = original + '（恢复 ' + n++ + '）';
            } while (existing.some((item) => item.name === records.meta.name));
        }
        const mode = await this.chooseRestore(records.meta.name);
        if (!mode) return;
        const tokens = (await DB.get('TW_FORUM_V1:tokens:' + oldId)) || {},
            bar = records.meta;
        bar.id = ForumEngine.id();
        bar.instance = ForumEngine.id();
        bar.version = 1;
        bar.order = Date.now();
        bar.links = {};
        delete bar.noticeSequence;
        // ★ 导入只恢复社区和发言，玩家公共资料继续采用本机论坛的统一设置。
        const player = bar.members.find((member) => member.id === 'player');
        for (const field of ['name', 'signature', 'avatar', 'cover'])
            if (this.settings[field] != null) player[field] = this.settings[field];
        bar.paused = false;
        if (mode === 'freeze') bar.settledAt = Date.now();
        parsed.links.forEach((l) => {
            if (STATE.contacts.some((c) => c.id === tokens[l.token]))
                bar.links[l.memberId] = {
                    contactId: tokens[l.token],
                    token: l.token,
                    enabled: false,
                    recognize: false,
                    recognized: false
                };
        });
        await ForumStorage.atomic([], (v, s) => {
            // ★ 单吧备份只包含原始发言；导入时随正文一起建立本机索引。
            for (const [key, value] of Object.entries(records)) {
                s.put(value, ForumStorage.key(bar.id, key));
                if (key.startsWith('reply:')) ForumStorage.indexReply(bar.id, value, s);
            }
            ForumStorage.markReplyActivityReady(bar.id, s);
        });
        this.$('forum-import').value = '';
        await this.render();
    },
    async clearBarPosts(bar) {
        if (!confirm(`清除「${bar.name}」的所有帖子和回复？\n吧内成员和设置会保留。帖子清除后无法恢复。`)) return false;
        const route = this.route;
        const saved = await ForumStorage.clearPosts(bar);
        void this.refreshReplyBadge();
        if (route === this.route && this.bar?.id === bar.id) {
            this.route++;
            this.bar = saved;
            this.post = null;
            this.profileId = null;
            this.mode = 'bar';
            this.page = 0;
            this.path = this.path?.filter((item) => item.barId !== bar.id) || [];
            await this.render();
            this.$('forum-notice').textContent = '已清除本吧所有帖子';
        }
        return true;
    },
    async deleteBar(id, expectedBar) {
        const route = this.route;
        const bar = expectedBar || await ForumStorage.get(id);
        if (!bar) throw Error('论坛存档已移除');
        const stats = await ForumStorage.usage(bar);
        if (
            !confirm(
                `删除「${bar.name}」的本地存档？\n约 ${StorageSpace.formatBytes(stats.total)}，${stats.posts} 主题、${
                    stats.replies
                } 回复，其中自己的发言 ${stats.own} 条。\n无法恢复，可先取消并导出。已有联系人、私聊和备份保留。`
            )
        )
            return false;
        await ForumStorage.remove(bar);
        void this.refreshReplyBadge();
        if (route === this.route) {
            if (this.bar?.id === id) await this.open();
            else await this.render();
        }
        return true;
    }
};
globalThis.Forum = Forum;
document.addEventListener('DOMContentLoaded', () => Forum.init().catch((e) => console.warn('[兴趣论坛]', e)));
