/**
 * @fileoverview 表示位置（パン・ズーム）とキャンバス上の座標変換、選択トピックの近くに出す書式バーの配置。
 *
 * 実行境界: Webview。表示位置は state.view に持ち、変更のたびに vscode.setState へ保存する。
 * 不変条件: 書式バーは隣のトピックを覆わない位置を優先し、トピック追加ボタンは画面上の大きさを倍率によらず保つ。
 */
import { positionAnnotationEditor } from './annotations';
import { $, canvasEl, clamp, contextBar, viewportEl, vscode, zoomLabel } from './dom';
import { type Point } from './layout';
import { addButtonsVisible, updateSelectionVisual } from './render';
import { selectedIds } from './selection';
import { ADD_BUTTON_RADIUS, state, view } from './state';
import { positionEditor } from './text-editor';

/** 最小の拡大率。 */
const MIN_SCALE = 0.2;

/** 最大の拡大率。 */
const MAX_SCALE = 3;

/** 書式バーとトピックの間隔（px）。上の「+」ボタンや選択枠と重ならない距離にする。 */
const CONTEXT_BAR_GAP = 10;

/**
 * 表示位置を SVG へ適用し、拡大率の表示を更新して状態を保存する。表示位置に追従する入力欄と書式バーも置き直す。
 */
export function applyTransform(): void {
    viewportEl.setAttribute('transform', 'translate(' + view.tx + ',' + view.ty + ') scale(' + view.scale + ')');
    zoomLabel.textContent = Math.round(view.scale * 100) + '%';
    saveState();
    if (state.editing) positionEditor();
    if (state.annotationEditing) positionAnnotationEditor();
    positionContextBar();
}

/**
 * 表示位置とプロパティパネルの表示状態を保存する。Webview が再生成されたときに復元する。
 */
function saveState(): void {
    vscode.setState({ view: { scale: view.scale, tx: view.tx, ty: view.ty }, propertiesVisible: state.propertiesVisible });
}

/**
 * 選択トピックの書式バーを表示・配置する。1 つ以上選択していて、編集中・ドラッグ中・Esc 後でないときに表示する。
 * 複数選択中は主選択の近くに置き、塗り色・文字色は選択中のすべてに適用される（setStyle と同じ）。
 * 置き場所はトピックの上（中央そろえ）、下（「+」ボタンの下）、右の順に試し、ほかのトピックと重ならない最初の位置を選ぶ。
 * 隣のトピックを覆うと、そのトピックが見えずクリックも奪われるため。キャンバスの端に押し込まれた候補が選択トピック自身を
 * 覆う場合は最後の手段として扱い、どの候補も重なる場合は重なりの最も少ない位置にする。塗り色の見本には現在の塗り色を表示する。
 */
export function positionContextBar(): void {
    const ids = state.doc ? selectedIds() : [];
    const info = ids.length ? state.layout.get(ids[0]) : undefined;
    if (!info || !addButtonsVisible()) {
        contextBar.hidden = true;
        return;
    }
    $('context-swatch').style.background = info.colors.fill;
    contextBar.hidden = false;
    const c = canvasSize();
    const s = view.scale;
    const bw = contextBar.offsetWidth;
    const bh = contextBar.offsetHeight;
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
    ].map((p) => ({ x: Math.max(4, Math.min(p.x, c.w - bw - 4)), y: Math.max(4, Math.min(p.y, c.h - bh - 4)) }));
    /**
     * 書式バーをその位置に置いたときの重なりの大きさを数える。選択トピック自身は選択枠の余白（2px）だけ広げて判定する。
     * @param p - 書式バーの左上（キャンバス内の座標）。
     * @returns 重なるほかのトピックの数。選択トピック自身を覆う場合は 1000 を加える。
     */
    const overlaps = (p: Point): number => {
        // 選択トピック自身を覆う候補（キャンバスの端に押し込まれた場合）は、ほかのトピックを覆うより優先度を大きく下げる。
        // 下と右の候補は「+」ボタンの分だけ離して置くため、ボタンは覆わない
        const sx = nx - 2;
        const sy = ny - 2;
        const sw = nw + 4;
        const sh = nh + 4;
        let n = sx < p.x + bw && sx + sw > p.x && sy < p.y + bh && sy + sh > p.y ? 1000 : 0;
        for (const other of state.layout.values()) {
            if (other === info) continue;
            const ox = view.tx + other.x * s;
            const oy = view.ty + other.y * s;
            if (ox < p.x + bw && ox + other.w * s > p.x && oy < p.y + bh && oy + other.h * s > p.y) n++;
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
        if (n === 0) break;
    }
    contextBar.style.left = best.x + 'px';
    contextBar.style.top = best.y + 'px';
}

/**
 * キャンバスの大きさと画面上の位置を返す。大きさが 0 の場合（非表示中）は 800x600 とみなす。
 * @returns 大きさと位置。
 */
export function canvasSize(): { w: number; h: number; left: number; top: number } {
    const r = canvasEl.getBoundingClientRect();
    return { w: r.width || 800, h: r.height || 600, left: r.left, top: r.top };
}

/**
 * 全体が収まるように拡大率と位置を合わせる。
 * @param onlyShrink - true なら 100% を超えて拡大しない。false なら最大 150%。
 */
export function fitView(onlyShrink: boolean): void {
    const b = state.layout.bounds();
    const c = canvasSize();
    const pad = 60;
    let s = Math.min((c.w - pad * 2) / Math.max(b.w, 1), (c.h - pad * 2) / Math.max(b.h, 1));
    s = clamp(s, MIN_SCALE, onlyShrink ? 1 : MAX_SCALE);
    if (!onlyShrink) s = Math.min(s, 1.5);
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
export function zoomAt(factor: number, sx: number, sy: number): void {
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
export function zoomCenter(factor: number): void {
    const c = canvasSize();
    zoomAt(factor, c.w / 2, c.h / 2);
}

/**
 * 画面中央を保ち、実際の倍率を 5 ポイント変える。全体表示後の端数を保ち、拡大と縮小の往復で元に戻る。
 * @param direction - 1 は拡大、-1 は縮小。
 */
export function stepZoom(direction: 1 | -1): void {
    zoomCenter(clamp(view.scale + direction * 0.05, MIN_SCALE, MAX_SCALE) / view.scale);
}

/**
 * 画面座標をマインドマップの座標へ変換する。
 * @param clientX - 画面の X 座標。
 * @param clientY - 画面の Y 座標。
 * @returns マインドマップの座標。
 */
export function toWorld(clientX: number, clientY: number): Point {
    const c = canvasSize();
    return { x: (clientX - c.left - view.tx) / view.scale, y: (clientY - c.top - view.ty) / view.scale };
}

/**
 * トピックが画面端から 30px 以内に入るよう表示位置を最小限動かす。
 * @param id - トピック ID。非表示なら何もしない。
 */
export function ensureVisible(id: string): void {
    const info = state.layout.get(id);
    if (!info) return;
    const c = canvasSize();
    const m = 30;
    const left = view.tx + info.x * view.scale;
    const top = view.ty + info.y * view.scale;
    const right = left + info.w * view.scale;
    const bottom = top + info.h * view.scale;
    const dx = left < m ? m - left : right > c.w - m ? c.w - m - right : 0;
    const dy = top < m ? m - top : bottom > c.h - m ? c.h - m - bottom : 0;
    if (dx || dy) {
        view.tx += dx;
        view.ty += dy;
        applyTransform();
    }
}
