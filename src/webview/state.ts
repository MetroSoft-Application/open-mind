/**
 * @fileoverview Webview の各モジュールが共有する状態（表示中の文書・索引・配置・選択・編集・ポインター操作）と、その型・定数。
 *
 * 実行境界: Webview。代入で置き換える状態は state オブジェクトに集め、各モジュールは state.xxx で読み書きする。
 *   このほか、中身を書き換えて共有するオブジェクト（表示位置の view、関連線の経路の routeCache）と、複数のモジュールが使う型・定数・
 *   テーマの取得（theme）を置く。循環 import の中で読み込み時に参照されても安全なよう、共有する値はこのファイルと dom.ts に限る。
 * 不変条件: 文書を変更したら commit（render.ts）で索引と配置を作り直す。index と layout は commit までは変更前の文書を指す。
 * 永続化: 表示位置とプロパティパネルの開閉は vscode.setState で保存し（view.ts の saveState）、Webview の再生成後に savedState から復元する。
 */
import { DEFAULT_THEME_ID, type MindmapDoc, type Topic, type TopicImage } from '../shared/model';
import { type Theme, THEMES } from '../shared/themes';
import { measureText, vscode } from './dom';
import { type DragDropZone } from './drag-geometry';
import { MapLayout, type Point, type RouteCache } from './layout';
import type { TopicIndex } from './topic-index';

/** Webview が vscode.setState で保存する状態。Webview の再生成後も復元する。 */
export interface WebviewState {
    /** パン・ズームの状態。 */
    view?: ViewTransform;
    /** 左のプロパティパネルを表示するか。未保存なら非表示にする。 */
    propertiesVisible?: boolean;
}

/** パン・ズームの状態。tx・ty は画面座標での平行移動量。 */
interface ViewTransform {
    /** 拡大率。MIN_SCALE から MAX_SCALE の範囲。 */
    scale: number;
    /** X 方向の平行移動量（px）。 */
    tx: number;
    /** Y 方向の平行移動量（px）。 */
    ty: number;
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

/** キャンバス上で直接編集できる注釈の種類。label と link はトピックの属性。 */
export type AnnotationKind = 'boundary' | 'summary' | 'relationship' | 'label' | 'link';

/** 注釈入力欄の配置基準。SVG テキストがある場合はその画面上の矩形も使う。 */
export interface AnnotationEditorAnchor {
    /** SVG 文書座標上の基準点。 */
    point: Point;
    /** 文言を左寄せまたは中央寄せにする。 */
    align: 'start' | 'middle';
    /** 既存文言の SVG 要素。クリック位置にカーソルを置くために使う。描画更新後は切り離されるため、常に接続状態を確認する。 */
    textTarget: SVGTextElement | null;
}

/** キャンバス上で注釈を編集中の状態。表示位置を保ったまま保存・取消・削除を行う。 */
interface AnnotationEditingState extends AnnotationEditorAnchor {
    /** 入力を文書へ反映する処理。検証に失敗した場合は false を返す。 */
    save: (text: string) => boolean;
    /** 既存項目の場合だけ設定される削除処理。 */
    remove: (() => void) | null;
}

/** ドラッグ先と挿入位置。child は子として末尾、before・after は兄弟として前後。 */
export interface DropTarget {
    /** ドロップ先のトピック ID。 */
    id: string;
    /** 挿入位置。 */
    zone: DragDropZone;
}

/** 背景の中ボタンドラッグによるパン操作中の状態。 */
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

/** 背景の左ドラッグによる範囲選択。座標は文書座標で、DRAG_THRESHOLD 以上動いた場合だけ範囲として確定する。 */
export interface MarqueePointer {
    /** 操作の種類。 */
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
    /** 操作中のポインタ ID。 */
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
    previewImage: boolean;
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

/** 画像リサイズ中の状態。ポインターを離すまで文書は変更せず、表示寸法だけを layout.ts のプレビューで差し替える。 */
interface ImageResizeState {
    /** リサイズ中のトピック。 */
    node: Topic;
    /** 開始時の画像。 */
    image: TopicImage;
    /** 操作中のポインタ ID。 */
    pointerId: number;
    /** 押下時の画面 X 座標。 */
    startX: number;
    /** 押下時の画面 Y 座標。 */
    startY: number;
    /** 開始時の表示幅。 */
    width: number;
    /** 開始時の表示高さ。 */
    height: number;
    /** 開始時の拡大率。 */
    scale: number;
    /** 開始時の X 方向の平行移動量。 */
    tx: number;
    /** 開始時の Y 方向の平行移動量。 */
    ty: number;
    /** 開始時の画像左上の X 座標（マップ座標）。画面上で動かさないよう、パン位置の補正に使う。 */
    anchorX: number;
    /** 開始時の画像左上の Y 座標。 */
    anchorY: number;
    /** プレビュー中の表示長辺。まだ動かしていなければ undefined。 */
    size?: number;
}

/** キーボードによる選択移動の方向。 */
export type Direction = 'up' | 'down' | 'left' | 'right';

/**
 * トピック追加ボタン（XMind の Add Topic Button）の画面上の半径（px）。
 * 兄弟用ボタンの中心をトピックの縁に置いたとき、兄弟の間隔（V_GAP = 12）と組織図の横の間隔（ORG_H_GAP = 22）に収まる大きさにする。
 * 大きくすると隣のトピックに重なり、そのトピックのクリックを奪う。
 */
export const ADD_BUTTON_RADIUS = 9;

/** 未記録のクリック。ダブルクリック判定を打ち切るときに代入する（変更しない共有値）。 */
export const NO_NODE_DOWN: LastNodeDown = Object.freeze({ id: null, time: 0, x: 0, y: 0 });

/** 関連線の経路の再利用。Webview の寿命の間保持する。 */
export const routeCache: RouteCache = { current: null };

/** Webview の再生成前に保存した状態。 */
export const savedState: WebviewState = vscode.getState() || {};

/** 現在の表示位置。 */
export const view: ViewTransform = savedState.view && typeof savedState.view.scale === 'number'
    ? { scale: savedState.view.scale, tx: savedState.view.tx, ty: savedState.view.ty }
    : { scale: 1, tx: 0, ty: 0 };

/**
 * 文書がないときに使う空のレイアウトを作る。読み込み失敗後もレイアウトを参照する処理が空として扱えるようにする。
 * 仮の中心トピックは ID を生成しない（genId の時刻・乱数を消費しない）固定値にする。
 * @returns トピックを持たないレイアウト。
 */
export function emptyLayout(): MapLayout {
    const placeholder: MindmapDoc = { version: 1, layout: 'mindmap', theme: DEFAULT_THEME_ID, root: { id: '', text: '', children: [] } };
    return new MapLayout(placeholder, new Map(), measureText);
}

/**
 * 表示中の文書のテーマを返す。
 * @returns テーマの配色。文書がない場合は既定のテーマ。
 */
export function theme(): Theme {
    return (state.doc && THEMES[state.doc.theme]) || THEMES[DEFAULT_THEME_ID];
}

/**
 * Webview の各モジュールが共有する可変の状態。各モジュールは state.xxx で読み書きする。
 * 文書と索引・配置は commit / render（render.ts）と読み込み（main.ts）だけが作り直す。
 */
export const state = {
    /** 表示中の文書。読み込み失敗時は null。 */
    doc: null as MindmapDoc | null,
    /** 最後に送信または受信した文書テキスト（LF 改行）。同じ update を無視するために使う。 */
    lastText: null as string | null,
    /** トピック ID から木構造上の位置への対応。render のたびに作り直す。 */
    index: new Map() as TopicIndex,
    /** 表示中トピックの配置。render のたびに作り直す。 */
    layout: emptyLayout(),
    /** 選択中のトピック ID。複数選択時は最後に操作したトピック（主選択）を指す。 */
    selectedId: null as string | null,
    /** 主選択以外に追加で選択しているトピック ID（Ctrl / Shift+クリック、Ctrl+A など）。 */
    extraSelected: new Set<string>(),
    /** 関連線モードで、クリック先を待っている始点トピック ID。 */
    relationshipSourceId: null as string | null,
    /** 関連線の作成中に表示する仮線。選択表示の再描画後は次のポインター移動で作り直す。 */
    relationshipPreviewLine: null as SVGPathElement | null,
    /** 関連線の作成中に強調表示している終点トピック ID。 */
    relationshipHoverId: null as string | null,
    /** Esc でトピック追加ボタンを隠したか。選択が変わると再表示する（XMind と同じ）。 */
    addButtonsHidden: false,
    /** テキスト編集中の状態。 */
    editing: null as EditingState | null,
    /** 注釈のインライン入力中の状態。 */
    annotationEditing: null as AnnotationEditingState | null,
    /** プロパティパネルを表示するか。保存済みの状態を復元し、未保存なら非表示にする。 */
    propertiesVisible: savedState.propertiesVisible === true,
    /** 画像リサイズの状態。 */
    imageResize: null as ImageResizeState | null,
    /** ドラッグ・パン・範囲選択の状態。 */
    pointer: null as PanPointer | NodePointer | MarqueePointer | null,
    /** 範囲選択時に更新する SVG 矩形。ノードの選択表示はドラッグ中に再描画しない。 */
    marqueeRect: null as SVGRectElement | null,
    /** 直前のクリック完了。ダブルクリック判定に使う。 */
    lastNodeDown: NO_NODE_DOWN
};
