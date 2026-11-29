/**
 * @fileoverview src/webview/drag-geometry.ts の単体テスト。
 *
 * 検証する仕様: 上下（組織図では左右）のドラッグは並べ替えを優先し、兄弟の列から横（組織図では縦）へ離れたときだけ
 * フリートピックにすること。兄弟の上では並ぶ方向の前半・後半で前後に入れ、展開方向側の端だけ子にすること。
 * 回帰リスク: 子トピックを上下に動かして隙間に落としたとき、フリートピックや兄弟の子になってしまう不具合の再発。
 */
import { describe, expect, it } from 'vitest';
import { siblingDropZone, siblingSlot, type DragBox } from '../src/webview/drag-geometry';

/** 右側に縦に並ぶ 3 つの兄弟（左右展開）。高さ 20、間隔 12。 */
const right: DragBox[] = [
    { id: 'a', x: 100, y: 0, w: 60, h: 20, side: 1 },
    { id: 'b', x: 100, y: 32, w: 80, h: 20, side: 1 },
    { id: 'c', x: 100, y: 64, w: 50, h: 20, side: 1 }
];

/** 横に並ぶ 2 つの兄弟（組織図）。 */
const org: DragBox[] = [
    { id: 'a', x: 0, y: 100, w: 60, h: 30, side: 0 },
    { id: 'b', x: 80, y: 100, w: 60, h: 30, side: 0 }
];

describe('siblingSlot', () => {
    it('列の中の隙間に落とすと、最も近い兄弟の前後への並べ替えになる', () => {
        // a を b と c の間の隙間（y=58）へ
        expect(siblingSlot(right, 'a', 120, 58, false, 24)).toEqual({ id: 'b', zone: 'after' });
        // a を自分のすぐ下の隙間（y=26）へ: b の前なので順序は変わらない
        expect(siblingSlot(right, 'a', 120, 26, false, 24)).toEqual({ id: 'b', zone: 'before' });
    });

    it('列の横幅の範囲内なら、上下にどれだけ離れていても並べ替えにする（先頭の前・末尾の後）', () => {
        expect(siblingSlot(right, 'c', 120, -500, false, 24)).toEqual({ id: 'a', zone: 'before' });
        expect(siblingSlot(right, 'a', 120, 900, false, 24)).toEqual({ id: 'c', zone: 'after' });
    });

    it('列の横幅の範囲を余白より外へ離れるとフリートピック（null）にする。範囲の境界は並べ替えに含める', () => {
        // 列の横方向の範囲は x=100..180。余白 24 なら 76..204
        expect(siblingSlot(right, 'a', 76, 40, false, 24)).not.toBeNull();
        expect(siblingSlot(right, 'a', 204, 40, false, 24)).not.toBeNull();
        expect(siblingSlot(right, 'a', 75.9, 40, false, 24)).toBeNull();
        expect(siblingSlot(right, 'a', 204.1, 40, false, 24)).toBeNull();
    });

    it('兄弟のいないトピックは、列の範囲内では何もしない（stay）', () => {
        expect(siblingSlot([right[0]], 'a', 120, 300, false, 24)).toBe('stay');
        expect(siblingSlot([right[0]], 'a', 400, 10, false, 24)).toBeNull();
        expect(siblingSlot([], 'a', 0, 0, false, 24)).toBeNull();
    });

    it('組織図では横方向で並べ替え、列から上下へ離れたときだけフリートピックにする', () => {
        expect(siblingSlot(org, 'a', 125, 115, true, 24)).toEqual({ id: 'b', zone: 'after' });
        expect(siblingSlot(org, 'a', 2000, 115, true, 24)).toEqual({ id: 'b', zone: 'after' });
        expect(siblingSlot(org, 'a', 125, 200, true, 24)).toBeNull();
    });
});

describe('siblingDropZone', () => {
    const box: DragBox = { id: 'b', x: 100, y: 32, w: 80, h: 20, side: 1 };

    it('兄弟の上では、並ぶ方向の前半なら前、後半なら後にする（中央付近でも子にしない）', () => {
        expect(siblingDropZone(box, 140, 38, false, 0.3)).toBe('before');
        expect(siblingDropZone(box, 140, 46, false, 0.3)).toBe('after');
    });

    it('展開方向側の端（右側の兄弟では右端 30%）に落としたときだけ子にする', () => {
        expect(siblingDropZone(box, 157, 40, false, 0.3)).toBe('child');
        expect(siblingDropZone(box, 155, 40, false, 0.3)).not.toBe('child');
    });

    it('左側の兄弟（side < 0）では左端を子の領域にする', () => {
        const left: DragBox = { ...box, side: -1 };
        expect(siblingDropZone(left, 102, 40, false, 0.3)).toBe('child');
        // 右端（中心トピック側）は子にせず、並ぶ方向の後半なので後にする
        expect(siblingDropZone(left, 178, 46, false, 0.3)).toBe('after');
    });

    it('組織図では横方向で前後、下端 30% で子にする', () => {
        const o: DragBox = { id: 'b', x: 80, y: 100, w: 60, h: 30, side: 0 };
        expect(siblingDropZone(o, 90, 105, true, 0.3)).toBe('before');
        expect(siblingDropZone(o, 130, 105, true, 0.3)).toBe('after');
        expect(siblingDropZone(o, 110, 125, true, 0.3)).toBe('child');
    });
});
