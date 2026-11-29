// 侧边栏折叠/展开（状态持久化到 localStorage）
const COLLAPSE_KEYS = {
    left: 'stack-left-sidebar-collapsed',
    right: 'stack-right-sidebar-collapsed',
} as const;

function setCollapsed(side: 'left' | 'right', collapsed: boolean) {
    const bodyClass = side === 'left' ? 'left-collapsed' : 'right-collapsed';
    document.body.classList.toggle(bodyClass, collapsed);
    localStorage.setItem(COLLAPSE_KEYS[side], collapsed ? '1' : '0');

    const btn = document.getElementById(side === 'left' ? 'collapse-left' : 'collapse-right');
    if (btn) {
        btn.setAttribute('aria-expanded', String(!collapsed));
        btn.setAttribute('title', collapsed ? '展开侧边栏' : '折叠侧边栏');
    }
}

function initSidebarCollapse(btnId: string, side: 'left' | 'right') {
    const btn = document.getElementById(btnId);
    if (!btn) return;

    btn.addEventListener('click', () => {
        setCollapsed(side, !document.body.classList.contains(side === 'left' ? 'left-collapsed' : 'right-collapsed'));
    });
    setCollapsed(side, localStorage.getItem(COLLAPSE_KEYS[side]) === '1');
}

initSidebarCollapse('collapse-left', 'left');
initSidebarCollapse('collapse-right', 'right');

// 折叠窄条里的按钮组
document.querySelectorAll('[data-collapse-action]').forEach(btn => {
    btn.addEventListener('click', () => {
        const action = btn.getAttribute('data-collapse-action');
        if (action === 'expand' || action === 'menu') {
            // md+ 视口菜单常显，展开侧边栏后自然可见
            setCollapsed('left', false);
        } else if (action === 'dark') {
            document.getElementById('dark-mode-toggle')?.click();
        }
    });
});
// 纵向滚轮穿透：新版 Chromium/Edge 会把纵向滚轮优先消费给横向滚动容器
// （相关文章横条、超宽代码块），光标悬停其上时页面滚动被"冻结"。
// 这里把纵向 delta 还给页面；横向滚动（shift+滚轮 / 触控板横扫）保持原生行为。
const wheelPassthrough = (el: HTMLElement) => {
    el.addEventListener('wheel', (e) => {
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            e.preventDefault();
            window.scrollBy({ top: e.deltaY, behavior: 'instant' });
        }
    }, { passive: false });
};

document.querySelectorAll<HTMLElement>('.related-content').forEach(wheelPassthrough);
document.querySelectorAll<HTMLElement>('.highlight .lntable td:last-child').forEach(wheelPassthrough);
document.querySelectorAll<HTMLElement>('.highlight > pre').forEach(wheelPassthrough);

// 文章页：复制 Markdown 原文，便于直接粘贴到 AI 助手
async function copyText(text: string): Promise<void> {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return;
        }
    } catch {
        // 非安全上下文或权限被拒时走兜底
    }

    const previous = document.activeElement as HTMLElement | null;
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    const host = document.querySelector('dialog[open]') || document.body;
    host.appendChild(textarea);
    textarea.select();
    const copied = document.execCommand('copy');
    textarea.remove();
    previous?.focus?.({ preventScroll: true });
    if (!copied) throw new Error('copy failed');
}

document.querySelectorAll<HTMLElement>('[data-copy-markdown]').forEach(button => {
    const root = button.closest<HTMLElement>('[data-markdown-url]');
    const markdownURL = root?.dataset.markdownUrl;
    if (!markdownURL) return;

    const label = button.querySelector<HTMLElement>('[data-copy-label]');
    const status = root.querySelector<HTMLElement>('[data-copy-status]');
    let resetTimer: number | undefined;

    const reset = (delay: number) => {
        window.clearTimeout(resetTimer);
        resetTimer = window.setTimeout(() => {
            delete button.dataset.state;
            if (label) label.textContent = '复制 Markdown';
            if (status) status.textContent = '';
        }, delay);
    };

    button.addEventListener('click', async () => {
        if (button.dataset.loading === '1') return;
        button.dataset.loading = '1';
        button.disabled = true;
        try {
            const response = await fetch(markdownURL, { credentials: 'same-origin' });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            await copyText(await response.text());
            button.dataset.state = 'copied';
            if (label) label.textContent = '已复制';
            if (status) status.textContent = 'Markdown 已复制到剪贴板';
            reset(2000);
        } catch {
            button.dataset.state = 'error';
            if (label) label.textContent = '复制失败';
            if (status) status.textContent = '复制失败，请打开 Markdown 原文手动复制';
            reset(2500);
        } finally {
            button.disabled = false;
            delete button.dataset.loading;
        }
    });
});

//---------------------------------------------------
// 命令面板：文章搜索 + 当前页操作，Ctrl/Cmd+K 或 / 打开
interface PaletteDocument {
    title: string;
    description?: string;
    tags?: string[];
    permalink: string;
    content: string;
}

interface PaletteItem {
    kind: 'page' | 'action';
    title: string;
    description?: string;
    preview?: string;
    href?: string;
    external?: boolean;
    action?: () => void | Promise<void>;
}

const paletteDialog = document.getElementById('command-palette') as HTMLDialogElement | null;
const paletteInput = document.getElementById('command-palette-input') as HTMLInputElement | null;
const paletteResults = document.getElementById('command-palette-results') as HTMLUListElement | null;
const paletteStatus = document.querySelector<HTMLElement>('[data-command-palette-status]');

if (paletteDialog && paletteInput && paletteResults) {
    const indexURL = paletteDialog.dataset.index || '';
    const searchPageURL = paletteDialog.dataset.searchPage || '';
    const markdownURL = paletteDialog.dataset.markdownUrl || '';
    const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/;
    let documents: PaletteDocument[] | null = null;
    let loadingIndex = false;
    let indexFailed = false;
    let items: PaletteItem[] = [];
    let selectedIndex = -1;
    let lastFocus: HTMLElement | null = null;
    let searchTimer: number | undefined;

    const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase();
    const decodeEntities = (value: string) => (value || '')
        .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
        .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
        .replace(/&(amp|lt|gt|quot|hellip|nbsp|mdash|ndash);/g, (_, name) => ({
            amp: '&', lt: '<', gt: '>', quot: '"', hellip: '…', nbsp: ' ', mdash: '—', ndash: '–'
        } as Record<string, string>)[name]);
    const escapeHTML = (value: string) => value.replace(/[&<>"']/g, char => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    } as Record<string, string>)[char]);
    const escapeRegExp = (value: string) => value.replace(/[.*+\-?^${}()|[\]\\]/g, '\\$&');

    const termsFor = (query: string): string[] => {
        const normalized = normalize(query);
        const tokens = normalized.match(/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]+|[a-z0-9_.:+#/-]+/g) || [];
        const terms = new Set<string>();
        for (const token of tokens) {
            if (CJK_RE.test(token)) {
                if (token.length <= 2) terms.add(token);
                else for (let i = 0; i < token.length - 1; i++) terms.add(token.slice(i, i + 2));
            } else if (token.length > 1) {
                terms.add(token);
            }
        }
        return [...terms];
    };

    const highlight = (text: string, terms: string[]): string => {
        const escaped = escapeHTML(text);
        const usable = terms.filter(term => term.length > 1 || CJK_RE.test(term));
        if (!usable.length) return escaped;
        const pattern = usable.sort((a, b) => b.length - a.length).map(escapeRegExp).join('|');
        return escaped.replace(new RegExp(`(${pattern})`, 'gi'), '<mark>$1</mark>');
    };

    const setStatus = (message: string) => {
        if (paletteStatus) paletteStatus.textContent = message;
    };

    const setSelected = (index: number) => {
        const nodes = paletteResults.querySelectorAll<HTMLElement>('[data-command-item]');
        if (!nodes.length) {
            selectedIndex = -1;
            paletteInput.removeAttribute('aria-activedescendant');
            paletteInput.setAttribute('aria-expanded', 'false');
            return;
        }
        selectedIndex = (index + nodes.length) % nodes.length;
        nodes.forEach((node, nodeIndex) => {
            const selected = nodeIndex === selectedIndex;
            node.classList.toggle('is-selected', selected);
            node.setAttribute('aria-selected', String(selected));
        });
        const active = nodes[selectedIndex];
        paletteInput.setAttribute('aria-activedescendant', active.id);
        paletteInput.setAttribute('aria-expanded', 'true');
        active.scrollIntoView({ block: 'nearest' });
    };

    const activate = (item: PaletteItem | undefined, newTab = false) => {
        if (!item) return;
        if (item.action) {
            void item.action();
            return;
        }
        if (!item.href) return;
        if (newTab || item.external) window.open(item.href, '_blank', 'noopener');
        else window.location.href = item.href;
        closePalette();
    };

    const render = (nextItems: PaletteItem[], query: string, terms: string[]) => {
        items = nextItems;
        selectedIndex = -1;
        paletteResults.innerHTML = '';

        if (!items.length) {
            const empty = document.createElement('li');
            empty.className = 'command-palette__status';
            empty.setAttribute('role', 'presentation');
            empty.style.padding = '14px 16px';
            empty.textContent = query ? '没有找到匹配内容' : '输入关键词开始搜索';
            paletteResults.appendChild(empty);
            paletteInput.setAttribute('aria-expanded', 'false');
            paletteInput.removeAttribute('aria-activedescendant');
            return;
        }

        let lastKind = '';
        items.forEach((item, index) => {
            if (item.kind !== lastKind) {
                const group = document.createElement('li');
                group.className = 'command-palette__group';
                group.setAttribute('role', 'presentation');
                group.textContent = item.kind === 'page' ? '文章' : '操作';
                paletteResults.appendChild(group);
                lastKind = item.kind;
            }

            const row = document.createElement('li');
            row.id = `command-palette-option-${index}`;
            row.className = 'command-palette__item';
            row.dataset.commandItem = '1';
            row.setAttribute('role', 'option');
            row.setAttribute('aria-selected', 'false');

            if (item.kind === 'page') {
                row.innerHTML = `<span class="command-palette__item-title">${highlight(item.title, terms)}</span>`
                    + (item.description ? `<span class="command-palette__item-meta">${highlight(item.description, terms)}</span>` : '')
                    + (item.preview ? `<span class="command-palette__item-preview">${highlight(item.preview, terms)}</span>` : '');
            } else {
                row.innerHTML = `<span class="command-palette__item-title">${escapeHTML(item.title)}</span>`
                    + (item.description ? `<span class="command-palette__item-meta">${escapeHTML(item.description)}</span>` : '');
            }

            row.addEventListener('click', event => activate(item, event.metaKey || event.ctrlKey));
            paletteResults.appendChild(row);
        });

        setSelected(0);
    };

    const actionMatches = (item: PaletteItem, query: string, terms: string[]): boolean => {
        if (!query) return true;
        const haystack = normalize(`${item.title} ${item.description || ''}`);
        return terms.every(term => haystack.includes(term));
    };

    const pageActions = (): PaletteItem[] => {
        const actions: PaletteItem[] = [];
        if (markdownURL) {
            actions.push({
                kind: 'action',
                title: '复制本页 Markdown',
                description: '把当前文章复制到剪贴板，便于交给 AI 助手',
                action: async () => {
                    setStatus('正在复制 Markdown…');
                    try {
                        const response = await fetch(markdownURL, { credentials: 'same-origin' });
                        if (!response.ok) throw new Error(`HTTP ${response.status}`);
                        await copyText(await response.text());
                        setStatus('Markdown 已复制到剪贴板');
                    } catch {
                        setStatus('复制失败，请打开 Markdown 原文手动复制');
                    }
                }
            });
            actions.push({
                kind: 'action',
                title: '查看本页 Markdown',
                description: '在新标签页打开当前文章的 Markdown 原文',
                href: markdownURL,
                external: true
            });
        }
        actions.push(
            { kind: 'action', title: '回到首页', description: '潘达窝首页', href: '/' },
            { kind: 'action', title: '浏览归档', description: '按年份查看文章', href: '/archives/' },
            { kind: 'action', title: '打开搜索页', description: '完整的站内搜索', href: searchPageURL || '/search/' },
            { kind: 'action', title: 'RSS 订阅', description: '订阅最新文章', href: '/index.xml', external: true },
            {
                kind: 'action',
                title: '切换明暗模式',
                description: '在亮色与暗色之间切换',
                action: () => document.getElementById('dark-mode-toggle')?.click()
            }
        );
        return actions;
    };

    const scoreDocument = (doc: PaletteDocument, terms: string[], fullQuery: string): number => {
        const title = normalize(doc.title);
        const description = normalize(doc.description || '');
        const tags = normalize((doc.tags || []).join(' '));
        const content = normalize(doc.content || '');
        let score = 0;
        let matched = 0;

        for (const term of terms) {
            let termScore = 0;
            if (title.includes(term)) termScore += 14;
            if (tags.includes(term)) termScore += 6;
            if (description.includes(term)) termScore += 4;
            let position = content.indexOf(term);
            if (position >= 0) {
                termScore += 1;
                let count = 0;
                while (count < 8 && position >= 0) {
                    count++;
                    position = content.indexOf(term, position + term.length);
                }
                termScore += Math.min(count, 5) * 0.5;
            }
            if (termScore > 0) {
                matched++;
                score += termScore;
            }
        }

        if (!matched) return 0;
        score *= Math.pow(matched / terms.length, 1.5);
        if (fullQuery.length > 1 && (title.includes(fullQuery) || description.includes(fullQuery))) score += 20;
        if (matched === terms.length) score += 8;
        return score;
    };

    const snippetFor = (doc: PaletteDocument, terms: string[], fullQuery: string): string => {
        const text = (doc.content || '').replace(/\s+/g, ' ').trim();
        const lower = normalize(text);
        const needles = [...terms, fullQuery].filter(Boolean).sort((a, b) => b.length - a.length);
        let best = -1;
        for (const needle of needles) {
            const index = lower.indexOf(needle);
            if (index >= 0 && (best < 0 || index < best)) best = index;
        }
        if (best < 0) return text.length > 160 ? `${text.slice(0, 160)}…` : text;
        const start = Math.max(0, best - 48);
        const end = Math.min(text.length, best + 132);
        return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
    };

    const renderQuery = () => {
        const raw = paletteInput.value.trim();
        const commandMode = raw.startsWith('>');
        const query = commandMode ? raw.slice(1).trim() : raw;
        const terms = termsFor(query);
        const actions = pageActions().filter(action => actionMatches(action, query, terms));

        if (commandMode) {
            setStatus(query ? `操作：${query}` : '选择要执行的操作');
            render(actions, query, terms);
            return;
        }

        if (!query) {
            setStatus('');
            render(actions, '', []);
            return;
        }

        if (indexFailed) {
            setStatus('搜索索引不可用，仍可使用操作');
            render(actions, query, terms);
            return;
        }

        if (!documents) {
            setStatus(loadingIndex ? '正在读取搜索索引…' : '搜索索引尚未载入');
            render(actions, query, terms);
            return;
        }

        const fullQuery = normalize(query);
        const pages = documents
            .map(doc => ({ doc, score: scoreDocument(doc, terms, fullQuery) }))
            .filter(entry => entry.score > 0)
            .sort((a, b) => b.score - a.score);
        const top = pages.slice(0, 8).map(({ doc }) => ({
            kind: 'page' as const,
            title: doc.title,
            description: doc.description,
            preview: snippetFor(doc, terms, fullQuery),
            href: doc.permalink
        }));
        const all = [...top, ...actions];
        const hiddenCount = Math.max(0, pages.length - top.length);
        setStatus(hiddenCount ? `找到 ${pages.length} 篇文章，显示前 ${top.length} 篇` : '');
        render(all, query, terms);
    };

    const scheduleRender = () => {
        window.clearTimeout(searchTimer);
        searchTimer = window.setTimeout(renderQuery, 70);
    };

    async function loadIndex() {
        if (documents || loadingIndex || indexFailed || !indexURL) {
            if (!indexURL) {
                indexFailed = true;
                renderQuery();
            }
            return;
        }
        loadingIndex = true;
        renderQuery();
        try {
            const response = await fetch(indexURL, { credentials: 'same-origin' });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            documents = (Array.isArray(data) ? data : []).map((doc: PaletteDocument) => ({
                ...doc,
                title: decodeEntities(doc.title),
                description: decodeEntities(doc.description || ''),
                tags: (doc.tags || []).map(decodeEntities),
                content: decodeEntities(doc.content || '')
            }));
            setStatus('');
        } catch {
            indexFailed = true;
            setStatus('搜索索引不可用，仍可使用操作');
        } finally {
            loadingIndex = false;
            renderQuery();
        }
    }

    const openPalette = (prefill = '') => {
        if (paletteDialog.open) return;
        lastFocus = document.activeElement as HTMLElement | null;
        paletteDialog.showModal();
        paletteInput.value = prefill;
        renderQuery();
        window.setTimeout(() => {
            paletteInput.focus();
            paletteInput.select();
        }, 0);
        void loadIndex();
    };

    const closePalette = () => {
        if (paletteDialog.open) paletteDialog.close();
    };

    paletteInput.addEventListener('input', scheduleRender);
    paletteInput.addEventListener('compositionend', scheduleRender);
    paletteInput.addEventListener('keydown', event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setSelected(selectedIndex + (event.key === 'ArrowDown' ? 1 : -1));
        } else if (event.key === 'Enter') {
            event.preventDefault();
            activate(items[selectedIndex], event.metaKey || event.ctrlKey);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            closePalette();
        }
    });

    paletteDialog.addEventListener('click', event => {
        if (event.target === paletteDialog) closePalette();
    });
    paletteDialog.addEventListener('close', () => {
        paletteInput.value = '';
        paletteResults.innerHTML = '';
        items = [];
        selectedIndex = -1;
        setStatus('');
        lastFocus?.focus?.({ preventScroll: true });
    });

    document.querySelectorAll<HTMLElement>('[data-command-palette-close]').forEach(button => {
        button.addEventListener('click', closePalette);
    });

    document.addEventListener('keydown', event => {
        const target = event.target as HTMLElement | null;
        const typing = !!target?.closest('input, textarea, select, [contenteditable="true"]');
        if ((event.ctrlKey || event.metaKey) && event.key.toLocaleLowerCase() === 'k') {
            event.preventDefault();
            if (paletteDialog.open) closePalette();
            else openPalette();
            return;
        }
        if (event.key === '/' && !typing && !event.ctrlKey && !event.metaKey && !event.altKey) {
            const pageSearchInput = document.querySelector<HTMLInputElement>('.search-form input[name="keyword"]');
            if (pageSearchInput) {
                event.preventDefault();
                pageSearchInput.focus();
            } else {
                event.preventDefault();
                openPalette();
            }
        }
    });
}
