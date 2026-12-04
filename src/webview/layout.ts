/**
 * @fileoverview マインドマップのレイアウト計算。表示中のトピックを計測・配置し、接続線・注釈・関連線・外接矩形の幾何を返す。
 *
 * 実行境界: Webview（DOM に依存しない。文字幅の計測は呼び出し側が TextMeasurer として渡す）。単体テストからも直接呼ぶ。
 * 主要な入出力: 正規化済みの文書・索引・テーマ -> MapLayout（トピック ID から NodeLayout への Map。中心トピックの中心が原点）。
 * 副作用: 文書は読むだけで変更しない。関連線の経路を計算すると、渡された RouteCache の current を書き換える（同じ入力の再計算を省くため）。
 * 不変条件: 描画（render.ts）・書き出し（drawio-export.ts）・Fit（view.ts）が同じ MapLayout の幾何を使い、画面と出力の位置を一致させる。
 *           計算式の順序を変えると浮動小数点の結果が変わり、書き出し結果の互換性が崩れるため、式の組み替えは避ける。
 */
import {
    collectTopicIdsWithDescendants, topicImageDisplayDimensions, type MapRelationship, type MindmapDoc, type Topic, type TopicImage
} from '../shared/model';
import { colorContrastRatio, contrastText, mixColor, type Theme } from '../shared/themes';
import {
    relationshipRouteGeometries, summaryBracketGeometry, type RelationshipRouteGeometry, type RelationshipTopic
} from './annotation-geometry';
import { boundaryOverhang, nestedInset, NO_OVERHANG, orgRowDrop, stackSiblings, subtreeOverhang, type Overhang } from './boundary-spacing';
import type { TopicIndex } from './topic-index';

/** トピックと書き出し画像に使うフォント。日本語環境で字形がそろうよう OS ごとの候補を並べる。 */
export const FONT_FAMILY = "'Segoe UI', 'Hiragino Sans', 'Hiragino Kaku Gothic ProN', 'Noto Sans JP', 'Yu Gothic UI', Meiryo, sans-serif";
/** 注釈（囲み枠・要約・関連線）の文字の Canvas font 指定。描画と書き出しで同じ 12px を使う。 */
export const ANNOTATION_FONT = `12px ${FONT_FAMILY}`;
/** トピックのテキストを折り返す幅（px）。 */
export const MAX_TEXT_WIDTH = 360;
/** 文字サイズに対する行の高さの比率。 */
export const LINE_HEIGHT_RATIO = 1.35;
/** トピック内の画像と文字との間隔（px）。 */
export const IMAGE_GAP = 6;
/** メモアイコンの大きさ（px）。 */
export const NOTE_ICON_SIZE = 14;
/** 折りたたみトグルの半径（px）。 */
export const TOGGLE_RADIUS = 7;
/** 兄弟の縦の間隔（px）。 */
export const V_GAP = 12;
/** 組織図での兄弟の横の間隔（px）。 */
export const ORG_H_GAP = 22;
/** 組織図での親子の縦の間隔（px）。 */
export const ORG_V_GAP = 46;
/** ノード上端とラベル文字の間隔（px）。 */
export const TOPIC_LABEL_GAP = 9;
/** 囲み枠の外周とトピックの縁の距離（px）。描画する矩形は対象の範囲 ± この値。 */
export const BOUNDARY_PADDING = 12;
/** 囲み枠のラベルの中心と、対象の範囲の上端の距離（px）。 */
export const BOUNDARY_LABEL_OFFSET = 22;
/** 囲み枠のラベルの上端と、対象の範囲の上端の距離（px）。ラベルの中心（22）から文字の高さ 16 の半分を足した値。 */
const BOUNDARY_LABEL_TOP = 30;
/** 囲み枠のラベルが枠の上辺より上に出る高さ（px）。BOUNDARY_LABEL_TOP - BOUNDARY_PADDING。 */
const BOUNDARY_LABEL_EXTENT = 18;
/** 注釈のラベル文字として確保する高さ（px）。 */
const ANNOTATION_LABEL_HEIGHT = 16;
/** 要約括弧の、対象側へ伸びる横棒の長さ（px）。annotation-geometry の括弧の形と同じ値。 */
export const SUMMARY_ARM = 8;
/** 中心トピックと主トピックの横の間隔（px）。 */
const ROOT_H_GAP = 64;
/** 親子の横の間隔（px）。 */
const H_GAP = 40;
/** トピックの最小幅（px）。 */
const MIN_NODE_WIDTH = 36;
/** 深さ 2 のトピックの塗り色に残す枝の色（主トピックの色）の割合。残りは背景色を混ぜる。 */
const SUB_FILL_KEEP_FIRST = 0.8;
/** 深さ 3 以降で 1 段深くなるごとに残す割合から差し引く量。どの段でも同じ量だけ薄くし、深い段も見分けられるようにする。 */
const SUB_FILL_KEEP_STEP = 0.2;
/** 塗り色に残す割合の下限。これより深い段は同じ薄さとし、背景色と同化しないようにする。 */
const SUB_FILL_KEEP_MIN = 0.1;
/** ノード本文より読める大きさを保つラベル文字サイズの下限（px）。 */
const TOPIC_LABEL_MIN_FONT_SIZE = 18;
/** ラベル文字サイズの上限（px）。 */
const TOPIC_LABEL_MAX_FONT_SIZE = 20;
/** 親子の曲線の接続線を関連線の交差判定用の折れ線にするときの分割数。 */
const EDGE_CURVE_SEGMENTS = 12;

/** 深さごとのトピックの文字と余白の大きさ。 */
export interface LevelStyle {
    /** 文字サイズ（px）。 */
    fontSize: number;
    /** 文字の太さ。 */
    fontWeight: number;
    /** 左右の余白（px）。 */
    padX: number;
    /** 上下の余白（px）。 */
    padY: number;
    /** 角丸の半径（px）。 */
    radius: number;
}

/** 深さ 0（中心）、1（主）、2 以上（サブ）のトピックの大きさ。 */
const LEVEL_STYLES: readonly LevelStyle[] = [
    { fontSize: 20, fontWeight: 700, padX: 24, padY: 14, radius: 10 },
    { fontSize: 15, fontWeight: 600, padX: 14, padY: 9, radius: 6 },
    { fontSize: 13, fontWeight: 400, padX: 6, padY: 5, radius: 4 }
];

/** トピックの描画色。 */
export interface NodeColors {
    /** 塗り色。 */
    fill: string;
    /** 文字色。 */
    text: string;
    /** 枠線色。'none' は枠線なし。 */
    stroke: string;
    /** 所属する枝の色。接続線とラベルに使う。 */
    branch: string;
}

/** 平面上の点。 */
export interface Point {
    /** X 座標。 */
    x: number;
    /** Y 座標。 */
    y: number;
}

/** 矩形。 */
export interface Bounds extends Point {
    /** 幅。 */
    w: number;
    /** 高さ。 */
    h: number;
}

/** 表示中トピックの配置情報。中心トピックの中心を原点とする座標で持つ。 */
export interface NodeLayout {
    /** 対象のトピック。 */
    node: Topic;
    /** 親の配置情報。中心トピックとフリートピックの最上位は null。 */
    parentInfo: NodeLayout | null;
    /** 中心トピックからの深さ。 */
    depth: number;
    /** 所属する枝の色。 */
    branchColor: string;
    /** 表示中の子の配置情報。折りたたみ中は空。 */
    kids: NodeLayout[];
    /** 深さに応じた文字と余白の大きさ。 */
    ls: LevelStyle;
    /** 折り返し後の行。 */
    lines: string[];
    /** 1 行の高さ（px）。 */
    lineH: number;
    /** テキストの最大幅（px）。 */
    textW: number;
    /** テキスト全体の高さ（px）。 */
    textH: number;
    /** テキストとメモアイコンを並べた幅（px）。 */
    contentW: number;
    /** 画像の表示幅（画像なしは 0）。 */
    imageW: number;
    /** 画像の表示高さ（画像なしは 0）。 */
    imageH: number;
    /** テキストとメモアイコンの高さ（px）。 */
    textRowH: number;
    /** トピックの幅（px）。 */
    w: number;
    /** トピックの高さ（px）。 */
    h: number;
    /** 左上の X 座標。 */
    x: number;
    /** 左上の Y 座標。 */
    y: number;
    /** 展開方向。1 は右、-1 は左、0 は中心トピックまたは組織図。 */
    side: number;
    /** 部分木全体の高さ（左右展開時）。 */
    subH: number;
    /** 子の部分木を並べた高さ（左右展開時）。子がない場合は未使用。 */
    kidsH: number;
    /** 部分木全体の幅（組織図）。 */
    subW: number;
    /** 子の部分木を並べた幅（組織図）。子がない場合は未使用。 */
    kidsW: number;
    /** 描画色。 */
    colors: NodeColors;
}

/**
 * 文字列の描画幅を返す関数。Webview では Canvas の measureText、テストでは固定幅の近似を渡す。
 * @param text - 計測する文字列。
 * @param font - Canvas の font 指定。
 * @returns 幅（px）。
 */
export type TextMeasurer = (text: string, font: string) => number;

/** 画像リサイズのドラッグ中に、文書を変えずに表示寸法だけを差し替えるための指定。 */
export interface ImagePreview {
    /** リサイズ中のトピック。 */
    node: Topic;
    /** 開始時の画像。途中で画像が差し替わった場合はプレビューを適用しない。 */
    image: TopicImage;
    /** 表示上の長辺。未確定なら undefined。 */
    size?: number;
}

/**
 * 関連線の経路の前回の計算結果。レイアウトを作り直しても入力が同じなら再利用する（大きな文書で操作ごとの再計算を避ける）。
 * Webview の寿命の間 state.ts の routeCache が 1 つを保持し、render.ts が computeLayout へ渡す。
 */
export interface RouteCache {
    /** 前回の結果。未計算なら null。 */
    current: {
        /** 計算に使ったレイアウト。 */
        layout: MapLayout;
        /** 計算に使った関連線の配列。 */
        items: MapRelationship[];
        /** 計算時の配列の長さ。同じ配列への追加・削除で使い回さないため。 */
        length: number;
        /** 計算の入力を表す文字列。同じなら結果も同じになる。 */
        signature: string;
        /** 計算結果。 */
        routes: Array<RelationshipRouteGeometry | null>;
    } | null;
}

/** トピックのラベルが占める範囲。左右の端と上端を、描画・Fit・経路計算で同じ式から求めるために使う。 */
export interface TopicLabelExtent {
    /** 文字サイズ（px）。 */
    fontSize: number;
    /** 文字幅（px）。 */
    width: number;
    /** 左端。 */
    left: number;
    /** 右端。 */
    right: number;
    /** 上端（文字の縁取りの余白 2px を含む）。 */
    top: number;
}

/**
 * 深さに応じた大きさを返す。深さ 2 以上はすべて同じ。
 * @param depth - 深さ。
 * @returns 大きさの定義。
 */
export function levelStyle(depth: number): LevelStyle {
    return LEVEL_STYLES[Math.min(depth, LEVEL_STYLES.length - 1)];
}

/**
 * 大きさの定義から Canvas の font 指定を作る。
 * @param ls - 大きさの定義。
 * @returns font 指定。
 */
export function fontOf(ls: LevelStyle): string {
    return ls.fontWeight + ' ' + ls.fontSize + 'px ' + FONT_FAMILY;
}

/**
 * ラベルの文字サイズを返す。本文より小さくならないよう 18〜20px に収め、レイアウト計算と描画で同じ値を使う。
 * @param info - 対象トピックの配置情報。
 * @returns 文字サイズ（px）。
 */
export function topicLabelFontSize(info: NodeLayout): number {
    return Math.min(TOPIC_LABEL_MAX_FONT_SIZE, Math.max(TOPIC_LABEL_MIN_FONT_SIZE, info.ls.fontSize));
}

/**
 * ラベルの Canvas font 指定を返す。
 * @param info - 対象トピックの配置情報。
 * @returns font 指定（太さ 600）。
 */
export function topicLabelFont(info: NodeLayout): string {
    return `600 ${topicLabelFontSize(info)}px ${FONT_FAMILY}`;
}

/**
 * ラベルがノード上端より上に占める高さを返す。文字の縁取り分を含め、兄弟ノードと重ねない。
 * @param info - 対象トピックの配置情報。
 * @returns 高さ（px）。ラベルがなければ 0。
 */
function topicLabelTopExtent(info: NodeLayout): number {
    return info.node.label ? TOPIC_LABEL_GAP + topicLabelFontSize(info) + 4 : 0;
}

/**
 * 左右展開で、部分木の領域の上にトピックのラベルのために確保する高さを返す。
 * トピックは部分木の中で上下中央に置かれるため、子の並びがトピックより高い場合はトピックの上に空き（(subH - h) / 2）がある。
 * ラベルはその空きに入る分だけ部分木の内側に収まるため、はみ出す分だけを確保する（子のないトピックはラベルの高さ全部）。
 * subH を求めた後に呼ぶ。
 * @param info - 対象トピックの配置情報。
 * @returns 高さ（px、0 以上）。
 */
function layoutLead(info: NodeLayout): number {
    return Math.max(0, topicLabelTopExtent(info) - (info.subH - info.h) / 2);
}

/**
 * テキストを最大幅で折り返す。改行は維持し、空白で区切れる場合は単語単位、区切れない場合は文字単位で折り返す。
 * @param text - 対象のテキスト。
 * @param font - Canvas の font 指定。
 * @param maxW - 最大幅（px）。
 * @param measure - 文字幅の計測。
 * @returns 折り返し後の行。
 */
export function wrapText(text: string, font: string, maxW: number, measure: TextMeasurer): string[] {
    const out: string[] = [];
    for (const para of text.split('\n')) {
        let line = '';
        for (const ch of Array.from(para)) {
            const test = line + ch;
            if (!line || measure(test, font) <= maxW) {
                line = test;
                continue;
            }
            const sp = line.lastIndexOf(' ');
            if (ch !== ' ' && sp > 0) {
                out.push(line.slice(0, sp));
                line = line.slice(sp + 1) + ch;
            } else {
                out.push(line);
                line = ch === ' ' ? '' : ch;
            }
        }
        out.push(line);
    }
    return out;
}

/**
 * トピックの大きさを計測し、配置情報を作る。座標・部分木の大きさ・色は後段で設定する。
 * @param node - 対象のトピック。
 * @param parentInfo - 親の配置情報。
 * @param depth - 深さ。
 * @param branchColor - 所属する枝の色。
 * @param measure - 文字幅の計測。
 * @param preview - 画像リサイズ中のプレビュー。対象のトピックだけ表示寸法を差し替える。
 * @returns 大きさを設定した配置情報。
 */
export function measureNode(node: Topic, parentInfo: NodeLayout | null, depth: number, branchColor: string,
    measure: TextMeasurer, preview?: ImagePreview | null): NodeLayout {
    const ls = levelStyle(depth);
    const font = fontOf(ls);
    const lines = wrapText(node.text, font, MAX_TEXT_WIDTH, measure);
    const textW = Math.max(Math.ceil(lines.reduce((w, l) => Math.max(w, measure(l, font)), 0)), ls.fontSize);
    const lineH = ls.fontSize * LINE_HEIGHT_RATIO;
    const textH = lines.length * lineH;
    const contentW = textW + (node.note ? NOTE_ICON_SIZE + 4 : 0);
    const textRowH = Math.max(textH, node.note ? NOTE_ICON_SIZE : 0);
    const previewSize = preview?.node === node && preview.image === node.image ? preview.size : undefined;
    const { width: imageW, height: imageH } = node.image ? topicImageDisplayDimensions(node.image, previewSize) : { width: 0, height: 0 };
    const contentH = textRowH + (imageH ? IMAGE_GAP + imageH : 0);
    return {
        node, parentInfo, depth, branchColor, kids: [], ls, lines, lineH, textW, textH, contentW, imageW, imageH, textRowH,
        w: Math.max(MIN_NODE_WIDTH, Math.ceil(Math.max(contentW, imageW) + ls.padX * 2)),
        h: Math.ceil(contentH + ls.padY * 2),
        x: 0, y: 0, side: 0, subH: 0, kidsH: 0, subW: 0, kidsW: 0,
        colors: { fill: '', text: '', stroke: '', branch: '' }
    };
}

/**
 * 描画色を決める。テーマの既定色に、トピックの個別スタイル（`#rrggbb` の値のみ）を上書きする。
 * 主トピックは枝の色で塗り、深さ 2 以降は枝の色を深さに応じて背景色へ近づけた色で塗る。
 * @param info - 配置情報。
 * @param t - テーマ。
 * @returns 描画色。
 */
export function colorsOf(info: NodeLayout, t: Theme): NodeColors {
    const style = info.node.style || {};
    const branch = info.branchColor;
    let fill: string;
    let text: string;
    let stroke = 'none';
    if (info.depth === 0) {
        fill = t.rootFill;
        text = t.rootText;
    } else if (info.depth === 1) {
        fill = branch;
        text = contrastText(branch);
    } else {
        const keep = Math.max(SUB_FILL_KEEP_FIRST - SUB_FILL_KEEP_STEP * (info.depth - 2), SUB_FILL_KEEP_MIN);
        fill = mixColor(branch, t.background, 1 - keep);
        text = colorContrastRatio(t.subText, fill) >= 4.5 ? t.subText : contrastText(fill);
        stroke = branch;
    }
    if (isValidColor(style.fill)) {
        fill = style.fill;
        text = contrastText(style.fill);
    }
    if (isValidColor(style.color)) text = style.color;
    return { fill, text, stroke, branch };
}

/**
 * 色の値が `#rrggbb` 形式かを判定する。属性へ任意の文字列を入れないための検査も兼ねる。
 * @param v - 判定する値。
 * @returns 有効な色なら true。
 */
export function isValidColor(v: unknown): v is string {
    return typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);
}

/**
 * レイアウトの計算結果。トピック ID から配置情報への Map（描画順）に、接続点・外接矩形・関連線の経路を求める操作を加える。
 * 文書の変更ごとに computeLayout で作り直し、古いインスタンスは使わない。
 */
export class MapLayout extends Map<string, NodeLayout> {
    /**
     * @param doc - 計算元の文書。
     * @param index - 計算元の文書の索引。
     * @param measure - 文字幅の計測。
     * @param routeCache - 関連線の経路の再利用に使うキャッシュ。
     */
    constructor(readonly doc: MindmapDoc, readonly index: TopicIndex, readonly measure: TextMeasurer,
        private readonly routeCache: RouteCache = { current: null }) {
        super();
    }

    /**
     * 親側の接続点を返す。組織図は下辺の中央、マインドマップの中心トピックは中心、それ以外は展開方向の辺の中央。
     * @param info - 親の配置情報。
     * @param side - 子の展開方向。
     * @returns 接続点。
     */
    parentAnchor(info: NodeLayout, side: number): Point {
        if (this.doc.layout === 'org') return { x: info.x + info.w / 2, y: info.y + info.h };
        if (info.depth === 0 && this.doc.layout === 'mindmap') return { x: info.x + info.w / 2, y: info.y + info.h / 2 };
        return { x: side > 0 ? info.x + info.w : info.x, y: info.y + info.h / 2 };
    }

    /**
     * 子側の接続点を返す。組織図は上辺の中央、それ以外は親側の辺の中央。
     * @param info - 子の配置情報。
     * @returns 接続点。
     */
    childAnchor(info: NodeLayout): Point {
        if (this.doc.layout === 'org') return { x: info.x + info.w / 2, y: info.y };
        return { x: info.side > 0 ? info.x : info.x + info.w, y: info.y + info.h / 2 };
    }

    /**
     * 折りたたみトグルの中心位置を返す。
     * @param info - 配置情報。
     * @returns 中心位置。
     */
    togglePosition(info: NodeLayout): Point {
        if (this.doc.layout === 'org') return { x: info.x + info.w / 2, y: info.y + info.h + TOGGLE_RADIUS + 1 };
        const a = this.parentAnchor(info, info.side);
        return { x: a.x + info.side * (TOGGLE_RADIUS + 1), y: a.y };
    }

    /**
     * 親子の接続線の path を作る。組織図は直角の折れ線、それ以外は 3 次ベジェ曲線。
     * @param parent - 親の配置情報。
     * @param child - 子の配置情報。
     * @returns path の d 属性。
     */
    edgePath(parent: NodeLayout, child: NodeLayout): string {
        const p = this.parentAnchor(parent, child.side);
        const c = this.childAnchor(child);
        if (this.doc.layout === 'org') {
            const midY = p.y + ORG_V_GAP / 2;
            return 'M' + p.x + ',' + p.y + ' V' + midY + ' H' + c.x + ' V' + c.y;
        }
        const mx = p.x + (c.x - p.x) / 2;
        return 'M' + p.x + ',' + p.y + ' C' + mx + ',' + p.y + ' ' + mx + ',' + c.y + ' ' + c.x + ',' + c.y;
    }

    /**
     * トピックのラベルの文字幅（描画と同じフォント）を返す。
     * @param info - 対象トピックの配置情報。
     * @returns 幅（px）。ラベルがなければ 0。
     */
    topicLabelWidth(info: NodeLayout): number {
        return info.node.label ? this.measure(info.node.label, topicLabelFont(info)) : 0;
    }

    /**
     * トピックのラベルが占める範囲を返す。
     * @param info - 対象トピックの配置情報。
     * @returns 範囲。ラベルがなければ null。
     */
    topicLabelExtent(info: NodeLayout): TopicLabelExtent | null {
        if (!info.node.label) return null;
        const fontSize = topicLabelFontSize(info);
        const width = this.topicLabelWidth(info);
        const centerX = info.x + info.w / 2;
        return { fontSize, width, left: centerX - width / 2, right: centerX + width / 2, top: info.y - TOPIC_LABEL_GAP - fontSize - 2 };
    }

    /**
     * ID で指定した表示中トピックの外接矩形を求める。削除・折りたたみ中の ID は除く。
     * @param ids - 対象 ID。
     * @returns 表示中の対象がなければ null。
     */
    boundsFor(ids: readonly string[]): Bounds | null {
        const nodes = ids.map((id) => this.get(id)).filter((item): item is NodeLayout => !!item);
        if (!nodes.length) return null;
        const x = Math.min(...nodes.map((item) => item.x));
        const y = Math.min(...nodes.map((item) => item.y));
        const right = Math.max(...nodes.map((item) => item.x + item.w));
        const bottom = Math.max(...nodes.map((item) => item.y + item.h));
        return { x, y, w: right - x, h: bottom - y };
    }

    /**
     * 囲み枠の各起点・子孫・ラベルを含む外接矩形を返す。折りたたまれた子は表示されないため、展開後に自動で範囲へ入る。
     * @param ids - 囲み枠の起点 ID。
     * @returns 表示中の起点と子孫およびラベルの外接矩形。いずれも表示されていない場合は null。
     */
    boundaryBoundsFor(ids: readonly string[]): Bounds | null {
        const roots = ids.map((id) => this.index.get(id)?.node).filter((node): node is Topic => !!node);
        const topicIds = collectTopicIdsWithDescendants(roots);
        const bounds = this.boundsFor(topicIds);
        if (!bounds) return null;
        let minX = bounds.x;
        let minY = bounds.y;
        let maxX = bounds.x + bounds.w;
        for (const id of topicIds) {
            const label = this.has(id) ? this.topicLabelExtent(this.get(id)!) : null;
            if (!label) continue;
            minX = Math.min(minX, label.left);
            minY = Math.min(minY, label.top);
            maxX = Math.max(maxX, label.right);
        }
        return { x: minX, y: minY, w: maxX - minX, h: bounds.y + bounds.h - minY };
    }

    /**
     * 表示中のトピック・ラベル・囲み枠・要約・関連線をすべて含む外接矩形を返す。Fit と書き出し画像の範囲に使う。
     * @returns 外接矩形。表示中のトピックがない場合は原点の大きさ 0 の矩形。
     */
    bounds(): Bounds {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const info of this.values()) {
            minX = Math.min(minX, info.x);
            minY = Math.min(minY, info.y);
            maxX = Math.max(maxX, info.x + info.w);
            maxY = Math.max(maxY, info.y + info.h);
            const label = this.topicLabelExtent(info);
            if (label) {
                minX = Math.min(minX, label.left);
                minY = Math.min(minY, label.top);
                maxX = Math.max(maxX, label.right);
            }
        }
        if (minX === Infinity) return { x: 0, y: 0, w: 0, h: 0 };
        for (const item of this.doc.boundaries || []) {
            const b = this.boundaryBoundsFor(item.topicIds);
            if (!b) continue;
            minX = Math.min(minX, b.x - BOUNDARY_PADDING);
            minY = Math.min(minY, b.y - BOUNDARY_LABEL_TOP);
            maxX = Math.max(maxX, b.x + b.w + BOUNDARY_PADDING, b.x + this.measure(item.text, ANNOTATION_FONT));
            maxY = Math.max(maxY, b.y + b.h + BOUNDARY_PADDING);
        }
        for (const item of this.doc.summaries || []) {
            const b = this.boundsFor(item.topicIds);
            if (!b) continue;
            const bracket = summaryBracketGeometry(b);
            const labelWidth = item.text ? this.measure(item.text, ANNOTATION_FONT) : 0;
            minY = Math.min(minY, bracket.topY);
            maxX = Math.max(maxX, bracket.lineX, bracket.labelX + labelWidth);
            maxY = Math.max(maxY, bracket.bottomY);
        }
        for (const route of this.relationshipRoutes(this.doc.relationships || [])) {
            if (!route) continue;
            minX = Math.min(minX, route.bounds.x);
            minY = Math.min(minY, route.bounds.y);
            maxX = Math.max(maxX, route.bounds.x + route.bounds.w);
            maxY = Math.max(maxY, route.bounds.y + route.bounds.h);
        }
        return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
    }

    /**
     * 全関連線の経路をまとめて計算する。描画・Fit・書き出し・注釈の編集欄が同じ経路を共有する。
     * 1 回の描画で Fit と描画の両方が呼ぶため、同じレイアウトと同じ配列なら前回の結果を返す。レイアウトを作り直しても、
     * トピックの位置と関連線・注釈の内容が同じ（入力を表す文字列が一致する）なら前回の結果を使う。
     * @param items - 文書に保存された順の関連線。表示できない端点を持つ線も入力順に残す。
     * @returns 入力順の経路。端点が表示されていない線は null。
     */
    relationshipRoutes(items: MapRelationship[]): Array<RelationshipRouteGeometry | null> {
        if (!items.length) return [];
        const cache = this.routeCache.current;
        if (cache && cache.layout === this && cache.items === items && cache.length === items.length) return cache.routes;
        const signature = this.routeSignature(items);
        const routes = cache && cache.signature === signature ? cache.routes : this.computeRoutes(items);
        this.routeCache.current = { layout: this, items, length: items.length, signature, routes };
        return routes;
    }

    /**
     * 経路の計算結果を左右するすべての入力（レイアウトの種類、表示中のトピックの位置・大きさ・深さ・ラベル、関連線、囲み枠、要約）を
     * 1 つの文字列にする。ラベルの文字幅は文字列とフォントの大きさ（深さで決まる）で決まるため、両方を含める。
     * @param items - 関連線。
     * @returns 入力を表す文字列。
     */
    private routeSignature(items: MapRelationship[]): string {
        const parts: string[] = [this.doc.layout || ''];
        for (const info of this.values()) {
            parts.push([info.node.id, info.x, info.y, info.w, info.h, info.depth, info.node.label || '', info.side, info.kids.length].join('|'));
        }
        parts.push(JSON.stringify(items), JSON.stringify(this.doc.boundaries || []), JSON.stringify(this.doc.summaries || []));
        return parts.join('\n');
    }

    /**
     * 全関連線の経路を計算する（キャッシュを使わない）。表示中のトピック、親子の接続線（付く点・直線部分・形）、
     * 囲み枠と要約括弧の線、ラベルの範囲を、経路が避ける物として渡す。
     * @param items - 文書に保存された順の関連線。
     * @returns 入力順の経路。端点が表示されていない線は null。
     */
    private computeRoutes(items: MapRelationship[]): Array<RelationshipRouteGeometry | null> {
        const topics: RelationshipTopic[] = [];
        const anchors: Point[] = [];
        const segments: Array<[Point, Point]> = [];
        const edges: Point[][] = [];
        const obstacles: Bounds[] = [];
        for (const info of this.values()) {
            topics.push({ id: info.node.id, rect: { x: info.x, y: info.y, w: info.w, h: info.h } });
            for (const kid of info.kids) {
                const p = this.parentAnchor(info, kid.side);
                const c = this.childAnchor(kid);
                anchors.push(p, c);
                if (this.doc.layout === 'org') {
                    const midY = p.y + ORG_V_GAP / 2;
                    segments.push([p, { x: p.x, y: midY }], [{ x: p.x, y: midY }, { x: c.x, y: midY }], [{ x: c.x, y: midY }, c]);
                    edges.push([p, { x: p.x, y: midY }, { x: c.x, y: midY }, c]);
                } else {
                    edges.push(bezierPolyline(p, c));
                }
            }
        }
        for (const info of this.values()) {
            const label = this.topicLabelExtent(info);
            if (label) obstacles.push({ x: label.left, y: label.top, w: label.width, h: label.fontSize + 4 });
        }
        for (const item of this.doc.boundaries || []) {
            const b = this.boundaryBoundsFor(item.topicIds);
            if (!b) continue;
            const left = b.x - BOUNDARY_PADDING, top = b.y - BOUNDARY_PADDING;
            const right = b.x + b.w + BOUNDARY_PADDING, bottom = b.y + b.h + BOUNDARY_PADDING;
            segments.push([{ x: left, y: top }, { x: right, y: top }], [{ x: right, y: top }, { x: right, y: bottom }],
                [{ x: right, y: bottom }, { x: left, y: bottom }], [{ x: left, y: bottom }, { x: left, y: top }]);
            if (item.text) {
                obstacles.push({ x: b.x, y: b.y - BOUNDARY_LABEL_TOP, w: this.measure(item.text, ANNOTATION_FONT), h: ANNOTATION_LABEL_HEIGHT });
            }
        }
        for (const item of this.doc.summaries || []) {
            const b = this.boundsFor(item.topicIds);
            if (!b) continue;
            const bracket = summaryBracketGeometry(b);
            const armX = bracket.lineX - SUMMARY_ARM;
            segments.push([{ x: armX, y: bracket.topY }, { x: bracket.lineX, y: bracket.topY }],
                [{ x: bracket.lineX, y: bracket.topY }, { x: bracket.lineX, y: bracket.bottomY }],
                [{ x: bracket.lineX, y: bracket.bottomY }, { x: armX, y: bracket.bottomY }]);
            if (item.text) {
                const w = this.measure(item.text, ANNOTATION_FONT);
                obstacles.push({ x: bracket.labelX, y: b.y + b.h / 2 - 8, w, h: ANNOTATION_LABEL_HEIGHT });
            }
        }
        return relationshipRouteGeometries(items.map((item) => {
            const from = this.get(item.from);
            const to = this.get(item.to);
            if (!from || !to) return null;
            return {
                from: { id: item.from, rect: { x: from.x, y: from.y, w: from.w, h: from.h } },
                to: { id: item.to, rect: { x: to.x, y: to.y, w: to.w, h: to.h } },
                labelWidth: item.text ? this.measure(item.text, ANNOTATION_FONT) : 0
            };
        }), topics, { segments, anchors, obstacles, edges });
    }
}

/**
 * edgePath の曲線（制御点 (mx, p.y) と (mx, c.y) の 3 次ベジェ曲線）を EDGE_CURVE_SEGMENTS 分割の折れ線で近似する。
 * @param p - 親側の接続点。
 * @param c - 子側の接続点。
 * @returns 折れ線の頂点（両端を含む）。
 */
function bezierPolyline(p: Point, c: Point): Point[] {
    const mx = p.x + (c.x - p.x) / 2;
    const curve: Point[] = [];
    for (let i = 0; i <= EDGE_CURVE_SEGMENTS; i++) {
        const t = i / EDGE_CURVE_SEGMENTS, u = 1 - t;
        curve.push({
            x: u * u * u * p.x + 3 * u * u * t * mx + 3 * u * t * t * mx + t * t * t * c.x,
            y: u * u * u * p.y + 3 * u * u * t * p.y + 3 * u * t * t * c.y + t * t * t * c.y
        });
    }
    return curve;
}

/** 囲み枠が対象トピックの部分木の領域からはみ出す量（px）。 */
interface BoundaryPad {
    /** 兄弟の並びの前（左右展開では上、組織図では左）へはみ出す枠の余白。 */
    before: number;
    /** 枠の上辺よりさらに上へはみ出すラベルの高さ。左右展開では上へのはみ出しに、組織図では子の行の下げ幅に使う。 */
    label: number;
    /** 兄弟の並びの後（左右展開では下、組織図では右）へはみ出す枠の余白。 */
    after: number;
}

/** 部分木の向き。vertical は左右展開の上下、horizontal は組織図の左右。 */
type Axis = 'vertical' | 'horizontal';

/**
 * 1 回のレイアウト計算の状態。囲み枠の余白と、部分木ごとのはみ出し・内側の空き・子の間隔を計算の間だけ保持する。
 * 部分木の大きさ（subtreeHeight / subtreeWidth）を先に求め、その結果を使って配置（place*）する。
 */
class LayoutEngine {
    /** 囲み枠の対象トピックごとのはみ出し。 */
    private readonly pads = new Map<string, BoundaryPad>();
    /** 部分木ごとのはみ出し（自身と子孫の囲み枠のうち、部分木の領域から出る量）。 */
    private readonly overhangs = new Map<string, Record<Axis, Overhang>>();
    /** 部分木の領域の端から最も外側の描画（トピックとそのラベル）までの距離。この距離に収まる囲み枠は間隔を広げない。 */
    private readonly insets = new Map<string, Record<Axis, Overhang>>();
    /** 子の並びの間隔（gaps[i] は i 番目と i + 1 番目の子の間）。 */
    private readonly kidGaps = new Map<string, number[]>();

    /**
     * @param result - 配置情報を登録する結果。
     * @param theme - テーマ。
     * @param preview - 画像リサイズ中のプレビュー。
     */
    constructor(private readonly result: MapLayout, private readonly theme: Theme, private readonly preview?: ImagePreview | null) {
        this.computeBoundaryPads();
    }

    /**
     * 文書の囲み枠から pads を作る。1 つの囲み枠が同じ親の兄弟を複数含む場合は、並び順で最初のトピックの前と
     * 最後のトピックの後にだけはみ出しを付け、枠の内側の間隔は広げない。文書にない ID は無視する。
     */
    private computeBoundaryPads(): void {
        /**
         * トピックの余白を取得し、なければ 0 で作る。
         * @param id - トピック ID。
         * @returns 余白。
         */
        const padOf = (id: string): BoundaryPad => {
            if (!this.pads.has(id)) this.pads.set(id, { before: 0, label: 0, after: 0 });
            return this.pads.get(id)!;
        };
        for (const item of this.result.doc.boundaries || []) {
            const groups = new Map<Topic[] | null, Topic[]>();
            for (const id of item.topicIds) {
                const entry = this.result.index.get(id);
                if (!entry) continue;
                const list = groups.get(entry.container) || [];
                if (!list.includes(entry.node)) list.push(entry.node);
                groups.set(entry.container, list);
            }
            for (const [container, nodes] of groups) {
                if (container) nodes.sort((a, b) => container.indexOf(a) - container.indexOf(b));
                const first = padOf(nodes[0].id);
                first.before += BOUNDARY_PADDING;
                if (item.text) first.label += BOUNDARY_LABEL_EXTENT;
                padOf(nodes[nodes.length - 1].id).after += BOUNDARY_PADDING;
            }
        }
    }

    /**
     * トピック自身を囲む枠のはみ出しを返す。左右展開（vertical）ではラベルの高さを上に含める。
     * @param info - 対象トピックの配置情報。
     * @param axis - 向き。
     * @returns はみ出し。囲み枠の対象でなければ 0。
     */
    ownOverhang(info: NodeLayout, axis: Axis): Overhang {
        const pad = this.pads.get(info.node.id);
        if (!pad) return NO_OVERHANG;
        return { before: axis === 'vertical' ? pad.before + pad.label : pad.before, after: pad.after };
    }

    /**
     * 計算済みの値を返す。
     * @param map - overhangs または insets。
     * @param info - 対象トピックの配置情報。
     * @param axis - 向き。
     * @returns 値。未計算なら 0。
     */
    private recorded(map: Map<string, Record<Axis, Overhang>>, info: NodeLayout, axis: Axis): Overhang {
        return map.get(info.node.id)?.[axis] ?? NO_OVERHANG;
    }

    /**
     * 値を記録する。
     * @param map - overhangs または insets。
     * @param info - 対象トピックの配置情報。
     * @param axis - 向き。
     * @param value - 記録する値。
     */
    private record(map: Map<string, Record<Axis, Overhang>>, info: NodeLayout, axis: Axis, value: Overhang): void {
        const entry = map.get(info.node.id) || { vertical: NO_OVERHANG, horizontal: NO_OVERHANG };
        entry[axis] = value;
        map.set(info.node.id, entry);
    }

    /**
     * 部分木の内側の空きと、それを差し引いた囲み枠のはみ出し（子のはみ出しと大きい方）を記録する。
     * @param info - 対象トピックの配置情報。
     * @param axis - 向き。
     * @param inset - 領域の端から最も外側の描画までの距離。
     * @param kidsOverhang - 子のはみ出しのうち、この部分木の領域から出る分（子がなければ 0）。
     */
    private recordSubtree(info: NodeLayout, axis: Axis, inset: Overhang, kidsOverhang: Overhang): void {
        this.record(this.insets, info, axis, inset);
        const own = boundaryOverhang(this.ownOverhang(info, axis), inset.before, inset.after);
        this.record(this.overhangs, info, axis,
            { before: Math.max(own.before, kidsOverhang.before), after: Math.max(own.after, kidsOverhang.after) });
    }

    /**
     * トピックと表示中の子孫を計測し、結果へ登録する。中心トピックの子には枝の色を順番に割り当てる。
     * @param node - 対象のトピック。
     * @param parentInfo - 親の配置情報。
     * @param depth - 深さ。
     * @param branchColor - 所属する枝の色。
     * @returns 配置情報。
     */
    prepare(node: Topic, parentInfo: NodeLayout | null, depth: number, branchColor: string): NodeLayout {
        const info = measureNode(node, parentInfo, depth, branchColor, this.result.measure, this.preview);
        this.result.set(node.id, info);
        if (!node.collapsed) {
            node.children.forEach((c, i) => {
                info.kids.push(this.prepare(c, info, depth + 1, depth === 0 ? this.branchColor(i) : branchColor));
            });
        }
        return info;
    }

    /**
     * 主トピックの順番に対応する枝の色を返す。
     * @param order - 0 から始まる順番。フリートピックは中心トピックの主トピックの続きの番号を渡す。
     * @returns 枝の色。
     */
    branchColor(order: number): string {
        const colors = this.theme.branchColors;
        return colors ? colors[order % colors.length] : this.theme.line;
    }

    /**
     * 左右展開時の部分木の高さを計算し、subH と kidsH、子の間隔、上下のはみ出しを記録する。
     * @param info - 起点の配置情報。
     * @returns 部分木の高さ。
     */
    subtreeHeight(info: NodeLayout): number {
        if (!info.kids.length) {
            info.subH = info.h;
            // 葉の領域はラベルの上端からトピックの下端までで、描画との間に空きはない
            this.recordSubtree(info, 'vertical', NO_OVERHANG, NO_OVERHANG);
            return info.subH;
        }
        info.kids.forEach((k) => this.subtreeHeight(k));
        const items = info.kids.map((k) => ({ lead: layoutLead(k), size: k.subH, overhang: this.recorded(this.overhangs, k, 'vertical') }));
        // 囲み枠のある境目だけ、はみ出しの分を確保できるよう間隔を広げる（boundary-spacing.ts）
        const { total, gaps } = stackSiblings(items, V_GAP);
        this.kidGaps.set(info.node.id, gaps);
        info.kidsH = total;
        info.subH = Math.max(info.h, total);
        const offset = (info.subH - total) / 2;
        const lead = layoutLead(info);
        const self = (info.subH - info.h) / 2;
        // 子の並びは領域の上下中央にあり、その前に lead の高さがある。トピックは前端から lead + self の位置にあり、
        // そのラベルの上端はさらにラベルの高さだけ上、トピックの下端は後端から self の位置にある
        const labelInset = lead + self - topicLabelTopExtent(info);
        const first = this.recorded(this.insets, info.kids[0], 'vertical');
        const last = this.recorded(this.insets, info.kids[info.kids.length - 1], 'vertical');
        this.recordSubtree(info, 'vertical', nestedInset(labelInset, self, lead + offset, offset, first.before, last.after),
            subtreeOverhang(NO_OVERHANG, items[0].overhang.before, items[items.length - 1].overhang.after, lead + offset, offset));
        return info.subH;
    }

    /**
     * 部分木を左右どちらかへ展開して配置する。subtreeHeight の計算後に呼ぶ。
     * @param info - 起点の配置情報。
     * @param anchorX - 親側の接続 X 座標。
     * @param top - 部分木の上端。
     * @param side - 展開方向（1 は右、-1 は左）。
     */
    placeHorizontal(info: NodeLayout, anchorX: number, top: number, side: number): void {
        info.side = side;
        info.x = side > 0 ? anchorX : anchorX - info.w;
        const labelTop = layoutLead(info);
        info.y = top + labelTop + (info.subH - info.h) / 2;
        if (!info.kids.length) return;
        const gap = info.depth === 0 ? ROOT_H_GAP : H_GAP;
        const childAnchor = side > 0 ? info.x + info.w + gap : info.x - gap;
        let y = top + labelTop + (info.subH - info.kidsH) / 2;
        const gaps = this.kidGaps.get(info.node.id) || [];
        info.kids.forEach((k, i) => {
            this.placeHorizontal(k, childAnchor, y, side);
            y += layoutLead(k) + k.subH + (gaps[i] ?? V_GAP);
        });
    }

    /**
     * マインドマップ（左右展開）として配置する。主トピックを上から順に右側へ詰め、高さの半分を超えた分を左側へ置く。
     * 左右の振り分けには囲み枠のはみ出しを含めない（囲み枠を付け外しするだけで主トピックが反対側へ移らないようにする）。
     * @param root - 中心トピックの配置情報。
     */
    placeMindmap(root: NodeLayout): void {
        root.side = 0;
        root.x = -root.w / 2;
        root.y = -root.h / 2;
        const kids = root.kids;
        kids.forEach((k) => this.subtreeHeight(k));
        /**
         * ラベル上端の余白を含めた部分木の占有高さを返す。
         * @param info - 主トピックの配置情報。
         * @returns 占有高さ。
         */
        const extentOf = (info: NodeLayout): number => layoutLead(info) + info.subH;
        const total = kids.reduce((s, k) => s + extentOf(k), 0);
        const right: NodeLayout[] = [];
        const left: NodeLayout[] = [];
        let acc = 0;
        for (const k of kids) {
            if (right.length === 0 || acc + extentOf(k) / 2 <= total / 2) {
                right.push(k);
                acc += extentOf(k);
            } else {
                left.push(k);
            }
        }
        for (const [list, side] of [[right, 1], [left, -1]] as const) {
            if (!list.length) continue;
            // 主トピックの間も、囲み枠のある境目だけ間隔を広げる
            const { total: h, gaps } = stackSiblings(list.map((k) => ({
                lead: layoutLead(k), size: k.subH, overhang: this.recorded(this.overhangs, k, 'vertical')
            })), V_GAP);
            let y = -h / 2;
            const anchor = side > 0 ? root.x + root.w + ROOT_H_GAP : root.x - ROOT_H_GAP;
            list.forEach((k, i) => {
                this.placeHorizontal(k, anchor, y, side);
                y += extentOf(k) + (gaps[i] ?? V_GAP);
            });
        }
    }

    /**
     * 組織図の部分木の幅を計算し、subW と kidsW、子の間隔、左右のはみ出しを記録する。
     * @param info - 起点の配置情報。
     * @returns 部分木の幅。
     */
    subtreeWidth(info: NodeLayout): number {
        const selfW = Math.max(info.w, this.result.topicLabelWidth(info));
        if (!info.kids.length) {
            info.subW = selfW;
            this.recordSubtree(info, 'horizontal', NO_OVERHANG, NO_OVERHANG);
            return info.subW;
        }
        info.kids.forEach((k) => this.subtreeWidth(k));
        const items = info.kids.map((k) => ({ lead: 0, size: k.subW, overhang: this.recorded(this.overhangs, k, 'horizontal') }));
        // 通常の間隔（ORG_H_GAP）で足りない境目（囲み枠どうしが隣り合う場合など）だけ広げる
        const { total, gaps } = stackSiblings(items, ORG_H_GAP);
        this.kidGaps.set(info.node.id, gaps);
        info.kidsW = total;
        info.subW = Math.max(info.w, this.result.topicLabelWidth(info), total);
        const offset = (info.subW - total) / 2;
        // トピック自身（とラベル）は領域の左右中央にある
        const self = (info.subW - selfW) / 2;
        const first = this.recorded(this.insets, info.kids[0], 'horizontal');
        const last = this.recorded(this.insets, info.kids[info.kids.length - 1], 'horizontal');
        this.recordSubtree(info, 'horizontal', nestedInset(self, self, offset, offset, first.before, last.after),
            subtreeOverhang(NO_OVERHANG, items[0].overhang.before, items[items.length - 1].overhang.after, offset, offset));
        return info.subW;
    }

    /**
     * 組織図として下方向へ配置する。subtreeWidth の計算後に呼ぶ。
     * 囲み枠（ラベルを含む）が親からの横の連結線に重なる行だけ、重ならない分だけ子の行を下げる。
     * @param info - 起点の配置情報。
     * @param left - 部分木の左端。
     * @param top - トピックの上端（ラベルを含む）。
     */
    placeVertical(info: NodeLayout, left: number, top: number): void {
        info.side = 0;
        info.x = left + (info.subW - info.w) / 2;
        info.y = top + topicLabelTopExtent(info);
        if (!info.kids.length) return;
        let x = left + (info.subW - info.kidsW) / 2;
        const childTop = info.y + info.h + ORG_V_GAP + orgRowDrop(info.kids.map((k) => this.ownOverhang(k, 'vertical').before), ORG_V_GAP);
        const gaps = this.kidGaps.get(info.node.id) || [];
        info.kids.forEach((k, i) => {
            this.placeVertical(k, x, childTop);
            x += k.subW + (gaps[i] ?? ORG_H_GAP);
        });
    }

    /**
     * フリートピックの部分木を、保存した位置（左端・縦方向の中央）を基準に配置する。子はレイアウトに合わせて右（組織図では下）へ展開する。
     * @param fi - フリートピックの最上位の配置情報。
     * @param pos - 保存した位置。
     */
    placeFloating(fi: NodeLayout, pos: Point): void {
        if (this.result.doc.layout === 'org') {
            this.subtreeWidth(fi);
            this.placeVertical(fi, pos.x - (fi.subW - fi.w) / 2, pos.y - fi.h / 2 - topicLabelTopExtent(fi));
        } else {
            this.subtreeHeight(fi);
            this.placeHorizontal(fi, pos.x, pos.y - fi.subH / 2 - layoutLead(fi), 1);
        }
    }
}

/**
 * 表示中のトピックを計測・配置し、中心トピックの中心を原点とする配置情報を作る。
 * 主トピックの枝の色はテーマの branchColors を順番に割り当て、フリートピックは主トピックの続きの番号で割り当てる
 * （隣の主トピックと同じ色が続かないようにするため）。フリートピックは中心トピックの位置合わせの後に置く。
 * @param doc - 正規化済みの文書。
 * @param index - doc の索引。
 * @param theme - テーマ。
 * @param measure - 文字幅の計測。
 * @param preview - 画像リサイズ中のプレビュー。
 * @param routeCache - 関連線の経路のキャッシュ。省略時はこのレイアウト専用。
 * @returns 配置の結果（描画順は中心トピックの木の前順、続いてフリートピック）。
 */
export function computeLayout(doc: MindmapDoc, index: TopicIndex, theme: Theme, measure: TextMeasurer,
    preview?: ImagePreview | null, routeCache?: RouteCache): MapLayout {
    const result = new MapLayout(doc, index, measure, routeCache);
    const engine = new LayoutEngine(result, theme, preview);
    const rootInfo = engine.prepare(doc.root, null, 0, theme.line);
    if (doc.layout === 'org') {
        engine.subtreeWidth(rootInfo);
        engine.placeVertical(rootInfo, 0, 0);
    } else if (doc.layout === 'logic') {
        engine.subtreeHeight(rootInfo);
        engine.placeHorizontal(rootInfo, 0, 0, 1);
    } else {
        engine.placeMindmap(rootInfo);
    }
    const ox = rootInfo.x + rootInfo.w / 2;
    const oy = rootInfo.y + rootInfo.h / 2;
    for (const info of result.values()) {
        info.x -= ox;
        info.y -= oy;
        info.colors = colorsOf(info, theme);
    }
    (doc.floating || []).forEach((n, i) => {
        const fi = engine.prepare(n, null, 1, engine.branchColor(doc.root.children.length + i));
        engine.placeFloating(fi, n.position || { x: 0, y: 0 });
        /**
         * フリートピックの部分木に描画色を設定する。
         * @param info - 配置情報。
         */
        const finish = (info: NodeLayout): void => {
            info.colors = colorsOf(info, theme);
            info.kids.forEach(finish);
        };
        finish(fi);
    });
    return result;
}
