/**
 * @fileoverview レイアウト計算（src/webview/layout.ts）の単体テスト。
 * 検証する仕様: 文字の折り返しと計測、3 種類のレイアウトの配置規則（中心が原点、左右の振り分け、親子・兄弟の間隔）、
 * 折りたたみ、囲み枠とラベルによる間隔の拡大、フリートピックの位置、テーマとスタイルによる配色、接続点と接続線の形、
 * 外接矩形（ラベル・囲み枠・関連線を含む）、関連線の経路のキャッシュ。
 * 回帰リスク: 間隔や基準点の誤りは画面・書き出し・draw.io の位置ずれになり、キャッシュの誤りは古い経路の描画になる。
 * 文字幅は「文字数 × 文字サイズ × 0.5」の近似で計測し、Canvas のない環境でも結果を決定的にする。
 */
import { describe, expect, it } from 'vitest';
import { normalizeDoc, type MindmapDoc } from '../src/shared/model';
import { THEMES, contrastText, mixColor } from '../src/shared/themes';
import { summaryBracketGeometry } from '../src/webview/annotation-geometry';
import {
    ANNOTATION_FONT, BOUNDARY_PADDING, ORG_V_GAP, TOGGLE_RADIUS, V_GAP, colorsOf, computeLayout, isValidColor, measureNode, wrapText,
    type MapLayout, type RouteCache, type TextMeasurer
} from '../src/webview/layout';
import { buildIndex } from '../src/webview/topic-index';

/**
 * font 指定の文字サイズの半分を 1 文字の幅とする近似の計測。
 * @param text - 文字列。
 * @param font - Canvas の font 指定（`<数値>px` を含む）。
 * @returns 幅（px）。
 */
const measure: TextMeasurer = (text, font) => Array.from(text).length * Number(/([\d.]+)px/.exec(font)![1]) * 0.5;

/**
 * 文書の元データを正規化してレイアウトを計算する。
 * @param raw - JSON 相当の文書。
 * @param routeCache - 関連線の経路のキャッシュ。
 * @returns 文書とレイアウト。
 */
function layoutOf(raw: unknown, routeCache?: RouteCache): { doc: MindmapDoc; layout: MapLayout } {
    const doc = normalizeDoc(raw);
    return { doc, layout: computeLayout(doc, buildIndex(doc), THEMES[doc.theme], measure, null, routeCache) };
}

/**
 * 子の ID を持つ中心トピックの文書を作る。
 * @param layout - レイアウト。
 * @param children - 主トピック。
 * @param extra - 文書に足すキー（注釈・フリートピック・テーマなど）。
 * @returns 文書の元データ。
 */
function docWith(layout: string, children: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { layout, theme: 'rainbow', root: { id: 'r', text: 'root', children }, ...extra };
}

describe('wrapText', () => {
    const font = '10px x';

    it('空白で区切れる位置で単語単位に折り返す', () => {
        expect(wrapText('ab cd ef', font, 20, measure)).toEqual(['ab', 'cd', 'ef']);
    });

    it('空白のない長い語は文字単位で折り返し、折り返し位置の空白は行頭に残さない', () => {
        expect(wrapText('abcdefghij', font, 20, measure)).toEqual(['abcd', 'efgh', 'ij']);
        expect(wrapText('abcd efgh', font, 20, measure)).toEqual(['abcd', 'efgh']);
    });

    it('改行と空行を保つ', () => {
        expect(wrapText('a\n\nb', font, 20, measure)).toEqual(['a', '', 'b']);
        expect(wrapText('', font, 20, measure)).toEqual(['']);
    });

    it('サロゲートペアを 1 文字として扱い、途中で分割しない', () => {
        expect(wrapText('😀😀😀😀😀', font, 20, measure)).toEqual(['😀😀😀😀', '😀']);
    });
});

describe('measureNode', () => {
    it('深さに応じた余白で大きさを求め、最小幅 36px を下回らない', () => {
        const root = measureNode({ id: 'r', text: 'root', children: [] }, null, 0, '#000000', measure);
        expect({ w: root.w, h: root.h }).toEqual({ w: 88, h: 55 });
        const empty = measureNode({ id: 'e', text: '', children: [] }, null, 2, '#000000', measure);
        expect(empty.w).toBe(36);
    });

    it('メモのアイコン分だけ幅を広げる', () => {
        const plain = measureNode({ id: 'a', text: 'A', children: [] }, null, 1, '', measure);
        const noted = measureNode({ id: 'a', text: 'A', note: 'n', children: [] }, null, 1, '', measure);
        expect(noted.contentW - plain.contentW).toBe(18);
    });

    it('画像の表示寸法を高さに含め、リサイズのプレビューは対象のトピックだけに適用する', () => {
        const image = { data: 'data:image/png;base64,iVBORw0KGgo=', width: 48, height: 32 };
        const node = { id: 'i', text: 'I', image, children: [] };
        const info = measureNode(node, null, 2, '', measure);
        expect({ w: info.imageW, h: info.imageH }).toEqual({ w: 48, h: 32 });
        const preview = measureNode(node, null, 2, '', measure, { node, image, size: 96 });
        expect({ w: preview.imageW, h: preview.imageH }).toEqual({ w: 96, h: 64 });
        expect(preview.h - info.h).toBe(32);
        const other = measureNode({ ...node }, null, 2, '', measure, { node, image, size: 96 });
        expect(other.imageW).toBe(48);
    });
});

describe('computeLayout: マインドマップ', () => {
    const mains = ['A', 'B', 'C', 'D'].map((t) => ({ id: t.toLowerCase(), text: t }));

    it('中心トピックの中心を原点にし、主トピックを上から右側へ詰めて残りを左側へ置く', () => {
        const { layout } = layoutOf(docWith('mindmap', mains));
        const root = layout.get('r')!;
        expect(root.x + root.w / 2).toBe(0);
        expect(root.y + root.h / 2).toBe(0);
        expect(['a', 'b', 'c', 'd'].map((id) => layout.get(id)!.side)).toEqual([1, 1, -1, -1]);
        expect(layout.get('a')!.x).toBe(root.x + root.w + 64);
        const c = layout.get('c')!;
        expect(c.x + c.w).toBe(root.x - 64);
    });

    it('同じ側の主トピックを兄弟の間隔で上から並べ、全体を上下中央にそろえる', () => {
        const { layout } = layoutOf(docWith('mindmap', mains));
        const a = layout.get('a')!;
        const b = layout.get('b')!;
        expect(b.y - (a.y + a.h)).toBe(V_GAP);
        expect(a.y + (b.y + b.h)).toBe(0);
    });

    it('主トピックの枝の色をテーマの色の順に割り当て、主トピックを枝の色で塗る', () => {
        const { layout } = layoutOf(docWith('mindmap', mains));
        const colors = THEMES.rainbow.branchColors!;
        expect(['a', 'b', 'c', 'd'].map((id) => layout.get(id)!.colors.fill)).toEqual(colors.slice(0, 4));
    });

    it('折りたたんだトピックの子孫は配置しない', () => {
        const { layout } = layoutOf(docWith('mindmap', [{ id: 'a', text: 'A', collapsed: true, children: [{ id: 'a1', text: 'A1' }] }]));
        expect(layout.has('a')).toBe(true);
        expect(layout.has('a1')).toBe(false);
        expect(layout.get('a')!.kids).toEqual([]);
    });
});

describe('computeLayout: ロジック図と組織図', () => {
    it('ロジック図はすべて右へ展開し、親子の間隔は中心から 64px、それ以外は 40px', () => {
        const { layout } = layoutOf(docWith('logic', [{ id: 'a', text: 'A', children: [{ id: 'a1', text: 'A1' }] }, { id: 'b', text: 'B' }]));
        const root = layout.get('r')!;
        const a = layout.get('a')!;
        expect([a.side, layout.get('b')!.side, layout.get('a1')!.side]).toEqual([1, 1, 1]);
        expect(a.x).toBe(root.x + root.w + 64);
        expect(layout.get('a1')!.x).toBe(a.x + a.w + 40);
    });

    it('組織図は子の行を親の下 46px に置き、親を子の並びの左右中央にそろえる', () => {
        const { layout } = layoutOf(docWith('org', [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }, { id: 'c', text: 'C' }]));
        const root = layout.get('r')!;
        const a = layout.get('a')!;
        const c = layout.get('c')!;
        expect(a.y).toBe(root.y + root.h + ORG_V_GAP);
        expect(root.x + root.w / 2).toBe((a.x + c.x + c.w) / 2);
        expect(a.side).toBe(0);
    });
});

describe('computeLayout: 囲み枠とラベルによる間隔', () => {
    const siblings = [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }];
    /**
     * ロジック図で 2 つの主トピックの縦の間隔を返す。
     * @param extra - 文書に足すキー。
     * @param kids - 主トピック。
     * @returns B の上端と A の下端の距離。
     */
    const gap = (extra: Record<string, unknown>, kids: unknown[] = siblings): number => {
        const { layout } = layoutOf(docWith('logic', kids, extra));
        return layout.get('b')!.y - (layout.get('a')!.y + layout.get('a')!.h);
    };

    it('囲み枠のない兄弟の間隔は変えない', () => {
        expect(gap({})).toBe(V_GAP);
    });

    it('片方を囲む枠は、はみ出し（余白 12px）と最小間隔 6px の分だけ間隔を広げる', () => {
        expect(gap({ boundaries: [{ id: 'x', topicIds: ['b'], text: '' }] })).toBe(BOUNDARY_PADDING + 6);
    });

    it('囲み枠のラベルの高さ（18px）も上へのはみ出しに含める', () => {
        expect(gap({ boundaries: [{ id: 'x', topicIds: ['b'], text: 'label' }] })).toBe(BOUNDARY_PADDING + 18 + 6);
    });

    it('同じ枠に囲まれた兄弟どうしの間隔は広げない', () => {
        expect(gap({ boundaries: [{ id: 'x', topicIds: ['a', 'b'], text: '' }] })).toBe(V_GAP);
    });

    it('トピックのラベルの高さを上に確保する', () => {
        // 主トピックのラベルは 18px の文字で、上端との間隔 9px と縁取り 4px を足して 31px
        expect(gap({}, [{ id: 'a', text: 'A' }, { id: 'b', text: 'B', label: 'L' }])).toBe(V_GAP + 31);
    });

    it('組織図で子の囲み枠のラベルが親からの連結線に届く場合だけ子の行を下げる', () => {
        const kids = [{ id: 'a', text: 'A' }];
        const plain = layoutOf(docWith('org', kids)).layout;
        const boxed = layoutOf(docWith('org', kids, { boundaries: [{ id: 'x', topicIds: ['a'], text: 'label' }] })).layout;
        // はみ出し 30px + 最小間隔 6px - 連結線までの距離 23px = 13px
        expect(boxed.get('a')!.y - plain.get('a')!.y).toBe(13);
    });
});

describe('computeLayout: フリートピック', () => {
    it('保存した位置を左端・縦方向の中央として置き、子を右へ展開する', () => {
        const { layout } = layoutOf(docWith('mindmap', [{ id: 'a', text: 'A' }],
            { floating: [{ id: 'f', text: 'F', position: { x: 300, y: 200 }, children: [{ id: 'f1', text: 'F1' }] }] }));
        const f = layout.get('f')!;
        expect(f.x).toBe(300);
        expect(f.y + f.h / 2).toBe(200);
        expect(layout.get('f1')!.x).toBe(f.x + f.w + 40);
        expect(f.parentInfo).toBeNull();
    });

    it('組織図でも保存した位置を左端・縦方向の中央とし、子を下へ展開する', () => {
        const { layout } = layoutOf(docWith('org', [], { floating: [{ id: 'f', text: 'F', position: { x: -50, y: 80 }, children: [{ id: 'f1', text: 'F1' }] }] }));
        const f = layout.get('f')!;
        expect(f.x).toBe(-50);
        expect(f.y + f.h / 2).toBe(80);
        expect(layout.get('f1')!.y).toBe(f.y + f.h + ORG_V_GAP);
    });

    it('枝の色は主トピックの続きの番号で割り当てる', () => {
        const { layout } = layoutOf(docWith('mindmap', [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }],
            { floating: [{ id: 'f', text: 'F', position: { x: 0, y: 300 } }] }));
        expect(layout.get('f')!.branchColor).toBe(THEMES.rainbow.branchColors![2]);
    });
});

describe('colorsOf', () => {
    const theme = THEMES.rainbow;
    /**
     * 深さと枝の色とスタイルだけを持つ配置情報で配色を求める。
     * @param depth - 深さ。
     * @param style - 個別スタイル。
     * @returns 配色。
     */
    const colors = (depth: number, style?: Record<string, unknown>) =>
        colorsOf({ ...measureNode({ id: 'x', text: 'x', style, children: [] }, null, depth, '#e5534b', measure) }, theme);

    it('中心は中心の配色、主トピックは枝の色で枠線なし、サブは枝の色を背景色へ混ぜて枝の色の枠線を付ける', () => {
        expect(colors(0)).toEqual({ fill: theme.rootFill, text: theme.rootText, stroke: 'none', branch: '#e5534b' });
        expect(colors(1)).toEqual({ fill: '#e5534b', text: contrastText('#e5534b'), stroke: 'none', branch: '#e5534b' });
        expect(colors(2).fill).toBe(mixColor('#e5534b', theme.background, 1 - 0.8));
        expect(colors(3).fill).toBe(mixColor('#e5534b', theme.background, 1 - 0.6));
        expect(colors(9).fill).toBe(mixColor('#e5534b', theme.background, 1 - 0.1));
        expect(colors(2).stroke).toBe('#e5534b');
    });

    it('有効な個別スタイルの色で上書きし、塗り色に合わせて文字色を選ぶ。不正な値は無視する', () => {
        expect(colors(2, { fill: '#000000' })).toMatchObject({ fill: '#000000', text: '#ffffff' });
        expect(colors(2, { fill: '#000000', color: '#123456' }).text).toBe('#123456');
        expect(colors(2, { fill: 'red', color: 'url(x)' })).toEqual(colors(2));
        expect(isValidColor('#ABCDEF')).toBe(true);
        expect(isValidColor('#abc')).toBe(false);
    });
});

describe('MapLayout の幾何', () => {
    it('マインドマップの中心トピックからの接続線は中心から出る曲線になる', () => {
        const { layout } = layoutOf(docWith('mindmap', [{ id: 'a', text: 'A' }]));
        const a = layout.get('a')!;
        expect(layout.edgePath(layout.get('r')!, a)).toMatch(/^M0,0 C/);
        expect(layout.childAnchor(a)).toEqual({ x: a.x, y: a.y + a.h / 2 });
    });

    it('組織図の接続線は親の下辺中央から連結線を経て子の上辺中央へ直角に曲がる', () => {
        const { layout } = layoutOf(docWith('org', [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }]));
        const root = layout.get('r')!;
        const a = layout.get('a')!;
        const px = root.x + root.w / 2;
        const py = root.y + root.h;
        expect(layout.edgePath(root, a)).toBe(`M${px},${py} V${py + ORG_V_GAP / 2} H${a.x + a.w / 2} V${a.y}`);
        expect(layout.togglePosition(a)).toEqual({ x: a.x + a.w / 2, y: a.y + a.h + TOGGLE_RADIUS + 1 });
    });

    it('左右展開の折りたたみトグルは親側の接続点から展開方向へ半径 + 1px の位置に置く', () => {
        const { layout } = layoutOf(docWith('logic', [{ id: 'a', text: 'A', children: [{ id: 'a1', text: 'A1' }] }]));
        const a = layout.get('a')!;
        expect(layout.togglePosition(a)).toEqual({ x: a.x + a.w + TOGGLE_RADIUS + 1, y: a.y + a.h / 2 });
    });

    it('boundsFor は表示中のトピックだけで外接矩形を作り、なければ null を返す', () => {
        const { layout } = layoutOf(docWith('logic', [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }]));
        const a = layout.get('a')!;
        const b = layout.get('b')!;
        expect(layout.boundsFor(['a', 'b', 'missing'])).toEqual({ x: a.x, y: a.y, w: Math.max(a.x + a.w, b.x + b.w) - a.x, h: b.y + b.h - a.y });
        expect(layout.boundsFor(['missing'])).toBeNull();
    });

    it('囲み枠の範囲は起点の子孫とラベルを含み、折りたたんだ子孫は含めない', () => {
        const { layout } = layoutOf(docWith('logic', [{ id: 'a', text: 'A', label: 'LL', children: [{ id: 'a1', text: 'A1' }] }]));
        const b = layout.boundaryBoundsFor(['a'])!;
        const a1 = layout.get('a1')!;
        const label = layout.topicLabelExtent(layout.get('a')!)!;
        expect(b.x + b.w).toBe(a1.x + a1.w);
        expect(b.y).toBe(Math.min(label.top, a1.y));
        const collapsed = layoutOf(docWith('logic', [{ id: 'a', text: 'A', collapsed: true, children: [{ id: 'a1', text: 'A1' }] }])).layout;
        const a = collapsed.get('a')!;
        expect(collapsed.boundaryBoundsFor(['a'])).toEqual({ x: a.x, y: a.y, w: a.w, h: a.h });
    });

    it('全体の外接矩形は囲み枠の余白とラベル、要約、関連線を含む', () => {
        const { layout } = layoutOf(docWith('logic', [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], {
            boundaries: [{ id: 'x', topicIds: ['a'], text: 'boundary' }],
            summaries: [{ id: 's', topicIds: ['a', 'b'], text: 'summary' }],
            relationships: [{ id: 'rel', from: 'a', to: 'b', text: 'rel' }]
        }));
        // 各要素の範囲（トピック、囲み枠の余白とラベル、要約の括弧とラベル、関連線）から期待値を組み立て、厳密に比較する
        const xs: number[] = [];
        const ys: number[] = [];
        for (const info of layout.values()) {
            xs.push(info.x, info.x + info.w);
            ys.push(info.y, info.y + info.h);
        }
        const box = layout.boundaryBoundsFor(['a'])!;
        xs.push(box.x - BOUNDARY_PADDING, box.x + box.w + BOUNDARY_PADDING, box.x + measure('boundary', ANNOTATION_FONT));
        ys.push(box.y - 30, box.y + box.h + BOUNDARY_PADDING);
        const bracket = summaryBracketGeometry(layout.boundsFor(['a', 'b'])!);
        xs.push(bracket.lineX, bracket.labelX + measure('summary', ANNOTATION_FONT));
        ys.push(bracket.topY, bracket.bottomY);
        const route = layout.relationshipRoutes(layout.doc.relationships!)[0]!;
        xs.push(route.bounds.x, route.bounds.x + route.bounds.w);
        ys.push(route.bounds.y, route.bounds.y + route.bounds.h);
        const minX = Math.min(...xs);
        const minY = Math.min(...ys);
        expect(layout.bounds()).toEqual({ x: minX, y: minY, w: Math.max(...xs) - minX, h: Math.max(...ys) - minY });
    });
});

describe('MapLayout.relationshipRoutes', () => {
    const raw = () => docWith('logic', [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }, { id: 'c', text: 'C', collapsed: true, children: [{ id: 'c1', text: 'C1' }] }], {
        relationships: [{ id: 'r1', from: 'a', to: 'b', text: '' }, { id: 'r2', from: 'a', to: 'c1', text: 'hidden' }]
    });

    it('関連線がなければ空配列、端点が表示されていない線は null を入力の順に返す', () => {
        const { layout } = layoutOf(raw());
        expect(layout.relationshipRoutes([])).toEqual([]);
        const routes = layout.relationshipRoutes(layout.doc.relationships!);
        expect(routes).toHaveLength(2);
        expect(routes[0]!.path).toMatch(/^M/);
        expect(routes[1]).toBeNull();
    });

    it('同じレイアウトと配列では計算結果を再利用し、配列の長さが変われば計算し直す', () => {
        const { layout } = layoutOf(raw());
        const items = layout.doc.relationships!;
        const first = layout.relationshipRoutes(items);
        expect(layout.relationshipRoutes(items)).toBe(first);
        items.push({ id: 'r3', from: 'b', to: 'a', text: '' });
        expect(layout.relationshipRoutes(items)).toHaveLength(3);
    });

    it('レイアウトを作り直しても入力が同じなら結果を再利用し、内容が変われば計算し直す', () => {
        const cache: RouteCache = { current: null };
        const first = layoutOf(raw(), cache).layout;
        const routes = first.relationshipRoutes(first.doc.relationships!);
        const second = layoutOf(raw(), cache).layout;
        expect(second.relationshipRoutes(second.doc.relationships!)).toBe(routes);
        const changed = raw();
        (changed.relationships as Array<{ text: string }>)[0].text = 'changed';
        const third = layoutOf(changed, cache).layout;
        expect(third.relationshipRoutes(third.doc.relationships!)).not.toBe(routes);
    });
});
