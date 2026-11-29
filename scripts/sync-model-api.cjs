// ★ Worker 自动更新只分发 worker.js，因此协议工具从单一源文件内嵌，避免部署新增依赖。
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const workerPath = path.join(root, 'backend/worker.js');
const start = '// ★★★★★ 模型接口工具（自动同步）START ★★★★★';
const end = '// ★★★★★ 模型接口工具（自动同步）END ★★★★★';
const modelSource = fs.readFileSync(path.join(root, 'js/model-api.js'), 'utf8').trim();
// ★ CommonJS 导出只供 Node 测试使用；Worker 是 ES module，内嵌时只保留协议工具本体。
// 源文件导出方式改变时明确报错，避免静默把运行环境专用代码带进部署产物。
const commonJsExport = "if (typeof module !== 'undefined' && module.exports) module.exports = ModelApi;";
if (!modelSource.endsWith(commonJsExport)) throw new Error('模型工具导出格式已变化，请检查 Worker 同步脚本');
const source = modelSource.slice(0, -commonJsExport.length).trimEnd();
const worker = fs.readFileSync(workerPath, 'utf8');
const section = `${start}\n${source}\n${end}`;
const i = worker.indexOf(start), j = worker.indexOf(end);
if ((i < 0) !== (j < 0) || (i >= 0 && j <= i)) throw new Error('Worker 协议工具标记不完整');
fs.writeFileSync(workerPath, i < 0 ? `${worker.trimEnd()}\n\n${section}\n`
    : worker.slice(0, i) + section + worker.slice(j + end.length));
console.log('Worker 模型接口工具已同步');
