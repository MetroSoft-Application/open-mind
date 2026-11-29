/**
 * @fileoverview Webview のレイアウトで、囲み枠（とそのラベル）が隣の部分木のトピックに重ならないための間隔を計算する。
 * 実行境界: Webview。入力の数値だけを使い、DOM や保存データは変更しない。
 * 方針: 囲み枠の余白を部分木の領域に固定で足すと、地図全体が必要以上に大きくなる。そこで囲み枠が部分木の領域から
 * はみ出す量（はみ出し）だけを記録し、隣り合う兄弟の間で「はみ出しの合計 + BOUNDARY_MIN_GAP」が通常の間隔より大きい場合にだけ
 * 間隔を広げる。囲み枠のない兄弟どうしの間隔は変えない。
 */

/** 囲み枠と、隣の部分木のトピック（または隣の囲み枠）の間に最低限空ける間隔（px）。 */
export const BOUNDARY_MIN_GAP = 6;

/** 部分木の領域から、並びの前（左右展開では上、組織図では左）と後（下、右）へはみ出す量（px、0 以上）。 */
export interface Overhang {
    /** 並びの前へはみ出す量。 */
    before: number;
    /** 並びの後へはみ出す量。 */
    after: number;
}

/** はみ出しのない状態。 */
export const NO_OVERHANG: Overhang = { before: 0, after: 0 };

/**
 * 隣り合う兄弟の部分木の間隔を返す。どちらにもはみ出しがなければ通常の間隔のまま、あれば
 * 「前の部分木の後へのはみ出し + 次の部分木の前へのはみ出し + BOUNDARY_MIN_GAP」と通常の間隔の大きい方にする。
 * @param prevAfter - 前の部分木の後へのはみ出し。
 * @param nextBefore - 次の部分木の前へのはみ出し。
 * @param baseGap - 通常の間隔。
 * @returns 間隔（px）。
 */
export function siblingGap(prevAfter: number, nextBefore: number, baseGap: number): number {
    if (prevAfter <= 0 && nextBefore <= 0) return baseGap;
    return Math.max(baseGap, prevAfter + nextBefore + BOUNDARY_MIN_GAP);
}

/** 兄弟を並べるときの 1 つ分の大きさ。 */
export interface StackItem {
    /** 部分木の前に置くトピックのラベルの大きさ（左右展開でだけ使う。組織図では 0）。領域に含める。 */
    lead: number;
    /** 部分木の大きさ（左右展開では高さ、組織図では幅）。 */
    size: number;
    /** 部分木のはみ出し。 */
    overhang: Overhang;
}

/**
 * 兄弟を順に並べたときの全体の大きさと、各兄弟の間隔を返す。
 * @param items - 並び順の兄弟。空でもよい。
 * @param baseGap - 通常の間隔。
 * @returns total は lead と size と間隔の合計、gaps[i] は items[i] と items[i + 1] の間隔。
 */
export function stackSiblings(items: readonly StackItem[], baseGap: number): { total: number; gaps: number[] } {
    const gaps: number[] = [];
    let total = 0;
    items.forEach((item, index) => {
        total += item.lead + item.size;
        if (index < items.length - 1) {
            const gap = siblingGap(item.overhang.after, items[index + 1].overhang.before, baseGap);
            gaps.push(gap);
            total += gap;
        }
    });
    return { total, gaps };
}

/**
 * 子を持つ部分木全体のはみ出しを返す。自身の囲み枠のはみ出しと、子の並びの両端の子のはみ出しのうち、
 * 部分木の領域の端から子の並びまでの余り（offset）で吸収できない分の大きい方になる。
 * @param own - このトピック自身を囲む枠のはみ出し。
 * @param firstBefore - 並びの最初の子の、前へのはみ出し。
 * @param lastAfter - 並びの最後の子の、後へのはみ出し。
 * @param offsetBefore - 部分木の領域の前端から、子の並びの前端までの距離。
 * @param offsetAfter - 子の並びの後端から、部分木の領域の後端までの距離。
 * @returns はみ出し（0 以上）。
 */
export function subtreeOverhang(own: Overhang, firstBefore: number, lastAfter: number,
    offsetBefore: number, offsetAfter: number): Overhang {
    return {
        before: Math.max(0, own.before, firstBefore - offsetBefore),
        after: Math.max(0, own.after, lastAfter - offsetAfter)
    };
}

/**
 * 囲み枠が部分木の領域からはみ出す量を返す。囲み枠は部分木の最も外側の描画（トピックとトピックのラベル）から extent だけ外に出る。
 * 部分木の領域の端からその描画までに空き（inset）があれば、その分は領域の中に収まるため、はみ出しから差し引く。
 * @param extent - 最も外側の描画から囲み枠（ラベルを含む）の外端までの距離。
 * @param insetBefore - 部分木の領域の前端から、最も前にある描画までの距離。
 * @param insetAfter - 最も後にある描画から、部分木の領域の後端までの距離。
 * @returns はみ出し（0 以上）。
 */
export function boundaryOverhang(extent: Overhang, insetBefore: number, insetAfter: number): Overhang {
    return { before: Math.max(0, extent.before - insetBefore), after: Math.max(0, extent.after - insetAfter) };
}

/**
 * 子を持つ部分木で、領域の端から最も外側の描画までの距離（inset）を返す。
 * 描画はトピック自身（とそのラベル）か、子の並びの端の子のどちらかで、近い方になる。
 * @param selfBefore - 領域の前端から、トピック自身（ラベルを含む）の前端までの距離。
 * @param selfAfter - トピック自身の後端から、領域の後端までの距離。
 * @param offsetBefore - 領域の前端から、子の並びの前端までの距離。
 * @param offsetAfter - 子の並びの後端から、領域の後端までの距離。
 * @param firstBefore - 最初の子の、領域の前端から描画までの距離。
 * @param lastAfter - 最後の子の、描画から領域の後端までの距離。
 * @returns 前後それぞれの距離（0 以上）。
 */
export function nestedInset(selfBefore: number, selfAfter: number, offsetBefore: number, offsetAfter: number,
    firstBefore: number, lastAfter: number): Overhang {
    return {
        before: Math.max(0, Math.min(selfBefore, offsetBefore + firstBefore)),
        after: Math.max(0, Math.min(selfAfter, offsetAfter + lastAfter))
    };
}

/**
 * 組織図で、子の行を下げる量を返す。親からの横の連結線は親の下端から verticalGap / 2 の位置にあるため、
 * 子の囲み枠（ラベルを含む）が上へはみ出す量がその距離から BOUNDARY_MIN_GAP を引いた値を超える分だけ下げる。
 * @param childBefore - 各子の、自身を囲む枠の上へのはみ出し。
 * @param verticalGap - 親の下端と子の行の上端の通常の間隔。
 * @returns 下げる量（px、0 以上）。
 */
export function orgRowDrop(childBefore: readonly number[], verticalGap: number): number {
    const largest = Math.max(0, ...childBefore);
    if (largest <= 0) return 0;
    return Math.max(0, largest + BOUNDARY_MIN_GAP - verticalGap / 2);
}
