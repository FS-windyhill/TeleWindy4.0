// =========================================
// 兴趣论坛：纯规则层。时钟和随机源可注入，模型不能决定身份、编号和预算。
// =========================================
const ForumEngine = (() => {
    const levels = [0, 2, 5, 10, 20, 40, 80, 150, 250, 365];
    const behaviors = ForumRules.behaviors;
    const id = () => {
        if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
        // ★ 兼容没有 randomUUID 的旧 WebView，仍使用浏览器的加密随机源。
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        bytes[6] = (bytes[6] & 15) | 64;
        bytes[8] = (bytes[8] & 63) | 128;
        const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
        return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
    };
    const day = (time) => {
        const d = new Date(time);
        return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
    };
    function text(value, max = 12000) {
        if (typeof value !== 'string' || !value.trim() || value.length > max) throw Error('生成内容为空或长度超限');
        return value.trim();
    }
    function normalizeName(value) {
        const name = text(value, 60).replace(/吧+$/u, '').trim();
        if (!name) throw Error('请输入吧名');
        return name + '吧';
    }
    function member(raw, now, random = Math.random, kind = 'local') {
        return {
            id: id(),
            name: text(raw.name, 40),
            signature: String(raw.signature || '').slice(0, 200),
            // ★ 只限制模型批量生成的吧友档案。联系人已确认的公开资料完整保留。
            persona: text(raw.persona, kind === 'contact' ? Infinity : 2500),
            traits: ForumRules.traits(raw),
            interests: String(raw.interests || '').slice(0, 500),
            activity: Math.max(0.1, Math.min(2, Number(raw.activity) || 1)),
            avatar: Math.floor(random() * 20),
            cover: Math.floor(random() * 8) + 1,
            joinedAt: now - Math.floor(random() * 180) * 86400000,
            days: [],
            kind
        };
    }
    // ★ 先过滤授权，再掷骰子。帖子原作者也要通过同一份权限检查。
    function authorized(bar, member) {
        if (!member || member.id === 'player') return false;
        const link = bar.links[member.id];
        return !link || (link.enabled &&
            STATE.contacts.some((c) => c.id === link.contactId));
    }
    function candidates(bar, post, rows = [], count) {
        const members = bar.members.filter((m) => authorized(bar, m));
        return ForumRules.candidates({ ...bar, members }, post, Math.random, Date.now(), rows, count);
    }
    function validateReplies(rows, allowed, existing, limit = 5) {
        if (!Array.isArray(rows)) throw Error('生成格式错误，replies 应为回复数组');
        if (rows.length > limit) throw Error(`回复最多 ${limit} 条，实际返回 ${rows.length} 条`);
        const refs = new Set(existing.map((r) => r.id));
        return rows.map((r, i) => {
            if (!r || !allowed.includes(r.author)) throw Error('非法发言者');
            const parent = r.parent ?? null;
            if (parent !== null && (typeof parent !== 'string' || !parent)) throw Error('楼层引用格式错误');
            if (parent && !refs.has(parent)) throw Error('回复引用不属于当前帖或顺序非法');
            const row = { author: r.author, text: text(r.text), parent, alias: `r${i}` };
            refs.add(row.alias);
            return row;
        });
    }
    function level(days) {
        const count = new Set(days || []).size;
        return levels.filter((n) => n <= count).length;
    }
    function participate(m, at) {
        m.days ||= [];
        const d = day(at);
        if (!m.days.includes(d)) m.days.push(d);
    }
    return {
        levels,
        behaviors,
        id,
        day,
        text,
        normalizeName,
        member,
        candidates,
        authorized,
        validateReplies,
        level,
        participate
    };
})();
if (typeof module !== 'undefined') module.exports = ForumEngine;
