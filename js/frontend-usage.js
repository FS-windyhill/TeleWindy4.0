// =========================================
// FRONTEND USAGE (前台使用时长)
// ★ 只保存每天的累计毫秒数；页面可见且窗口获得焦点时计时，不记录操作轨迹。
// =========================================
const FrontendUsage = {
    key: 'TW_USAGE_V2:duration:', pending: {}, queue: Promise.resolve(), active: null,
    initialized: false, lastFlush: 0,

    date(time) {
        const day = new Date(time);
        return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
    },

    foreground() {
        return document.visibilityState === 'visible' && document.hasFocus();
    },

    sample() {
        if (!this.active) return;
        const wall = Date.now(), mono = performance.now();
        const elapsed = mono - this.active.mono, wallElapsed = wall - this.active.wall;
        // ★ 五秒采样不靠 interval 次数计时；长时间冻结、休眠或系统调时后舍弃不可靠区间。
        if (elapsed > 0 && elapsed <= 30000 && wallElapsed > 0 && Math.abs(wallElapsed - elapsed) < 2000) {
            let start = this.active.wall;
            while (start < wall) {
                const midnight = new Date(start);
                midnight.setHours(24, 0, 0, 0);
                const end = Math.min(wall, midnight.getTime());
                const date = this.date(start);
                this.pending[date] = (this.pending[date] || 0) + elapsed * (end - start) / wallElapsed;
                start = end;
            }
        }
        this.active = { wall, mono };
    },

    sync() {
        this.sample();
        this.active = this.foreground() ? { wall: Date.now(), mono: performance.now() } : null;
    },

    pause() {
        this.sample();
        this.active = null;
        void this.flush();
    },

    // ★ 串行提交且失败归还增量；刷新卡片也进入队列，避免把正在落盘的时间重复显示。
    flush() {
        const task = this.queue.then(async () => {
            const batch = this.pending;
            this.pending = {};
            if (!Object.keys(batch).length) return;
            try {
                await DB.addDurations(Object.fromEntries(Object.entries(batch).map(([date, value]) => [this.key + date, value])));
            } catch (error) {
                Object.entries(batch).forEach(([date, value]) => { this.pending[date] = (this.pending[date] || 0) + value; });
                throw error;
            }
        });
        this.queue = task.catch(error => console.warn('[使用时长] 保存失败，将重试:', error));
        return this.queue;
    },

    read(date) {
        this.sample();
        const task = this.queue.then(async () => {
            const extra = this.pending[date] || 0;
            const saved = await DB.get(this.key + date);
            return (Number.isFinite(saved) && saved >= 0 ? saved : 0) + extra;
        });
        this.queue = task.catch(() => {});
        return task;
    },

    format(milliseconds) {
        const minutes = Math.floor(Math.max(0, milliseconds) / 60000);
        if (!minutes) return milliseconds > 0 ? '不足 1 分钟' : '0 分钟';
        return minutes >= 60 ? `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟` : `${minutes} 分钟`;
    },

    async refreshCard() {
        const element = document.getElementById('usage-duration');
        if (!element || typeof UsageStats === 'undefined' || !UsageStats.visible()) return;
        const date = UsageStats.selected;
        try {
            const duration = await this.read(date);
            // ★ 日期切换或统计页重绘后，不把旧异步结果写入新卡片。
            if (UsageStats.selected === date && document.getElementById('usage-duration') === element) element.textContent = this.format(duration);
        } catch (error) {
            console.warn('[使用时长] 读取失败:', error);
            if (document.getElementById('usage-duration') === element) element.textContent = '暂不可读';
        }
    },

    init() {
        if (this.initialized) return;
        this.initialized = true;
        this.lastFlush = performance.now();
        this.sync();
        window.addEventListener('focus', () => this.sync());
        window.addEventListener('blur', () => this.pause());
        window.addEventListener('pagehide', () => this.pause());
        window.addEventListener('pageshow', () => this.sync());
        document.addEventListener('visibilitychange', () => {
            if (this.foreground()) this.sync();
            else this.pause();
        });
        document.addEventListener('freeze', () => this.pause());
        document.addEventListener('resume', () => this.sync());
        // ★ 前台轻量采样，后台不累加；半分钟或离开页面时保存，统计卡片只更新数值节点。
        setInterval(() => {
            this.sync();
            if (performance.now() - this.lastFlush >= 30000) {
                this.lastFlush = performance.now();
                void this.flush();
            }
            if (this.active) void this.refreshCard();
        }, 5000);
    }
};

document.addEventListener('DOMContentLoaded', () => FrontendUsage.init());
