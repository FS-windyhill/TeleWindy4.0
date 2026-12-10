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
        for (const file of selected) result.push(await read(file));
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
