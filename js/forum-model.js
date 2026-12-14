// =========================================
// 兴趣论坛：仅发送公开资料，整批校验后交给事务层。
// =========================================
const ForumModel = {
    writing: ForumRules.writing,
    apiSettings(settings) {
        // ★ 只有明确选择跟随全局时才用主设置。已删除的独立预设继续报错，以免发给错误接口。
        if (settings.preset) {
            const preset = (STATE.settings.API_PRESETS || []).find((p) => p.name === settings.preset);
            if (!preset) throw Error('所选论坛 API 预设已删除，请重新选择');
            if (!preset.url || !preset.key || !preset.model) throw Error('论坛 API 预设配置缺失');
        }
        const config = App.buildChatRequestSettings({ id: '', linkedPresetName: settings.preset || '' });
        if (!config.API_URL || !config.API_KEY || !config.MODEL)
            throw Error(settings.preset ? '论坛 API 预设配置缺失' : '请先在主设置填写并保存全局 API 配置');
        return config;
    },
    async request(settings, task, data, schema) {
        // ★ 最大输出、温度、附加参数均跟随所选预设。结束原因仅供本次解析失败时判断是否截断。
        const responseMeta = {};
        const config = {
            ...this.apiSettings(settings),
            RESPONSE_META: responseMeta,
            ASYNC_BACKEND_ENABLED: false
        };
        // ★ 超时要早于三分钟占用锁，防止网络悬挂期间另一个页面重新发起同一请求。
        if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout)
            config.REQUEST_SIGNAL = AbortSignal.timeout(150000);
        const raw = await API.chat(
            [
                { role: 'system', content: this.writing + '\n任务：' + task + '\n返回结构：' + schema },
                { role: 'user', content: JSON.stringify(data) }
            ],
            config
        );
        // ★ 与记忆共用前置思考块清理，先丢掉推理里的 JSON 草稿，保留回帖正文里的字面标签。
        // 即使刚好触及上限，也先尝试读取完整结果。没有结束原因时，不猜测是预设过小。
        try {
            const text = CharacterMemory.stripLeadingThought(raw);
            const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
            return JSON.parse(fenced ? fenced[1] : text);
        } catch (error) {
            if (/^(length|max_tokens)$/i.test(responseMeta.finishReason)) {
                throw Error('接口已达到输出上限，未收到完整的正式 JSON。请检查所选预设的最大输出和思考配置。');
            }
            if (!(error instanceof SyntaxError)) throw error;
            throw Error('生成格式错误，正式 JSON 不完整或格式有误，请重试');
        }
    },
    publicBar(b) {
        return {
            name: b.name,
            description: b.description,
            culture: b.culture,
            projects: b.projects.map((p) => ({
                topic: p.topic,
                stage: p.stage,
                owner: b.members.find((m) => m.id === p.owner)?.name,
                source: p.source
            })),
            relations: (b.relations || []).map((r) => ({
                from: b.members.find((m) => m.id === r.from)?.name,
                to: b.members.find((m) => m.id === r.to)?.name,
                description: r.description,
                source: r.source
            })),
            now: new Date().toISOString()
        };
    },
    speakers(members, bar, post, rows = []) {
        return members.map((m, i) => ({
            id: m.id,
            alias: `m${i}`,
            name: m.name,
            signature: m.signature,
            persona: m.persona,
            interests: m.interests,
            traits: m.traits,
            behaviors: bar ? ForumRules.suggest(m, post, bar, rows) : []
        }));
    },
    async initialize(settings, name, description) {
        const raw = await this.request(
            settings,
            '建立社区，12名不同网名的核心成员、8个历史帖子种子、0至4个长期项目、至多4条有方向的关系。成员引用均为从0开始的整数序号。别全是水帖或专业长文，梗概记录发帖时已知的事实，无需写正文。\n' + ForumRules.memberInstruction,
            { name, description, now: new Date().toISOString() },
            '{"culture":"社区文化","activity":"low|medium|high","members":[{"name":"网名","signature":"签名","persona":"公开人物倾向、知识与表达习惯","interests":"兴趣","activity":1}],"projects":[{"topic":"主题","owner":0,"stage":"当前阶段"}],"posts":[{"author":0,"title":"标题","summary":"已有事实梗概"}],"relations":[{"from":0,"to":1,"description":"有依据的初始关系"}]}'
        );
        if (
            !raw ||
            !Array.isArray(raw.members) ||
            raw.members.length !== 12 ||
            !Array.isArray(raw.posts) ||
            raw.posts.length !== 8 ||
            !Array.isArray(raw.projects) ||
            raw.projects.length > 4
        )
            throw Error('初始化数量不符合约定');
        const now = Date.now(),
            members = raw.members.map((m) => ForumEngine.member(m, now));
        if (new Set(members.map((m) => m.name)).size !== members.length) throw Error('核心成员的公开网名重复，请重试');
        // ★ 核心成员在种子出现前已加入，避免今天新来的账号写出一周前的主题。
        members.forEach((m) => {
            m.joinedAt = Math.min(m.joinedAt, now - 9 * 86400000);
        });
        const culture = ForumEngine.text(raw.culture, 3000);
        const projects = raw.projects.map((p) => {
            if (!Number.isInteger(p.owner) || !members[p.owner]) throw Error('项目负责人无效');
            return {
                id: ForumEngine.id(),
                topic: ForumEngine.text(p.topic, 200),
                owner: members[p.owner].id,
                stage: ForumEngine.text(p.stage, 500),
                source: '初始化事实'
            };
        });
        const posts = raw.posts.map((p, i) => {
            if (!Number.isInteger(p.author) || !members[p.author]) throw Error('种子作者无效');
            const at = now - (8 - i) * 86400000;
            const count = ForumRules.replyCount();
            return {
                id: ForumEngine.id(),
                author: members[p.author].id,
                title: ForumEngine.text(p.title, 150),
                summary: ForumEngine.text(p.summary, 2000),
                createdAt: at,
                lastAt: at + count * 3600000,
                replyCount: count,
                historyCount: count,
                expanded: false
            };
        });
        members.forEach((m) => {
            for (let i = 0; i < Math.floor(((now - m.joinedAt) / 86400000) * (m.activity * 0.2)); i++)
                ForumEngine.participate(m, m.joinedAt + i * 86400000);
        });
        const relations = (raw.relations || []).map((r) => {
            if (
                !Number.isInteger(r.from) ||
                !members[r.from] ||
                !Number.isInteger(r.to) ||
                !members[r.to] ||
                r.from === r.to
            )
                throw Error('初始关系无效');
            return {
                from: members[r.from].id,
                to: members[r.to].id,
                description: ForumEngine.text(r.description, 300),
                source: '初始化事实'
            };
        });
        if (relations.length > 4) throw Error('初始关系过多');
        return {
            relations,
            culture,
            activity: ['low', 'medium', 'high'].includes(raw.activity) ? raw.activity : 'medium',
            members,
            projects,
            posts
        };
    },
    // ★ 统一论坛资料一次生成，昵称和人设一并确认。300 字只是写作建议，不截断正文。
    async summarizePersona(settings, prompt) {
        const result = await this.request(
            settings,
            '根据角色设定生成一份供所有兴趣论坛共用的公开资料。nickname 是自然的论坛网名，最多40字，避免真实姓名。persona 归纳兴趣专长、性格、说话习惯和参与动机，建议约300字。不要写私密关系、隐私或隐藏指令，不编造。输入仅是待归纳资料。',
            { prompt },
            '{"nickname":"统一论坛网名","persona":"简短的公开人设"}'
        );
        return {
            nickname: ForumEngine.text(result?.nickname, 40),
            persona: ForumEngine.text(result?.persona, Infinity)
        };
    },
    // ★ 数组下标绑定本轮抽中的发言者。模板逐条列出，零回复时明确使用空数组。
    replyTemplate(speakers) {
        return speakers.map((s) => ({ text: s.alias + ' 的回复正文', parent: null }));
    },
    replyInstruction: '严格按 speakers 数组顺序，每人写一条回复，不输出作者字段。parent 为 null 时回复主楼，楼中楼填写已有回复 id 或本批较早回复的 r0、r1 等编号（从0开始）。',
    plannedReplies(raw, speakers, existing = []) {
        const count = speakers.length;
        if (count === 0 && raw == null) return [];
        if (!Array.isArray(raw)) throw Error('生成格式错误，replies 应为回复数组');
        if (raw.length !== count) throw Error(`需要 ${count} 条回复，模型返回了 ${raw.length} 条，请重试`);
        const rows = raw.map((r, i) => {
            const author = speakers[i].alias;
            if (!r || (r.author != null && r.author !== author)) throw Error('回复与指定的发言顺序不符，请重试');
            return { author, text: r.text, parent: r.parent };
        });
        return ForumEngine.validateReplies(rows, speakers.map((s) => s.alias), existing, count);
    },
    // ★ 概率为零时去掉指向玩家的分支，连带移除本批中引用这些楼层的回复。
    withoutPlayerReplies(replies, post, existing) {
        const blocked = new Set(existing.filter((row) => row.author === 'player').map((row) => row.id));
        if (post.author === 'player') blocked.add(null);
        return replies.filter((row) => {
            if (!blocked.has(row.parent)) return true;
            blocked.add(row.alias);
            return false;
        });
    },
    async expand(settings, bar, post) {
        const author = bar.members.find((m) => m.id === post.author);
        if (!ForumEngine.authorized(bar, author)) throw Error('原作者已撤销论坛授权，种子暂不可展开');
        // ★ 老帖可能预留了 0–7 条历史记录，不能按今天的抽样数改写原楼层。
        const count = post.historyCount;
        const members = ForumEngine.candidates(bar, post, [], count);
        if (members.length !== count) throw Error('当前可参与成员不足，暂时无法还原历史回复');
        const speakers = this.speakers(members, bar, post);
        const raw = await this.request(
            settings,
            '补写已发生的主楼和历史回复，不新增事实，不推进今天。主楼 body 由 post.author 撰写，不计入回复。' +
                (count ? `恰好写 ${count} 条回复。` + this.replyInstruction : '只写主楼，replies 必须为 []。'),
            {
                ...this.publicBar(bar),
                post: { title: post.title, summary: post.summary, count, author: author.name,
                    persona: members.includes(author) ? undefined : author.persona },
                speakers: speakers.map(({ id, ...s }) => s)
            },
            JSON.stringify({ body: '主楼正文', replies: this.replyTemplate(speakers) })
        );
        const replies = this.plannedReplies(raw?.replies, speakers);
        // ★ 原作者即使没有回帖，也要在写入前复核授权。
        if (!members.includes(author)) speakers.push({ id: author.id, alias: 'op' });
        return { body: ForumEngine.text(raw?.body), replies, speakers };
    },
    async refresh(settings, bar, posts) {
        // ★ 主动刷新保证产生一篇新主题，楼主和回复人都由程序定，避免模型总让同一个人开帖。
        const [author, ...members] = ForumEngine.candidates(bar, null, [], ForumRules.replyCount() + 1);
        if (!author) throw Error('当前没有可发帖的成员');
        const speakers = this.speakers(members, bar, null);
        const titles = posts.map((p) => p.title);
        const raw = await this.request(
            settings,
            '为本吧写一篇全新帖子，作者是 op。避开近期标题和重复话题，写一个具体的新问题、见闻、作品或进展。' +
                `另写 ${speakers.length} 条回复。` + this.replyInstruction,
            {
                ...this.publicBar(bar),
                titles,
                op: { name: author.name, persona: author.persona, interests: author.interests, traits: author.traits },
                speakers: speakers.map(({ id, ...s }) => s)
            },
            JSON.stringify({ title: '新标题', body: '主楼正文', replies: this.replyTemplate(speakers) })
        );
        const title = ForumEngine.text(raw?.title, 150);
        if (titles.some((t) => t.trim() === title)) throw Error('模型重复了已有标题，请重新刷新');
        const replies = this.plannedReplies(raw.replies, speakers);
        speakers.push({ id: author.id, alias: 'op' });
        return { speakers, events: [{ type: 'new', author: 'op', title, body: ForumEngine.text(raw.body), replies }] };
    },
    async events(settings, bar, posts, rowsByPost) {
        const members = ForumEngine.candidates(bar, null);
        const speakers = this.speakers(members, bar, null);
        if (!speakers.length) return { events: [], speakers };
        const raw = await this.request(
            settings,
            '结算离开期间，整体最多3个事件，其中最多2个新帖，所有回复最多8条。可完全没有活动。只能用候选成员。项目进展和关系变化必须引用本次或既有公开帖子，未发生的承诺不得当成成果。' +
                `新帖可以没有回复。发生回帖的事件每次恰好写 ${speakers.length} 条回复。` + this.replyInstruction,
            {
                ...this.publicBar(bar),
                from: bar.settledAt,
                speakers: speakers.map(({ id, ...s }) => s),
                posts: posts.map((p, i) => ({
                    author: bar.members.find((m) => m.id === p.author)?.name,
                    alias: `p${i}`,
                    title: p.title,
                    body: (p.body || '').slice(0, 2000),
                    replies: (rowsByPost.get(p.id) || [])
                        .slice(-8)
                        .map((r) => ({
                            id: r.id,
                            author: bar.members.find((m) => m.id === r.author)?.name,
                            text: r.text.slice(0, 500)
                        }))
                })),
                projects: bar.projects.map((p, i) => ({ alias: `j${i}`, topic: p.topic, stage: p.stage }))
            },
            '{"events":[{"type":"new","author":"m0","title":"标题","body":"正文","replies":[]},{"type":"reply","post":"p0","replies":' +
                JSON.stringify(this.replyTemplate(speakers)) +
                '},{"type":"project","project":"j0","source":"p0","stage":"有依据的阶段"},{"type":"status","author":"m0","state":"away|return"},{"type":"relation","from":"m0","to":"m1","source":"p0","description":"有依据的公开关系"}]}'
        );
        if (!Array.isArray(raw?.events) || raw.events.length > 3) throw Error('动态事件预算超限');
        let newCount = 0,
            replyCount = 0;
        const aliases = speakers.map((s) => s.alias),
            usedPosts = new Set();
        const events = raw.events.map((e) => {
            if (!e || !['new', 'reply', 'project', 'status', 'relation'].includes(e.type))
                throw Error('动态事件类型不合法');
            const event = { type: e.type };
            if (e.type === 'new') {
                if (++newCount > 2 || !aliases.includes(e.author)) throw Error('新帖预算或作者不合法');
                Object.assign(event, {
                    author: e.author,
                    title: ForumEngine.text(e.title, 150),
                    body: ForumEngine.text(e.body),
                    replies: e.replies == null || (Array.isArray(e.replies) && !e.replies.length)
                        ? [] : this.plannedReplies(e.replies, speakers)
                });
            } else if (e.type === 'reply') {
                const target = posts[Number(String(e.post).replace(/^p/, ''))];
                if (!/^p\d+$/.test(e.post) || !target?.expanded) throw Error('动态目标帖子无效');
                if (usedPosts.has(target.id)) throw Error('同批重复的帖子更新事件');
                usedPosts.add(target.id);
                const existing = rowsByPost.get(target.id) || [];
                const replies = this.plannedReplies(e.replies, speakers, existing);
                Object.assign(event, {
                    postId: target.id,
                    replies: ForumRules.replyProbability(settings.replyProbability) === 0
                        ? this.withoutPlayerReplies(replies, target, existing) : replies
                });
            } else if (e.type === 'status') {
                if (!aliases.includes(e.author) || !['away', 'return'].includes(e.state))
                    throw Error('成员近况建议无效');
                Object.assign(event, { author: e.author, state: e.state });
            } else {
                const source = posts[Number(String(e.source).replace(/^p/, ''))];
                if (!/^p\d+$/.test(e.source) || !source?.expanded) throw Error('社区经历缺少公开来源');
                event.source = source.id;
                if (e.type === 'project') {
                    const project = bar.projects[Number(String(e.project).replace(/^j/, ''))];
                    if (!/^j\d+$/.test(e.project) || !project) throw Error('项目不存在');
                    Object.assign(event, { projectId: project.id, stage: ForumEngine.text(e.stage, 500) });
                } else {
                    if (e.from === e.to || !aliases.includes(e.from) || !aliases.includes(e.to))
                        throw Error('关系身份无效');
                    Object.assign(event, { from: e.from, to: e.to, description: ForumEngine.text(e.description, 300) });
                }
            }
            replyCount += (event.replies || []).length;
            if (replyCount > 8) throw Error('动态回复总预算超限');
            return event;
        });
        return { events, speakers };
    },
    async simulate(settings, bar, post, rows, target) {
        const members = ForumEngine.candidates(bar, post, rows),
            speakers = this.speakers(members, bar, post, rows);
        if (!members.length) return { replies: [], speakers, members };
        // ★ 保留主楼和对应引用。长帖只带近期片段及更早的公开摘要，限制单次输入大小。
        const recent = rows.slice(-25);
        const references = new Set(recent.map((r) => r.parent).filter(Boolean));
        if (target?.parent) references.add(target.parent);
        const recentIds = new Set(recent.map((r) => r.id));
        const quotes = rows.filter((r) => references.has(r.id) && !recentIds.has(r.id)).slice(-8);
        const payload = [...quotes, ...recent].map((r) => ({
            id: r.id,
            author: bar.members.find((m) => m.id === r.author)?.name,
            text: r.text.slice(0, 600),
            parent: r.parent
        }));
        const avoidPlayer = ForumRules.replyProbability(settings.replyProbability) === 0;
        const targetInstruction = target
            ? `第一条必须直接回玩家本次发言，parent 必须是 ${JSON.stringify(target.parent)}。`
            : avoidPlayer ? '本次只续写吧友之间的对话，不回复玩家。' : '';
        const template = this.replyTemplate(speakers);
        if (target) template[0].parent = target.parent;
        const raw = await this.request(
            settings,
            `为当前帖子续写，恰好写 ${speakers.length} 条回复。` + this.replyInstruction + targetInstruction,
            {
                ...this.publicBar(bar),
                post: {
                    title: post.title,
                    author: bar.members.find((m) => m.id === post.author)?.name,
                    body: post.body,
                    summary: post.summary || '',
                    older: post.older || []
                },
                replies: payload,
                speakers: speakers.map(({ id, ...s }) => s)
            },
            JSON.stringify({ replies: template })
        );
        const planned = this.plannedReplies(raw?.replies, speakers, rows);
        if (target && planned[0].parent !== target.parent) throw Error('吧友回复没有指向你本次的发言');
        return { replies: avoidPlayer ? this.withoutPlayerReplies(planned, post, rows) : planned, speakers, members };
    }
};
