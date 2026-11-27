/**
 * @fileoverview マインドマップエディタの Webview 側。SVG による描画、レイアウト計算、キーボード・マウス操作、
 * メモ、スタイル、マーカー、クリップボード、画像書き出しを担当する。
 * 操作体系（キー割り当て、トピック追加ボタン、複数選択、編集開始時のカーソル位置）は XMind に合わせる。
 * 表示言語: Host が html 要素の lang 属性に入れた言語の辞書（shared/messages）で、HTML の data-i18n 要素と
 *           スクリプトが作る文言（テーマ名、マーカー名、ポップオーバー、新規トピックの既定テキスト、エラー）を表示する。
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
    type MindmapDoc,
    type ThemeId,
    type Topic,
    type TopicStyle,
    MindmapFormatError,
    cloneWithNewIds,
    countDescendants,
    createDefaultDoc,
    insertParentTopic,
    isThemeId,
    newNode,
    normalizeDoc,
    normalizeLineEndings,
    parseOutline,
    removeTopicKeepChildren,
    serializeDoc,
    setCollapsedDeep,
    toOutline
} from '../shared/model';
import { format, getMessages, type Messages } from '../shared/messages';
import type { HostToWebviewMessage, WebviewToHostMessage } from '../shared/protocol';

/** Webview が vscode.setState で保存する状態。Webview の再生成後も復元する。 */
interface WebviewState {
    /** パン・ズームの状態。 */
    view?: ViewTransform;
    /** 左のプロパティパネルを表示するか。未保存なら表示する。 */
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

/** テーマの配色。表示名は文言辞書の themes から引く。 */
interface Theme {
    /** キャンバスの背景色。 */
    background: string;
    /** 中心トピックの塗り色。 */
    rootFill: string;
    /** 中心トピックの文字色。 */
    rootText: string;
    /** 主トピックの塗り色。null の場合は枝の色で塗る。 */
    mainFill: string | null;
    /** 主トピックの文字色。 */
    mainText: string;
    /** 主トピックの枠線色。 */
    mainStroke: string;
    /** サブトピックの文字色。 */
    subText: string;
    /** 既定の枝の色。 */
    line: string;
    /** 主トピックごとに順番に割り当てる枝の色。null の場合は line を使う。 */
    branchColors: string[] | null;
    /** 選択枠とドロップ表示の色。 */
    selection: string;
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
    /** 表示する既知のマーカー ID。 */
    markers: string[];
    /** マーカー列の幅（px）。 */
    markersW: number;
    /** マーカー・テキスト・メモアイコンを並べた幅（px）。 */
    contentW: number;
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

/** トピック上で押下した後の状態。しきい値を超えて動かすとドラッグになる。 */
interface NodePointer {
    /** 操作の種類。 */
    mode: 'node';
    /** 押下したトピック ID。 */
    id: string;
    /** 押下時の X 座標。 */
    startX: number;
    /** 押下時の Y 座標。 */
    startY: number;
    /** ドラッグ中か。 */
    dragging: boolean;
    /** 現在のドロップ先。 */
    target: DropTarget | null;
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
const MAX_TEXT_WIDTH = 280;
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
/** 組織図での兄弟の横の間隔（px）。 */
const ORG_H_GAP = 22;
/** 組織図での親子の縦の間隔（px）。 */
const ORG_V_GAP = 46;
/** マーカーの大きさ（px）。 */
const MARKER_SIZE = 16;
/** マーカー同士・テキストとの間隔（px）。 */
const MARKER_GAP = 4;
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

/** テーマごとの配色。キーは shared の THEME_IDS と一致させる。 */
const THEMES: Record<ThemeId, Theme> = {
    classic: {
        background: '#ffffff',
        rootFill: '#2f5bd3',
        rootText: '#ffffff',
        mainFill: '#e8eefc',
        mainText: '#1c2950',
        mainStroke: '#2f5bd3',
        subText: '#2a2a2a',
        line: '#5f7fd6',
        branchColors: null,
        selection: '#f59e0b'
    },
    rainbow: {
        background: '#fbfbfd',
        rootFill: '#2d2f3a',
        rootText: '#ffffff',
        mainFill: null,
        mainText: '#ffffff',
        mainStroke: 'none',
        subText: '#2a2a2a',
        line: '#888888',
        branchColors: ['#e5534b', '#f08c2e', '#d4a40c', '#3fae5a', '#2b9ac8', '#5a6fd6', '#9a5bc4'],
        selection: '#2b9ac8'
    },
    business: {
        background: '#f6f5f2',
        rootFill: '#1f3a5f',
        rootText: '#ffffff',
        mainFill: '#ffffff',
        mainText: '#1f3a5f',
        mainStroke: '#1f3a5f',
        subText: '#333333',
        line: '#6b7c93',
        branchColors: null,
        selection: '#d9480f'
    },
    dark: {
        background: '#1f2128',
        rootFill: '#f2b134',
        rootText: '#1f2128',
        mainFill: '#2f3340',
        mainText: '#e8e8ea',
        mainStroke: '#f2b134',
        subText: '#d6d6da',
        line: '#8d93a8',
        branchColors: null,
        selection: '#4fc3f7'
    }
};

/** スタイルのポップオーバーに並べる色。小文字の `#rrggbb` で持ち、現在値との比較も小文字で行う。 */
const SWATCHES = [
    '#ffffff', '#f2f2f2', '#bfbfbf', '#595959', '#1a1a1a',
    '#fde2e1', '#ffe8cc', '#fff3bf', '#d3f9d8', '#d0ebff', '#e5dbff',
    '#e03131', '#f08c00', '#f2c200', '#2f9e44', '#1971c2', '#7048e8'
];

/** 優先度 1 から 6 のマーカー色。XMind の Ctrl+1 から Ctrl+6 に対応させるため 6 段階持つ。 */
const PRIORITY_COLORS = ['#e53935', '#fb8c00', '#1e88e5', '#43a047', '#8e24aa', '#6d4c41'];
/** Ctrl+数字で付けられる優先度の最大値。 */
const MAX_PRIORITY = PRIORITY_COLORS.length;
/**
 * マーカーの表示名を返す。優先度は番号を埋め込み、それ以外は ID をキーに辞書から引く。
 * @param id - マーカー ID（`グループ-値` 形式）。
 * @returns 表示名。辞書にない ID は ID をそのまま返す。
 */
function markerLabel(id: string): string {
    if (id.startsWith('priority-')) {
        return format(M.markers.priority, id.slice('priority-'.length));
    }
    const labels = M.markers as Record<string, string>;
    return labels[id] || id;
}

/** 既知のマーカー。ID は `グループ-値` 形式で、並び順は保存時の並び順にもなる。表示名は表示言語に合わせる。 */
const MARKER_DEFS = [
    { id: 'priority-1', label: markerLabel('priority-1') },
    { id: 'priority-2', label: markerLabel('priority-2') },
    { id: 'priority-3', label: markerLabel('priority-3') },
    { id: 'priority-4', label: markerLabel('priority-4') },
    { id: 'priority-5', label: markerLabel('priority-5') },
    { id: 'priority-6', label: markerLabel('priority-6') },
    { id: 'task-0', label: markerLabel('task-0') },
    { id: 'task-50', label: markerLabel('task-50') },
    { id: 'task-100', label: markerLabel('task-100') },
    { id: 'flag-red', label: markerLabel('flag-red') },
    { id: 'flag-orange', label: markerLabel('flag-orange') },
    { id: 'flag-green', label: markerLabel('flag-green') },
    { id: 'flag-blue', label: markerLabel('flag-blue') },
    { id: 'star-yellow', label: markerLabel('star-yellow') },
    { id: 'star-red', label: markerLabel('star-red') },
    { id: 'star-blue', label: markerLabel('star-blue') }
];
/** マーカーのグループ名。ポップオーバーの見出しに使う。 */
const MARKER_GROUP_LABELS: Record<string, string> = M.markerGroups;
/** 旗と星のマーカー色。 */
const MARKER_COLORS: Record<string, string> = {
    red: '#e53935',
    orange: '#fb8c00',
    green: '#43a047',
    blue: '#1e88e5',
    yellow: '#fbc02d'
};
/** 描画対象とするマーカー ID。未知の ID は保存時に保持するが描画しない。 */
const KNOWN_MARKERS = new Set(MARKER_DEFS.map((m) => m.id));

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
/** マーカーのポップオーバー。 */
const markerPopover = $('popover-marker');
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
/** 表示中トピック ID から配置情報への対応。 */
let layout = new Map<string, NodeLayout>();
/** 選択中のトピック ID。複数選択時は最後に操作したトピック（主選択）を指す。 */
let selectedId: string | null = null;
/** 主選択以外に追加で選択しているトピック ID（Ctrl / Shift+クリック、Ctrl+A など）。 */
let extraSelected = new Set<string>();
/** Esc でトピック追加ボタンを隠したか。選択が変わると再表示する（XMind と同じ）。 */
let addButtonsHidden = false;
/** テキスト編集中の状態。 */
let editing: EditingState | null = null;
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

/** ドラッグ・パンの状態。 */
let pointer: PanPointer | NodePointer | null = null;
/** 直前のクリック完了。 */
let lastNodeDown: LastNodeDown = { id: null, time: 0, x: 0, y: 0 };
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
    return (doc && THEMES[doc.theme]) || THEMES.classic;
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
 * 背景色に対して読みやすい文字色を返す。
 * @param hex - `#rrggbb` 形式の背景色。
 * @returns 明るい背景なら黒系、暗い背景なら白。形式が不正なら黒系。
 */
function contrastText(hex: string | undefined): string {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) {
        return '#1a1a1a';
    }
    const n = parseInt(m[1], 16);
    const r = (n >> 16) & 255;
    const g = (n >> 8) & 255;
    const b = n & 255;
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return lum > 0.6 ? '#1a1a1a' : '#ffffff';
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
    const markers = (node.markers || []).filter((m) => KNOWN_MARKERS.has(m));
    const markersW = markers.length * (MARKER_SIZE + MARKER_GAP);
    const noteW = node.note ? NOTE_ICON_SIZE + MARKER_GAP : 0;
    const contentW = markersW + textW + noteW;
    const contentH = Math.max(textH, markers.length || node.note ? MARKER_SIZE : 0);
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
        markers,
        markersW,
        contentW,
        w: Math.max(MIN_NODE_WIDTH, Math.ceil(contentW + ls.padX * 2)),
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
        info.shape = shapeOf(info);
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
            placeVertical(fi, pos.x - (fi.subW - fi.w) / 2, pos.y - fi.h / 2);
        } else {
            subtreeHeight(fi);
            placeHorizontal(fi, pos.x, pos.y - fi.subH / 2, 1);
        }
        /**
         * フリートピックの部分木に形状と色を設定する。
         * @param info - 配置情報。
         */
        const finish = (info: NodeLayout): void => {
            info.shape = shapeOf(info);
            info.colors = colorsOf(info, t);
            info.kids.forEach(finish);
        };
        finish(fi);
    });
    return result;
}

/**
 * 左右展開時の部分木の高さを計算し、subH と kidsH に設定する。
 * @param info - 起点の配置情報。
 * @returns 部分木の高さ。
 */
function subtreeHeight(info: NodeLayout): number {
    if (!info.kids.length) {
        info.subH = info.h;
        return info.subH;
    }
    let total = 0;
    for (const k of info.kids) {
        total += subtreeHeight(k);
    }
    total += V_GAP * (info.kids.length - 1);
    info.kidsH = total;
    info.subH = Math.max(info.h, total);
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
    info.y = top + (info.subH - info.h) / 2;
    if (!info.kids.length) {
        return;
    }
    const gap = info.depth === 0 ? ROOT_H_GAP : H_GAP;
    const childAnchor = side > 0 ? info.x + info.w + gap : info.x - gap;
    let y = top + (info.subH - info.kidsH) / 2;
    for (const k of info.kids) {
        placeHorizontal(k, childAnchor, y, side);
        y += k.subH + V_GAP;
    }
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
    const total = kids.reduce((s, k) => s + k.subH, 0);
    // 上から順に右側へ詰め、高さの半分を超えたら残りを左側へ
    const right: NodeLayout[] = [];
    const left: NodeLayout[] = [];
    let acc = 0;
    for (const k of kids) {
        if (right.length === 0 || acc + k.subH / 2 <= total / 2) {
            right.push(k);
            acc += k.subH;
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
        const h = list.reduce((s, k) => s + k.subH, 0) + V_GAP * (list.length - 1);
        let y = -h / 2;
        const anchor = side > 0 ? root.x + root.w + ROOT_H_GAP : root.x - ROOT_H_GAP;
        for (const k of list) {
            placeHorizontal(k, anchor, y, side);
            y += k.subH + V_GAP;
        }
    };
    placeSide(right, 1);
    placeSide(left, -1);
}

/**
 * 組織図の部分木の幅を計算し、subW と kidsW に設定する。
 * @param info - 起点の配置情報。
 * @returns 部分木の幅。
 */
function subtreeWidth(info: NodeLayout): number {
    if (!info.kids.length) {
        info.subW = info.w;
        return info.subW;
    }
    let total = 0;
    for (const k of info.kids) {
        total += subtreeWidth(k);
    }
    total += ORG_H_GAP * (info.kids.length - 1);
    info.kidsW = total;
    info.subW = Math.max(info.w, total);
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
    info.y = top;
    if (!info.kids.length) {
        return;
    }
    let x = left + (info.subW - info.kidsW) / 2;
    const childTop = top + info.h + ORG_V_GAP;
    for (const k of info.kids) {
        placeVertical(k, x, childTop);
        x += k.subW + ORG_H_GAP;
    }
}

/**
 * 描画形状を決める。中心・主トピック、組織図、塗り色指定ありは枠付き、それ以外は下線のみ。
 * @param info - 配置情報。
 * @returns 描画形状。
 */
function shapeOf(info: NodeLayout): NodeShape {
    if (info.depth < 2 || doc!.layout === 'org' || (info.node.style && isValidColor(info.node.style.fill))) {
        return 'box';
    }
    return 'underline';
}

/**
 * 描画色を決める。テーマの既定色に、トピックの個別スタイル（有効な色のみ）を上書きする。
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
        fill = t.mainFill || branch;
        text = t.mainText;
        stroke = t.mainFill ? (t.branchColors ? branch : t.mainStroke) : 'none';
    } else {
        fill = info.shape === 'box' ? t.background : 'none';
        text = t.subText;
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
    }
    if (minX === Infinity) {
        return { x: 0, y: 0, w: 0, h: 0 };
    }
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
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
 * マーカーを描画する。未知の ID は何も描画しない。
 * @param parentEl - 追加先。
 * @param id - マーカー ID。
 * @param x - 左端。
 * @param y - 上端。
 * @param s - 大きさ。
 */
function drawMarker(parentEl: Element, id: string, x: number, y: number, s: number): void {
    const def = MARKER_DEFS.find((m) => m.id === id);
    if (!def) {
        return;
    }
    const g = svg('g', { class: 'marker' }, parentEl);
    svg('title', null, g).textContent = def.label;
    const dash = id.indexOf('-');
    const group = id.slice(0, dash);
    const value = id.slice(dash + 1);
    const r = s / 2;
    const cx = x + r;
    const cy = y + r;
    if (group === 'priority') {
        svg('circle', { cx, cy, r, fill: PRIORITY_COLORS[Number(value) - 1] }, g);
        const t = svg('text', {
            x: cx,
            y: cy,
            fill: '#ffffff',
            'font-size': s * 0.62,
            'font-weight': 700,
            'font-family': FONT_FAMILY,
            'text-anchor': 'middle',
            'dominant-baseline': 'central'
        }, g);
        t.textContent = value;
    } else if (group === 'task') {
        const green = '#2e7d32';
        const ir = r - 1;
        svg('circle', { cx, cy, r: ir, fill: '#ffffff', stroke: green, 'stroke-width': 1.5 }, g);
        if (value === '50') {
            svg('path', { d: 'M' + cx + ',' + (cy - ir) + ' A' + ir + ',' + ir + ' 0 0 1 ' + cx + ',' + (cy + ir) + ' Z', fill: green }, g);
        } else if (value === '100') {
            svg('circle', { cx, cy, r: ir, fill: green }, g);
            svg('path', {
                d: 'M' + (cx - r * 0.45) + ',' + cy + ' L' + (cx - r * 0.1) + ',' + (cy + r * 0.35) + ' L' + (cx + r * 0.5) + ',' + (cy - r * 0.35),
                fill: 'none',
                stroke: '#ffffff',
                'stroke-width': 1.8,
                'stroke-linecap': 'round',
                'stroke-linejoin': 'round'
            }, g);
        }
    } else if (group === 'flag') {
        const px = x + s * 0.22;
        svg('line', { x1: px, y1: y + s * 0.08, x2: px, y2: y + s * 0.96, stroke: '#555555', 'stroke-width': 1.4, 'stroke-linecap': 'round' }, g);
        svg('polygon', {
            points: px + ',' + (y + s * 0.1) + ' ' + (x + s * 0.92) + ',' + (y + s * 0.3) + ' ' + px + ',' + (y + s * 0.54),
            fill: MARKER_COLORS[value] || '#e53935'
        }, g);
    } else if (group === 'star') {
        const pts: string[] = [];
        for (let i = 0; i < 10; i++) {
            const rr = i % 2 === 0 ? r : r * 0.45;
            const a = -Math.PI / 2 + (i * Math.PI) / 5;
            pts.push((cx + rr * Math.cos(a)).toFixed(2) + ',' + (cy + rr * Math.sin(a) + r * 0.06).toFixed(2));
        }
        svg('polygon', { points: pts.join(' '), fill: MARKER_COLORS[value] || '#fbc02d', stroke: 'rgba(0,0,0,0.25)', 'stroke-width': 0.6, 'stroke-linejoin': 'round' }, g);
    }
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
    const midY = info.y + info.h / 2;
    for (const m of info.markers) {
        drawMarker(g, m, cx, midY - MARKER_SIZE / 2, MARKER_SIZE);
        cx += MARKER_SIZE + MARKER_GAP;
    }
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
    if (node.note) {
        drawNoteIcon(g, cx + info.textW + MARKER_GAP, midY - NOTE_ICON_SIZE / 2, NOTE_ICON_SIZE, node.note);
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
    for (const info of layout.values()) {
        drawNode(nodesLayer, info, false);
    }
    if (firstRender) {
        firstRender = false;
        fitView(true);
    }
    applyTransform();
    updateSelectionVisual();
    updateToolbar();
    updateNotePanel();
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
}

/**
 * トピック追加ボタンを表示すべきかを判定する。
 * XMind と同じく、単一選択中で、編集中・ドラッグ中・Esc で隠した後でない場合に表示する。
 * @returns 表示する場合は true。
 */
function addButtonsVisible(): boolean {
    return !editing && !addButtonsHidden && !(pointer && pointer.mode === 'node' && pointer.dragging);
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
    const hasToggle = info.depth > 0 && info.node.children.length > 0;
    const toggleExtent = hasToggle ? 1 + toggleWidth(info.node) : 0;
    let child: Point;
    let sibling: Point | null = null;
    if (d.layout === 'org') {
        child = {
            x: info.x + info.w / 2,
            y: info.y + info.h + toggleExtent + ADD_BUTTON_GAP + ADD_BUTTON_RADIUS
        };
        if (info.parentInfo) {
            sibling = { x: info.x + info.w, y: info.y + info.h / 2 };
        }
    } else {
        // 中心トピックは右側（ロジック図の展開方向、マインドマップで先に埋まる側）へ追加する
        const side = info.depth === 0 ? 1 : info.side;
        const edgeX = side > 0 ? info.x + info.w : info.x;
        const y = info.shape === 'underline' ? info.y + info.h : info.y + info.h / 2;
        child = { x: edgeX + side * (toggleExtent + ADD_BUTTON_GAP + ADD_BUTTON_RADIUS), y };
        if (info.parentInfo) {
            sibling = { x: info.x + info.w / 2, y: info.y + info.h };
        }
    }
    drawAddButton(child, 'child', M.addButton.child);
    if (sibling) {
        drawAddButton(sibling, 'sibling', M.addButton.sibling);
    }
}

/**
 * トピック追加ボタンを 1 つ描画する。クリックは svg の pointerdown で data-add を見て処理する。
 * @param p - ボタンの中心。
 * @param kind - child は子トピック、sibling は兄弟トピックを追加する。
 * @param label - ツールチップ。
 */
function drawAddButton(p: Point, kind: 'child' | 'sibling', label: string): void {
    const color = theme().selection;
    const g = svg('g', { class: 'add-topic', 'data-add': kind }, overlayLayer);
    svg('title', null, g).textContent = label;
    svg('circle', { cx: p.x, cy: p.y, r: ADD_BUTTON_RADIUS, fill: color, stroke: theme().background, 'stroke-width': 1.5 }, g);
    const a = ADD_BUTTON_RADIUS * 0.5;
    svg('path', {
        d: 'M' + (p.x - a) + ',' + p.y + ' H' + (p.x + a) + ' M' + p.x + ',' + (p.y - a) + ' V' + (p.y + a),
        stroke: '#ffffff',
        'stroke-width': 1.8,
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
}

/**
 * キャンバス中央を固定して拡大縮小する。
 * @param factor - 拡大率の倍率。
 */
function zoomCenter(factor: number): void {
    const c = canvasSize();
    zoomAt(factor, c.w / 2, c.h / 2);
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

/**
 * 選択中トピックのマーカーを切り替える。同じグループのマーカーは 1 つだけとし、並びは MARKER_DEFS の順に揃える。
 * 複数選択時は、すべてが同じマーカーを持っていれば外し、そうでなければすべてに付ける。
 * @param id - マーカー ID。
 */
function toggleMarker(id: string): void {
    const entries = selectedEntries();
    if (!entries.length) {
        return;
    }
    const group = id.slice(0, id.indexOf('-'));
    const remove = entries.every((e) => (e.node.markers || []).includes(id));
    for (const sel of entries) {
        let list = (sel.node.markers || []).slice();
        if (remove) {
            list = list.filter((m) => m !== id);
        } else if (!list.includes(id)) {
            // 同じグループのマーカーは 1 つだけ
            list = list.filter((m) => m.slice(0, m.indexOf('-')) !== group);
            list.push(id);
            const order = MARKER_DEFS.map((m) => m.id);
            list.sort((a, b) => {
                const ia = order.indexOf(a);
                const ib = order.indexOf(b);
                return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
            });
        }
        if (list.length) {
            sel.node.markers = list;
        } else {
            delete sel.node.markers;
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
    editorEl.style.height = Math.max(info.h * s, editorEl.scrollHeight) + 'px';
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
 * 中心トピックは常に子として、それ以外は端 25% なら兄弟として前後、中央なら子として扱う。
 * @param wx - マインドマップの X 座標。
 * @param wy - マインドマップの Y 座標。
 * @param dragId - ドラッグ中のトピック ID。
 * @returns ドロップ先。該当なしなら null。
 */
function findDropTarget(wx: number, wy: number, dragId: string): DropTarget | null {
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
        const rel = doc!.layout === 'org' ? (wx - info.x) / info.w : (wy - info.y) / info.h;
        const zone: DropZone = rel < 0.25 ? 'before' : rel > 0.75 ? 'after' : 'child';
        return { id: info.node.id, zone };
    }
    return null;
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
     * キャンバス上の押下。トグルなら折りたたみ、トピックなら選択（2 回目のクリックで編集開始）とドラッグ準備、
     * 背景ならパンを開始する。中ボタンは常にパンとして扱う。
     * @param e - ポインタイベント。
     */
    (e) => {
        if (e.button !== 0 && e.button !== 1) {
            return;
        }
        closePopovers();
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
        if (nodeEl && e.button === 0) {
            e.preventDefault();
            const id = nodeEl.getAttribute('data-id')!;
            if (e.ctrlKey || e.metaKey || e.shiftKey) {
                // XMind と同じく、Ctrl / Shift+クリックで選択に追加・解除する（ドラッグは開始しない）
                lastNodeDown = { id: null, time: 0, x: 0, y: 0 };
                toggleSelection(id);
                return;
            }
            const now = Date.now();
            // 直前に同じノードでクリック(ドラッグなし)が完了していればダブルクリックとみなす
            if (lastNodeDown.id === id && now - lastNodeDown.time < DOUBLE_CLICK_MS &&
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
            pointer = { mode: 'node', id, startX: e.clientX, startY: e.clientY, dragging: false, target: null, pointerId: e.pointerId };
            svgEl.setPointerCapture(e.pointerId);
            return;
        }
        e.preventDefault();
        lastNodeDown = { id: null, time: 0, x: 0, y: 0 };
        if (e.button === 0) {
            const now = Date.now();
            if (now - lastBlankDown.time < DOUBLE_CLICK_MS &&
                Math.hypot(e.clientX - lastBlankDown.x, e.clientY - lastBlankDown.y) < DRAG_THRESHOLD) {
                // 背景のダブルクリック: XMind と同じくフリートピックを作成する
                lastBlankDown = { time: 0, x: 0, y: 0 };
                createFloatingTopic(toWorld(e.clientX, e.clientY));
                return;
            }
            lastBlankDown = { time: now, x: e.clientX, y: e.clientY };
            select(null);
        }
        pointer = { mode: 'pan', lastX: e.clientX, lastY: e.clientY, pointerId: e.pointerId };
        canvasEl.classList.add('panning');
        svgEl.setPointerCapture(e.pointerId);
    });

svgEl.addEventListener('pointermove',
    /**
     * パン中は表示位置を動かし、トピック押下中はしきい値を超えたらドラッグを開始してドロップ先を表示する。
     * 中心トピックはドラッグできないため、パンへ切り替える。
     * @param e - ポインタイベント。
     */
    (e) => {
        if (!pointer || e.pointerId !== pointer.pointerId) {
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
                // 中心トピックは移動できないのでパンとして扱う
                pointer = { mode: 'pan', lastX: e.clientX, lastY: e.clientY, pointerId: e.pointerId };
                canvasEl.classList.add('panning');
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
        pointer.target = findDropTarget(w.x, w.y, pointer.id);
        drawDropIndicator(pointer.target);
    });

/**
 * ポインタ操作を終了する。ドラッグなしのクリックはダブルクリック判定用に記録し、ドラッグはドロップ先へ移動する。
 * ドロップ先のトピックがない場合は、ドロップ位置のフリートピックにする。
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
    ghostEl.style.display = 'none';
    drawDropIndicator(null);
    if (svgEl.hasPointerCapture && e && svgEl.hasPointerCapture(e.pointerId)) {
        svgEl.releasePointerCapture(e.pointerId);
    }
    if (!cancelled && p.mode === 'node' && !p.dragging && e) {
        // クリック完了を記録 (ダブルクリック判定用)
        lastNodeDown = { id: p.id, time: Date.now(), x: e.clientX, y: e.clientY };
    }
    if (!cancelled && p.mode === 'node' && p.dragging && p.target) {
        moveNode(p.id, p.target.id, p.target.zone);
    } else if (!cancelled && p.mode === 'node' && p.dragging && e) {
        // トピックのない場所へのドロップ: XMind と同じくフリートピックにする（フリートピックなら位置を変える）
        moveToFloating(p.id, toWorld(e.clientX, e.clientY));
    } else if (p.mode === 'node' && p.dragging) {
        // 移動しなかったドラッグでは再描画されないため、隠したトピック追加ボタンを戻す
        updateSelectionVisual();
    }
}

svgEl.addEventListener('pointerup', (e) => endPointer(e, false));
svgEl.addEventListener('pointercancel', (e) => endPointer(e, true));

canvasEl.addEventListener('wheel',
    /**
     * Ctrl / Cmd 付きならポインタ位置を中心に拡大縮小し、それ以外はスクロール量だけ表示位置を動かす。
     * Shift 付きの縦スクロールは横方向として扱う。ページの既定スクロールを止めるため passive: false で登録する。
     * @param e - ホイールイベント。
     */
    (e) => {
        e.preventDefault();
        if (e.ctrlKey || e.metaKey) {
            const c = canvasSize();
            zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX - c.left, e.clientY - c.top);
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
     * キャンバス上のキー操作。編集中・入力欄・IME 変換中は処理しない。キー割り当ては XMind に合わせる。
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
 * キャンバス上のキー操作を処理する。
 * 文字キーや IME の最初のキーでは、選択中トピックの置き換え編集を開始する。
 * @param e - キーイベント。
 * @returns 処理した（既定動作と VS Code への転送を止めるべき）場合は true。IME の最初のキーは既定動作を残すため false。
 */
function handleCanvasKey(e: KeyboardEvent): boolean {
    if (!doc || editing || isTextInput(e.target) || e.isComposing) {
        return false;
    }
    const keyTarget = e.target as HTMLElement | null;
    if (keyTarget && keyTarget.tagName === 'BUTTON' && (e.key === 'Enter' || e.key === ' ')) {
        return false;
    }
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key;
    if (key === 'Escape') {
        if (pointer) {
            endPointer(null, true);
        }
        closePopovers();
        // XMind と同じく、Esc でトピック追加ボタンを隠す
        addButtonsHidden = true;
        updateSelectionVisual();
        return true;
    }

    // 選択に依存しない操作
    if (mod && !e.altKey && (key === '+' || key === '=' || e.code === 'NumpadAdd')) {
        zoomCenter(1.2);
        return true;
    }
    if (mod && !e.altKey && (key === '-' || e.code === 'NumpadSubtract')) {
        zoomCenter(1 / 1.2);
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
    if (mod && !e.shiftKey && !e.altKey && /^[1-9]$/.test(key) && Number(key) <= MAX_PRIORITY) {
        // 優先度マーカーを付ける・外す
        toggleMarker('priority-' + key);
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
    return !!(doc && !editing && !isTextInput(e.target) && selectedId);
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

document.addEventListener('paste',
    /**
     * 主選択の子として貼り付け、貼り付けた最初のトピックを選択する。
     * 直前にコピーしたトピックと同じテキストなら構造（メモ・スタイル等）ごと複製し、それ以外はインデント付きテキストとして取り込む。
     * @param e - クリップボードイベント。
     */
    (e) => {
        if (!clipboardAllowed(e)) {
            return;
        }
        const text = e.clipboardData!.getData('text/plain');
        let nodes: Topic[];
        if (clipboard && (text === clipboard.text || !text)) {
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
 * index.html の data-i18n（本文）・data-i18n-title（ツールチップ）・data-i18n-placeholder（入力欄の案内）に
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
}

/**
 * ツールバーのボタンにクリック処理を登録する。処理後はキャンバスへフォーカスを戻す。
 * ポップオーバーを開くボタンと、入力欄・編集欄へフォーカスが移った場合は戻さない。
 * @param id - ボタンの ID。
 * @param fn - クリック時の処理。
 */
function onClick(id: string, fn: (e: MouseEvent) => void): void {
    $(id).addEventListener('click', (e) => {
        fn(e);
        if (!isTextInput(document.activeElement) && !editing && !(id === 'btn-style' || id === 'btn-marker')) {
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
onClick('btn-undo', () => vscode.postMessage({ type: 'undo' }));
onClick('btn-redo', () => vscode.postMessage({ type: 'redo' }));
onClick('btn-zoom-in', () => zoomCenter(1.2));
onClick('btn-zoom-out', () => zoomCenter(1 / 1.2));
onClick('btn-fit', () => fitView(false));
onClick('btn-export-png', () => exportImage('png'));
onClick('btn-export-svg', () => exportImage('svg'));
onClick('btn-note', () => {
    if (notePanel.hidden) {
        openNotePanel();
    } else {
        closeNotePanel();
    }
});
onClick('btn-note-close', closeNotePanel);
onClick('btn-style', (e) => togglePopover(stylePopover, e.currentTarget as HTMLElement, buildStylePopover));
onClick('btn-marker', (e) => togglePopover(markerPopover, e.currentTarget as HTMLElement, buildMarkerPopover));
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
    $<HTMLButtonElement>('btn-marker').disabled = !hasSel;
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
    if (!markerPopover.hidden) {
        if (hasSel) {
            buildMarkerPopover();
        } else {
            markerPopover.hidden = true;
        }
    }
}

// ---- ポップオーバー ----
/**
 * スタイルとマーカーのポップオーバーを閉じる。
 */
function closePopovers(): void {
    stylePopover.hidden = true;
    markerPopover.hidden = true;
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
        if (target.closest('.popover') || target.closest('#btn-style') || target.closest('#btn-marker')) {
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

/**
 * マーカーのポップオーバーの内容を選択中トピックに合わせて作り直す。
 */
function buildMarkerPopover(): void {
    const sel = selected();
    if (!sel) {
        return;
    }
    const current = new Set(sel.node.markers || []);
    markerPopover.textContent = '';
    for (const group of Object.keys(MARKER_GROUP_LABELS)) {
        const h = document.createElement('h4');
        h.textContent = MARKER_GROUP_LABELS[group];
        markerPopover.appendChild(h);
        const row = document.createElement('div');
        row.className = 'marker-row';
        for (const def of MARKER_DEFS.filter((m) => m.id.startsWith(group + '-'))) {
            const b = document.createElement('button');
            b.className = 'marker-btn' + (current.has(def.id) ? ' current' : '');
            b.title = def.label;
            const icon = svg('svg', { width: 20, height: 20, viewBox: '0 0 20 20' }, b);
            drawMarker(icon, def.id, 1, 1, 18);
            b.addEventListener('click', () => toggleMarker(def.id));
            row.appendChild(b);
        }
        markerPopover.appendChild(row);
    }
}

// ---- メモ ----
/**
 * メモパネルを開く。
 */
function openNotePanel(): void {
    notePanel.hidden = false;
    updateNotePanel();
    updateToolbar();
}

/**
 * 入力途中のメモを反映してからメモパネルを閉じる。
 */
function closeNotePanel(): void {
    flushNote();
    notePanel.hidden = true;
    updateToolbar();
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
/** マーカーの選択欄を置く場所。 */
const propMarkers = $('prop-markers');
/** 折りたたみのチェックボックス。 */
const propCollapsed = $<HTMLInputElement>('prop-collapsed');
/** フリートピックの X 座標。 */
const propX = $<HTMLInputElement>('prop-x');
/** フリートピックの Y 座標。 */
const propY = $<HTMLInputElement>('prop-y');
/** テキスト・メモの反映のデバウンスタイマー。 */
let propTimer: ReturnType<typeof setTimeout> | null = null;
/** プロパティパネルを表示するか。保存済みの状態を復元し、未保存なら表示する。 */
let propertiesVisible = savedState.propertiesVisible !== false;
/** パネル内で既知として扱い、「その他のプロパティ」に出さないトピックのキー。 */
const PROP_KNOWN_KEYS = ['id', 'text', 'position', 'markers', 'note', 'style', 'collapsed', 'children'];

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
 * マーカーのグループごとの選択欄を作り直す。選択欄にフォーカスがある間は、操作中の値を消さないよう作り直さない。
 * @param node - 表示中のトピック。
 */
function updateMarkerFields(node: Topic): void {
    if (propMarkers.contains(document.activeElement)) {
        return;
    }
    propMarkers.textContent = '';
    const current = node.markers || [];
    for (const group of Object.keys(MARKER_GROUP_LABELS)) {
        const row = document.createElement('label');
        row.className = 'prop-marker';
        const name = document.createElement('span');
        name.textContent = MARKER_GROUP_LABELS[group];
        const sel = document.createElement('select');
        sel.dataset.group = group;
        const none = document.createElement('option');
        none.value = '';
        none.textContent = M.props.none;
        sel.appendChild(none);
        for (const def of MARKER_DEFS.filter((m) => m.id.startsWith(group + '-'))) {
            const opt = document.createElement('option');
            opt.value = def.id;
            opt.textContent = def.label;
            sel.appendChild(opt);
        }
        sel.value = current.find((m) => m.startsWith(group + '-')) || '';
        row.appendChild(name);
        row.appendChild(sel);
        propMarkers.appendChild(row);
    }
}

/**
 * プロパティパネルを選択中のトピック（複数選択時は最後に選択したトピック）に合わせる。
 * 表示するトピックが変わる場合は、前のトピックの入力途中のテキスト・メモを先に反映する。
 * フォーカスのある入力欄は、再描画で入力中の値を上書きしないよう更新しない。
 */
function updatePropertyPanel(): void {
    propPanel.hidden = !propertiesVisible;
    $('btn-properties').classList.toggle('active', propertiesVisible);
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
    updateMarkerFields(n);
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
 * 表示中のトピックの、あるグループのマーカーを設定する。同じグループのマーカーは 1 つだけにし、並びは MARKER_DEFS の順に揃える。
 * @param group - マーカーのグループ（priority など）。
 * @param id - 設定するマーカー ID。空文字ならそのグループのマーカーを外す。
 */
function setPropMarker(group: string, id: string): void {
    const target = propTarget();
    if (!target) {
        return;
    }
    const order = MARKER_DEFS.map((m) => m.id);
    const list = (target.node.markers || []).filter((m) => m.slice(0, m.indexOf('-')) !== group);
    if (id) {
        list.push(id);
    }
    list.sort((a, b) => {
        const ia = order.indexOf(a);
        const ib = order.indexOf(b);
        return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
    });
    if (list.length) {
        target.node.markers = list;
    } else {
        delete target.node.markers;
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
propMarkers.addEventListener('change',
    /**
     * マーカーの選択欄の変更を反映する。選択欄は作り直されるため、親要素で受ける。
     * @param e - 変更イベント。
     */
    (e) => {
        const sel = e.target as HTMLSelectElement;
        if (sel.dataset.group) {
            setPropMarker(sel.dataset.group, sel.value);
            // 選択欄にフォーカスが残ると作り直しが止まるため、反映後に外す
            sel.blur();
            updatePropertyPanel();
        }
    });
propCollapsed.addEventListener('change', () => {
    const target = propTarget();
    if (target && !!target.node.collapsed !== propCollapsed.checked) {
        toggleCollapse(target.node.id);
    }
});
propX.addEventListener('change', setPropPosition);
propY.addEventListener('change', setPropPosition);
onClick('btn-properties', () => {
    flushProps();
    propertiesVisible = !propertiesVisible;
    saveState();
    updatePropertyPanel();
});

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
    const g = svg('g', null, root);
    for (const info of layout.values()) {
        drawNode(g, info, true);
    }
    return { text: new XMLSerializer().serializeToString(root), w, h };
}

/**
 * 画像を生成して Host へ書き出しを依頼する。PNG は SVG を 2 倍の解像度で Canvas に描いて作る。
 * PNG の生成に失敗した場合は Host へエラーを送る。
 * @param imageFormat - 画像形式。
 */
function exportImage(imageFormat: 'png' | 'svg'): void {
    if (!doc) {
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
});

vscode.postMessage({ type: 'ready' });
