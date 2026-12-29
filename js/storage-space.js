// =========================================
// 存储空间管理：统计现有 IndexedDB 数据，按联系人清理聊天原图
// =========================================
const StorageSpace = {
    colors: ['#8b75df', '#70b9d2', '#efad78', '#80bf9d', '#d39ab9', '#baa76b'],
    labels: ['聊天图片', '聊天文字', '其他图片', '其他文字', '设置及其他', '兴趣论坛'],
    selectedSlice: null,
    scanning: false,
    rescanRequested: false,
    saving: false,

    // ★ 统一按 JSON 文本字节估算：饼图各项之和与顶部总数保持同一口径。
    bytes(value) {
        const json = JSON.stringify(value);
        return json === undefined ? 0 : new Blob([json]).size;
    },

    formatBytes(bytes) {
        if (!bytes) return '0 B';
        if (bytes < 1024) return `${bytes} B`;
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
        return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    },

    // ★ 只统计内嵌图片字符串；远程 URL 和应用自带的 assets 文件不占这份数据库空间。
    imageBytes(value) {
        if (typeof value === 'string') {
            return /^data:image\//i.test(value) ? this.bytes(value) : 0;
        }
        if (Array.isArray(value)) return value.reduce((sum, item) => sum + this.imageBytes(item), 0);
        if (!value || typeof value !== 'object') return 0;
        return Object.values(value).reduce((sum, item) => sum + this.imageBytes(item), 0);
    },

    contactImageBytes(contact) {
        return (contact.history || []).reduce((sum, message) => sum + this.imageBytes(message.images), 0);
    },

    // ★ 老数据无需迁移：直接遍历已有 objectStore；联系人消息单独拆成聊天图片和聊天文字。
    async scan() {
        const totals = [0, 0, 0, 0, 0, 0];
        const db = await DB.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(DB.storeName, 'readonly');
            const request = tx.objectStore(DB.storeName).openCursor();
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) return;
                const value = cursor.value;
                const recordBytes = this.bytes(value);
                // ★ 论坛专用键单列，不再计入其他文字或图片。
                if (String(cursor.key).startsWith('TW_FORUM_V1:')) {
                    totals[5] += recordBytes;
                } else if (cursor.key === CONFIG.STORAGE_KEY && Array.isArray(value)) {
                    let messageBytes = 0;
                    let otherImages = 0;
                    value.forEach(contact => {
                        (contact.history || []).forEach(message => {
                            const size = this.bytes(message);
                            const imageSize = Math.min(size, this.imageBytes(message.images));
                            totals[0] += imageSize;
                            totals[1] += size - imageSize;
                            messageBytes += size;
                        });
                        const metadata = { ...contact, history: null };
                        otherImages += this.imageBytes(metadata);
                    });
                    totals[2] += otherImages;
                    totals[3] += Math.max(0, recordBytes - messageBytes - otherImages);
                } else {
                    const imageSize = Math.min(recordBytes, this.imageBytes(value));
                    totals[2] += imageSize;
                    const rest = recordBytes - imageSize;
                    if (cursor.key === CONFIG.SETTINGS_KEY || cursor.key === CONFIG.DESKTOP_ACTIVITY_KEY || cursor.key === CONFIG.STORAGE_REV_KEY || cursor.key === CONFIG.MOMENTS_SETTINGS_KEY) totals[4] += rest;
                    else totals[3] += rest;
                }
                cursor.continue();
            };
            request.onerror = () => { db.close?.(); reject(request.error); };
            tx.onerror = () => { db.close?.(); reject(tx.error); };
            tx.onabort = () => { db.close?.(); reject(tx.error || new Error('存储统计事务已取消')); };
            tx.oncomplete = () => { db.close?.(); resolve(totals); };
        });
    },

    async open() {
        if (this.scanning) {
            this.rescanRequested = true;
            return;
        }
        this.scanning = true;
        this.selectedSlice = null;
        document.getElementById('storage-space-total').textContent = '正在统计 IndexedDB 数据…';
        try {
            this.totals = await this.scan();
            this.renderChart();
        } catch (error) {
            document.getElementById('storage-space-total').textContent = '统计失败，请稍后重试';
            throw error;
        } finally {
            this.scanning = false;
            // ★ 清理恰好遇到旧统计未结束时，再读一次刚保存的数据。
            if (this.rescanRequested) {
                this.rescanRequested = false;
                this.open().catch(error => console.warn('[存储空间管理] 重新统计失败:', error));
            }
        }
    },

    renderChart() {
        const totals = this.totals || [0, 0, 0, 0, 0];
        const total = totals.reduce((sum, value) => sum + value, 0);
        document.getElementById('storage-space-total').textContent = `当前 IndexedDB 数据约 ${this.formatBytes(total)}`;
        const chart = document.getElementById('storage-space-chart');
        const legend = document.getElementById('storage-space-legend');
        chart.textContent = '';
        legend.textContent = '';
        if (!total) {
            chart.textContent = '暂无已保存数据';
            chart.classList.add('storage-space-chart-empty');
            return;
        }
        chart.classList.remove('storage-space-chart-empty');
        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('viewBox', '0 0 220 220');
        svg.setAttribute('aria-hidden', 'true');
        const visibleSlices = totals.filter(size => size > 0).length;
        let offset = 0;
        totals.forEach((size, index) => {
            if (!size) return;
            const length = size / total * 100;
            // ★ 每段两端各留半份空隙；极小扇区按自身比例缩小空隙，避免整段消失。
            const gap = visibleSlices > 1 ? Math.min(1.2, length * 0.45) : 0;
            const drawnLength = length - gap;
            const circle = document.createElementNS(svgNS, 'circle');
            circle.setAttribute('cx', '110');
            circle.setAttribute('cy', '110');
            circle.setAttribute('r', '82');
            circle.setAttribute('fill', 'none');
            circle.setAttribute('stroke', this.colors[index]);
            // ★ 圆环外缘为 82 + 17 = 99，完整落在 220 的 viewBox 内，桌面端不会溢出卡片。
            circle.setAttribute('stroke-width', '34');
            circle.setAttribute('stroke-dasharray', `${drawnLength} ${100 - drawnLength}`);
            circle.setAttribute('stroke-dashoffset', String(-(offset + gap / 2)));
            circle.setAttribute('pathLength', '100');
            circle.setAttribute('transform', 'rotate(-90 110 110)');
            circle.dataset.storageSlice = String(index);
            circle.classList.add('storage-space-slice');
            svg.appendChild(circle);
            offset += length;
        });
        chart.appendChild(svg);
        totals.forEach((size, index) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'storage-space-legend-item';
            button.dataset.storageSlice = String(index);
            button.setAttribute('aria-pressed', 'false');
            const swatch = document.createElement('span');
            swatch.className = 'storage-space-swatch';
            swatch.style.backgroundColor = this.colors[index];
            const label = document.createElement('span');
            label.textContent = this.labels[index];
            const amount = document.createElement('strong');
            amount.textContent = this.formatBytes(size);
            button.append(swatch, label, amount);
            legend.appendChild(button);
        });
        this.updateSelection();
    },

    updateSelection() {
        document.querySelectorAll('#storage-space-chart [data-storage-slice], #storage-space-legend [data-storage-slice]').forEach(item => {
            const active = this.selectedSlice === Number(item.dataset.storageSlice);
            item.classList.toggle('storage-space-selected', active);
            item.classList.toggle('storage-space-muted', this.selectedSlice !== null && !active);
            if (item.tagName === 'BUTTON') item.setAttribute('aria-pressed', String(active));
        });
    },

    closeModal(force = false) {
        if (this.saving && !force) return;
        const modal = document.getElementById('storage-space-clean-modal');
        modal.classList.add('hidden');
        modal.setAttribute('aria-hidden', 'true');
    },

    openModal() {
        const list = document.getElementById('storage-space-contact-list');
        list.textContent = '';
        const contacts = STATE.contacts || [];
        if (!contacts.length) list.textContent = '暂无联系人';
        contacts.forEach(contact => {
            const size = this.contactImageBytes(contact);
            const row = document.createElement('label');
            row.className = 'storage-space-contact-row';
            const avatar = document.createElement(/^(data:|https?:)/i.test(contact.avatar || '') ? 'img' : 'span');
            avatar.className = 'storage-space-contact-avatar';
            if (avatar.tagName === 'IMG') avatar.src = contact.avatar;
            else avatar.textContent = contact.avatar || '💬';
            const name = document.createElement('span');
            name.className = 'storage-space-contact-name';
            name.textContent = `${contact.name || '未命名角色'}（${this.formatBytes(size)}）`;
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.value = String(contact.id);
            checkbox.dataset.imageBytes = String(size);
            // ★ 旧记录若保存的是远程图片地址，占用显示 0 B，但仍可清理图片气泡。
            checkbox.disabled = !(contact.history || []).some(message => Array.isArray(message.images) && message.images.length);
            row.append(avatar, name, checkbox);
            list.appendChild(row);
        });
        this.updateConfirm();
        const modal = document.getElementById('storage-space-clean-modal');
        modal.classList.remove('hidden');
        modal.setAttribute('aria-hidden', 'false');
    },

    updateConfirm() {
        const selected = document.querySelectorAll('#storage-space-contact-list input:checked');
        const button = document.getElementById('storage-space-clean-confirm');
        button.disabled = !selected.length || this.saving;
        const amount = [...selected].reduce((sum, input) => sum + Number(input.dataset?.imageBytes || 0), 0);
        button.textContent = selected.length ? `确认清理（${selected.length} 位 · ${this.formatBytes(amount)}）` : '确认清理';
    },

    async cleanSelected() {
        if (this.saving) return;
        const ids = new Set([...document.querySelectorAll('#storage-space-contact-list input:checked')].map(input => input.value));
        if (!ids.size) return;
        // ★ 二次确认放在写库前；取消时保留勾选和弹窗，原图也完全不动。
        const imageBytes = STATE.contacts
            .filter(contact => ids.has(String(contact.id)))
            .reduce((sum, contact) => sum + this.contactImageBytes(contact), 0);
        const confirmed = window.confirm(
            `确定清理已选 ${ids.size} 位联系人的聊天图片吗？\n预计清理约 ${this.formatBytes(imageBytes)}。\n\n原图清理后无法在聊天中恢复；消息占位符和已有文字描述会保留。`
        );
        if (!confirmed) return;
        this.saving = true;
        this.updateConfirm();
        try {
            // ★ 先生成新联系人记录，写入成功后才替换内存；失败时原图仍留在聊天里。
            const nextContacts = STATE.contacts.map(contact => {
                if (!ids.has(String(contact.id))) return contact;
                return {
                    ...contact,
                    history: (contact.history || []).map(message => {
                        if (!Array.isArray(message.images) || !message.images.length) return message;
                        return { ...message, imageSlotCount: Math.max(message.imageSlotCount || 0, message.images.length), images: null, isImageExpired: true };
                    })
                };
            });
            // ★ 走版本世代锁写入并广播给其他窗口，防止旧窗口后续发消息把刚清理的原图重新写回数据库。
            if (typeof Storage !== 'undefined' && typeof Storage._saveGuarded === 'function') {
                const saveRes = await Storage._saveGuarded(
                    CONFIG.STORAGE_KEY,
                    () => nextContacts,
                    (latest) => { if (Array.isArray(latest)) STATE.contacts = latest; },
                    { throwOnConflict: true }
                );
                if (saveRes?.conflict) return;
            } else {
                await DB.set(CONFIG.STORAGE_KEY, nextContacts);
            }
            STATE.contacts = nextContacts;
            this.closeModal(true);
            const current = nextContacts.find(contact => String(contact.id) === String(STATE.currentContactId));
            if (current && ids.has(String(current.id))) UI.renderChatHistory(current, false, true);
            if (typeof Toast !== 'undefined') Toast.show('聊天图片已清理');
            this.open().catch(error => console.warn('[存储空间管理] 清理后统计失败:', error));
        } catch (error) {
            console.error('[存储空间管理] 清理图片失败:', error);
            if (error?.code !== 'STALE_TAB_CONFLICT' && typeof Toast !== 'undefined') {
                Toast.show('清理失败，原图已保留');
            }
        } finally {
            this.saving = false;
            this.updateConfirm();
        }
    },

    bind() {
        document.getElementById('explore-storage-space-btn')?.addEventListener('click', () => UI.switchView('storage-space'));
        document.getElementById('storage-space-back-btn')?.addEventListener('click', () => UI.switchView(App.getReturnView('storage-space', 'explore')));
        document.getElementById('storage-space-clean-images-btn')?.addEventListener('click', () => this.openModal());
        document.getElementById('storage-space-clean-cancel')?.addEventListener('click', () => this.closeModal());
        document.getElementById('storage-space-clean-confirm')?.addEventListener('click', () => this.cleanSelected());
        document.getElementById('storage-space-contact-list')?.addEventListener('change', () => this.updateConfirm());
        document.getElementById('storage-space-clean-modal')?.addEventListener('click', event => {
            if (event.target.id === 'storage-space-clean-modal') this.closeModal();
        });
        document.getElementById('storage-space-chart')?.addEventListener('click', event => {
            const target = event.target.closest('[data-storage-slice]');
            this.selectedSlice = target ? Number(target.dataset.storageSlice) : null;
            this.updateSelection();
        });
        document.getElementById('storage-space-legend')?.addEventListener('click', event => {
            const target = event.target.closest('[data-storage-slice]');
            if (!target) return;
            this.selectedSlice = Number(target.dataset.storageSlice);
            this.updateSelection();
        });
        document.addEventListener('click', event => {
            if (this.selectedSlice === null || event.target.closest('#storage-space-chart, #storage-space-legend')) return;
            this.selectedSlice = null;
            this.updateSelection();
        });
    }
};

StorageSpace.bind();
