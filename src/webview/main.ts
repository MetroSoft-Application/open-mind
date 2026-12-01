/**
 * @fileoverview マインドマップエディタの Webview 側。SVG による描画、レイアウト計算、キーボード・マウス操作、
 * メモ、スタイル、囲み枠・要約・関連線、検索、クリップボード、画像書き出しと注釈の直接編集を担当する。
 * 操作体系（キー割り当て、トピック追加ボタン、複数選択、編集開始時のカーソル位置）は XMind に合わせる。
 * 表示言語: Host が html 要素の lang 属性に入れた言語の辞書（shared/messages）で、HTML の data-i18n 要素と
 *           スクリプトが作る文言（テーマ名、ポップオーバー、新規トピックの既定テキスト、エラー）を表示する。
 *
 * 実行境界: Webview（esbuild で dist/webview.js へ IIFE としてバンドルし、media/index.html から nonce 付きで読み込む）。
 * 主要な入出力: Host からの update（文書テキスト）を受けて描画し、操作ごとに edit（文書全体のテキスト）を送る。
 * 副作用: DOM の書き換え、vscode.setState による表示位置とプロパティパネルの表示状態の保存、postMessage。
 * 不変条件: 文書の正本は Host 側の TextDocument。lastText と同じテキストの update は自分の編集の反映として無視する。
 *           外部入力（トピックのテキスト・メモ・色）は textContent と setAttribute だけで DOM へ反映し、HTML として解釈しない。
 */
import {
    LAYOUTS,
    type LayoutId,
    type MapAnnotation,
    type MapRelationship,
    type MindmapDoc,
    type ThemeId,
    type Topic,
    type TopicStyle,
    type TopicImage,
    MAX_TOPIC_IMAGE_SIZE,
    isTopicImage,
    topicImageDisplayDimensions,
    resizedTopicImageSize,
    MindmapFormatError,
    cloneWithNewIds,
    collectTopicIdsWithDescendants,
    countDescendants,
    createDefaultDoc,
    DEFAULT_THEME_ID,
    insertParentTopic,
    isThemeId,
    isSafeLink,
    newNode,
    genId,
    normalizeDoc,
    normalizeLineEndings,
    parseOutline,
    removeTopicKeepChildren,
    serializeDoc,
    setCollapsedDeep,
    toOutline
} from '../shared/model';
import { THEMES, colorContrastRatio, contrastText, mixColor, type Theme } from '../shared/themes';
import { boundaryOverhang, nestedInset, NO_OVERHANG, orgRowDrop, stackSiblings, subtreeOverhang, type Overhang } from './boundary-spacing';
import { relationshipRouteGeometries, summaryBracketGeometry, type RelationshipRouteGeometry, type RelationshipTopic } from './annotation-geometry';
import { format, getMessages, type Messages } from '../shared/messages';
import { buildDrawioModel, embedDrawioModel, pathPoints, type DrawioEdge, type DrawioVertex } from '../shared/drawio';
import { siblingDropZone, siblingSlot } from './drag-geometry';
import type { HostToWebviewMessage, WebviewToHostMessage } from '../shared/protocol';

/** Webview が vscode.setState で保存する状態。Webview の再生成後も復元する。 */
interface WebviewState {
    /** パン・ズームの状態。 */
    view?: ViewTransform;
    /** 左のプロパティパネルを表示するか。未保存なら非表示にする。 */
    propertiesVisible?: boolean;
}

/** acquireVsCodeApi が返す API のうち、この Webview で使う部分。 */
interface VsCodeApi {
    /** Host へメッセージを送る。 */
    postMessage(message: WebviewToHostMessage): void;
    /** 保存済みの状態を返す。未保存なら undefined。 */
    getState(): WebviewState | undefined;
    /** 状態を保存する。Webview の再生成後も getState で復元できる。 */
    setState(state: WebviewState): void;
}

/** VS Code が Webview に注入する API 取得関数。1 回だけ呼び出せる。 */
declare function acquireVsCodeApi(): VsCodeApi;

/** パン・ズームの状態。tx・ty は画面座標での平行移動量。 */
interface ViewTransform {
    /** 拡大率。MIN_SCALE から MAX_SCALE の範囲。 */
    scale: number;
    /** X 方向の平行移動量（px）。 */
    tx: number;
    /** Y 方向の平行移動量（px）。 */
    ty: number;
}

/** 深さごとのトピックの文字と余白の大きさ。 */
interface LevelStyle {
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

/** トピックの描画色。 */
interface NodeColors {
    /** 塗り色。 */
    fill: string;
    /** 文字色。 */
    text: string;
    /** 枠線色。'none' は枠線なし。 */
    stroke: string;
    /** 所属する枝の色。接続線と下線に使う。 */
    branch: string;
}

/** トピックの描画形状。box は枠付き、underline は下線のみ。 */
type NodeShape = 'box' | 'underline';

/** 表示中トピックの配置情報。computeLayout が中心トピックの中心を原点とする座標で作る。 */
interface NodeLayout {
    /** 対象のトピック。 */
    node: Topic;
    /** 親の配置情報。中心トピックは null。 */
    parentInfo: NodeLayout | null;
    /** 中心トピックからの深さ。 */
    depth: number;
    /** 所属する枝の色。 */
    branchColor: string;
    /** 表示中の子の配置情報。折りたたみ中は空。 */
    kids: NodeLayout[];
    /** 深さに応じた文字と余白の大きさ。 */
    ls: LevelStyle;
    /** Canvas の font 指定文字列。 */
    font: string;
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
    /** 画像の表示幅と高さ（画像なしは 0）。 */
    imageW: number;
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
    /** 描画形状。 */
    shape: NodeShape;
    /** 描画色。 */
    colors: NodeColors;
}

/** トピックの木構造上の位置。 */
interface IndexEntry {
    /** 対象のトピック。 */
    node: Topic;
    /** 親トピック。中心トピックとフリートピックの最上位は null。 */
    parent: Topic | null;
    /** 中心トピックからの深さ。フリートピックの最上位は主トピックと同じ 1 として扱う。 */
    depth: number;
    /**
     * トピックを格納している配列。親の children、フリートピックの最上位なら doc.floating、中心トピックなら null。
     * 削除・並べ替え・移動で、木の中のトピックとフリートピックを同じ手順で扱うために持つ。
     */
    container: Topic[] | null;
}

/** テキスト編集中の状態。 */
interface EditingState {
    /** 編集中のトピック ID。 */
    id: string;
    /** 編集開始時のテキスト。Esc で戻す先。 */
    original: string;
    /** 編集途中のテキストを文書へ反映済みか。 */
    draftSynced: boolean;
}

/** キャンバス上で注釈を編集中の状態。表示位置を保ったまま保存・取消・削除を行う。 */
interface AnnotationEditingState {
    /** 入力欄を置くマップ座標。 */
    anchor: Point;
    /** 空欄時のカーソル配置と入力欄の配置基準。 */
    align: 'start' | 'middle';
    /** クリックされた既存 SVG テキスト。描画更新後は切り離されるため、常に接続状態を確認する。 */
    textTarget: SVGTextElement | null;
    /** クリック位置の画面 X 座標。既存文言内のカーソル位置を決める。 */
    clickX: number | null;
    /** 入力を文書へ反映する処理。検証に失敗した場合は false を返す。 */
    save: (text: string) => boolean;
    /** 既存項目の場合だけ設定される削除処理。 */
    remove: (() => void) | null;
}

/** 注釈入力欄の配置基準。SVG テキストがある場合はその画面上の矩形も使う。 */
interface AnnotationEditorAnchor {
    /** SVG 文書座標上の基準点。 */
    point: Point;
    /** 文言を左寄せまたは中央寄せにする。 */
    align: 'start' | 'middle';
    /** 既存文言の SVG 要素。クリック位置にカーソルを置くために使う。 */
    textTarget: SVGTextElement | null;
}

/** 直前にコピー・切り取りしたトピック。テキストが一致する貼り付けでは構造ごと複製する。 */
interface ClipboardEntry {
    /** クリップボードへ書いたテキスト。 */
    text: string;
    /** コピーしたトピックの複製（文書内の順）。 */
    nodes: Topic[];
}

/** ドラッグ先と挿入位置。child は子として末尾、before・after は兄弟として前後。 */
interface DropTarget {
    /** ドロップ先のトピック ID。 */
    id: string;
    /** 挿入位置。 */
    zone: DropZone;
}

/** ドロップ時の挿入位置。 */
type DropZone = 'child' | 'before' | 'after';

/** 背景ドラッグによるパン操作中の状態。 */
interface PanPointer {
    /** 操作の種類。 */
    mode: 'pan';
    /** 直前のポインタ X 座標。 */
    lastX: number;
    /** 直前のポインタ Y 座標。 */
    lastY: number;
    /** 操作中のポインタ ID。 */
    pointerId: number;
}

/** 背景の左ドラッグによる範囲選択。座標は文書座標で、5px 以上動いた場合だけ範囲として確定する。 */
interface MarqueePointer {
    mode: 'marquee';
    /** 押下位置の文書座標。 */
    start: Point;
    /** 現在位置の文書座標。 */
    end: Point;
    /** 押下位置の画面 X 座標。 */
    startClientX: number;
    /** 押下位置の画面 Y 座標。 */
    startClientY: number;
    /** ドラッグしきい値を超えたか。 */
    dragging: boolean;
    pointerId: number;
    /** Ctrl / Cmd を押している場合は既存選択へ追加する。 */
    additive: boolean;
}

/** トピック上で押下した後の状態。しきい値を超えて動かすとドラッグになる。 */
interface NodePointer {
    /** 操作の種類。 */
    mode: 'node';
    /** 押下したトピック ID。 */
    id: string;
    /** 画像本体を押した場合、ドラッグしなければプレビューを開く。 */
    previewImage?: boolean;
    /** 押下時の X 座標。 */
    startX: number;
    /** 押下時の Y 座標。 */
    startY: number;
    /** ドラッグ中か。 */
    dragging: boolean;
    /** 現在のドロップ先。 */
    target: DropTarget | null;
    /**
     * ドロップ先はないが、兄弟の列の範囲内にいるか。true ならドロップしても何もしない（フリートピックにしない）。
     * 兄弟のいないトピックを列の範囲内で上下に動かしたときに使う。
     */
    stay: boolean;
    /** 操作中のポインタ ID。 */
    pointerId: number;
}

/** 直前にクリックが完了したトピックと位置。ダブルクリック判定に使う。 */
interface LastNodeDown {
    /** トピック ID。未記録なら null。 */
    id: string | null;
    /** 完了時刻（ms）。 */
    time: number;
    /** X 座標。 */
    x: number;
    /** Y 座標。 */
    y: number;
}

/** キーボードによる選択移動の方向。 */
type Direction = 'up' | 'down' | 'left' | 'right';

/** 平面上の点。 */
interface Point {
    /** X 座標。 */
    x: number;
    /** Y 座標。 */
    y: number;
}

/** 矩形。 */
interface Bounds {
    /** 左端。 */
    x: number;
    /** 上端。 */
    y: number;
    /** 幅。 */
    w: number;
    /** 高さ。 */
    h: number;
}

/**
 * 関連線の描画位置と、Fit・書き出しが使う外接矩形。経路の計算結果（annotation-geometry.ts）をそのまま使う。
 * path は絶対座標の M・L 命令だけで作られ、draw.io の経由点への変換（pathPoints）で読める。
 */
type RelationshipRoute = RelationshipRouteGeometry;

/** VS Code の Webview API。 */
const vscode = acquireVsCodeApi();
/** 表示言語の文言辞書。Host が html 要素の lang 属性に入れた言語で選び、未対応・未指定なら英語。 */
const M: Messages = getMessages(document.documentElement.lang);
/** SVG 要素の名前空間。 */
const SVG_NS = 'http://www.w3.org/2000/svg';

// ------------------------------------------------------------------
// 定数
// ------------------------------------------------------------------
/** トピックと書き出し画像に使うフォント。日本語環境で字形がそろうよう OS ごとの候補を並べる。 */
const FONT_FAMILY = "'Segoe UI', 'Hiragino Sans', 'Hiragino Kaku Gothic ProN', 'Noto Sans JP', 'Yu Gothic UI', Meiryo, sans-serif";
/** トピックのテキストを折り返す幅（px）。 */
const MAX_TEXT_WIDTH = 360;
/** 深さ 2 のトピックの塗り色に残す枝の色（主トピックの色）の割合。残りは背景色を混ぜる。 */
const SUB_FILL_KEEP_FIRST = 0.8;
/**
 * 深さ 3 以降で 1 段深くなるごとに、残す割合から差し引く量。
 * 掛け算で減らすと深い段ほど差が縮んで見分けにくくなるため、どの段でも同じ量だけ薄くする。
 */
const SUB_FILL_KEEP_STEP = 0.2;
/** 塗り色に残す割合の下限。これより深い段は同じ薄さとし、背景色と同化しないようにする。 */
const SUB_FILL_KEEP_MIN = 0.1;
/** トピック内の画像と文字との間隔（px）。 */
const IMAGE_GAP = 6;
/** 文字サイズに対する行の高さの比率。 */
const LINE_HEIGHT_RATIO = 1.35;
/** トピックの最小幅（px）。 */
const MIN_NODE_WIDTH = 36;
/** 中心トピックと主トピックの横の間隔（px）。 */
const ROOT_H_GAP = 64;
/** 親子の横の間隔（px）。 */
const H_GAP = 40;
/** 兄弟の縦の間隔（px）。 */
const V_GAP = 12;
/** 囲み枠の外周とトピックの縁の距離（px）。drawAnnotations が描く矩形（対象の範囲 ± 12）と同じ値にする。 */
const BOUNDARY_PADDING = 12;
/** 囲み枠のラベルが枠の上辺より上に出る高さ（px）。ラベルの中心は範囲の上端 - 22、文字の高さは 16 のため 30 - 12。 */
const BOUNDARY_LABEL_EXTENT = 18;
/** 組織図での兄弟の横の間隔（px）。 */
const ORG_H_GAP = 22;
/** 組織図での親子の縦の間隔（px）。 */
const ORG_V_GAP = 46;
/** メモアイコンの大きさ（px）。 */
const NOTE_ICON_SIZE = 14;
/** 折りたたみトグルの半径（px）。 */
const TOGGLE_RADIUS = 7;
/** 最小の拡大率。 */
const MIN_SCALE = 0.2;
/** 最大の拡大率。 */
const MAX_SCALE = 3;
/** クリックとドラッグを区別する移動量（px）。 */
const DRAG_THRESHOLD = 5;
/** ダブルクリックとみなす間隔（ms）。pointerdown を preventDefault するため dblclick イベントは使わない。 */
const DOUBLE_CLICK_MS = 400;
/** メモ入力を文書へ反映するまでの待ち時間（ms）。入力ごとに edit を送らないためのデバウンス。 */
const NOTE_DEBOUNCE_MS = 600;
/** 書き出し画像の余白（px）。 */
const EXPORT_MARGIN = 40;
/** ノード本文より読める大きさを保つラベル文字サイズの範囲（px）。 */
const TOPIC_LABEL_MIN_FONT_SIZE = 18;
const TOPIC_LABEL_MAX_FONT_SIZE = 20;
/** ノード上端とラベル文字の間隔（px）。 */
const TOPIC_LABEL_GAP = 9;
/**
 * トピック追加ボタン（XMind の Add Topic Button）の半径（px）。
 * 兄弟用ボタンの中心をトピックの縁に置いたとき、兄弟の間隔（V_GAP = 12）と組織図の横の間隔（ORG_H_GAP = 22）に収まる大きさにする。
 * 大きくすると隣のトピックに重なり、そのトピックのクリックを奪う。
 */
const ADD_BUTTON_RADIUS = 9;
/** 子トピック用ボタンとトピック・折りたたみトグルとの間隔（px）。展開中なら子トピックとの間隔（H_GAP = 40）に収まる。 */
const ADD_BUTTON_GAP = 4;
/** 選択枠とトピックの間隔（px）。選択枠の描画に使う。 */
const SELECTION_PAD = 4;

/** 深さ 0（中心）、1（主）、2 以上（サブ）のトピックの大きさ。 */
const LEVEL_STYLES: LevelStyle[] = [
    { fontSize: 20, fontWeight: 700, padX: 24, padY: 14, radius: 10 },
    { fontSize: 15, fontWeight: 600, padX: 14, padY: 9, radius: 6 },
    { fontSize: 13, fontWeight: 400, padX: 6, padY: 5, radius: 4 }
];

/** スタイルのポップオーバーに並べる色。小文字の `#rrggbb` で持ち、現在値との比較も小文字で行う。 */
const SWATCHES = [
    '#ffffff', '#f2f2f2', '#bfbfbf', '#595959', '#1a1a1a',
    '#fde2e1', '#ffe8cc', '#fff3bf', '#d3f9d8', '#d0ebff', '#e5dbff',
    '#e03131', '#f08c00', '#f2c200', '#2f9e44', '#1971c2', '#7048e8'
];

// ------------------------------------------------------------------
// DOM
// ------------------------------------------------------------------
/**
 * ID で要素を取得する。index.html と対応しない場合は初期化時に失敗させる。
 * @param id - 要素の ID。
 * @returns 要素。
 * @throws 要素が存在しない場合。
 */
function $<T extends Element = HTMLElement>(id: string): T {
    const el = document.getElementById(id);
    if (!el) {
        throw new Error('Element not found: ' + id);
    }
    return el as unknown as T;
}
/** キャンバス全体（フォーカスとホイール操作の対象）。 */
const canvasEl = $('canvas');
/** マインドマップの SVG。 */
const svgEl = $<SVGSVGElement>('mindmap');
/** パン・ズームを適用するグループ。 */
const viewportEl = $<SVGGElement>('viewport');
/** 接続線のレイヤー。 */
const edgesLayer = $<SVGGElement>('layer-edges');
/** トピックのレイヤー。 */
const nodesLayer = $<SVGGElement>('layer-nodes');
/** 選択枠とドロップ表示のレイヤー。 */
const overlayLayer = $<SVGGElement>('layer-overlay');
/** トピックのテキスト編集欄。 */
const editorEl = $<HTMLTextAreaElement>('node-editor');
/** 表示中のラベルや注釈の位置に重ねる一行入力欄。 */
const annotationEditorEl = $<HTMLInputElement>('annotation-editor');
/** 既存注釈を取り除く操作。 */
const annotationRemoveEl = $<HTMLButtonElement>('annotation-remove');
/** ドラッグ中に表示するトピック名。 */
const ghostEl = $('drag-ghost');
/** メモパネル。 */
const notePanel = $('note-panel');
/** メモの入力欄。data-id に対象トピックの ID を保持する。 */
const noteText = $<HTMLTextAreaElement>('note-text');
/** メモパネルの見出し。 */
const noteTitle = $('note-title');
/** スタイルのポップオーバー。 */
const stylePopover = $('popover-style');
/** 埋め込み画像を閲覧するためのモーダル。 */
const imagePreview = $<HTMLDialogElement>('image-preview');
const imagePreviewContent = $<HTMLImageElement>('image-preview-content');
const imagePreviewClose = $<HTMLButtonElement>('image-preview-close');
/** 読み込み失敗時のオーバーレイ。 */
const errorOverlay = $('error-overlay');
/** 読み込み失敗の理由。 */
const errorMessage = $('error-message');
/** 拡大率の表示。 */
const zoomLabel = $('zoom-label');
/** レイアウトの選択欄。 */
const selLayout = $<HTMLSelectElement>('sel-layout');
/** テーマの選択欄。 */
const selTheme = $<HTMLSelectElement>('sel-theme');
/** 検索欄。 */
const searchInput = $<HTMLInputElement>('search-input');

/** テキスト幅の計測用コンテキスト。 */
const measureCtx = document.createElement('canvas').getContext('2d')!;

// ------------------------------------------------------------------
// 状態
// ------------------------------------------------------------------
/** 表示中の文書。読み込み失敗時は null。 */
let doc: MindmapDoc | null = null;
/** 最後に送信または受信した文書テキスト（LF 改行）。同じ update を無視するために使う。 */
let lastText: string | null = null;
/** トピック ID から木構造上の位置への対応。render のたびに作り直す。 */
let index = new Map<string, IndexEntry>();

/**
 * relationshipRoutes の直前の結果。layout（render ごとに作り直す）と関連線の配列が同じで配列の長さも同じ場合か、
 * 入力を表す文字列（signature）が同じ場合に使う。
 * 編集欄の位置を求めるときの下書きを含む配列は毎回別の配列になるため、使い回されない。
 */
let relationshipRouteCache: {
    /** 計算に使ったレイアウト。 */
    layout: Map<string, NodeLayout>;
    /** 計算に使った関連線の配列。 */
    items: MapRelationship[];
    /** 計算時の配列の長さ。配列への追加・削除を同じ配列のまま行った場合に使い回さないため。 */
    length: number;
    /** 計算に使った入力を表す文字列（relationshipRouteSignature）。 */
    signature: string;
    /** 計算結果。 */
    routes: Array<RelationshipRoute | null>;
} | null = null;
/** 表示中トピック ID から配置情報への対応。 */
let layout = new Map<string, NodeLayout>();
/** 選択中のトピック ID。複数選択時は最後に操作したトピック（主選択）を指す。 */
let selectedId: string | null = null;
/** 主選択以外に追加で選択しているトピック ID（Ctrl / Shift+クリック、Ctrl+A など）。 */
let extraSelected = new Set<string>();
/** 関連線モードで、クリック先を待っている始点トピック ID。 */
let relationshipSourceId: string | null = null;
/** 関連線の作成中に表示する仮線。選択表示の再描画後は次のポインター移動で作り直す。 */
let relationshipPreviewLine: SVGPathElement | null = null;
/** 関連線の作成中に強調表示している終点トピック ID。 */
let relationshipHoverId: string | null = null;
/** Esc でトピック追加ボタンを隠したか。選択が変わると再表示する（XMind と同じ）。 */
let addButtonsHidden = false;
/** テキスト編集中の状態。 */
let editing: EditingState | null = null;
/** 注釈のインライン入力中の状態。 */
let annotationEditing: AnnotationEditingState | null = null;
/** 直前にコピー・切り取りしたトピック。 */
let clipboard: ClipboardEntry | null = null;
/** 初回描画で全体表示に合わせるか。保存済みの表示位置がある場合は合わせない。 */
let firstRender = true;

/** Webview の再生成前に保存した状態。 */
const savedState: WebviewState = vscode.getState() || {};
/** 現在の表示位置。 */
const view: ViewTransform = savedState.view && typeof savedState.view.scale === 'number'
    ? { scale: savedState.view.scale, tx: savedState.view.tx, ty: savedState.view.ty }
    : { scale: 1, tx: 0, ty: 0 };
if (savedState.view) {
    firstRender = false;
}

/** 画像リサイズのプレビュー。ポインターを離すまで文書は変更しない。 */
let imageResize: {
    node: Topic;
    image: TopicImage;
    pointerId: number;
    startX: number;
    startY: number;
    width: number;
    height: number;
    scale: number;
    tx: number;
    ty: number;
    anchorX: number;
    anchorY: number;
    size?: number;
} | null = null;
/** ドラッグ・パンの状態。 */
let pointer: PanPointer | NodePointer | MarqueePointer | null = null;
/** 範囲選択時に更新する SVG 矩形。ノードの選択表示はドラッグ中に再描画しない。 */
let marqueeRect: SVGRectElement | null = null;
/** 直前のクリック完了。 */
let lastNodeDown: LastNodeDown = { id: null, time: 0, x: 0, y: 0 };
/** 直前に Link マークで開いたトピックと時刻。ダブルクリックで同じリンクを二重に開かないために使う。 */
let lastLinkOpen: { id: string | null; time: number } = { id: null, time: 0 };
/** 直前に背景を押した時刻と位置。背景のダブルクリック（フリートピックの作成）の判定に使う。 */
let lastBlankDown = { time: 0, x: 0, y: 0 };
/** メモ反映のデバウンスタイマー。 */
let noteTimer: ReturnType<typeof setTimeout> | null = null;

// ------------------------------------------------------------------
// ユーティリティ
// ------------------------------------------------------------------
/**
 * SVG 要素を作成する。値が undefined・null の属性は設定しない。
 * @param tag - 要素名。
 * @param attrs - 属性。値は文字列化して setAttribute で設定する。
 * @param parent - 追加先。省略時は追加しない。
 * @returns 作成した要素。
 */
function svg<K extends keyof SVGElementTagNameMap>(
    tag: K,
    attrs?: Record<string, string | number | null | undefined> | null,
    parent?: Element | null
): SVGElementTagNameMap[K] {
    const el = document.createElementNS(SVG_NS, tag);
    if (attrs) {
        for (const k of Object.keys(attrs)) {
            const v = attrs[k];
            if (v !== undefined && v !== null) {
                el.setAttribute(k, String(v));
            }
        }
    }
    if (parent) {
        parent.appendChild(el);
    }
    return el;
}

/**
 * 値を範囲内に収める。
 * @param v - 値。
 * @param min - 下限。
 * @param max - 上限。
 * @returns 範囲内の値。
 */
function clamp(v: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, v));
}

/**
 * 表示中の文書のテーマを返す。文書がない場合は classic。
 * @returns テーマの配色。
 */
function theme(): Theme {
    return (doc && THEMES[doc.theme]) || THEMES[DEFAULT_THEME_ID];
}

/**
 * 要素が文字入力を受け付けるかを判定する。入力中のキー操作をマインドマップの操作として扱わないために使う。
 * @param el - 判定する要素。
 * @returns input・textarea・select・contenteditable なら true。
 */
function isTextInput(el: EventTarget | null): boolean {
    if (!el) {
        return false;
    }
    const h = el as HTMLElement;
    const tag = h.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || h.isContentEditable;
}

/**
 * 色の値が `#rrggbb` 形式かを判定する。属性へ任意の文字列を入れないための検査も兼ねる。
 * @param v - 判定する値。
 * @returns 有効な色なら true。
 */
function isValidColor(v: unknown): v is string {
    return typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);
}

// ------------------------------------------------------------------
// ドキュメント
// ------------------------------------------------------------------
/**
 * トピック ID から木構造上の位置への対応を作り直す。
 */
function buildIndex(): void {
    index = new Map();
    /**
     * トピックを再帰的に登録する。
     * @param node - 対象のトピック。
     * @param parent - 親トピック。
     * @param depth - 深さ。
     * @param container - トピックを格納している配列。
     */
    const walk = (node: Topic, parent: Topic | null, depth: number, container: Topic[] | null): void => {
        index.set(node.id, { node, parent, depth, container });
        node.children.forEach((c) => walk(c, node, depth + 1, node.children));
    };
    walk(doc!.root, null, 0, null);
    const floating = doc!.floating || [];
    for (const n of floating) {
        walk(n, null, 1, floating);
    }
}

/**
 * 中心トピックかを判定する。中心トピックは削除・移動・折りたたみ・兄弟の追加ができない。
 * @param e - トピックの位置。
 * @returns 中心トピックなら true。
 */
function isCentral(e: IndexEntry): boolean {
    return e.container === null;
}

/**
 * フリートピックの最上位かを判定する。兄弟を持たず、位置（position）で配置される。
 * @param e - トピックの位置。
 * @returns フリートピックの最上位なら true。
 */
function isFloatingRoot(e: IndexEntry): boolean {
    return e.parent === null && e.container !== null;
}

/**
 * id のトピックが ancestorId のトピック自身またはその子孫かを判定する。
 * @param ancestorId - 祖先候補の ID。
 * @param id - 判定する ID。
 * @returns 自身または子孫なら true。
 */
function isDescendantOrSelf(ancestorId: string, id: string): boolean {
    let cur = index.get(id);
    while (cur) {
        if (cur.node.id === ancestorId) {
            return true;
        }
        cur = cur.parent ? index.get(cur.parent.id) : undefined;
    }
    return false;
}

/**
 * 変更を確定し、再描画して、内容が変わった場合のみ Host へ edit を送る。
 */
function commit(): void {
    if (!doc) {
        return;
    }
    const text = serializeDoc(doc);
    render();
    if (text !== lastText) {
        lastText = text;
        vscode.postMessage({ type: 'edit', text });
    }
}

// ------------------------------------------------------------------
// テキスト計測
// ------------------------------------------------------------------
/**
 * テキストを最大幅で折り返す。改行は維持し、空白で区切れる場合は単語単位、区切れない場合は文字単位で折り返す。
 * @param text - 対象のテキスト。
 * @param font - Canvas の font 指定。
 * @param maxW - 最大幅（px）。
 * @returns 折り返し後の行。
 */
function wrapText(text: string, font: string, maxW: number): string[] {
    measureCtx.font = font;
    const out: string[] = [];
    for (const para of text.split('\n')) {
        if (para === '') {
            out.push('');
            continue;
        }
        let line = '';
        for (const ch of Array.from(para)) {
            const test = line + ch;
            if (line && measureCtx.measureText(test).width > maxW) {
                const sp = line.lastIndexOf(' ');
                if (ch !== ' ' && sp > 0) {
                    out.push(line.slice(0, sp));
                    line = line.slice(sp + 1) + ch;
                } else {
                    out.push(line);
                    line = ch === ' ' ? '' : ch;
                }
            } else {
                line = test;
            }
        }
        out.push(line);
    }
    return out;
}

/**
 * 深さに応じた大きさを返す。深さ 2 以上はすべて同じ。
 * @param depth - 深さ。
 * @returns 大きさの定義。
 */
function levelStyle(depth: number): LevelStyle {
    return LEVEL_STYLES[Math.min(depth, LEVEL_STYLES.length - 1)];
}

/**
 * 大きさの定義から Canvas の font 指定を作る。
 * @param ls - 大きさの定義。
 * @returns font 指定。
 */
function fontOf(ls: LevelStyle): string {
    return ls.fontWeight + ' ' + ls.fontSize + 'px ' + FONT_FAMILY;
}

/** ラベルの表示サイズをそろえ、レイアウト計算と SVG 描画で同じ値を使う。
 * @param info - 対象トピックの配置情報。
 * @returns 描画に使うフォントサイズ（px）。
 */
function topicLabelFontSize(info: NodeLayout): number {
    return Math.min(TOPIC_LABEL_MAX_FONT_SIZE, Math.max(TOPIC_LABEL_MIN_FONT_SIZE, info.ls.fontSize));
}

/** ラベルがノード上端より上に占める余白を返す。文字の縁取り分を含めて兄弟ノードと重ねない。
 * @param info - 対象トピックの配置情報。
 * @returns ラベル領域の高さ。ラベルがなければ 0。
 */
function topicLabelTopExtent(info: NodeLayout): number {
    return info.node.label ? TOPIC_LABEL_GAP + topicLabelFontSize(info) + 4 : 0;
}

/**
 * 左右展開で、部分木の領域の上にトピックのラベルのために確保する高さを返す。
 * トピックは部分木の中で上下中央に置かれるため、子の並びがトピックより高い場合はトピックの上に空き（(subH - h) / 2）がある。
 * ラベルはその空きに入る分だけ部分木の内側に収まるため、はみ出す分だけを確保する（子のないトピックはラベルの高さ全部）。
 * 以前は常にラベルの高さ全部を確保していたため、ラベル付きのトピックの部分木の上に不要な間隔ができていた。
 * subtreeHeight で subH を求めた後に呼ぶ。
 * @param info - 対象トピックの配置情報。
 * @returns 高さ（px、0 以上）。
 */
function layoutLead(info: NodeLayout): number {
    return Math.max(0, topicLabelTopExtent(info) - (info.subH - info.h) / 2);
}

/** ラベルの幅を描画と同じフォントで測る。
 * @param info - 対象トピックの配置情報。
 * @returns ラベルの幅（px）。ラベルがなければ 0。
 */
function topicLabelWidth(info: NodeLayout): number {
    if (!info.node.label) return 0;
    measureCtx.font = `600 ${topicLabelFontSize(info)}px ${FONT_FAMILY}`;
    return measureCtx.measureText(info.node.label).width;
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

/**
 * 囲み枠の対象トピックごとのはみ出し。囲み枠は対象の部分木の外側へ BOUNDARY_PADDING だけはみ出し、ラベルはさらに上に出る。
 * 隣り合う兄弟の間隔を決めるとき（boundary-spacing.ts の siblingGap）に、通常の間隔で足りない分だけ広げるために使う。
 * computeLayout の開始時に作り直す。
 */
let boundaryPads = new Map<string, BoundaryPad>();

/**
 * 部分木ごとのはみ出し（自身と子孫の囲み枠のうち、部分木の領域から出る量）。vertical は左右展開の上下、horizontal は組織図の左右。
 * subtreeHeight / subtreeWidth が計算し、同じ computeLayout の中の配置で使う。
 */
let subtreeOverhangs = new Map<string, { vertical: Overhang; horizontal: Overhang }>();

/**
 * 部分木の領域の端から、最も外側の描画（トピックとそのラベル）までの距離。vertical は左右展開の上下、horizontal は組織図の左右。
 * 囲み枠のうちこの距離に収まる分は領域の外へはみ出さないため、間隔を広げない。subtreeHeight / subtreeWidth が計算する。
 */
let subtreeInsets = new Map<string, { vertical: Overhang; horizontal: Overhang }>();

/** 子の並びの間隔（gaps[i] は i 番目と i + 1 番目の子の間）。subtreeHeight / subtreeWidth が計算し、配置で使う。 */
let kidGaps = new Map<string, number[]>();

/**
 * 文書の囲み枠から boundaryPads を作り直す。1 つの囲み枠が同じ親の兄弟を複数含む場合は、並び順で最初のトピックの前と
 * 最後のトピックの後にだけはみ出しを付け、枠の内側の間隔は広げない。文書にない ID は無視する
 * （折りたたまれて表示されないトピックにも値は付くが、layout にないため配置には使われない）。
 * index が現在の文書と一致していることを前提とする。
 */
function computeBoundaryPads(): void {
    const pads = new Map<string, BoundaryPad>();
    /**
     * トピックの余白を取得し、なければ 0 で作る。
     * @param id - トピック ID。
     * @returns 余白。
     */
    const padOf = (id: string): BoundaryPad => {
        let pad = pads.get(id);
        if (!pad) {
            pad = { before: 0, label: 0, after: 0 };
            pads.set(id, pad);
        }
        return pad;
    };
    for (const item of doc?.boundaries || []) {
        const groups = new Map<Topic[] | null, Topic[]>();
        for (const id of item.topicIds) {
            const entry = index.get(id);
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
    boundaryPads = pads;
}

/**
 * トピック自身を囲む枠の、左右展開での上下へのはみ出しを返す（ラベルの高さを上に含める）。
 * @param info - 対象トピックの配置情報。
 * @returns はみ出し。囲み枠の対象でなければ 0。
 */
function ownVerticalOverhang(info: NodeLayout): Overhang {
    const pad = boundaryPads.get(info.node.id);
    return pad ? { before: pad.before + pad.label, after: pad.after } : NO_OVERHANG;
}

/**
 * トピック自身を囲む枠の、組織図での左右へのはみ出しを返す。
 * @param info - 対象トピックの配置情報。
 * @returns はみ出し。囲み枠の対象でなければ 0。
 */
function ownHorizontalOverhang(info: NodeLayout): Overhang {
    const pad = boundaryPads.get(info.node.id);
    return pad ? { before: pad.before, after: pad.after } : NO_OVERHANG;
}

/**
 * 計算済みの部分木のはみ出しを返す。
 * @param info - 対象トピックの配置情報。
 * @param axis - 左右展開の上下（vertical）か、組織図の左右（horizontal）か。
 * @returns はみ出し。未計算なら 0。
 */
function overhangOf(info: NodeLayout, axis: 'vertical' | 'horizontal'): Overhang {
    return subtreeOverhangs.get(info.node.id)?.[axis] ?? NO_OVERHANG;
}

/**
 * 計算済みの、部分木の領域の端から最も外側の描画までの距離を返す。
 * @param info - 対象トピックの配置情報。
 * @param axis - 向き。
 * @returns 距離。未計算なら 0。
 */
function insetOf(info: NodeLayout, axis: 'vertical' | 'horizontal'): Overhang {
    return subtreeInsets.get(info.node.id)?.[axis] ?? NO_OVERHANG;
}

/**
 * 部分木の領域の端から最も外側の描画までの距離と、それを差し引いた囲み枠のはみ出しを記録する。
 * @param info - 対象トピックの配置情報。
 * @param axis - 記録する向き。
 * @param inset - 領域の端から最も外側の描画までの距離。
 * @param kidsOverhang - 子のはみ出しのうち、この部分木の領域から出る分（子がなければ 0）。
 */
function recordSubtree(info: NodeLayout, axis: 'vertical' | 'horizontal', inset: Overhang, kidsOverhang: Overhang): void {
    const entry = subtreeInsets.get(info.node.id) || { vertical: NO_OVERHANG, horizontal: NO_OVERHANG };
    entry[axis] = inset;
    subtreeInsets.set(info.node.id, entry);
    const ownExtent = axis === 'vertical' ? ownVerticalOverhang(info) : ownHorizontalOverhang(info);
    const own = boundaryOverhang(ownExtent, inset.before, inset.after);
    setOverhang(info, axis, { before: Math.max(own.before, kidsOverhang.before), after: Math.max(own.after, kidsOverhang.after) });
}

/**
 * 部分木のはみ出しを記録する。
 * @param info - 対象トピックの配置情報。
 * @param axis - 記録する向き。
 * @param value - はみ出し。
 */
function setOverhang(info: NodeLayout, axis: 'vertical' | 'horizontal', value: Overhang): void {
    const entry = subtreeOverhangs.get(info.node.id) || { vertical: NO_OVERHANG, horizontal: NO_OVERHANG };
    entry[axis] = value;
    subtreeOverhangs.set(info.node.id, entry);
}

/**
 * トピックの大きさを計測し、配置情報を作る。座標・部分木の大きさ・形状・色は後段で設定する。
 * @param node - 対象のトピック。
 * @param parentInfo - 親の配置情報。
 * @param depth - 深さ。
 * @param branchColor - 所属する枝の色。
 * @returns 大きさを設定した配置情報。
 */
function measureNode(node: Topic, parentInfo: NodeLayout | null, depth: number, branchColor: string): NodeLayout {
    const ls = levelStyle(depth);
    const font = fontOf(ls);
    const lines = wrapText(node.text, font, MAX_TEXT_WIDTH);
    measureCtx.font = font;
    let textW = 0;
    for (const l of lines) {
        textW = Math.max(textW, measureCtx.measureText(l).width);
    }
    textW = Math.max(Math.ceil(textW), ls.fontSize);
    const lineH = ls.fontSize * LINE_HEIGHT_RATIO;
    const textH = lines.length * lineH;
    const noteW = node.note ? NOTE_ICON_SIZE + 4 : 0;
    const contentW = textW + noteW;
    const textRowH = Math.max(textH, node.note ? NOTE_ICON_SIZE : 0);
    const previewSize = imageResize?.node === node && imageResize.image === node.image ? imageResize.size : undefined;
    const dimensions = node.image ? topicImageDisplayDimensions(node.image, previewSize) : { width: 0, height: 0 };
    const imageW = dimensions.width;
    const imageH = dimensions.height;
    const contentH = textRowH + (imageH ? IMAGE_GAP + imageH : 0);
    return {
        node,
        parentInfo,
        depth,
        branchColor,
        kids: [],
        ls,
        font,
        lines,
        lineH,
        textW,
        textH,
        contentW,
        imageW,
        imageH,
        textRowH,
        w: Math.max(MIN_NODE_WIDTH, Math.ceil(Math.max(contentW, imageW) + ls.padX * 2)),
        h: Math.ceil(contentH + ls.padY * 2),
        x: 0,
        y: 0,
        side: 0,
        subH: 0,
        kidsH: 0,
        subW: 0,
        kidsW: 0,
        shape: 'box',
        colors: { fill: '', text: '', stroke: '', branch: '' }
    };
}

// ------------------------------------------------------------------
// レイアウト
// ------------------------------------------------------------------
/**
 * 表示中のトピックを計測・配置し、中心トピックの中心を原点とする配置情報を作る。
 * 主トピックごとの枝の色はテーマの branchColors を順番に割り当てる。
 * @returns トピック ID から配置情報への対応（描画順）。
 */
function computeLayout(): Map<string, NodeLayout> {
    const d = doc!;
    const t = theme();
    const result = new Map<string, NodeLayout>();
    computeBoundaryPads();
    subtreeOverhangs = new Map();
    subtreeInsets = new Map();
    kidGaps = new Map();
    /**
     * トピックと表示中の子孫を計測する。
     * @param node - 対象のトピック。
     * @param parentInfo - 親の配置情報。
     * @param depth - 深さ。
     * @param branchColor - 所属する枝の色。
     * @returns 配置情報。
     */
    const prepare = (node: Topic, parentInfo: NodeLayout | null, depth: number, branchColor: string): NodeLayout => {
        const info = measureNode(node, parentInfo, depth, branchColor);
        result.set(node.id, info);
        if (!node.collapsed) {
            node.children.forEach((c, i) => {
                let color = branchColor;
                if (depth === 0) {
                    color = t.branchColors ? t.branchColors[i % t.branchColors.length] : t.line;
                }
                info.kids.push(prepare(c, info, depth + 1, color));
            });
        }
        return info;
    };
    const rootInfo = prepare(d.root, null, 0, t.line);

    if (d.layout === 'org') {
        subtreeWidth(rootInfo);
        placeVertical(rootInfo, 0, 0);
    } else if (d.layout === 'logic') {
        subtreeHeight(rootInfo);
        placeHorizontal(rootInfo, 0, 0, 1);
    } else {
        placeMindmap(rootInfo);
    }

    // 中心トピックの中心を原点にそろえる
    const ox = rootInfo.x + rootInfo.w / 2;
    const oy = rootInfo.y + rootInfo.h / 2;
    for (const info of result.values()) {
        info.x -= ox;
        info.y -= oy;
        info.shape = shapeOf();
        info.colors = colorsOf(info, t);
    }

    // フリートピックは保存した位置（左端・縦方向の中央）に置き、子はレイアウトに合わせて右（組織図では下）へ展開する。
    // 枝の色は中心トピックの主トピックの続きの番号で割り当て、隣の主トピックと同じ色が続かないようにする
    (d.floating || []).forEach((n, i) => {
        const order = d.root.children.length + i;
        const color = t.branchColors ? t.branchColors[order % t.branchColors.length] : t.line;
        const fi = prepare(n, null, 1, color);
        const pos = n.position || { x: 0, y: 0 };
        if (d.layout === 'org') {
            subtreeWidth(fi);
            placeVertical(fi, pos.x - (fi.subW - fi.w) / 2, pos.y - fi.h / 2 - topicLabelTopExtent(fi));
        } else {
            subtreeHeight(fi);
            placeHorizontal(fi, pos.x, pos.y - fi.subH / 2 - layoutLead(fi), 1);
        }
        /**
         * フリートピックの部分木に形状と色を設定する。
         * @param info - 配置情報。
         */
        const finish = (info: NodeLayout): void => {
            info.shape = shapeOf();
            info.colors = colorsOf(info, t);
            info.kids.forEach(finish);
        };
        finish(fi);
    });
    return result;
}

/**
 * 左右展開時の部分木の高さを計算し、subH と kidsH に設定する。あわせて子の間隔（kidGaps）と、
 * 囲み枠が部分木の領域から上下へはみ出す量（subtreeOverhangs の vertical）を記録する。
 * @param info - 起点の配置情報。
 * @returns 部分木の高さ。
 */
function subtreeHeight(info: NodeLayout): number {
    if (!info.kids.length) {
        info.subH = info.h;
        // 葉の領域はラベルの上端からトピックの下端までで、描画との間に空きはない
        recordSubtree(info, 'vertical', NO_OVERHANG, NO_OVERHANG);
        return info.subH;
    }
    info.kids.forEach(subtreeHeight);
    const items = info.kids.map((k) => ({ lead: layoutLead(k), size: k.subH, overhang: overhangOf(k, 'vertical') }));
    // 囲み枠のある境目だけ、はみ出しの分を確保できるよう間隔を広げる（boundary-spacing.ts）
    const { total, gaps } = stackSiblings(items, V_GAP);
    kidGaps.set(info.node.id, gaps);
    info.kidsH = total;
    info.subH = Math.max(info.h, total);
    const offset = (info.subH - total) / 2;
    const lead = layoutLead(info);
    const self = (info.subH - info.h) / 2;
    // 子の並びは部分木の領域の中で上下中央に置かれ、その前には layoutLead の高さがある。
    // トピックは領域の前端から lead + self の位置にあり、そのラベルの上端はさらにラベルの高さだけ上（0 以上）、
    // トピックの下端は領域の後端から self の位置にある
    const labelInset = lead + self - topicLabelTopExtent(info);
    const first = info.kids[0];
    const last = info.kids[info.kids.length - 1];
    const inset = nestedInset(labelInset, self, lead + offset, offset, insetOf(first, 'vertical').before, insetOf(last, 'vertical').after);
    recordSubtree(info, 'vertical', inset, subtreeOverhang(NO_OVERHANG, items[0].overhang.before,
        items[items.length - 1].overhang.after, lead + offset, offset));
    return info.subH;
}
/**
 * 部分木を左右どちらかへ展開して配置する。subtreeHeight の計算後に呼ぶ。
 * @param info - 起点の配置情報。
 * @param anchorX - 親側の接続 X 座標。
 * @param top - 部分木の上端。
 * @param side - 展開方向（1 は右、-1 は左）。
 */
function placeHorizontal(info: NodeLayout, anchorX: number, top: number, side: number): void {
    info.side = side;
    info.x = side > 0 ? anchorX : anchorX - info.w;
    const labelTop = layoutLead(info);
    info.y = top + labelTop + (info.subH - info.h) / 2;
    if (!info.kids.length) {
        return;
    }
    const gap = info.depth === 0 ? ROOT_H_GAP : H_GAP;
    const childAnchor = side > 0 ? info.x + info.w + gap : info.x - gap;
    let y = top + labelTop + (info.subH - info.kidsH) / 2;
    const gaps = kidGaps.get(info.node.id) || [];
    info.kids.forEach((k, index) => {
        placeHorizontal(k, childAnchor, y, side);
        y += layoutLead(k) + k.subH + (gaps[index] ?? V_GAP);
    });
}

/**
 * マインドマップ（左右展開）として配置する。主トピックを上から順に右側へ詰め、高さの半分を超えた分を左側へ置く。
 * @param root - 中心トピックの配置情報。
 */
function placeMindmap(root: NodeLayout): void {
    root.side = 0;
    root.x = -root.w / 2;
    root.y = -root.h / 2;
    const kids = root.kids;
    kids.forEach(subtreeHeight);
    /** ラベル上端の余白を含めたトピック部分木の占有高さを返す。
     * 左右の振り分けには囲み枠のはみ出しを含めない（囲み枠を付け外しするだけで主トピックが反対側へ移らないようにする）。
     * @param info - 配置するトピック。
     * @returns ラベル領域を含む占有高さ。
     */
    const extentOf = (info: NodeLayout): number => layoutLead(info) + info.subH;
    const total = kids.reduce((s, k) => s + extentOf(k), 0);
    // 上から順に右側へ詰め、高さの半分を超えたら残りを左側へ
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
    /**
     * 片側の主トピックを縦に並べて配置する。
     * @param list - 配置する主トピック。
     * @param side - 展開方向。
     */
    const placeSide = (list: NodeLayout[], side: number): void => {
        if (!list.length) {
            return;
        }
        // 主トピックの間も、囲み枠のある境目だけ間隔を広げる
        const { total: h, gaps } = stackSiblings(list.map((k) => ({
            lead: layoutLead(k), size: k.subH, overhang: overhangOf(k, 'vertical')
        })), V_GAP);
        let y = -h / 2;
        const anchor = side > 0 ? root.x + root.w + ROOT_H_GAP : root.x - ROOT_H_GAP;
        list.forEach((k, index) => {
            placeHorizontal(k, anchor, y, side);
            y += extentOf(k) + (gaps[index] ?? V_GAP);
        });
    };
    placeSide(right, 1);
    placeSide(left, -1);
}

/**
 * 組織図の部分木の幅を計算し、subW と kidsW に設定する。あわせて子の間隔（kidGaps）と、
 * 囲み枠が部分木の領域から左右へはみ出す量（subtreeOverhangs の horizontal）を記録する。
 * @param info - 起点の配置情報。
 * @returns 部分木の幅。
 */
function subtreeWidth(info: NodeLayout): number {
    if (!info.kids.length) {
        info.subW = Math.max(info.w, topicLabelWidth(info));
        recordSubtree(info, 'horizontal', NO_OVERHANG, NO_OVERHANG);
        return info.subW;
    }
    info.kids.forEach(subtreeWidth);
    const items = info.kids.map((k) => ({ lead: 0, size: k.subW, overhang: overhangOf(k, 'horizontal') }));
    // 通常の間隔（ORG_H_GAP）で足りない境目（囲み枠どうしが隣り合う場合など）だけ広げる
    const { total, gaps } = stackSiblings(items, ORG_H_GAP);
    kidGaps.set(info.node.id, gaps);
    info.kidsW = total;
    info.subW = Math.max(info.w, topicLabelWidth(info), total);
    const offset = (info.subW - total) / 2;
    // トピック自身（とラベル）は領域の左右中央にある
    const self = (info.subW - Math.max(info.w, topicLabelWidth(info))) / 2;
    const first = info.kids[0];
    const last = info.kids[info.kids.length - 1];
    const inset = nestedInset(self, self, offset, offset, insetOf(first, 'horizontal').before, insetOf(last, 'horizontal').after);
    recordSubtree(info, 'horizontal', inset, subtreeOverhang(NO_OVERHANG, items[0].overhang.before,
        items[items.length - 1].overhang.after, offset, offset));
    return info.subW;
}
/**
 * 組織図として下方向へ配置する。subtreeWidth の計算後に呼ぶ。
 * @param info - 起点の配置情報。
 * @param left - 部分木の左端。
 * @param top - トピックの上端。
 */
function placeVertical(info: NodeLayout, left: number, top: number): void {
    info.side = 0;
    info.x = left + (info.subW - info.w) / 2;
    info.y = top + topicLabelTopExtent(info);
    if (!info.kids.length) {
        return;
    }
    let x = left + (info.subW - info.kidsW) / 2;
    // 囲み枠（ラベルを含む）が親からの横の連結線に重なる行だけ、重ならない分だけ下げる
    const childTop = info.y + info.h + ORG_V_GAP + orgRowDrop(info.kids.map((k) => ownVerticalOverhang(k).before), ORG_V_GAP);
    const gaps = kidGaps.get(info.node.id) || [];
    info.kids.forEach((k, index) => {
        placeVertical(k, x, childTop);
        x += k.subW + (gaps[index] ?? ORG_H_GAP);
    });
}

/**
 * 階層にかかわらず標準トピックを枠付きにする。既定形状を下線に戻す経路は持たない。
 * @returns 描画形状。
 */
function shapeOf(): NodeShape {
    return 'box';
}

/**
 * 描画色を決める。テーマの既定色に、トピックの個別スタイル（有効な色のみ）を上書きする。
 * 深さ 2 以降の塗りは枝の色を深さに応じて背景色へ近づけた色とする。
 * @param info - 形状を設定済みの配置情報。
 * @param t - テーマ。
 * @returns 描画色。
 */
function colorsOf(info: NodeLayout, t: Theme): NodeColors {
    const style: TopicStyle = info.node.style || {};
    const branch = info.branchColor;
    let fill: string;
    let text: string;
    let stroke: string;
    if (info.depth === 0) {
        fill = t.rootFill;
        text = t.rootText;
        stroke = 'none';
    } else if (info.depth === 1) {
        // 子以降の塗りは主トピックの色から段ごとに薄くするため、どのテーマでも主トピックは枝の色で濃く塗る
        fill = branch;
        text = contrastText(branch);
        stroke = 'none';
    } else {
        // 枝の色を深さに応じた割合だけ残して背景色と混ぜ、深いほど薄い塗りになるようにする
        const keep = Math.max(SUB_FILL_KEEP_FIRST - SUB_FILL_KEEP_STEP * (info.depth - 2), SUB_FILL_KEEP_MIN);
        fill = info.shape === 'box' ? mixColor(branch, t.background, 1 - keep) : 'none';
        text = fill === 'none' || colorContrastRatio(t.subText, fill) >= 4.5 ? t.subText : contrastText(fill);
        stroke = branch;
    }
    if (isValidColor(style.fill)) {
        fill = style.fill;
        text = contrastText(style.fill);
    }
    if (isValidColor(style.color)) {
        text = style.color;
    }
    return { fill, text, stroke, branch };
}

/**
 * 親側の接続点を返す。
 * @param info - 親の配置情報。
 * @param side - 子の展開方向。
 * @returns 接続点。
 */
function parentAnchor(info: NodeLayout, side: number): Point {
    if (doc!.layout === 'org') {
        return { x: info.x + info.w / 2, y: info.y + info.h };
    }
    if (info.depth === 0 && doc!.layout === 'mindmap') {
        return { x: info.x + info.w / 2, y: info.y + info.h / 2 };
    }
    const y = info.shape === 'underline' ? info.y + info.h : info.y + info.h / 2;
    return { x: side > 0 ? info.x + info.w : info.x, y };
}

/**
 * 子側の接続点を返す。
 * @param info - 子の配置情報。
 * @returns 接続点。
 */
function childAnchor(info: NodeLayout): Point {
    if (doc!.layout === 'org') {
        return { x: info.x + info.w / 2, y: info.y };
    }
    const y = info.shape === 'underline' ? info.y + info.h : info.y + info.h / 2;
    return { x: info.side > 0 ? info.x : info.x + info.w, y };
}

/**
 * 折りたたみトグルの中心位置を返す。
 * @param info - 配置情報。
 * @returns 中心位置。
 */
function togglePosition(info: NodeLayout): Point {
    if (doc!.layout === 'org') {
        return { x: info.x + info.w / 2, y: info.y + info.h + TOGGLE_RADIUS + 1 };
    }
    const a = parentAnchor(info, info.side);
    return { x: a.x + info.side * (TOGGLE_RADIUS + 1), y: a.y };
}

/**
 * 表示中トピック全体の外接矩形を返す。
 * @returns 外接矩形。表示中のトピックがない場合は原点の大きさ 0 の矩形。
 */
function layoutBounds(): Bounds {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const info of layout.values()) {
        minX = Math.min(minX, info.x);
        minY = Math.min(minY, info.y);
        maxX = Math.max(maxX, info.x + info.w);
        maxY = Math.max(maxY, info.y + info.h);
        if (info.node.label) {
            const fontSize = topicLabelFontSize(info);
            measureCtx.font = `600 ${fontSize}px ${FONT_FAMILY}`;
            const labelWidth = measureCtx.measureText(info.node.label).width;
            const centerX = info.x + info.w / 2;
            minX = Math.min(minX, centerX - labelWidth / 2);
            minY = Math.min(minY, info.y - TOPIC_LABEL_GAP - fontSize - 2);
            maxX = Math.max(maxX, centerX + labelWidth / 2);
        }
    }
    if (minX === Infinity) {
        return { x: 0, y: 0, w: 0, h: 0 };
    }
    measureCtx.font = `12px ${FONT_FAMILY}`;
    for (const item of doc?.boundaries || []) {
        const b = boundaryBoundsFor(item.topicIds);
        if (!b) continue;
        minX = Math.min(minX, b.x - 12);
        minY = Math.min(minY, b.y - 30);
        maxX = Math.max(maxX, b.x + b.w + 12, b.x + measureCtx.measureText(item.text).width);
        maxY = Math.max(maxY, b.y + b.h + 12);
    }
    for (const item of doc?.summaries || []) {
        const b = boundsFor(item.topicIds);
        if (!b) continue;
        const bracket = summaryBracketGeometry(b);
        const labelWidth = item.text ? measureCtx.measureText(item.text).width : 0;
        minY = Math.min(minY, bracket.topY);
        maxX = Math.max(maxX, bracket.lineX, bracket.labelX + labelWidth);
        maxY = Math.max(maxY, bracket.bottomY);
    }
    const relationships = doc?.relationships || [];
    const routes = relationshipRoutes(relationships);
    for (const [index, item] of relationships.entries()) {
        const route = routes[index];
        if (!route) continue;
        minX = Math.min(minX, route.bounds.x);
        minY = Math.min(minY, route.bounds.y);
        maxX = Math.max(maxX, route.bounds.x + route.bounds.w);
        maxY = Math.max(maxY, route.bounds.y + route.bounds.h);
    }
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/**
 * 全関連線の経路をまとめて計算し、描画・Fit・書き出し・注釈の編集欄が共有する経路を作る。
 * 経路は表示中のトピック・親子の接続線・囲み枠・要約・ラベルを避けるように選ぶため、それらの位置をまとめて渡す。
 * 1 回の描画で Fit の範囲（layoutBounds）と描画（drawAnnotations）の両方が呼ぶため、同じレイアウトと同じ関連線の配列に対する
 * 結果を relationshipRouteCache に保持して使い回す。文書の変更は必ず render で layout を作り直すため、layout の同一性で無効化できる。
 * @param items - 文書に保存された順の関連線。表示できない端点を持つ線も入力順に残す。
 * @returns 入力順の描画位置。端点が折りたたまれている線は null。
 */
function relationshipRoutes(items: MapRelationship[]): Array<RelationshipRoute | null> {
    if (!items.length) return [];
    const cache = relationshipRouteCache;
    if (cache && cache.layout === layout && cache.items === items && cache.length === items.length) {
        return cache.routes;
    }
    // 選択の変更などでレイアウトを作り直しても、トピックの位置と関連線・注釈の内容が同じなら経路も同じになるため、
    // 入力を表す文字列が前回と一致すれば前回の結果を使う（大きな文書で、操作のたびに経路を計算し直さないため）
    const signature = relationshipRouteSignature(items);
    if (cache && cache.signature === signature) {
        relationshipRouteCache = { ...cache, layout, items, length: items.length };
        return cache.routes;
    }
    const routes = computeRelationshipRoutes(items);
    relationshipRouteCache = { layout, items, length: items.length, signature, routes };
    return routes;
}

/**
 * 関連線の経路の計算結果を左右するすべての入力（レイアウトの種類、表示中のトピックの位置・大きさ・ラベル、関連線、囲み枠、要約）を
 * 1 つの文字列にする。同じ文字列なら computeRelationshipRoutes の結果は同じになる。
 * ラベルの文字幅は文字列とフォントの大きさで決まるため、文字列とトピックの深さ（フォントの大きさを決める）を含める。
 * @param items - 関連線。
 * @returns 入力を表す文字列。
 */
function relationshipRouteSignature(items: MapRelationship[]): string {
    const parts: string[] = [doc?.layout || ''];
    for (const info of layout.values()) {
        parts.push(`${info.node.id}|${info.x}|${info.y}|${info.w}|${info.h}|${info.depth}|${info.node.label || ''}|${info.side}|${info.kids.length}`);
    }
    parts.push(JSON.stringify(items), JSON.stringify(doc?.boundaries || []), JSON.stringify(doc?.summaries || []));
    return parts.join('\n');
}

/**
 * 全関連線の経路を計算する（relationshipRoutes の本体。キャッシュを使わない）。
 * @param items - 文書に保存された順の関連線。
 * @returns 入力順の描画位置。端点が折りたたまれている線は null。
 */
function computeRelationshipRoutes(items: MapRelationship[]): Array<RelationshipRoute | null> {
    const topics: RelationshipTopic[] = [];
    // 親子の接続線が付く点と、組織図の直線の接続線（edgePath と同じ折れ線）。関連線がこれらに重ならないようにする
    const anchors: Point[] = [];
    const segments: Array<[Point, Point]> = [];
    // 親子の接続線の形（edgePath と同じ形。曲線は 12 分割の折れ線で近似する）。関連線の交差の少ない経路を選ぶために使う
    const edges: Point[][] = [];
    for (const info of layout.values()) {
        topics.push({ id: info.node.id, rect: { x: info.x, y: info.y, w: info.w, h: info.h } });
        for (const kid of info.kids) {
            const p = parentAnchor(info, kid.side);
            const c = childAnchor(kid);
            anchors.push(p, c);
            if (doc!.layout === 'org') {
                const midY = p.y + ORG_V_GAP / 2;
                segments.push([p, { x: p.x, y: midY }], [{ x: p.x, y: midY }, { x: c.x, y: midY }], [{ x: c.x, y: midY }, c]);
                edges.push([p, { x: p.x, y: midY }, { x: c.x, y: midY }, c]);
            } else {
                const mx = p.x + (c.x - p.x) / 2;
                const curve: Point[] = [];
                for (let i = 0; i <= 12; i++) {
                    const t = i / 12, u = 1 - t;
                    // 制御点 (mx, p.y) と (mx, c.y) の 3 次ベジェ曲線（edgePath と同じ）
                    curve.push({
                        x: u * u * u * p.x + 3 * u * u * t * mx + 3 * u * t * t * mx + t * t * t * c.x,
                        y: u * u * u * p.y + 3 * u * u * t * p.y + 3 * u * t * t * c.y + t * t * t * c.y
                    });
                }
                edges.push(curve);
            }
        }
    }
    // トピックのラベル（トピックの上に描く文字）の範囲。drawTopicLabel と layoutBounds と同じ位置と大きさで求める
    const obstacles: Bounds[] = [];
    for (const info of layout.values()) {
        if (!info.node.label) continue;
        const fontSize = topicLabelFontSize(info);
        measureCtx.font = `600 ${fontSize}px ${FONT_FAMILY}`;
        const width = measureCtx.measureText(info.node.label).width;
        obstacles.push({ x: info.x + info.w / 2 - width / 2, y: info.y - TOPIC_LABEL_GAP - fontSize - 2, w: width, h: fontSize + 4 });
    }
    // 囲み枠の 4 辺と要約括弧の線は平行に重ねない線として、それぞれのラベルは横切らない矩形として渡す（drawAnnotations と同じ位置）
    measureCtx.font = `12px ${FONT_FAMILY}`;
    for (const item of doc?.boundaries || []) {
        const b = boundaryBoundsFor(item.topicIds);
        if (!b) continue;
        const left = b.x - 12, top = b.y - 12, right = b.x + b.w + 12, bottom = b.y + b.h + 12;
        segments.push([{ x: left, y: top }, { x: right, y: top }], [{ x: right, y: top }, { x: right, y: bottom }],
            [{ x: right, y: bottom }, { x: left, y: bottom }], [{ x: left, y: bottom }, { x: left, y: top }]);
        if (item.text) obstacles.push({ x: b.x, y: b.y - 30, w: measureCtx.measureText(item.text).width, h: 16 });
    }
    for (const item of doc?.summaries || []) {
        const b = boundsFor(item.topicIds);
        if (!b) continue;
        const bracket = summaryBracketGeometry(b);
        const armX = bracket.lineX - 8;
        segments.push([{ x: armX, y: bracket.topY }, { x: bracket.lineX, y: bracket.topY }],
            [{ x: bracket.lineX, y: bracket.topY }, { x: bracket.lineX, y: bracket.bottomY }],
            [{ x: bracket.lineX, y: bracket.bottomY }, { x: armX, y: bracket.bottomY }]);
        if (item.text) {
            obstacles.push({ x: bracket.labelX, y: b.y + b.h / 2 - 8, w: measureCtx.measureText(item.text).width, h: 16 });
        }
    }
    return relationshipRouteGeometries(items.map((item) => {
        const from = layout.get(item.from);
        const to = layout.get(item.to);
        if (!from || !to) return null;
        return {
            from: { id: item.from, rect: { x: from.x, y: from.y, w: from.w, h: from.h } },
            to: { id: item.to, rect: { x: to.x, y: to.y, w: to.w, h: to.h } },
            labelWidth: item.text ? measureCtx.measureText(item.text).width : 0
        };
    }), topics, { segments, anchors, obstacles, edges });
}

// ------------------------------------------------------------------
// 描画
// ------------------------------------------------------------------
/**
 * 親子の接続線の path を作る。組織図は直角の折れ線、それ以外は 3 次ベジェ曲線。
 * @param parent - 親の配置情報。
 * @param child - 子の配置情報。
 * @returns path の d 属性。
 */
function edgePath(parent: NodeLayout, child: NodeLayout): string {
    const side = child.side;
    const p = parentAnchor(parent, side);
    const c = childAnchor(child);
    if (doc!.layout === 'org') {
        const midY = p.y + ORG_V_GAP / 2;
        return 'M' + p.x + ',' + p.y + ' V' + midY + ' H' + c.x + ' V' + c.y;
    }
    const mx = p.x + (c.x - p.x) / 2;
    return 'M' + p.x + ',' + p.y + ' C' + mx + ',' + p.y + ' ' + mx + ',' + c.y + ' ' + c.x + ',' + c.y;
}

/**
 * 表示中のすべての接続線を描画する。
 * @param parentEl - 追加先。
 */
function drawEdges(parentEl: Element): void {
    for (const info of layout.values()) {
        for (const k of info.kids) {
            svg('path', {
                d: edgePath(info, k),
                fill: 'none',
                stroke: k.colors.branch,
                'stroke-width': info.depth === 0 ? 2.5 : 1.5,
                'stroke-linecap': 'round'
            }, parentEl);
        }
    }
}

/**
 * ID で指定した表示中トピックの外接矩形を求める。削除・折りたたみ中の ID は除く。
 * @param ids - 対象 ID。
 * @returns 表示中の対象がなければ null。
 */
function boundsFor(ids: string[]): Bounds | null {
    const nodes = ids.map((id) => layout.get(id)).filter((item): item is NodeLayout => !!item);
    if (!nodes.length) return null;
    const x = Math.min(...nodes.map((item) => item.x));
    const y = Math.min(...nodes.map((item) => item.y));
    const right = Math.max(...nodes.map((item) => item.x + item.w));
    const bottom = Math.max(...nodes.map((item) => item.y + item.h));
    return { x, y, w: right - x, h: bottom - y };
}

/**
 * 囲み枠の各起点・子孫・ラベルを含む外接矩形を返す。折りたたまれた子は layout にないため、展開後に自動で範囲へ入る。
 * @param ids - 囲み枠の起点 ID。
 * @returns 表示中の起点と子孫およびラベルの外接矩形。いずれも表示されていない場合は null。
 */
function boundaryBoundsFor(ids: string[]): Bounds | null {
    const roots = ids.map((id) => index.get(id)?.node).filter((node): node is Topic => !!node);
    const topicIds = collectTopicIdsWithDescendants(roots);
    const nodes = topicIds.map((id) => layout.get(id)).filter((item): item is NodeLayout => !!item);
    const bounds = boundsFor(topicIds);
    if (!bounds || !nodes.length) return null;
    let minX = bounds.x;
    let minY = bounds.y;
    let maxX = bounds.x + bounds.w;
    const previousFont = measureCtx.font;
    try {
        for (const info of nodes) {
            if (!info.node.label) continue;
            const fontSize = topicLabelFontSize(info);
            measureCtx.font = `600 ${fontSize}px ${FONT_FAMILY}`;
            const labelWidth = measureCtx.measureText(info.node.label).width;
            const centerX = info.x + info.w / 2;
            minX = Math.min(minX, centerX - labelWidth / 2);
            minY = Math.min(minY, info.y - TOPIC_LABEL_GAP - fontSize - 2);
            maxX = Math.max(maxX, centerX + labelWidth / 2);
        }
    } finally {
        measureCtx.font = previousFont;
    }
    return { x: minX, y: minY, w: maxX - minX, h: bounds.y + bounds.h - minY };
}

/**
 * 囲み枠（起点の全子孫を含む）、要約、関連線を SVG に描く。操作画面のみクリック編集を有効にする。
 * @param parentEl - 描画先。
 * @param interactive - true なら注釈をフォーカス可能な編集対象にする。
 */
function drawAnnotations(parentEl: Element, interactive = false): void {
    if (!doc) return;
    const color = theme().annotation;
    for (const item of doc.boundaries || []) {
        const b = boundaryBoundsFor(item.topicIds);
        if (!b) continue;
        const topics = item.topicIds.map(topicAccessibleName).join(', ');
        const group = createAnnotationTarget(parentEl, 'boundary', item.id,
            `${M.toolbar.boundary}: ${item.text || topics}`, interactive);
        svg('rect', {
            class: 'boundary', x: b.x - 12, y: b.y - 12, width: b.w + 24, height: b.h + 24,
            rx: 14, fill: 'none', stroke: color, 'stroke-width': 2, 'stroke-dasharray': '7 4',
            'pointer-events': interactive ? 'stroke' : 'none'
        }, group);
        if (item.text) drawAnnotationText(group, item.text, b.x, b.y - 22, color, 'start', interactive);
    }
    for (const item of doc.summaries || []) {
        const b = boundsFor(item.topicIds);
        if (!b) continue;
        const bracket = summaryBracketGeometry(b);
        const topics = item.topicIds.map(topicAccessibleName).join(', ');
        const group = createAnnotationTarget(parentEl, 'summary', item.id,
            `${M.toolbar.summary}: ${item.text} (${topics})`, interactive);
        svg('path', {
            d: bracket.path,
            fill: 'none', stroke: color, 'stroke-width': 2, 'pointer-events': interactive ? 'stroke' : 'none'
        }, group);
        drawAnnotationText(group, item.text, bracket.labelX, b.y + b.h / 2, color, 'start', interactive);
    }
    const relationships = doc.relationships || [];
    const routes = relationshipRoutes(relationships);
    // 関連線は囲み枠・要約と区別できるよう、テーマの関連線専用の色で描く
    const relationshipColor = theme().relationship;
    for (const [index, item] of relationships.entries()) {
        const route = routes[index];
        if (!route) continue;
        const endpoints = `${topicAccessibleName(item.from)} - ${topicAccessibleName(item.to)}`;
        const group = createAnnotationTarget(parentEl, 'relationship', item.id,
            `${M.toolbar.relationship}: ${endpoints}${item.text ? ` (${item.text})` : ''}`, interactive);
        svg('path', {
            d: route.path,
            fill: 'none', stroke: relationshipColor, 'stroke-width': 2, 'stroke-dasharray': '4 3', 'pointer-events': 'none'
        }, group);
        if (interactive) {
            svg('path', {
                d: route.path, fill: 'none', stroke: 'transparent', 'stroke-width': 6,
                'vector-effect': 'non-scaling-stroke',
                'pointer-events': 'stroke'
            }, group);
        }
        if (item.text) drawAnnotationText(group, item.text, route.labelX, route.labelY, relationshipColor, route.labelAnchor, interactive);
    }
}

/** トピック ID から、注釈のアクセシブル名に使う本文または識別可能な ID を返す。 */
function topicAccessibleName(id: string): string {
    return index.get(id)?.node.text.trim() || id;
}

/** 操作画面では注釈の表示要素をキーボードとポインターから編集できる対象にする。 */
function createAnnotationTarget(parentEl: Element, kind: 'boundary' | 'summary' | 'relationship', id: string,
    label: string, interactive: boolean): SVGGElement {
    const attrs: Record<string, string | number> = { class: interactive ? 'annotation-control' : 'annotation-export' };
    if (interactive) {
        Object.assign(attrs, {
            'data-annotation-kind': kind, 'data-annotation-id': id, role: 'button', tabindex: 0,
            'aria-label': label
        });
    }
    return svg('g', attrs, parentEl);
}

/**
 * 注釈の文言を HTML 解釈せず SVG テキストとして置く。
 * @param parentEl - 描画先。
 * @param value - SVG テキストとして表示する文言。
 * @param x - 文字の基準 X 座標。
 * @param y - 文字の基準 Y 座標。
 * @param color - 文字色。
 * @param anchor - x を文字列の左端・中央・右端のどれに合わせるか（SVG の text-anchor）。
 * @param interactive - true ならクリック編集できる文字として描く。
 */
function drawAnnotationText(parentEl: Element, value: string, x: number, y: number, color: string,
    anchor: 'start' | 'middle' | 'end' = 'start', interactive = false): void {
    const text = svg('text', {
        x, y, fill: color, 'font-size': 12, 'font-family': FONT_FAMILY,
        'text-anchor': anchor, 'dominant-baseline': 'central', 'pointer-events': interactive ? 'auto' : 'none',
        'data-annotation-text': interactive ? 'true' : null
    }, parentEl);
    text.textContent = value;
}

/**
 * トピックラベルを本文以上の大きさで、ノード上端から間隔を空けて描く。
 * @param parentEl - トピックの SVG グループ。
 * @param info - ラベルを持つトピックの配置情報。
 * @param interactive - true なら表示中ラベルをクリック編集できるようにする。
 */
function drawTopicLabel(parentEl: Element, info: NodeLayout, interactive = false): void {
    const fontSize = topicLabelFontSize(info);
    const text = svg('text', {
        class: interactive ? 'topic-label annotation-control' : 'topic-label',
        'data-annotation-kind': interactive ? 'label' : null,
        'data-annotation-id': interactive ? info.node.id : null,
        'data-annotation-text': interactive ? 'true' : null,
        role: interactive ? 'button' : null,
        tabindex: interactive ? 0 : null,
        'aria-label': interactive ? `${M.toolbar.label}: ${info.node.label} (${info.node.text})` : null,
        x: info.x + info.w / 2,
        y: info.y - TOPIC_LABEL_GAP - fontSize / 2,
        fill: info.colors.branch,
        stroke: theme().background,
        'stroke-width': 3,
        'stroke-linejoin': 'round',
        'paint-order': 'stroke',
        'font-size': fontSize,
        'font-weight': 600,
        'font-family': FONT_FAMILY,
        'text-anchor': 'middle',
        'dominant-baseline': 'central',
        'pointer-events': interactive ? 'auto' : 'none'
    }, parentEl);
    text.textContent = info.node.label || '';
}

/**
 * メモアイコンを描画する。メモ本文はツールチップ（title）として表示する。
 * @param parentEl - 追加先。
 * @param x - 左端。
 * @param y - 上端。
 * @param s - 大きさ。
 * @param note - メモ本文。
 */
function drawNoteIcon(parentEl: Element, x: number, y: number, s: number, note: string): void {
    const g = svg('g', { class: 'note-icon' }, parentEl);
    svg('title', null, g).textContent = note;
    svg('rect', { x: x + 1, y: y + 0.5, width: s - 2, height: s - 1, rx: 1.5, fill: '#fff8c5', stroke: '#b59f3b', 'stroke-width': 1 }, g);
    for (let i = 0; i < 3; i++) {
        const ly = y + s * (0.3 + i * 0.2);
        svg('line', { x1: x + s * 0.28, y1: ly, x2: x + s * 0.72, y2: ly, stroke: '#b59f3b', 'stroke-width': 1 }, g);
    }
}

/** Link の円形操作領域を最大24 CSS pxに保ち、近接ノードや別Linkと重なる場合は余白に合わせて縮める。 */
function linkHitTargetRadius(info: NodeLayout): number {
    const markerX = info.x + info.w - 11;
    const markerY = info.y + 7;
    let nearestTopicGap = Infinity;
    let nearestLinkGap = Infinity;
    for (const other of layout.values()) {
        if (other.node.id === info.node.id) continue;
        const dx = Math.max(other.x - markerX, 0, markerX - (other.x + other.w));
        const dy = Math.max(other.y - markerY, 0, markerY - (other.y + other.h));
        nearestTopicGap = Math.min(nearestTopicGap, Math.hypot(dx, dy) * view.scale);
        if (other.node.link) {
            const otherX = other.x + other.w - 11;
            const otherY = other.y + 7;
            nearestLinkGap = Math.min(nearestLinkGap,
                Math.hypot(otherX - markerX, otherY - markerY) * view.scale);
        }
    }
    const radiusCss = Math.min(12, nearestTopicGap * 0.9, nearestLinkGap * 0.45);
    return Math.max(2, radiusCss) / view.scale;
}

/**
 * トピックを描画する。
 * @param parentEl - 追加先。
 * @param info - 配置情報。
 * @param exportMode - 書き出し用なら true。折りたたみトグルを描画しない。
 * @returns トピックのグループ要素（data-id 付き）。
 */
function drawNode(parentEl: Element, info: NodeLayout, exportMode: boolean): SVGGElement {
    const node = info.node;
    const c = info.colors;
    const ls = info.ls;
    const g = svg('g', { class: 'node', 'data-id': node.id }, parentEl);
    if (info.shape === 'box') {
        svg('rect', {
            x: info.x,
            y: info.y,
            width: info.w,
            height: info.h,
            rx: ls.radius,
            fill: c.fill,
            stroke: c.stroke,
            'stroke-width': c.stroke === 'none' ? 0 : 1.5
        }, g);
    } else {
        // 当たり判定用の透明な矩形と下線
        svg('rect', { x: info.x, y: info.y, width: info.w, height: info.h, fill: '#000000', 'fill-opacity': 0 }, g);
        svg('line', {
            x1: info.x,
            y1: info.y + info.h,
            x2: info.x + info.w,
            y2: info.y + info.h,
            stroke: c.branch,
            'stroke-width': 1.5,
            'stroke-linecap': 'round'
        }, g);
    }

    let cx = info.x + ls.padX + Math.max(0, (info.w - ls.padX * 2 - info.contentW) / 2);
    const midY = info.imageH ? info.y + ls.padY + info.textRowH / 2 : info.y + info.h / 2;
    const text = svg('text', {
        fill: c.text,
        'font-size': ls.fontSize,
        'font-weight': ls.fontWeight,
        'font-family': FONT_FAMILY
    }, g);
    let ly = midY - info.textH / 2 + info.lineH / 2;
    for (const line of info.lines) {
        const ts = svg('tspan', { x: cx, y: ly, 'dominant-baseline': 'central' }, text);
        ts.textContent = line;
        ly += info.lineH;
    }
    if (node.image && info.imageH) {
        const imageX = info.x + (info.w - info.imageW) / 2;
        const imageY = info.y + ls.padY + info.textRowH + IMAGE_GAP;
        const imageGroup = svg('g', { class: exportMode ? null : 'topic-image' + (imageResize?.node === node ? ' resizing' : '') }, g);
        const imageEl = svg('image', {
            href: node.image.data, x: imageX, y: imageY,
            width: info.imageW, height: info.imageH, 'pointer-events': exportMode ? 'none' : 'all',
            class: exportMode ? null : 'topic-image-preview-target',
            role: exportMode ? null : 'button', tabindex: exportMode ? null : 0,
            'aria-label': exportMode ? null : M.props.previewImage
        }, imageGroup);
        if (!exportMode) {
            imageEl.addEventListener('keydown', (event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                event.stopPropagation();
                if (imageResize || pointer) return;
                if (annotationEditing && !commitAnnotationEdit()) return;
                if (editing) commitEdit();
                select(node.id);
                openImagePreview(node.id);
            });
            drawImageRemoveButton(imageGroup, info, imageX, imageY);
            drawImageResizeHandle(imageGroup, info, imageX, imageY);
        }
    }
    if (node.label) {
        drawTopicLabel(g, info, !exportMode);
    }
    if (node.link) {
        const linkTitle = svg('title', null, g);
        linkTitle.textContent = node.link;
        const linkMarkX = info.x + info.w - 11;
        const linkMarkY = info.y + 11;
        if (!exportMode) {
            // SVG の倍率を打ち消し、隣のトピックや別リンクと干渉しない円形操作領域を置く。
            const hitRadius = linkHitTargetRadius(info);
            svg('circle', {
                class: 'annotation-control link-edit-target',
                'data-annotation-kind': 'link', 'data-annotation-id': node.id,
                role: 'button', tabindex: 0, 'aria-label': `${M.toolbar.link}: ${node.text}`,
                cx: linkMarkX, cy: linkMarkY - 4, r: hitRadius, 'stroke-width': 2 / view.scale,
                fill: 'transparent', stroke: 'transparent', 'pointer-events': 'all'
            }, g);
        }
        const linkMark = svg('text', {
            class: exportMode ? null : 'link-marker',
            'pointer-events': 'none', x: linkMarkX, y: linkMarkY,
            fill: c.text, 'font-size': 10, 'font-family': FONT_FAMILY
        }, g);
        linkMark.textContent = 'L';
    }
    if (node.note) {
        drawNoteIcon(g, cx + info.textW + 4, midY - NOTE_ICON_SIZE / 2, NOTE_ICON_SIZE, node.note);
    }

    if (!exportMode && info.depth > 0 && node.children.length) {
        const p = togglePosition(info);
        const tg = svg('g', { class: 'toggle' + (node.collapsed ? '' : ' expand'), 'data-toggle': node.id }, g);
        if (node.collapsed) {
            const label = collapsedBadgeLabel(node);
            const rw = toggleWidth(node);
            const tx = doc!.layout === 'org' ? p.x - rw / 2 : (info.side > 0 ? p.x - TOGGLE_RADIUS : p.x + TOGGLE_RADIUS - rw);
            svg('rect', { x: tx, y: p.y - TOGGLE_RADIUS, width: rw, height: TOGGLE_RADIUS * 2, rx: TOGGLE_RADIUS, fill: theme().background, stroke: c.branch, 'stroke-width': 1.2 }, tg);
            const tt = svg('text', {
                x: tx + rw / 2,
                y: p.y,
                fill: c.branch,
                'font-size': 9,
                'font-weight': 700,
                'font-family': FONT_FAMILY,
                'text-anchor': 'middle',
                'dominant-baseline': 'central'
            }, tg);
            tt.textContent = label;
        } else {
            svg('circle', { cx: p.x, cy: p.y, r: TOGGLE_RADIUS, fill: theme().background, stroke: c.branch, 'stroke-width': 1.2 }, tg);
            svg('line', { x1: p.x - 3.5, y1: p.y, x2: p.x + 3.5, y2: p.y, stroke: c.branch, 'stroke-width': 1.4 }, tg);
        }
    }
    return g;
}

/**
 * 画像の保存データをモーダルで表示する。トピック寸法・ズーム倍率・文書は変更しない。
 * @param id - 画像を持つトピック ID。
 */
function openImagePreview(id: string): void {
    const node = index.get(id)?.node;
    if (!node?.image || imagePreview.open) return;
    closePopovers();
    imagePreviewContent.src = node.image.data;
    imagePreviewContent.style.setProperty('--image-preview-ratio', String(node.image.width / node.image.height));
    imagePreviewContent.alt = node.text || M.props.previewImage;
    imagePreview.showModal();
    imagePreviewClose.focus();
}

imagePreviewClose.addEventListener('click', () => imagePreview.close());
imagePreview.addEventListener('click', (event) => {
    if (event.target === imagePreview) imagePreview.close();
});
imagePreview.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        imagePreview.close();
    }
});
// ネイティブ dialog の閉鎖時に後処理し、キャンバスに操作を戻す。
imagePreview.addEventListener('close', () => {
    if (imagePreview.open) return;
    imagePreviewContent.removeAttribute('src');
    imagePreviewContent.alt = '';
    canvasEl.focus();
});

/**
 * 画像にホバーしたときだけ現れる削除ボタンを画像の右上に置く。
 * ボタン自体への移動でも表示を保ち、キーボードでフォーカスした場合にも操作できる。
 * @param parent - 画像と削除ボタンを含むグループ。
 * @param info - 画像を持つトピックの配置情報。
 * @param imageX - 画像の左端。
 * @param imageY - 画像の上端。
 */
function drawImageRemoveButton(parent: SVGGElement, info: NodeLayout, imageX: number, imageY: number): void {
    const radius = 9;
    const x = imageX + info.imageW - Math.min(radius, info.imageW / 2);
    const y = imageY + Math.min(radius, info.imageH / 2);
    const button = svg('g', {
        class: 'topic-image-remove', role: 'button', tabindex: 0,
        'aria-label': M.props.removeImage
    }, parent);
    svg('title', null, button).textContent = M.props.removeImage;
    svg('circle', { cx: x, cy: y, r: radius, class: 'topic-image-remove-bg' }, button);
    svg('path', {
        d: `M ${x - 3.5} ${y - 3.5} L ${x + 3.5} ${y + 3.5} M ${x + 3.5} ${y - 3.5} L ${x - 3.5} ${y + 3.5}`,
        class: 'topic-image-remove-mark', fill: 'none', 'pointer-events': 'none'
    }, button);
    // 画像の削除操作をトピック選択・ドラッグ・ダブルクリック編集へ伝えない。
    button.addEventListener('pointerdown', (event) => {
        if (event.button === 0) {
            event.preventDefault();
            event.stopPropagation();
        }
    });
    const remove = (): void => {
        if (annotationEditing && !commitAnnotationEdit()) return;
        if (editing) commitEdit();
        removeTopicImage(info.node.id);
        canvasEl.focus();
    };
    button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        remove();
    });
    button.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            event.stopPropagation();
            remove();
        }
    });
}

/**
 * 画像の右下にリサイズハンドルを置く。削除ボタンと同じホバー範囲で表示する。
 * @param parent - 画像のグループ。
 * @param info - 画像を持つトピックの配置情報。
 * @param imageX - 画像の左端。
 * @param imageY - 画像の上端。
 */
function drawImageResizeHandle(parent: SVGGElement, info: NodeLayout, imageX: number, imageY: number): void {
    const x = imageX + info.imageW;
    const y = imageY + info.imageH;
    const handle = svg('g', {
        class: 'topic-image-resize', role: 'button', tabindex: 0,
        'aria-label': M.props.resizeImage
    }, parent);
    svg('title', null, handle).textContent = M.props.resizeImage;
    svg('rect', { x: x - 8, y: y - 8, width: 12, height: 12, rx: 2, class: 'topic-image-resize-bg' }, handle);
    svg('path', {
        d: `M ${x - 5} ${y + 1} L ${x + 1} ${y - 5} M ${x - 1} ${y + 1} L ${x + 1} ${y - 1}`,
        class: 'topic-image-resize-mark', fill: 'none', 'pointer-events': 'none'
    }, handle);
    handle.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        if (pointer || imageResize || !info.node.image) return;
        if (annotationEditing && !commitAnnotationEdit()) return;
        if (editing) commitEdit();
        flushProps();
        flushNote();
        const current = layout.get(info.node.id);
        if (!current || !current.node.image) return;
        if (relationshipSourceId) setRelationshipSource(null);
        select(current.node.id);
        canvasEl.focus();
        lastNodeDown = { id: null, time: 0, x: 0, y: 0 };
        imageResize = {
            node: current.node, image: current.node.image, pointerId: event.pointerId,
            startX: event.clientX, startY: event.clientY, width: current.imageW, height: current.imageH,
            scale: view.scale, tx: view.tx, ty: view.ty,
            anchorX: current.x + (current.w - current.imageW) / 2,
            anchorY: current.y + current.ls.padY + current.textRowH + IMAGE_GAP
        };
        svgEl.setPointerCapture(event.pointerId);
        canvasEl.classList.add('resizing-image');
        updateSelectionVisual();
    });
    handle.addEventListener('keydown', (event) => {
        if (!['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        const current = layout.get(info.node.id);
        if (!current?.node.image) return;
        const sign = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
        const step = event.shiftKey ? 32 : 8;
        const longest = Math.max(current.imageW, current.imageH);
        const size = resizedTopicImageSize(current.imageW, current.imageH,
            sign * step * current.imageW / longest, sign * step * current.imageH / longest);
        current.node.image.displaySize = size;
        commit();
        nodesLayer.querySelector<SVGGElement>('.node[data-id="' + CSS.escape(info.node.id) + '"] .topic-image-resize')?.focus();
    });
}

/**
 * ドラッグ中の表示寸法で再配置し、画像左上が画面上で動かないようにパン位置を補正する。
 * @param event - キャプチャ中のポインターイベント。
 */
function updateImageResize(event: PointerEvent): void {
    const state = imageResize;
    if (!state || state.pointerId !== event.pointerId) return;
    const dx = (event.clientX - state.startX) / state.scale;
    const dy = (event.clientY - state.startY) / state.scale;
    if (state.size === undefined && Math.hypot(event.clientX - state.startX, event.clientY - state.startY) < 3) return;
    const size = resizedTopicImageSize(state.width, state.height, dx, dy);
    if (state.size === size) return;
    state.size = size;
    render();
    const info = layout.get(state.node.id);
    if (!info) return;
    view.tx = state.tx + (state.anchorX - (info.x + (info.w - info.imageW) / 2)) * state.scale;
    view.ty = state.ty + (state.anchorY - (info.y + info.ls.padY + info.textRowH + IMAGE_GAP)) * state.scale;
    applyTransform();
}

/**
 * リサイズを確定するか取り消す。確定時だけ表示寸法を保存し、Undo の単位をドラッグ一回にする。
 * @param cancelled - Esc・ポインターキャンセルなどで取り消す場合は true。
 */
function finishImageResize(cancelled: boolean): void {
    const state = imageResize;
    if (!state) return;
    imageResize = null;
    canvasEl.classList.remove('resizing-image');
    if (svgEl.hasPointerCapture(state.pointerId)) svgEl.releasePointerCapture(state.pointerId);
    const target = index.get(state.node.id)?.node;
    if (!cancelled && target === state.node && target.image === state.image && state.size !== undefined) {
        state.image.displaySize = state.size;
        commit();
    } else {
        view.tx = state.tx;
        view.ty = state.ty;
        render();
    }
}

/**
 * 折りたたみバッジに表示する子孫数のラベルを返す。
 * @param node - 折りたたまれたトピック。
 * @returns 子孫数。100 以上は「99+」。
 */
function collapsedBadgeLabel(node: Topic): string {
    const n = countDescendants(node);
    return n > 99 ? '99+' : String(n);
}

/**
 * 折りたたみトグルの展開方向の幅を返す。トピック追加ボタンをトグルと重ならない位置に置くために使う。
 * @param node - 子を持つトピック。
 * @returns 展開中は円の直径、折りたたみ中はバッジの幅（px）。
 */
function toggleWidth(node: Topic): number {
    if (!node.collapsed) {
        return TOGGLE_RADIUS * 2;
    }
    return Math.max(TOGGLE_RADIUS * 2, collapsedBadgeLabel(node).length * 6 + 6);
}

/**
 * 文書全体を再描画し、選択・ツールバー・メモ・編集欄を追従させる。
 * 選択中のトピックが折りたたみで非表示になった場合は、表示中の祖先を選択する。
 * 追加選択のうち削除・非表示になったものは選択から外す。
 */
function render(): void {
    buildIndex();
    layout = computeLayout();
    if (selectedId && !layout.has(selectedId)) {
        // 折りたたまれた等で非表示になった場合は表示中の祖先を選択
        let cur = index.get(selectedId);
        while (cur && !layout.has(cur.node.id)) {
            cur = cur.parent ? index.get(cur.parent.id) : undefined;
        }
        selectedId = cur ? cur.node.id : null;
    }
    for (const id of [...extraSelected]) {
        if (!layout.has(id) || id === selectedId) {
            extraSelected.delete(id);
        }
    }
    if (!selectedId && extraSelected.size) {
        // 主選択だけが消えた場合は、残った追加選択の 1 つを主選択にする
        selectedId = extraSelected.values().next().value!;
        extraSelected.delete(selectedId);
    }
    canvasEl.style.background = theme().background;
    edgesLayer.textContent = '';
    nodesLayer.textContent = '';
    drawEdges(edgesLayer);
    drawAnnotations(edgesLayer, true);
    for (const info of layout.values()) {
        drawNode(nodesLayer, info, false);
    }
    if (relationshipSourceId && layout.has(relationshipSourceId)) {
        nodesLayer.querySelector('.node[data-id="' + CSS.escape(relationshipSourceId) + '"]')?.classList.add('relationship-source');
    } else if (relationshipSourceId) {
        // 始点が削除または折りたたみで見えなくなったら、到達不能な作成モードを解除する。
        setRelationshipSource(null);
    }
    if (firstRender) {
        firstRender = false;
        fitView(true);
    }
    applyTransform();
    updateSelectionVisual();
    updateToolbar();
    updateNotePanel();
    if (annotationEditing) positionAnnotationEditor();
    if (editing) {
        if (!layout.has(editing.id)) {
            cancelEdit();
        } else {
            positionEditor();
        }
    }
}

/**
 * 選択中のトピック ID を、主選択を先頭にして返す。表示中のものだけを含む。
 * @returns 選択中のトピック ID。未選択なら空配列。
 */
function selectedIds(): string[] {
    const ids = selectedId && layout.has(selectedId) ? [selectedId] : [];
    for (const id of extraSelected) {
        if (layout.has(id) && id !== selectedId) {
            ids.push(id);
        }
    }
    return ids;
}

/**
 * 選択中トピックの強調表示と選択枠を更新し、単一選択ならトピック追加ボタンを表示する。
 */
function updateSelectionVisual(): void {
    overlayLayer.textContent = '';
    marqueeRect = null;
    relationshipPreviewLine = null;
    clearRelationshipHover();
    for (const el of nodesLayer.querySelectorAll('.node.selected')) {
        el.classList.remove('selected');
    }
    const ids = selectedIds();
    for (const id of ids) {
        const info = layout.get(id)!;
        const el = nodesLayer.querySelector('.node[data-id="' + CSS.escape(id) + '"]');
        if (el) {
            el.classList.add('selected');
        }
        svg('rect', {
            x: info.x - SELECTION_PAD,
            y: info.y - SELECTION_PAD,
            width: info.w + SELECTION_PAD * 2,
            height: info.h + SELECTION_PAD * 2,
            rx: info.ls.radius + 3,
            fill: 'none',
            stroke: theme().selection,
            'stroke-width': 2,
            'pointer-events': 'none'
        }, overlayLayer);
    }
    if (ids.length === 1) {
        drawAddButtons(layout.get(ids[0])!);
    }
    positionContextBar();
    if (relationshipSourceId && selectedId && selectedId !== relationshipSourceId) {
        const target = layout.get(selectedId);
        if (target) {
            const rect = canvasEl.getBoundingClientRect();
            updateRelationshipPreview(
                rect.left + view.tx + (target.x + target.w / 2) * view.scale,
                rect.top + view.ty + (target.y + target.h / 2) * view.scale,
                selectedId
            );
        }
    }
}

/**
 * トピック追加ボタンを表示すべきかを判定する。
 * XMind と同じく、単一選択中で、編集中・ドラッグ中・Esc で隠した後でない場合に表示する。
 * @returns 表示する場合は true。
 */
function addButtonsVisible(): boolean {
    return !editing && !imageResize && !addButtonsHidden && !(pointer && pointer.mode === 'node' && pointer.dragging);
}

/**
 * 選択中のトピックにトピック追加ボタン（XMind の Add Topic Button）を描画する。
 * 子トピック用は展開方向の横（組織図では下）、兄弟トピック用はトピックの下の縁（組織図では右の縁）の上に置く。
 * 兄弟用を縁の上に置くのは、すぐ下（右）の兄弟トピックに重なってクリックを奪わないようにするため（XMind も縁に重ねて表示する）。
 * 中心トピックとフリートピックの最上位には兄弟がないため子トピック用だけを置く。折りたたみトグルがある場合はその外側に置く。
 * ボタンは overlay レイヤーに置くため、画像の書き出しには含まれない。
 * @param info - 選択中トピックの配置情報。
 */
function drawAddButtons(info: NodeLayout): void {
    if (!addButtonsVisible()) {
        return;
    }
    const d = doc!;
    // 初期の全体表示やズームで SVG 全体が縮んでも、操作点は画面上で同じ大きさを保つ。
    const buttonRadius = ADD_BUTTON_RADIUS / view.scale;
    const buttonGap = ADD_BUTTON_GAP / view.scale;
    const hasToggle = info.depth > 0 && info.node.children.length > 0;
    const toggleExtent = hasToggle ? 1 + toggleWidth(info.node) : 0;
    let child: Point;
    let sibling: Point | null = null;
    if (d.layout === 'org') {
        child = {
            x: info.x + info.w / 2,
            y: info.y + info.h + toggleExtent + buttonGap + buttonRadius
        };
        if (info.parentInfo) {
            sibling = { x: info.x + info.w, y: info.y + info.h / 2 };
        }
    } else {
        // 中心トピックは右側（ロジック図の展開方向、マインドマップで先に埋まる側）へ追加する
        const side = info.depth === 0 ? 1 : info.side;
        const edgeX = side > 0 ? info.x + info.w : info.x;
        const y = info.shape === 'underline' ? info.y + info.h : info.y + info.h / 2;
        child = { x: edgeX + side * (toggleExtent + buttonGap + buttonRadius), y };
        if (info.parentInfo) {
            sibling = { x: info.x + info.w / 2, y: info.y + info.h };
        }
    }
    drawAddButton(child, 'child', M.addButton.child, buttonRadius);
    if (sibling) {
        drawAddButton(sibling, 'sibling', M.addButton.sibling, buttonRadius);
    }
}

/**
 * トピック追加ボタンを 1 つ描画する。クリックは svg の pointerdown で data-add を見て処理する。
 * @param p - ボタンの中心。
 * @param kind - child は子トピック、sibling は兄弟トピックを追加する。
 * @param label - ツールチップ。
 * @param radius - 現在の表示倍率を打ち消す文書座標上の半径。
 */
function drawAddButton(p: Point, kind: 'child' | 'sibling', label: string, radius: number): void {
    const color = theme().selection;
    const g = svg('g', { class: 'add-topic', 'data-add': kind }, overlayLayer);
    svg('title', null, g).textContent = label;
    svg('circle', { cx: p.x, cy: p.y, r: radius, fill: color, stroke: theme().background, 'stroke-width': 1.5 / view.scale }, g);
    const a = radius * 0.5;
    svg('path', {
        d: 'M' + (p.x - a) + ',' + p.y + ' H' + (p.x + a) + ' M' + p.x + ',' + (p.y - a) + ' V' + (p.y + a),
        stroke: contrastText(color),
        'stroke-width': 1.8 / view.scale,
        'stroke-linecap': 'round'
    }, g);
}

// ------------------------------------------------------------------
// 表示位置 (パン/ズーム)
// ------------------------------------------------------------------
/**
 * 表示位置を SVG へ適用し、拡大率の表示を更新して状態を保存する。
 */
function applyTransform(): void {
    viewportEl.setAttribute('transform', 'translate(' + view.tx + ',' + view.ty + ') scale(' + view.scale + ')');
    zoomLabel.textContent = Math.round(view.scale * 100) + '%';
    saveState();
    if (editing) {
        positionEditor();
    }
    if (annotationEditing) {
        positionAnnotationEditor();
    }
    positionContextBar();
}

/** 書式バーとトピックの間隔（px）。上の「+」ボタンや選択枠と重ならない距離にする。 */
const CONTEXT_BAR_GAP = 10;

/**
 * 選択トピックの書式バーを表示・配置する。1 つ以上選択していて、編集中・ドラッグ中・Esc 後でないときに表示する。
 * 複数選択中は最後に選択したトピック（主選択）の近くに置き、塗り色・文字色は選択中のすべてに適用される（setStyle と同じ）。
 * 置き場所はトピックの上（中央そろえ）、下（「+」ボタンの下）、右の順に試し、ほかのトピックと重ならない最初の位置を選ぶ。
 * 隣のトピックを覆うと、そのトピックが見えずクリックも書式バーに奪われるため。キャンバスの端に押し込まれた候補が
 * 選択トピック自身を覆う場合は、その候補を最後の手段として扱う。どの候補も重なる場合は、重なりの最も少ない位置にする。
 * 候補はキャンバス内に収め、塗り色の見本にはトピックの現在の塗り色（下線形状ではキャンバスの背景色）を表示する。
 */
function positionContextBar(): void {
    const bar = $('context-bar');
    const ids = doc ? selectedIds() : [];
    const info = ids.length ? layout.get(ids[0]) : undefined;
    if (!info || !addButtonsVisible()) {
        bar.hidden = true;
        return;
    }
    $('context-swatch').style.background = info.colors.fill === 'none' ? theme().background : info.colors.fill;
    bar.hidden = false;
    const c = canvasSize();
    const s = view.scale;
    const bw = bar.offsetWidth;
    const bh = bar.offsetHeight;
    // トピックの画面上の矩形（キャンバス内の座標）
    const nx = view.tx + info.x * s;
    const ny = view.ty + info.y * s;
    const nw = info.w * s;
    const nh = info.h * s;
    const buttonSpace = ADD_BUTTON_RADIUS * 2;
    const candidates: Point[] = [
        { x: nx + nw / 2 - bw / 2, y: ny - bh - CONTEXT_BAR_GAP },
        { x: nx + nw / 2 - bw / 2, y: ny + nh + CONTEXT_BAR_GAP + buttonSpace },
        { x: nx + nw + CONTEXT_BAR_GAP + buttonSpace * 2, y: ny + nh / 2 - bh / 2 }
    ].map((p) => ({
        x: Math.max(4, Math.min(p.x, c.w - bw - 4)),
        y: Math.max(4, Math.min(p.y, c.h - bh - 4))
    }));
    /**
     * 書式バーをその位置に置いたときの重なりの大きさを数える。
     * @param p - 書式バーの左上（キャンバス内の座標）。
     * @returns 重なるほかのトピックの数。選択トピック自身を覆う場合は 1000 を加える。
     */
    const overlaps = (p: Point): number => {
        // 選択トピック自身を覆う候補（キャンバスの端に押し込まれた場合）は、ほかのトピックを覆うより優先度を大きく下げる。
        // 判定は選択枠の余白（2px）だけ広げた範囲で行う。下と右の候補は「+」ボタンの分だけ離して置くため、ボタンは覆わない
        const sx = nx - 2;
        const sy = ny - 2;
        const sw = nw + 4;
        const sh = nh + 4;
        let n = sx < p.x + bw && sx + sw > p.x && sy < p.y + bh && sy + sh > p.y ? 1000 : 0;
        for (const other of layout.values()) {
            if (other === info) {
                continue;
            }
            const ox = view.tx + other.x * s;
            const oy = view.ty + other.y * s;
            if (ox < p.x + bw && ox + other.w * s > p.x && oy < p.y + bh && oy + other.h * s > p.y) {
                n++;
            }
        }
        return n;
    };
    let best = candidates[0];
    let bestCount = Infinity;
    for (const p of candidates) {
        const n = overlaps(p);
        if (n < bestCount) {
            best = p;
            bestCount = n;
        }
        if (n === 0) {
            break;
        }
    }
    bar.style.left = best.x + 'px';
    bar.style.top = best.y + 'px';
}

/**
 * キャンバスの大きさと画面上の位置を返す。大きさが 0 の場合（非表示中）は 800x600 とみなす。
 * @returns 大きさと位置。
 */
function canvasSize(): { w: number; h: number; left: number; top: number } {
    const r = canvasEl.getBoundingClientRect();
    return { w: r.width || 800, h: r.height || 600, left: r.left, top: r.top };
}

/**
 * 全体が収まるように拡大率と位置を合わせる。
 * @param onlyShrink - true なら 100% を超えて拡大しない。false なら最大 150%。
 */
function fitView(onlyShrink: boolean): void {
    const b = layoutBounds();
    const c = canvasSize();
    const pad = 60;
    let s = Math.min((c.w - pad * 2) / Math.max(b.w, 1), (c.h - pad * 2) / Math.max(b.h, 1));
    s = clamp(s, MIN_SCALE, onlyShrink ? 1 : MAX_SCALE);
    if (!onlyShrink) {
        s = Math.min(s, 1.5);
    }
    view.scale = s;
    view.tx = c.w / 2 - (b.x + b.w / 2) * s;
    view.ty = c.h / 2 - (b.y + b.h / 2) * s;
    applyTransform();
    updateSelectionVisual();
}

/**
 * 画面上の点を固定して拡大縮小する。
 * @param factor - 拡大率の倍率。
 * @param sx - キャンバス内の X 座標。
 * @param sy - キャンバス内の Y 座標。
 */
function zoomAt(factor: number, sx: number, sy: number): void {
    const s = clamp(view.scale * factor, MIN_SCALE, MAX_SCALE);
    const wx = (sx - view.tx) / view.scale;
    const wy = (sy - view.ty) / view.scale;
    view.scale = s;
    view.tx = sx - wx * s;
    view.ty = sy - wy * s;
    applyTransform();
    updateSelectionVisual();
}

/**
 * キャンバス中央を固定して拡大縮小する。
 * @param factor - 拡大率の倍率。
 */
function zoomCenter(factor: number): void {
    const c = canvasSize();
    zoomAt(factor, c.w / 2, c.h / 2);
}

/** 画面中央を保ち、実際の倍率を 5 ポイント変える。全体表示後の端数を保ち、拡大と縮小の往復で元に戻る。 */
function stepZoom(direction: 1 | -1): void {
    zoomCenter(clamp(view.scale + direction * 0.05, MIN_SCALE, MAX_SCALE) / view.scale);
}

/**
 * 画面座標をマインドマップの座標へ変換する。
 * @param clientX - 画面の X 座標。
 * @param clientY - 画面の Y 座標。
 * @returns マインドマップの座標。
 */
function toWorld(clientX: number, clientY: number): Point {
    const c = canvasSize();
    return {
        x: (clientX - c.left - view.tx) / view.scale,
        y: (clientY - c.top - view.ty) / view.scale
    };
}

/**
 * トピックが画面端から 30px 以内に入るよう表示位置を最小限動かす。
 * @param id - トピック ID。非表示なら何もしない。
 */
function ensureVisible(id: string): void {
    const info = layout.get(id);
    if (!info) {
        return;
    }
    const c = canvasSize();
    const m = 30;
    const left = view.tx + info.x * view.scale;
    const top = view.ty + info.y * view.scale;
    const right = left + info.w * view.scale;
    const bottom = top + info.h * view.scale;
    let dx = 0;
    let dy = 0;
    if (left < m) {
        dx = m - left;
    } else if (right > c.w - m) {
        dx = c.w - m - right;
    }
    if (top < m) {
        dy = m - top;
    } else if (bottom > c.h - m) {
        dy = c.h - m - bottom;
    }
    if (dx || dy) {
        view.tx += dx;
        view.ty += dy;
        applyTransform();
    }
}

// ------------------------------------------------------------------
// 選択と操作
// ------------------------------------------------------------------
/**
 * トピックを選択する。存在しない ID や null は選択解除として扱う。
 * @param id - トピック ID。
 * @param scroll - true なら選択したトピックが見えるよう表示位置を動かす。
 */
function select(id: string | null, scroll?: boolean): void {
    selectedId = id && index.has(id) ? id : null;
    extraSelected = new Set();
    addButtonsHidden = false;
    updateSelectionVisual();
    updateToolbar();
    updateNotePanel();
    if (scroll && selectedId) {
        ensureVisible(selectedId);
    }
}

/**
 * Ctrl / Shift+クリックで選択に追加し、選択済みなら外す（XMind の複数選択）。
 * 追加したトピックを主選択にする。主選択を外した場合は残りの 1 つを主選択にする。
 * @param id - トピック ID。
 */
function toggleSelection(id: string): void {
    if (!index.has(id)) {
        return;
    }
    const ids = new Set(selectedIds());
    if (ids.has(id)) {
        ids.delete(id);
        if (selectedId === id) {
            selectedId = ids.size ? ids.values().next().value! : null;
        }
    } else {
        if (selectedId) {
            ids.add(selectedId);
        }
        selectedId = id;
    }
    ids.delete(selectedId || '');
    extraSelected = ids;
    addButtonsHidden = false;
    updateSelectionVisual();
    updateToolbar();
    updateNotePanel();
}

/**
 * 複数のトピックをまとめて選択する（Ctrl+A など）。先頭を主選択にする。
 * @param ids - 選択するトピック ID。空なら何もしない。
 */
function selectMany(ids: string[]): void {
    if (!ids.length) {
        return;
    }
    selectedId = ids[0];
    extraSelected = new Set(ids.slice(1));
    addButtonsHidden = false;
    updateSelectionVisual();
    updateToolbar();
    updateNotePanel();
}

/**
 * 選択中トピックの木構造上の位置を返す。
 * @returns 主選択の位置。未選択なら null。
 */
function selected(): IndexEntry | null {
    return selectedId ? index.get(selectedId) || null : null;
}

/**
 * 選択中のすべてのトピックの木構造上の位置を返す。
 * @returns 主選択を先頭にした位置の一覧。
 */
function selectedEntries(): IndexEntry[] {
    return selectedIds().map((id) => index.get(id)!).filter((e) => !!e);
}

/**
 * 選択中のトピックのうち、ほかの選択中トピックの子孫でないものを返す。
 * 親と子を同時に削除・移動したときに同じトピックを二重に処理しないために使う。
 * 中心トピックは削除できないため祖先として扱わない（Ctrl+A の後の Delete で中心以外をすべて削除できるようにする）。
 * @returns 位置の一覧。
 */
function selectedTopmostEntries(): IndexEntry[] {
    const entries = selectedEntries();
    return entries.filter((e) => !entries.some((o) => o !== e && !isCentral(o) && isDescendantOrSelf(o.node.id, e.node.id)));
}

/**
 * 選択をトピック 1 つだけにする。追加・削除・移動などで選択先を決めた後に使う。
 * XMind と同じく他の追加選択を外し、Esc で隠したトピック追加ボタンを再表示する。描画は呼び出し側の commit で行う。
 * @param id - 選択するトピック ID。
 */
function setSingleSelection(id: string): void {
    selectedId = id;
    extraSelected = new Set();
    addButtonsHidden = false;
}

/**
 * 注釈入力欄を既存の表示位置に重ね、クリック位置へカーソルを置く。
 * @param title - 入力欄のアクセシブル名。
 * @param initial - 編集開始時の文言。
 * @param anchor - マップ上の入力位置と既存 SVG テキスト。
 * @param save - Enter またはフォーカス移動時の保存処理。拒否する場合は false を返す。
 * @param remove - 既存項目を削除する処理。削除できない場合は省略する。
 * @param clickX - ポインター操作ならクリックした画面 X 座標。
 */
function editAnnotation(title: string, initial: string, anchor: AnnotationEditorAnchor,
    save: (text: string) => boolean, remove?: () => void, clickX?: number): void {
    if (annotationEditing && !commitAnnotationEdit()) return;
    if (editing) commitEdit();
    annotationEditing = {
        anchor: anchor.point,
        align: anchor.align,
        textTarget: anchor.textTarget,
        clickX: typeof clickX === 'number' ? clickX : null,
        save,
        remove: remove || null
    };
    annotationEditorEl.value = initial;
    annotationEditorEl.setAttribute('aria-label', title);
    annotationEditorEl.hidden = false;
    annotationRemoveEl.hidden = !remove;
    annotationRemoveEl.setAttribute('aria-label', M.dialog.remove);
    positionAnnotationEditor();
    annotationEditorEl.focus();
    const textTarget = anchor.textTarget;
    const caret = textTarget && typeof clickX === 'number'
        ? annotationCaretOffset(initial, textTarget, clickX)
        : initial.length;
    annotationEditorEl.setSelectionRange(caret, caret);
}

/** SVG テキストの表示幅とクリック位置から UTF-16 の入力カーソル位置を求める。 */
function annotationCaretOffset(value: string, target: SVGTextElement, clientX: number): number {
    const rect = target.getBoundingClientRect();
    const style = window.getComputedStyle(target);
    const fontSize = Number.parseFloat(style.fontSize) || 12;
    measureCtx.font = `${style.fontWeight || '400'} ${fontSize * view.scale}px ${style.fontFamily || FONT_FAMILY}`;
    const x = clamp(clientX - rect.left, 0, rect.width);
    let prefix = '';
    let offset = 0;
    let previousWidth = 0;
    for (const character of Array.from(value)) {
        const next = prefix + character;
        const nextWidth = measureCtx.measureText(next).width;
        if (x < (previousWidth + nextWidth) / 2) return offset;
        prefix = next;
        offset += character.length;
        previousWidth = nextWidth;
    }
    return value.length;
}

/** 注釈欄と削除ボタンを表示位置に置く。SVG が再描画された場合は保存済みマップ座標を使う。 */
function positionAnnotationEditor(): void {
    if (!annotationEditing) return;
    const state = annotationEditing;
    const c = canvasSize();
    const zoom = view.scale;
    const target = state.textTarget?.isConnected ? state.textTarget : null;
    const rect = target?.getBoundingClientRect();
    const style = target ? window.getComputedStyle(target) : null;
    const fontSize = (Number.parseFloat(style?.fontSize || '') || 12) * zoom;
    const fontWeight = style?.fontWeight || '400';
    const fontFamily = style?.fontFamily || FONT_FAMILY;
    annotationEditorEl.style.font = `${fontWeight} ${fontSize}px ${fontFamily}`;

    let left: number;
    let top: number;
    let width: number;
    let height: number;
    if (rect && rect.width > 0 && rect.height > 0) {
        measureCtx.font = `${fontWeight} ${fontSize}px ${fontFamily}`;
        const textWidth = measureCtx.measureText(annotationEditorEl.value).width;
        width = Math.max(rect.width + 8, Math.min(360, textWidth + 18));
        left = state.align === 'middle'
            ? rect.left - c.left + rect.width / 2 - width / 2
            : rect.left - c.left - 4;
        top = rect.top - c.top - 3;
        height = Math.max(22, rect.height + 6);
        annotationEditorEl.style.textAlign = state.align === 'middle' ? 'center' : 'left';
    } else {
        measureCtx.font = `${fontWeight} ${fontSize}px ${fontFamily}`;
        const textWidth = measureCtx.measureText(annotationEditorEl.value).width;
        width = Math.max(100, Math.min(360, textWidth + 22));
        height = Math.max(22, fontSize + 8);
        left = view.tx + state.anchor.x * zoom - (state.align === 'middle' ? width / 2 : 0);
        top = view.ty + state.anchor.y * zoom - height / 2;
        annotationEditorEl.style.textAlign = state.align === 'middle' ? 'center' : 'left';
    }
    width = Math.min(width, Math.max(48, c.w - 8));
    left = clamp(left, 4, Math.max(4, c.w - width - 4));
    top = clamp(top, 4, Math.max(4, c.h - height - 4));
    annotationEditorEl.style.left = `${left}px`;
    annotationEditorEl.style.top = `${top}px`;
    annotationEditorEl.style.width = `${width}px`;
    annotationEditorEl.style.height = `${height}px`;

    if (!annotationRemoveEl.hidden) {
        const removeWidth = annotationRemoveEl.offsetWidth || 52;
        let removeLeft = left + width + 4;
        if (removeLeft + removeWidth > c.w - 4) removeLeft = Math.max(4, left - removeWidth - 4);
        annotationRemoveEl.style.left = `${removeLeft}px`;
        annotationRemoveEl.style.top = `${top}px`;
    }
}

/** 入力内容を保存する。引数が true の場合だけキャンバスへ戻し、検証失敗時は入力欄を維持する。
 * @param restoreCanvasFocus - true なら呼び出し元からキャンバスへフォーカスを戻し、false なら現在の移動先を保つ。
 */
function commitAnnotationEdit(restoreCanvasFocus = true): boolean {
    const state = annotationEditing;
    if (!state) return true;
    if (!state.save(annotationEditorEl.value.trim())) {
        annotationEditorEl.focus();
        return false;
    }
    annotationEditing = null;
    annotationEditorEl.hidden = true;
    annotationRemoveEl.hidden = true;
    if (restoreCanvasFocus) canvasEl.focus();
    return true;
}

/** 入力中の変更を破棄して、キャンバスへ戻る。 */
function cancelAnnotationEdit(): void {
    if (!annotationEditing) return;
    annotationEditing = null;
    annotationEditorEl.hidden = true;
    annotationRemoveEl.hidden = true;
    canvasEl.focus();
}

/** 入力中の既存注釈を削除し、キャンバスへ戻る。 */
function removeAnnotationEdit(): void {
    const remove = annotationEditing?.remove;
    if (!remove) return;
    annotationEditing = null;
    annotationEditorEl.hidden = true;
    annotationRemoveEl.hidden = true;
    remove();
    canvasEl.focus();
}

annotationEditorEl.addEventListener('input', positionAnnotationEditor);
annotationEditorEl.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.isComposing || event.keyCode === 229) return;
    if (isSaveKey(event)) {
        event.preventDefault();
        requestSave();
    } else if (event.key === 'Enter') {
        event.preventDefault();
        commitAnnotationEdit();
    } else if (event.key === 'Escape') {
        event.preventDefault();
        cancelAnnotationEdit();
    }
});
annotationEditorEl.addEventListener('blur', () => {
    const token = annotationEditing;
    setTimeout(() => {
        if (token && annotationEditing === token && document.activeElement !== annotationEditorEl &&
            document.activeElement !== annotationRemoveEl) commitAnnotationEdit(false);
    }, 0);
});
for (const type of ['pointerdown', 'wheel', 'dblclick', 'copy', 'cut', 'paste']) {
    annotationEditorEl.addEventListener(type, (event) => event.stopPropagation());
}
annotationRemoveEl.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    event.stopPropagation();
});
annotationRemoveEl.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (isSaveKey(event)) {
        event.preventDefault();
        requestSave();
    } else if (event.key === 'Escape') {
        event.preventDefault();
        cancelAnnotationEdit();
    }
});
annotationRemoveEl.addEventListener('blur', () => {
    const token = annotationEditing;
    setTimeout(() => {
        if (token && annotationEditing === token && document.activeElement !== annotationEditorEl &&
            document.activeElement !== annotationRemoveEl) commitAnnotationEdit(false);
    }, 0);
});
annotationRemoveEl.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    removeAnnotationEdit();
});

/**
 * 囲み枠・要約を選択集合へ付ける。新規項目は種類名を仮の文言として即時保存し、既存項目は編集欄を開く。
 * @param kind - 保存先の囲み枠または要約の配列。
 * @param existing - クリックされた既存項目。省略時は現在の選択集合を対象にする。
 */
function editGroupAnnotation(kind: 'boundaries' | 'summaries', existing?: MapAnnotation,
    target?: Element, clickX?: number): void {
    if (!doc) return;
    if (annotationEditing && !commitAnnotationEdit()) return;
    if (editing) commitEdit();
    const ids = existing ? existing.topicIds : selectedIds();
    if (!ids.length) return;
    const list = doc[kind] || [];
    const same = existing || list.find((item) => item.topicIds.length === ids.length && item.topicIds.every((id) => ids.includes(id)));
    const anchor = groupAnnotationAnchor(kind, ids);
    if (!anchor) return;
    if (!same) {
        const targetList = doc[kind] || (doc[kind] = []);
        targetList.push({ id: genId(), topicIds: ids, text: kind === 'boundaries' ? M.toolbar.boundary : M.toolbar.summary });
        commit();
        return;
    }
    anchor.textTarget = annotationTextTarget(target, kind);
    editAnnotation(kind === 'boundaries' ? M.toolbar.boundary : M.toolbar.summary, same.text, anchor, (text) => {
        same.text = text;
        commit();
        return true;
    }, () => { doc![kind] = list.filter((item) => item !== same); commit(); }, clickX);
}

/**
 * 2トピック間の関連線を作成または編集する。新規項目は種類名を仮の文言として即時保存し、既存項目は編集欄を開く。
 * @param ids - 接続する2つのトピック ID。省略時は選択中の2トピックを使う。
 * @param existing - クリックされた既存の関連線。
 */
function editRelationship(ids = selectedIds(), existing?: MapRelationship, target?: Element, clickX?: number): void {
    if (!doc) return;
    if (annotationEditing && !commitAnnotationEdit()) return;
    if (editing) commitEdit();
    if (ids.length !== 2) return;
    const list = doc.relationships || [];
    const same = existing || list.find((item) => item.from === ids[0] && item.to === ids[1] || item.from === ids[1] && item.to === ids[0]);
    const anchor = relationshipAnnotationAnchor(ids, same);
    if (!anchor) return;
    if (!same) {
        const targetList = doc.relationships || (doc.relationships = []);
        targetList.push({ id: genId(), from: ids[0], to: ids[1], text: M.toolbar.relationship });
        commit();
        return;
    }
    anchor.textTarget = annotationTextTarget(target, 'relationship');
    editAnnotation(M.toolbar.relationship, same.text, anchor, (text) => {
        same.text = text;
        commit();
        return true;
    }, () => { doc!.relationships = list.filter((item) => item !== same); commit(); }, clickX);
}

/**
 * トピックのラベルまたはリンクを編集する。空欄を保存すると属性を削除する。
 * @param kind - 編集するトピック属性。
 * @param topicId - クリックされたトピック ID。省略時は主選択を使う。
 */
function editTopicDetail(kind: 'label' | 'link', topicId?: string, target?: Element, clickX?: number): void {
    const entry = topicId ? index.get(topicId) || null : selected();
    if (!entry) return;
    const anchor = topicDetailAnchor(kind, entry);
    if (!anchor) return;
    anchor.textTarget = annotationTextTarget(target, kind);
    editAnnotation(M.toolbar[kind], entry.node[kind] || '', anchor, (text) => {
        if (kind === 'link' && text && !isSafeLink(text)) {
            vscode.postMessage({ type: 'error', message: M.errors.invalidLink });
            return false;
        }
        if (text) entry.node[kind] = text;
        else delete entry.node[kind];
        commit();
        return true;
    }, entry.node[kind] ? () => {
        delete entry.node[kind];
        commit();
    } : undefined, clickX);
}

/** グループ注釈の入力欄を置く位置を返す。 */
function groupAnnotationAnchor(kind: 'boundaries' | 'summaries', ids: string[]): AnnotationEditorAnchor | null {
    const bounds = kind === 'boundaries' ? boundaryBoundsFor(ids) : boundsFor(ids);
    if (!bounds) return null;
    if (kind === 'boundaries') {
        return { point: { x: bounds.x, y: bounds.y - 22 }, align: 'start', textTarget: null };
    }
    const bracket = summaryBracketGeometry(bounds);
    return { point: { x: bracket.labelX, y: bounds.y + bounds.h / 2 }, align: 'start', textTarget: null };
}

/** 関連線の現在または作成予定のラベル位置を返す。 */
function relationshipAnnotationAnchor(ids: string[], existing?: MapRelationship): AnnotationEditorAnchor | null {
    if (!doc || ids.length !== 2) return null;
    const list = doc.relationships || [];
    const item = existing || { id: 'annotation-draft', from: ids[0], to: ids[1], text: '' };
    const existingIndex = existing ? list.indexOf(existing) : -1;
    const items = existing ? list : [...list, item];
    const route = relationshipRoutes(items)[existing ? existingIndex : items.length - 1];
    // 左の縁から出す経路のラベルは右端揃えのため、編集欄は中央揃えで線の近くに出す
    return route ? { point: { x: route.labelX, y: route.labelY }, align: route.labelAnchor === 'start' ? 'start' : 'middle', textTarget: null } : null;
}

/** トピックのラベル位置、または他の注釈と重なりにくいリンク入力位置を返す。 */
function topicDetailAnchor(kind: 'label' | 'link', entry: IndexEntry): AnnotationEditorAnchor | null {
    const info = layout.get(entry.node.id);
    if (!info) return null;
    if (kind === 'label') {
        return {
            point: { x: info.x + info.w / 2, y: info.y - TOPIC_LABEL_GAP - topicLabelFontSize(info) / 2 },
            align: 'middle', textTarget: null
        };
    }
    return { point: { x: info.x + info.w + 8, y: info.y + info.h / 2 }, align: 'start', textTarget: null };
}

/** クリック対象に含まれる既存注釈テキストを返す。リンクの記号は URL の入力位置ではない。 */
function annotationTextTarget(target: Element | undefined, kind: string): SVGTextElement | null {
    if (!target || kind === 'link') return null;
    const text = target.matches('[data-annotation-text]') ? target :
        target.closest('[data-annotation-kind]')?.querySelector('[data-annotation-text]');
    return text instanceof SVGTextElement ? text : null;
}

/** 描画された注釈をクリックまたはキーボードで開き、同じ項目を表示位置で編集・削除する。 */
function editExistingAnnotation(kind: 'boundary' | 'summary' | 'relationship' | 'label' | 'link', id: string,
    target?: Element, clickX?: number): void {
    if (!doc) return;
    if (kind === 'label' || kind === 'link') {
        editTopicDetail(kind, id, target, clickX);
        return;
    }
    if (kind === 'relationship') {
        const item = doc.relationships?.find((entry) => entry.id === id);
        if (item) editRelationship([item.from, item.to], item, target, clickX);
        return;
    }
    const collection = kind === 'boundary' ? 'boundaries' : 'summaries';
    const item = doc[collection]?.find((entry) => entry.id === id);
    if (item) editGroupAnnotation(collection, item, target, clickX);
}

/** 関連線モードの始点を設定し、押下状態とキャンバス操作状態へ反映する。 */
function setRelationshipSource(id: string | null): void {
    clearRelationshipPreview();
    for (const el of nodesLayer.querySelectorAll('.node.relationship-source')) {
        el.classList.remove('relationship-source');
    }
    relationshipSourceId = id;
    $('btn-relationship').setAttribute('aria-pressed', String(id !== null));
    canvasEl.classList.toggle('relationship-mode', id !== null);
    if (id) {
        nodesLayer.querySelector('.node[data-id="' + CSS.escape(id) + '"]')?.classList.add('relationship-source');
    }
    updateToolbar();
}

/** 関連線モードの仮線を更新し、始点以外のホバー中トピックを終点候補として強調する。 */
function updateRelationshipPreview(clientX: number, clientY: number, targetId: string | null): void {
    if (!relationshipSourceId) return;
    const source = layout.get(relationshipSourceId);
    if (!source) return;
    if (!relationshipPreviewLine || relationshipPreviewLine.parentNode !== overlayLayer) {
        relationshipPreviewLine = svg('path', {
            class: 'relationship-preview', fill: 'none',
            stroke: theme().selection, 'stroke-linecap': 'round', 'stroke-width': 2 / view.scale,
            'stroke-dasharray': `${6 / view.scale} ${4 / view.scale}`, 'pointer-events': 'none'
        }, overlayLayer);
    }
    const centerX = source.x + source.w / 2;
    const centerY = source.y + source.h / 2;
    const end = toWorld(clientX, clientY);
    const dx = end.x - centerX;
    const dy = end.y - centerY;
    const edgeScale = Math.min(
        dx === 0 ? Infinity : source.w / 2 / Math.abs(dx),
        dy === 0 ? Infinity : source.h / 2 / Math.abs(dy)
    );
    const offset = Number.isFinite(edgeScale) ? edgeScale : 0;
    const startX = centerX + dx * offset;
    const startY = centerY + dy * offset;
    relationshipPreviewLine.setAttribute('d', `M${startX},${startY} L${end.x},${end.y}`);
    relationshipPreviewLine.setAttribute('stroke-width', String(2 / view.scale));
    relationshipPreviewLine.setAttribute('stroke-dasharray', `${6 / view.scale} ${4 / view.scale}`);
    const candidateId = targetId && targetId !== relationshipSourceId ? targetId : null;
    if (relationshipHoverId !== candidateId) {
        clearRelationshipHover();
        if (candidateId) {
            nodesLayer.querySelector('.node[data-id="' + CSS.escape(candidateId) + '"]')?.classList.add('relationship-target');
            relationshipHoverId = candidateId;
        }
    }
}

/** 関連線の終点候補に付けたホバー強調を解除する。 */
function clearRelationshipHover(): void {
    if (relationshipHoverId) {
        nodesLayer.querySelector('.node[data-id="' + CSS.escape(relationshipHoverId) + '"]')?.classList.remove('relationship-target');
        relationshipHoverId = null;
    }
}

/** 関連線モードの仮線と終点強調を破棄する。 */
function clearRelationshipPreview(): void {
    relationshipPreviewLine?.remove();
    relationshipPreviewLine = null;
    clearRelationshipHover();
}

/** 関連線コマンドは単一選択で接続先待ちになり、2件選択なら関連線を作成または既存の編集欄を開く。 */
function startOrEditRelationship(): void {
    if (relationshipSourceId) {
        setRelationshipSource(null);
        return;
    }
    const ids = selectedIds();
    if (ids.length === 1) {
        setRelationshipSource(ids[0]);
        canvasEl.focus();
    } else if (ids.length === 2) {
        editRelationship(ids);
    }
}

/** 関連線モード中に接続先をクリックしたとき、関連線を作成または既存の編集欄を開いてモードを終了する。 */
function finishRelationshipAt(targetId: string): void {
    const sourceId = relationshipSourceId;
    setRelationshipSource(null);
    if (!sourceId || sourceId === targetId) return;
    selectMany([sourceId, targetId]);
    editRelationship([sourceId, targetId]);
}

/** 検索語に一致する次のトピックを選択する。折りたたみ中なら祖先を展開する。 */
function findNext(): void {
    if (!doc) return;
    const term = searchInput.value.trim().toLocaleLowerCase();
    if (!term) return;
    const matches = [...index.values()].filter((entry) =>
        (entry.node.text + ' ' + (entry.node.label || '') + ' ' + (entry.node.note || '')).toLocaleLowerCase().includes(term));
    if (!matches.length) return;
    const current = matches.findIndex((entry) => entry.node.id === selectedId);
    const target = matches[(current + 1) % matches.length];
    let ancestor = target.parent;
    while (ancestor) {
        ancestor.collapsed = false;
        ancestor = index.get(ancestor.id)?.parent || null;
    }
    setSingleSelection(target.node.id);
    commit();
    ensureVisible(target.node.id);
}

/**
 * 新規トピックの既定テキストを返す。
 * @param depth - 新規トピックの深さ。
 * @returns 深さ 1 は主トピック、それ以外はサブトピックの既定テキスト（表示言語に合わせる）。
 */
function defaultTextFor(depth: number): string {
    return depth === 1 ? M.topics.main : M.topics.sub;
}

/**
 * 選択中トピックの末尾に子を追加し、編集を開始する。
 */
function addChild(): void {
    const sel = selected();
    if (!sel) {
        return;
    }
    const n = newNode(defaultTextFor(sel.depth + 1));
    sel.node.children.push(n);
    sel.node.collapsed = false;
    setSingleSelection(n.id);
    commit();
    ensureVisible(n.id);
    startEdit(n.id);
}

/**
 * 選択中トピックの前後に兄弟を追加し、編集を開始する。中心トピックとフリートピックの最上位では子を追加する。
 * @param before - true なら前、false なら後。
 */
function addSibling(before: boolean): void {
    const sel = selected();
    if (!sel) {
        return;
    }
    if (!sel.parent) {
        addChild();
        return;
    }
    const n = newNode(defaultTextFor(sel.depth));
    const arr = sel.container!;
    const idx = arr.indexOf(sel.node);
    arr.splice(before ? idx : idx + 1, 0, n);
    setSingleSelection(n.id);
    commit();
    ensureVisible(n.id);
    startEdit(n.id);
}

/**
 * 選択中のトピックをすべて子孫ごと削除する。中心トピックは削除しない。
 * 選択は主選択の次の兄弟・前の兄弟・親の順で、削除されずに残ったものへ移す。
 */
function deleteSelected(): void {
    deleteTopics(selectedTopmostEntries());
}

/**
 * トピックを子孫ごと削除し、選択を移す。中心トピックは対象外。フリートピックの最上位も削除できる。
 * @param entries - 削除するトピックの位置。先頭の位置を基準に次の選択を決める。
 */
function deleteTopics(entries: IndexEntry[]): void {
    const targets = entries.filter((e) => !isCentral(e));
    if (!targets.length) {
        return;
    }
    const first = targets[0];
    // フリートピックの最上位を消した後は、ほかのフリートピックではなく中心トピックを選択する
    const parent = first.parent || doc!.root;
    // 削除前の兄弟の並びを控え、主選択の後ろ・前の順に削除されずに残るトピックを次の選択にする
    const before = first.parent ? first.parent.children.slice() : [];
    const idx = before.indexOf(first.node);
    const removed = new Set(targets.map((e) => e.node));
    for (const e of targets) {
        const arr = e.container!;
        arr.splice(arr.indexOf(e.node), 1);
    }
    let next: Topic = parent;
    for (let i = idx + 1; i < before.length; i++) {
        if (!removed.has(before[i])) {
            next = before[i];
            break;
        }
    }
    if (next === parent) {
        for (let i = idx - 1; i >= 0; i--) {
            if (!removed.has(before[i])) {
                next = before[i];
                break;
            }
        }
    }
    setSingleSelection(next.id);
    commit();
}

/**
 * 選択中のトピックだけを削除し、その子を同じ位置へ繰り上げる（XMind の Ctrl+Delete）。中心トピックは対象外。
 * 選択は繰り上げた最初の子、子がなければ削除されずに残った最も近い祖先へ移す。子のないトピック 1 つだけなら通常の削除と同じ。
 */
function deleteSelectedSingle(): void {
    const targets = selectedEntries().filter((e) => !isCentral(e));
    if (!targets.length) {
        return;
    }
    const first = targets[0];
    if (targets.length === 1 && !first.node.children.length) {
        deleteTopics([first]);
        return;
    }
    for (const e of targets) {
        if (isFloatingRoot(e)) {
            // フリートピックの最上位では、子をそれぞれ現在の表示位置のフリートピックにする
            const list = doc!.floating!;
            const promoted = e.node.children.map((c) => {
                const info = layout.get(c.id);
                c.position = info ? { x: info.x, y: info.y + info.h / 2 } : { ...(e.node.position || { x: 0, y: 0 }) };
                return c;
            });
            list.splice(list.indexOf(e.node), 1, ...promoted);
            continue;
        }
        // 親が同じ選択で先に削除されていても、繰り上げ後の現在の親を index ではなく走査で求める
        const parent = findParent(e.node);
        if (parent) {
            removeTopicKeepChildren(parent, e.node);
        }
    }
    // 繰り上げた子のうち同時に削除されなかった最初のもの、なければ削除されずに残った最も近い祖先を選択する
    const removed = new Set(targets.map((e) => e.node));
    let next: Topic | undefined = first.node.children.find((c) => !removed.has(c));
    let ancestor = first.parent ? index.get(first.parent.id) : undefined;
    while (!next && ancestor) {
        if (!removed.has(ancestor.node)) {
            next = ancestor.node;
        }
        ancestor = ancestor.parent ? index.get(ancestor.parent.id) : undefined;
    }
    setSingleSelection((next || doc!.root).id);
    commit();
}

/**
 * 現在の文書でトピックの親を探す。index は commit まで古いため、木を走査して求める。
 * @param node - 対象のトピック。
 * @returns 親。見つからなければ null。
 */
function findParent(node: Topic): Topic | null {
    /**
     * 部分木を探索する。
     * @param cur - 探索中のトピック。
     * @returns 親。見つからなければ null。
     */
    const walk = (cur: Topic): Topic | null => {
        for (const c of cur.children) {
            if (c === node) {
                return cur;
            }
            const found = walk(c);
            if (found) {
                return found;
            }
        }
        return null;
    };
    return walk(doc!.root);
}

/**
 * 主選択とその親の間に親トピックを挿入し、編集を開始する（XMind の Ctrl+Enter）。中心トピックは対象外。
 * フリートピックの最上位では、同じ位置に新しいフリートピックを置き、元のトピックをその子にする。
 */
function insertParent(): void {
    const sel = selected();
    if (!sel || isCentral(sel)) {
        return;
    }
    const n = newNode(defaultTextFor(sel.depth));
    if (isFloatingRoot(sel)) {
        const list = sel.container!;
        n.position = sel.node.position;
        delete sel.node.position;
        list.splice(list.indexOf(sel.node), 1, n);
        n.children.push(sel.node);
    } else if (!insertParentTopic(sel.parent!, sel.node, n)) {
        return;
    }
    setSingleSelection(n.id);
    commit();
    ensureVisible(n.id);
    startEdit(n.id);
}

/**
 * 選択中のトピックを折りたたむ・展開する（XMind の + / - / * / /）。中心トピック自身は折りたたまない。
 * @param mode - expand は展開、collapse は折りたたみ、expandAll は子孫すべて展開、collapseAll は子孫すべて折りたたみ。
 */
function foldSelected(mode: 'expand' | 'collapse' | 'expandAll' | 'collapseAll'): void {
    let changed = false;
    for (const e of selectedEntries()) {
        const isRoot = isCentral(e);
        if (mode === 'expand' || mode === 'collapse') {
            const v = mode === 'collapse';
            if (!isRoot && e.node.children.length && !!e.node.collapsed !== v) {
                e.node.collapsed = v;
                changed = true;
            }
        } else if (setCollapsedDeep(e.node, mode === 'collapseAll', !isRoot)) {
            changed = true;
        }
    }
    if (changed) {
        commit();
    }
}

/**
 * 中心トピックを選択して画面中央に表示する（XMind の Ctrl+R / Ctrl+Home）。
 */
function goToCentralTopic(): void {
    const d = doc!;
    select(d.root.id);
    const info = layout.get(d.root.id);
    if (!info) {
        return;
    }
    const c = canvasSize();
    view.tx = c.w / 2 - (info.x + info.w / 2) * view.scale;
    view.ty = c.h / 2 - (info.y + info.h / 2) * view.scale;
    applyTransform();
}

/**
 * 折りたたみを切り替える。中心トピックと子のないトピックは対象外。
 * 折りたたみで選択中の子孫が隠れる場合は、折りたたんだトピックを選択する。
 * @param id - トピック ID。
 */
function toggleCollapse(id: string): void {
    const info = index.get(id);
    if (!info || isCentral(info) || !info.node.children.length) {
        return;
    }
    info.node.collapsed = !info.node.collapsed;
    if (info.node.collapsed && selectedId && selectedId !== id && isDescendantOrSelf(id, selectedId)) {
        selectedId = id;
    }
    commit();
}

/**
 * 選択中トピックを兄弟の中で移動する。範囲外への移動は何もしない。
 * 中心トピックとフリートピックの最上位は兄弟を持たないため対象外。
 * @param delta - 移動量（-1 は前、1 は後）。
 */
function moveAmongSiblings(delta: number): void {
    const sel = selected();
    if (!sel || !sel.parent) {
        return;
    }
    const arr = sel.container!;
    const idx = arr.indexOf(sel.node);
    const to = idx + delta;
    if (to < 0 || to >= arr.length) {
        return;
    }
    arr.splice(idx, 1);
    arr.splice(to, 0, sel.node);
    commit();
    ensureVisible(sel.node.id);
}

/**
 * トピックを移動する。中心トピックの移動、自身や子孫への移動、兄弟を持たないトピック（中心・フリートピックの最上位）の
 * 兄弟への移動は行わない。フリートピックの最上位を移動すると、通常のトピックになる（位置は捨てる）。
 * @param id - 移動するトピック ID。
 * @param targetId - 移動先のトピック ID。
 * @param zone - 子として末尾（child）、兄弟として前（before）・後（after）。
 */
function moveNode(id: string, targetId: string, zone: DropZone): void {
    const src = index.get(id);
    const tgt = index.get(targetId);
    if (!src || !tgt || isCentral(src) || isDescendantOrSelf(id, targetId)) {
        return;
    }
    if (zone !== 'child' && !tgt.parent) {
        return;
    }
    const oldArr = src.container!;
    oldArr.splice(oldArr.indexOf(src.node), 1);
    delete src.node.position;
    if (zone === 'child') {
        tgt.node.children.push(src.node);
        tgt.node.collapsed = false;
    } else {
        const arr = tgt.parent!.children;
        let idx = arr.indexOf(tgt.node);
        if (zone === 'after') {
            idx += 1;
        }
        arr.splice(idx, 0, src.node);
    }
    setSingleSelection(id);
    commit();
}

/**
 * トピックをフリートピックにする、またはフリートピックの位置を変える（XMind で空白へドラッグしたときの動作）。
 * 中心トピックは対象外。トピックの中央がドロップ位置に来るように置く。
 * @param id - 対象のトピック ID。
 * @param p - ドロップ位置（マインドマップの座標）。
 */
function moveToFloating(id: string, p: Point): void {
    const src = index.get(id);
    if (!src || isCentral(src)) {
        return;
    }
    const info = layout.get(id);
    const position = { x: p.x - (info ? info.w / 2 : 0), y: p.y };
    if (isFloatingRoot(src)) {
        src.node.position = position;
    } else {
        const arr = src.container!;
        arr.splice(arr.indexOf(src.node), 1);
        src.node.position = position;
        doc!.floating = doc!.floating || [];
        doc!.floating.push(src.node);
    }
    setSingleSelection(id);
    commit();
}

/**
 * フリートピックを作成し、編集を開始する（XMind で背景をダブルクリックしたときの動作）。
 * トピックの中央が指定位置に来るように、作成前に大きさを測って位置を決める。
 * @param p - 作成位置（マインドマップの座標）。
 */
function createFloatingTopic(p: Point): void {
    if (!doc) {
        return;
    }
    const n = newNode(M.topics.floating);
    const size = measureNode(n, null, 1, '');
    n.position = { x: p.x - size.w / 2, y: p.y };
    doc.floating = doc.floating || [];
    doc.floating.push(n);
    setSingleSelection(n.id);
    commit();
    ensureVisible(n.id);
    startEdit(n.id);
}

/**
 * レイアウトを変更し、全体表示に合わせる。
 * @param v - レイアウト ID。不正値や同じ値は何もしない。
 */
function setLayout(v: string): void {
    if (!(LAYOUTS as readonly string[]).includes(v) || doc!.layout === v) {
        return;
    }
    doc!.layout = v as LayoutId;
    commit();
    fitView(true);
}

/**
 * テーマを変更する。
 * @param v - テーマ ID。不正値や同じ値は何もしない。
 */
function setTheme(v: string): void {
    if (!isThemeId(v) || doc!.theme === v) {
        return;
    }
    doc!.theme = v;
    commit();
}

/**
 * 選択中トピックの個別スタイルを設定する。値が空なら削除し、スタイルが空になればキーごと削除する。
 * @param key - fill または color。
 * @param value - `#rrggbb` 形式の色。null なら既定に戻す。
 */
function setStyle(key: 'fill' | 'color', value: string | null): void {
    const entries = selectedEntries();
    if (!entries.length) {
        return;
    }
    for (const sel of entries) {
        const style: TopicStyle = Object.assign({}, sel.node.style || {});
        if (value) {
            style[key] = value;
        } else {
            delete style[key];
        }
        if (Object.keys(style).length) {
            sel.node.style = style;
        } else {
            delete sel.node.style;
        }
    }
    commit();
}

// ------------------------------------------------------------------
// キーボード移動
// ------------------------------------------------------------------
/**
 * 矢印キーで選択を移動する。展開方向は木構造に沿って子・親へ、それ以外は画面上で最も近いトピックへ移る。
 * 子方向で子が折りたたまれている場合は展開する。
 * @param dir - 方向。
 */
function navigate(dir: Direction): void {
    const d = doc!;
    if (!selectedId || !layout.has(selectedId)) {
        select(d.root.id, true);
        return;
    }
    const cur = layout.get(selectedId)!;
    const ccx = cur.x + cur.w / 2;
    const ccy = cur.y + cur.h / 2;
    const isOrg = d.layout === 'org';

    // 親子方向は木構造に沿って移動する
    let childDirs: Direction[];
    let parentDir: Direction | null = null;
    if (isOrg) {
        childDirs = ['down'];
        parentDir = 'up';
    } else if (cur.depth === 0) {
        childDirs = d.layout === 'mindmap' ? ['left', 'right'] : ['right'];
    } else {
        childDirs = [cur.side > 0 ? 'right' : 'left'];
        parentDir = cur.side > 0 ? 'left' : 'right';
    }
    if (childDirs.includes(dir)) {
        let kids = cur.kids;
        if (cur.depth === 0 && !isOrg) {
            kids = kids.filter((k) => (dir === 'right' ? k.side > 0 : k.side < 0));
        }
        if (kids.length) {
            let best = kids[0];
            for (const k of kids) {
                const dist = isOrg ? Math.abs(k.x + k.w / 2 - ccx) : Math.abs(k.y + k.h / 2 - ccy);
                const bd = isOrg ? Math.abs(best.x + best.w / 2 - ccx) : Math.abs(best.y + best.h / 2 - ccy);
                if (dist < bd) {
                    best = k;
                }
            }
            select(best.node.id, true);
            return;
        }
        if (cur.node.collapsed && cur.node.children.length) {
            toggleCollapse(cur.node.id);
            return;
        }
    }
    if (dir === parentDir && cur.parentInfo) {
        select(cur.parentInfo.node.id, true);
        return;
    }

    // それ以外は画面上の位置で最も近いノードへ
    let best: NodeLayout | null = null;
    let bestScore = Infinity;
    for (const info of layout.values()) {
        if (info === cur) {
            continue;
        }
        const dx = info.x + info.w / 2 - ccx;
        const dy = info.y + info.h / 2 - ccy;
        let primary: number;
        let secondary: number;
        if (dir === 'up') {
            primary = -dy;
            secondary = Math.abs(dx);
        } else if (dir === 'down') {
            primary = dy;
            secondary = Math.abs(dx);
        } else if (dir === 'left') {
            primary = -dx;
            secondary = Math.abs(dy);
        } else {
            primary = dx;
            secondary = Math.abs(dy);
        }
        if (primary <= 1) {
            continue;
        }
        const score = primary + secondary * 3;
        if (score < bestScore) {
            bestScore = score;
            best = info;
        }
    }
    if (best) {
        select(best.node.id, true);
    }
}

// ------------------------------------------------------------------
// テキスト編集
// ------------------------------------------------------------------
/**
 * トピックのテキスト編集を開始する。編集中の別トピックがあれば先に確定する。
 * 編集中はトピック追加ボタンを隠す。
 * @param id - トピック ID。非表示なら何もしない。
 * @param initialText - 初期テキスト。指定時は置き換え入力としてカーソルを末尾に置く。
 * @param caret - initialText 省略時のカーソル。select は全選択（F2・新規トピック）、
 *                end は末尾に置いて追記する（XMind のダブルクリック・Space と同じ）。
 */
function startEdit(id: string, initialText?: string, caret: 'select' | 'end' = 'select'): void {
    const info = layout.get(id);
    if (!info) {
        return;
    }
    if (editing) {
        commitEdit();
    }
    if (annotationEditing) commitAnnotationEdit();
    editing = { id, original: info.node.text, draftSynced: false };
    editorEl.value = initialText !== undefined ? initialText : info.node.text;
    editorEl.style.display = 'block';
    positionEditor();
    editorEl.focus();
    if (initialText !== undefined || caret === 'end') {
        editorEl.setSelectionRange(editorEl.value.length, editorEl.value.length);
    } else {
        editorEl.select();
    }
    updateSelectionVisual();
}

/**
 * 編集欄を編集中トピックの位置と大きさに合わせる。入力中の文字数に応じて幅を広げる。
 */
function positionEditor(): void {
    if (!editing) {
        return;
    }
    const info = layout.get(editing.id);
    if (!info) {
        return;
    }
    const s = view.scale;
    const ls = info.ls;
    const fontSize = ls.fontSize * s;
    editorEl.style.font = ls.fontWeight + ' ' + fontSize + 'px ' + FONT_FAMILY;
    editorEl.style.lineHeight = String(LINE_HEIGHT_RATIO);
    editorEl.style.padding = Math.max(2, ls.padY * s - 2) + 'px ' + Math.max(2, ls.padX * s - 2) + 'px';
    // 入力中の文字数に合わせて幅を広げる
    measureCtx.font = fontOf(ls);
    let textW = ls.fontSize * 2;
    for (const line of editorEl.value.split('\n')) {
        textW = Math.max(textW, measureCtx.measureText(line).width + ls.fontSize);
    }
    textW = Math.min(textW, MAX_TEXT_WIDTH + ls.fontSize);
    const width = Math.max(info.w, textW + ls.padX * 2) * s;
    let left = view.tx + info.x * s;
    if (info.side < 0) {
        left = view.tx + (info.x + info.w) * s - width;
    } else if (info.side === 0 && doc!.layout !== 'logic') {
        left = view.tx + (info.x + info.w / 2) * s - width / 2;
    }
    editorEl.style.left = left + 'px';
    editorEl.style.top = view.ty + info.y * s + 'px';
    editorEl.style.width = width + 'px';
    editorEl.style.height = 'auto';
    const textHeight = info.imageH ? info.textRowH + ls.padY * 2 : info.h;
    editorEl.style.height = Math.max(textHeight * s, editorEl.scrollHeight) + 'px';
}

/**
 * 編集を確定し、テキストが変わっていれば文書へ反映する。
 */
function commitEdit(): void {
    if (!editing) {
        return;
    }
    const id = editing.id;
    const refocus = shouldRefocusCanvas();
    editing = null;
    const value = editorEl.value;
    editorEl.style.display = 'none';
    const info = index.get(id);
    if (info && info.node.text !== value) {
        info.node.text = value;
        commit();
    } else {
        // 再描画しない場合も、編集中に隠したトピック追加ボタンを戻す
        updateSelectionVisual();
    }
    if (refocus) {
        canvasEl.focus();
    }
}

/**
 * 編集を破棄して編集欄を閉じる。途中経過を反映済みの場合の巻き戻しは revertEdit が行う。
 */
function cancelEdit(): void {
    if (!editing) {
        return;
    }
    const refocus = shouldRefocusCanvas();
    editing = null;
    editorEl.style.display = 'none';
    updateSelectionVisual();
    if (refocus) {
        canvasEl.focus();
    }
}

/**
 * 編集終了時にキャンバスへフォーカスを戻すべきかを判定する。ユーザーが別の入力欄へ移動していれば戻さない。
 * @returns 戻すべきなら true。
 */
function shouldRefocusCanvas(): boolean {
    const a = document.activeElement;
    return !a || a === editorEl || a === document.body || a === canvasEl;
}

/**
 * 保存のキー操作（Ctrl+S / Cmd+S）かを判定する。
 * @param e - キーイベント。
 * @returns 保存操作なら true。
 */
function isSaveKey(e: KeyboardEvent): boolean {
    return (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 's' || e.key === 'S');
}

/**
 * 編集中・入力待ちの内容をすべて反映してから保存を依頼する。
 * VS Code 標準の保存に任せると、反映前の内容が保存される場合があるため。
 */
function requestSave(): void {
    if (!commitAnnotationEdit()) return;
    syncEditDraft();
    flushNote();
    flushProps();
    vscode.postMessage({ type: 'save' });
}

/**
 * 編集中のテキストを、編集欄を閉じずに文書へ反映する。
 */
function syncEditDraft(): void {
    if (!editing) {
        return;
    }
    const info = index.get(editing.id);
    if (info && info.node.text !== editorEl.value) {
        info.node.text = editorEl.value;
        editing.draftSynced = true;
        commit();
    }
}

/**
 * Esc による取り消し。途中経過を反映済みの場合は編集開始時のテキストへ戻す。
 */
function revertEdit(): void {
    if (!editing) {
        return;
    }
    const info = index.get(editing.id);
    const original = editing.original;
    const synced = editing.draftSynced;
    cancelEdit();
    if (synced && info && info.node.text !== original) {
        info.node.text = original;
        commit();
    }
}

editorEl.addEventListener('keydown',
    /**
     * 編集欄のキー操作。Enter で確定、Shift+Enter で改行、Esc で取り消し、Tab で確定して子または兄弟を追加する。
     * IME 変換中のキーは処理しない。
     * @param e - キーイベント。
     */
    (e) => {
        // 入力中のキー (Ctrl+Z 等を含む) は VS Code 側へ転送させず、テキスト欄で処理させる
        e.stopPropagation();
        if (e.isComposing || e.keyCode === 229) {
            return;
        }
        if (isSaveKey(e)) {
            e.preventDefault();
            requestSave();
            return;
        }
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            commitEdit();
        } else if (e.key === 'Escape') {
            e.preventDefault();
            revertEdit();
        } else if (e.key === 'Tab') {
            e.preventDefault();
            commitEdit();
            if (e.shiftKey) {
                addSibling(false);
            } else {
                addChild();
            }
        }
    });
editorEl.addEventListener('input', positionEditor);
editorEl.addEventListener('blur',
    /**
     * 編集欄からフォーカスが外れたら確定する。
     * ウィンドウ切替などで一時的にフォーカスが外れた場合を除くため、次のタスクで判定する。
     * blur 時点の編集対象と同一の場合のみ確定し、直後に始まった別の編集は閉じない。
     */
    () => {
        const token = editing;
        setTimeout(() => {
            if (token && editing === token && document.activeElement !== editorEl) {
                commitEdit();
            }
        }, 0);
    });
for (const type of ['pointerdown', 'wheel', 'dblclick', 'copy', 'cut', 'paste']) {
    // 編集欄内の操作をキャンバスやクリップボード処理へ伝えない
    editorEl.addEventListener(type, (e) => e.stopPropagation());
}

// ------------------------------------------------------------------
// マウス操作
// ------------------------------------------------------------------
/**
 * ドラッグ中の位置にあるドロップ先を探す。ドラッグ中のトピック自身と子孫は除く。
 * 中心トピックとフリートピックの最上位は常に子として扱う。
 * ドラッグ中のトピックと同じ親を持つ兄弟の上では、並べ替えを優先する。兄弟の並ぶ方向（左右展開では縦、組織図では横）の
 * 前半なら前、後半なら後に入れ、兄弟の展開方向側の端（SIBLING_CHILD_ZONE の割合。左右展開では外側、組織図では下側）
 * に落としたときだけ子にする。上下（組織図では左右）に動かして入れ替える操作が、子への移動に化けないようにするため。
 * それ以外のトピックでは、端 25% なら兄弟として前後、中央なら子として扱う。
 * @param wx - マインドマップの X 座標。
 * @param wy - マインドマップの Y 座標。
 * @param dragId - ドラッグ中のトピック ID。
 * @returns ドロップ先。該当なしなら null。
 */
function findDropTarget(wx: number, wy: number, dragId: string): DropTarget | null {
    const dragParent = index.get(dragId)?.parent || null;
    const org = doc!.layout === 'org';
    for (const info of layout.values()) {
        if (isDescendantOrSelf(dragId, info.node.id)) {
            continue;
        }
        const pad = 4;
        if (wx < info.x - pad || wx > info.x + info.w + pad || wy < info.y - pad || wy > info.y + info.h + pad) {
            continue;
        }
        if (!info.parentInfo) {
            // 中心トピックとフリートピックの最上位は兄弟を持たないため、子としてだけ受け付ける
            return { id: info.node.id, zone: 'child' };
        }
        if (dragParent && info.parentInfo.node === dragParent) {
            // 兄弟の上: 並ぶ方向の前半・後半で前後に入れ、展開方向側の端だけ子にする
            const box = { id: info.node.id, x: info.x, y: info.y, w: info.w, h: info.h, side: info.side };
            return { id: info.node.id, zone: siblingDropZone(box, wx, wy, org, SIBLING_CHILD_ZONE) };
        }
        const rel = doc!.layout === 'org' ? (wx - info.x) / info.w : (wy - info.y) / info.h;
        const zone: DropZone = rel < 0.25 ? 'before' : rel > 0.75 ? 'after' : 'child';
        return { id: info.node.id, zone };
    }
    return null;
}

/**
 * 兄弟の上に落としたとき、子にする領域の割合。兄弟の展開方向側の端（左右展開では外側、組織図では下側）のこの割合だけを子にし、
 * 残りは並べ替えにする。
 */
const SIBLING_CHILD_ZONE = 0.3;
/**
 * 兄弟の列とみなす範囲を、列の外側へ広げる幅（画面上の px）。少し横にずれても並べ替えのままにする。
 * 表示倍率に左右されないよう、判定ではマインドマップの座標へ換算（view.scale で割る）して使う。
 */
const SIBLING_BAND_MARGIN = 24;

/**
 * トピックの上でないドロップ位置を、兄弟の間への並べ替えとして解釈する。
 * 左右展開では同じ側の兄弟の縦の列、組織図では横の行を「列」とし、ドロップ位置が列の横方向（組織図では縦方向）の範囲内なら、
 * 上下（組織図では左右）にどれだけ離れていても、列の方向で最も近い兄弟の前後に入れる（判定は drag-geometry の siblingSlot）。
 * 上下への移動は並べ替えを優先し、列から横へ離れたときだけフリートピックにするため。
 * マインドマップの主トピックは中心の左右に分かれるため、同じ側の兄弟だけを列にする。反対側へ移すときは、反対側のトピックの上に落とす。
 * 中心トピックとフリートピックの最上位は兄弟を持たないため対象外（フリートピックは位置の移動になる）。
 * @param wx - ドロップ位置の X 座標（マインドマップの座標）。
 * @param wy - ドロップ位置の Y 座標。
 * @param dragId - ドラッグ中のトピック ID。
 * @returns 兄弟の前後のドロップ先。列の範囲内だが兄弟がいなければ 'stay'（何もしない）。列の範囲外なら null（フリートピックにする）。
 */
function siblingSlotTarget(wx: number, wy: number, dragId: string): DropTarget | 'stay' | null {
    const entry = index.get(dragId);
    const self = layout.get(dragId);
    if (!entry || !entry.parent || !self) {
        return null;
    }
    const column = entry.parent.children
        .map((c) => layout.get(c.id))
        .filter((info): info is NodeLayout => !!info && info.side === self.side)
        .map((info) => ({ id: info.node.id, x: info.x, y: info.y, w: info.w, h: info.h, side: info.side }));
    return siblingSlot(column, dragId, wx, wy, doc!.layout === 'org', SIBLING_BAND_MARGIN / view.scale);
}

/**
 * ドロップ先の表示を更新する。子なら枠、兄弟なら挿入位置の線を描く。
 * @param target - ドロップ先。null なら表示を消す。
 */
function drawDropIndicator(target: DropTarget | null): void {
    for (const el of overlayLayer.querySelectorAll('.drop-indicator')) {
        el.remove();
    }
    if (!target) {
        return;
    }
    const info = layout.get(target.id)!;
    const color = theme().selection;
    if (target.zone === 'child') {
        svg('rect', {
            class: 'drop-indicator',
            x: info.x - 6,
            y: info.y - 6,
            width: info.w + 12,
            height: info.h + 12,
            rx: 6,
            fill: color,
            'fill-opacity': 0.12,
            stroke: color,
            'stroke-width': 2,
            'stroke-dasharray': '5 3',
            'pointer-events': 'none'
        }, overlayLayer);
        return;
    }
    let x1: number;
    let y1: number;
    let x2: number;
    let y2: number;
    if (doc!.layout === 'org') {
        const x = target.zone === 'before' ? info.x - ORG_H_GAP / 2 : info.x + info.w + ORG_H_GAP / 2;
        x1 = x2 = x;
        y1 = info.y - 4;
        y2 = info.y + info.h + 4;
    } else {
        const y = target.zone === 'before' ? info.y - V_GAP / 2 : info.y + info.h + V_GAP / 2;
        y1 = y2 = y;
        x1 = info.x - 4;
        x2 = info.x + info.w + 4;
    }
    svg('line', { class: 'drop-indicator', x1, y1, x2, y2, stroke: color, 'stroke-width': 3, 'stroke-linecap': 'round', 'pointer-events': 'none' }, overlayLayer);
}

svgEl.addEventListener('pointerdown',
    /**
     * キャンバス上の押下。トグルなら折りたたみ、トピックなら選択と移動準備、背景の左ドラッグなら範囲選択、
     * 中ボタンならパンを開始する。背景のクリックとダブルクリックは選択解除・フリートピック作成に使う。
     * @param e - ポインタイベント。
     */
    (e) => {
        if (imageResize || (e.button !== 0 && e.button !== 1)) {
            return;
        }
        closePopovers();
        if (annotationEditing && !commitAnnotationEdit()) {
            e.preventDefault();
            return;
        }
        if (editing) {
            commitEdit();
        }
        canvasEl.focus();
        const target = e.target as Element;
        const addEl = target.closest('[data-add]');
        if (addEl && e.button === 0) {
            // トピック追加ボタン: 子または兄弟を追加して入力を開始する
            e.preventDefault();
            lastNodeDown = { id: null, time: 0, x: 0, y: 0 };
            if (addEl.getAttribute('data-add') === 'sibling') {
                addSibling(false);
            } else {
                addChild();
            }
            return;
        }
        const toggleEl = target.closest('[data-toggle]');
        if (toggleEl && e.button === 0) {
            e.preventDefault();
            toggleCollapse(toggleEl.getAttribute('data-toggle')!);
            return;
        }
        const nodeEl = target.closest('[data-id]');
        if (relationshipSourceId && nodeEl && e.button === 0) {
            e.preventDefault();
            finishRelationshipAt(nodeEl.getAttribute('data-id')!);
            return;
        }
        const annotationEl = target.closest('[data-annotation-kind]');
        if (annotationEl && e.button === 0) {
            e.preventDefault();
            const kind = annotationEl.getAttribute('data-annotation-kind') as 'boundary' | 'summary' | 'relationship' | 'label' | 'link';
            const id = annotationEl.getAttribute('data-annotation-id');
            const entry = kind === 'link' ? index.get(id || '') : undefined;
            // Link マークはクリックだけで開く。Link の編集はツールバーの Link から行う。
            if (kind === 'link' && entry?.node.link) {
                // ダブルクリックの 2 回目は無視し、ブラウザーを二重に開かない。
                const now = Date.now();
                if (lastLinkOpen.id !== id || now - lastLinkOpen.time >= DOUBLE_CLICK_MS) {
                    vscode.postMessage({ type: 'openLink', url: entry.node.link });
                }
                lastLinkOpen = { id, time: now };
            } else if (id) {
                editExistingAnnotation(kind, id, target, e.clientX);
            }
            return;
        }
        if (relationshipSourceId && !nodeEl) {
            setRelationshipSource(null);
        }
        if (nodeEl && e.button === 0) {
            e.preventDefault();
            const id = nodeEl.getAttribute('data-id')!;
            if (e.altKey && index.get(id)?.node.link) {
                vscode.postMessage({ type: 'openLink', url: index.get(id)!.node.link! });
                return;
            }
            if (e.ctrlKey || e.metaKey || e.shiftKey) {
                // XMind と同じく、Ctrl / Shift+クリックで選択に追加・解除する（ドラッグは開始しない）
                lastNodeDown = { id: null, time: 0, x: 0, y: 0 };
                toggleSelection(id);
                return;
            }
            const previewImage = !e.altKey && !!target.closest('.topic-image-preview-target');
            const now = Date.now();
            // 画像のクリックはテキスト編集のダブルクリック判定から外す。
            if (!previewImage && lastNodeDown.id === id && now - lastNodeDown.time < DOUBLE_CLICK_MS &&
                Math.hypot(e.clientX - lastNodeDown.x, e.clientY - lastNodeDown.y) < DRAG_THRESHOLD) {
                lastNodeDown = { id: null, time: 0, x: 0, y: 0 };
                select(id);
                // XMind と同じく、ダブルクリックは既存テキストの末尾へ追記する
                startEdit(id, undefined, 'end');
                return;
            }
            lastNodeDown = { id: null, time: 0, x: 0, y: 0 };
            select(id);
            if (target.closest('.note-icon')) {
                openNotePanel();
            }
            pointer = { mode: 'node', id, previewImage, startX: e.clientX, startY: e.clientY, dragging: false, target: null, stay: false, pointerId: e.pointerId };
            svgEl.setPointerCapture(e.pointerId);
            return;
        }
        e.preventDefault();
        lastNodeDown = { id: null, time: 0, x: 0, y: 0 };
        if (e.button === 1) {
            lastBlankDown = { time: 0, x: 0, y: 0 };
            pointer = { mode: 'pan', lastX: e.clientX, lastY: e.clientY, pointerId: e.pointerId };
            canvasEl.classList.add('panning');
            svgEl.setPointerCapture(e.pointerId);
            return;
        }
        if (e.button === 0) {
            const start = toWorld(e.clientX, e.clientY);
            const now = Date.now();
            if (now - lastBlankDown.time < DOUBLE_CLICK_MS &&
                Math.hypot(e.clientX - lastBlankDown.x, e.clientY - lastBlankDown.y) < DRAG_THRESHOLD) {
                // 背景のダブルクリック: XMind と同じくフリートピックを作成する
                lastBlankDown = { time: 0, x: 0, y: 0 };
                createFloatingTopic(toWorld(e.clientX, e.clientY));
                return;
            }
            lastBlankDown = { time: now, x: e.clientX, y: e.clientY };
            pointer = {
                mode: 'marquee',
                start,
                end: start,
                startClientX: e.clientX,
                startClientY: e.clientY,
                dragging: false,
                pointerId: e.pointerId,
                additive: e.ctrlKey || e.metaKey
            };
            svgEl.setPointerCapture(e.pointerId);
        }
    });

svgEl.addEventListener('keydown',
    /** SVG 注釈のフォーカス操作は Enter / Space で表示位置のインライン編集を開始し、Link マークではリンク先を開く。 */
    (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const target = (e.target as Element).closest('[data-annotation-kind]');
        if (!target) return;
        const kind = target.getAttribute('data-annotation-kind') as 'boundary' | 'summary' | 'relationship' | 'label' | 'link';
        const id = target.getAttribute('data-annotation-id');
        if (!id) return;
        e.preventDefault();
        e.stopPropagation();
        const link = kind === 'link' ? index.get(id)?.node.link : undefined;
        if (link) {
            vscode.postMessage({ type: 'openLink', url: link });
            return;
        }
        editExistingAnnotation(kind, id, target);
    });

svgEl.addEventListener('pointermove',
    /**
     * パン中は表示位置を動かし、範囲選択はしきい値後に矩形を描き、トピック押下中は移動先を表示する。
     * 中心トピックは移動できないため、左ドラッグでは位置を変えない。
     * @param e - ポインタイベント。
    */
    (e) => {
        if (imageResize) {
            updateImageResize(e);
            return;
        }
        if (relationshipSourceId) {
            const hoveredNode = (e.target as Element).closest<SVGGElement>('.node[data-id]');
            updateRelationshipPreview(e.clientX, e.clientY, hoveredNode?.getAttribute('data-id') || null);
        }
        if (!pointer || e.pointerId !== pointer.pointerId) {
            return;
        }
        if (pointer.mode === 'marquee') {
            if (!pointer.dragging && Math.hypot(e.clientX - pointer.startClientX, e.clientY - pointer.startClientY) < DRAG_THRESHOLD) {
                return;
            }
            pointer.dragging = true;
            canvasEl.classList.add('selecting-area');
            pointer.end = toWorld(e.clientX, e.clientY);
            drawMarquee(pointer);
            return;
        }
        if (pointer.mode === 'pan') {
            view.tx += e.clientX - pointer.lastX;
            view.ty += e.clientY - pointer.lastY;
            pointer.lastX = e.clientX;
            pointer.lastY = e.clientY;
            applyTransform();
            return;
        }
        if (!pointer.dragging) {
            if (Math.hypot(e.clientX - pointer.startX, e.clientY - pointer.startY) < DRAG_THRESHOLD) {
                return;
            }
            const info = index.get(pointer.id);
            if (!info || isCentral(info)) {
                // 中心トピックは移動できない。左ボタン操作でキャンバスのパンへ切り替えない。
                pointer = null;
                lastNodeDown = { id: null, time: 0, x: 0, y: 0 };
                if (svgEl.hasPointerCapture(e.pointerId)) {
                    svgEl.releasePointerCapture(e.pointerId);
                }
                return;
            }
            pointer.dragging = true;
            ghostEl.textContent = info.node.text || M.topics.empty;
            ghostEl.style.display = 'block';
            // ドラッグ中はトピック追加ボタンを隠す
            updateSelectionVisual();
        }
        const c = canvasSize();
        ghostEl.style.left = e.clientX - c.left + 12 + 'px';
        ghostEl.style.top = e.clientY - c.top + 12 + 'px';
        const w = toWorld(e.clientX, e.clientY);
        // トピックの上ならそのトピックへ。そうでなければ兄弟の列の範囲内かを調べ、範囲内なら並べ替え（兄弟がいなければ何もしない）
        const direct = findDropTarget(w.x, w.y, pointer.id);
        const slot = direct ? null : siblingSlotTarget(w.x, w.y, pointer.id);
        pointer.target = direct || (slot && slot !== 'stay' ? slot : null);
        pointer.stay = slot === 'stay';
        drawDropIndicator(pointer.target);
    });

/**
 * ポインタ操作を終了する。ドラッグなしのクリックはダブルクリック判定用に記録し、ドラッグはドロップ先へ移動する。
 * トピックの上でなくても兄弟の列の範囲内なら並べ替え（兄弟がいなければ何もしない）にし、
 * 列から離れた場所に落としたときだけ、ドロップ位置のフリートピックにする。
 * @param e - ポインタイベント。Esc キーによる中断では null。
 * @param cancelled - 中断なら true。移動もクリック記録も行わない。
 */
function endPointer(e: PointerEvent | null, cancelled: boolean): void {
    if (!pointer || (e && e.pointerId !== pointer.pointerId)) {
        return;
    }
    const p = pointer;
    pointer = null;
    canvasEl.classList.remove('panning');
    canvasEl.classList.remove('selecting-area');
    ghostEl.style.display = 'none';
    drawDropIndicator(null);
    if (svgEl.hasPointerCapture && e && svgEl.hasPointerCapture(e.pointerId)) {
        svgEl.releasePointerCapture(e.pointerId);
    }
    if (p.mode === 'marquee') {
        if (p.dragging) {
            lastBlankDown = { time: 0, x: 0, y: 0 };
        }
        if (!cancelled) {
            if (p.dragging) {
                const x1 = Math.min(p.start.x, p.end.x), x2 = Math.max(p.start.x, p.end.x);
                const y1 = Math.min(p.start.y, p.end.y), y2 = Math.max(p.start.y, p.end.y);
                const hits = [...layout.values()].filter((item) => item.x < x2 && item.x + item.w > x1 && item.y < y2 && item.y + item.h > y1).map((item) => item.node.id);
                if (hits.length) selectMany(p.additive ? [...new Set([...selectedIds(), ...hits])] : hits);
                else if (!p.additive) select(null);
            } else if (!p.additive) {
                // 背景の単クリックは既存の選択解除として扱い、範囲選択にはしない。
                select(null);
            }
        }
        updateSelectionVisual();
        return;
    }
    if (!cancelled && p.mode === 'node' && !p.dragging && e) {
        if (p.previewImage) {
            lastNodeDown = { id: null, time: 0, x: 0, y: 0 };
            if (Math.hypot(e.clientX - p.startX, e.clientY - p.startY) < DRAG_THRESHOLD) openImagePreview(p.id);
            return;
        }
        // クリック完了を記録 (ダブルクリック判定用)
        lastNodeDown = { id: p.id, time: Date.now(), x: e.clientX, y: e.clientY };
    }
    if (!cancelled && p.mode === 'node' && p.dragging && p.target) {
        moveNode(p.id, p.target.id, p.target.zone);
    } else if (!cancelled && p.mode === 'node' && p.dragging && e && !p.stay) {
        // 兄弟の列から離れた場所へのドロップ: XMind と同じくフリートピックにする（フリートピックなら位置を変える）
        moveToFloating(p.id, toWorld(e.clientX, e.clientY));
    } else if (p.mode === 'node' && p.dragging) {
        // 移動しなかったドラッグでは再描画されないため、隠したトピック追加ボタンを戻す
        updateSelectionVisual();
    }
}

/**
 * ドラッグ中は選択矩形だけの属性を更新し、文書と既存ノード表示は変更しない。
 * @param p - 選択開始点と現在点を持つポインター状態。
 */
function drawMarquee(p: MarqueePointer): void {
    const x = Math.min(p.start.x, p.end.x), y = Math.min(p.start.y, p.end.y);
    if (!marqueeRect) {
        marqueeRect = svg('rect', {
            class: 'selection-marquee', fill: theme().selection,
            'fill-opacity': 0.12, stroke: theme().selection, 'stroke-width': 1,
            'pointer-events': 'none'
        }, overlayLayer);
    }
    marqueeRect.setAttribute('x', String(x));
    marqueeRect.setAttribute('y', String(y));
    marqueeRect.setAttribute('width', String(Math.abs(p.end.x - p.start.x)));
    marqueeRect.setAttribute('height', String(Math.abs(p.end.y - p.start.y)));
}

svgEl.addEventListener('pointerup', (e) => {
    if (imageResize?.pointerId === e.pointerId) {
        updateImageResize(e);
        finishImageResize(false);
    } else endPointer(e, false);
});
svgEl.addEventListener('pointercancel', (e) => {
    if (imageResize?.pointerId === e.pointerId) finishImageResize(true);
    else endPointer(e, true);
});
svgEl.addEventListener('lostpointercapture', (e) => {
    if (imageResize?.pointerId === e.pointerId) finishImageResize(true);
});

canvasEl.addEventListener('wheel',
    /**
     * Ctrl / Cmd 付きならポインタ位置を中心に拡大縮小し、それ以外はスクロール量だけ表示位置を動かす。
     * Shift 付きの縦スクロールは横方向として扱う。ページの既定スクロールを止めるため passive: false で登録する。
     * @param e - ホイールイベント。
     */
    (e) => {
        e.preventDefault();
        if (imageResize) return;
        if (e.ctrlKey || e.metaKey) {
            const c = canvasSize();
            const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? c.h : 1);
            zoomAt(Math.exp(-delta * 0.0008), e.clientX - c.left, e.clientY - c.top);
        } else {
            const k = e.deltaMode === 1 ? 16 : 1;
            view.tx -= (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * k;
            view.ty -= (e.shiftKey && !e.deltaX ? 0 : e.deltaY) * k;
            applyTransform();
        }
    }, { passive: false });

// ------------------------------------------------------------------
// キーボード
// ------------------------------------------------------------------
document.addEventListener('keydown',
    /**
 * キャンバスにフォーカスがあるときだけキー操作を処理する。入力欄・他の操作部品・IME 変換中は介入しない。
     * 処理したキーは preventDefault と stopPropagation を行い、VS Code の Webview が window で受けて
     * ワークベンチへ転送するキーボードショートカット（Ctrl+R、Ctrl+1、Ctrl+= など）と二重に動かないようにする。
     * 処理しないキー（Ctrl+Z / Ctrl+Y / Ctrl+S など）は従来どおり VS Code へ転送させる。
     * @param e - キーイベント。
     */
    (e) => {
        if (handleCanvasKey(e)) {
            e.preventDefault();
            e.stopPropagation();
        }
    });

/**
 * キャンバスがフォーカス中のキー操作を処理する。他のコントロールでは何も変更しない。
 * 文字キーや IME の最初のキーでは、選択中トピックの置き換え編集を開始する。
 * @param e - キーイベント。
 * @returns 処理した（既定動作と VS Code への転送を止めるべき）場合は true。IME の最初のキーは既定動作を残すため false。
 */
function handleCanvasKey(e: KeyboardEvent): boolean {
    if (!doc || editing || document.activeElement !== canvasEl || isTextInput(e.target) || e.isComposing) {
        return false;
    }
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key;
    if (imageResize) {
        if (key === 'Escape') finishImageResize(true);
        return true;
    }
    if (mod && !e.altKey && (key === 'f' || key === 'F')) {
        searchInput.focus();
        searchInput.select();
        return true;
    }
    if (key === 'Escape') {
        if (pointer) {
            endPointer(null, true);
        }
        if (relationshipSourceId) {
            setRelationshipSource(null);
        }
        closePopovers();
        // XMind と同じく、Esc でトピック追加ボタンを隠す
        addButtonsHidden = true;
        updateSelectionVisual();
        return true;
    }

    if (relationshipSourceId && !mod && !e.altKey && key === 'Enter') {
        if (selectedId && selectedId !== relationshipSourceId) finishRelationshipAt(selectedId);
        else setRelationshipSource(null);
        return true;
    }

    // 選択に依存しない操作
    if (mod && !e.altKey && (key === '+' || key === '=' || e.code === 'NumpadAdd')) {
        stepZoom(1);
        return true;
    }
    if (mod && !e.altKey && (key === '-' || e.code === 'NumpadSubtract')) {
        stepZoom(-1);
        return true;
    }
    if (mod && !e.altKey && (key === '0' || e.code === 'Numpad0')) {
        zoomCenter(1 / view.scale);
        return true;
    }
    if (mod && !e.shiftKey && !e.altKey && ((key === 'r' || key === 'R') || key === 'Home')) {
        goToCentralTopic();
        return true;
    }
    if (mod && !e.shiftKey && !e.altKey && (key === 'a' || key === 'A')) {
        selectMany([...layout.keys()]);
        return true;
    }

    if (!selectedId) {
        if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab', 'Enter'].includes(key) && !mod) {
            select(doc.root.id, true);
            return true;
        }
        return false;
    }
    const sel = selected();
    if (mod && e.shiftKey && !e.altKey && (key === 'a' || key === 'A')) {
        // 兄弟トピックをすべて選択する
        if (sel && sel.parent) {
            selectMany([sel.node.id, ...sel.container!.filter((c) => c !== sel.node && layout.has(c.id)).map((c) => c.id)]);
        }
        return true;
    }
    if (mod && e.altKey && !e.shiftKey && (key === 'a' || key === 'A' || e.code === 'KeyA')) {
        // 表示中の子トピックをすべて選択する
        if (sel && !sel.node.collapsed) {
            selectMany(sel.node.children.filter((c) => layout.has(c.id)).map((c) => c.id));
        }
        return true;
    }
    if (key === 'Tab' && !mod) {
        if (e.shiftKey) {
            addSibling(false);
        } else {
            addChild();
        }
        return true;
    }
    if (key === 'Insert' && !mod && !e.shiftKey && !e.altKey) {
        addChild();
        return true;
    }
    if (key === 'Enter' && mod && !e.altKey && !e.shiftKey) {
        insertParent();
        return true;
    }
    if (key === 'Enter' && !mod && !e.altKey) {
        addSibling(e.shiftKey);
        return true;
    }
    if ((key === 'Delete' || key === 'Backspace') && mod && !e.altKey) {
        deleteSelectedSingle();
        return true;
    }
    if ((key === 'Delete' || key === 'Backspace') && !mod) {
        deleteSelected();
        return true;
    }
    if (key === 'F2' && !mod) {
        startEdit(selectedId);
        return true;
    }
    if (key === ' ' && !mod) {
        // XMind と同じく、Space は既存テキストの末尾へ追記する
        startEdit(selectedId, undefined, 'end');
        return true;
    }
    if (key === 'F4' && !mod) {
        openNotePanel();
        noteText.focus();
        return true;
    }
    if (mod && (key === '/' || e.code === 'Slash')) {
        if (sel && sel.parent && sel.node.children.length) {
            toggleCollapse(selectedId);
        }
        return true;
    }
    if (!mod && !e.altKey && (key === '+' || key === '-' || key === '*' || key === '/')) {
        // XMind の展開 (+)・折りたたみ (-)・すべて展開 (*)・すべて折りたたみ (/)
        foldSelected(key === '+' ? 'expand' : key === '-' ? 'collapse' : key === '*' ? 'expandAll' : 'collapseAll');
        return true;
    }
    if (e.altKey && !mod && (key === 'ArrowUp' || key === 'ArrowDown')) {
        moveAmongSiblings(key === 'ArrowUp' ? -1 : 1);
        return true;
    }
    if (e.altKey && !mod && doc.layout === 'org' && (key === 'ArrowLeft' || key === 'ArrowRight')) {
        moveAmongSiblings(key === 'ArrowLeft' ? -1 : 1);
        return true;
    }
    if (key.startsWith('Arrow') && !mod && !e.altKey) {
        navigate(key.slice(5).toLowerCase() as Direction);
        return true;
    }
    if ((e.keyCode === 229 || key === 'Process') && !mod && !e.altKey) {
        // IME 有効時の最初のキー: 既定動作は止めず、テキスト欄へ同期的にフォーカスを移して変換を受ける
        startEdit(selectedId, '');
        return false;
    }
    if (key.length === 1 && !mod && !e.altKey && key !== ' ') {
        // 文字入力でそのまま編集を開始する (XMind と同様に置き換え)
        startEdit(selectedId, key);
        return true;
    }
    return false;
}

// webview 外 (タブの閉じるボタン、他のエディタ等) へフォーカスが移る際に入力途中の内容を反映する
window.addEventListener('blur', () => {
    if (imageResize) finishImageResize(true);
    syncEditDraft();
    flushNote();
    flushProps();
});
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
        syncEditDraft();
        flushNote();
        flushProps();
    }
});

// ------------------------------------------------------------------
// クリップボード
// ------------------------------------------------------------------
/**
 * キャンバス上でクリップボード操作を扱うかを判定する。編集中や入力欄では既定の動作に任せる。
 * @param e - クリップボードイベント。
 * @returns 扱う場合は true。
 */
function clipboardAllowed(e: ClipboardEvent): boolean {
    return !!(doc && !editing && !imagePreview.open && !isTextInput(e.target) && selectedId);
}

/**
 * コピー・切り取りの対象を返す。XMind と同じく選択中のすべてのトピックを対象にし、
 * 選択中の別のトピック（中心トピックを含む）の子孫は、その祖先の部分木に含まれるため除く。
 * @returns 対象の位置。文書内の順（index の登録順は木の前順）に並べる。
 */
function clipboardEntries(): IndexEntry[] {
    const entries = selectedEntries();
    const top = entries.filter((e) => !entries.some((o) => o !== e && isDescendantOrSelf(o.node.id, e.node.id)));
    const order = [...index.keys()];
    return top.sort((a, b) => order.indexOf(a.node.id) - order.indexOf(b.node.id));
}

/**
 * トピックをクリップボードへ書き込み、構造（メモ・スタイル等）も内部に保持する。
 * @param e - クリップボードイベント。
 * @param entries - 書き込むトピックの位置。
 */
function writeClipboard(e: ClipboardEvent, entries: IndexEntry[]): void {
    const text = entries.map((en) => toOutline(en.node, 0)).join('\n');
    clipboard = { text, nodes: entries.map((en) => JSON.parse(JSON.stringify(en.node)) as Topic) };
    e.clipboardData!.setData('text/plain', text);
    e.preventDefault();
}

document.addEventListener('copy',
    /**
     * 選択中のトピックを子孫ごとインデント付きテキストとしてコピーし、構造も内部に保持する。
     * @param e - クリップボードイベント。
     */
    (e) => {
        if (!clipboardAllowed(e)) {
            return;
        }
        writeClipboard(e, clipboardEntries());
    });

document.addEventListener('cut',
    /**
     * 選択中のトピックをコピーしてから削除する。中心トピックを含む場合は切り取らない（中心トピックは削除できないため）。
     * @param e - クリップボードイベント。
     */
    (e) => {
        if (!clipboardAllowed(e)) {
            return;
        }
        const entries = clipboardEntries();
        if (entries.some((en) => isCentral(en))) {
            return;
        }
        writeClipboard(e, entries);
        // 主選択を先頭にして、削除後の選択を主選択の位置から決める
        entries.sort((a, b) => (a.node.id === selectedId ? -1 : b.node.id === selectedId ? 1 : 0));
        deleteTopics(entries);
    });

/**
 * クリップボードの画像を PNG に変換して貼り付け時のトピックに保存する。
 * @param file - クリップボードのラスター画像。
 * @param target - 貼り付け開始時に選択していたトピック。
 * @param failureMessage - 読み込めなかったときに表示する文言。既定は貼り付け用、ファイル選択からは挿入用を渡す。
 */
async function pasteTopicImage(file: File, target: Topic, failureMessage: string = M.errors.imagePasteFailed): Promise<void> {
    const currentDoc = doc;
    try {
        if (file.size > 20 * 1024 * 1024 || !/^image\/(png|jpeg|webp|gif|bmp)$/.test(file.type)) {
            throw new Error('Unsupported image');
        }
        const bitmap = await createImageBitmap(file);
        let image: TopicImage;
        try {
            const ratio = Math.min(1, MAX_TOPIC_IMAGE_SIZE / bitmap.width, MAX_TOPIC_IMAGE_SIZE / bitmap.height);
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(bitmap.width * ratio));
            canvas.height = Math.max(1, Math.round(bitmap.height * ratio));
            const context = canvas.getContext('2d');
            if (!context) throw new Error('Canvas unavailable');
            context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            image = { data: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height };
        } finally {
            bitmap.close();
        }
        // 読み込み中に対象が削除・再読み込みされた場合は別トピックへ貼り付けない。
        if (doc !== currentDoc || index.get(target.id)?.node !== target) return;
        if (!isTopicImage(image)) throw new Error('Invalid image data');
        target.image = image;
        commit();
        if (selectedId === target.id) ensureVisible(target.id);
    } catch {
        vscode.postMessage({ type: 'error', message: failureMessage });
    }
}

document.addEventListener('paste',
    /**
     * 画像は主選択の中に埋め込み、テキストは主選択の子として貼り付ける。
     * 直前にコピーしたトピックと同じテキストなら構造（メモ・スタイル等）ごと複製し、それ以外はインデント付きテキストとして取り込む。
     * @param e - クリップボードイベント。
     */
    (e) => {
        if (!clipboardAllowed(e)) {
            return;
        }
        const data = e.clipboardData;
        const target = selected();
        if (!data || !target) return;
        const imageItem = Array.from(data.items).find((item) => item.kind === 'file' && item.type.startsWith('image/'));
        const imageFile = imageItem?.getAsFile() || Array.from(data.files).find((file) => file.type.startsWith('image/'));
        if (imageItem || imageFile) {
            e.preventDefault();
            if (imageFile) void pasteTopicImage(imageFile, target.node);
            else vscode.postMessage({ type: 'error', message: M.errors.imagePasteFailed });
            return;
        }
        const text = data.getData('text/plain');
        let nodes: Topic[];
        if (clipboard && (text === clipboard.text || !text) && data.types.includes('text/plain')) {
            nodes = clipboard.nodes.map(cloneWithNewIds);
            // フリートピックをコピーした場合も、貼り付け先は木の中なので位置は持たせない
            nodes.forEach((n) => delete n.position);
        } else if (text) {
            nodes = parseOutline(text);
        } else {
            return;
        }
        if (!nodes.length) {
            return;
        }
        e.preventDefault();
        const sel = selected()!;
        sel.node.children.push(...nodes);
        sel.node.collapsed = false;
        setSingleSelection(nodes[0].id);
        commit();
        ensureVisible(nodes[0].id);
    });

// ------------------------------------------------------------------
// ツールバー
// ------------------------------------------------------------------
applyStaticTexts();

for (const key of Object.keys(THEMES) as ThemeId[]) {
    const opt = document.createElement('option');
    opt.value = key;
    opt.textContent = M.themes[key];
    selTheme.appendChild(opt);
}

/**
 * index.html の data-i18n（本文）・data-i18n-title（ツールチップ）・data-i18n-placeholder（入力欄の案内）・
 * data-i18n-label（ARIA ラベル）に
 * 書かれた辞書キー（`toolbar.addChild` のようなドット区切り）の文言を入れる。辞書にないキーの要素は変更しない。
 */
function applyStaticTexts(): void {
    /**
     * ドット区切りのキーで辞書を辿る。
     * @param key - 辞書キー。
     * @returns 文言。見つからない、または文字列でない場合は undefined。
     */
    const lookup = (key: string): string | undefined => {
        let value: unknown = M;
        for (const part of key.split('.')) {
            if (!value || typeof value !== 'object') {
                return undefined;
            }
            value = (value as Record<string, unknown>)[part];
        }
        return typeof value === 'string' ? value : undefined;
    };
    for (const el of document.querySelectorAll<HTMLElement>('[data-i18n]')) {
        const text = lookup(el.dataset.i18n!);
        if (text !== undefined) {
            el.textContent = text;
        }
    }
    for (const el of document.querySelectorAll<HTMLElement>('[data-i18n-title]')) {
        const text = lookup(el.dataset.i18nTitle!);
        if (text !== undefined) {
            el.title = text;
        }
    }
    for (const el of document.querySelectorAll<HTMLTextAreaElement>('[data-i18n-placeholder]')) {
        const text = lookup(el.dataset.i18nPlaceholder!);
        if (text !== undefined) {
            el.placeholder = text;
        }
    }
    for (const el of document.querySelectorAll<HTMLElement>('[data-i18n-label]')) {
        const text = lookup(el.dataset.i18nLabel!);
        if (text !== undefined) {
            el.setAttribute('aria-label', text);
        }
    }
}

/**
 * ツールバーと書式バーのアイコン（16px の線画）。currentColor で描くため、VS Code のテーマの文字色に従う。
 * キーは HTML の data-icon の値。中身は固定の文字列で、利用者の入力を含まない。
 */
const ICONS: Record<string, string> = {
    undo: '<path d="M6 3 3 6l3 3"/><path d="M3 6h6.5a3.5 3.5 0 0 1 0 7H6"/>',
    redo: '<path d="m10 3 3 3-3 3"/><path d="M13 6H6.5a3.5 3.5 0 0 0 0 7H10"/>',
    child: '<rect x="1.5" y="5" width="6.5" height="6" rx="1.5"/><path d="M8 8h2.5"/><path d="M13 5.5v5M10.5 8h5"/>',
    sibling: '<rect x="3.5" y="1.5" width="9" height="5" rx="1.5"/><path d="M8 6.5v2"/><path d="M8 10v5M5.5 12.5h5"/>',
    parent: '<rect x="3.5" y="9.5" width="9" height="5" rx="1.5"/><path d="M8 9.5v-2"/><path d="M8 1v5M5.5 3.5h5"/>',
    floating: '<rect x="1.5" y="5" width="9" height="6.5" rx="1.5" stroke-dasharray="2 1.6"/><path d="M13 1.5v5M10.5 4h5"/>',
    del: '<path d="M2.5 4.5h11M6 4.5V2.5h4v2M4 4.5l.8 9.5h6.4l.8-9.5"/>',
    rel: '<path d="M2.5 12.5C3.5 6 9 3.5 13 5.5"/><path d="m10.2 3.6 2.8 1.9-1.6 2.9"/>',
    boundary: '<rect x="1.5" y="2.5" width="13" height="11" rx="3" stroke-dasharray="2.4 1.8"/>',
    summary: '<path d="M4 2c2 0 2 1.2 2 3v1.2C6 7.3 6.6 8 7.8 8 6.6 8 6 8.7 6 9.8V11c0 1.8 0 3-2 3"/><path d="M10 8h4.5"/>',
    label: '<path d="M1.5 3.5h6.5l6 4.5-6 4.5H1.5z"/><circle cx="5" cy="8" r="1.1"/>',
    link: '<path d="M6.8 9.2a3 3 0 0 0 4.3 0l2-2a3 3 0 0 0-4.3-4.3l-.9.9"/><path d="M9.2 6.8a3 3 0 0 0-4.3 0l-2 2a3 3 0 0 0 4.3 4.3l.9-.9"/>',
    note: '<rect x="2.5" y="1.5" width="11" height="13" rx="1.5"/><path d="M5 5h6M5 8h6M5 11h3.5"/>',
    image: '<rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><circle cx="5.5" cy="6" r="1.2"/><path d="m2 12 4-4 3 3 2-2 3.5 3.5"/>',
    textColor: '<path d="M4 12 8 2.5 12 12M5.5 8.5h5"/>',
    search: '<circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 4 4"/>',
    next: '<path d="m6 3.5 4.5 4.5L6 12.5"/>',
    exp: '<path d="M8 2v8.5M5 7.5l3 3 3-3"/><path d="M2.5 11v3h11v-3"/>',
    panel: '<rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M6 2.5v11"/>',
    fit: '<path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4"/>',
    layout: '<rect x="6" y="6" width="4" height="4" rx="1"/><path d="M10 8h2.5M6 8H3.5"/><rect x="12.5" y="6" width="2.5" height="4" rx=".8"/><rect x="1" y="6" width="2.5" height="4" rx=".8"/>',
    theme: '<circle cx="8" cy="8" r="6"/><path d="M8 2a6 6 0 0 0 0 12z" fill="currentColor"/>',
    minus: '<path d="M3.5 8h9"/>',
    plus: '<path d="M3.5 8h9M8 3.5v9"/>'
};

/**
 * data-icon を持つ要素の先頭に、対応する SVG アイコンを入れる。ラベル付きボタンでは文字の前に置く。
 * 未知のアイコン名は何もしない。初期化時に 1 回だけ呼ぶ。
 */
function applyIcons(): void {
    for (const el of document.querySelectorAll<HTMLElement>('[data-icon]')) {
        const body = ICONS[el.dataset.icon!];
        if (body) {
            el.insertAdjacentHTML('afterbegin', '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" '
                + 'stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + body + '</svg>');
        }
    }
}

/** プロパティ入力を保存して開閉状態を記録し、キャンバス幅の変化後も同じマップ位置を保つ。 */
function setPropertiesVisible(visible: boolean): void {
    if (propertiesVisible === visible) {
        return;
    }
    const previousCanvasWidth = canvasSize().w;
    flushProps();
    propertiesVisible = visible;
    updatePropertyPanel();
    // 開閉でキャンバス中央が動く分だけパン位置を補正し、表示対象の中心を維持する。
    view.tx += (canvasSize().w - previousCanvasWidth) / 2;
    applyTransform();
}

applyIcons();

/**
 * ツールバーのボタンにクリック処理を登録する。処理後はキャンバスへフォーカスを戻す。
 * ポップオーバーを開くボタンと、入力欄・編集欄へフォーカスが移った場合は戻さない。
 * @param id - ボタンの ID。
 * @param fn - クリック時の処理。
 */
function onClick(id: string, fn: (e: MouseEvent) => void): void {
    $(id).addEventListener('click', (e) => {
        fn(e);
        if (!isTextInput(document.activeElement) && !editing && id !== 'btn-style') {
            canvasEl.focus();
        }
    });
}

onClick('btn-add-child', addChild);
onClick('btn-add-sibling', () => addSibling(false));
onClick('btn-add-parent', insertParent);
onClick('btn-add-floating', () => {
    // 画面の中央より少し右下に作り、中心付近のトピックと重なりにくくする
    const c = canvasSize();
    createFloatingTopic(toWorld(c.left + c.w * 0.6, c.top + c.h * 0.65));
});
onClick('btn-delete', deleteSelected);
onClick('btn-boundary', () => editGroupAnnotation('boundaries'));
onClick('btn-summary', () => editGroupAnnotation('summaries'));
onClick('btn-relationship', startOrEditRelationship);
onClick('btn-label', () => editTopicDetail('label'));
onClick('btn-link', () => editTopicDetail('link'));
onClick('btn-search-next', findNext);
searchInput.setAttribute('aria-label', M.toolbar.search);
searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
        e.preventDefault();
        findNext();
    } else if (e.key === 'Escape') {
        searchInput.value = '';
        canvasEl.focus();
    }
});
onClick('btn-undo', () => vscode.postMessage({ type: 'undo' }));
onClick('btn-redo', () => vscode.postMessage({ type: 'redo' }));
onClick('btn-zoom-in', () => stepZoom(1));
onClick('btn-zoom-out', () => stepZoom(-1));
onClick('btn-fit', () => fitView(false));
/** 書き出し形式のメニュー。 */
const exportMenu = $('popover-export');

/**
 * 書き出し形式のメニューを開閉する。開くときはボタンの下に、画面内へ収めて表示する。
 * @param open - 開くなら true、閉じるなら false。
 */
function setExportMenu(open: boolean): void {
    exportMenu.hidden = !open;
    $('btn-export').setAttribute('aria-expanded', String(open));
    if (open) {
        const r = $('btn-export').getBoundingClientRect();
        exportMenu.style.left = Math.max(4, Math.min(r.left, window.innerWidth - exportMenu.offsetWidth - 4)) + 'px';
        exportMenu.style.top = r.bottom + 4 + 'px';
        // キーボードでもすぐ選べるよう、先頭の項目へフォーカスを移す
        exportMenu.querySelector<HTMLButtonElement>('button')!.focus();
    }
}

exportMenu.addEventListener('keydown',
    /**
     * 書き出しメニューのキー操作。上下キーで項目を移動し、Esc で閉じて書き出しボタンへフォーカスを戻す。
     * メニュー内のキーはキャンバスの操作に使わせないため、処理したキーは伝播を止める。
     * @param e - キーイベント。
     */
    (e) => {
        const items = Array.from(exportMenu.querySelectorAll<HTMLButtonElement>('button'));
        const i = items.indexOf(document.activeElement as HTMLButtonElement);
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            const next = (i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
            items[next].focus();
        } else if (e.key === 'Escape') {
            setExportMenu(false);
            $('btn-export').focus();
        } else {
            return;
        }
        e.preventDefault();
        e.stopPropagation();
    });

$('toolbar').addEventListener('wheel',
    /**
     * 幅が足りずツールバーが横にあふれているとき、縦のホイールで横にスクロールできるようにする。
     * 横のホイール（トラックパッド）はブラウザの既定の動作に任せる。
     * @param e - ホイールイベント。
     */
    (e) => {
        const tb = e.currentTarget as HTMLElement;
        if (tb.scrollWidth > tb.clientWidth && !e.deltaX && e.deltaY) {
            tb.scrollLeft += e.deltaY;
            e.preventDefault();
        }
    }, { passive: false });

/**
 * ツールバーが入りきらないときに文字のラベルを隠すボタンの順（先頭から隠す）。
 * 元に戻す・次へ・全体表示のようにアイコンの意味が広く知られているボタンと、選択中のトピックの横の書式バーからも
 * 同じ操作ができるメモ・画像・ラベル・リンクを先に隠し、削除はその次とする。
 * トピックの追加・注釈・エクスポート・プロパティのようにアイコンだけでは分かりにくいボタンのラベルは最後まで残す。
 * ここにないボタン（拡大・縮小）はもともとアイコンだけで表示する。
 */
const TOOLBAR_LABEL_COLLAPSE_ORDER: readonly string[] = [
    'btn-undo', 'btn-redo', 'btn-search-next', 'btn-fit', 'btn-note', 'btn-image', 'btn-label', 'btn-link', 'btn-delete',
    'btn-properties', 'btn-export', 'btn-add-floating', 'btn-add-parent', 'btn-relationship', 'btn-boundary',
    'btn-summary', 'btn-add-sibling', 'btn-add-child'
];

/**
 * ツールバーの幅に合わせてラベルの表示を決める。いったんすべてのラベルを表示し、横にあふれている間だけ
 * TOOLBAR_LABEL_COLLAPSE_ORDER の順に tb-compact を付けてラベルを隠す。最後に隠したラベルが大きいと余白が残るため、
 * 隠したボタンを重要なもの（順の後ろ）から 1 つずつ戻し、あふれるものだけ隠し直して、空いた幅にラベルを戻す。
 * すべて隠してもあふれる場合は、従来どおり横スクロールで残りを表示する。
 * ラベルは見えなくするだけで読み上げ名として残り、ツールチップも変わらない。
 * 判定のためにレイアウトを最大でボタン数の 2 倍だけ読み直すが、呼ぶのはツールバーの幅が変わったときだけである。
 */
function fitToolbarLabels(): void {
    const tb = $('toolbar');
    const fits = (): boolean => tb.scrollWidth <= tb.clientWidth;
    const buttons = TOOLBAR_LABEL_COLLAPSE_ORDER
        .map((id) => document.getElementById(id))
        .filter((el): el is HTMLElement => el !== null);
    for (const button of buttons) {
        button.classList.remove('tb-compact');
    }
    const collapsed: HTMLElement[] = [];
    for (const button of buttons) {
        if (fits()) {
            break;
        }
        button.classList.add('tb-compact');
        collapsed.push(button);
    }
    if (!fits()) {
        return;
    }
    for (const button of collapsed.reverse()) {
        button.classList.remove('tb-compact');
        if (!fits()) {
            button.classList.add('tb-compact');
        }
    }
}

/**
 * ツールバーの幅が変わるたびにラベルの表示を決め直す（監視の開始時にも 1 回呼ばれる）。
 * ラベルの表示を変えてもツールバー自身の大きさは変わらないため、監視の呼び出しが連鎖することはない。
 * Webview の寿命と同じ間だけ監視し、明示的な解除はしない。
 */
new ResizeObserver(() => fitToolbarLabels()).observe($('toolbar'));

$('btn-export').addEventListener('click', () => setExportMenu(exportMenu.hidden !== false));
onClick('btn-export-png', () => {
    setExportMenu(false);
    exportImage('png');
});
onClick('btn-export-svg', () => {
    setExportMenu(false);
    exportImage('svg');
});
onClick('btn-export-drawio', () => {
    setExportMenu(false);
    exportImage('drawio');
});
onClick('btn-export-markdown', () => {
    setExportMenu(false);
    if (!doc || !commitAnnotationEdit()) return;
    if (editing) commitEdit();
    flushNote();
    flushProps();
    vscode.postMessage({ type: 'exportMarkdown' });
});
for (const el of document.querySelectorAll<HTMLButtonElement>('#context-bar [data-proxy]')) {
    // 書式バーのメモ・ラベル・リンク・画像は、ツールバーの同じボタンと同じ処理にする
    el.addEventListener('click', () => $<HTMLButtonElement>(el.dataset.proxy!).click());
}
$('ctx-color').addEventListener('click', (e) => togglePopover(stylePopover, e.currentTarget as HTMLElement, buildStylePopover));
onClick('btn-note', () => {
    if (notePanel.hidden) {
        openNotePanel();
    } else {
        closeNotePanel();
    }
});
onClick('btn-note-close', closeNotePanel);

const imageFileInput = $<HTMLInputElement>('image-file');
/**
 * 画像ボタンを押したときの主選択。ファイル選択中に選択が変わっても、押したときのトピックへ挿入する。
 * ファイル選択をキャンセルすると change が発生せず値が残るが、次にボタンを押したときに上書きするため挿入には使われない。
 */
let imageInsertTarget: Topic | null = null;
onClick('btn-image', () => {
    const sel = selected();
    if (!sel) return;
    imageInsertTarget = sel.node;
    // 同じファイルを続けて選んでも change が発生するよう、前回の選択を消してから開く
    imageFileInput.value = '';
    imageFileInput.click();
});
imageFileInput.addEventListener('change', () => {
    const file = imageFileInput.files?.[0];
    const target = imageInsertTarget;
    imageInsertTarget = null;
    imageFileInput.value = '';
    if (file && target) void pasteTopicImage(file, target, M.errors.imageInsertFailed);
    canvasEl.focus();
});
onClick('btn-style', (e) => togglePopover(stylePopover, e.currentTarget as HTMLElement, buildStylePopover));
onClick('btn-open-text', () => vscode.postMessage({ type: 'openAsText' }));

selLayout.addEventListener('change', () => {
    setLayout(selLayout.value);
    canvasEl.focus();
});
selTheme.addEventListener('change', () => {
    setTheme(selTheme.value);
    canvasEl.focus();
});

/**
 * 選択状態に応じてツールバーの有効・無効と選択欄の値を更新し、開いているポップオーバーを作り直す。
 * 選択が外れた場合はポップオーバーを閉じる。
 */
function updateToolbar(): void {
    const sel = selected();
    const hasSel = !!sel;
    // 複数選択時は、中心トピック以外が 1 つでも含まれていれば削除できる
    const canDelete = selectedEntries().some((e) => !isCentral(e));
    $<HTMLButtonElement>('btn-add-child').disabled = !hasSel;
    $<HTMLButtonElement>('btn-add-sibling').disabled = !hasSel;
    $<HTMLButtonElement>('btn-add-parent').disabled = !hasSel || isCentral(sel);
    $<HTMLButtonElement>('btn-delete').disabled = !canDelete;
    $<HTMLButtonElement>('btn-style').disabled = !hasSel;
    $<HTMLButtonElement>('btn-boundary').disabled = !hasSel;
    $<HTMLButtonElement>('btn-summary').disabled = !hasSel;
    const relationshipButton = $<HTMLButtonElement>('btn-relationship');
    const relationshipSelectionCount = selectedIds().length;
    relationshipButton.disabled = relationshipSelectionCount < 1 || relationshipSelectionCount > 2;
    relationshipButton.setAttribute('aria-pressed', String(relationshipSourceId !== null));
    $<HTMLButtonElement>('btn-label').disabled = !hasSel;
    $<HTMLButtonElement>('btn-link').disabled = !hasSel;
    $<HTMLButtonElement>('btn-image').disabled = !hasSel;
    $('btn-note').classList.toggle('active', !notePanel.hidden);
    updatePropertyPanel();
    if (doc) {
        selLayout.value = doc.layout;
        selTheme.value = doc.theme;
    }
    if (!stylePopover.hidden) {
        if (hasSel) {
            buildStylePopover();
        } else {
            stylePopover.hidden = true;
        }
    }
}

// ---- ポップオーバー ----
/**
 * 開いているスタイルポップオーバーを閉じる。
 */
function closePopovers(): void {
    stylePopover.hidden = true;
}

/**
 * ポップオーバーの開閉を切り替える。開く場合は内容を作り、ボタンの下に画面内へ収めて表示する。
 * 未選択の場合は開かない。
 * @param pop - ポップオーバー。
 * @param anchor - 基準のボタン。
 * @param build - 内容を作る関数。
 */
function togglePopover(pop: HTMLElement, anchor: HTMLElement, build: () => void): void {
    const wasHidden = pop.hidden;
    closePopovers();
    if (!wasHidden || !selected()) {
        return;
    }
    build();
    pop.hidden = false;
    const r = anchor.getBoundingClientRect();
    const pw = pop.offsetWidth;
    pop.style.left = Math.max(4, Math.min(r.left, window.innerWidth - pw - 4)) + 'px';
    pop.style.top = r.bottom + 4 + 'px';
}

document.addEventListener('pointerdown',
    /**
     * ポップオーバーとその開閉ボタン以外を押したらポップオーバーを閉じる。
     * @param e - ポインタイベント。
     */
    (e) => {
        const target = e.target as Element;
        if (!target.closest('#popover-export') && !target.closest('#btn-export')) {
            setExportMenu(false);
        }
        if (target.closest('.popover') || target.closest('#btn-style') || target.closest('#ctx-color')) {
            return;
        }
        closePopovers();
    });

/**
 * 色見本の一覧（既定・見本色・任意の色）を作る。
 * @param title - 見出し。
 * @param key - 設定するスタイルのキー。
 * @param current - 現在の色。
 * @returns 一覧を含むフラグメント。
 */
function buildSwatchSection(title: string, key: 'fill' | 'color', current: unknown): DocumentFragment {
    const cur = typeof current === 'string' ? current : undefined;
    const frag = document.createDocumentFragment();
    const h = document.createElement('h4');
    h.textContent = title;
    frag.appendChild(h);
    const row = document.createElement('div');
    row.className = 'swatches';
    const reset = document.createElement('button');
    reset.className = 'swatch reset' + (!current ? ' current' : '');
    reset.textContent = M.style.reset;
    reset.title = M.style.resetTitle;
    reset.addEventListener('click', () => setStyle(key, null));
    row.appendChild(reset);
    for (const color of SWATCHES) {
        const b = document.createElement('button');
        b.className = 'swatch' + (cur && cur.toLowerCase() === color ? ' current' : '');
        b.style.background = color;
        b.title = color;
        b.addEventListener('click', () => setStyle(key, color));
        row.appendChild(b);
    }
    frag.appendChild(row);
    const custom = document.createElement('label');
    custom.className = 'custom-color';
    custom.textContent = M.style.custom;
    const input = document.createElement('input');
    input.type = 'color';
    input.value = isValidColor(current) ? current : '#ffffff';
    input.addEventListener('change', () => setStyle(key, input.value));
    custom.appendChild(input);
    frag.appendChild(custom);
    return frag;
}

/**
 * スタイルのポップオーバーの内容を選択中トピックに合わせて作り直す。
 */
function buildStylePopover(): void {
    const sel = selected();
    if (!sel) {
        return;
    }
    const style: TopicStyle = sel.node.style || {};
    stylePopover.textContent = '';
    stylePopover.appendChild(buildSwatchSection(M.style.fill, 'fill', style.fill));
    stylePopover.appendChild(buildSwatchSection(M.style.color, 'color', style.color));
}

// ---- メモ ----
/**
 * メモパネルを開く。
 */
function openNotePanel(): void {
    notePanel.hidden = false;
    updateNotePanel();
    updateToolbar();
    // メモパネルの分だけキャンバスが狭くなるため、書式バーを置き直す
    positionContextBar();
}

/**
 * 入力途中のメモを反映してからメモパネルを閉じる。
 */
function closeNotePanel(): void {
    flushNote();
    notePanel.hidden = true;
    updateToolbar();
    positionContextBar();
}

/**
 * メモパネルを選択中トピックに合わせる。対象が変わる場合は前の対象の入力途中のメモを先に反映する。
 * 入力中（フォーカスあり）の同じトピックでは、外部更新で入力欄の値を上書きしない。
 */
function updateNotePanel(): void {
    if (notePanel.hidden) {
        return;
    }
    const sel = selected();
    if (noteText.dataset.id && (!sel || noteText.dataset.id !== sel.node.id)) {
        flushNote();
    }
    if (!sel) {
        noteText.value = '';
        noteText.disabled = true;
        noteTitle.textContent = M.note.title;
        delete noteText.dataset.id;
        return;
    }
    noteText.disabled = false;
    noteTitle.textContent = format(M.note.titleFor, (sel.node.text || M.topics.empty).replace(/\n/g, ' '));
    if (noteText.dataset.id !== sel.node.id || document.activeElement !== noteText) {
        noteText.value = sel.node.note || '';
    }
    noteText.dataset.id = sel.node.id;
}

/**
 * デバウンス中のメモを直ちに文書へ反映する。空のメモはキーごと削除する。
 */
function flushNote(): void {
    if (noteTimer !== null) {
        clearTimeout(noteTimer);
    }
    noteTimer = null;
    const id = noteText.dataset.id;
    if (!id || !doc) {
        return;
    }
    const info = index.get(id);
    if (!info) {
        return;
    }
    const value = noteText.value;
    if ((info.node.note || '') !== value) {
        if (value) {
            info.node.note = value;
        } else {
            delete info.node.note;
        }
        commit();
    }
}

noteText.addEventListener('input', () => {
    if (noteTimer !== null) {
        clearTimeout(noteTimer);
    }
    noteTimer = setTimeout(flushNote, NOTE_DEBOUNCE_MS);
});
noteText.addEventListener('blur', flushNote);
noteText.addEventListener('keydown', (e) => {
    // メモ入力中の Ctrl+S は入力途中の内容を反映してから保存する
    if (isSaveKey(e)) {
        e.preventDefault();
        e.stopPropagation();
        requestSave();
    }
});

// ------------------------------------------------------------------
// プロパティパネル（左）
// ------------------------------------------------------------------
/** プロパティパネル。 */
const propPanel = $('prop-panel');
/** 未選択時の案内。 */
const propEmpty = $('prop-empty');
/** 複数選択時の案内。 */
const propMulti = $('prop-multi');
/** 選択中トピックの項目群。 */
const propFields = $('prop-fields');
/** テキストの入力欄。data-id に表示中トピックの ID を保持し、入力途中の内容の反映先を決める。 */
const propText = $<HTMLTextAreaElement>('prop-text');
/** メモの入力欄。 */
const propNote = $<HTMLTextAreaElement>('prop-note');
/** 塗り色の入力欄。 */
const propFill = $<HTMLInputElement>('prop-fill');
/** 文字色の入力欄。 */
const propColor = $<HTMLInputElement>('prop-color');
/** 折りたたみのチェックボックス。 */
const propCollapsed = $<HTMLInputElement>('prop-collapsed');
/** フリートピックの X 座標。 */
const propX = $<HTMLInputElement>('prop-x');
/** フリートピックの Y 座標。 */
const propY = $<HTMLInputElement>('prop-y');
/** テキスト・メモの反映のデバウンスタイマー。 */
let propTimer: ReturnType<typeof setTimeout> | null = null;
/** プロパティパネルを表示するか。保存済みの状態を復元し、未保存なら非表示にする。 */
let propertiesVisible = savedState.propertiesVisible === true;
/** パネル内で既知として扱い、「その他のプロパティ」に出さないトピックのキー。 */
// 旧形式 markers は読み書き互換のため既知キーに含めるが、編集 UI には表示しない。
const PROP_KNOWN_KEYS = ['id', 'text', 'label', 'link', 'position', 'markers', 'note', 'image', 'style', 'collapsed', 'children'];

/**
 * 表示位置とプロパティパネルの表示状態を保存する。Webview が再生成されたときに復元する。
 */
function saveState(): void {
    vscode.setState({ view: { scale: view.scale, tx: view.tx, ty: view.ty }, propertiesVisible });
}

/**
 * トピックの種類の表示名を返す。
 * @param e - トピックの位置。
 * @returns 中心・主・サブ・フリートピックのいずれかの表示名。
 */
function kindLabel(e: IndexEntry): string {
    if (isCentral(e)) {
        return M.props.kindCentral;
    }
    if (isFloatingRoot(e)) {
        return M.props.kindFloating;
    }
    return e.depth === 1 ? M.props.kindMain : M.props.kindSub;
}

/**
 * 色の項目（入力欄・値の表示・既定に戻すボタン）を現在の値に合わせる。
 * @param input - 色の入力欄。
 * @param value - 現在の値。`#rrggbb` 形式でなければテーマの色を使っているものとして扱う。
 */
function updateColorField(input: HTMLInputElement, value: unknown): void {
    const valid = isValidColor(value);
    if (document.activeElement !== input) {
        input.value = valid ? value.toLowerCase() : '#ffffff';
    }
    $(input.id + '-value').textContent = valid ? value : M.props.reset;
    $<HTMLButtonElement>(input.id + '-reset').disabled = !valid;
}

/**
 * プロパティパネルを選択中のトピック（複数選択時は最後に選択したトピック）に合わせる。
 * 表示するトピックが変わる場合は、前のトピックの入力途中のテキスト・メモを先に反映する。
 * フォーカスのある入力欄は、再描画で入力中の値を上書きしないよう更新しない。
 */
function updatePropertyPanel(): void {
    propPanel.hidden = !propertiesVisible;
    $('btn-properties').classList.toggle('active', propertiesVisible);
    $('btn-properties').setAttribute('aria-expanded', String(propertiesVisible));
    if (!propertiesVisible) {
        return;
    }
    const sel = selected();
    if (propText.dataset.id && (!sel || propText.dataset.id !== sel.node.id)) {
        flushProps();
    }
    const count = selectedIds().length;
    propEmpty.hidden = !!sel;
    propMulti.hidden = count < 2;
    propMulti.textContent = format(M.props.multi, count);
    propFields.hidden = !sel;
    if (!sel) {
        delete propText.dataset.id;
        return;
    }
    const n = sel.node;
    $<HTMLButtonElement>('prop-image-remove').disabled = !n.image;
    const same = propText.dataset.id === n.id;
    $('prop-kind').textContent = kindLabel(sel);
    if (!same || document.activeElement !== propText) {
        propText.value = n.text;
    }
    if (!same || document.activeElement !== propNote) {
        propNote.value = n.note || '';
    }
    propText.dataset.id = n.id;
    const style: TopicStyle = n.style || {};
    updateColorField(propFill, style.fill);
    updateColorField(propColor, style.color);
    propCollapsed.checked = !!n.collapsed;
    propCollapsed.disabled = isCentral(sel) || !n.children.length;
    const floatingRoot = isFloatingRoot(sel);
    $('prop-position-row').hidden = !floatingRoot;
    if (floatingRoot && n.position) {
        if (document.activeElement !== propX) {
            propX.value = String(Math.round(n.position.x));
        }
        if (document.activeElement !== propY) {
            propY.value = String(Math.round(n.position.y));
        }
    }
    $('prop-id').textContent = n.id;
    $('prop-children').textContent = String(n.children.length);
    $('prop-descendants').textContent = String(countDescendants(n));
    // ファイルに手書きされた未知のキーは保存時に保持するため、編集はせず内容だけを示す
    const extra: Record<string, unknown> = {};
    for (const k of Object.keys(n)) {
        if (!PROP_KNOWN_KEYS.includes(k)) {
            extra[k] = n[k];
        }
    }
    $('prop-extra-row').hidden = !Object.keys(extra).length;
    $('prop-extra').textContent = JSON.stringify(extra, null, 2);
}

/**
 * プロパティパネルで入力途中のテキストとメモを、表示中のトピックへ直ちに反映する。空のメモはキーごと削除する。
 */
function flushProps(): void {
    if (propTimer !== null) {
        clearTimeout(propTimer);
    }
    propTimer = null;
    const id = propText.dataset.id;
    if (!id || !doc) {
        return;
    }
    const info = index.get(id);
    if (!info) {
        return;
    }
    let changed = false;
    if (info.node.text !== propText.value) {
        info.node.text = propText.value;
        changed = true;
    }
    if ((info.node.note || '') !== propNote.value) {
        if (propNote.value) {
            info.node.note = propNote.value;
        } else {
            delete info.node.note;
        }
        changed = true;
    }
    if (changed) {
        commit();
    }
}

/**
 * プロパティパネルで表示中のトピックを返す。パネルの操作はこのトピック 1 つだけに適用する。
 * @returns トピックの位置。表示中のトピックがない場合は null。
 */
function propTarget(): IndexEntry | null {
    const id = propText.dataset.id;
    return id ? index.get(id) || null : null;
}

/**
 * 表示中のトピックの色を設定する。値が null なら削除し、スタイルが空になればキーごと削除する。
 * @param key - fill または color。
 * @param value - `#rrggbb` 形式の色、または null。
 */
function setPropColor(key: 'fill' | 'color', value: string | null): void {
    const target = propTarget();
    if (!target) {
        return;
    }
    const style: TopicStyle = Object.assign({}, target.node.style || {});
    if (value) {
        style[key] = value;
    } else {
        delete style[key];
    }
    if (Object.keys(style).length) {
        target.node.style = style;
    } else {
        delete target.node.style;
    }
    commit();
}

/**
 * 表示中のフリートピックの位置を入力欄の値にする。数値でない入力は無視する。
 */
function setPropPosition(): void {
    const target = propTarget();
    const x = Number(propX.value);
    const y = Number(propY.value);
    if (!target || !isFloatingRoot(target) || !Number.isFinite(x) || !Number.isFinite(y) || propX.value === '' || propY.value === '') {
        return;
    }
    target.node.position = { x, y };
    commit();
}

/**
 * テキスト・メモの入力を、入力のたびではなく一定時間後にまとめて反映する（メモパネルと同じデバウンス）。
 */
function schedulePropFlush(): void {
    if (propTimer !== null) {
        clearTimeout(propTimer);
    }
    propTimer = setTimeout(flushProps, NOTE_DEBOUNCE_MS);
}

for (const el of [propText, propNote]) {
    el.addEventListener('input', schedulePropFlush);
    el.addEventListener('blur', flushProps);
    el.addEventListener('keydown', (e) => {
        // 入力中の Ctrl+S は入力途中の内容を反映してから保存する
        if (isSaveKey(e)) {
            e.preventDefault();
            e.stopPropagation();
            requestSave();
        }
    });
}
propFill.addEventListener('change', () => setPropColor('fill', propFill.value));
propColor.addEventListener('change', () => setPropColor('color', propColor.value));
$('prop-fill-reset').addEventListener('click', () => setPropColor('fill', null));
$('prop-color-reset').addEventListener('click', () => setPropColor('color', null));
propCollapsed.addEventListener('change', () => {
    const target = propTarget();
    if (target && !!target.node.collapsed !== propCollapsed.checked) {
        toggleCollapse(target.node.id);
    }
});
/**
 * 指定トピックから画像だけを削除して文書へ反映する。
 * @param id - 画像を削除するトピック ID。
 */
function removeTopicImage(id: string): void {
    const target = index.get(id);
    if (!target?.node.image) return;
    delete target.node.image;
    commit();
}
onClick('prop-image-remove', () => {
    const target = propTarget();
    if (target) removeTopicImage(target.node.id);
});
propX.addEventListener('change', setPropPosition);
propY.addEventListener('change', setPropPosition);
onClick('btn-properties', () => {
    setPropertiesVisible(!propertiesVisible);
});
onClick('btn-properties-close', () => setPropertiesVisible(false));

// ------------------------------------------------------------------
// エクスポート
// ------------------------------------------------------------------
/**
 * 表示中のマインドマップを書き出し用の SVG テキストにする。折りたたみトグルは含めない。
 * @returns SVG テキストと画像の大きさ。
 */
function buildExportSvg(): { text: string; w: number; h: number } {
    const b = layoutBounds();
    const x = b.x - EXPORT_MARGIN;
    const y = b.y - EXPORT_MARGIN;
    const w = Math.ceil(b.w + EXPORT_MARGIN * 2);
    const h = Math.ceil(b.h + EXPORT_MARGIN * 2);
    const root = svg('svg', { width: w, height: h, viewBox: x + ' ' + y + ' ' + w + ' ' + h, version: '1.1' });
    svg('rect', { x, y, width: w, height: h, fill: theme().background }, root);
    drawEdges(svg('g', null, root));
    drawAnnotations(svg('g', null, root));
    const g = svg('g', null, root);
    for (const info of layout.values()) {
        drawNode(g, info, true);
    }
    return { text: new XMLSerializer().serializeToString(root), w, h };
}

/** draw.io の図で注釈の文字に使う大きさ（px）。画面の注釈（drawAnnotationText）と同じにする。 */
const DRAWIO_ANNOTATION_FONT_SIZE = 12;

/**
 * 表示中のマインドマップを draw.io で再編集できる図データ（mxfile XML）にする。
 * 座標は buildExportSvg の画像と同じ（外接矩形に EXPORT_MARGIN の余白を足した左上が原点）にし、draw.io で開いたときの見た目を合わせる。
 * トピックは角丸の箱（下線形状は下辺だけの線）、親子の線はトピックにつないだ線（組織図は直角、それ以外は曲線）、
 * ラベルは文字だけの図形、囲み枠は破線の角丸枠、要約は括弧の形の図形と文字、関連線は両端のトピックにつないだ破線にする。
 * メモは draw.io のツールチップ、リンクは draw.io のリンクとして持たせる。マーカーやメモのアイコンは図データに含めない。
 * draw.io はツールチップを HTML として表示するため、メモの改行は draw.io 上では 1 行にまとまる（ファイル内のメモの文字はそのまま残る）。
 * 図形 ID は種類の接頭辞と元の ID を「:」でつなぎ、接頭辞どうしの前方一致で ID が重ならないようにする。
 * @returns mxfile XML と、表示用 SVG。
 */
function buildDrawioExport(): { model: string; svgText: string } {
    const out = buildExportSvg();
    const b = layoutBounds();
    const ox = b.x - EXPORT_MARGIN;
    const oy = b.y - EXPORT_MARGIN;
    /**
     * マインドマップの座標を図の座標へ移す。
     * @param x - マインドマップの X 座標。
     * @param y - マインドマップの Y 座標。
     * @returns 図の座標。
     */
    const at = (x: number, y: number): Point => ({ x: x - ox, y: y - oy });
    const t = theme();
    const accent = t.annotation;
    const underlay: DrawioVertex[] = [];
    const edges: DrawioEdge[] = [];
    const vertices: DrawioVertex[] = [];
    /**
     * 注釈の文字だけの図形を作る。幅は画面と同じフォントで測る。
     * @param id - 図形 ID。
     * @param text - 文字。
     * @param x - 文字の基準 X 座標（マインドマップの座標）。
     * @param cy - 文字の中央の Y 座標。
     * @param anchor - start なら x を左端、middle なら中央にする。
     * @returns 文字の図形。
     */
    const annotationText = (id: string, text: string, x: number, cy: number, anchor: 'start' | 'middle'): DrawioVertex => {
        measureCtx.font = DRAWIO_ANNOTATION_FONT_SIZE + 'px ' + FONT_FAMILY;
        const w = Math.ceil(measureCtx.measureText(text).width) + 8;
        const h = DRAWIO_ANNOTATION_FONT_SIZE + 8;
        const p = at(anchor === 'middle' ? x - w / 2 : x - 4, cy - h / 2);
        return {
            id, text, x: p.x, y: p.y, w, h,
            style: `text;html=0;whiteSpace=nowrap;align=${anchor === 'middle' ? 'center' : 'left'};verticalAlign=middle;`
                + `fillColor=none;strokeColor=none;fontColor=${accent};fontSize=${DRAWIO_ANNOTATION_FONT_SIZE};`
        };
    };

    for (const item of doc!.boundaries || []) {
        const r = boundaryBoundsFor(item.topicIds);
        if (!r) continue;
        const p = at(r.x - 12, r.y - 12);
        underlay.push({
            id: 'boundary:' + item.id, text: '', x: p.x, y: p.y, w: r.w + 24, h: r.h + 24,
            style: `rounded=1;absoluteArcSize=1;arcSize=28;fillColor=none;strokeColor=${accent};strokeWidth=2;dashed=1;dashPattern=7 4;`
        });
        if (item.text) vertices.push(annotationText('boundary-text:' + item.id, item.text, r.x, r.y - 22, 'start'));
    }

    for (const info of layout.values()) {
        const id = 'topic:' + info.node.id;
        const p = at(info.x, info.y);
        const c = info.colors;
        const font = `fontColor=${c.text};fontSize=${info.ls.fontSize};fontStyle=${info.ls.fontWeight >= 600 ? 1 : 0};`;
        const style = info.shape === 'box'
            ? `rounded=1;absoluteArcSize=1;arcSize=${info.ls.radius * 2};whiteSpace=wrap;html=0;align=center;verticalAlign=middle;`
            + `fillColor=${c.fill};strokeColor=${c.stroke};strokeWidth=${c.stroke === 'none' ? 0 : 1.5};${font}`
            : `shape=partialRectangle;top=0;left=0;right=0;bottom=1;whiteSpace=wrap;html=0;align=center;verticalAlign=middle;`
            + `fillColor=none;strokeColor=${c.branch};strokeWidth=1.5;${font}`;
        vertices.push({
            id, text: info.node.text, x: p.x, y: p.y, w: info.w, h: info.h,
            style: info.node.image ? style + `verticalAlign=top;spacingTop=${info.ls.padY};` : style,
            tooltip: info.node.note || undefined, link: info.node.link || undefined
        });
        if (info.node.image && info.imageH) {
            vertices.push({
                id: 'image:' + info.node.id, parent: id, text: '',
                x: (info.w - info.imageW) / 2, y: info.ls.padY + info.textRowH + IMAGE_GAP,
                w: info.imageW, h: info.imageH,
                style: 'shape=image;imageAspect=0;image=data:image/png,' + info.node.image.data.slice('data:image/png;base64,'.length) + ';'
            });
        }
        if (info.node.label) {
            const fs = topicLabelFontSize(info);
            const w = Math.ceil(topicLabelWidth(info)) + 8;
            const lp = at(info.x + info.w / 2 - w / 2, info.y - TOPIC_LABEL_GAP - fs / 2 - (fs + 4) / 2);
            vertices.push({
                id: 'label:' + info.node.id, text: info.node.label, x: lp.x, y: lp.y, w, h: fs + 4,
                style: `text;html=0;whiteSpace=nowrap;align=center;verticalAlign=middle;fillColor=none;strokeColor=none;`
                    + `fontColor=${c.branch};fontSize=${fs};fontStyle=1;`
            });
        }
        for (const k of info.kids) {
            // 接続位置は画面の線と同じ点（parentAnchor・childAnchor）をトピックの幅・高さに対する割合で指定する
            const pa = parentAnchor(info, k.side);
            const ca = childAnchor(k);
            const pin = `exitX=${(pa.x - info.x) / info.w};exitY=${(pa.y - info.y) / info.h};exitDx=0;exitDy=0;`
                + `entryX=${(ca.x - k.x) / k.w};entryY=${(ca.y - k.y) / k.h};entryDx=0;entryDy=0;`;
            const line = `endArrow=none;html=0;strokeColor=${k.colors.branch};strokeWidth=${info.depth === 0 ? 2.5 : 1.5};${pin}`;
            if (doc!.layout === 'org') {
                const midY = pa.y + ORG_V_GAP / 2;
                edges.push({
                    id: 'edge:' + k.node.id, source: id, target: 'topic:' + k.node.id,
                    style: 'edgeStyle=orthogonalEdgeStyle;rounded=0;' + line, points: [at(pa.x, midY), at(ca.x, midY)]
                });
            } else {
                const mx = pa.x + (ca.x - pa.x) / 2;
                edges.push({
                    id: 'edge:' + k.node.id, source: id, target: 'topic:' + k.node.id,
                    style: 'curved=1;' + line, points: [at(mx, pa.y), at(mx, ca.y)]
                });
            }
        }
    }

    for (const item of doc!.summaries || []) {
        const r = boundsFor(item.topicIds);
        if (!r) continue;
        const bracket = summaryBracketGeometry(r);
        // 括弧は上・右・下の 3 辺だけを描く図形にする（画面の括弧と同じ形）
        const p = at(bracket.lineX - 8, bracket.topY);
        vertices.push({
            id: 'summary:' + item.id, text: '', x: p.x, y: p.y, w: 8, h: bracket.bottomY - bracket.topY,
            style: `shape=partialRectangle;left=0;top=1;right=1;bottom=1;fillColor=none;strokeColor=${accent};strokeWidth=2;`
        });
        if (item.text) vertices.push(annotationText('summary-text:' + item.id, item.text, bracket.labelX, r.y + r.h / 2, 'start'));
    }

    const relationships = doc!.relationships || [];
    const routes = relationshipRoutes(relationships);
    for (const [i, item] of relationships.entries()) {
        const route = routes[i];
        const from = layout.get(item.from);
        const to = layout.get(item.to);
        if (!route || !from || !to) continue;
        // 画面の経路（両端のトピックの上下左右いずれかの縁から出してレーンでつなぐ折れ線）の始点・終点を
        // トピック上の相対位置で接続位置にし、途中の曲がり角をすべて経由点にして同じ形にする
        const pts = pathPoints(route.path);
        if (pts.length < 2) continue;
        const first = pts[0];
        const last = pts[pts.length - 1];
        const pin = `exitX=${(first.x - from.x) / from.w};exitY=${(first.y - from.y) / from.h};exitDx=0;exitDy=0;`
            + `entryX=${(last.x - to.x) / to.w};entryY=${(last.y - to.y) / to.h};entryDx=0;entryDy=0;`;
        edges.push({
            id: 'relationship:' + item.id, text: item.text || '', source: 'topic:' + item.from, target: 'topic:' + item.to,
            style: `edgeStyle=none;rounded=0;endArrow=none;html=0;dashed=1;dashPattern=4 3;strokeColor=${t.relationship};strokeWidth=2;`
                + `fontColor=${t.relationship};fontSize=${DRAWIO_ANNOTATION_FONT_SIZE};labelBackgroundColor=${t.background};${pin}`,
            points: pts.slice(1, -1).map((q) => at(q.x, q.y))
        });
    }

    const model = buildDrawioModel(doc!.root.text.split('\n')[0] || 'Mind map', { underlay, edges, vertices },
        { width: out.w, height: out.h, background: t.background });
    return { model, svgText: out.text };
}

/**
 * 画像を生成して Host へ書き出しを依頼する。PNG は SVG を 2 倍の解像度で Canvas に描いて作る。
 * drawio は表示用の SVG に draw.io の図データを埋め込んだ `.drawio.svg` にする。
 * PNG の生成に失敗した場合は Host へエラーを送る。
 * @param imageFormat - 画像形式。
 */
function exportImage(imageFormat: 'png' | 'svg' | 'drawio'): void {
    if (!doc) {
        return;
    }
    if (imageFormat === 'drawio') {
        const drawio = buildDrawioExport();
        vscode.postMessage({
            type: 'export', format: 'drawio', data: '<?xml version="1.0" encoding="UTF-8"?>\n'
                + embedDrawioModel(drawio.svgText, drawio.model)
        });
        return;
    }
    const out = buildExportSvg();
    if (imageFormat === 'svg') {
        vscode.postMessage({ type: 'export', format: 'svg', data: '<?xml version="1.0" encoding="UTF-8"?>\n' + out.text });
        return;
    }
    const scale = 2;
    const img = new Image();
    img.onload = () => {
        try {
            const cv = document.createElement('canvas');
            cv.width = out.w * scale;
            cv.height = out.h * scale;
            const ctx = cv.getContext('2d')!;
            ctx.scale(scale, scale);
            ctx.drawImage(img, 0, 0, out.w, out.h);
            const dataUrl = cv.toDataURL('image/png');
            vscode.postMessage({ type: 'export', format: 'png', data: dataUrl.slice(dataUrl.indexOf(',') + 1) });
        } catch (err) {
            vscode.postMessage({ type: 'error', message: format(M.errors.pngFailedDetail, err) });
        }
    };
    img.onerror = () => {
        vscode.postMessage({ type: 'error', message: M.errors.pngFailed });
    };
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(out.text);
}

// ------------------------------------------------------------------
// 拡張機能との通信
// ------------------------------------------------------------------
/**
 * Host から受け取った文書テキストを読み込んで描画する。
 * 自分の編集と同じテキストは無視する。空のファイルは既定の内容で初期化して Host へ送る。
 * 解析に失敗した場合は編集状態を破棄し、テキストエディタで開き直す案内を表示する。
 * @param rawText - 文書テキスト。
 */
function loadText(rawText: string): void {
    // CRLF のファイルでも自分の編集と同一とみなせるよう改行を LF に統一して比較する
    const text = normalizeLineEndings(rawText);
    if (text === lastText) {
        return;
    }
    if (imageResize) finishImageResize(true);
    if (imagePreview.open) imagePreview.close();
    if (!text.trim()) {
        // 空ファイルは既定の内容で初期化する
        doc = createDefaultDoc({ central: M.topics.central, main: (n) => format(M.topics.mainNumbered, n) });
        errorOverlay.hidden = true;
        selectedId = doc.root.id;
        lastText = null;
        commit();
        return;
    }
    let parsed: MindmapDoc;
    try {
        parsed = normalizeDoc(JSON.parse(text));
    } catch (err) {
        lastText = text;
        doc = null;
        index = new Map();
        layout = new Map();
        if (noteTimer !== null) {
            clearTimeout(noteTimer);
        }
        noteTimer = null;
        delete noteText.dataset.id;
        if (propTimer !== null) {
            clearTimeout(propTimer);
        }
        propTimer = null;
        delete propText.dataset.id;
        updatePropertyPanel();
        cancelEdit();
        // 形式の誤りは表示言語の文言で、JSON の構文エラーは実行環境のメッセージで示す
        errorMessage.textContent = err instanceof MindmapFormatError
            ? M.errors[err.code]
            : String(err && (err as Error).message ? (err as Error).message : err);
        errorOverlay.hidden = false;
        return;
    }
    errorOverlay.hidden = true;
    lastText = text;
    doc = parsed;
    if (editing) {
        cancelEdit();
    }
    if (!selectedId) {
        selectedId = doc.root.id;
    }
    render();
}

window.addEventListener('message',
    /**
     * Host からのメッセージを受け取る。update 以外と形式が不正なものは無視する。
     * @param e - メッセージイベント。
     */
    (e: MessageEvent<HostToWebviewMessage | undefined>) => {
        const msg = e.data;
        if (msg && msg.type === 'update' && typeof msg.text === 'string') {
            loadText(msg.text);
        }
    });

window.addEventListener('resize', () => {
    if (editing) {
        positionEditor();
    }
    positionContextBar();
});

// 初回描画の前に保存済みのパネル表示状態を反映する。
updatePropertyPanel();
vscode.postMessage({ type: 'ready' });
