/**
 * @fileoverview マインドマップを Markdown の見出し・リストと PNG の相対参照へ変換する。
 * 実行境界: shared。ファイル書き込みは Host が担当し、変換中に文書を変更しない。
 */
import { isSafeLink, isTopicImage, type MindmapDoc, type Topic } from './model';
import type { Messages } from './messages';

/** Markdown と、保存先の assets ディレクトリに書き込む画像。 */
export interface MarkdownExport {
    /** UTF-8 Markdown 本文。 */
    text: string;
    /** 安全なファイル名と PNG の Base64 データ。 */
    images: Array<{ filename: string; data: string }>;
}

/** Markdown の構文として解釈されないプレーンテキストを作る。 */
function escapeText(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/[\\`*_[\]{}#|~!]/g, '\\$&')
        .replace(/^([-+]|[0-9]+[.)])(?=\s|$)/, (match) =>
            match.replace(/[-+.)]/g, '\\$&'))
        .replace(/^(-{3,}|={2,})$/, '\\$1');
}

/** リンクの表示文字列を一行にする。 */
function singleLine(text: string): string {
    return text.replace(/\s+/g, ' ').trim();
}

/** リンク先の括弧・空白等だけをエンコードし、既存の URL エスケープは維持する。 */
function destination(url: string): string {
    return url.replace(/[\\<>()\s]/g, (ch) => ch === '(' ? '%28' : ch === ')' ? '%29' : encodeURIComponent(ch))
        .replace(/&/g, '&amp;');
}

/** ラベルはコードスパンにし、ラベル自身のバッククォートより長い区切りを使う。 */
function labelSpan(label: string): string {
    const value = singleLine(label);
    const delimiter = '`'.repeat(Math.max(0, ...(value.match(/`+/g) ?? []).map((s) => s.length)) + 1);
    return delimiter + ' ' + value + ' ' + delimiter;
}

/**
 * 中心・主トピックは見出し、それより深い階層はリストにする。
 * 注釈は共通祖先の子の後に置き、独立した木や主トピックをまたぐ場合は末尾に集約する。
 * 参照先だけに HTML アンカーを付け、折りたたみ状態に関係なくすべての子を出力する。
 * @param doc - 正規化済みのマインドマップ。
 * @param assetDirectory - Markdown のフォルダーを基準とする画像ディレクトリの `/` 区切り相対パス（例: `assets/設計`）。
 * @param messages - 注釈・空トピック等の表示言語。
 * @returns Markdown 本文と PNG 画像の書き込み一覧。
 */
export function exportMarkdown(doc: MindmapDoc, assetDirectory: string, messages: Messages): MarkdownExport {
    const nodes = new Map<string, Topic>();
    const parents = new Map<string, string | null>();
    const names = new Map<string, string>();
    const slugs = new Map<string, string>();
    const used = new Set<string>();
    const images: MarkdownExport['images'] = [];
    const imagePaths = new Map<string, string>();
    const referenced = new Set<string>();
    const lines: string[] = [];
    const annotations = new Map<string | null, string[]>();
    const relations = new Map<string, string[]>();
    const m = messages;

    // ID が任意の文字列でも HTML 属性・ファイル名にそのまま書かない。
    const visit = (node: Topic, parent: string | null): void => {
        nodes.set(node.id, node);
        parents.set(node.id, parent);
        names.set(node.id, singleLine(node.text) || m.topics.empty);
        let stem = node.id.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 64) || 'node';
        if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem)) stem = 'node-' + stem;
        let slug = stem;
        let suffix = 2;
        while (used.has(slug.toLowerCase())) slug = stem + '-' + suffix++;
        used.add(slug.toLowerCase());
        slugs.set(node.id, slug);
        if (isTopicImage(node.image)) {
            const filename = slug + '.png';
            images.push({ filename, data: node.image.data.slice('data:image/png;base64,'.length) });
            // 保存先は階層を持つため、区切りの `/` を残して各要素だけをエンコードする。
            const directory = assetDirectory.split('/').map((segment) => destination(encodeURIComponent(segment))).join('/');
            imagePaths.set(node.id, './' + directory + '/' + filename);
        }
        for (const child of node.children) visit(child, node.id);
    };
    visit(doc.root, null);
    for (const node of doc.floating ?? []) visit(node, null);

    const reference = (id: string): string => {
        referenced.add(id);
        return '[' + escapeText(names.get(id)!) + '](#topic-' + slugs.get(id) + ')';
    };
    const pathTo = (id: string): string[] => {
        const path: string[] = [];
        let current: string | null = id;
        while (current !== null) {
            path.unshift(current);
            current = parents.get(current) ?? null;
        }
        return path;
    };
    const commonAncestor = (ids: string[]): string | null => {
        const first = pathTo(ids[0]);
        const others = ids.slice(1).map(pathTo);
        let ancestor: string | null = null;
        for (let i = 0; i < first.length; i++) {
            if (!others.every((path) => path[i] === first[i])) break;
            ancestor = first[i];
        }
        // 主トピックをまたぐ注釈を最後の章の内容と誤解させない。
        return ancestor === doc.root.id ? null : ancestor;
    };
    for (const [kind, items] of [[m.toolbar.boundary, doc.boundaries], [m.toolbar.summary, doc.summaries]] as const) {
        for (const item of items ?? []) {
            const ids = [...new Set(item.topicIds)].filter((id) => nodes.has(id));
            if (!ids.length) continue;
            const owner = commonAncestor(ids);
            const title = '**' + escapeText(kind) + (item.text.trim() ? '：' + escapeText(singleLine(item.text)) : '') + '**';
            const block = [title, '', escapeText(m.markdown.targets) + '：' + ids.map(reference).join('、')];
            const group = annotations.get(owner) ?? [];
            group.push(block.join('\n'));
            annotations.set(owner, group);
        }
    }
    for (const relation of doc.relationships ?? []) {
        if (!nodes.has(relation.from) || !nodes.has(relation.to)) continue;
        const entries = relations.get(relation.from) ?? [];
        entries.push(escapeText(m.toolbar.relationship) + ' → ' + reference(relation.to) +
            (relation.text.trim() ? '（' + escapeText(singleLine(relation.text)) + '）' : ''));
        relations.set(relation.from, entries);
    }

    const blank = (): void => {
        if (lines.length && lines[lines.length - 1] !== '') lines.push('');
    };
    const emitParagraph = (text: string, indent: string): void => {
        if (!text.trim()) return;
        blank();
        const parts = text.replace(/\r\n?/g, '\n').split('\n');
        for (let i = 0; i < parts.length; i++) {
            if (!parts[i].trim()) {
                blank();
            } else {
                const hardBreak = i + 1 < parts.length && parts[i + 1].trim() ? '  ' : '';
                lines.push(indent + escapeText(parts[i].trim()) + hardBreak);
            }
        }
    };
    const emitAnnotations = (owner: string | null, indent: string): void => {
        for (const block of annotations.get(owner) ?? []) {
            blank();
            for (const line of block.split('\n')) lines.push(indent + '>' + (line ? ' ' + line : ''));
            blank();
        }
    };
    const emit = (node: Topic, heading: number, indent: string): void => {
        const text = node.text.replace(/\r\n?/g, '\n').split('\n');
        const title = escapeText(text.shift()?.trim() || m.topics.empty);
        const linked = isSafeLink(node.link) ? '[' + title + '](' + destination(node.link!) + ')' : title;
        const anchor = referenced.has(node.id) ? '<a id="topic-' + slugs.get(node.id) + '"></a>' : '';
        const label = node.label?.trim() ? ' ' + labelSpan(node.label) : '';
        if (heading) blank();
        lines.push(indent + (heading ? '#'.repeat(heading) + ' ' : '- ') + anchor + linked + label);
        const bodyIndent = heading ? indent : indent + '    ';
        emitParagraph(text.join('\n'), bodyIndent);
        emitParagraph(node.note ?? '', bodyIndent);
        const image = imagePaths.get(node.id);
        if (image) {
            blank();
            lines.push(bodyIndent + '![' + escapeText(names.get(node.id)!) + '](' + image + ')');
        }
        if (relations.has(node.id)) {
            blank();
            for (const relation of relations.get(node.id)!) lines.push(bodyIndent + '- ' + relation);
        }
        if (node.children.length) {
            if (heading || image || node.note || text.length || relations.has(node.id)) blank();
            for (const child of node.children) emit(child, heading === 1 ? 2 : 0, bodyIndent);
        }
        emitAnnotations(node.id, bodyIndent);
        if (heading) blank();
    };
    emit(doc.root, 1, '');
    if (doc.floating?.length) {
        blank();
        lines.push('## ' + escapeText(m.topics.floating));
        for (const node of doc.floating) emit(node, 3, '');
    }
    if (annotations.has(null)) {
        blank();
        lines.push('## ' + escapeText(m.markdown.annotations));
        emitAnnotations(null, '');
    }
    return { text: lines.join('\n').trimEnd() + '\n', images };
}
