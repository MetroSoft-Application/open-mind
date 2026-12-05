/**
 * @fileoverview マインドマップから draw.io の図データを作る処理（src/webview/drawio-export.ts）の単体テスト。
 * 検証する仕様: トピック・親子の線・ラベル・画像・囲み枠・要約・関連線の図形と ID、メモ・リンクの属性、利用者入力のエスケープ、
 * 書き出し画像の原点への座標の平行移動、レイアウトごとの線の形（組織図は直角、それ以外は曲線）。
 * 回帰リスク: ID の重複や座標の原点ずれは、draw.io で開いたときの図の欠落・位置ずれになる。
 */
import { describe, expect, it } from 'vitest';
import { normalizeDoc } from '../src/shared/model';
import { THEMES } from '../src/shared/themes';
import { buildMindmapDrawioModel } from '../src/webview/drawio-export';
import { computeLayout, type TextMeasurer } from '../src/webview/layout';
import { buildIndex } from '../src/webview/topic-index';

/**
 * font 指定の文字サイズの半分を 1 文字の幅とする近似の計測。
 * @param text - 文字列。
 * @param font - Canvas の font 指定。
 * @returns 幅（px）。
 */
const measure: TextMeasurer = (text, font) => Array.from(text).length * Number(/([\d.]+)px/.exec(font)![1]) * 0.5;

/** 1x1 の PNG。 */
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/**
 * 図データを作る。
 * @param layoutId - レイアウト。
 * @returns 図データとレイアウト。
 */
function build(layoutId: 'mindmap' | 'logic' | 'org') {
    const doc = normalizeDoc({
        layout: layoutId, theme: 'classic',
        root: {
            id: 'r', text: 'Root <&>\nsecond line', children: [
                { id: 'a', text: 'A', label: 'tag', note: 'memo "x"', link: 'https://example.com/?a=1&b=2', children: [{ id: 'a1', text: 'A1' }] },
                { id: 'b', text: 'B', image: { data: PNG, width: 1, height: 1 } }
            ]
        },
        boundaries: [{ id: 'bx', topicIds: ['a'], text: 'box' }],
        summaries: [{ id: 'sm', topicIds: ['a', 'b'], text: 'sum' }],
        relationships: [{ id: 'rel', from: 'a1', to: 'b', text: 'link<1>' }]
    });
    const layout = computeLayout(doc, buildIndex(doc), THEMES.classic, measure);
    const origin = { x: -500, y: -300 };
    return { xml: buildMindmapDrawioModel(layout, THEMES.classic, origin, { w: 1000, h: 600 }), layout, origin };
}

describe('buildMindmapDrawioModel', () => {
    it('すべての描画要素を種類の接頭辞付きの ID で含める', () => {
        const { xml } = build('mindmap');
        for (const id of ['topic:r', 'topic:a', 'topic:a1', 'topic:b', 'edge:a', 'edge:a1', 'edge:b', 'label:a', 'image:b',
            'boundary:bx', 'boundary-text:bx', 'summary:sm', 'summary-text:sm', 'relationship:rel']) {
            expect(xml).toContain(`id="${id}"`);
        }
    });

    it('ページ名は中心トピックの 1 行目にし、利用者の入力を XML 属性としてエスケープする', () => {
        const { xml } = build('mindmap');
        expect(xml).toContain('name="Root &lt;&amp;&gt;"');
        expect(xml).toContain('value="Root &lt;&amp;&gt;&#10;second line"');
        expect(xml).toContain('tooltip="memo &quot;x&quot;"');
        expect(xml).toContain('link="https://example.com/?a=1&amp;b=2"');
        expect(xml).toContain('value="link&lt;1&gt;"');
        expect(xml).not.toMatch(/<[^>]*\son[a-z]+=/i);
    });

    it('座標を書き出し画像の原点からの位置へ平行移動し、大きさと背景色を図に設定する', () => {
        const { xml, layout, origin } = build('mindmap');
        const a = layout.get('a')!;
        const x = Math.round((a.x - origin.x) * 100) / 100;
        expect(xml).toContain(`<mxGeometry x="${x}" y="${Math.round((a.y - origin.y) * 100) / 100}"`);
        expect(xml).toContain('pageWidth="1000" pageHeight="600"');
        expect(xml).toContain(`background="${THEMES.classic.background}"`);
    });

    it('組織図の親子の線は直角、それ以外は曲線にし、関連線は破線にする', () => {
        expect(build('org').xml).toContain('edgeStyle=orthogonalEdgeStyle;rounded=0;endArrow=none');
        expect(build('logic').xml).toContain('curved=1;endArrow=none');
        expect(build('logic').xml).not.toContain('orthogonalEdgeStyle');
        expect(build('mindmap').xml).toMatch(/id="relationship:rel"[^>]*style="edgeStyle=none;[^"]*dashed=1;/);
    });
});
