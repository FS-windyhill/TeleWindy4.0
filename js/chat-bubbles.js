// =========================================
// CHAT BUBBLES (聊天气泡身份)
// 文本、图片和思考气泡都保存独立 key；旧 hiddenIndices 只用于迁移和兼容读取。
// =========================================
const ChatBubbles = {
    timestampRegex: /^\[(?:[A-Z][a-z]{2}\.\d{1,2}|\d{4}-\d{2}-\d{2})\s\d{2}:\d{2}\]\s*/,
    thoughtRegex: /<(?:think|thinking|thought)[^>]*>([\s\S]*?)(?:<\/(?:think|thinking|thought)>|$)/gi,
    // ★ 未隐藏消息只记住原 content 引用；正文被外部链路替换时，仍能在本次运行中对应旧 key。
    contentBeforeChange: new WeakMap(),

    newKey() {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
        return `bubble_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    },

    transformOutsideCode(text, transform) {
        const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
        const output = [];
        let plain = [], code = [], fence = null;
        const flushPlain = () => { if (plain.length) output.push(transform(plain.join('\n'))); plain = []; };
        const flushCode = () => { if (code.length) output.push(code.join('\n')); code = []; };
        lines.forEach(line => {
            if (fence) {
                code.push(line);
                const close = line.match(/^ {0,3}(`+|~+)\s*$/);
                if (close && close[1][0] === fence.char && close[1].length >= fence.length) {
                    fence = null;
                    flushCode();
                }
                return;
            }
            const open = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
            if (open) {
                flushPlain();
                fence = { char: open[1][0], length: open[1].length };
                code.push(line);
            } else plain.push(line);
        });
        flushCode();
        flushPlain();
        return output.join('\n');
    },

    normalizeQuotes(text) {
        return this.transformOutsideCode(text, plain => plain.replace(/(^|\n)>\s*/g, '\n\n'));
    },

    split(text) {
        if (!text) return [];
        const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
        const parts = [];
        let current = [], fence = null;
        const push = () => {
            const part = current.join('\n').trim();
            if (part) parts.push(part);
            current = [];
        };
        lines.forEach(line => {
            if (fence) {
                current.push(line);
                const close = line.match(/^ {0,3}(`+|~+)\s*$/);
                if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
                return;
            }
            const open = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
            if (open) {
                fence = { char: open[1][0], length: open[1].length };
                current.push(line);
            } else if (!line.trim()) push();
            else current.push(line);
        });
        push();
        return parts;
    },

    parse(message, content = message?.content) {
        let text = String(content || '');
        let prefix = '';
        if (message?.role === 'user' || message?.proactiveSource) {
            const match = text.match(this.timestampRegex);
            if (match) { prefix = match[0]; text = text.slice(prefix.length); }
        }
        let thought = '';
        if (message?.role === 'assistant') {
            text = text.replace(this.thoughtRegex, (_full, inner) => { thought = inner.trim(); return ''; });
            text = this.normalizeQuotes(text);
        }
        return { prefix, thought, parts: this.split(text) };
    },

    hasImage(message) {
        return !!(message?.imageSlotCount || message?.imageBubbleKeys?.length || message?.images?.some(Boolean) || message?.isImageExpired || message?.image_description);
    },

    // ★ 图片槽位不会随原图清理移动；key、描述和空槽一起保留，复制不依赖 DOM 的 img。
    imageParts(message) {
        const count = Math.max(message?.imageSlotCount || 0, message?.imageBubbleKeys?.length || 0, message?.images?.length || 0,
            message?.image_descriptions?.length || 0, this.hasImage(message) ? 1 : 0);
        return Array.from({ length: count }, (_, index) => ({
            index, key: message.imageBubbleKeys?.[index] || (index === 0 ? message.imageBubbleKey : null),
            src: message.images?.[index] || null,
            description: count === 1 ? message.image_description || message.image_descriptions?.[0] || ''
                : Array.isArray(message.image_descriptions) ? message.image_descriptions[index] || '' : index === 0 ? message.image_description || '' : '',
            expired: !message.images?.[index]
        }));
    },

    imageAt(message, partIndex) {
        this.ensure(message);
        return Number.isInteger(partIndex) ? this.imageParts(message)[partIndex - message.bubbleIds.length] || null : null;
    },

    visibleImages(message) {
        this.ensure(message);
        if (message.isHidden) return [];
        const parts = this.imageParts(message);
        const visible = parts.filter(part => !message.hiddenBubbleKeys.includes(part.key));
        // ★ 旧版合并描述无法确定属于哪张图；只要隐藏了其中一张，就不把这段合并内容送给模型。
        if (visible.length !== parts.length) {
            for (const part of visible) if (part.description.startsWith('（旧版多图合并描述）')) part.description = '';
        }
        return visible;
    },

    imageCopyText(message, partIndex) {
        const part = this.imageAt(message, partIndex);
        return part ? part.description ? `[图片描述: ${part.description}]`
            : part.expired ? '[图片（原图已清理）]' : '[图片]' : '';
    },

    // ★ 兼容旧单图结果；新结果按 key 回填，删除或清理期间迟到的结果不会串到其他图片。
    setImageDescriptions(message, result) {
        this.ensure(message);
        let values = result;
        if (typeof values === 'string') {
            try { const parsed = JSON.parse(values); if (Array.isArray(parsed)) values = parsed; } catch (_) { /* 旧版纯文字描述 */ }
        }
        const parts = this.imageParts(message);
        if (!Array.isArray(values)) values = [{ key: parts[0]?.key, description: String(values || '') }];
        values.forEach((value, index) => {
            const target = typeof value === 'object' && value !== null
                ? parts.find(part => part.key === value.key) : parts[index];
            if (target) message.image_descriptions[target.index] = String(value?.description ?? value ?? '').trim();
        });
        this.syncImageDescription(message);
    },

    syncImageDescription(message) {
        const descriptions = message.image_descriptions || [];
        message.image_description = descriptions.length > 1
            ? descriptions.map((text, index) => text ? `图片${index + 1}：${text}` : '').filter(Boolean).join('\n\n') || null
            : descriptions[0] || null;
    },

    // ★ 一次迁移旧下标：文字按原顺序、图片按文字数量、思考用特殊索引。
    ensure(message) {
        if (!message || typeof message !== 'object') return false;
        const parsed = this.parse(message);
        const parts = parsed.parts;
        let changed = false;
        const previousContent = this.contentBeforeChange.get(message);
        if (!Array.isArray(message.bubbleIds)) {
            message.bubbleIds = parts.map(() => this.newKey());
            const hidden = Array.isArray(message.hiddenIndices) ? message.hiddenIndices : [];
            message.hiddenBubbleKeys = hidden.filter(i => Number.isInteger(i) && i >= 0 && i < parts.length)
                .map(i => message.bubbleIds[i]);
            if (this.hasImage(message)) {
                message.imageBubbleKey = this.newKey();
                if (hidden.includes(parts.length)) message.hiddenBubbleKeys.push(message.imageBubbleKey);
            }
            if (parsed.thought) {
                message.thoughtBubbleKey = this.newKey();
                if (hidden.includes('thought')) message.hiddenBubbleKeys.push(message.thoughtBubbleKey);
            }
            changed = true;
        } else if (Array.isArray(message.bubbleTextSnapshot)
            && (message.bubbleIds.length !== parts.length || message.bubbleTextSnapshot.length !== parts.length
                || message.bubbleTextSnapshot.some((part, index) => part !== parts[index]))) {
            // ★ 外部更新正文也走统一对应逻辑；歧义区域采用保守隐藏。
            this.reconcile(message, parts);
            changed = true;
        } else if (previousContent !== undefined && previousContent !== message.content) {
            // ★ 无持久快照时，使用旧正文引用；不会额外保存第二份完整气泡文字。
            this.reconcile(message, parts, this.parse(message, previousContent).parts);
            changed = true;
        } else if (message.bubbleIds.length !== parts.length) {
            // ★ 无旧正文可匹配时废弃旧文字 key；异常隐藏数据采取保守隐藏，不能露出旧内容。
            const hadHiddenText = (message.hiddenBubbleKeys || []).some(key => message.bubbleIds.includes(key));
            message.bubbleIds = parts.map(() => this.newKey());
            if (hadHiddenText) message.hiddenBubbleKeys.push(...message.bubbleIds);
            changed = true;
        }
        if (this.hasImage(message) && !message.imageBubbleKey) { message.imageBubbleKey = this.newKey(); changed = true; }
        if (parsed.thought && !message.thoughtBubbleKey) { message.thoughtBubbleKey = this.newKey(); changed = true; }
        if (!Array.isArray(message.hiddenBubbleKeys)) {
            const hidden = Array.isArray(message.hiddenIndices) ? message.hiddenIndices : [];
            message.hiddenBubbleKeys = hidden.map(index => index === 'thought' ? message.thoughtBubbleKey
                : index === parts.length ? message.imageBubbleKey : message.bubbleIds[index]).filter(Boolean);
            changed = true;
        }
        if (this.hasImage(message)) {
            const imageCount = Math.max(message.imageSlotCount || 0, message.images?.length || 0, message.imageBubbleKeys?.length || 0,
                message.image_descriptions?.length || 0, 1);
            if (!Array.isArray(message.imageBubbleKeys)) {
                // ★ 旧版一组图片共用隐藏状态，迁移时整组继承，不能把旧隐藏图片重新暴露。
                const hidden = message.hiddenBubbleKeys.includes(message.imageBubbleKey);
                message.imageBubbleKeys = Array.from({ length: imageCount }, (_, i) => i ? this.newKey() : message.imageBubbleKey);
                if (hidden) message.hiddenBubbleKeys.push(...message.imageBubbleKeys.slice(1));
                changed = true;
            }
            while (message.imageBubbleKeys.length < imageCount) { message.imageBubbleKeys.push(this.newKey()); changed = true; }
            if (!Array.isArray(message.image_descriptions)) {
                message.image_descriptions = Array(imageCount).fill('');
                if (message.image_description) message.image_descriptions[0] = imageCount > 1
                    ? `（旧版多图合并描述）${message.image_description}` : message.image_description;
                changed = true;
            }
        }
        // ★ 只有存在隐藏气泡时才持久化文字快照；旧备份中的普通消息在加载时自动瘦身。
        if (message.hiddenBubbleKeys.length) {
            if (!Array.isArray(message.bubbleTextSnapshot)) {
                message.bubbleTextSnapshot = [...parts];
                changed = true;
            }
        } else if (Object.hasOwn(message, 'bubbleTextSnapshot')) {
            delete message.bubbleTextSnapshot;
            changed = true;
        }
        if (this.syncIndices(message, parts.length)) changed = true;
        this.contentBeforeChange.set(message, message.content);
        return changed;
    },

    // ★ 唯一正文可跨位置匹配；重复正文按从右到左匹配，前方新增相同正文时保留旧 key。
    // 重复数变化或改写区域无法判定时，候选新气泡全部隐藏，避免旧隐藏内容意外进入上下文。
    reconcile(message, newParts, oldParts = message.bubbleTextSnapshot || []) {
        const oldIds = message.bubbleIds || [];
        const hidden = new Set(message.hiddenBubbleKeys || []);
        const next = Array(newParts.length).fill(null);
        const usedOld = new Set();
        const values = new Set([...oldParts, ...newParts]);
        for (const value of values) {
            const olds = oldParts.map((part, i) => part === value ? i : -1).filter(i => i >= 0);
            const news = newParts.map((part, i) => part === value ? i : -1).filter(i => i >= 0);
            if (!olds.length || !news.length) continue;
            if (olds.length === 1 && news.length === 1) {
                next[news[0]] = oldIds[olds[0]];
                usedOld.add(olds[0]);
            } else {
                const count = Math.min(olds.length, news.length);
                for (let i = 1; i <= count; i++) {
                    next[news[news.length - i]] = oldIds[olds[olds.length - i]];
                    usedOld.add(olds[olds.length - i]);
                }
                if (olds.length !== news.length && olds.some(i => hidden.has(oldIds[i]))) {
                    news.forEach(i => { if (next[i]) hidden.add(next[i]); });
                }
            }
        }
        const oldUnmatched = oldParts.map((_, i) => i).filter(i => !usedOld.has(i));
        const newUnmatched = newParts.map((_, i) => i).filter(i => !next[i]);
        if (oldUnmatched.length === 1 && newUnmatched.length === 1) {
            next[newUnmatched[0]] = oldIds[oldUnmatched[0]];
            usedOld.add(oldUnmatched[0]);
        } else if (oldUnmatched.some(i => hidden.has(oldIds[i]))) {
            newUnmatched.forEach(i => hidden.add(next[i] || (next[i] = this.newKey())));
        }
        message.bubbleIds = next.map(key => key || this.newKey());
        // ★ 已删除正文的旧隐藏 key 暂留在数据中；整段编辑的歧义不能静默抹掉历史隐藏信息。
        message.hiddenBubbleKeys = [...hidden];
        if (hidden.size) message.bubbleTextSnapshot = [...newParts];
        else delete message.bubbleTextSnapshot;
    },

    edit(message, newContent) {
        this.ensure(message);
        const oldParts = this.parse(message).parts;
        const parts = this.parse(message, newContent).parts;
        this.reconcile(message, parts, oldParts);
        message.content = newContent;
        this.syncIndices(message, parts.length);
        this.contentBeforeChange.set(message, message.content);
    },

    // ★ 瀑布流追加正文时只给新气泡分配 key，菜单和多选已绑定的旧气泡身份不变。
    appendText(message, text) {
        this.ensure(message);
        const parts = this.parse(message, text).parts;
        message.content = [message.content, text].filter(Boolean).join('\n\n');
        message.bubbleIds.push(...parts.map(() => this.newKey()));
        if (message.hiddenBubbleKeys.length) message.bubbleTextSnapshot = this.parse(message).parts;
        this.syncIndices(message);
        this.contentBeforeChange.set(message, message.content);
    },

    // ★ 单气泡编辑显式指定 key，重复正文也只替换目标；新增空行产生的气泡继承原目标的隐藏状态。
    editPart(message, key, newText) {
        this.ensure(message);
        const index = message.bubbleIds.indexOf(key);
        if (index < 0) return false;
        const parsed = this.parse(message);
        const parts = this.parse(message, newText).parts;
        if (!parts.length) return false;
        const ids = parts.map((_, i) => i === 0 ? key : this.newKey());
        parsed.parts.splice(index, 1, ...parts);
        message.bubbleIds.splice(index, 1, ...ids);
        if (message.hiddenBubbleKeys.includes(key)) message.hiddenBubbleKeys.push(...ids.slice(1));
        const thought = String(message.content || '').match(/<(?:think|thinking|thought)[^>]*>[\s\S]*?(?:<\/(?:think|thinking|thought)>|$)/i);
        message.content = parsed.prefix + (thought ? thought[0] + '\n\n' : '') + parsed.parts.join('\n\n');
        if (message.hiddenBubbleKeys.length) message.bubbleTextSnapshot = [...parsed.parts];
        else delete message.bubbleTextSnapshot;
        this.syncIndices(message, parsed.parts.length);
        this.contentBeforeChange.set(message, message.content);
        return true;
    },

    deleteParts(message, keys) {
        this.ensure(message);
        const selected = new Set(keys);
        const parsed = this.parse(message);
        const kept = parsed.parts.map((text, i) => ({ text, id: message.bubbleIds[i] }))
            .filter(part => !selected.has(part.id));
        const keepThought = !!parsed.thought && !selected.has(message.thoughtBubbleKey);
        const imageParts = this.imageParts(message).filter(part => !selected.has(part.key));
        message.imageSlotCount = imageParts.length;
        message.imageBubbleKeys = imageParts.map(part => part.key);
        message.imageBubbleKey = message.imageBubbleKeys[0] || null;
        message.images = imageParts.some(part => part.src) ? imageParts.map(part => part.src) : null;
        message.image_descriptions = imageParts.map(part => part.description);
        message.isImageExpired = imageParts.some(part => part.expired);
        this.syncImageDescription(message);
        const thoughtMatch = String(message.content || '').match(/<(?:think|thinking|thought)[^>]*>[\s\S]*?(?:<\/(?:think|thinking|thought)>|$)/i);
        const body = kept.map(part => part.text).join('\n\n');
        message.content = (parsed.prefix + (keepThought && thoughtMatch ? `${thoughtMatch[0]}\n\n` : '') + body).trim();
        message.bubbleIds = kept.map(part => part.id);
        message.hiddenBubbleKeys = (message.hiddenBubbleKeys || []).filter(key => !selected.has(key));
        if (message.hiddenBubbleKeys.length) message.bubbleTextSnapshot = kept.map(part => part.text);
        else delete message.bubbleTextSnapshot;
        this.syncIndices(message, kept.length);
        this.contentBeforeChange.set(message, message.content);
        return !!(kept.length || this.hasImage(message) || keepThought);
    },

    syncIndices(message, count = message.bubbleIds?.length || 0) {
        const hidden = new Set(message.hiddenBubbleKeys || []);
        const indices = (message.bubbleIds || []).map((key, index) => hidden.has(key) ? index : null)
            .filter(index => index !== null);
        this.imageParts(message).forEach((part, index) => { if (hidden.has(part.key)) indices.push(count + index); });
        if (this.parse(message).thought && hidden.has(message.thoughtBubbleKey)) indices.unshift('thought');
        const old = Array.isArray(message.hiddenIndices) ? message.hiddenIndices : [];
        if (old.length === indices.length && old.every((value, index) => value === indices[index])) return false;
        message.hiddenIndices = indices;
        return true;
    },

    keyAt(message, index) {
        this.ensure(message);
        if (index === 'thought') return this.parse(message).thought ? message.thoughtBubbleKey : null;
        if (Number.isInteger(index) && index >= message.bubbleIds.length) return this.imageParts(message)[index - message.bubbleIds.length]?.key || null;
        return Number.isInteger(index) ? message.bubbleIds[index] || null : null;
    },

    indexOf(message, key) {
        this.ensure(message);
        if (key === message.thoughtBubbleKey && this.parse(message).thought) return 'thought';
        const imageIndex = this.imageParts(message).findIndex(part => part.key === key);
        if (imageIndex >= 0) return message.bubbleIds.length + imageIndex;
        const index = message.bubbleIds.indexOf(key);
        return index >= 0 ? index : null;
    },

    isHidden(message, key) {
        this.ensure(message);
        return message.hiddenBubbleKeys.includes(key);
    },

    setHidden(message, key, hidden) {
        if (this.indexOf(message, key) === null) return false;
        const keys = new Set(message.hiddenBubbleKeys);
        if (hidden) keys.add(key);
        else keys.delete(key);
        message.hiddenBubbleKeys = [...keys];
        // ★ 第一次隐藏才留快照；最后一个隐藏气泡取消后立即释放。
        if (keys.size) message.bubbleTextSnapshot = this.parse(message).parts;
        else delete message.bubbleTextSnapshot;
        this.syncIndices(message);
        return true;
    }
};

if (typeof module !== 'undefined' && module.exports) module.exports = ChatBubbles;
