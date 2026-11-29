// ★ 使用项目实际发布的 KaTeX 包，既检查正常公式，也检查历史上的宏展开攻击。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const katexPath = require.resolve('../vendor/katex/katex.min.js');
const katex = require(katexPath);

test('常见行内 / 块级公式正常渲染，CSS 引用的字体均已随包发布', () => {
    for (const formula of [String.raw`E=mc^2`, String.raw`\frac{1}{2}+\sqrt{x}`,
        String.raw`\begin{pmatrix}a&b\\c&d\end{pmatrix}`, String.raw`\int_0^1 x^2\,dx`]) {
        for (const displayMode of [false, true]) {
            const html = katex.renderToString(formula, { displayMode, throwOnError: false });
            assert.match(html, /class="katex/);
            assert.doesNotMatch(html, /katex-error/);
        }
    }
    const cssPath = path.join(path.dirname(katexPath), 'katex.min.css');
    const css = fs.readFileSync(cssPath, 'utf8');
    const fonts = [...css.matchAll(/url\((?:["']?)(fonts\/[^)'"\s]+)(?:["']?)\)/g)];
    assert.ok(fonts.length > 0);
    for (const [, font] of fonts) assert.ok(fs.existsSync(path.join(path.dirname(cssPath), font)), font);
    const index = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
    assert.ok(index.includes(`katex.min.js?v=${katex.version}`));
    assert.ok(index.includes(`katex.min.css?v=${katex.version}`));
});

// ★ 在独立线程加时间和内存上限：以后误换回漏洞版本时，让测试失败而不拖死测试进程。
for (const attack of ['edef', 'unicode']) {
    test(`KaTeX 限制 ${attack} 宏展开，不让恶意公式阻塞页面`, { timeout: 5000 }, async () => {
        let formula = String.raw`\def\a{a}`;
        if (attack === 'edef') {
            formula += String.raw`\edef\a{\a\a}`.repeat(12) + String.raw`\a`;
        } else {
            formula = String.raw`\def\a{\a⁰}\a`;
        }
        await new Promise((resolve, reject) => {
            const worker = new Worker(`
                const { parentPort, workerData } = require('node:worker_threads');
                const katex = require(workerData.katexPath);
                const html = katex.renderToString(workerData.formula, { maxExpand: 1000, throwOnError: false });
                parentPort.postMessage(html.includes('katex-error'));
            `, { eval: true, workerData: { katexPath, formula }, resourceLimits: { maxOldGenerationSizeMb: 48 } });
            const timer = setTimeout(() => {
                worker.terminate();
                reject(new Error('恶意公式超过 3 秒仍未停止解析'));
            }, 3000);
            worker.once('error', error => { clearTimeout(timer); reject(error); });
            worker.once('message', blocked => {
                clearTimeout(timer);
                worker.terminate();
                if (blocked) resolve();
                else reject(new Error('宏展开绕过了 maxExpand 限制'));
            });
        });
    });
}
