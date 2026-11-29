interface pageData {
    title: string,
    description?: string,
    tags?: string[],
    date: string,
    permalink: string,
    content: string,
    image?: string,
    preview: string,
    score: number
}

const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/;

function normalize(value: string): string {
    return (value || '').normalize('NFKC').toLocaleLowerCase();
}

function decodeEntities(value: string): string {
    if (!value) return '';
    return value
        .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
        .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
        .replace(/&(amp|lt|gt|quot|hellip|nbsp|mdash|ndash);/g, (_, name) => ({
            amp: '&', lt: '<', gt: '>', quot: '"', hellip: '…', nbsp: ' ', mdash: '—', ndash: '–'
        } as Record<string, string>)[name]);
}

function escapeHTML(value: string): string {
    return value.replace(/[&<>"']/g, char => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    } as Record<string, string>)[char]);
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+\-?^${}()|[\]\\]/g, '\\$&');
}

function termsFor(query: string): string[] {
    const tokens = normalize(query).match(/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]+|[a-z0-9_.:+#/-]+/g) || [];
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
}

function highlight(text: string, terms: string[]): string {
    const escaped = escapeHTML(text);
    const usable = terms.filter(term => term.length > 1 || CJK_RE.test(term));
    if (!usable.length) return escaped;
    const pattern = usable.sort((a, b) => b.length - a.length).map(escapeRegExp).join('|');
    return escaped.replace(new RegExp(`(${pattern})`, 'gi'), '<mark>$1</mark>');
}

function scorePage(item: pageData, terms: string[], fullQuery: string): number {
    const title = normalize(item.title);
    const description = normalize(item.description || '');
    const tags = normalize((item.tags || []).join(' '));
    const content = normalize(item.content || '');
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
}

function previewFor(item: pageData, terms: string[], fullQuery: string): string {
    const text = (item.content || '').replace(/\s+/g, ' ').trim();
    const lower = normalize(text);
    const needles = [...terms, fullQuery].filter(Boolean).sort((a, b) => b.length - a.length);
    let best = -1;
    for (const needle of needles) {
        const index = lower.indexOf(needle);
        if (index >= 0 && (best < 0 || index < best)) best = index;
    }
    if (best < 0) {
        return highlight(text.length > 180 ? `${text.slice(0, 180)}…` : text, terms);
    }
    const start = Math.max(0, best - 56);
    const end = Math.min(text.length, best + 148);
    return highlight(`${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`, terms);
}

class Search {
    private data: pageData[];
    private form: HTMLFormElement;
    private input: HTMLInputElement;
    private list: HTMLDivElement;
    private resultTitle: HTMLHeadElement;
    private resultTitleTemplate: string;
    private container: HTMLDivElement;
    private clearButton: HTMLButtonElement | null;
    private searchId = 0;

    constructor({ form, input, list, resultTitle, resultTitleTemplate }: {
        form: HTMLFormElement,
        input: HTMLInputElement,
        list: HTMLDivElement,
        resultTitle: HTMLHeadingElement,
        resultTitleTemplate: string
    }) {
        this.form = form;
        this.input = input;
        this.list = list;
        this.resultTitle = resultTitle;
        this.resultTitleTemplate = resultTitleTemplate;
        this.container = list.parentElement as HTMLDivElement;
        this.clearButton = form.querySelector('[data-search-clear]') as HTMLButtonElement | null;

        if (this.input.value.trim() !== '') {
            this.doSearch(this.input.value.trim());
        }
        else {
            this.handleQueryString();
        }

        this.bindQueryStringChange();
        this.bindSearchForm();
    }

    private async doSearch(query: string) {
        const searchId = ++this.searchId;
        const startTime = performance.now();
        const terms = termsFor(query);
        const fullQuery = normalize(query);
        const rawData = await this.getData();
        if (searchId !== this.searchId) return;
        const results = rawData
            .map(item => {
                const score = scorePage(item, terms, fullQuery);
                return {
                    ...item,
                    score,
                    preview: previewFor(item, terms, fullQuery),
                    title: highlight(item.title, terms)
                };
            })
            .filter(item => item.score > 0)
            .sort((a, b) => b.score - a.score);

        this.clear();

        if (!results.length) {
            const empty = document.createElement('p');
            empty.className = 'search-result--empty';
            empty.textContent = '没有找到匹配的文章，试试更短的关键词或英文术语。';
            this.list.appendChild(empty);
        }
        else {
            for (const item of results) {
                this.list.append(Search.render(item));
            }
        }

        const endTime = performance.now();
        this.resultTitle.innerText = this.generateResultTitle(results.length, ((endTime - startTime) / 1000).toPrecision(1));
        this.container?.classList.remove('hidden');
    }

    private generateResultTitle(resultLen: number, time: string) {
        return this.resultTitleTemplate.replace('#PAGES_COUNT', resultLen.toString()).replace('#TIME_SECONDS', time);
    }

    public async getData() {
        if (!this.data) {
            const jsonURL = this.form.dataset.json as string;
            const rawData = await fetch(jsonURL).then(res => res.json()) as pageData[];
            this.data = rawData.map(item => ({
                ...item,
                title: decodeEntities(item.title),
                description: decodeEntities(item.description || ''),
                tags: (item.tags || []).map(decodeEntities),
                content: decodeEntities(item.content)
            }));
        }

        return this.data;
    }

    private bindSearchForm() {
        let lastSearch = '';

        const eventHandler = (e: Event) => {
            e.preventDefault();
            const keywords = this.input.value.trim();

            Search.updateQueryString(keywords, true);

            if (keywords === '') {
                lastSearch = '';
                return this.clear();
            }

            if (lastSearch === keywords) return;
            lastSearch = keywords;

            this.doSearch(keywords);
        }

        this.input.addEventListener('input', event => {
            this.syncClearButton();
            eventHandler(event);
        });
        this.input.addEventListener('compositionend', event => {
            this.syncClearButton();
            eventHandler(event);
        });

        this.clearButton?.addEventListener('click', () => {
            this.input.value = '';
            this.input.focus();
            this.input.dispatchEvent(new Event('input', { bubbles: true }));
        });

        this.syncClearButton();
    }

    private syncClearButton() {
        if (this.clearButton) {
            this.clearButton.hidden = this.input.value.trim() === '';
        }
    }

    private clear() {
        this.list.innerHTML = '';
        this.resultTitle.innerText = '';
        this.container.classList.add('hidden');
    }

    private bindQueryStringChange() {
        window.addEventListener('popstate', () => {
            this.handleQueryString();
        })
    }

    private handleQueryString() {
        const pageURL = new URL(window.location.toString());
        const keywords = pageURL.searchParams.get('keyword') || '';
        this.input.value = keywords;
        this.syncClearButton();

        if (keywords) {
            this.doSearch(keywords);
        }
        else {
            this.clear()
        }
    }

    private static updateQueryString(keywords: string, replaceState = false) {
        const pageURL = new URL(window.location.toString());

        if (keywords === '') {
            pageURL.searchParams.delete('keyword')
        }
        else {
            pageURL.searchParams.set('keyword', keywords);
        }

        if (replaceState) {
            window.history.replaceState('', '', pageURL.toString());
        }
        else {
            window.history.pushState('', '', pageURL.toString());
        }
    }

    public static render(item: pageData) {
        return (
            <article>
                <a href={item.permalink}>
                    <div class="article-details">
                        <h2 class="article-title" dangerouslySetInnerHTML={{ __html: item.title }}></h2>
                        <section class="article-preview" dangerouslySetInnerHTML={{ __html: item.preview }}></section>
                    </div>
                    {item.image &&
                        <div class="article-image">
                            <img src={item.image} loading="lazy" />
                        </div>
                    }
                </a>
            </article>
        );
    }
}

declare global {
    interface Window {
        searchResultTitleTemplate: string;
    }
}

window.addEventListener('load', () => {
    setTimeout(function () {
        const searchForm = document.querySelector('.search-form') as HTMLFormElement,
            searchInput = searchForm?.querySelector('input') as HTMLInputElement,
            searchResultList = document.querySelector('.search-result--list') as HTMLDivElement,
            searchResultTitle = document.querySelector('.search-result--title') as HTMLHeadingElement;

        if (!searchForm || !searchInput || !searchResultList || !searchResultTitle) return;

        new Search({
            form: searchForm,
            input: searchInput,
            list: searchResultList,
            resultTitle: searchResultTitle,
            resultTitleTemplate: window.searchResultTitleTemplate
        });
    }, 0);
})

export default Search;
