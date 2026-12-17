// =========================================
// TODO TRANSFER (探索 TO DO 导入 / 导出)
// ★ 独立管理 TO DO 的双层导入导出弹窗：
//   - 第一层面板提供“导出成 JSON”与“从 JSON 导入”；
//   - 第二层叠层弹框按日期从新到旧列出计划，默认全部不勾选，支持多选与全选导出；
//   - 导入采用合并追加 + 去重策略（同日同 ID 或同“日期 + 内容 + 时段”自动跳过），不覆盖本地其他计划。
//
// 函数目录：
//   - isValidDateKey(value) / isValidTime(value): 校验真实日历日期与 HH:mm 时间格式
//   - buildFingerprint(item): 生成“日期 + 归一化内容 + 时段”去重指纹
//   - getDateGroups(): 按日期从新到旧聚合当前有效 TO DO
//   - openTransferModal() / closeTransferModal(): 开关第一层导入导出主弹窗
//   - openDateModal() / closeDateModal(): 开关第二层选择导出日期叠层弹窗
//   - renderDateOptions() / syncDateSelectionState(): 渲染日期复选框并同步全选状态
//   - exportBackup(selectedDates) / exportSelectedDates(): 构建并下载选中日期的 JSON 备份
//   - parseJSONImport(rawText) / mergeRecords(existingPlans, incomingRecords): 解析校验并执行合并去重
//   - importFile(file): 读取 JSON 文件、事务落库并刷新列表与桌面卡片
// =========================================

// ★★★★★ 探索 TO DO 导入导出 START ★★★★★
const TodoTransfer = {
    pending: Promise.resolve(),
    importing: false,

    // ★ 所有落盘操作串行排队：先等 IndexedDB 事务提交再更新内存与视图，防止连点造成并发写冲突。
    enqueue(task) {
        this.pending = this.pending.then(task).catch(error => {
            console.warn('[TO DO 导入导出] 保存失败:', error);
            this.notify('TO DO 保存失败，请重试', 'triangle-exclamation-point');
            return false;
        });
        return this.pending;
    },

    notify(message, icon = '') {
        if (typeof Toast !== 'undefined' && typeof Toast.show === 'function') {
            Toast.show(message, icon ? { icon } : undefined);
            return;
        }
        if (typeof alert === 'function') alert(message);
    },

    // ★ 不仅校验 YYYY-MM-DD 格式，也核对真实月日边界，避免 2026-02-30 这类无效日期进入列表。
    isValidDateKey(value) {
        const text = String(value || '').trim();
        const match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (!match) return false;
        const year = Number(match[1]);
        const month = Number(match[2]);
        const day = Number(match[3]);
        const date = new Date(year, month - 1, day);
        return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
    },

    isValidTime(value) {
        return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(value || '').trim());
    },

    hasTimeRange(item) {
        return Boolean(item && this.isValidTime(item.startTime) && this.isValidTime(item.endTime) && item.endTime > item.startTime);
    },

    normalizeTextKey(text) {
        return String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
    },

    // ★ 去重指纹同时纳入日期、归一化文本与有效时段：同一天不同时段的同名事项允许并存，完全一致的重复项自动跳过。
    buildFingerprint(item) {
        const dateKey = String(item?.dateKey || '').trim();
        const textKey = this.normalizeTextKey(item?.text);
        const timeKey = this.hasTimeRange(item) ? `${item.startTime}-${item.endTime}` : '';
        return `${dateKey}::${textKey}::${timeKey}`;
    },

    newId(seed = 0) {
        if (typeof App !== 'undefined' && typeof App.generateTodoPlanId === 'function') {
            return App.generateTodoPlanId(`todo_import_${seed}`);
        }
        return `todo_import_${seed}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    },

    formatLocalDate(now = new Date()) {
        const year = now.getFullYear();
        const month = String(now.getMonth() + 1).padStart(2, '0');
        const day = String(now.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    },

    formatDateOptionLabel(dateKey) {
        if (typeof TodoContext !== 'undefined' && TodoContext.formatDateLabel) {
            const week = TodoContext.formatWeekLabel ? TodoContext.formatWeekLabel(dateKey) : '';
            return week ? `${TodoContext.formatDateLabel(dateKey)} ${week}` : TodoContext.formatDateLabel(dateKey);
        }
        return dateKey;
    },

    comparePlans(a, b) {
        if (typeof TodoContext !== 'undefined' && typeof TodoContext.compareTodoPlans === 'function') {
            return TodoContext.compareTodoPlans(a, b);
        }
        return (a.createdAt || 0) - (b.createdAt || 0);
    },

    // ★ 聚合当前有效计划，日期统一按“从新到旧”排列；同日内部保持页面一致的时段与完成态顺序。
    getDateGroups() {
        const fallbackToday = (typeof TodoContext !== 'undefined' && TodoContext.getTodayKey)
            ? TodoContext.getTodayKey()
            : this.formatLocalDate();
        const validItems = (STATE.todoPlans || []).filter(item => item && typeof item === 'object' && String(item.text || '').trim());
        const map = new Map();

        validItems.forEach(item => {
            const dateKey = this.isValidDateKey(item.dateKey) ? item.dateKey.trim() : fallbackToday;
            if (!map.has(dateKey)) map.set(dateKey, []);
            map.get(dateKey).push(item);
        });

        const sortedKeys = Array.from(map.keys()).sort((a, b) => b.localeCompare(a));
        const groups = sortedKeys.map(dateKey => {
            const items = map.get(dateKey).slice().sort((a, b) => this.comparePlans(a, b));
            return {
                dateKey,
                label: this.formatDateOptionLabel(dateKey),
                items
            };
        });

        return {
            groups,
            totalItems: validItems.length
        };
    },

    // ★ 标准化单条导出记录，只写出干净的业务字段，不修改内存中的原对象。
    serializeRecord(item, fallbackDateKey) {
        const cancelled = item.cancelled === true;
        const done = cancelled ? false : item.done === true;
        const record = {
            id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : this.newId(),
            text: String(item.text || '').trim(),
            dateKey: this.isValidDateKey(item.dateKey) ? item.dateKey.trim() : fallbackDateKey,
            done,
            cancelled,
            createdAt: Number.isFinite(item.createdAt) && item.createdAt >= 0 ? item.createdAt : Date.now()
        };
        if (this.hasTimeRange(item)) {
            record.startTime = item.startTime.trim();
            record.endTime = item.endTime.trim();
        }
        if (Number.isFinite(item.updatedAt) && item.updatedAt >= 0) {
            record.updatedAt = item.updatedAt;
        }
        return record;
    },

    updateTransferStatus() {
        const statusEl = document.getElementById('todo-transfer-status');
        if (!statusEl) return;
        const { groups, totalItems } = this.getDateGroups();
        statusEl.textContent = totalItems
            ? `当前共 ${groups.length} 天、${totalItems} 条计划。导入会合并到现有列表并自动去重。`
            : '当前还没有 TO DO 计划，可直接从 JSON 导入。';
    },

    openTransferModal() {
        const modal = document.getElementById('modal-todo-transfer');
        if (!modal) return;
        const report = document.getElementById('todo-import-report');
        if (report) report.textContent = '';
        this.updateTransferStatus();
        modal.classList.remove('hidden');
        document.getElementById('todo-export-open-dates')?.focus();
    },

    closeTransferModal() {
        const dateModal = document.getElementById('modal-todo-export-dates');
        if (dateModal && !dateModal.classList.contains('hidden')) {
            dateModal.classList.add('hidden');
        }
        document.getElementById('modal-todo-transfer')?.classList.add('hidden');
        document.getElementById('todo-transfer-open')?.focus();
    },

    openDateModal() {
        const modal = document.getElementById('modal-todo-export-dates');
        if (!modal) return;
        this.renderDateOptions();
        modal.classList.remove('hidden');
        const selectAll = document.getElementById('todo-export-select-all-input');
        const closeBtn = document.getElementById('todo-export-dates-close');
        if (selectAll && !selectAll.disabled) selectAll.focus();
        else closeBtn?.focus();
    },

    closeDateModal() {
        document.getElementById('modal-todo-export-dates')?.classList.add('hidden');
        document.getElementById('todo-export-open-dates')?.focus();
    },

    getDateCheckboxes() {
        const list = document.getElementById('todo-export-date-list');
        if (!list) return [];
        return Array.from(list.querySelectorAll('input[type="checkbox"][data-date-key]'));
    },

    // ★ 每次打开日期选择弹框都按最新数据重绘，且默认全部不勾选。
    renderDateOptions() {
        const list = document.getElementById('todo-export-date-list');
        const selectAllInput = document.getElementById('todo-export-select-all-input');
        const selectAllLabel = document.getElementById('todo-export-select-all-label');
        if (!list) return;

        const { groups, totalItems } = this.getDateGroups();
        list.replaceChildren();

        if (selectAllInput) {
            selectAllInput.checked = false;
            selectAllInput.disabled = groups.length === 0;
        }
        if (selectAllLabel) {
            selectAllLabel.textContent = groups.length
                ? `全选所有日期（共 ${groups.length} 天，${totalItems} 条）`
                : '全选所有日期';
        }

        if (!groups.length) {
            const hint = document.createElement('p');
            hint.className = 'no-data-hint';
            hint.textContent = '当前还没有可导出的计划';
            list.append(hint);
            this.syncDateSelectionState();
            return;
        }

        groups.forEach(group => {
            const label = document.createElement('label');
            label.className = 'checkbox-item todo-export-date-row';

            const input = document.createElement('input');
            input.type = 'checkbox';
            input.value = group.dateKey;
            input.checked = false;
            input.dataset.dateKey = group.dateKey;
            input.dataset.count = String(group.items.length);

            const main = document.createElement('span');
            main.className = 'char-name todo-export-date-main';
            main.textContent = group.label;

            const count = document.createElement('span');
            count.className = 'todo-export-date-count';
            count.textContent = `${group.items.length} 条`;

            label.append(input, main, count);
            list.append(label);
        });

        this.syncDateSelectionState();
    },

    syncDateSelectionState() {
        const checkboxes = this.getDateCheckboxes();
        const selectAllInput = document.getElementById('todo-export-select-all-input');
        const statusEl = document.getElementById('todo-export-selection-status');
        const confirmBtn = document.getElementById('todo-export-dates-confirm');

        const totalDates = checkboxes.length;
        const checkedBoxes = checkboxes.filter(box => box.checked);
        const selectedItems = checkedBoxes.reduce((sum, box) => sum + (Number(box.dataset.count) || 0), 0);

        if (selectAllInput) {
            selectAllInput.disabled = totalDates === 0;
            selectAllInput.checked = totalDates > 0 && checkedBoxes.length === totalDates;
        }

        if (statusEl) {
            if (totalDates === 0) {
                statusEl.textContent = '暂无可导出的日期，请先添加或导入计划。';
            } else if (checkedBoxes.length === 0) {
                statusEl.textContent = '请勾选要导出的日期，也可点击上方全选。';
            } else {
                statusEl.textContent = `已选 ${checkedBoxes.length} / ${totalDates} 天，共 ${selectedItems} 条计划。`;
            }
        }

        if (confirmBtn) {
            confirmBtn.disabled = checkedBoxes.length === 0;
        }
    },

    exportBackup(selectedDateKeys) {
        const wanted = new Set((selectedDateKeys || []).filter(key => this.isValidDateKey(key)));
        const { groups } = this.getDateGroups();
        const matchedGroups = groups.filter(group => wanted.has(group.dateKey));
        const records = matchedGroups.flatMap(group => group.items.map(item => this.serializeRecord(item, group.dateKey)));

        return {
            format: 'telewindy-todo-plans',
            version: 1,
            exportedAt: new Date().toISOString(),
            selectedDates: matchedGroups.map(group => group.dateKey),
            records
        };
    },

    exportSelectedDates() {
        const selectedKeys = this.getDateCheckboxes()
            .filter(box => box.checked)
            .map(box => box.dataset.dateKey);
        if (!selectedKeys.length) return false;

        let url;
        let anchor;
        try {
            const backup = this.exportBackup(selectedKeys);
            if (!backup.records.length) {
                this.notify('选中的日期下没有可导出的计划', 'warning');
                return false;
            }
            const jsonText = JSON.stringify(backup, null, 2);
            const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
            url = URL.createObjectURL(blob);
            anchor = document.createElement('a');
            // ★ 单日导出直接标注该日期，多日导出使用本地当天日期，避免夜间 UTC 跨日偏差。
            const dateSuffix = backup.selectedDates.length === 1
                ? backup.selectedDates[0]
                : this.formatLocalDate();
            anchor.href = url;
            anchor.download = `TODO计划_${dateSuffix}.json`;
            document.body.appendChild(anchor);
            anchor.click();
            this.closeDateModal();
            this.notify(`已导出 ${backup.selectedDates.length} 天、${backup.records.length} 条计划`);
            return true;
        } catch (error) {
            console.warn('[TO DO 导入导出] 导出失败:', error);
            this.notify('TO DO 导出失败，请重试', 'triangle-exclamation-point');
            return false;
        } finally {
            anchor?.remove();
            if (url) setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
    },

    // ★ 兼容带版本号的信封格式与纯数组格式；只提取合法的 TO DO 字段，坏记录逐条记入报告而不中断整批导入。
    parseJSONImport(rawText) {
        let data;
        try {
            data = JSON.parse(String(rawText || '').replace(/^\uFEFF/, ''));
        } catch {
            throw new Error('JSON 无法解析，请检查文件是否完整；现有计划未改动。');
        }

        const isPlainArray = Array.isArray(data);
        if (!isPlainArray && (data?.format !== 'telewindy-todo-plans' || data.version !== 1 || !Array.isArray(data.records))) {
            throw new Error('不支持的 TO DO JSON 格式或版本，请选择 TO DO 导出的 JSON 文件。');
        }

        const rows = isPlainArray ? data : data.records;
        const records = [];
        const issues = [];

        rows.forEach((row, index) => {
            try {
                if (!row || typeof row !== 'object' || Array.isArray(row)) {
                    throw new Error('记录不是有效对象');
                }
                if (typeof row.text !== 'string' || !row.text.trim()) {
                    throw new Error('缺少计划内容');
                }
                if (!this.isValidDateKey(row.dateKey)) {
                    throw new Error('日期格式无效（需为真实 YYYY-MM-DD）');
                }
                if (row.id !== undefined && typeof row.id !== 'string') {
                    throw new Error('id 格式错误');
                }
                if (row.done !== undefined && typeof row.done !== 'boolean') {
                    throw new Error('done 状态格式错误');
                }
                if (row.cancelled !== undefined && typeof row.cancelled !== 'boolean') {
                    throw new Error('cancelled 状态格式错误');
                }
                for (const timeField of ['startTime', 'endTime']) {
                    if (row[timeField] !== undefined && typeof row[timeField] !== 'string') {
                        throw new Error(`${timeField} 格式错误`);
                    }
                }

                const rawStart = typeof row.startTime === 'string' ? row.startTime.trim() : '';
                const rawEnd = typeof row.endTime === 'string' ? row.endTime.trim() : '';
                if (rawStart || rawEnd) {
                    if (!this.isValidTime(rawStart) || !this.isValidTime(rawEnd) || rawEnd <= rawStart) {
                        throw new Error('时段无效（需同时包含合法 HH:mm 且结束晚于开始）');
                    }
                }

                for (const tsField of ['createdAt', 'updatedAt']) {
                    if (row[tsField] !== undefined && (!Number.isFinite(row[tsField]) || row[tsField] < 0)) {
                        throw new Error(`${tsField} 时间戳格式错误`);
                    }
                }

                const cancelled = row.cancelled === true;
                const done = cancelled ? false : row.done === true;
                const normalized = {
                    text: row.text.trim(),
                    dateKey: row.dateKey.trim(),
                    done,
                    cancelled,
                    createdAt: row.createdAt ?? Date.now()
                };
                if (typeof row.id === 'string' && row.id.trim()) {
                    normalized.id = row.id.trim();
                }
                if (rawStart && rawEnd) {
                    normalized.startTime = rawStart;
                    normalized.endTime = rawEnd;
                }
                if (row.updatedAt !== undefined) {
                    normalized.updatedAt = row.updatedAt;
                }
                records.push(normalized);
            } catch (error) {
                issues.push(`第 ${index + 1} 条：${error.message}`);
            }
        });

        return { records, issues };
    },

    // ★ 方案 A（合并追加 + 去重）：
    //   1. 同一天已有相同 ID，或已有相同“日期 + 内容 + 时段”指纹 -> 判为重复直接跳过；
    //   2. 若导入项缺少 ID，或与本地“其他日期”的旧记录撞了 ID -> 分配新唯一 ID，保证全局点击定位绝不串条。
    mergeRecords(existingPlans, incomingRecords) {
        const base = Array.isArray(existingPlans) ? existingPlans.slice() : [];
        const allIds = new Set();
        const sameDayIds = new Set();
        const fingerprints = new Set();

        base.forEach(item => {
            if (!item || typeof item !== 'object') return;
            const rawId = typeof item.id === 'string' ? item.id.trim() : '';
            const rawDate = typeof item.dateKey === 'string' ? item.dateKey.trim() : '';
            if (rawId) {
                allIds.add(rawId);
                if (rawDate) sameDayIds.add(`${rawDate}::${rawId}`);
            }
            if (rawDate && typeof item.text === 'string' && item.text.trim()) {
                fingerprints.add(this.buildFingerprint(item));
            }
        });

        let addedCount = 0;
        let skippedDuplicates = 0;

        incomingRecords.forEach((record, index) => {
            const rawId = typeof record.id === 'string' ? record.id.trim() : '';
            const sameDayIdKey = rawId ? `${record.dateKey}::${rawId}` : '';
            const fingerprint = this.buildFingerprint(record);

            if ((sameDayIdKey && sameDayIds.has(sameDayIdKey)) || fingerprints.has(fingerprint)) {
                skippedDuplicates += 1;
                return;
            }

            let finalId = rawId;
            if (!finalId || allIds.has(finalId)) {
                do {
                    finalId = this.newId(index);
                } while (allIds.has(finalId));
            }

            allIds.add(finalId);
            sameDayIds.add(`${record.dateKey}::${finalId}`);
            fingerprints.add(fingerprint);
            base.push({ ...record, id: finalId });
            addedCount += 1;
        });

        return {
            next: base,
            addedCount,
            skippedDuplicates
        };
    },

    buildImportReportText(addedCount, skippedDuplicates, issues) {
        const lines = [];
        if (skippedDuplicates > 0 || issues.length > 0) {
            const summaryParts = [`本次新增 ${addedCount} 条计划`];
            if (skippedDuplicates > 0) summaryParts.push(`跳过重复 ${skippedDuplicates} 条`);
            if (issues.length > 0) summaryParts.push(`跳过无效记录 ${issues.length} 条`);
            lines.push(`${summaryParts.join('，')}。`);
        }
        if (issues.length > 0) {
            lines.push(`无效记录明细：\n${issues.join('\n')}`);
        }
        return lines.join('\n');
    },

    async importFile(file) {
        if (!file || this.importing) return false;
        this.importing = true;
        const importBtn = document.getElementById('todo-import-json');
        const reportEl = document.getElementById('todo-import-report');
        if (importBtn) importBtn.disabled = true;
        if (reportEl) reportEl.textContent = '';

        try {
            const rawText = await file.text();
            const { records, issues } = this.parseJSONImport(rawText);

            if (!records.length) {
                if (reportEl && issues.length) {
                    reportEl.textContent = `无效记录明细：\n${issues.join('\n')}`;
                }
                throw new Error(issues.length
                    ? `没有可导入的有效计划（共 ${issues.length} 条无效记录），现有计划未改动。`
                    : '文件中没有可导入的计划，现有计划未改动。');
            }

            await this.pending;
            return await this.enqueue(async () => {
                const { next, addedCount, skippedDuplicates } = this.mergeRecords(STATE.todoPlans || [], records);
                if (addedCount > 0) {
                    await Storage.saveTodoPlans(next, true);
                    STATE.todoPlans = next;
                    if (typeof App !== 'undefined') {
                        App.renderTodoPlans?.();
                        App.renderDesktopTodo?.();
                    }
                }

                this.updateTransferStatus();
                if (reportEl) {
                    reportEl.textContent = this.buildImportReportText(addedCount, skippedDuplicates, issues);
                }

                if (addedCount === 0) {
                    this.notify(`未新增计划（${skippedDuplicates} 条重复已自动跳过）`);
                } else if (skippedDuplicates > 0 || issues.length > 0) {
                    this.notify(`已合并导入 ${addedCount} 条计划`);
                } else {
                    this.notify(`成功导入 ${addedCount} 条计划`);
                }
                return true;
            });
        } catch (error) {
            console.warn('[TO DO 导入导出] 导入失败:', error);
            if (typeof alert === 'function') {
                alert(`TO DO 导入失败：${error.message}`);
            } else {
                this.notify(`TO DO 导入失败：${error.message}`, 'triangle-exclamation-point');
            }
            return false;
        } finally {
            this.importing = false;
            if (importBtn) importBtn.disabled = false;
        }
    },

    // ★ 弹窗键盘焦点环：Esc 只关闭当前最顶层弹窗，Tab 循环限制在当前弹窗可用控件内。
    bindModalKeyboard(modal, onClose) {
        if (!modal) return;
        modal.addEventListener('keydown', event => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                onClose();
                return;
            }
            if (event.key !== 'Tab') return;
            const focusables = Array.from(modal.querySelectorAll('button:not(:disabled), input[type="checkbox"]:not(:disabled)'));
            if (!focusables.length) return;
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        });
    },

    init() {
        document.getElementById('todo-transfer-open')?.addEventListener('click', () => this.openTransferModal());
        document.getElementById('todo-transfer-close')?.addEventListener('click', () => this.closeTransferModal());
        document.getElementById('todo-export-open-dates')?.addEventListener('click', () => this.openDateModal());

        document.getElementById('todo-export-dates-close')?.addEventListener('click', () => this.closeDateModal());
        document.getElementById('todo-export-dates-cancel')?.addEventListener('click', () => this.closeDateModal());
        document.getElementById('todo-export-dates-confirm')?.addEventListener('click', () => this.exportSelectedDates());

        const selectAllInput = document.getElementById('todo-export-select-all-input');
        selectAllInput?.addEventListener('change', () => {
            const checked = selectAllInput.checked === true;
            this.getDateCheckboxes().forEach(box => {
                box.checked = checked;
            });
            this.syncDateSelectionState();
        });

        document.getElementById('todo-export-date-list')?.addEventListener('change', event => {
            const target = event.target;
            if (target && target.matches?.('input[type="checkbox"][data-date-key]')) {
                this.syncDateSelectionState();
            }
        });

        const fileInput = document.getElementById('todo-import-json-file');
        document.getElementById('todo-import-json')?.addEventListener('click', () => {
            if (this.importing || !fileInput) return;
            fileInput.value = ''; // ★ 清空后允许连续重选同一份 JSON 文件。
            fileInput.click();
        });
        fileInput?.addEventListener('change', () => {
            this.importFile(fileInput.files?.[0]);
        });

        const transferModal = document.getElementById('modal-todo-transfer');
        const dateModal = document.getElementById('modal-todo-export-dates');
        transferModal?.addEventListener('click', event => {
            if (event.target === transferModal) this.closeTransferModal();
        });
        dateModal?.addEventListener('click', event => {
            if (event.target === dateModal) this.closeDateModal();
        });

        this.bindModalKeyboard(transferModal, () => {
            if (dateModal && !dateModal.classList.contains('hidden')) {
                this.closeDateModal();
                return;
            }
            this.closeTransferModal();
        });
        this.bindModalKeyboard(dateModal, () => this.closeDateModal());
    }
};
// ★★★★★ 探索 TO DO 导入导出 END ★★★★★

document.addEventListener('DOMContentLoaded', () => TodoTransfer.init());
