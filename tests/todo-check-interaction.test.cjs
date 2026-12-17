// ★ TO DO 打勾交互回归测试：验证桌面卡片去 <label> 防穿透、TO DO 页原地 0ms 即时打勾 + 微延迟归档防连点顶替、分组折叠记忆与滚动位置保留。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const scriptSource = fs.readFileSync(path.join(__dirname, '../script.js'), 'utf8');
const todoContextSource = fs.readFileSync(path.join(__dirname, '../js/todo-countdown-context.js'), 'utf8');

function extractAppMethod(signature) {
    const start = scriptSource.indexOf(`    ${signature}`);
    assert.ok(start >= 0, `找不到方法：${signature}`);
    const end = scriptSource.indexOf('\n    },', start);
    assert.ok(end > start, `找不到方法结尾：${signature}`);
    return scriptSource.slice(start, end + 7);
}

class FakeElement {
    constructor(tagName = 'div') {
        this.tagName = String(tagName).toUpperCase();
        this.dataset = {};
        this.style = {};
        this.attributes = {};
        this.children = [];
        this.parentElement = null;
        this.scrollTop = 0;
        this._innerHTML = '';
        this._classSet = new Set();
    }

    get className() {
        return Array.from(this._classSet).join(' ');
    }

    set className(val) {
        this._classSet = new Set(String(val || '').split(/\s+/).filter(Boolean));
    }

    get innerHTML() {
        return this._innerHTML;
    }

    set innerHTML(val) {
        this._innerHTML = String(val || '');
        this.children = [];
        if (this._innerHTML.includes('class="todo-date-group-body"')) {
            const titleBtn = new FakeElement('button');
            titleBtn.className = 'todo-date-group-title';
            titleBtn.dataset.action = 'toggle-group';
            const body = new FakeElement('div');
            body.className = 'todo-date-group-body';
            this.appendChild(titleBtn);
            this.appendChild(body);
        } else if (this._innerHTML.includes('class="todo-check-btn"')) {
            const btn = new FakeElement('button');
            btn.className = 'todo-check-btn';
            btn.dataset.action = 'toggle-todo';
            const match = this._innerHTML.match(/aria-pressed="(true|false)"/);
            if (match) btn.setAttribute('aria-pressed', match[1]);
            this.appendChild(btn);
        }
    }

    get classList() {
        const set = this._classSet;
        return {
            add: (...names) => names.forEach(n => set.add(n)),
            remove: (...names) => names.forEach(n => set.delete(n)),
            contains: name => set.has(name),
            toggle: (name, force) => {
                const next = force === undefined ? !set.has(name) : Boolean(force);
                if (next) set.add(name);
                else set.delete(name);
                return next;
            }
        };
    }

    setAttribute(name, val) {
        this.attributes[name] = String(val);
    }

    getAttribute(name) {
        return this.attributes[name] ?? null;
    }

    appendChild(child) {
        if (!child) return child;
        if (child.isFragment) {
            child.children.slice().forEach(c => this.appendChild(c));
            child.children = [];
            return child;
        }
        child.parentElement = this;
        this.children.push(child);
        return child;
    }

    replaceChildren(...nodes) {
        this.children = [];
        this._innerHTML = '';
        nodes.forEach(node => this.appendChild(node));
    }

    closest(selector) {
        let cur = this;
        while (cur) {
            if (selector === '.todo-page' && cur.classList.contains('todo-page')) return cur;
            if (selector === '.todo-item' && cur.classList.contains('todo-item')) return cur;
            if (selector === '.todo-date-group' && cur.classList.contains('todo-date-group')) return cur;
            cur = cur.parentElement;
        }
        return null;
    }

    querySelector(selector) {
        if (selector === '.todo-date-group-body') {
            return this.children.find(c => c.classList.contains('todo-date-group-body')) || null;
        }
        if (selector === '.todo-check-btn') {
            return this.children.find(c => c.classList.contains('todo-check-btn')) || null;
        }
        return null;
    }
}

function createHarness() {
    const timers = new Map();
    let timerSeq = 1;
    let savedSnapshots = [];

    const elements = new Map();
    const todoPage = new FakeElement('main');
    todoPage.className = 'todo-page';
    const todoList = new FakeElement('div');
    todoList.id = 'todo-plan-list';
    todoPage.appendChild(todoList);
    elements.set('todo-plan-list', todoList);
    elements.set('todo-plan-empty', new FakeElement('div'));
    elements.set('desktop-todo-list', new FakeElement('div'));
    elements.set('desktop-todo-count', new FakeElement('span'));

    const document = {
        getElementById: id => elements.get(id) || null,
        createElement: tag => new FakeElement(tag),
        createDocumentFragment: () => ({
            isFragment: true,
            children: [],
            appendChild(child) {
                this.children.push(child);
                return child;
            }
        }),
        querySelector: () => null
    };

    const STATE = {
        settings: {},
        todoPlans: [],
        countdownDays: [],
        todoCollapsedGroups: {},
        todoArchiveTimer: null,
        desktopTodoRefreshTimer: null
    };

    const Storage = {
        async saveTodoPlans() {
            savedSnapshots.push(JSON.parse(JSON.stringify(STATE.todoPlans)));
        }
    };

    const setTimeoutStub = (fn, delay) => {
        const id = timerSeq++;
        timers.set(id, { fn, delay });
        return id;
    };
    const clearTimeoutStub = id => {
        timers.delete(id);
    };
    const flushTimers = () => {
        const pending = Array.from(timers.entries());
        timers.clear();
        pending.forEach(([, entry]) => entry.fn());
    };

    const context = vm.createContext({
        STATE,
        Storage,
        document,
        CSS: { escape: s => String(s) },
        setTimeout: setTimeoutStub,
        clearTimeout: clearTimeoutStub,
        confirm: () => true,
        console,
        Date
    });

    vm.runInContext(todoContextSource, context);
    vm.runInContext('TodoContext.getTodayKey = () => "2026-12-17";', context);

    const methods = [
        'escapeHtml(',
        'clearDesktopTodoRefreshTimer(',
        'scheduleDesktopTodoRefresh(',
        'renderDesktopTodo(',
        'async toggleDesktopTodo(',
        'hasTodoTime(',
        'compareTodoPlans(',
        'queueSaveTodoPlans(',
        'clearTodoArchiveTimer(',
        'scheduleTodoArchiveRender(',
        'isTodoGroupCollapsed(',
        'renderTodoPlans(',
        'appendTodoGroup(',
        'createTodoItemElement(',
        'async handleTodoPlanAction('
    ];

    const appCode = `globalThis.App = {\n    todoSaveQueue: Promise.resolve(),\n${methods.map(extractAppMethod).join('\n')}\n};`;
    const App = vm.runInContext(appCode, context);

    return { App, STATE, elements, todoPage, todoList, timers, flushTimers, savedSnapshots };
}

test('桌面 TODO 卡片不再使用 <label> 包裹整行，仅勾选框触发微延迟完成并同步详情页', async () => {
    const { App, STATE, elements, timers, flushTimers, savedSnapshots } = createHarness();
    STATE.todoPlans = [
        { id: 't1', text: '任务一', dateKey: '2026-12-18', done: false, cancelled: false, createdAt: 100 },
        { id: 't2', text: '任务二', dateKey: '2026-12-18', done: false, cancelled: false, createdAt: 200 },
        { id: 't3', text: '任务三', dateKey: '2026-12-18', done: false, cancelled: false, createdAt: 300 }
    ];

    App.renderDesktopTodo();
    App.renderTodoPlans();

    const desktopList = elements.get('desktop-todo-list');
    assert.equal(desktopList.children.length, 2);
    // ★ 关键断言：行容器必须是 DIV 而非 LABEL，彻底切断点击文字自动激活复选框的原生穿透。
    assert.equal(desktopList.children[0].tagName, 'DIV');
    assert.equal(desktopList.children[1].tagName, 'DIV');

    const firstRow = desktopList.children[0];
    await App.toggleDesktopTodo('t1', true, firstRow);

    assert.equal(STATE.todoPlans[0].done, true);
    assert.equal(elements.get('desktop-todo-count').textContent, '2 项待办');
    assert.equal(firstRow.classList.contains('done'), true);
    // ★ 微延迟期间桌面两行仍稳在原位，不会瞬间把 t2 顶到第一行导致误触；但详情页数据与 DOM 已同步。
    assert.equal(desktopList.children[0].dataset.id, 't1');
    assert.equal(timers.size, 1);
    assert.equal(savedSnapshots.length, 1);

    flushTimers();
    assert.equal(desktopList.children.length, 2);
    assert.equal(desktopList.children[0].dataset.id, 't2');
    assert.equal(desktopList.children[1].dataset.id, 't3');
});

test('TO DO 计划页方案 A：原地 0ms 即时打勾不瞬移，防连点顶替误伤，停手后再归档并保留折叠态与滚动位置', async () => {
    const { App, STATE, todoPage, todoList, timers, flushTimers, savedSnapshots } = createHarness();
    STATE.todoPlans = [
        { id: 'old_done', text: '旧已完成', dateKey: '2026-12-15', done: true, cancelled: false, createdAt: 10 },
        { id: 'm1', text: '明天第一项', dateKey: '2026-12-18', done: false, cancelled: false, createdAt: 100 },
        { id: 'm2', text: '明天第二项', dateKey: '2026-12-18', done: false, cancelled: false, createdAt: 200 },
        { id: 'm3', text: '明天第三项', dateKey: '2026-12-18', done: false, cancelled: false, createdAt: 300 }
    ];

    App.renderTodoPlans();
    todoPage.scrollTop = 268;

    const tomorrowGroup = todoList.children[0];
    const historyGroup = todoList.children[1];
    assert.equal(tomorrowGroup.dataset.groupKey, 'date:2026-12-18');
    assert.equal(historyGroup.dataset.groupKey, 'history');
    assert.equal(historyGroup.classList.contains('collapsed'), true);

    // 用户手动展开“历史已完成”分组
    await App.handleTodoPlanAction('toggle-group', null, historyGroup, null);
    assert.equal(historyGroup.classList.contains('collapsed'), false);
    assert.equal(STATE.todoCollapsedGroups.history, false);

    // 点击勾选 m1：当下 0ms 原地变更为 done，但 DOM 顺序绝不立刻跳到底部！
    const tomorrowBody = tomorrowGroup.querySelector('.todo-date-group-body');
    const m1El = tomorrowBody.children[0];
    assert.equal(m1El.dataset.id, 'm1');

    await App.handleTodoPlanAction('toggle-todo', 'm1', tomorrowGroup, m1El);
    assert.equal(STATE.todoPlans[1].done, true);
    assert.equal(m1El.classList.contains('done'), true);
    assert.equal(m1El.querySelector('.todo-check-btn').getAttribute('aria-pressed'), 'true');
    // ★ 微延迟尚未到期：m1 仍然排在第 0 位，m2 不会突然顶上来吃掉二次点击！
    assert.equal(tomorrowGroup.querySelector('.todo-date-group-body').children[0].dataset.id, 'm1');
    assert.equal(timers.size, 1);

    // 模拟用户在微延迟窗口内顺手再勾选第 2 条 m2（此时 m2 仍在原位第 1 位）
    const m2El = tomorrowBody.children[1];
    await App.handleTodoPlanAction('toggle-todo', 'm2', tomorrowGroup, m2El);
    assert.equal(m2El.classList.contains('done'), true);
    assert.equal(tomorrowGroup.querySelector('.todo-date-group-body').children[0].dataset.id, 'm1');
    assert.equal(tomorrowGroup.querySelector('.todo-date-group-body').children[1].dataset.id, 'm2');

    // 停手后微延迟到期：统一归档重排，m3 排最前，m1/m2 归档到底部，且滚动位置与“历史已完成”展开态完整保留！
    flushTimers();
    const rerenderedTomorrowBody = todoList.children[0].querySelector('.todo-date-group-body');
    assert.deepEqual(
        rerenderedTomorrowBody.children.map(el => el.dataset.id),
        ['m3', 'm1', 'm2']
    );
    assert.equal(todoList.children[1].classList.contains('collapsed'), false);
    assert.equal(todoPage.scrollTop, 268);
    assert.equal(savedSnapshots.length, 2);
});
