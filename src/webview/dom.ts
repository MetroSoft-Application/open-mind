/**
 * @fileoverview Webview の DOM への参照と、DOM を扱う小さな補助関数（SVG 要素の作成、文字幅の計測、キー判定）。
 *
 * 実行境界: Webview。読み込み時に index.html の要素を ID で取得し、見つからなければ初期化を失敗させる。
 * 副作用: VS Code API の取得（acquireVsCodeApi は 1 回だけ呼べる）。それ以外の関数は呼び出し時に引数の要素だけを変更する。
 * セキュリティ: SVG の属性は setAttribute だけで設定し、利用者の入力を HTML として解釈させない。
 */
import { getMessages, type Messages } from '../shared/messages';
import { type WebviewToHostMessage } from '../shared/protocol';
import type { WebviewState } from './state';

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

/** VS Code の Webview API。 */
export const vscode = acquireVsCodeApi();

/** 表示言語の文言辞書。Host が html 要素の lang 属性に入れた言語で選び、未対応・未指定なら英語。 */
export const M: Messages = getMessages(document.documentElement.lang);

/** SVG 要素の名前空間。 */
const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * ID で要素を取得する。index.html と対応しない場合は初期化時に失敗させる。
 * @param id - 要素の ID。
 * @returns 要素。
 * @throws 要素が存在しない場合。
 */
export function $<T extends Element = HTMLElement>(id: string): T {
    const el = document.getElementById(id);
    if (!el) throw new Error('Element not found: ' + id);
    return el as unknown as T;
}

/** キャンバス全体（フォーカスとホイール操作の対象）。 */
export const canvasEl = $('canvas');

/** マインドマップの SVG。 */
export const svgEl = $<SVGSVGElement>('mindmap');

/** パン・ズームを適用するグループ。 */
export const viewportEl = $<SVGGElement>('viewport');

/** 接続線と注釈のレイヤー。 */
export const edgesLayer = $<SVGGElement>('layer-edges');

/** トピックのレイヤー。 */
export const nodesLayer = $<SVGGElement>('layer-nodes');

/** 選択枠・追加ボタン・ドロップ表示のレイヤー。書き出しには含めない。 */
export const overlayLayer = $<SVGGElement>('layer-overlay');

/** トピックのテキスト編集欄。 */
export const editorEl = $<HTMLTextAreaElement>('node-editor');

/** 表示中のラベルや注釈の位置に重ねる一行入力欄。 */
export const annotationEditorEl = $<HTMLInputElement>('annotation-editor');

/** 既存注釈を取り除く操作。 */
export const annotationRemoveEl = $<HTMLButtonElement>('annotation-remove');

/** ドラッグ中に表示するトピック名。 */
export const ghostEl = $('drag-ghost');

/** 選択トピックの近くに出る書式バー。 */
export const contextBar = $('context-bar');

/** メモパネル。 */
export const notePanel = $('note-panel');

/** メモの入力欄。data-id に対象トピックの ID を保持する。 */
export const noteText = $<HTMLTextAreaElement>('note-text');

/** メモパネルの見出し。 */
export const noteTitle = $('note-title');

/** スタイルのポップオーバー。 */
export const stylePopover = $('popover-style');

/** 書き出し形式のメニュー。 */
export const exportMenu = $('popover-export');

/** 埋め込み画像を閲覧するためのモーダル。 */
export const imagePreview = $<HTMLDialogElement>('image-preview');

/** モーダルに表示する画像。 */
export const imagePreviewContent = $<HTMLImageElement>('image-preview-content');

/** モーダルの閉じるボタン。 */
export const imagePreviewClose = $<HTMLButtonElement>('image-preview-close');

/** 画像ボタンで開くファイル選択。 */
export const imageFileInput = $<HTMLInputElement>('image-file');

/** 読み込み失敗時のオーバーレイ。 */
export const errorOverlay = $('error-overlay');

/** 読み込み失敗の理由。 */
export const errorMessage = $('error-message');

/** 拡大率の表示。 */
export const zoomLabel = $('zoom-label');

/** レイアウトの選択欄。 */
export const selLayout = $<HTMLSelectElement>('sel-layout');

/** テーマの選択欄。 */
export const selTheme = $<HTMLSelectElement>('sel-theme');

/** 検索欄。 */
export const searchInput = $<HTMLInputElement>('search-input');

/** プロパティパネル。 */
export const propPanel = $('prop-panel');

/** テキストの入力欄。data-id に表示中トピックの ID を保持し、入力途中の内容の反映先を決める。 */
export const propText = $<HTMLTextAreaElement>('prop-text');

/** メモの入力欄。 */
export const propNote = $<HTMLTextAreaElement>('prop-note');

/** 塗り色の入力欄。 */
export const propFill = $<HTMLInputElement>('prop-fill');

/** 文字色の入力欄。 */
export const propColor = $<HTMLInputElement>('prop-color');

/** 折りたたみのチェックボックス。 */
export const propCollapsed = $<HTMLInputElement>('prop-collapsed');

/** フリートピックの X 座標。 */
export const propX = $<HTMLInputElement>('prop-x');

/** フリートピックの Y 座標。 */
export const propY = $<HTMLInputElement>('prop-y');

/** テキスト幅の計測用コンテキスト。 */
const measureCtx = document.createElement('canvas').getContext('2d')!;

/** measureCtx に最後に設定した font。折り返しの計測は 1 文字ごとに呼ばれるため、同じ指定の再設定（解析）を省く。 */
let measureFont = '';

/**
 * Canvas で文字列の描画幅を測る。レイアウト計算と入力欄の配置が共有する。
 * @param text - 計測する文字列。
 * @param font - Canvas の font 指定。
 * @returns 幅（px）。
 */
export function measureText(text: string, font: string): number {
    if (font !== measureFont) {
        measureCtx.font = font;
        measureFont = font;
    }
    return measureCtx.measureText(text).width;
}

/**
 * SVG 要素を作成する。値が undefined・null の属性は設定しない。属性は渡した順に設定する。
 * @param tag - 要素名。
 * @param attrs - 属性。値は文字列化して setAttribute で設定する。
 * @param parent - 追加先。省略時は追加しない。
 * @returns 作成した要素。
 */
export function svg<K extends keyof SVGElementTagNameMap>(
    tag: K, attrs?: Record<string, string | number | null | undefined> | null, parent?: Element | null
): SVGElementTagNameMap[K] {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) {
        if (v !== undefined && v !== null) el.setAttribute(k, String(v));
    }
    parent?.appendChild(el);
    return el;
}

/**
 * 値を範囲内に収める。
 * @param v - 値。
 * @param min - 下限。
 * @param max - 上限。
 * @returns 範囲内の値。
 */
export function clamp(v: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, v));
}

/**
 * 要素が文字入力を受け付けるかを判定する。入力中のキー操作をマインドマップの操作として扱わないために使う。
 * @param el - 判定する要素。
 * @returns input・textarea・select・contenteditable なら true。
 */
export function isTextInput(el: EventTarget | null): boolean {
    if (!el) return false;
    const h = el as HTMLElement;
    return h.tagName === 'INPUT' || h.tagName === 'TEXTAREA' || h.tagName === 'SELECT' || h.isContentEditable;
}

/**
 * 描画済みのトピックのグループ要素を返す。
 * @param id - トピック ID。
 * @returns 要素。描画されていなければ null。
 */
export function nodeElement(id: string): SVGGElement | null {
    return nodesLayer.querySelector<SVGGElement>('.node[data-id="' + CSS.escape(id) + '"]');
}

/**
 * Enter または Space の押下か（ボタンとして振る舞う SVG 要素の操作に使う）。
 * @param e - キーイベント。
 * @returns 該当すれば true。
 */
export function isActivationKey(e: KeyboardEvent): boolean {
    return e.key === 'Enter' || e.key === ' ';
}

/**
 * 既定動作と伝播を止める。キャンバスやワークベンチに同じ操作を二重に処理させないために使う。
 * @param e - イベント。
 */
export function consume(e: Event): void {
    e.preventDefault();
    e.stopPropagation();
}

/**
 * 保存のキー操作（Ctrl+S / Cmd+S）かを判定する。
 * @param e - キーイベント。
 * @returns 保存操作なら true。
 */
export function isSaveKey(e: KeyboardEvent): boolean {
    return (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 's' || e.key === 'S');
}

/**
 * デバウンスタイマーを止める。
 * @param timer - タイマー。
 * @returns 常に null（タイマー変数へ代入して破棄する）。
 */
export function clearTimer(timer: ReturnType<typeof setTimeout> | null): null {
    if (timer !== null) clearTimeout(timer);
    return null;
}
