/**
 * @fileoverview src/shared/model.ts の単体テスト。
 *
 * 検証する仕様: 読込時の正規化（不正値・欠落値・重複 ID）、保存形式（キー順・未知キーの保持・末尾改行）、
 * 改行コードの統一、インデント付きテキストとの相互変換、貼り付け時の ID 振り直し、
 * XMind の操作に対応する木操作（親トピックの挿入、子孫 ID の収集、単一トピックの削除、まとめての折りたたみ）、
 * フリートピック（floating）の正規化・保存と、フリートピックのない旧形式の保存結果が変わらないこと。
 * 回帰リスク: 保存形式の変化による不要な差分、手書きファイルの読込失敗、未知キーの消失。
 */
import { describe, expect, it } from 'vitest';
import {
    MindmapFormatError,
    cloneWithNewIds,
    collectTopicIdsWithDescendants,
    countDescendants,
    createDefaultDoc,
    insertParentTopic,
    isSafeLink,
    isThemeId,
    normalizeDoc,
    normalizeLineEndings,
    topicImageDisplayDimensions,
    resizedTopicImageSize,
    parseOutline,
    removeTopicKeepChildren,
    serializeDoc,
    setCollapsedDeep,
    toOutline,
    type Topic
} from '../src/shared/model';

/**
 * 連番の ID を返す生成関数を作る。出力を決定的にするために使う。
 * @returns `id1`、`id2` … を順に返す関数。
 */
function sequentialIds(): () => string {
    let i = 0;
    return () => 'id' + ++i;
}

describe('topic images', () => {
    const image = {
        data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1ZkAAAAASUVORK5CYII=',
        width: 1, height: 1
    };

    it('埋め込み画像を保存・再読込・トピック複製で保持する', () => {
        const doc = normalizeDoc({ root: { text: '画像', image } });
        const restored = normalizeDoc(JSON.parse(serializeDoc(doc)));
        expect(restored.root.image).toEqual(image);
        expect(cloneWithNewIds(restored.root).image).toEqual(image);
        expect(cloneWithNewIds(restored.root).id).not.toBe(restored.root.id);
    });

    it('表示サイズを保存・復元しても PNG データと元の寸法を変更しない', () => {
        const resized = { ...image, width: 800, height: 400, displaySize: 640 };
        const doc = normalizeDoc({ root: { text: '', image: resized } });
        expect(normalizeDoc(JSON.parse(serializeDoc(doc))).root.image).toEqual(resized);
        expect(topicImageDisplayDimensions(resized)).toEqual({ width: 640, height: 320 });
        expect(topicImageDisplayDimensions(resized, 200)).toEqual({ width: 200, height: 100 });
        expect(topicImageDisplayDimensions({ ...resized, displaySize: undefined })).toEqual({ width: 280, height: 140 });
        expect(normalizeDoc({ root: { text: '', image: { ...resized, displaySize: -1 } } }).root.image)
            .toEqual({ ...image, width: 800, height: 400 });
    });

    it('対角線方向のドラッグで縦横比を保ち、表示長辺を制限する', () => {
        expect(resizedTopicImageSize(200, 100, 100, 50)).toBe(300);
        expect(resizedTopicImageSize(100, 200, -50, -100)).toBe(100);
        expect(resizedTopicImageSize(200, 100, 5000, 2500)).toBe(1024);
        expect(resizedTopicImageSize(200, 100, -5000, -2500)).toBe(24);
        expect(resizedTopicImageSize(200, 100, 0, 0)).toBe(200);
    });

    it('外部 URL・SVG・不正なサイズを読み込み時に除去する', () => {
        for (const bad of [
            { ...image, data: 'https://example.com/image.png' },
            { ...image, data: 'data:image/svg+xml;base64,AAAA' },
            { ...image, width: 0 },
            { ...image, height: 1025 },
            { ...image, width: 1.5 }
        ]) {
            expect(normalizeDoc({ root: { text: '', image: bad } }).root.image).toBeUndefined();
        }
    });
});

describe('normalizeDoc', () => {
    it('オブジェクトでない入力と root のない入力を、表示言語に依存しない理由コード付きで拒否する', () => {
        /**
         * normalizeDoc が投げたエラーの理由コードを返す。
         * @param raw - normalizeDoc へ渡す値。
         * @returns MindmapFormatError の code。例外が出ない、または別の例外の場合は undefined。
         */
        const codeOf = (raw: unknown): string | undefined => {
            try {
                normalizeDoc(raw);
            } catch (err) {
                return err instanceof MindmapFormatError ? err.code : undefined;
            }
            return undefined;
        };
        expect(codeOf(null)).toBe('notObject');
        expect(codeOf([])).toBe('notObject');
        expect(codeOf({})).toBe('noRoot');
        expect(codeOf({ root: { text: 'a', children: [1] } })).toBe('topicNotObject');
    });

    it('id のないトピックに位置から決定的な ID を付け、重複 ID は振り直す', () => {
        const doc = normalizeDoc({ root: { text: 'r', children: [{ text: 'a' }, { id: 'x', text: 'b' }, { id: 'x', text: 'c' }] } });
        expect(doc.root.id).toBe('p0');
        expect(doc.root.children[0].id).toBe('p0.0');
        expect(doc.root.children[1].id).toBe('x');
        expect(doc.root.children[2].id).not.toBe('x');
        const again = normalizeDoc({ root: { text: 'r', children: [{ text: 'a' }] } });
        expect(again.root.children[0].id).toBe('p0.0');
    });

    it('不正な値を既定値に戻し、不正な markers・note・style を削除する', () => {
        const doc = normalizeDoc({
            version: '2',
            layout: 'unknown',
            theme: 'constructor',
            root: { text: 1, collapsed: true, children: [{ text: null, markers: 'x', note: 3, style: [], collapsed: 'yes' }] }
        });
        expect(doc.version).toBe(1);
        expect(doc.layout).toBe('mindmap');
        expect(doc.theme).toBe('rainbow');
        expect(doc.root.text).toBe('1');
        expect(doc.root.collapsed).toBe(false);
        const child = doc.root.children[0];
        expect(child.text).toBe('');
        expect(child).not.toHaveProperty('markers');
        expect(child).not.toHaveProperty('note');
        expect(child).not.toHaveProperty('style');
        expect(child.collapsed).toBe(false);
    });

    it('markers から文字列以外を取り除き、有効な layout と theme は保持する', () => {
        const doc = normalizeDoc({ layout: 'org', theme: 'dark', root: { text: 'r', markers: ['priority-1', 2, 'task-50'] } });
        expect(doc.layout).toBe('org');
        expect(doc.theme).toBe('dark');
        expect(doc.root.markers).toEqual(['priority-1', 'task-50']);
    });

    it('テーマが欠けた文書はレインボーで補い、クラシックを明示した旧文書は保持する', () => {
        expect(normalizeDoc({ root: { text: 'R' } }).theme).toBe('rainbow');
        expect(normalizeDoc({ theme: 'classic', root: { text: 'R' } }).theme).toBe('classic');
    });
});

describe('serializeDoc', () => {
    it('旧形式の markers を保存し、UI から削除してもマップデータを失わない', () => {
        const text = serializeDoc(normalizeDoc({ root: { id: 'r', text: 'Root', markers: ['priority-1'] } }));
        expect(JSON.parse(text).root.markers).toEqual(['priority-1']);
    });

    it('外部リンクは HTTP(S) と mailto のみ許可し、不完全な URL を拒否する', () => {
        expect(isSafeLink('https://example.com/path')).toBe(true);
        expect(isSafeLink('mailto:user@example.com')).toBe(true);
        expect(isSafeLink('http://')).toBe(false);
        expect(isSafeLink('javascript:alert(1)')).toBe(false);
        expect(isSafeLink('https://example.com\njavascript:alert(1)')).toBe(false);
    });
    it('囲み枠・要約・関連線・ラベル・リンクを保存し、再読込後も保持する', () => {
        const source = {
            root: { id: 'r', text: 'Root', label: 'Goal', link: 'https://example.com', children: [{ id: 'a', text: 'A' }] },
            boundaries: [{ id: 'b1', topicIds: ['a'], text: 'Scope' }],
            summaries: [{ id: 's1', topicIds: ['a'], text: 'Result' }],
            relationships: [{ id: 'l1', from: 'r', to: 'a', text: 'relates' }]
        };
        const saved = serializeDoc(normalizeDoc(source));
        const reopened = normalizeDoc(JSON.parse(saved));
        expect(reopened.root.label).toBe('Goal');
        expect(reopened.root.link).toBe('https://example.com');
        expect(reopened.boundaries).toEqual(source.boundaries);
        expect(reopened.summaries).toEqual(source.summaries);
        expect(reopened.relationships).toEqual(source.relationships);
    });

    it('不正な注釈と危険なリンクを読み込み時に除く', () => {
        const doc = normalizeDoc({
            root: { id: 'r', text: 'R', link: 'javascript:alert(1)', label: 5 },
            boundaries: [{ id: 'ok', topicIds: ['r'], text: '' }, { id: 3, topicIds: [], text: 'bad' }],
            relationships: [{ id: 'bad', from: 'r', to: 3, text: '' }]
        });
        expect(doc.root).not.toHaveProperty('link');
        expect(doc.root).not.toHaveProperty('label');
        expect(doc.boundaries).toHaveLength(1);
        expect(doc.relationships).toEqual([]);
    });

    it('キー順を固定し、未知キーを保持して末尾改行付きで出力する', () => {
        const doc = normalizeDoc(JSON.parse(JSON.stringify({
            root: {
                children: [{ id: 'b', text: 'B', extra: { keep: true }, note: '', markers: [], style: {} }],
                text: 'R',
                id: 'a',
                note: 'メモ',
                style: { fill: '#ffffff' },
                collapsed: false
            },
            theme: 'rainbow',
            custom: 1,
            layout: 'logic',
            version: 1
        })));
        const text = serializeDoc(doc);
        expect(text.endsWith('}\n')).toBe(true);
        expect(text).toBe(JSON.stringify({
            version: 1,
            layout: 'logic',
            theme: 'rainbow',
            custom: 1,
            root: {
                id: 'a',
                text: 'R',
                note: 'メモ',
                style: { fill: '#ffffff' },
                children: [{ id: 'b', text: 'B', extra: { keep: true } }]
            }
        }, null, 2) + '\n');
    });

    it('保存結果を読み直して再保存しても内容が変わらない', () => {
        const first = serializeDoc(normalizeDoc({ root: { id: 'r', text: '中心', children: [{ id: 'c', text: '子\n2 行目', collapsed: true, children: [{ id: 'g', text: '孫' }] }] } }));
        const second = serializeDoc(normalizeDoc(JSON.parse(first)));
        expect(second).toBe(first);
    });
});

describe('createDefaultDoc', () => {
    it('中心トピックと主トピック 4 つを持つレインボーの既定文書を出力する', () => {
        const texts = { central: '中心トピック', main: (n: number) => '主トピック ' + n };
        const text = serializeDoc(createDefaultDoc(texts, sequentialIds()));
        expect(text).toBe(JSON.stringify({
            version: 1,
            layout: 'mindmap',
            theme: 'rainbow',
            root: {
                id: 'id1',
                text: '中心トピック',
                children: [1, 2, 3, 4].map((i) => ({ id: 'id' + (i + 1), text: '主トピック ' + i }))
            }
        }, null, 2) + '\n');
    });
});

describe('normalizeLineEndings', () => {
    it('CRLF と CR を LF に統一し、それ以外の文字は変えない', () => {
        expect(normalizeLineEndings('a\r\nb\rc\nd\\e ')).toBe('a\nb\nc\nd\\e ');
    });
});

describe('outline', () => {
    it('タブ・空白・箇条書き記号付きのテキストを階層に変換し、空行を無視する', () => {
        const roots = parseOutline('- A\r\n\t* B\r\n\r\n    1. C\n  + D\nE');
        expect(roots.map((n) => n.text)).toEqual(['A', 'E']);
        expect(roots[0].children.map((n) => n.text)).toEqual(['B', 'C', 'D']);
    });

    it('空のテキストからは何も作らない', () => {
        expect(parseOutline('\n  \n')).toEqual([]);
    });

    it('トピック内の改行を空白にしてタブインデントで出力する', () => {
        const node: Topic = { id: 'a', text: 'A\n 続き', children: [{ id: 'b', text: 'B', children: [{ id: 'c', text: 'C', children: [] }] }] };
        expect(toOutline(node, 0)).toBe('A 続き\n\tB\n\t\tC');
        expect(countDescendants(node)).toBe(2);
    });
});

describe('collectTopicIdsWithDescendants', () => {
    it('囲み枠の起点トピックから孫までを木の順で含め、重複を除く', () => {
        const child = t('child', [t('grandchild')]);
        const parent = t('parent', [child, t('sibling')]);
        expect(collectTopicIdsWithDescendants([parent, child])).toEqual(['parent', 'child', 'grandchild', 'sibling']);
        expect(collectTopicIdsWithDescendants([])).toEqual([]);
    });
});

describe('cloneWithNewIds', () => {
    it('子孫を含むすべての ID を振り直し、元のトピックは変更しない', () => {
        const node: Topic = { id: 'a', text: 'A', note: 'n', children: [{ id: 'b', text: 'B', children: [] }] };
        const copy = cloneWithNewIds(node);
        expect(copy.id).not.toBe('a');
        expect(copy.children[0].id).not.toBe('b');
        expect(copy.note).toBe('n');
        expect(node.id).toBe('a');
        expect(node.children[0].id).toBe('b');
    });
});

/**
 * 子を持たないトピックを作る。テストの木を短く書くために使う。
 * @param id - ID と表示テキスト。
 * @param children - 子トピック。
 * @returns トピック。
 */
function t(id: string, children: Topic[] = []): Topic {
    return { id, text: id, children };
}

describe('insertParentTopic', () => {
    it('元の位置に新しいトピックを入れ、元のトピックをその子にする', () => {
        const b = t('b', [t('b1')]);
        const root = t('r', [t('a'), b, t('c')]);
        expect(insertParentTopic(root, b, t('p'))).toBe(true);
        expect(root.children.map((n) => n.id)).toEqual(['a', 'p', 'c']);
        expect(root.children[1].children).toEqual([b]);
        expect(b.children.map((n) => n.id)).toEqual(['b1']);
    });

    it('親の子でないトピックには何もしない', () => {
        const root = t('r', [t('a')]);
        expect(insertParentTopic(root, t('x'), t('p'))).toBe(false);
        expect(root.children.map((n) => n.id)).toEqual(['a']);
    });
});

describe('removeTopicKeepChildren', () => {
    it('トピックだけを削除し、子を同じ位置へ順序を保って繰り上げる', () => {
        const b = t('b', [t('b1'), t('b2')]);
        const root = t('r', [t('a'), b, t('c')]);
        expect(removeTopicKeepChildren(root, b)).toBe(true);
        expect(root.children.map((n) => n.id)).toEqual(['a', 'b1', 'b2', 'c']);
    });

    it('子がなければ通常の削除と同じ結果になり、親の子でなければ何もしない', () => {
        const a = t('a');
        const root = t('r', [a, t('c')]);
        expect(removeTopicKeepChildren(root, t('x'))).toBe(false);
        expect(removeTopicKeepChildren(root, a)).toBe(true);
        expect(root.children.map((n) => n.id)).toEqual(['c']);
    });
});

describe('setCollapsedDeep', () => {
    it('子を持つ子孫だけを折りたたみ、includeSelf が false なら起点は変えない', () => {
        const a = t('a', [t('a1', [t('a11')]), t('a2')]);
        const root = t('r', [a]);
        expect(setCollapsedDeep(root, true, false)).toBe(true);
        expect(root.collapsed).toBeUndefined();
        expect(a.collapsed).toBe(true);
        expect(a.children[0].collapsed).toBe(true);
        expect(a.children[1].collapsed).toBeUndefined();
        expect(setCollapsedDeep(root, true, false)).toBe(false);
    });

    it('すべて展開すると起点を含めて展開する', () => {
        const a = t('a', [t('a1', [t('a11')])]);
        a.collapsed = true;
        a.children[0].collapsed = true;
        expect(setCollapsedDeep(a, false, true)).toBe(true);
        expect(a.collapsed).toBe(false);
        expect(a.children[0].collapsed).toBe(false);
    });
});

describe('floating topics', () => {
    it('フリートピックを正規化し、ID を f 形式で補完して、中心トピックと重複する ID を振り直す', () => {
        const doc = normalizeDoc({
            root: { id: 'r', text: 'R' },
            floating: [
                { text: 'F', position: { x: 10.5, y: -20 }, children: [{ text: 'F1', position: { x: 1, y: 2 } }] },
                { id: 'r', text: 'dup', position: { x: 'a', y: 3 } }
            ]
        });
        expect(doc.floating![0].id).toBe('pf0');
        expect(doc.floating![0].position).toEqual({ x: 10.5, y: -20 });
        expect(doc.floating![0].children[0].id).toBe('pf0.0');
        // 木の中のトピックが持つ位置は使わないため削除する
        expect(doc.floating![0].children[0]).not.toHaveProperty('position');
        expect(doc.floating![1].id).not.toBe('r');
        // 不正な位置は中心トピックの下に並べた位置にする
        expect(doc.floating![1].position).toEqual({ x: 0, y: 180 });
    });

    it('floating が配列でなければ削除し、木の中のトピックの position も削除する', () => {
        const doc = normalizeDoc({ root: { text: 'R', position: { x: 1, y: 1 }, children: [{ text: 'A', position: { x: 5, y: 5 } }] }, floating: 'x' });
        expect(doc).not.toHaveProperty('floating');
        expect(doc.root).not.toHaveProperty('position');
        expect(doc.root.children[0]).not.toHaveProperty('position');
    });

    it('フリートピックを root の後に position 付きで保存し、空なら floating を出力しない', () => {
        const doc = normalizeDoc({ root: { id: 'r', text: 'R' }, floating: [{ id: 'f', text: 'F', note: 'n', position: { x: 1, y: 2 } }] });
        const text = serializeDoc(doc);
        expect(Object.keys(JSON.parse(text))).toEqual(['version', 'layout', 'theme', 'root', 'floating']);
        expect(JSON.parse(text).floating).toEqual([{ id: 'f', text: 'F', position: { x: 1, y: 2 }, note: 'n' }]);
        expect(serializeDoc(normalizeDoc(JSON.parse(text)))).toBe(text);
        doc.floating = [];
        expect(JSON.parse(serializeDoc(doc))).not.toHaveProperty('floating');
    });

    it('フリートピックのない旧形式の文書は保存形式が変わらない', () => {
        const source = JSON.stringify({ version: 1, layout: 'mindmap', theme: 'classic', root: { id: 'r', text: 'R' } }, null, 2) + '\n';
        expect(serializeDoc(normalizeDoc(JSON.parse(source)))).toBe(source);
    });
});

describe('isThemeId', () => {
    it('Object.prototype のキーをテーマとして受け付けない', () => {
        expect(isThemeId('classic')).toBe(true);
        expect(isThemeId('constructor')).toBe(false);
        expect(isThemeId('toString')).toBe(false);
    });
});
