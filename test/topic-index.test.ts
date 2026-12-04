/**
 * @fileoverview トピック索引（src/webview/topic-index.ts）の単体テスト。
 * 検証する仕様: 木の前順の登録、親・深さ・格納先、フリートピックの扱い、祖先判定、最も近い祖先の検索、走査による親の検索。
 * 回帰リスク: 索引の格納先や深さを誤ると、削除・移動・兄弟の追加・プロパティパネルの種類表示が別のトピックに作用する。
 */
import { describe, expect, it } from 'vitest';
import { normalizeDoc, type MindmapDoc } from '../src/shared/model';
import { buildIndex, closestAncestor, findParent, isCentral, isDescendantOrSelf, isFloatingRoot } from '../src/webview/topic-index';

/**
 * 中心・主・サブ・フリートピックを含む小さな文書を作る。
 * @returns 正規化済みの文書。
 */
function sampleDoc(): MindmapDoc {
    return normalizeDoc({
        root: {
            id: 'r', text: 'root', children: [
                { id: 'a', text: 'A', children: [{ id: 'a1', text: 'A1', children: [{ id: 'a11', text: 'A11' }] }, { id: 'a2', text: 'A2' }] },
                { id: 'b', text: 'B' }
            ]
        },
        floating: [{ id: 'f', text: 'F', position: { x: 1, y: 2 }, children: [{ id: 'f1', text: 'F1' }] }]
    });
}

describe('buildIndex', () => {
    it('中心トピックの木を前順に登録し、続けてフリートピックを登録する', () => {
        expect([...buildIndex(sampleDoc()).keys()]).toEqual(['r', 'a', 'a1', 'a11', 'a2', 'b', 'f', 'f1']);
    });

    it('親・深さ・格納先を記録し、フリートピックの最上位は深さ 1・親なし・格納先 floating とする', () => {
        const doc = sampleDoc();
        const index = buildIndex(doc);
        expect(index.get('r')).toMatchObject({ parent: null, depth: 0, container: null });
        expect(index.get('a1')!.parent).toBe(doc.root.children[0]);
        expect(index.get('a1')!.container).toBe(doc.root.children[0].children);
        expect(index.get('a11')!.depth).toBe(3);
        expect(index.get('f')).toMatchObject({ parent: null, depth: 1 });
        expect(index.get('f')!.container).toBe(doc.floating);
        expect(index.get('f1')!.depth).toBe(2);
    });

    it('中心トピックとフリートピックの最上位を判定する', () => {
        const index = buildIndex(sampleDoc());
        expect(isCentral(index.get('r')!)).toBe(true);
        expect(isCentral(index.get('f')!)).toBe(false);
        expect(isFloatingRoot(index.get('f')!)).toBe(true);
        expect(isFloatingRoot(index.get('f1')!)).toBe(false);
        expect(isFloatingRoot(index.get('r')!)).toBe(false);
    });
});

describe('祖先の判定と検索', () => {
    it('自身と子孫を祖先の配下と判定し、兄弟・祖先・存在しない ID は配下としない', () => {
        const index = buildIndex(sampleDoc());
        expect(isDescendantOrSelf(index, 'a', 'a')).toBe(true);
        expect(isDescendantOrSelf(index, 'a', 'a11')).toBe(true);
        expect(isDescendantOrSelf(index, 'a', 'b')).toBe(false);
        expect(isDescendantOrSelf(index, 'a11', 'a')).toBe(false);
        expect(isDescendantOrSelf(index, 'a', 'missing')).toBe(false);
        expect(isDescendantOrSelf(index, 'r', 'f1')).toBe(false);
    });

    it('自身を除いて条件を満たす最も近い祖先を返し、なければ undefined', () => {
        const index = buildIndex(sampleDoc());
        expect(closestAncestor(index, 'a11', () => true)?.node.id).toBe('a1');
        expect(closestAncestor(index, 'a11', (e) => e.depth === 0)?.node.id).toBe('r');
        expect(closestAncestor(index, 'f1', (e) => e.depth === 0)).toBeUndefined();
        expect(closestAncestor(index, 'r', () => true)).toBeUndefined();
        expect(closestAncestor(index, 'missing', () => true)).toBeUndefined();
    });

    it('索引が古くなった後も、現在の木を走査して親を見つける', () => {
        const doc = sampleDoc();
        const a1 = doc.root.children[0].children[0];
        const a11 = a1.children[0];
        // 索引を作り直さずに木を変更し、走査だけが現在の親を返すことを確かめる
        doc.root.children[1].children.push(a1.children.splice(0, 1)[0]);
        expect(findParent(doc.root, a11)).toBe(doc.root.children[1]);
        expect(findParent(doc.root, doc.floating![0])).toBeNull();
    });
});
