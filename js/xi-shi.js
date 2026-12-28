// =========================================
// XI SHI (探索夕拾)
// ★ 保存整组或选中气泡的独立快照；不引用聊天正文、不注入上下文，也不提供 Agent 操作入口。
// =========================================
const XiShi = {
    contactId: null,
    pending: Promise.resolve(),
    importing: false,

    records(contactId = this.contactId) {
        return (STATE.xiShiRecords || []).filter(record => record.contactId === contactId);
    },

    // ★ 所有写入串行处理，先落盘再替换内存；连点和保存失败都不能造成重复收藏或假成功。
    enqueue(task) {
        this.pending = this.pending.then(task).catch(error => {
            console.warn('[夕拾] 保存失败:', error);
            // 版本世代锁拦截时底层已弹出同步提示，此处不重复叠加报错 Toast。
            if (error?.code !== 'STALE_TAB_CONFLICT') {
                Toast.show('夕拾保存失败，请重试', { icon: 'triangle-exclamation-point' });
            }
            return false;
        });
        return this.pending;
    },

    collect(contact, message, source = 'history') {
        return this.collectMany(contact, [{ message }], source);
    },

    // ★ 同次多选按原消息合并；正文只存一份，气泡 key 列表仅用于完全相同选择的去重。
    prepareSnapshots(contact, targets, source) {
        let needsSave = false, omittedImage = false;
        const parts = targets.flatMap(({ message, key }) => {
            if (!contact?.[source]?.includes(message)) return [];
            if (!message.messageId) { message.messageId = ChatBubbles.newKey(); needsSave = true; }
            let text = String(message.content || ''), imageDescription = String(message.image_description || '').trim();
            let bubbleType = '', bubbleOrder = -1;
            if (key) {
                ChatBubbles.ensure(message);
                needsSave = true; // ★ 单气泡 key 必须先落盘，刷新后才能继续准确去重。
                const index = ChatBubbles.indexOf(message, key);
                if (index === null) return [];
                const parsed = ChatBubbles.parse(message);
                bubbleType = index === 'thought' ? 'thought' : ChatBubbles.imageAt(message, index) ? 'image' : 'text';
                bubbleOrder = index === 'thought' ? -1 : index;
                text = bubbleType === 'thought' ? parsed.thought : bubbleType === 'text' ? parsed.parts[index] : '';
                imageDescription = bubbleType === 'image' ? ChatBubbles.imageAt(message, index).description : '';
            }
            // ★ 只快照文字和识图描述，原图与过期状态不进入夕拾；排队期间改写原消息也不改变收藏。
            const snapshot = {
                id: ChatBubbles.newKey(), contactId: contact.id, source,
                sourceMessageId: String(message.messageId), role: message.role,
                sourceBubbleKey: key || '', bubbleType, bubbleOrder,
                sourceOrder: contact[source].indexOf(message),
                text, imageDescription,
                messageTime: message.timestamp || message.eventAt || message.recordedAt || '',
                messageTimeMs: this.parseTime(message.eventAt) || this.parseTime(message.timestamp) || this.parseTime(message.recordedAt),
                collectedAt: Date.now(), starredAt: 0
            };
            const content = this.content(snapshot);
            if (![content.text, content.thought, content.imageDescription].some(value => value?.trim())) {
                omittedImage = omittedImage || ChatBubbles.hasImage(message);
                return [];
            }
            return [snapshot];
        });
        const groups = new Map(), snapshots = [];
        parts.forEach(part => {
            if (!part.sourceBubbleKey) { snapshots.push(part); return; }
            const list = groups.get(part.sourceMessageId) || [];
            if (!list.some(item => item.sourceBubbleKey === part.sourceBubbleKey)) list.push(part);
            groups.set(part.sourceMessageId, list);
        });
        groups.forEach(list => {
            list.sort((a, b) => a.bubbleOrder - b.bubbleOrder);
            const first = list[0];
            snapshots.push({ ...first,
                sourceBubbleKey: list.length === 1 ? first.sourceBubbleKey : '',
                sourceBubbleKeys: list.map(part => part.sourceBubbleKey).sort(),
                bubbleType: list.length === 1 ? first.bubbleType : '',
                text: list.filter(part => part.bubbleType === 'text').map(part => part.text).join('\n\n'),
                thought: list.filter(part => part.bubbleType === 'thought').map(part => part.text).join('\n\n'),
                imageDescription: list.filter(part => part.bubbleType === 'image').map(part => part.imageDescription).join('\n\n')
            });
        });
        return { snapshots, needsSave, omittedImage };
    },

    // ★ 兼容旧单气泡收藏；整组、部分选择分别去重，重叠选择不会改写旧快照。
    selectionKey(record) {
        const keys = record.sourceBubbleKeys || (record.sourceBubbleKey ? [record.sourceBubbleKey] : []);
        return JSON.stringify([...new Set(keys)].sort());
    },

    hasSnapshot(records, snapshot) {
        return records.some(record => record.contactId === snapshot.contactId && record.source === snapshot.source
            && record.sourceMessageId === snapshot.sourceMessageId && this.selectionKey(record) === this.selectionKey(snapshot));
    },

    hasCollectedTargets(contact, targets, source) {
        const { snapshots } = this.prepareSnapshots(contact, targets, source);
        return snapshots.length > 0 && snapshots.every(snapshot => this.hasSnapshot(this.records(contact.id), snapshot));
    },

    collectMany(contact, targets, source = 'history') {
        const { snapshots, needsSave, omittedImage } = this.prepareSnapshots(contact, targets, source);
        if (!snapshots.length) {
            if (omittedImage) Toast.show('没有可收藏的文字或图片描述', { icon: 'warning' });
            return Promise.resolve(false);
        }
        return this.enqueue(async () => {
            // ★ 极旧消息先补存稳定身份；不能使用会随插入/删除变化的历史数组下标去重。
            if (needsSave) await Storage.saveContacts();
            const next = Storage.prepareXiShiRecords(STATE.xiShiRecords || []);
            const previousCount = next.length;
            snapshots.forEach(snapshot => {
                if (!this.hasSnapshot(next, snapshot)) next.push(snapshot);
            });
            if (next.length === previousCount) {
                Toast.show('已收藏到夕拾', { icon: 'xi-shi' });
                return false;
            }
            await Storage.saveXiShi(next);
            STATE.xiShiRecords = next;
            Toast.show('已收藏到夕拾', { icon: 'xi-shi' });
            return true;
        });
    },

    content(record) {
        // ★ 导入的旧文件已拆分展示区，直接读取可避免正文里的思考标签被再次解释。
        if (typeof record.thought === 'string') return { text: record.text, thought: record.thought, imageDescription: record.imageDescription || '' };
        if (record.bubbleType === 'thought') return { text: '', thought: record.text, imageDescription: '' };
        // ★ 用户消息的系统时间戳移到卡片左上角；角色自己写的日期和文字保持原样。
        let text = record.role === 'user' && !record.bubbleType ? record.text.replace(ChatBubbles.timestampRegex, '') : record.text;
        const thoughts = [];
        // ★ 只拆分角色快照中的思考块，兼容聊天使用的三种标签和未闭合块；原始快照不改写。
        if (record.role === 'assistant') {
            text = text.replace(ChatBubbles.thoughtRegex, (_match, inner) => {
                if (inner.trim()) thoughts.push(inner.trim());
                return '';
            }).trim();
        }
        // ★ 识图描述单独折叠，不混进正文；旧收藏里的图片附件也不再展示。
        return { text, thought: thoughts.join('\n\n'), imageDescription: String(record.imageDescription || '').trim() };
    },

    text(record) {
        // ★ 全文搜索覆盖折叠的思考链和图片描述，不受展开状态影响。
        const content = this.content(record);
        return [content.thought, content.text, content.imageDescription].filter(Boolean).join('\n\n');
    },

    // ★ 纯文本只读当前角色的完整快照，沿用面板的星标优先、时间倒序；不受搜索筛选影响，也不回读聊天正文。
    exportData() {
        return this.sorted().map(record => {
            const content = this.content(record);
            // ★ 沿用旧纯文本格式；折叠状态不影响导出，标签保留思考与识图描述的含义。
            const context = [content.text,
                content.thought ? `【思考过程】\n${content.thought}` : '',
                content.imageDescription ? `【图片描述】\n${content.imageDescription}` : '']
                .filter(Boolean).join('\n\n');
            return { role: record.role, context };
        });
    },

    // ★ v1 保存完整快照及角色提示；补齐旧收藏依赖原消息的排序信息，跨设备也能独立恢复。
    exportBackup(contact) {
        return { format: 'telewindy-xi-shi', version: 1, exportedAt: new Date().toISOString(),
            contact: { id: contact.id, name: contact.name },
            records: Storage.prepareXiShiRecords(this.sorted()).map(record => {
                const position = this.chronology(record);
                return { ...record, messageTimeMs: position.time, sourceOrder: position.order, bubbleOrder: position.bubble };
            }) };
    },

    openExport() {
        const contact = STATE.contacts.find(item => item.id === this.contactId);
        if (!contact) return;
        const count = this.records().length;
        document.getElementById('xi-shi-export-status').textContent = `【${contact.name}】的夕拾，共 ${count} 条。导入将覆盖此角色的全部夕拾。`;
        document.getElementById('modal-xi-shi-export').classList.remove('hidden');
        document.getElementById('xi-shi-export-json').focus();
    },

    closeExport() {
        document.getElementById('modal-xi-shi-export').classList.add('hidden');
        document.getElementById('xi-shi-export-open').focus();
    },

    downloadExport(format) {
        const contact = STATE.contacts.find(item => item.id === this.contactId);
        if (!contact || !['json', 'txt'].includes(format)) return;
        let url, anchor;
        try {
            const text = format === 'json' ? JSON.stringify(this.exportBackup(contact), null, 2)
                : this.exportData().map(item => `${item.role === 'user' ? '我' : contact.name}：\n${item.context}`).join('\n\n');
            const blob = new Blob([text], { type: format === 'json' ? 'application/json;charset=utf-8' : 'text/plain;charset=utf-8' });
            url = URL.createObjectURL(blob);
            anchor = document.createElement('a');
            // ★ 文件名清理路径保留字符；使用本地日期，避免晚间导出时 UTC 日期差一天。
            const now = new Date();
            const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
            const name = String(contact.name || '角色').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
            anchor.href = url;
            anchor.download = `${name}的夕拾_${date}.${format}`;
            document.body.appendChild(anchor);
            anchor.click();
        } catch (error) {
            console.warn('[夕拾] 导出失败:', error);
            Toast.show('夕拾导出失败，请重试', { icon: 'triangle-exclamation-point' });
        } finally {
            anchor?.remove();
            // ★ 等浏览器接管下载后再释放临时 URL，连续导出也不会积累资源。
            if (url) setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
    },

    // ★ 旧 JSON 与文本只包含展示内容；按原导出标签还原折叠区，不伪造消息时间或星标。
    legacyRecord(role, context, order) {
        const parts = { text: '', thought: '', imageDescription: '' };
        let field = 'text';
        context.replace(/\r\n?/g, '\n').split('\n').forEach(line => {
            if (line === '【思考过程】') field = 'thought';
            else if (line === '【图片描述】') field = 'imageDescription';
            else parts[field] += `${line}\n`;
        });
        Object.keys(parts).forEach(key => { parts[key] = parts[key].trim(); });
        return { role, ...parts, source: 'import', sourceMessageId: '', sourceBubbleKey: '',
            bubbleType: '', bubbleOrder: -1, sourceOrder: order, messageTime: '时间未知',
            messageTimeMs: 0, collectedAt: Date.now(), starredAt: 0 };
    },

    // ★ 只接收夕拾字段，不把文件里的附件或任意属性写入状态；坏记录逐条跳过，其余记录仍可恢复。
    parseJSONImport(text) {
        let data;
        try { data = JSON.parse(text.replace(/^\uFEFF/, '')); }
        catch { throw new Error('JSON 无法解析，请检查文件是否完整；当前夕拾未改动。'); }
        const legacy = Array.isArray(data);
        if (!legacy && (data?.format !== 'telewindy-xi-shi' || data.version !== 1 || !Array.isArray(data.records))) {
            throw new Error('不支持的夕拾 JSON 格式或版本，请选择夕拾导出的文件。');
        }
        const rows = legacy ? data : data.records;
        const records = [], issues = [];
        rows.forEach((row, index) => {
            try {
                if (!row || !['user', 'assistant'].includes(row.role)) throw new Error('说话人无效');
                let record;
                if (legacy) {
                    if (typeof row.context !== 'string') throw new Error('缺少文字内容');
                    record = this.legacyRecord(row.role, row.context, rows.length - index);
                } else {
                    if (typeof row.text !== 'string') throw new Error('缺少文字内容');
                    for (const key of ['id', 'sourceMessageId', 'sourceBubbleKey', 'imageDescription', 'thought']) {
                        if (row[key] !== undefined && typeof row[key] !== 'string') throw new Error(`${key} 格式错误`);
                    }
                    for (const key of ['messageTimeMs', 'collectedAt', 'starredAt']) {
                        if (row[key] !== undefined && (!Number.isFinite(row[key]) || row[key] < 0)) throw new Error(`${key} 格式错误`);
                    }
                    for (const key of ['sourceOrder', 'bubbleOrder']) {
                        if (row[key] !== undefined && (!Number.isInteger(row[key]) || row[key] < -1)) throw new Error(`${key} 格式错误`);
                    }
                    if (row.bubbleType !== undefined && !['', 'text', 'thought', 'image'].includes(row.bubbleType)) throw new Error('气泡类型无效');
                    if (row.source !== undefined && !['history', 'offlineHistory', 'import'].includes(row.source)) throw new Error('来源类型无效');
                    if (row.messageTime !== undefined && typeof row.messageTime !== 'string'
                        && !(Number.isFinite(row.messageTime) && row.messageTime >= 0)) throw new Error('消息时间格式错误');
                    record = { role: row.role, text: row.text, imageDescription: row.imageDescription || '',
                        source: row.source || 'import', sourceMessageId: row.sourceMessageId || '', sourceBubbleKey: row.sourceBubbleKey || '',
                        bubbleType: row.bubbleType || '', bubbleOrder: row.bubbleOrder ?? -1, sourceOrder: row.sourceOrder ?? rows.length - index,
                        messageTime: row.messageTime ?? '', messageTimeMs: row.messageTimeMs || 0,
                        collectedAt: row.collectedAt ?? Date.now(), starredAt: row.starredAt || 0 };
                    if (row.id) record.id = row.id;
                    // ★ 新增的选择标识是轻量可选字段，旧 v1 备份无需迁移；导入后仍能准确去重。
                    if (row.sourceBubbleKeys !== undefined) {
                        if (!Array.isArray(row.sourceBubbleKeys) || !row.sourceBubbleKeys.length
                            || row.sourceBubbleKeys.some(key => typeof key !== 'string' || !key)) throw new Error('气泡选择标识格式错误');
                        record.sourceBubbleKeys = [...new Set(row.sourceBubbleKeys)].sort();
                    }
                    if (row.thought !== undefined) record.thought = row.thought;
                }
                if (!Object.values(this.content(record)).some(value => value.trim())) throw new Error('内容为空');
                records.push(record);
            } catch (error) { issues.push(`第 ${index + 1} 条：${error.message}`); }
        });
        return { records, issues, sourceName: legacy ? '' : String(data.contact?.name || ''),
            sourceId: legacy ? null : data.contact?.id };
    },

    // ★ 旧纯文本没有可靠边界，只按独立成行的说话人切分；代码围栏内的相同文字仍属于正文。
    // ★ 多个陌生名字不猜归属：保留“我”和当前角色可识别的条目，报告其他条目的行号。
    parseTextImport(text, contact) {
        const blocks = [], issues = [];
        let block = null, fence = null, prefix = [];
        const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
        lines.forEach((line, index) => {
            const marker = line.match(/^\s*(`{3,}|~{3,})/);
            if (marker) {
                if (!fence) fence = marker[1];
                else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && /^\s*(`+|~+)\s*$/.test(line)) fence = null;
                (block ? block.lines : prefix).push(line);
                return;
            }
            const label = !fence && line.match(/^([^\s：:][^：:]*?)[：:]\s*$/);
            if (label) {
                block = { name: label[1].trim(), line: index + 1, lines: [] };
                blocks.push(block);
            } else (block ? block.lines : prefix).push(line);
        });
        if (prefix.some(line => line.trim())) issues.push('文件开头：缺少说话人，已跳过');
        const names = [...new Set(blocks.map(item => item.name).filter(name => name !== '我'))];
        const speaker = names.includes(contact.name) && contact.name !== '我' ? contact.name : names.length === 1 ? names[0] : null;
        const records = [];
        blocks.forEach((item, index) => {
            if (item.name !== '我' && item.name !== speaker) {
                issues.push(`第 ${item.line} 行：无法确定【${item.name}】的归属，已跳过`);
                return;
            }
            const record = this.legacyRecord(item.name === '我' ? 'user' : 'assistant', item.lines.join('\n'), blocks.length - index);
            if (!Object.values(this.content(record)).some(value => value.trim())) {
                issues.push(`第 ${item.line} 行：内容为空，已跳过`);
            } else records.push(record);
        });
        return { records, issues, sourceName: speaker || '', sourceId: null };
    },

    importIssueSummary(issues) {
        if (!issues.length) return '';
        return `\n\n有 ${issues.length} 处内容无法导入：\n${issues.slice(0, 6).join('\n')}${issues.length > 6 ? '\n其余问题请查看下方详细报告。' : ''}`;
    },

    // ★ 选择文件前锁定目标角色；解析和确认均不写库，排队写入成功后才替换内存并刷新界面。
    async importFile(file, format, contactId) {
        if (!file || this.importing) return false;
        this.importing = true;
        ['json', 'txt'].forEach(kind => { document.getElementById(`xi-shi-import-${kind}`).disabled = true; });
        const report = document.getElementById('xi-shi-import-report');
        report.textContent = '';
        try {
            const text = await file.text();
            const contact = STATE.contacts.find(item => item.id === contactId);
            if (!contact) throw new Error('目标角色已不存在，当前夕拾未改动。');
            const result = format === 'json' ? this.parseJSONImport(text) : this.parseTextImport(text, contact);
            const { records, issues, sourceName, sourceId } = result;
            report.textContent = issues.length ? `跳过内容的详细报告：\n${issues.join('\n')}` : '';
            if (!records.length) throw new Error(`没有可导入的有效夕拾，当前内容未改动。${this.importIssueSummary(issues)}`);
            // ★ 等已发起的收藏/星标落盘，再确认实际覆盖数量；保存阶段仍检查目标是否存在。
            await this.pending;
            const nameHint = sourceName && sourceName !== contact.name ? `\n文件中的角色名为【${sourceName}】，将作为【${contact.name}】的夕拾导入。` : '';
            if (!confirm(`将向【${contact.name}】的夕拾导入 ${records.length} 条记录，覆盖现有 ${this.records(contactId).length} 条夕拾。${nameHint}${this.importIssueSummary(issues)}\n\n此操作无法撤销，是否继续？`)) return false;
            return await this.enqueue(async () => {
                if (!STATE.contacts.some(item => item.id === contactId)) throw new Error('目标角色已不存在');
                const others = (STATE.xiShiRecords || []).filter(record => record.contactId !== contactId);
                const ids = new Set(others.map(record => record.id));
                const imported = records.map(record => {
                    let id = record.id;
                    if (!id || ids.has(id)) { do { id = ChatBubbles.newKey(); } while (ids.has(id)); }
                    ids.add(id);
                    // ★ 跨角色导入保留来源身份作记录，但不再回查目标角色的聊天，避免同名消息 ID 错配。
                    return { ...record, id, contactId, source: sourceId === contactId ? record.source : 'import' };
                });
                const next = [...others, ...imported];
                await Storage.saveXiShi(next);
                STATE.xiShiRecords = next;
                if (this.contactId === contactId) { this.render('xi-shi-detail'); this.openExport(); }
                alert(`已为【${contact.name}】导入 ${imported.length} 条夕拾。${this.importIssueSummary(issues)}`);
                return true;
            });
        } catch (error) {
            console.warn('[夕拾] 导入失败:', error);
            alert(`夕拾导入失败：${error.message}`);
            return false;
        } finally {
            this.importing = false;
            ['json', 'txt'].forEach(kind => { document.getElementById(`xi-shi-import-${kind}`).disabled = false; });
        }
    },

    renderThought(thought, keyword) {
        if (!thought) return '';
        // ★ 沿用聊天的 Markdown 解析，折叠面板使用夕拾独立类名；搜索高亮避免嵌套摘要。
        const html = this.renderMarkdown(thought, keyword);
        return `<details class="xi-shi-thought"><summary aria-label="思考过程"></summary><div class="xi-shi-thought-content">${html}</div></details>`;
    },

    // ★ 图片描述沿用思考链的边框、折叠和点击收起行为，仅标题独立，默认同样收起。
    renderImageDescription(description, keyword) {
        if (!description) return '';
        return `<details class="xi-shi-thought xi-shi-image-description"><summary aria-label="图片描述"></summary><div class="xi-shi-thought-content">${this.renderMarkdown(description, keyword)}</div></details>`;
    },

    handleThoughtClick(event) {
        const details = event.target.closest('.xi-shi-thought');
        if (!details) return false;
        // ★ summary 沿用原生展开/收起；展开后点击模块其余任意位置收起，划选复制时保持展开。
        if (!event.target.closest('summary, button, a, .code-block') && details.open && !window.getSelection()?.toString().length) {
            details.removeAttribute('open');
        }
        return true;
    },

    // ★ 不给缺年份的旧时间猜年份；优先快照中的实际时间，旧记录再查原消息，最后按原聊天位置稳定排序。
    parseTime(value) {
        if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
        const text = String(value || '').trim();
        if (!/^\d{4}[-/]/.test(text)) return 0;
        const time = new Date(text.replace(/^(\d{4}-\d{2}-\d{2})\s+/, '$1T')).getTime();
        return Number.isFinite(time) ? time : 0;
    },

    chronology(record) {
        const contact = STATE.contacts.find(item => item.id === record.contactId);
        const history = contact?.[record.source] || [];
        const index = history.findIndex(item => String(item?.messageId) === record.sourceMessageId);
        const message = history[index];
        return {
            time: record.messageTimeMs || this.parseTime(record.messageTime)
                || this.parseTime(message?.eventAt) || this.parseTime(message?.timestamp) || this.parseTime(message?.recordedAt),
            order: Number.isInteger(record.sourceOrder) ? record.sourceOrder : index,
            bubble: record.bubbleOrder ?? -1
        };
    },

    sorted(keyword = '') {
        const positions = new Map(this.records().map(record => [record, this.chronology(record)]));
        return this.records().filter(record => App.matchesSearch(this.text(record), keyword))
            .sort((a, b) => Number(!!b.starredAt) - Number(!!a.starredAt)
                || positions.get(b).time - positions.get(a).time
                || positions.get(b).order - positions.get(a).order
                || positions.get(b).bubble - positions.get(a).bubble);
    },

    // ★ 分段复用聊天规则，独立的 --- 使用相同渐变线；代码围栏由 ChatBubbles.split 保护。
    renderMarkdown(text, keyword = '') {
        const html = ChatBubbles.split(text).map(part => part.trim() === '---'
            ? '<div class="chat-separator"></div>' : parseCustomMarkdown(part)).join('');
        const template = document.createElement('template');
        template.innerHTML = html;
        // ★ 正文中的 Markdown/HTML 图片也不加载，避免绕过附件限制；模板仍是惰性 DOM，不会先请求原图。
        template.content.querySelectorAll('img, picture, svg image').forEach(node => node.remove());
        if (!keyword) return template.innerHTML;
        const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
        const nodes = [];
        while (walker.nextNode()) {
            const node = walker.currentNode;
            // ★ 公式有可视与无障碍两套节点，跳过以免破坏 KaTeX；代码按钮和语言名也不参与正文高亮。
            if (!node.parentElement?.closest('.katex, .code-block-toolbar, script, style')) nodes.push(node);
        }
        nodes.forEach(node => {
            if (!App.matchesSearch(node.nodeValue, keyword)) return;
            const mark = document.createElement('template');
            mark.innerHTML = App.highlightSearchText(node.nodeValue, keyword);
            node.replaceWith(mark.content);
        });
        return template.innerHTML;
    },

    renderText(text, keyword) {
        const html = this.renderMarkdown(text, keyword);
        if (!keyword) return html;
        const preview = App.buildSearchResultPreview(text, keyword);
        if (preview === `<div class="search-result-snippet">${App.highlightSearchText(text, keyword)}</div>`) return html;
        return `<details class="inline-search-detail"><summary><span class="inline-search-preview">${preview}</span><span class="inline-search-expand">展开全文</span><span class="inline-search-collapse">收起全文</span></summary><div class="inline-search-full">${html}</div></details>`;
    },

    time(record) {
        if (typeof record.messageTime === 'string' && record.messageTime.trim()) return record.messageTime;
        return new Date(record.messageTime || record.collectedAt).toLocaleString('zh-CN', { hour12: false });
    },

    update(id, remove = false) {
        const contactId = this.contactId;
        if (remove && !confirm('确定取消收藏吗？不会删除聊天记录原文')) return Promise.resolve(false);
        return this.enqueue(async () => {
            const records = STATE.xiShiRecords || [];
            const record = records.find(item => item.id === id && item.contactId === contactId);
            if (!record) return false;
            // ★ 星标只决定展示顺序，独立于心笺的 alwaysInject；取消收藏只移除此表中的快照。
            const next = remove ? records.filter(item => item !== record)
                : records.map(item => item === record ? { ...item, starredAt: item.starredAt ? 0 : Date.now() } : item);
            await Storage.saveXiShi(next);
            STATE.xiShiRecords = next;
            if (this.contactId === contactId) this.render('xi-shi-detail');
            return true;
        });
    },

    render(view) {
        if (view === 'xi-shi') {
            const list = document.getElementById('xi-shi-contacts');
            list.replaceChildren();
            document.getElementById('xi-shi-empty').hidden = !!STATE.contacts.length;
            STATE.contacts.forEach(contact => {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'heart-note-contact xi-shi-contact';
                button.innerHTML = `${App.renderHeartNoteAvatar(contact)}<span class="heart-note-contact-info"><span class="heart-note-contact-name">${App.escapeHtml(contact.name)}</span><span class="heart-note-contact-status">共 ${this.records(contact.id).length} 条夕拾</span></span><span class="heart-note-contact-arrow" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6L16 12L9 18"/></svg></span>`;
                button.addEventListener('click', () => {
                    this.contactId = contact.id;
                    UI.switchView('xi-shi-detail');
                });
                list.append(button);
            });
            return;
        }
        const contact = STATE.contacts.find(item => item.id === this.contactId);
        if (!contact) { UI.switchView('xi-shi'); return; }
        document.getElementById('xi-shi-detail-title').textContent = `${contact.name}的夕拾`;
        // ★ 复用列表搜索的中文输入、全文匹配和摘要高亮；夕拾拥有独立 scope，换角色自动清空。
        const keyword = App.getInlineSearch('xi-shi', contact.id, () => this.render('xi-shi-detail'));
        const records = this.sorted(keyword);
        App.setInlineSearchStatus('xi-shi', keyword, records.length
            ? `找到 ${records.length} 条夕拾` : `没有找到包含“${keyword}”的夕拾`);
        const list = document.getElementById('xi-shi-list');
        list.replaceChildren();
        document.getElementById('xi-shi-detail-empty').hidden = !!records.length || !!keyword;
        records.forEach(record => {
            const card = document.createElement('article');
            card.className = 'heart-note-card xi-shi-card';
            card.dataset.id = record.id;
            // ★ Pin 图形与角色记忆一致，使用夕拾独立类名；署名按快照 role 区分我和对方。
            const speaker = record.role === 'user' ? '我' : contact.name;
            const content = this.content(record);
            card.innerHTML = `
                <div class="heart-note-card-foot">
                    <span class="heart-note-time">${App.escapeHtml(this.time(record))}</span>
                    <div class="heart-note-actions">
                        <button type="button" class="xi-shi-icon-btn xi-shi-pin-btn${record.starredAt ? ' active' : ''}" data-action="star" title="${record.starredAt ? '取消星标' : '星标'}" aria-label="${record.starredAt ? '取消星标' : '星标'}" aria-pressed="${!!record.starredAt}">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <path class="xi-shi-pin-shape" d="M12 17v5"></path>
                                <path class="xi-shi-pin-shape" d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"></path>
                            </svg>
                        </button>
                        <button type="button" class="xi-shi-icon-btn danger" data-action="remove" title="取消收藏" aria-label="取消收藏"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
                    </div>
                </div>
                ${this.renderThought(content.thought, keyword)}
                ${content.text ? `<div class="heart-note-text xi-shi-text">${this.renderText(content.text, keyword)}</div>` : ''}
                ${this.renderImageDescription(content.imageDescription, keyword)}
                ${![content.text, content.thought, content.imageDescription].some(Boolean) ? '<div class="heart-note-text xi-shi-text">暂无文字或图片描述</div>' : ''}
                <div class="xi-shi-source">- 来自${App.escapeHtml(speaker)} -</div>
            `;
            list.append(card);
        });
    },

    init() {
        document.getElementById('xi-shi-export-open').addEventListener('click', () => this.openExport());
        document.getElementById('xi-shi-export-close').addEventListener('click', () => this.closeExport());
        ['json', 'txt'].forEach(format => {
            document.getElementById(`xi-shi-export-${format}`).addEventListener('click', () => this.downloadExport(format));
            const input = document.getElementById(`xi-shi-import-${format}-file`);
            let targetId = null;
            document.getElementById(`xi-shi-import-${format}`).addEventListener('click', () => {
                if (this.importing) return;
                targetId = this.contactId;
                input.value = ''; // ★ 同一文件允许重选，取消选择不触发任何覆盖。
                input.click();
            });
            input.addEventListener('change', () => this.importFile(input.files?.[0], format, targetId));
        });
        const exportModal = document.getElementById('modal-xi-shi-export');
        exportModal.addEventListener('click', event => { if (event.target === exportModal) this.closeExport(); });
        exportModal.addEventListener('keydown', event => {
            if (event.key === 'Escape') { event.preventDefault(); this.closeExport(); }
            // ★ 键盘焦点留在弹窗内；关闭后回到 header 的导出入口。
            if (event.key !== 'Tab') return;
            const buttons = Array.from(exportModal.querySelectorAll('button:not(:disabled)'));
            const first = buttons[0], last = buttons[buttons.length - 1];
            if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
            else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        });
        document.getElementById('explore-xi-shi-btn').addEventListener('click', () => UI.switchView('xi-shi'));
        [['xi-shi', 'explore'], ['xi-shi-detail', 'xi-shi']].forEach(([page, back]) => {
            document.getElementById(`${page}-back-btn`).addEventListener('click', () => UI.switchView(back));
        });
        document.getElementById('xi-shi-list').addEventListener('click', async event => {
            const copy = event.target.closest('.code-copy-btn');
            if (copy) {
                event.preventDefault();
                event.stopPropagation();
                if (copy.disabled) return;
                const code = copy.closest('.code-block')?.querySelector('pre code');
                if (!code) return;
                copy.disabled = true;
                try {
                    await copyPlainText(code.textContent || '');
                    setCodeCopyButtonIcon(copy, true);
                    copy.classList.add('is-copied');
                } catch (error) {
                    Toast.show('复制失败，请重试', { icon: 'triangle-exclamation-point' });
                } finally {
                    setTimeout(() => {
                        setCodeCopyButtonIcon(copy, false);
                        copy.classList.remove('is-copied');
                        copy.disabled = false;
                    }, 1600);
                }
                return;
            }
            if (this.handleThoughtClick(event)) return;
            const button = event.target.closest('button[data-action]');
            const card = button?.closest('.xi-shi-card');
            if (card) this.update(card.dataset.id, button.dataset.action === 'remove');
        });
    }
};

document.addEventListener('DOMContentLoaded', () => XiShi.init());
