// =========================================
// 云同步独立服务：自定义服务器 / GitHub Gist 备份恢复
// 这里只负责同步流程，真正的数据导入导出交给 Storage 处理
// =========================================

// =========================================
// 5. CLOUD SYNC (终极混合版 - 含安全防御)
// =========================================
//   - _deriveBackupKey(): 用同步主密码派生 AES-GCM 密钥
//   - _askBackupPassphrase(): 用站内弹窗索取/复用同步主密码
//   - forgetRememberedPassphrase(): 清掉本浏览器记住的同步主密码
//   - _encryptBackupPayload(): 上传前加密整个备份 data，保护 API Key / Token
//   - _decryptCloudBackup(): 恢复时识别加密备份，并用同步主密码解开
//   - resolveLocalBackupFiles(): 本地文件恢复统一解包（兼容明文 JSON / 云端加密压缩包 / .gz / Gist 分片）
//   - _uploadTextWithProgress() / _readResponseTextWithProgress(): 上传与拉取实时字节进度及网速统计
//   - _validateBackupBeforeUpload(): 上传前检查明文/密文备份结构，避免空备份覆盖云端
const CloudSync = {
    rememberPassphraseKey: 'TW_SYNC_BACKUP_PASSPHRASE_V1',
    lastBackupAtKey: 'TW_LAST_CLOUD_BACKUP_AT',
    gistSingleFileName: 'telewindy-backup.json',
    gistManifestFileName: 'telewindy-backup-manifest.json',
    gistChunkFilePrefix: 'telewindy-backup-part-',
    gistChunkSize: 4 * 1024 * 1024,
    // ★ 上传期间桌面卡片只有单行空间，这里存放独立的紧凑进度文案，普通状态切换时自动清空。
    desktopStatusOverride: '',
    _initialized: false,
    _syncInFlight: false,

    els: {
        provider: document.getElementById('sync-provider'),
        urlInput: document.getElementById('custom-url'),
        gistIdInput: document.getElementById('gist-id-input'),
        token: document.getElementById('gist-token'), // 这里填密码/Token
        status: document.getElementById('gist-status'),
        progress: document.getElementById('gist-progress'),
        groupUrl: document.getElementById('group-custom-url'),
        groupGistId: document.getElementById('group-gist-id'),
        groupGistTutorial: document.getElementById('group-gist-tutorial'),
        authLabel: document.getElementById('auth-label'),
        forgetPassphraseBtn: document.getElementById('sync-forget-passphrase'),
        passphraseModal: document.getElementById('sync-passphrase-modal'),
        passphraseTitle: document.getElementById('sync-passphrase-title'),
        passphraseDesc: document.getElementById('sync-passphrase-desc'),
        passphraseInput: document.getElementById('sync-passphrase-input'),
        passphraseConfirmWrap: document.getElementById('sync-passphrase-confirm-wrap'),
        passphraseConfirm: document.getElementById('sync-passphrase-confirm'),
        passphraseRemember: document.getElementById('sync-passphrase-remember'),
        passphraseError: document.getElementById('sync-passphrase-error'),
        passphraseForget: document.getElementById('sync-passphrase-forget'),
        passphraseCancel: document.getElementById('sync-passphrase-cancel'),
        passphraseConfirmBtn: document.getElementById('sync-passphrase-confirm-btn')
    },

    init() {
        // 恢复上次的选择
        const savedMode = localStorage.getItem('SYNC_MODE') || 'gist';
        if(this.els.provider) this.els.provider.value = savedMode;

        const savedUrl = localStorage.getItem('SYNC_CUSTOM_URL');
        if(savedUrl && this.els.urlInput) this.els.urlInput.value = savedUrl;

        const savedGistId = localStorage.getItem(CONFIG.GIST_ID_KEY);
        if(savedGistId && this.els.gistIdInput) this.els.gistIdInput.value = savedGistId;

        this.toggleMode();

        // 这个按钮只清本浏览器 localStorage，不会碰云端备份；加幂等标记避免重复绑定。
        if (!this._initialized) {
            this._initialized = true;
            this.els.forgetPassphraseBtn?.addEventListener('click', () => this.forgetRememberedPassphrase(true));
        }
    },

    // ★ 手动编辑或拉取成功后持久化 Gist ID / 私有云地址，防止恢复刷新后退回旧配置。
    updateGistId(val) {
        const trimmed = String(val || '').trim();
        if (trimmed) localStorage.setItem(CONFIG.GIST_ID_KEY, trimmed);
        else localStorage.removeItem(CONFIG.GIST_ID_KEY);
    },

    updateCustomUrl(val) {
        const trimmed = String(val || '').trim();
        if (trimmed) localStorage.setItem('SYNC_CUSTOM_URL', trimmed);
        else localStorage.removeItem('SYNC_CUSTOM_URL');
    },

    _recordLastCloudBackupAt(isoTime) {
        if (!isoTime) return;
        const ts = Date.parse(isoTime);
        if (!Number.isFinite(ts)) return;
        try { localStorage.setItem(this.lastBackupAtKey, new Date(ts).toISOString()); } catch (_) {}
    },

    _formatBackupTimeForDisplay(isoTime) {
        const ts = Date.parse(isoTime || '');
        if (!Number.isFinite(ts)) return String(isoTime || '未知时间');
        return new Date(ts).toLocaleString();
    },

    toggleMode() {
        const mode = this.els.provider.value;
        localStorage.setItem('SYNC_MODE', mode);

        if (mode === 'custom') {
            this.els.groupUrl.style.display = 'flex';
            if (this.els.groupGistTutorial) this.els.groupGistTutorial.style.display = 'none';
            this.els.groupGistId.style.display = 'none';
            this.els.authLabel.textContent = '服务器访问密码 (Secret Key)';
        } else {
            this.els.groupUrl.style.display = 'none';
            if (this.els.groupGistTutorial) this.els.groupGistTutorial.style.display = 'block';
            this.els.groupGistId.style.display = 'flex';
            this.els.authLabel.textContent = 'GitHub Token';
        }
    },

    openGistTutorial() {
        document.getElementById('gist-tutorial-modal')?.classList.remove('hidden');
    },

    closeGistTutorial(event = null) {
        // 允许点击遮罩关闭；按钮调用时没有 event，也直接关闭。
        if (event && event.target !== event.currentTarget) return;
        document.getElementById('gist-tutorial-modal')?.classList.add('hidden');
    },
    _syncDesktopStatus() {
        // 桌面云同步卡片只做快捷显示；主状态或紧凑进度一变，就顺手同步过去。
        if (typeof App !== 'undefined' && typeof App.renderDesktopCloudSyncStatus === 'function') {
            App.renderDesktopCloudSyncStatus();
        }
    },

    clearProgress(syncDesktop = true) {
        this.desktopStatusOverride = '';
        if (this.els.progress) {
            this.els.progress.textContent = '';
            this.els.progress.classList.add('hidden');
        }
        if (syncDesktop) this._syncDesktopStatus();
    },

    showStatus(msg, isError = false) {
        // ★ 切换到任何常规状态（准备、完成、报错）时自动收起第二行进度，避免残留旧传输数据。
        this.clearProgress(false);
        if(!this.els.status) return;
        this.els.status.textContent = msg;
        this.els.status.style.color = isError ? '#f92f2fff' : '#3ec444ff';
        this._syncDesktopStatus();
    },

    showUploadProgress(progressLine, desktopLine = '') {
        // ★ 设置弹窗内保留第一行原始/压缩体积详情，在第二行展示上传进度；桌面卡片只有一行，同步为紧凑进度。
        if (this.els.progress) {
            this.els.progress.textContent = progressLine;
            this.els.progress.classList.toggle('hidden', !progressLine);
        }
        this.desktopStatusOverride = desktopLine || (progressLine ? `正在上传: ${progressLine}` : '');
        this._syncDesktopStatus();
    },

    showPullProgress(progressLine) {
        // ★ 拉取采用极简紧凑单行，设置弹窗与桌面卡片直接共用同一句短文案。
        this.clearProgress(false);
        const text = `正在拉取: ${progressLine}`;
        if (this.els.status) {
            this.els.status.textContent = text;
            this.els.status.style.color = '#3ec444ff';
        }
        this._syncDesktopStatus();
    },

    _getCrypto() {
        return window.crypto && window.crypto.subtle ? window.crypto : null;
    },

    _bufferToBase64(buffer) {
        const bytes = new Uint8Array(buffer);
        const chunks = [];
        const chunkSize = 0x8000;
        for (let i = 0; i < bytes.length; i += chunkSize) {
            const chunk = bytes.subarray(i, i + chunkSize);
            chunks.push(String.fromCharCode.apply(null, chunk));
        }
        return btoa(chunks.join(''));
    },

    _base64ToBuffer(text) {
        const binary = atob(text);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes.buffer;
    },

    async _compressBackupBytes(bytes) {
        // ★ 压缩放在加密前：云端只看到 AES-GCM 密文，不会看到明文压缩包。
        if (typeof CompressionStream !== 'function') {
            return { bytes, compression: 'none' };
        }

        try {
            const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
            const buffer = await new Response(stream).arrayBuffer();
            return { bytes: new Uint8Array(buffer), compression: 'gzip' };
        } catch (e) {
            console.warn('[CloudSync] gzip compress failed, fallback to plain encrypted backup:', e);
            return { bytes, compression: 'none' };
        }
    },

    async _decompressBackupBytes(bytes, compression) {
        if (!compression || compression === 'none') return bytes;
        if (compression !== 'gzip') throw new Error('加密备份压缩格式不受支持');
        if (typeof DecompressionStream !== 'function') throw new Error('当前浏览器不支持解压这份云备份');

        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
        const buffer = await new Response(stream).arrayBuffer();
        return new Uint8Array(buffer);
    },

    async _deriveBackupKey(passphrase, saltBuffer) {
        const cryptoApi = this._getCrypto();
        if (!cryptoApi) throw new Error('当前浏览器不支持安全加密，无法加密云备份');

        const encoder = new TextEncoder();
        const baseKey = await cryptoApi.subtle.importKey(
            'raw',
            encoder.encode(passphrase),
            'PBKDF2',
            false,
            ['deriveKey']
        );

        // 云同步主密码不落库；这里用较高迭代次数，把弱密码暴力破解成本抬高一点。
        return await cryptoApi.subtle.deriveKey(
            { name: 'PBKDF2', salt: saltBuffer, iterations: 250000, hash: 'SHA-256' },
            baseKey,
            { name: 'AES-GCM', length: 256 },
            false,
            ['encrypt', 'decrypt']
        );
    },

    forgetRememberedPassphrase(showMessage = false) {
        localStorage.removeItem(this.rememberPassphraseKey);
        if (this.els.passphraseRemember) this.els.passphraseRemember.checked = false;
        if (showMessage) this.showStatus('已忘记本设备保存的同步主密码');
    },

    async _askBackupPassphrase(actionText, confirmTwice = false) {
        // 即使本设备记住了，也照样打开弹窗；只是预填密码，给用户一个确认/忘记的机会。
        return await this._openPassphraseModal(actionText, confirmTwice);
    },

    _openPassphraseModal(actionText, confirmTwice = false) {
        const modal = this.els.passphraseModal;
        if (!modal) throw new Error('同步主密码窗口没有加载完成');

        return new Promise((resolve, reject) => {
            const input = this.els.passphraseInput;
            const confirmInput = this.els.passphraseConfirm;
            const rememberInput = this.els.passphraseRemember;
            const errorBox = this.els.passphraseError;
            const confirmWrap = this.els.passphraseConfirmWrap;
            const remembered = localStorage.getItem(this.rememberPassphraseKey) || '';

            // 默认不记住；如果本浏览器已经保存过，就像网页登录框一样自动带出来。
            input.value = remembered;
            input.type = 'password';
            if (confirmInput) confirmInput.value = remembered && confirmTwice ? remembered : '';
            if (confirmInput) confirmInput.type = 'password';
            modal.querySelectorAll('.sync-passphrase-eye').forEach((icon) => {
                const iconClosed = icon.querySelector('.svg-eye-closed');
                const iconOpen = icon.querySelector('.svg-eye-open');
                if (iconClosed) iconClosed.style.display = 'inline-block';
                if (iconOpen) iconOpen.style.display = 'none';
            });
            if (rememberInput) rememberInput.checked = Boolean(remembered);
            if (errorBox) errorBox.textContent = '';
            if (confirmWrap) confirmWrap.style.display = confirmTwice ? 'flex' : 'none';
            if (this.els.passphraseTitle) this.els.passphraseTitle.textContent = actionText + '：同步主密码';
            if (this.els.passphraseDesc) {
                this.els.passphraseDesc.textContent = confirmTwice
                    ? '请输入同步主密码，本次云备份会用它加密。其他设备恢复时也要输入同一个密码。'
                    : '请输入这份云备份当时使用的同步主密码。';
            }

            const setError = (msg) => {
                if (errorBox) errorBox.textContent = msg;
            };

            const close = () => {
                modal.classList.add('hidden');
                this.els.passphraseCancel?.removeEventListener('click', onCancel);
                this.els.passphraseConfirmBtn?.removeEventListener('click', onConfirm);
                this.els.passphraseForget?.removeEventListener('click', onForget);
                modal.removeEventListener('click', onOverlayClick);
                document.removeEventListener('keydown', onKeydown);
            };

            const onCancel = () => {
                close();
                const cancelErr = new Error('已取消：未填写同步主密码');
                cancelErr.isUserCancelled = true;
                reject(cancelErr);
            };

            const onForget = () => {
                this.forgetRememberedPassphrase(false);
                input.value = '';
                if (confirmInput) confirmInput.value = '';
                setError('已忘记本设备保存的同步主密码');
                input.focus();
            };

            const onConfirm = () => {
                const passphrase = input.value || '';
                const repeated = confirmInput ? confirmInput.value || '' : '';
                if (!passphrase) {
                    setError('请填写同步主密码');
                    input.focus();
                    return;
                }
                if (confirmTwice && repeated !== passphrase) {
                    setError('两次同步主密码不一致');
                    confirmInput.focus();
                    return;
                }

                if (rememberInput?.checked) {
                    localStorage.setItem(this.rememberPassphraseKey, passphrase);
                } else {
                    localStorage.removeItem(this.rememberPassphraseKey);
                }

                close();
                resolve(passphrase);
            };

            const onOverlayClick = (event) => {
                if (event.target === modal) onCancel();
            };

            const onKeydown = (event) => {
                if (event.key === 'Escape') onCancel();
                if (event.key === 'Enter') onConfirm();
            };

            this.els.passphraseCancel?.addEventListener('click', onCancel);
            this.els.passphraseConfirmBtn?.addEventListener('click', onConfirm);
            this.els.passphraseForget?.addEventListener('click', onForget);
            modal.addEventListener('click', onOverlayClick);
            document.addEventListener('keydown', onKeydown);

            modal.classList.remove('hidden');
            setTimeout(() => input.focus(), 0);
        });
    },

    async _encryptBackupPayload(payload) {
        const cryptoApi = this._getCrypto();
        if (!cryptoApi) throw new Error('当前浏览器不支持安全加密，无法加密云备份');

        const passphrase = await this._askBackupPassphrase('上传云备份', true);
        const salt = cryptoApi.getRandomValues(new Uint8Array(16));
        const iv = cryptoApi.getRandomValues(new Uint8Array(12));
        const key = await this._deriveBackupKey(passphrase, salt.buffer);
        const sourceBytes = new TextEncoder().encode(JSON.stringify(payload.data));
        const packed = await this._compressBackupBytes(sourceBytes);
        const ciphertext = await cryptoApi.subtle.encrypt({ name: 'AES-GCM', iv }, key, packed.bytes);

        return {
            backup_at: payload.backup_at,
            app: 'TeleWindy',
            encrypted: true,
            crypto: {
                scheme: 'PBKDF2-SHA256-AES-GCM',
                version: 2,
                iterations: 250000,
                compression: packed.compression,
                source_bytes: sourceBytes.length,
                compressed_bytes: packed.bytes.length,
                salt: this._bufferToBase64(salt.buffer),
                iv: this._bufferToBase64(iv.buffer),
                ciphertext: this._bufferToBase64(ciphertext)
            }
        };
    },

    async _decryptCloudBackup(json, actionText = '恢复云备份') {
        // ★ 云端恢复与本地导入云备份均须验证主密码和密文完整性。
        if (json?.encrypted !== true) throw new Error('云恢复仅接受加密备份。旧明文备份请下载后使用本地导入。');
        if (!json.crypto || json.crypto.scheme !== 'PBKDF2-SHA256-AES-GCM') {
            throw new Error('加密备份格式不受支持');
        }

        const passphrase = await this._askBackupPassphrase(actionText);
        const saltBuffer = this._base64ToBuffer(json.crypto.salt);
        const iv = new Uint8Array(this._base64ToBuffer(json.crypto.iv));
        const ciphertext = this._base64ToBuffer(json.crypto.ciphertext);
        const key = await this._deriveBackupKey(passphrase, saltBuffer);

        try {
            const plaintext = await this._getCrypto().subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
            const unpacked = await this._decompressBackupBytes(new Uint8Array(plaintext), json.crypto.compression || 'none');
            const data = JSON.parse(new TextDecoder().decode(unpacked));
            return {
                backup_at: json.backup_at,
                app: 'TeleWindy',
                data
            };
        } catch (e) {
            if (e.message && (e.message.includes('解压') || e.message.includes('压缩格式'))) {
                throw e;
            }
            throw new Error('同步主密码错误，或备份内容已损坏');
        }
    },

    getAuth() {
        // 1. 优先读取输入框里当前填写的密码
        let val = this.els.token ? this.els.token.value.trim() : '';

        // 2. 如果输入框是空的，再去读取之前保存的设置
        if (!val) {
            val = STATE.settings.GIST_TOKEN || '';
        }

        // 3. 还是空的？那就报错
        if (!val) {
            this.showStatus('请填写访问密码 (Secret Key)', true);
            return null;
        }
        
        // --- 兼容旧版加密 Token (保持不变) ---
        if (val.startsWith('ENC_')) {
            try { val = atob(val.slice(4)); } catch (e) { return null; }
        }
        return val;
    },


    // --- 备份格式兼容：兼容“云同步格式”和“手动导出格式” ---
    _unwrapBackup(json) {
        // 云同步格式：
        // {
        //   backup_at: "...",
        //   app: "TeleWindy",
        //   data: { 真正的数据 }
        // }
        if (
            json &&
            typeof json === 'object' &&
            json.app === 'TeleWindy' &&
            json.data &&
            typeof json.data === 'object'
        ) {
            return json.data;
        }

        // 手动导出格式：本身就是真正的数据
        return json;
    },

    // --- 空备份保护：防止把 {} 或很小的空数据上传到云端 ---
    _validateBackupBeforeUpload(payload) {
        if (!payload || typeof payload !== 'object') {
            throw new Error('备份对象无效，已阻止上传');
        }

        if (payload.encrypted === true) {
            const cryptoInfo = payload.crypto || {};
            if (cryptoInfo.scheme && cryptoInfo.salt && cryptoInfo.iv && cryptoInfo.ciphertext) {
                return true;
            }
            throw new Error('加密备份结构无效，已阻止上传');
        }

        const data = this._unwrapBackup(payload);

        if (!data || typeof data !== 'object') {
            throw new Error('备份内容无效，已阻止上传');
        }

        const text = JSON.stringify(data);

        if (text === '{}' || text === '[]' || text.length < 1000) {
            throw new Error('备份疑似为空，已阻止上传，避免覆盖云端备份');
        }

        const values = Object.values(data);

        const hasUsefulContent = values.some(v => {
            if (Array.isArray(v)) return v.length > 0;
            if (v && typeof v === 'object') return Object.keys(v).length > 0;
            if (typeof v === 'string') return v.trim().length > 0;
            return false;
        });

        if (!hasUsefulContent) {
            throw new Error('备份没有有效内容，已阻止上传');
        }

        return true;
    },

    _formatBackupSize(byteLength) {
        // ★ 上传前把备份体积露出来，方便判断是不是“大包同步”把私有云链路顶断。
        const size = Number(byteLength) || 0;
        if (size < 1024) return `${size} B`;
        if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
        return `${(size / 1024 / 1024).toFixed(2)} MB`;
    },

    _formatBackupUploadStatus(payload, payloadText) {
        const uploadSize = this._formatBackupSize(new Blob([payloadText]).size);
        const cryptoInfo = payload?.crypto || {};
        if (cryptoInfo.compression === 'gzip' && cryptoInfo.source_bytes && cryptoInfo.compressed_bytes) {
            const sourceSize = this._formatBackupSize(cryptoInfo.source_bytes);
            const packedSize = this._formatBackupSize(cryptoInfo.compressed_bytes);
            return `${uploadSize}（原始 ${sourceSize}，压缩后 ${packedSize}）`;
        }
        return uploadSize;
    },

    // --- 传输进度与速度格式化（供上传 XHR 与下载流共用） ---
    _formatCompactBytes(byteLength, referenceTotal = 0) {
        const size = Math.max(0, Number(byteLength) || 0);
        const ref = Math.max(size, Number(referenceTotal) || 0);
        // ★ 大于 0.1MB 的备份统一按 M 显示（如 1.5M / 27.3M），避免传输途中单位跳变导致宽度闪烁。
        if (ref >= 100 * 1024) {
            return `${(size / 1024 / 1024).toFixed(1)}M`;
        }
        if (ref >= 1024) {
            return `${(size / 1024).toFixed(1)}K`;
        }
        return `${Math.round(size)}B`;
    },

    _formatTransferSpeed(bytesPerSec) {
        const speed = Number(bytesPerSec) || 0;
        if (!Number.isFinite(speed) || speed <= 0) return '0 KB/s';
        if (speed < 1024) return `${Math.max(1, Math.round(speed))} B/s`;
        if (speed < 1024 * 1024) return `${Math.round(speed / 1024)} KB/s`;
        return `${(speed / 1024 / 1024).toFixed(1)} MB/s`;
    },

    _formatTransferProgressText(loadedBytes, totalBytes, speedBytesPerSec) {
        const loaded = Math.max(0, Number(loadedBytes) || 0);
        const total = Math.max(0, Number(totalBytes) || 0);
        const speedText = this._formatTransferSpeed(speedBytesPerSec);
        // ★ 若服务端开了动态 gzip，流式读出的解压字节可能大于响应头 Content-Length；此时自动降级为无总大小显示。
        if (total > 0 && loaded <= total) {
            return `${this._formatCompactBytes(loaded, total)} / ${this._formatCompactBytes(total, total)}, ${speedText}`;
        }
        return `${this._formatCompactBytes(loaded)}, ${speedText}`;
    },

    _createTransferTracker(totalBytes, onReport, throttleMs = 180) {
        const startedAt = Date.now();
        const samples = [{ time: startedAt, bytes: 0 }];
        let lastReportAt = 0;

        return {
            report: (loadedBytes, force = false) => {
                if (typeof onReport !== 'function') return;
                const now = Date.now();
                if (!force && lastReportAt > 0 && (now - lastReportAt) < throttleMs) return;
                lastReportAt = now;

                const loaded = Math.max(0, Number(loadedBytes) || 0);
                samples.push({ time: now, bytes: loaded });
                // ★ 用最近 1.5 秒滑动窗口计算实时网速，跨境 VPS 卡顿或提速能立刻反映出来。
                while (samples.length > 2 && (now - samples[1].time) > 1500) {
                    samples.shift();
                }

                const anchor = samples[0];
                const elapsedSec = (now - anchor.time) / 1000;
                const speed = elapsedSec >= 0.08 ? (loaded - anchor.bytes) / elapsedSec : 0;
                const progressText = this._formatTransferProgressText(loaded, totalBytes, speed);
                onReport(progressText, { loadedBytes: loaded, totalBytes, speed });
            }
        };
    },

    async _readResponseTextWithProgress(res, onProgressText, options = {}) {
        const initialLoaded = Math.max(0, Number(options.initialLoadedBytes) || 0);
        const headerLength = Number(res.headers?.get?.('Content-Length') || res.headers?.get?.('content-length') || 0);
        const totalBytes = Math.max(0, Number(options.knownTotalBytes) || headerLength || 0);

        // ★ 兼容无 ReadableStream 的旧环境或轻量测试桩，自动回退到 res.text()。
        if (!res.body || typeof res.body.getReader !== 'function') {
            const fallbackText = await res.text();
            const fallbackSize = new Blob([fallbackText]).size;
            if (typeof onProgressText === 'function') {
                const tracker = this._createTransferTracker(totalBytes || (initialLoaded + fallbackSize), onProgressText);
                tracker.report(initialLoaded + fallbackSize, true);
            }
            return fallbackText;
        }

        const tracker = options.tracker || this._createTransferTracker(totalBytes, onProgressText);
        if (initialLoaded === 0) tracker.report(0, true);

        const reader = res.body.getReader();
        const chunks = [];
        let receivedBytes = 0;

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength) {
                chunks.push(value);
                receivedBytes += value.byteLength;
                tracker.report(initialLoaded + receivedBytes);
            }
        }

        tracker.report(initialLoaded + receivedBytes, true);

        const merged = new Uint8Array(receivedBytes);
        let offset = 0;
        for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return new TextDecoder('utf-8').decode(merged);
    },

    async _uploadTextWithProgress({ url, method = 'POST', headers = {}, bodyText = '', onProgressText, onUploadComplete }) {
        const totalBytes = new Blob([bodyText]).size;

        // ★ fetch 不支持上传字节进度；浏览器环境优先走 XMLHttpRequest，无 XHR 环境回退 fetch。
        if (typeof XMLHttpRequest !== 'function') {
            if (typeof onProgressText === 'function') {
                onProgressText(this._formatTransferProgressText(0, totalBytes, 0));
            }
            const res = await fetch(url, { method, headers, body: bodyText });
            if (typeof onProgressText === 'function') {
                onProgressText(this._formatTransferProgressText(totalBytes, totalBytes, totalBytes));
            }
            return res;
        }

        return await new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            const tracker = this._createTransferTracker(totalBytes, onProgressText);

            xhr.open(method, url, true);
            Object.entries(headers || {}).forEach(([key, val]) => {
                if (val !== undefined && val !== null) xhr.setRequestHeader(key, val);
            });

            // 先渲染初始总大小，避免慢速链路首包发出前状态区空白。
            tracker.report(0, true);

            if (xhr.upload) {
                xhr.upload.onprogress = (event) => {
                    const loaded = Math.min(event.loaded || 0, totalBytes || event.total || event.loaded || 0);
                    tracker.report(loaded);
                };
                xhr.upload.onload = () => {
                    tracker.report(totalBytes, true);
                    if (typeof onUploadComplete === 'function') onUploadComplete(totalBytes);
                };
            }

            xhr.onload = () => {
                const responseText = typeof xhr.responseText === 'string' ? xhr.responseText : '';
                resolve({
                    ok: xhr.status >= 200 && xhr.status < 300,
                    status: xhr.status,
                    statusText: xhr.statusText || '',
                    text: async () => responseText,
                    json: async () => JSON.parse(responseText)
                });
            };

            xhr.onerror = () => reject(new Error('网络请求失败，请检查服务器地址、跨域配置或网络连接'));
            xhr.ontimeout = () => reject(new Error('上传连接超时，请稍后重试'));
            xhr.onabort = () => reject(new Error('上传已取消'));

            xhr.send(bodyText);
        });
    },

    async _extractErrorMessage(res, fallbackMsg) {
        try {
            const text = await res.text();
            if (text) {
                const parsed = JSON.parse(text);
                if (parsed && (parsed.error || parsed.message)) {
                    return parsed.error || parsed.message;
                }
            }
        } catch (_) {
            // ★ 非 JSON 错误页（如 Nginx 413 / 502 HTML）忽略解析错误，返回带 HTTP 状态码的提示。
        }
        return res?.status ? `${fallbackMsg} (HTTP ${res.status})` : fallbackMsg;
    },

    // ==========================================
    // 本地文件恢复解包（支持明文 / 云端加密压缩 / .gz / Gist 多分片）
    // ==========================================
    async _readLocalFileBytes(file) {
        if (file && typeof file.arrayBuffer === 'function') {
            return new Uint8Array(await file.arrayBuffer());
        }
        return await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = (e) => resolve(new Uint8Array(e.target.result));
            reader.onerror = () => reject(new Error(`文件读取失败：${file?.name || '未知文件'}`));
            reader.readAsArrayBuffer(file);
        });
    },

    async _readLocalBackupFileItem(file) {
        const rawBytes = await this._readLocalFileBytes(file);
        let textBytes = rawBytes;
        // ★ 兼容从 VPS 服务器磁盘直接下载的 .gz 压缩备份（Gzip 魔数 0x1f 0x8b）。
        if (rawBytes.byteLength >= 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b) {
            textBytes = await this._decompressBackupBytes(rawBytes, 'gzip');
        }
        const text = new TextDecoder('utf-8').decode(textBytes).replace(/^\uFEFF/, '');
        return {
            name: String(file?.name || '').trim(),
            rawByteLength: rawBytes.byteLength,
            text
        };
    },

    _findSelectedBackupItem(items, expectedName) {
        const target = String(expectedName || '').trim();
        if (!target) return null;
        return items.find(item => item.name === target)
            || items.find(item => item.name.toLowerCase() === target.toLowerCase())
            || null;
    },

    _isGistChunkManifestObject(obj) {
        return Boolean(
            obj
            && typeof obj === 'object'
            && obj.app === 'TeleWindy'
            && obj.format === 'chunked-gist-backup'
            && Array.isArray(obj.files)
        );
    },

    _assembleLocalChunkedGistBackup(manifest, items) {
        const missingFiles = [];
        const parts = [];

        for (const fileName of manifest.files) {
            const matched = this._findSelectedBackupItem(items, fileName);
            if (!matched) {
                missingFiles.push(fileName);
            } else {
                parts.push(matched.text);
            }
        }

        if (missingFiles.length > 0) {
            throw new Error(`检测到 Gist 分片备份，缺少分片文件：${missingFiles.join('、')}。请全选清单和所有分片一起导入`);
        }

        const contentText = parts.join('');
        const contentSize = new Blob([contentText]).size;
        if (manifest.total_length && contentText.length !== manifest.total_length) {
            throw new Error('Gist 分片长度校验失败，请确认所有分片来自同一次备份');
        }
        if (manifest.total_size && contentSize !== manifest.total_size) {
            throw new Error('Gist 分片体积校验失败，请确认所有分片来自同一次备份');
        }

        try {
            return JSON.parse(contentText);
        } catch (_) {
            throw new Error('Gist 分片拼合后不是有效的 JSON 备份');
        }
    },

    async resolveLocalBackupFiles(fileList) {
        const files = Array.from(fileList || []).filter(Boolean);
        if (files.length === 0) return null;

        const items = [];
        let totalInputBytes = 0;
        for (const file of files) {
            const item = await this._readLocalBackupFileItem(file);
            totalInputBytes += item.rawByteLength;
            items.push(item);
        }

        let backupJson = null;

        if (items.length > 1) {
            // ★ 多文件导入专用于 GitHub Gist Download ZIP 解压后的“manifest + part-*”全选拼合。
            let manifestObj = null;
            const manifestByName = this._findSelectedBackupItem(items, this.gistManifestFileName);
            if (manifestByName) {
                try {
                    const parsed = JSON.parse(manifestByName.text);
                    if (this._isGistChunkManifestObject(parsed)) manifestObj = parsed;
                } catch (_) {}
            }

            if (!manifestObj) {
                for (const item of items) {
                    try {
                        const parsed = JSON.parse(item.text);
                        if (this._isGistChunkManifestObject(parsed)) {
                            manifestObj = parsed;
                            break;
                        }
                    } catch (_) {}
                }
            }

            if (!manifestObj) {
                const hasPartFile = items.some(item => item.name.startsWith(this.gistChunkFilePrefix));
                if (hasPartFile) {
                    throw new Error(`检测到 Gist 分片文件，缺少清单 ${this.gistManifestFileName}，请全选清单和所有 part 文件一起导入`);
                }
                throw new Error('一次只能导入 1 个备份文件（Gist 分片备份请同时全选 manifest 和所有 part 文件）');
            }

            backupJson = this._assembleLocalChunkedGistBackup(manifestObj, items);
        } else {
            const single = items[0];
            let parsed = null;
            try {
                parsed = JSON.parse(single.text);
            } catch (_) {
                if (single.name.startsWith(this.gistChunkFilePrefix)) {
                    throw new Error(`这是 Gist 分片备份的一部分（${single.name}），请把 ${this.gistManifestFileName} 和所有 part 文件一起全选导入`);
                }
                throw new Error('备份文件不是有效的 JSON 格式');
            }

            if (this._isGistChunkManifestObject(parsed)) {
                throw new Error(`这是 Gist 分片备份的清单文件，请把清单和所有 ${this.gistChunkFilePrefix}*.txt 分片文件一起全选导入`);
            }
            backupJson = parsed;
        }

        // ★ 云端下载的备份带有 AES-GCM 加密与 Gzip 压缩；复用站内同步主密码弹窗解密并解压。
        const unlocked = backupJson?.encrypted === true
            ? await this._decryptCloudBackup(backupJson, '从文件恢复')
            : backupJson;

        const data = this._unwrapBackup(unlocked);
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            throw new Error('导入失败：备份格式不正确');
        }

        // 与云端恢复保持一致：解开旧混淆格式的 GIST_TOKEN。
        if (data.settings && typeof data.settings === 'object' && data.settings.GIST_TOKEN) {
            data.settings = {
                ...data.settings,
                GIST_TOKEN: this._unmaskToken(data.settings.GIST_TOKEN)
            };
        }

        const decodedBytes = new Blob([JSON.stringify(data)]).size;
        return {
            data,
            encrypted: backupJson?.encrypted === true,
            chunked: items.length > 1,
            totalInputBytes,
            decodedBytes
        };
    },

    // --- 逻辑补充：混淆工具 (防GitHub扫描) ---
    _maskToken(token) {
        if (!token) return token;
        try { return btoa(token.split('').reverse().join('')); } catch (e) { return token; }
    },

    _unmaskToken(maskedToken) {
        if (!maskedToken) return maskedToken;
        if (maskedToken.startsWith('ghp_') || maskedToken.startsWith('github_pat_')) return maskedToken;
        try { return atob(maskedToken).split('').reverse().join(''); } catch (e) { return maskedToken; }
    },
    // ---------------------------------------

    // 辅助：准备上传的数据
    async _preparePayload() {
        const originalData = await Storage.exportAllForBackup();
        const dataToUpload = JSON.parse(JSON.stringify(originalData));

        const payload = {
            backup_at: new Date().toISOString(),
            app: "TeleWindy",
            data: dataToUpload
        };

        return await this._encryptBackupPayload(payload);
    },

    // --- 主入口 ---
    async updateBackup() {
        if (this._syncInFlight) {
            this.showStatus('已有云同步任务正在进行，请稍候...');
            return;
        }
        this._syncInFlight = true;
        try {
            const mode = this.els.provider.value;
            if (mode === 'custom') await this._uploadToCustom();
            else await this._uploadToGist();
        } finally {
            this._syncInFlight = false;
        }
    },

    // ==========================================
    // 🔍 伟大的自动查找功能 (Gist 专用)
    // ==========================================
    async findBackup() {
        // 1. 获取 Token (复用现有的安全获取逻辑)
        const token = this.getAuth();
        if (!token) return; // 如果没填 Token，getAuth 会自动提示

        this.showStatus('🔍 正在去 GitHub 翻箱倒柜...');
        
        try {
            // 2. 请求 Gist 列表（禁浏览器缓存，确保看到最新更新时间）
            const res = await fetch('https://api.github.com/gists', {
                cache: 'no-store',
                headers: { Authorization: `token ${token}` }
            });
            
            if (!res.ok) throw new Error(`连接 GitHub 失败 (${res.status})`);

            const gists = await res.json();
            
            // 3. 匹配描述并按 updated_at 降序选最新一个；若存在多个同名备份则明确提醒。
            const matches = (Array.isArray(gists) ? gists : [])
                .filter(g => g && g.description === "TeleWindy Backup")
                .sort((a, b) => Date.parse(b.updated_at || b.created_at || 0) - Date.parse(a.updated_at || a.created_at || 0));
            const backup = matches[0];

            if (backup) {
                // 4. 找到了！填入 ID 并保存
                this.els.gistIdInput.value = backup.id;
                this.updateGistId(backup.id);
                const multiTip = matches.length > 1 ? `（发现 ${matches.length} 个同名备份，已自动选用最新更新的一个）` : '';
                this.showStatus(`✅ 找到啦！ID: ${backup.id.slice(0, 8)}...${multiTip}`);
            } else {
                // 5. 没找到
                this.showStatus('⚠️ 没找到名为 "TeleWindy..." 的备份', true);
            }
        } catch (e) {
            this.showStatus('❌ 查找出错: ' + e.message, true);
        }
    },

    async restoreBackup() {
        if (this._syncInFlight) {
            this.showStatus('已有云同步任务正在进行，请稍候...');
            return;
        }

        // --- 1. 在这里插入防手抖代码 ---
        if (!confirm('即将从云端拉取旧数据覆盖当前数据，确认覆盖吗？')) {
            this.showStatus('操作已取消');
            return;
        }
        // -----------------------------

        // 恢复前先尝试获取密码，避免空密码去请求
        const auth = this.getAuth();
        if(!auth) return;

        const mode = this.els.provider.value;
        let backupDataJSON = null;
        this._syncInFlight = true;

        try {
            if (mode === 'custom') {
                backupDataJSON = await this._fetchFromCustom(auth);
            } else {
                backupDataJSON = await this._fetchFromGist(auth);
            }

            // ★ 时间戳防呆：云端备份外层明文带有 backup_at，若早于本机上次同步时间则弹二次确认展示两边时间，防止旧缓存或旧设备覆盖新数据。
            const cloudBackupAt = backupDataJSON?.backup_at || '';
            const localLastBackupAt = localStorage.getItem(this.lastBackupAtKey) || '';
            const cloudTs = Date.parse(cloudBackupAt);
            const localTs = Date.parse(localLastBackupAt);
            if (Number.isFinite(cloudTs) && Number.isFinite(localTs) && cloudTs < localTs) {
                const proceedOlder = confirm(
                    `⚠️ 检测到云端备份较旧！\n\n` +
                    `云端备份时间：${this._formatBackupTimeForDisplay(cloudBackupAt)}\n` +
                    `本机上次同步：${this._formatBackupTimeForDisplay(localLastBackupAt)}\n\n` +
                    `确认仍要用这份较旧的云端备份覆盖当前数据吗？`
                );
                if (!proceedOlder) {
                    this.showStatus('已取消恢复较旧的云端备份');
                    return;
                }
            }

            const unlockedBackup = await this._decryptCloudBackup(backupDataJSON);
            const data = this._unwrapBackup(unlockedBackup);

            if (data && typeof data === 'object') {
                await this._safeRestore(data, unlockedBackup?.backup_at || cloudBackupAt);
            } else {
                throw new Error('数据格式不正确');
            }
        } catch (e) {
            this.showStatus('恢复出错: ' + e.message, true);
        } finally {
            this._syncInFlight = false;
        }
    },

    // --- 逻辑补充：安全恢复 (防内存溢出) ---
    async _safeRestore(data, backupAt = '') {
        // 1. 解密配置里的 Token
        if (data.settings && data.settings.GIST_TOKEN) {
            data.settings.GIST_TOKEN = this._unmaskToken(data.settings.GIST_TOKEN);
        }

        // ★ 同步地址等设备设置保存在 localStorage，恢复只替换 IndexedDB；落盘后已冻结当前页写入，尽快刷新应用最新数据。
        try {
            await Storage.importFromBackup(data);
            if (backupAt) this._recordLastCloudBackupAt(backupAt);
            
            this.showStatus('恢复成功！即将刷新页面...');
            setTimeout(() => location.reload(), 500);

        } catch (e) {
            if (e.name === 'QuotaExceededError') throw new Error('空间不足，恢复已取消，原数据已保留');
            throw e;
        }
    },

    // ==========================================
    // 具体的网络请求逻辑
    // ==========================================
    
    // 1. 自定义服务器上传
    async _uploadToCustom() {
        const password = this.getAuth();
        if (!password) return;
        const url = this.els.urlInput.value.trim();
        if (!url) return this.showStatus('请输入服务器地址', true);

        localStorage.setItem('SYNC_CUSTOM_URL', url);
        this.showStatus('正在准备备份数据...');

        try {
            const payload = await this._preparePayload();
            this._validateBackupBeforeUpload(payload);
            const payloadText = JSON.stringify(payload);
            const payloadSize = this._formatBackupUploadStatus(payload, payloadText);
            this.showStatus(`正在上传到私有云... 备份体积 ${payloadSize}`);

            const res = await this._uploadTextWithProgress({
                url,
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${password}`,
                    'Content-Type': 'application/json'
                },
                bodyText: payloadText,
                onProgressText: (progressText) => {
                    this.showUploadProgress(progressText, `正在上传: ${progressText}`);
                },
                onUploadComplete: (totalBytes) => {
                    const totalShort = this._formatCompactBytes(totalBytes, totalBytes);
                    this.showUploadProgress(`${totalShort} / ${totalShort}, 等待服务器响应...`, `正在上传: ${totalShort} / ${totalShort}...`);
                }
            });

            if (res.ok) {
                this._recordLastCloudBackupAt(payload.backup_at);
                this.showStatus('私有云同步成功！' + new Date().toLocaleTimeString());
            } else {
                throw new Error(await this._extractErrorMessage(res, '上传失败'));
            }
        } catch (e) {
            this.showStatus(e.message, true);
        }
    },

    // 2. 自定义服务器下载
    async _fetchFromCustom(password) {
        const url = this.els.urlInput.value.trim();
        if (!url) throw new Error('请输入服务器地址');
        this.showStatus('正在连接私有云...');
        const startedAt = Date.now();
        // ★ 显式禁用 HTTP 缓存，防止浏览器或移动端 WebView 返回旧的私有云缓存包。
        const res = await fetch(url, {
            method: 'GET',
            cache: 'no-store',
            headers: { 'Authorization': `Bearer ${password}` }
        });
        if (!res.ok) throw new Error(await this._extractErrorMessage(res, '拉取失败'));
        this.updateCustomUrl(url);

        // ★ 流式读取实时展示已下载体积与网速，区分“跨境下载慢”和“下载后本地解析慢”。
        const text = await this._readResponseTextWithProgress(res, (progressText) => {
            this.showPullProgress(progressText);
        });
        const sizeText = this._formatBackupSize(new Blob([text]).size);
        const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
        this.showStatus(`私有云已下载 ${sizeText}，耗时 ${seconds}s，正在解析...`);
        return JSON.parse(text);
    },

    async _readGistFileContent(file, token = '', progressOptions = null) {
        // Gist API 大文件会 truncated；分片恢复和旧版单文件恢复统一从这里兜底读取 raw_url。
        if (!file) throw new Error('Gist 备份文件不存在');
        if (file.truncated && file.raw_url) {
            const res = await fetch(file.raw_url, { cache: 'no-store' });
            if (!res.ok) throw new Error('读取 Gist 原始文件失败');
            if (progressOptions && typeof progressOptions.onProgressText === 'function') {
                return await this._readResponseTextWithProgress(res, progressOptions.onProgressText, progressOptions);
            }
            return await res.text();
        }
        const inlineContent = file.content || '';
        if (progressOptions && progressOptions.tracker) {
            const inlineBytes = new Blob([inlineContent]).size;
            progressOptions.tracker.report((progressOptions.initialLoadedBytes || 0) + inlineBytes);
        }
        return inlineContent;
    },

    _isTeleWindyGistBackupFile(fileName) {
        return fileName === this.gistSingleFileName
            || fileName === this.gistManifestFileName
            || fileName.startsWith(this.gistChunkFilePrefix);
    },

    _buildGistBackupFiles(contentText, currentFiles = {}) {
        const files = {};
        const contentSize = new Blob([contentText]).size;
        const currentNames = Object.keys(currentFiles || {});

        // 小备份继续用老格式，避免普通用户的 Gist 里突然多出一堆分片文件。
        if (contentSize <= this.gistChunkSize) {
            files[this.gistSingleFileName] = { content: contentText };
            currentNames
                .filter(name => name === this.gistManifestFileName || name.startsWith(this.gistChunkFilePrefix))
                .forEach(name => { files[name] = null; });
            return { files, chunked: false, chunkCount: 1 };
        }

        const chunks = [];
        for (let i = 0; i < contentText.length; i += this.gistChunkSize) {
            chunks.push(contentText.slice(i, i + this.gistChunkSize));
        }

        const chunkFileNames = chunks.map((_, index) => {
            return `${this.gistChunkFilePrefix}${String(index + 1).padStart(3, '0')}.txt`;
        });
        const manifest = {
            app: 'TeleWindy',
            format: 'chunked-gist-backup',
            version: 1,
            created_at: new Date().toISOString(),
            total_size: contentSize,
            total_length: contentText.length,
            chunk_size: this.gistChunkSize,
            files: chunkFileNames
        };

        files[this.gistManifestFileName] = { content: JSON.stringify(manifest, null, 2) };
        chunks.forEach((chunk, index) => {
            files[chunkFileNames[index]] = { content: chunk };
        });

        // 新分片上传时删除旧单文件和多余旧分片，防止恢复读到过期残片。
        currentNames
            .filter(name => this._isTeleWindyGistBackupFile(name) && !chunkFileNames.includes(name) && name !== this.gistManifestFileName)
            .forEach(name => { files[name] = null; });

        return { files, chunked: true, chunkCount: chunks.length };
    },

    async _fetchGist(token, gistId) {
        const res = await fetch(`https://api.github.com/gists/${gistId}`, {
            cache: 'no-store',
            headers: { Authorization: `token ${token}` }
        });
        if (!res.ok) throw new Error('Gist 未找到');
        return await res.json();
    },

    async _parseChunkedGistBackup(gist, token) {
        const manifestText = await this._readGistFileContent(gist.files[this.gistManifestFileName], token);
        const manifest = JSON.parse(manifestText);
        if (manifest.app !== 'TeleWindy' || manifest.format !== 'chunked-gist-backup' || !Array.isArray(manifest.files)) {
            throw new Error('Gist 分片备份清单格式不正确');
        }

        const totalSize = Math.max(0, Number(manifest.total_size) || 0);
        const tracker = this._createTransferTracker(totalSize, (progressText) => {
            this.showPullProgress(progressText);
        });

        const parts = [];
        let loadedBytes = 0;
        for (const fileName of manifest.files) {
            const partFile = gist.files[fileName];
            if (!partFile) throw new Error(`Gist 备份分片缺失：${fileName}`);
            const partText = await this._readGistFileContent(partFile, token, {
                knownTotalBytes: totalSize,
                initialLoadedBytes: loadedBytes,
                tracker,
                onProgressText: (progressText) => this.showPullProgress(progressText)
            });
            parts.push(partText);
            loadedBytes += new Blob([partText]).size;
        }
        tracker.report(loadedBytes, true);

        const contentText = parts.join('');
        const contentSize = new Blob([contentText]).size;
        if (manifest.total_length && contentText.length !== manifest.total_length) {
            throw new Error('Gist 分片长度校验失败');
        }
        if (manifest.total_size && contentSize !== manifest.total_size) {
            throw new Error('Gist 分片体积校验失败');
        }
        return JSON.parse(contentText);
    },
    // 3. Gist 上传
    async _uploadToGist() {
        const token = this.getAuth();
        if (!token) return;
        const gistId = this.els.gistIdInput.value.trim();
        this.showStatus('正在连接 GitHub...');

        try {
            const currentGist = gistId ? await this._fetchGist(token, gistId) : null;
            const contentData = await this._preparePayload();
            this._validateBackupBeforeUpload(contentData);
            const contentText = JSON.stringify(contentData);
            const gistFiles = this._buildGistBackupFiles(contentText, currentGist?.files || {});
            const chunkText = gistFiles.chunked ? `，分片 ${gistFiles.chunkCount} 个` : '';
            this.showStatus(`正在上传到 GitHub... 备份体积 ${this._formatBackupUploadStatus(contentData, contentText)}${chunkText}`);

            const payload = {
                description: "TeleWindy Backup", 
                files: gistFiles.files
            };

            let url = 'https://api.github.com/gists';
            let method = 'POST';
            if (gistId) {
                url += `/${gistId}`;
                method = 'PATCH';
            }

            const gistPayloadText = JSON.stringify(payload);
            const res = await this._uploadTextWithProgress({
                url,
                method,
                headers: {
                    Authorization: `token ${token}`,
                    'Content-Type': 'application/json'
                },
                bodyText: gistPayloadText,
                onProgressText: (progressText) => {
                    this.showUploadProgress(progressText, `正在上传: ${progressText}`);
                },
                onUploadComplete: (totalBytes) => {
                    const totalShort = this._formatCompactBytes(totalBytes, totalBytes);
                    this.showUploadProgress(`${totalShort} / ${totalShort}, 等待 GitHub 响应...`, `正在上传: ${totalShort} / ${totalShort}...`);
                }
            });

            if (res.ok) {
                const json = await res.json();
                if (json.id) {
                    this.els.gistIdInput.value = json.id;
                    this.updateGistId(json.id);
                }
                this._recordLastCloudBackupAt(contentData.backup_at);
                this.showStatus(`GitHub 同步成功！${chunkText} ` + new Date().toLocaleTimeString());
            } else {
                throw new Error(await this._extractErrorMessage(res, 'Gist 请求失败'));
            }
        } catch (e) {
            this.showStatus(e.message, true);
        }
    },
    // 4. Gist 下载
    async _fetchFromGist(token) {
        const gistId = this.els.gistIdInput.value.trim();
        if (!gistId) throw new Error('需填写 Gist ID');
        
        this.showStatus('正在从 GitHub 拉取...');
        const json = await this._fetchGist(token, gistId);
        // ★ 拉取验证有效后立即持久化当前 Gist ID，防止刷新后退回旧 ID。
        this.updateGistId(gistId);

        if (json.files[this.gistManifestFileName]) {
            return await this._parseChunkedGistBackup(json, token);
        }

        const file = json.files[this.gistSingleFileName];
        const knownSize = Math.max(0, Number(file?.size) || 0);
        const content = await this._readGistFileContent(file, token, {
            knownTotalBytes: knownSize,
            onProgressText: (progressText) => this.showPullProgress(progressText)
        });
        return JSON.parse(content);
    }
};

// 核心修复：HTML 里的 onclick="CloudSync.xxx()" 需要能从 window 找到云同步对象（初始化统一交由 UI.init() 执行，避免重复绑定）
window.CloudSync = CloudSync;
