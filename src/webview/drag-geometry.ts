/**
 * @fileoverview トピックのドラッグで、ドロップ位置を「兄弟の前後への並べ替え」「子への移動」「何もしない」「フリートピック化」の
 * どれとして扱うかを決める幾何の判定。
 *
 * 実行境界: Webview（DOM・状態に依存しない純粋関数。pointer.ts から配置情報と座標を渡して使い、テストからも直接呼ぶ）。
 * 不変条件: 上下（組織図では左右）に動かす操作は並べ替えを優先し、兄弟の列から横（組織図では縦）へ離れたときだけ
 *           フリートピックにする。兄弟の上でも、子にするのは展開方向側の端だけにする。
 */

/** ドロップ時の挿入位置。child は子として末尾、before・after は兄弟として前後。 */
export type DragDropZone = 'child' | 'before' | 'after';

/** 判定に使うトピックの配置（マインドマップの座標）。 */
export interface DragBox {
    /** トピック ID。 */
    id: string;
    /** 左端。 */
    x: number;
    /** 上端。 */
    y: number;
    /** 幅。 */
    w: number;
    /** 高さ。 */
    h: number;
    /** 展開方向。1 は右、-1 は左、0 は中心トピック。組織図では判定に使わない（org 引数で分ける）。 */
    side: number;
}

/**
 * 兄弟の上に落としたときの挿入位置を決める。
 * 兄弟の並ぶ方向（左右展開では縦、組織図では横）の前半なら前、後半なら後にし、
 * 展開方向側の端（左右展開では外側、組織図では下側）の childZone の割合だけを子にする。
 * @param box - ドロップ先の兄弟の配置。
 * @param wx - ドロップ位置の X 座標。
 * @param wy - ドロップ位置の Y 座標。
 * @param org - 組織図なら true。
 * @param childZone - 子にする端の割合（0 から 1）。
 * @returns 挿入位置。
 */
export function siblingDropZone(box: DragBox, wx: number, wy: number, org: boolean, childZone: number): DragDropZone {
    const childRel = org
        ? (wy - box.y) / box.h
        : box.side < 0 ? 1 - (wx - box.x) / box.w : (wx - box.x) / box.w;
    if (childRel > 1 - childZone) {
        return 'child';
    }
    const alongRel = org ? (wx - box.x) / box.w : (wy - box.y) / box.h;
    return alongRel < 0.5 ? 'before' : 'after';
}

/**
 * トピックの上でないドロップ位置を、兄弟の間への並べ替えとして解釈する。
 * 列（左右展開では縦の列、組織図では横の行）の横方向（組織図では縦方向）の範囲内なら、並ぶ方向の距離は問わずに並べ替えにする。
 * 列の方向で最も近い兄弟の前後に入れ、先頭より前なら先頭の前、末尾より後なら末尾の後になる。
 * @param column - ドラッグ中のトピックと同じ列のトピック（自分自身を含む。マインドマップの主トピックは同じ側だけ）。
 * @param selfId - ドラッグ中のトピック ID。
 * @param wx - ドロップ位置の X 座標。
 * @param wy - ドロップ位置の Y 座標。
 * @param org - 組織図なら true。
 * @param margin - 列の範囲を列の外側へ広げる幅（マインドマップの座標）。少し横にずれても並べ替えのままにするため。
 * @returns 兄弟の前後のドロップ先。列の範囲内で兄弟がいなければ 'stay'（何もしない）。範囲外なら null（フリートピックにする）。
 */
export function siblingSlot(
    column: DragBox[],
    selfId: string,
    wx: number,
    wy: number,
    org: boolean,
    margin: number
): { id: string; zone: 'before' | 'after' } | 'stay' | null {
    if (!column.length) {
        return null;
    }
    const crossMin = Math.min(...column.map((b) => (org ? b.y : b.x))) - margin;
    const crossMax = Math.max(...column.map((b) => (org ? b.y + b.h : b.x + b.w))) + margin;
    const cross = org ? wy : wx;
    if (cross < crossMin || cross > crossMax) {
        return null;
    }
    const others = column.filter((b) => b.id !== selfId);
    if (!others.length) {
        return 'stay';
    }
    const along = org ? wx : wy;
    let best = others[0];
    let bestDist = Infinity;
    for (const b of others) {
        const dist = Math.abs(along - (org ? b.x + b.w / 2 : b.y + b.h / 2));
        if (dist < bestDist) {
            best = b;
            bestDist = dist;
        }
    }
    const center = org ? best.x + best.w / 2 : best.y + best.h / 2;
    return { id: best.id, zone: along < center ? 'before' : 'after' };
}
