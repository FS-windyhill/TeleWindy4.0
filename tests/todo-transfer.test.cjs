// ★ TO DO 导入导出回归测试：验证双层叠层弹窗、日期倒序与默认未勾选、全选/多选导出、合并去重导入及写盘回滚保护。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function harness() {
    let now = 1766000000000;
    let serial = 0;
    let failWrite = false;
    const elements = new Map();
    const toasts = [];
    const alerts = [];
    const downloads = [];
    const blobs = new Map();
    const dbStore = new Map();
    let renderTodoCount = 0;
    let renderDesktopTodoCount = 0;

    class Element {
        constructor(tagName = 'div') {
            this.tagName = tagName.toUpperCase();
            this.children = [];
            this.events = {};
            this.dataset = {};
            this.value = '';
            this.textContent = '';
            this.className = '';
            this.type = '';
            this.checked = false;
            this.disabled = false;
            this.style = {};
            const classes = new Set(['hidden']);
            this.classList = {
                add: (...vals) => vals.forEach(v => classes.add(v)),
                remove: (...vals) => vals.forEach(v => classes.delete(v)),
                contains: v => classes.has(v)
            };
        }
        append(...items) {
            items.forEach(item => {
                if (item && typeof item === 'object') item.parentElement = this;
                this.children.push(item);
            });
        }
        appendChild(item) { this.append(item); return item; }
        replaceChildren(...items) {
            this.children = [];
            if (items.length) this.append(...items);
        }
        remove() { this.removed = true; }
        click() {
            if (this.tagName === 'A' && this.download) {
                downloads.push({ name: this.download, blob: blobs.get(this.href) });
            }
            if (this.events.click) this.events.click({ target: this, preventDefault() {}, stopPropagation() {} });
        }
        addEventListener(type, cb) { this.events[type] = cb; }
        focus() { document.activeElement = this; }
        matches(selector) {
            if (selector === 'input[type="checkbox"][data-date-key]') {
                return this.tagName === 'INPUT' && this.type === 'checkbox' && Boolean(this.dataset.dateKey);
            }
            return false;
        }
        querySelectorAll(selector) {
            const found = [];
            const walk = node => {
                node.children.forEach(child => {
                    if (selector === 'input[type="checkbox"][data-date-key]' && child.matches?.(selector)) {
                        found.push(child);
                    } else if (selector === 'button:not(:disabled), input[type="checkbox"]:not(:disabled)') {
                        const isBtn = child.tagName === 'BUTTON' && !child.disabled;
                        const isCheck = child.tagName === 'INPUT' && child.type === 'checkbox' && !child.disabled;
                        if (isBtn || isCheck) found.push(child);
                    }
                    if (child.children?.length) walk(child);
                });
            };
            walk(this);
            return found;
        }
    }

    const get = id => {
        if (!elements.has(id)) {
            const tag = id.includes('input') || id.includes('file') ? 'input'
                : (id.includes('open') || id.includes('close') || id.includes('cancel') || id.includes('confirm') || id.includes('import-json') ? 'button' : 'div');
            const el = new Element(tag);
            el.id = id;
            if (id === 'todo-export-select-all-input') el.type = 'checkbox';
            elements.set(id, el);
        }
        return elements.get(id);
    };

    const document = {
        body: new Element('body'),
        activeElement: null,
        getElementById: get,
        createElement: tag => new Element(tag),
        addEventListener() {}
    };

    // 构建两个弹窗的最小层级以便测试键盘焦点环
    get('modal-todo-transfer').append(
        get('todo-transfer-close'),
        get('todo-export-open-dates'),
        get('todo-import-json')
    );
    get('modal-todo-export-dates').append(
        get('todo-export-dates-close'),
        get('todo-export-select-all-input'),
        get('todo-export-date-list'),
        get('todo-export-dates-cancel'),
        get('todo-export-dates-confirm')
    );

    const context = vm.createContext({
        document,
        console: { warn() {}, log() {}, error() {} },
        Date: class extends Date {
            constructor(...args) {
                super(...(args.length ? args : [now]));
            }
            static now() { return now; }
        },
        setTimeout,
        clearTimeout,
        Blob,
        URL: {
            createObjectURL: blob => {
                const url = `blob:todo-${blobs.size}`;
                blobs.set(url, blob);
                return url;
            },
            revokeObjectURL: url => blobs.delete(url)
        },
        STATE: { todoPlans: [], settings: {} },
        Toast: { show: (text, options) => toasts.push({ text, options }) },
        App: {
            generateTodoPlanId: (prefix = 'todo') => `${prefix}_${++serial}`,
            renderTodoPlans: () => { renderTodoCount += 1; },
            renderDesktopTodo: () => { renderDesktopTodoCount += 1; }
        },
        alert: text => alerts.push(text)
    });

    vm.runInContext(fs.readFileSync('js/config.js', 'utf8') + '\nglobalThis.CONFIG = CONFIG;', context);
    vm.runInContext(fs.readFileSync('js/todo-countdown-context.js', 'utf8') + '\nglobalThis.TodoContext = TodoContext;', context);
    vm.runInContext(fs.readFileSync('js/storage.js', 'utf8') + '\nglobalThis.Storage = Storage; globalThis.DB = DB;', context);
    context.DB.set = async (key, value) => {
        if (failWrite) throw new Error('模拟 IndexedDB 写入失败');
        dbStore.set(key, structuredClone(value));
    };
    vm.runInContext(fs.readFileSync('js/todo-transfer.js', 'utf8') + '\nglobalThis.TodoTransfer = TodoTransfer;', context);
    context.TodoTransfer.init();

    return {
        ...context,
        get,
        toasts,
        alerts,
        downloads,
        dbStore,
        stats: () => ({ renderTodoCount, renderDesktopTodoCount }),
        setFailWrite: flag => { failWrite = flag; }
    };
}

test('双层弹窗交互：日期按从新到旧排序、默认全不选且挂载 .checkbox-item，支持多选与全选导出', async () => {
    const h = harness();
    h.STATE.todoPlans = [
        { id: 't1', text: '旧计划已完成', dateKey: '2026-12-10', done: true, cancelled: false, createdAt: 100 },
        { id: 't2', text: '中间日早间事项', dateKey: '2026-12-15', startTime: '09:00', endTime: '10:30', done: false, cancelled: false, createdAt: 200 },
        { id: 't3', text: '中间日已取消事项', dateKey: '2026-12-15', done: false, cancelled: true, createdAt: 210, updatedAt: 300 },
        { id: 't4', text: '最新日事项', dateKey: '2026-12-22', done: false, cancelled: false, createdAt: 400 }
    ];

    // 1. 打开第一层主弹窗
    h.get('todo-transfer-open').events.click();
    assert.equal(h.get('modal-todo-transfer').classList.contains('hidden'), false);
    assert.equal(h.get('modal-todo-export-dates').classList.contains('hidden'), true);
    assert.match(h.get('todo-transfer-status').textContent, /3 天、4 条计划/);

    // 2. 点击“导出成 JSON”叠出第二层弹框（第一层保持开启）
    h.get('todo-export-open-dates').events.click();
    assert.equal(h.get('modal-todo-transfer').classList.contains('hidden'), false);
    assert.equal(h.get('modal-todo-export-dates').classList.contains('hidden'), false);

    const rows = h.get('todo-export-date-list').children;
    assert.equal(rows.length, 3);
    // 验证每行直接挂载全局 .checkbox-item 类
    rows.forEach(row => assert.match(row.className, /\bcheckbox-item\b/));

    const boxes = h.TodoTransfer.getDateCheckboxes();
    // 验证排序：从新到旧
    assert.deepEqual([...boxes.map(b => b.dataset.dateKey)], ['2026-12-22', '2026-12-15', '2026-12-10']);
    // 验证默认全部不勾选，且导出按钮禁用
    assert.equal(h.get('todo-export-select-all-input').checked, false);
    assert.ok(boxes.every(b => b.checked === false));
    assert.equal(h.get('todo-export-dates-confirm').disabled, true);

    // 3. 单选 2026-12-15 导出（包含时段、已取消、updatedAt 等完整信息）
    boxes[1].checked = true;
    h.get('todo-export-date-list').events.change({ target: boxes[1] });
    assert.equal(h.get('todo-export-select-all-input').checked, false);
    assert.equal(h.get('todo-export-dates-confirm').disabled, false);
    assert.match(h.get('todo-export-selection-status').textContent, /已选 1 \/ 3 天，共 2 条计划/);

    h.get('todo-export-dates-confirm').events.click();
    assert.equal(h.downloads.length, 1);
    assert.equal(h.downloads[0].name, 'TODO计划_2026-12-15.json');
    // 导出后关闭第二层叠层弹框，第一层仍保持打开便于继续操作或关闭
    assert.equal(h.get('modal-todo-export-dates').classList.contains('hidden'), true);
    assert.equal(h.get('modal-todo-transfer').classList.contains('hidden'), false);

    const singleExport = JSON.parse(await h.downloads[0].blob.text());
    assert.equal(singleExport.format, 'telewindy-todo-plans');
    assert.equal(singleExport.version, 1);
    assert.deepEqual(singleExport.selectedDates, ['2026-12-15']);
    assert.equal(singleExport.records.length, 2);
    assert.equal(singleExport.records[0].startTime, '09:00');
    assert.equal(singleExport.records[0].endTime, '10:30');
    assert.equal(singleExport.records[1].cancelled, true);
    assert.equal(singleExport.records[1].updatedAt, 300);

    // 4. 再次打开第二层，验证重置为全部未勾选，测试“全选所有日期”
    h.get('todo-export-open-dates').events.click();
    const nextBoxes = h.TodoTransfer.getDateCheckboxes();
    assert.ok(nextBoxes.every(b => b.checked === false));

    const selectAll = h.get('todo-export-select-all-input');
    selectAll.checked = true;
    selectAll.events.change();
    assert.ok(nextBoxes.every(b => b.checked === true));
    assert.match(h.get('todo-export-selection-status').textContent, /已选 3 \/ 3 天，共 4 条计划/);

    // 取消其中一天，全选自动取消勾选
    nextBoxes[2].checked = false;
    h.get('todo-export-date-list').events.change({ target: nextBoxes[2] });
    assert.equal(selectAll.checked, false);

    // 重新勾回最后一天，全选自动恢复勾选并导出全部
    nextBoxes[2].checked = true;
    h.get('todo-export-date-list').events.change({ target: nextBoxes[2] });
    assert.equal(selectAll.checked, true);

    h.get('todo-export-dates-confirm').events.click();
    assert.equal(h.downloads.length, 2);
    const fullExport = JSON.parse(await h.downloads[1].blob.text());
    assert.equal(fullExport.records.length, 4);
    assert.deepEqual(fullExport.selectedDates, ['2026-12-22', '2026-12-15', '2026-12-10']);
});

test('方案 A 合并追加 + 去重导入：保留其他日期、跳过同日重复、处理跨日撞 ID 与坏记录，写盘失败自动回滚', async () => {
    const h = harness();
    h.STATE.todoPlans = [
        { id: 'keep_other_day', text: '原本另一天的计划', dateKey: '2026-12-16', done: false, cancelled: false, createdAt: 100 },
        { id: 'same_id_17', text: '买咖啡', dateKey: '2026-12-17', startTime: '08:30', endTime: '09:00', done: false, cancelled: false, createdAt: 110 }
    ];

    const payload = {
        format: 'telewindy-todo-plans',
        version: 1,
        records: [
            // 1. 同日同 ID -> 跳过
            { id: 'same_id_17', text: '买咖啡（改名但同ID）', dateKey: '2026-12-17', done: true, cancelled: false, createdAt: 110 },
            // 2. 不同 ID 但同“日期 + 内容 + 时段” -> 跳过
            { id: 'new_id_dup', text: '  买咖啡 ', dateKey: '2026-12-17', startTime: '08:30', endTime: '09:00', done: false, cancelled: false, createdAt: 120 },
            // 3. 同日同内容但不同时段 -> 允许并存！
            { id: 'afternoon_coffee', text: '买咖啡', dateKey: '2026-12-17', startTime: '15:00', endTime: '15:30', done: false, cancelled: false, createdAt: 130 },
            // 4. 与本地 12-16 的记录撞了 ID 但在 12-18 -> 允许导入且自动分配新唯一 ID
            { id: 'keep_other_day', text: '跨天复用ID的新事项', dateKey: '2026-12-18', done: false, cancelled: false, createdAt: 140 },
            // 5. 无效记录（不存在的日历日期 2026-02-30） -> 跳过并记入报告
            { id: 'bad_date', text: '非法日期', dateKey: '2026-02-30', done: false, cancelled: false },
            // 6. 无效记录（结束时间早于开始时间） -> 跳过并记入报告
            { id: 'bad_time', text: '非法时段', dateKey: '2026-12-18', startTime: '18:00', endTime: '09:00' }
        ]
    };

    const makeFile = obj => ({ text: async () => JSON.stringify(obj) });
    const ok = await h.TodoTransfer.importFile(makeFile(payload));
    assert.equal(ok, true);

    // 原有 2 条 + 新增 2 条 = 4 条，本地 12-16 计划完好保留
    assert.equal(h.STATE.todoPlans.length, 4);
    assert.equal(h.dbStore.get(h.CONFIG.TODO_PLANS_KEY).length, 4);
    assert.deepEqual(h.stats(), { renderTodoCount: 1, renderDesktopTodoCount: 1 });

    // 验证全局 ID 唯一性
    const ids = h.STATE.todoPlans.map(item => item.id);
    assert.equal(new Set(ids).size, 4);
    assert.equal(h.STATE.todoPlans[3].dateKey, '2026-12-18');
    assert.notEqual(h.STATE.todoPlans[3].id, 'keep_other_day');

    // 验证导入报告明确展示新增、重复跳过与坏记录明细
    const report = h.get('todo-import-report').textContent;
    assert.match(report, /本次新增 2 条计划/);
    assert.match(report, /跳过重复 2 条/);
    assert.match(report, /跳过无效记录 2 条/);
    assert.match(report, /第 5 条/);
    assert.match(report, /第 6 条/);

    // 验证写盘失败时不污染内存 STATE.todoPlans
    h.setFailWrite(true);
    const snapshotBeforeFail = JSON.stringify(h.STATE.todoPlans);
    const failResult = await h.TodoTransfer.importFile(makeFile([
        { text: '写库失败测试项', dateKey: '2026-12-25' }
    ]));
    assert.equal(failResult, false);
    assert.equal(JSON.stringify(h.STATE.todoPlans), snapshotBeforeFail);
});
