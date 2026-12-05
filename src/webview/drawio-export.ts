/**
 * @fileoverview 表示中のマインドマップを、draw.io で再編集できる図データ（mxfile XML）へ変換する。
 *
 * 実行境界: Webview（DOM に依存しない。レイアウト結果と文字幅の計測だけを使い、テストからも直接呼ぶ）。
 * 主要な入出力: MapLayout・テーマ・書き出し画像の原点と大きさ -> buildDrawioModel の mxfile XML。
 * 副作用: 文書は変更しない。関連線の経路を MapLayout から取得するため、そのレイアウトの RouteCache が更新されることがある。
 * 不変条件: 座標は書き出し SVG と同じ（外接矩形に余白を足した左上が原点）にし、draw.io で開いたときの見た目を合わせる。
 *           図形 ID は種類の接頭辞と元の ID を「:」でつなぎ、接頭辞どうしの前方一致で ID が重ならないようにする。
 */
import { buildDrawioModel, pathPoints, type DrawioEdge, type DrawioVertex } from '../shared/drawio';
import type { Theme } from '../shared/themes';
import { summaryBracketGeometry } from './annotation-geometry';
import {
    ANNOTATION_FONT, BOUNDARY_LABEL_OFFSET, BOUNDARY_PADDING, IMAGE_GAP, ORG_V_GAP, SUMMARY_ARM, TOPIC_LABEL_GAP,
    topicLabelFontSize, type MapLayout, type Point
} from './layout';

/** draw.io の図で注釈の文字に使う大きさ（px）。画面の注釈（ANNOTATION_FONT）と同じにする。 */
const DRAWIO_ANNOTATION_FONT_SIZE = 12;

/**
 * draw.io の図データを作る。トピックは角丸の箱、親子の線はトピックにつないだ線（組織図は直角、それ以外は曲線）、
 * ラベルは文字だけの図形、囲み枠は破線の角丸枠、要約は括弧の形の図形と文字、関連線は両端のトピックにつないだ破線にする。
 * メモは draw.io のツールチップ、リンクは draw.io のリンクとして持たせる。メモのアイコンは図データに含めない。
 * draw.io はツールチップを HTML として表示するため、メモの改行は draw.io 上では 1 行にまとまる（ファイル内の文字はそのまま残る）。
 * @param layout - 表示中のレイアウト。
 * @param theme - テーマ。
 * @param origin - 図の原点にするマインドマップの座標（書き出し画像の左上）。
 * @param size - 図の大きさ（書き出し画像の幅と高さ）。
 * @returns mxfile XML。
 */
export function buildMindmapDrawioModel(layout: MapLayout, theme: Theme, origin: Point, size: { w: number; h: number }): string {
    const doc = layout.doc;
    /**
     * マインドマップの座標を図の座標へ移す。
     * @param x - マインドマップの X 座標。
     * @param y - マインドマップの Y 座標。
     * @returns 図の座標。
     */
    const at = (x: number, y: number): Point => ({ x: x - origin.x, y: y - origin.y });
    const accent = theme.annotation;
    const underlay: DrawioVertex[] = [];
    const edges: DrawioEdge[] = [];
    const vertices: DrawioVertex[] = [];
    /**
     * 注釈の文字だけの図形を作る。幅は画面と同じフォントで測る。
     * @param id - 図形 ID。
     * @param text - 文字。
     * @param x - 文字の左端の X 座標（マインドマップの座標）。
     * @param cy - 文字の中央の Y 座標。
     * @returns 文字の図形。
     */
    const annotationText = (id: string, text: string, x: number, cy: number): DrawioVertex => {
        const w = Math.ceil(layout.measure(text, ANNOTATION_FONT)) + 8;
        const h = DRAWIO_ANNOTATION_FONT_SIZE + 8;
        const p = at(x - 4, cy - h / 2);
        return {
            id, text, x: p.x, y: p.y, w, h,
            style: 'text;html=0;whiteSpace=nowrap;align=left;verticalAlign=middle;'
                + `fillColor=none;strokeColor=none;fontColor=${accent};fontSize=${DRAWIO_ANNOTATION_FONT_SIZE};`
        };
    };

    for (const item of doc.boundaries || []) {
        const r = layout.boundaryBoundsFor(item.topicIds);
        if (!r) continue;
        const p = at(r.x - BOUNDARY_PADDING, r.y - BOUNDARY_PADDING);
        underlay.push({
            id: 'boundary:' + item.id, text: '', x: p.x, y: p.y, w: r.w + BOUNDARY_PADDING * 2, h: r.h + BOUNDARY_PADDING * 2,
            style: `rounded=1;absoluteArcSize=1;arcSize=28;fillColor=none;strokeColor=${accent};strokeWidth=2;dashed=1;dashPattern=7 4;`
        });
        if (item.text) vertices.push(annotationText('boundary-text:' + item.id, item.text, r.x, r.y - BOUNDARY_LABEL_OFFSET));
    }

    for (const info of layout.values()) {
        const id = 'topic:' + info.node.id;
        const p = at(info.x, info.y);
        const c = info.colors;
        const style = `rounded=1;absoluteArcSize=1;arcSize=${info.ls.radius * 2};whiteSpace=wrap;html=0;align=center;verticalAlign=middle;`
            + `fillColor=${c.fill};strokeColor=${c.stroke};strokeWidth=${c.stroke === 'none' ? 0 : 1.5};`
            + `fontColor=${c.text};fontSize=${info.ls.fontSize};fontStyle=${info.ls.fontWeight >= 600 ? 1 : 0};`;
        vertices.push({
            id, text: info.node.text, x: p.x, y: p.y, w: info.w, h: info.h,
            style: info.node.image ? style + `verticalAlign=top;spacingTop=${info.ls.padY};` : style,
            tooltip: info.node.note || undefined, link: info.node.link || undefined
        });
        if (info.node.image && info.imageH) {
            vertices.push({
                id: 'image:' + info.node.id, parent: id, text: '',
                x: (info.w - info.imageW) / 2, y: info.ls.padY + info.textRowH + IMAGE_GAP, w: info.imageW, h: info.imageH,
                style: 'shape=image;imageAspect=0;image=data:image/png,' + info.node.image.data.slice('data:image/png;base64,'.length) + ';'
            });
        }
        if (info.node.label) {
            const fs = topicLabelFontSize(info);
            const w = Math.ceil(layout.topicLabelWidth(info)) + 8;
            const lp = at(info.x + info.w / 2 - w / 2, info.y - TOPIC_LABEL_GAP - fs / 2 - (fs + 4) / 2);
            vertices.push({
                id: 'label:' + info.node.id, text: info.node.label, x: lp.x, y: lp.y, w, h: fs + 4,
                style: 'text;html=0;whiteSpace=nowrap;align=center;verticalAlign=middle;fillColor=none;strokeColor=none;'
                    + `fontColor=${c.branch};fontSize=${fs};fontStyle=1;`
            });
        }
        for (const k of info.kids) {
            // 接続位置は画面の線と同じ点をトピックの幅・高さに対する割合で指定する
            const pa = layout.parentAnchor(info, k.side);
            const ca = layout.childAnchor(k);
            const pin = `exitX=${(pa.x - info.x) / info.w};exitY=${(pa.y - info.y) / info.h};exitDx=0;exitDy=0;`
                + `entryX=${(ca.x - k.x) / k.w};entryY=${(ca.y - k.y) / k.h};entryDx=0;entryDy=0;`;
            const line = `endArrow=none;html=0;strokeColor=${k.colors.branch};strokeWidth=${info.depth === 0 ? 2.5 : 1.5};${pin}`;
            const org = doc.layout === 'org';
            const midY = pa.y + ORG_V_GAP / 2;
            const mx = pa.x + (ca.x - pa.x) / 2;
            edges.push({
                id: 'edge:' + k.node.id, source: id, target: 'topic:' + k.node.id,
                style: (org ? 'edgeStyle=orthogonalEdgeStyle;rounded=0;' : 'curved=1;') + line,
                points: org ? [at(pa.x, midY), at(ca.x, midY)] : [at(mx, pa.y), at(mx, ca.y)]
            });
        }
    }

    for (const item of doc.summaries || []) {
        const r = layout.boundsFor(item.topicIds);
        if (!r) continue;
        const bracket = summaryBracketGeometry(r);
        // 括弧は上・右・下の 3 辺だけを描く図形にする（画面の括弧と同じ形）
        const p = at(bracket.lineX - SUMMARY_ARM, bracket.topY);
        vertices.push({
            id: 'summary:' + item.id, text: '', x: p.x, y: p.y, w: SUMMARY_ARM, h: bracket.bottomY - bracket.topY,
            style: `shape=partialRectangle;left=0;top=1;right=1;bottom=1;fillColor=none;strokeColor=${accent};strokeWidth=2;`
        });
        if (item.text) vertices.push(annotationText('summary-text:' + item.id, item.text, bracket.labelX, r.y + r.h / 2));
    }

    const relationships = doc.relationships || [];
    const routes = layout.relationshipRoutes(relationships);
    relationships.forEach((item, i) => {
        const route = routes[i];
        const from = layout.get(item.from);
        const to = layout.get(item.to);
        if (!route || !from || !to) return;
        // 画面の経路の始点・終点をトピック上の相対位置で接続位置にし、途中の曲がり角をすべて経由点にして同じ形にする
        const pts = pathPoints(route.path);
        if (pts.length < 2) return;
        const first = pts[0];
        const last = pts[pts.length - 1];
        const pin = `exitX=${(first.x - from.x) / from.w};exitY=${(first.y - from.y) / from.h};exitDx=0;exitDy=0;`
            + `entryX=${(last.x - to.x) / to.w};entryY=${(last.y - to.y) / to.h};entryDx=0;entryDy=0;`;
        edges.push({
            id: 'relationship:' + item.id, text: item.text || '', source: 'topic:' + item.from, target: 'topic:' + item.to,
            style: `edgeStyle=none;rounded=0;endArrow=none;html=0;dashed=1;dashPattern=4 3;strokeColor=${theme.relationship};strokeWidth=2;`
                + `fontColor=${theme.relationship};fontSize=${DRAWIO_ANNOTATION_FONT_SIZE};labelBackgroundColor=${theme.background};${pin}`,
            points: pts.slice(1, -1).map((q) => at(q.x, q.y))
        });
    });

    return buildDrawioModel(doc.root.text.split('\n')[0] || 'Mind map', { underlay, edges, vertices },
        { width: size.w, height: size.h, background: theme.background });
}
