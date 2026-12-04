/**
 * @fileoverview メモパネル、左のプロパティパネル、スタイルのポップオーバー。
 *
 * 実行境界: Webview。テキスト・メモの入力はデバウンスして文書へ反映し、フォーカス中の入力欄は再描画で上書きしない。
 * 不変条件: パネルの操作は表示中のトピック 1 つだけに適用する（ポップオーバーの色は選択中のすべてに適用する）。
 */
import { format } from '../shared/messages';
import { countDescendants, type Topic, type TopicStyle } from '../shared/model';
import { applyStyleColor, setStyle, toggleCollapse } from './commands';
import {
    $, clearTimer, consume, isSaveKey, M, notePanel, noteText, noteTitle, propCollapsed, propColor, propFill,
    propNote, propPanel, propText, propX, propY, stylePopover
} from './dom';
import { removeTopicImage } from './images';
import { isValidColor } from './layout';
import { commit } from './render';
import { selected, selectedIds } from './selection';
import { state, view } from './state';
import { requestSave } from './text-editor';
import { onClick, setExportMenu, updateToolbar } from './toolbar';
import { type IndexEntry, isCentral, isFloatingRoot } from './topic-index';
import { applyTransform, canvasSize, positionContextBar } from './view';

/** メモ・プロパティの入力を文書へ反映するまでの待ち時間（ms）。入力ごとに edit を送らないためのデバウンス。 */
const NOTE_DEBOUNCE_MS = 600;

/** スタイルのポップオーバーに並べる色。小文字の `#rrggbb` で持ち、現在値との比較も小文字で行う。 */
const SWATCHES = [
    '#ffffff', '#f2f2f2', '#bfbfbf', '#595959', '#1a1a1a',
    '#fde2e1', '#ffe8cc', '#fff3bf', '#d3f9d8', '#d0ebff', '#e5dbff',
    '#e03131', '#f08c00', '#f2c200', '#2f9e44', '#1971c2', '#7048e8'
];

/** プロパティパネルで既知として扱い、「その他のプロパティ」に出さないキー。旧形式 markers は読み書き互換のため含めるが表示しない。 */
const PROP_KNOWN_KEYS = ['id', 'text', 'label', 'link', 'position', 'markers', 'note', 'image', 'style', 'collapsed', 'children'];

/** メモ反映のデバウンスタイマー。 */
let noteTimer: ReturnType<typeof setTimeout> | null = null;

/** プロパティパネルのテキスト・メモ反映のデバウンスタイマー。 */
let propTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * プロパティパネルを開閉し、開閉状態を記録する。キャンバス幅の変化後も同じマップ位置を表示するよう、中央の移動分だけパン位置を補正する。
 * @param visible - 表示するなら true。
 */
function setPropertiesVisible(visible: boolean): void {
    if (state.propertiesVisible === visible) return;
    const previousCanvasWidth = canvasSize().w;
    flushProps();
    state.propertiesVisible = visible;
    updatePropertyPanel();
    view.tx += (canvasSize().w - previousCanvasWidth) / 2;
    applyTransform();
}

/**
 * 開いているスタイルポップオーバーを閉じる。
 */
export function closePopovers(): void {
    stylePopover.hidden = true;
}

/**
 * ポップオーバーの開閉を切り替える。開く場合は内容を作り、ボタンの下に画面内へ収めて表示する。未選択の場合は開かない。
 * @param pop - ポップオーバー。
 * @param anchor - 基準のボタン。
 * @param build - 内容を作る関数。
 */
export function togglePopover(pop: HTMLElement, anchor: HTMLElement, build: () => void): void {
    const wasHidden = pop.hidden;
    closePopovers();
    if (!wasHidden || !selected()) return;
    build();
    pop.hidden = false;
    const r = anchor.getBoundingClientRect();
    pop.style.left = Math.max(4, Math.min(r.left, window.innerWidth - pop.offsetWidth - 4)) + 'px';
    pop.style.top = r.bottom + 4 + 'px';
}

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
export function buildStylePopover(): void {
    const sel = selected();
    if (!sel) return;
    const style: TopicStyle = sel.node.style || {};
    stylePopover.textContent = '';
    stylePopover.appendChild(buildSwatchSection(M.style.fill, 'fill', style.fill));
    stylePopover.appendChild(buildSwatchSection(M.style.color, 'color', style.color));
}

/**
 * メモパネルを開く。メモパネルの分だけキャンバスが狭くなるため、書式バーを置き直す。
 */
export function openNotePanel(): void {
    notePanel.hidden = false;
    updateNotePanel();
    updateToolbar();
    positionContextBar();
}

/**
 * 入力途中のメモを反映してからメモパネルを閉じる。
 */
export function closeNotePanel(): void {
    flushNote();
    notePanel.hidden = true;
    updateToolbar();
    positionContextBar();
}

/**
 * メモパネルを選択中トピックに合わせる。対象が変わる場合は前の対象の入力途中のメモを先に反映する。
 * 入力中（フォーカスあり）の同じトピックでは、外部更新で入力欄の値を上書きしない。
 */
export function updateNotePanel(): void {
    if (notePanel.hidden) return;
    const sel = selected();
    if (noteText.dataset.id && (!sel || noteText.dataset.id !== sel.node.id)) flushNote();
    if (!sel) {
        noteText.value = '';
        noteText.disabled = true;
        noteTitle.textContent = M.note.title;
        delete noteText.dataset.id;
        return;
    }
    noteText.disabled = false;
    noteTitle.textContent = format(M.note.titleFor, (sel.node.text || M.topics.empty).replace(/\n/g, ' '));
    if (noteText.dataset.id !== sel.node.id || document.activeElement !== noteText) noteText.value = sel.node.note || '';
    noteText.dataset.id = sel.node.id;
}

/**
 * トピックのメモを設定する。空のメモはキーごと削除する。
 * @param node - 対象のトピック。
 * @param value - メモ。
 * @returns 値が変わった場合は true。
 */
function setNote(node: Topic, value: string): boolean {
    if ((node.note || '') === value) return false;
    if (value) node.note = value;
    else delete node.note;
    return true;
}

/**
 * デバウンス中のメモを直ちに文書へ反映する。
 */
export function flushNote(): void {
    noteTimer = clearTimer(noteTimer);
    const info = noteText.dataset.id && state.doc ? state.index.get(noteText.dataset.id) : undefined;
    if (info && setNote(info.node, noteText.value)) commit();
}

/**
 * 入力中の Ctrl+S で、入力途中の内容を反映してから保存するようにする。
 * @param el - 入力欄。
 */
function saveOnCtrlS(el: HTMLElement): void {
    el.addEventListener('keydown', (e) => {
        if (!isSaveKey(e)) return;
        consume(e);
        requestSave();
    });
}

/**
 * トピックの種類の表示名を返す。
 * @param e - トピックの位置。
 * @returns 中心・主・サブ・フリートピックのいずれかの表示名。
 */
function kindLabel(e: IndexEntry): string {
    if (isCentral(e)) return M.props.kindCentral;
    if (isFloatingRoot(e)) return M.props.kindFloating;
    return e.depth === 1 ? M.props.kindMain : M.props.kindSub;
}

/**
 * 色の項目（入力欄・値の表示・既定に戻すボタン）を現在の値に合わせる。フォーカス中の入力欄は値を上書きしない。
 * @param input - 色の入力欄。
 * @param value - 現在の値。`#rrggbb` 形式でなければテーマの色を使っているものとして扱う。
 */
function updateColorField(input: HTMLInputElement, value: unknown): void {
    const valid = isValidColor(value);
    if (document.activeElement !== input) input.value = valid ? value.toLowerCase() : '#ffffff';
    $(input.id + '-value').textContent = valid ? value : M.props.reset;
    $<HTMLButtonElement>(input.id + '-reset').disabled = !valid;
}

/**
 * 入力欄にフォーカスがなければ値を設定する。再描画で入力中の値を上書きしないために使う。
 * @param input - 入力欄。
 * @param value - 設定する値。
 * @param force - フォーカスがあっても設定する場合は true。
 */
function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string, force = false): void {
    if (force || document.activeElement !== input) input.value = value;
}

/**
 * プロパティパネルを選択中のトピック（複数選択時は主選択）に合わせる。
 * 表示するトピックが変わる場合は、前のトピックの入力途中のテキスト・メモを先に反映する。
 * ファイルに手書きされた未知のキーは保存時に保持するため、編集はさせず内容だけを示す。
 */
export function updatePropertyPanel(): void {
    propPanel.hidden = !state.propertiesVisible;
    $('btn-properties').classList.toggle('active', state.propertiesVisible);
    $('btn-properties').setAttribute('aria-expanded', String(state.propertiesVisible));
    if (!state.propertiesVisible) return;
    const sel = selected();
    if (propText.dataset.id && (!sel || propText.dataset.id !== sel.node.id)) flushProps();
    const count = selectedIds().length;
    $('prop-empty').hidden = !!sel;
    $('prop-multi').hidden = count < 2;
    $('prop-multi').textContent = format(M.props.multi, count);
    $('prop-fields').hidden = !sel;
    if (!sel) {
        delete propText.dataset.id;
        return;
    }
    const n = sel.node;
    $<HTMLButtonElement>('prop-image-remove').disabled = !n.image;
    const changed = propText.dataset.id !== n.id;
    $('prop-kind').textContent = kindLabel(sel);
    setInputValue(propText, n.text, changed);
    setInputValue(propNote, n.note || '', changed);
    propText.dataset.id = n.id;
    const style: TopicStyle = n.style || {};
    updateColorField(propFill, style.fill);
    updateColorField(propColor, style.color);
    propCollapsed.checked = !!n.collapsed;
    propCollapsed.disabled = isCentral(sel) || !n.children.length;
    const floatingRoot = isFloatingRoot(sel);
    $('prop-position-row').hidden = !floatingRoot;
    if (floatingRoot && n.position) {
        setInputValue(propX, String(Math.round(n.position.x)));
        setInputValue(propY, String(Math.round(n.position.y)));
    }
    $('prop-id').textContent = n.id;
    $('prop-children').textContent = String(n.children.length);
    $('prop-descendants').textContent = String(countDescendants(n));
    const extra = Object.fromEntries(Object.keys(n).filter((k) => !PROP_KNOWN_KEYS.includes(k)).map((k) => [k, n[k]]));
    $('prop-extra-row').hidden = !Object.keys(extra).length;
    $('prop-extra').textContent = JSON.stringify(extra, null, 2);
}

/**
 * 読み込みに失敗したときに、メモとプロパティパネルの入力待ち（デバウンス中の反映と表示中のトピック）を破棄する。
 * 文書がなくなった後に古いトピックへ反映しないようにするため。
 */
export function resetPanelInputs(): void {
    noteTimer = clearTimer(noteTimer);
    delete noteText.dataset.id;
    propTimer = clearTimer(propTimer);
    delete propText.dataset.id;
    updatePropertyPanel();
}

/**
 * プロパティパネルで入力途中のテキストとメモを、表示中のトピックへ直ちに反映する。
 */
export function flushProps(): void {
    propTimer = clearTimer(propTimer);
    const info = propTarget();
    if (!info || !state.doc) return;
    let changed = false;
    if (info.node.text !== propText.value) {
        info.node.text = propText.value;
        changed = true;
    }
    if (setNote(info.node, propNote.value)) changed = true;
    if (changed) commit();
}

/**
 * プロパティパネルで表示中のトピックを返す。パネルの操作はこのトピック 1 つだけに適用する。
 * @returns トピックの位置。表示中のトピックがない場合は null。
 */
function propTarget(): IndexEntry | null {
    const id = propText.dataset.id;
    return id ? state.index.get(id) || null : null;
}

/**
 * 表示中のトピックの色を設定する。
 * @param key - fill または color。
 * @param value - `#rrggbb` 形式の色、または null（既定に戻す）。
 */
function setPropColor(key: 'fill' | 'color', value: string | null): void {
    const target = propTarget();
    if (!target) return;
    applyStyleColor(target.node, key, value);
    commit();
}

/**
 * 表示中のフリートピックの位置を入力欄の値にする。空欄・数値でない入力は無視する。
 */
function setPropPosition(): void {
    const target = propTarget();
    const x = Number(propX.value);
    const y = Number(propY.value);
    if (!target || !isFloatingRoot(target) || !Number.isFinite(x) || !Number.isFinite(y) || propX.value === '' || propY.value === '') return;
    target.node.position = { x, y };
    commit();
}

/**
 * ポップオーバーを閉じる操作、メモパネル、プロパティパネルの操作を登録する。
 * main.ts から初期化時に 1 回だけ呼ぶ。登録した処理は Webview の寿命の間保持し、明示的に解除しない。
 */
export function installPanels(): void {
    document.addEventListener('pointerdown',
        /**
         * メニュー・ポップオーバーとその開閉ボタン以外を押したら閉じる。
         * @param e - ポインタイベント。
         */
        (e) => {
            const target = e.target as Element;
            if (!target.closest('#popover-export') && !target.closest('#btn-export')) setExportMenu(false);
            if (!target.closest('.popover') && !target.closest('#btn-style') && !target.closest('#ctx-color')) closePopovers();
        });
    noteText.addEventListener('input', () => {
        clearTimer(noteTimer);
        noteTimer = setTimeout(flushNote, NOTE_DEBOUNCE_MS);
    });
    noteText.addEventListener('blur', flushNote);
    saveOnCtrlS(noteText);
    for (const el of [propText, propNote]) {
        // テキスト・メモの入力は、入力のたびではなく一定時間後にまとめて反映する（メモパネルと同じデバウンス）
        el.addEventListener('input', () => {
            clearTimer(propTimer);
            propTimer = setTimeout(flushProps, NOTE_DEBOUNCE_MS);
        });
        el.addEventListener('blur', flushProps);
        saveOnCtrlS(el);
    }
    propFill.addEventListener('change', () => setPropColor('fill', propFill.value));
    propColor.addEventListener('change', () => setPropColor('color', propColor.value));
    $('prop-fill-reset').addEventListener('click', () => setPropColor('fill', null));
    $('prop-color-reset').addEventListener('click', () => setPropColor('color', null));
    propCollapsed.addEventListener('change', () => {
        const target = propTarget();
        if (target && !!target.node.collapsed !== propCollapsed.checked) toggleCollapse(target.node.id);
    });
    onClick('prop-image-remove', () => {
        const target = propTarget();
        if (target) removeTopicImage(target.node.id);
    });
    propX.addEventListener('change', setPropPosition);
    propY.addEventListener('change', setPropPosition);
    onClick('btn-properties', () => setPropertiesVisible(!state.propertiesVisible));
    onClick('btn-properties-close', () => setPropertiesVisible(false));
}
