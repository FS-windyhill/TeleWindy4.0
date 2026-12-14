// =========================================
// CHAT IMAGES (私聊 / 群聊共用图片规则)
// 每张图片保留独立气泡和描述；原图按实际张数保留，文字描述不随清理删除。
// =========================================
const ChatImages = {
    limit: 3,
    list(value) {
        return (Array.isArray(value) ? value : value ? [value] : []).filter(image => typeof image === 'string' && image);
    },
    display(message) {
        const images = this.list(message.images);
        if (!images.length) return message.isImageExpired ? 'expired' : null;
        return message.isImageExpired ? [...images, 'expired'] : images.length === 1 ? images[0] : images;
    },
    blocks(value) {
        return this.list(value).map(url => ({ type: 'image_url', image_url: { url } }));
    },
    // ★ 只在选图时处理一次。预览、入库、重生成和模型请求共用这个结果。
    async prepare(file, read) {
        const minBytes = 512 * 1024;
        const longSide = 2560;
        // ★ 保留动画及其它编码。WebP 和 PNG 只在确认是静态图后才走画布。
        if (file.size < minBytes || !/^image\/(jpeg|png|webp)$/.test(file.type) ||
            typeof document === 'undefined' || !file.slice) return read(file);
        const source = URL.createObjectURL(file);
        let canvas;
        try {
            if (file.type !== 'image/jpeg' && !await this.isStillImage(file)) return read(file);
            const image = new Image();
            image.src = source;
            await image.decode();
            const scale = Math.min(1, longSide / Math.max(image.naturalWidth, image.naturalHeight));
            canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
            canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
            const context = canvas.getContext('2d');
            context.imageSmoothingQuality = 'high';
            context.drawImage(image, 0, 0, canvas.width, canvas.height);
            const type = file.type === 'image/jpeg' ? 'image/jpeg' : 'image/webp';
            const compressed = await new Promise(resolve => canvas.toBlob(resolve, type, 0.92));
            return read(compressed?.size && compressed.size < file.size ? compressed : file);
        } catch {
            return read(file);
        } finally {
            if (canvas) canvas.width = canvas.height = 0;
            URL.revokeObjectURL(source);
        }
    },
    async isStillImage(file) {
        const head = await file.slice(0, 64 * 1024).arrayBuffer();
        const view = new DataView(head);
        if (file.type === 'image/webp') {
            if (view.byteLength < 21) return false;
            return view.getUint32(12) !== 0x56503858 || !(view.getUint8(20) & 0x02); // VP8X 动画位
        }
        // ★ APNG 的 acTL 必须在第一段 IDAT 前。超出头部读取范围时保守地保留原图。
        for (let offset = 8; offset + 8 <= view.byteLength;) {
            const type = view.getUint32(offset + 4);
            if (type === 0x6163544c) return false; // acTL
            if (type === 0x49444154) return true; // IDAT
            offset += view.getUint32(offset) + 12;
        }
        return false;
    },
    // ★ 从最新消息倒数，组内也先清最早的图；不改描述、气泡 key 和隐藏状态。
    prune(history) {
        let remaining = this.limit, changed = false;
        for (let i = history.length - 1; i >= 0; i--) {
            const message = history[i], images = this.list(message.images);
            if (!images.length) continue;
            const keep = Math.min(remaining, images.length);
            remaining -= keep;
            if (keep === images.length) continue;
            // ★ null 占住被清理的图片位置，防止第二张的描述或 key 移到第一张。
            message.imageSlotCount = Math.max(message.imageSlotCount || 0, message.images.length);
            const slots = [...message.images];
            let remove = images.length - keep;
            for (let index = 0; index < slots.length && remove; index++) {
                if (slots[index]) { slots[index] = null; remove--; }
            }
            message.images = keep ? slots : null;
            message.isImageExpired = true;
            changed = true;
        }
        return changed;
    },
    // ★ 超量整批拒绝，避免用户以为所有选中的图片都会发送。
    async append(current, files, read) {
        const selected = Array.from(files || []);
        if (current.length + selected.length > this.limit) throw new Error('每次最多发送 3 张图片，请重新选择。');
        if (selected.some(file => !file.type.startsWith('image/'))) throw new Error('请选择图片文件。');
        const result = [];
        for (const file of selected) result.push(await this.prepare(file, read));
        return [...current, ...result];
    },
    preview(container, images, remove) {
        container.replaceChildren();
        container.classList.add('chat-images-preview');
        images.forEach((src, index) => {
            const frame = document.createElement('div');
            const image = document.createElement('img');
            const button = document.createElement('button');
            frame.className = 'chat-images-preview-frame';
            image.src = src;
            image.alt = `待发送图片 ${index + 1}`;
            button.type = 'button';
            button.textContent = '×';
            button.setAttribute('aria-label', `移除图片 ${index + 1}`);
            button.onclick = () => remove(index);
            frame.append(image, button);
            container.append(frame);
        });
        if (images.length) {
            const count = document.createElement('span');
            count.className = 'chat-images-count';
            count.textContent = `${images.length}/${this.limit}`;
            count.setAttribute('aria-label', `已选 ${images.length} 张，最多 ${this.limit} 张`);
            container.append(count);
        }
        container.style.display = images.length ? 'flex' : 'none';
    }
};

// ★ Node 回归测试复用浏览器中的同一套规则。
if (typeof module !== 'undefined' && module.exports) module.exports = ChatImages;
