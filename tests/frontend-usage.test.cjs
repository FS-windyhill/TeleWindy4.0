// ★ 前台时长回归：真实采样/队列代码，覆盖多页切换、跨日、休眠和写入失败重试。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function harness(shared = new Map(), start = new Date(2026, 11, 9, 12).getTime()) {
    let wall = start, mono = 0, focused = true, fail = false, interval;
    const events = {}, windowEvents = {}, writes = [];
    const document = { visibilityState: 'visible', hasFocus: () => focused,
        addEventListener: (name, callback) => { events[name] = callback; }, getElementById: () => null };
    const context = vm.createContext({ document,
        window: { addEventListener: (name, callback) => { windowEvents[name] = callback; } },
        Date: class extends Date { constructor(...args) { super(...(args.length ? args : [wall])); } static now() { return wall; } },
        performance: { now: () => mono }, setInterval: callback => { interval = callback; },
        console: { warn() {} }, DB: { get: async key => shared.get(key), addDurations: async deltas => {
            if (fail) throw Error('模拟事务失败');
            writes.push({ ...deltas });
            Object.entries(deltas).forEach(([key, value]) => shared.set(key, (shared.get(key) || 0) + value));
        } } });
    vm.runInContext(fs.readFileSync('js/frontend-usage.js', 'utf8') + '\nglobalThis.tracker = FrontendUsage;', context);
    return { tracker: context.tracker, context, shared, writes, document,
        advance(ms, monotonic = ms) { wall += ms; mono += monotonic; },
        focus(value) { focused = value; windowEvents[value ? 'focus' : 'blur'](); },
        visibility(value) { document.visibilityState = value; events.visibilitychange(); },
        emit(name) { (windowEvents[name] || events[name])(); },
        fail(value) { fail = value; }, tick() { interval(); } };
}

test('两个标签交替获得焦点只累计各自前台区间，后台停留不计时', async () => {
    const shared = new Map(), a = harness(shared), b = harness(shared);
    a.tracker.init(); b.tracker.init(); b.focus(false);
    a.advance(10000); b.advance(10000);
    a.focus(false); b.focus(true);
    await a.tracker.queue;
    a.advance(20000); b.advance(20000);
    b.visibility('hidden');
    await b.tracker.queue;
    assert.equal(await a.tracker.read('2026-12-09'), 30000);
    a.advance(60000); b.advance(60000);
    assert.equal(await b.tracker.read('2026-12-09'), 30000);
    assert.equal(shared.size, 1);
});

test('跨午夜按本地日期拆分，刷新后读取已存累计量', async () => {
    const h = harness(new Map(), new Date(2026, 11, 9, 23, 59, 55).getTime());
    h.tracker.init(); h.advance(10000); h.focus(false);
    await h.tracker.queue;
    assert.equal(await h.tracker.read('2026-12-09'), 5000);
    assert.equal(await h.tracker.read('2026-12-10'), 5000);
    const reloaded = harness(h.shared);
    assert.equal(await reloaded.tracker.read('2026-12-09'), 5000);
});

test('休眠、长冻结和系统时间跳变不补算，恢复后的正常阅读时间仍记录', async () => {
    const h = harness(); h.tracker.init();
    h.advance(5000); h.tick();
    h.advance(3600000, 0); h.tick();
    h.advance(3600000); h.tick();
    h.advance(-3600000, 5000); h.tick();
    h.advance(5000); h.focus(false);
    await h.tracker.queue;
    assert.equal(await h.tracker.read('2026-12-09'), 10000);
});

test('写入失败保留增量供重试，连发保存不重复累计，pagehide 后不再计时', async () => {
    const h = harness(); h.tracker.init();
    h.advance(15000); h.fail(true); h.emit('pagehide');
    await h.tracker.queue;
    assert.equal(h.shared.size, 0);
    assert.equal(await h.tracker.read('2026-12-09'), 15000);
    h.fail(false);
    await Promise.all([h.tracker.flush(), h.tracker.flush()]);
    assert.equal(await h.tracker.read('2026-12-09'), 15000);
    assert.equal(h.writes.length, 1);
    h.advance(60000);
    assert.equal(await h.tracker.read('2026-12-09'), 15000);
    h.emit('pageshow'); h.advance(5000); h.focus(false);
    await h.tracker.queue;
    assert.equal(await h.tracker.read('2026-12-09'), 20000);
});

test('五秒只采样且三十秒落盘，格式区分未使用、不足一分钟及小时', async () => {
    const h = harness(); h.tracker.init(); h.tracker.init();
    for (let i = 0; i < 5; i++) { h.advance(5000); h.tick(); }
    assert.equal(h.writes.length, 0);
    h.advance(5000); h.tick(); await h.tracker.queue;
    assert.equal(h.writes.length, 1);
    assert.equal(await h.tracker.read('2026-12-09'), 30000);
    assert.equal(h.tracker.format(0), '0 分钟');
    assert.equal(h.tracker.format(1000), '不足 1 分钟');
    assert.equal(h.tracker.format(60000), '1 分钟');
    assert.equal(h.tracker.format(5160000), '1 小时 26 分钟');
});

test('卡片刷新只改数值，日期切换后旧读取结果不会覆盖新卡片', async () => {
    const h = harness(), element = { textContent: '' };
    h.context.UsageStats = { selected: '2026-12-09', visible: () => true };
    h.document.getElementById = () => element;
    h.shared.set(h.tracker.key + '2026-12-09', 5160000);
    await h.tracker.refreshCard();
    assert.equal(element.textContent, '1 小时 26 分钟');
    let release;
    h.tracker.read = () => new Promise(resolve => { release = resolve; });
    const pending = h.tracker.refreshCard();
    h.context.UsageStats.selected = '2026-12-10';
    release(0); await pending;
    assert.equal(element.textContent, '1 小时 26 分钟');
});

test('每日增量在同一读写事务中累加，等待提交且事务失败会拒绝', async () => {
    const context = vm.createContext({ console });
    vm.runInContext(fs.readFileSync('js/storage.js', 'utf8') + '\nglobalThis.DB = DB;', context);
    let tx, transactions = 0, closed = 0;
    const reads = [], writes = [];
    context.DB.open = async () => ({ close() { closed++; }, transaction(name, mode) {
        transactions++;
        assert.equal(mode, 'readwrite');
        assert.equal(name, context.DB.storeName);
        tx = { objectStore: () => ({
            get: key => { const req = {}; reads.push({ key, req }); return req; },
            put: (value, key) => { writes.push({ key, value }); }
        }) };
        return tx;
    } });
    let complete = false;
    const task = context.DB.addDurations({ day1: 500, day2: 100 }).then(() => { complete = true; });
    await new Promise(setImmediate);
    assert.equal(transactions, 1);
    reads[0].req.result = 1000; reads[0].req.onsuccess();
    reads[1].req.result = undefined; reads[1].req.onsuccess();
    assert.deepEqual(writes, [{ key: 'day1', value: 1500 }, { key: 'day2', value: 100 }]);
    await Promise.resolve();
    assert.equal(complete, false);
    tx.oncomplete(); await task;
    const failed = context.DB.addDurations({ day1: 50 });
    await new Promise(setImmediate);
    tx.error = Error('模拟事务回滚'); tx.onabort();
    await assert.rejects(failed, /模拟事务回滚/);
    assert.equal(closed, 2);
});
