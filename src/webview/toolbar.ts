/**
 * @fileoverview ツールバー（ボタン・選択欄・検索・書き出しメニュー）の初期化と状態の更新、表示文言の適用。
 *
 * 実行境界: Webview。ボタンの処理後はキャンバスへフォーカスを戻し、幅が足りないときは重要度の低いボタンから文字のラベルを隠す。
 */
import { type ThemeId, type Topic } from '../shared/model';
import { THEMES } from '../shared/themes';
import { editGroupAnnotation, editTopicDetail, startOrEditRelationship } from './annotations';
import { addChild, addSibling, createFloatingTopic, deleteTopics, findNext, insertParent, setLayout, setTheme } from './commands';
import {
    $, canvasEl, consume, exportMenu, imageFileInput, isTextInput, M, notePanel, searchInput, selLayout, selTheme,
    stylePopover, vscode
} from './dom';
import { applyIcons } from './icons';
import { pasteTopicImage } from './images';
import { buildStylePopover, closeNotePanel, flushNote, flushProps, openNotePanel, togglePopover, updatePropertyPanel } from './panels';
import { exportImage } from './render';
import { selected, selectedEntries, selectedIds, selectedTopmostEntries } from './selection';
import { state } from './state';
import { finishEditing } from './text-editor';
import { isCentral } from './topic-index';
import { canvasSize, fitView, stepZoom, toWorld } from './view';

/**
 * ツールバーが入りきらないときに文字のラベルを隠すボタンの順（先頭から隠す）。
 * 意味が広く知られたアイコンのボタンと、書式バーからも同じ操作ができるボタンを先に隠し、削除はその次とする。
 * アイコンだけでは分かりにくいボタン（トピックの追加・注釈・エクスポート・プロパティ）のラベルは最後まで残す。
 * ここにないボタン（拡大・縮小）はもともとアイコンだけで表示する。
 */
const TOOLBAR_LABEL_COLLAPSE_ORDER: readonly string[] = [
    'btn-undo', 'btn-redo', 'btn-search-next', 'btn-fit', 'btn-note', 'btn-image', 'btn-label', 'btn-link', 'btn-delete',
    'btn-properties', 'btn-export', 'btn-add-floating', 'btn-add-parent', 'btn-relationship', 'btn-boundary',
    'btn-summary', 'btn-add-sibling', 'btn-add-child'
];

/**
 * 画像ボタンを押したときの主選択。ファイル選択中に選択が変わっても、押したときのトピックへ挿入する。
 * ファイル選択をキャンセルすると値が残るが、次にボタンを押したときに上書きするため挿入には使われない。
 */
let imageInsertTarget: Topic | null = null;

/**
 * index.html の data-i18n（本文）・data-i18n-title（ツールチップ）・data-i18n-placeholder（入力欄の案内）・
 * data-i18n-label（ARIA ラベル）に書かれた辞書キー（`toolbar.addChild` のようなドット区切り）の文言を入れる。
 * 辞書にないキーの要素は変更しない。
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
            if (!value || typeof value !== 'object') return undefined;
            value = (value as Record<string, unknown>)[part];
        }
        return typeof value === 'string' ? value : undefined;
    };
    const targets: Array<[attribute: string, dataKey: string, apply: (el: HTMLElement, text: string) => void]> = [
        ['data-i18n', 'i18n', (el, text) => { el.textContent = text; }],
        ['data-i18n-title', 'i18nTitle', (el, text) => { el.title = text; }],
        ['data-i18n-placeholder', 'i18nPlaceholder', (el, text) => { (el as HTMLInputElement).placeholder = text; }],
        ['data-i18n-label', 'i18nLabel', (el, text) => el.setAttribute('aria-label', text)]
    ];
    for (const [attribute, dataKey, apply] of targets) {
        for (const el of document.querySelectorAll<HTMLElement>(`[${attribute}]`)) {
            const text = lookup(el.dataset[dataKey]!);
            if (text !== undefined) apply(el, text);
        }
    }
}

/**
 * ツールバーのボタンにクリック処理を登録する。処理後はキャンバスへフォーカスを戻す。
 * ポップオーバーを開くボタンと、入力欄・編集欄へフォーカスが移った場合は戻さない。
 * @param id - ボタンの ID。
 * @param fn - クリック時の処理。
 */
export function onClick(id: string, fn: (e: MouseEvent) => void): void {
    $(id).addEventListener('click', (e) => {
        fn(e);
        if (!isTextInput(document.activeElement) && !state.editing && id !== 'btn-style') canvasEl.focus();
    });
}

/**
 * 書き出し形式のメニューを開閉する。開くときはボタンの下に画面内へ収めて表示し、キーボードでもすぐ選べるよう先頭の項目へフォーカスを移す。
 * @param open - 開くなら true、閉じるなら false。
 */
export function setExportMenu(open: boolean): void {
    exportMenu.hidden = !open;
    $('btn-export').setAttribute('aria-expanded', String(open));
    if (!open) return;
    const r = $('btn-export').getBoundingClientRect();
    exportMenu.style.left = Math.max(4, Math.min(r.left, window.innerWidth - exportMenu.offsetWidth - 4)) + 'px';
    exportMenu.style.top = r.bottom + 4 + 'px';
    exportMenu.querySelector<HTMLButtonElement>('button')!.focus();
}

/**
 * ツールバーの幅に合わせてラベルの表示を決める。いったんすべてのラベルを表示し、横にあふれている間だけ
 * TOOLBAR_LABEL_COLLAPSE_ORDER の順に tb-compact を付けてラベルを隠す。最後に隠したラベルが大きいと余白が残るため、
 * 隠したボタンを重要なもの（順の後ろ）から 1 つずつ戻し、あふれるものだけ隠し直して、空いた幅にラベルを戻す。
 * すべて隠してもあふれる場合は横スクロールで残りを表示する。ラベルは見えなくするだけで読み上げ名とツールチップは残る。
 */
function fitToolbarLabels(): void {
    const tb = $('toolbar');
    /**
     * ツールバーがあふれていないかを返す（レイアウトを読み直す）。
     * @returns 収まっていれば true。
     */
    const fits = (): boolean => tb.scrollWidth <= tb.clientWidth;
    const buttons = TOOLBAR_LABEL_COLLAPSE_ORDER.map((id) => document.getElementById(id)).filter((el): el is HTMLElement => el !== null);
    for (const button of buttons) button.classList.remove('tb-compact');
    const collapsed: HTMLElement[] = [];
    for (const button of buttons) {
        if (fits()) break;
        button.classList.add('tb-compact');
        collapsed.push(button);
    }
    if (!fits()) return;
    for (const button of collapsed.reverse()) {
        button.classList.remove('tb-compact');
        if (!fits()) button.classList.add('tb-compact');
    }
}

/**
 * 選択状態に応じてツールバーの有効・無効と選択欄の値を更新し、開いているスタイルのポップオーバーを作り直す。
 * 選択が外れた場合はポップオーバーを閉じる。複数選択時は、中心トピック以外が 1 つでも含まれていれば削除できる。
 */
export function updateToolbar(): void {
    const sel = selected();
    const noSel = !sel;
    const count = selectedIds().length;
    const disabled: Record<string, boolean> = {
        'btn-add-child': noSel, 'btn-add-sibling': noSel, 'btn-add-parent': !sel || isCentral(sel),
        'btn-delete': !selectedEntries().some((e) => !isCentral(e)), 'btn-style': noSel, 'btn-boundary': noSel, 'btn-summary': noSel,
        'btn-relationship': count < 1 || count > 2, 'btn-label': noSel, 'btn-link': noSel, 'btn-image': noSel
    };
    for (const [id, value] of Object.entries(disabled)) $<HTMLButtonElement>(id).disabled = value;
    $('btn-relationship').setAttribute('aria-pressed', String(state.relationshipSourceId !== null));
    $('btn-note').classList.toggle('active', !notePanel.hidden);
    updatePropertyPanel();
    if (state.doc) {
        selLayout.value = state.doc.layout;
        selTheme.value = state.doc.theme;
    }
    if (!stylePopover.hidden) {
        if (sel) buildStylePopover();
        else stylePopover.hidden = true;
    }
}

/**
 * 表示文言とアイコンを入れ、ツールバー・書き出しメニュー・書式バーの操作を登録する。
 * main.ts から初期化時に 1 回だけ呼ぶ。登録した処理は Webview の寿命の間保持し、明示的に解除しない。
 */
export function installToolbar(): void {
    applyStaticTexts();
    for (const key of Object.keys(THEMES) as ThemeId[]) {
        const opt = document.createElement('option');
        opt.value = key;
        opt.textContent = M.themes[key];
        selTheme.appendChild(opt);
    }
    applyIcons(document);
    onClick('btn-add-child', addChild);
    onClick('btn-add-sibling', () => addSibling(false));
    onClick('btn-add-parent', insertParent);
    onClick('btn-add-floating', () => {
        // 画面の中央より少し右下に作り、中心付近のトピックと重なりにくくする
        const c = canvasSize();
        createFloatingTopic(toWorld(c.left + c.w * 0.6, c.top + c.h * 0.65));
    });
    onClick('btn-delete', () => deleteTopics(selectedTopmostEntries()));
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
                items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
            } else if (e.key === 'Escape') {
                setExportMenu(false);
                $('btn-export').focus();
            } else {
                return;
            }
            consume(e);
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
    // ツールバーの幅が変わるたびにラベルの表示を決め直す（監視の開始時にも 1 回呼ばれる）。ラベルの表示を変えてもツールバー自身の
    // 大きさは変わらないため、呼び出しは連鎖しない。Webview の寿命と同じ間だけ監視し、明示的な解除はしない
    new ResizeObserver(() => fitToolbarLabels()).observe($('toolbar'));
    $('btn-export').addEventListener('click', () => setExportMenu(exportMenu.hidden !== false));
    for (const imageFormat of ['png', 'svg', 'drawio'] as const) {
        onClick('btn-export-' + imageFormat, () => {
            setExportMenu(false);
            exportImage(imageFormat);
        });
    }
    onClick('btn-export-markdown', () => {
        setExportMenu(false);
        if (!state.doc || !finishEditing()) return;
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
        if (notePanel.hidden) openNotePanel();
        else closeNotePanel();
    });
    onClick('btn-note-close', closeNotePanel);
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
}
