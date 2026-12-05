/**
 * @fileoverview マインドマップ文書のトピック ID から、木構造上の位置（親・深さ・格納先の配列）を引く索引。
 *
 * 実行境界: Webview（DOM に依存しない純粋な処理。Webview の各モジュールとレイアウト計算、テストから使う）。
 * 主要な入出力: MindmapDoc -> トピック ID から IndexEntry への Map（木の前順。中心トピックの木、フリートピックの順）。
 * 副作用: なし。文書は読むだけで変更しない。
 * 不変条件: 索引は文書を変更するたびに作り直す。古い索引の parent・container は変更後の木と一致しない場合がある。
 */
import type { MindmapDoc, Topic } from '../shared/model';

/** トピックの木構造上の位置。 */
export interface IndexEntry {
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

/** トピック ID から木構造上の位置への対応。登録順は木の前順（中心トピックの木、続いてフリートピック）。 */
export type TopicIndex = Map<string, IndexEntry>;

/**
 * 文書の索引を作る。
 * @param doc - 正規化済みの文書。
 * @returns トピック ID から位置への対応。ID が重複する場合は後のトピックで上書きする（normalizeDoc が重複を除く前提）。
 */
export function buildIndex(doc: MindmapDoc): TopicIndex {
    const index: TopicIndex = new Map();
    /**
     * トピックと子孫を前順に登録する。
     * @param node - 対象のトピック。
     * @param parent - 親トピック。
     * @param depth - 深さ。
     * @param container - トピックを格納している配列。
     */
    const walk = (node: Topic, parent: Topic | null, depth: number, container: Topic[] | null): void => {
        index.set(node.id, { node, parent, depth, container });
        node.children.forEach((c) => walk(c, node, depth + 1, node.children));
    };
    walk(doc.root, null, 0, null);
    const floating = doc.floating || [];
    for (const n of floating) walk(n, null, 1, floating);
    return index;
}

/**
 * 中心トピックかを判定する。中心トピックは削除・移動・折りたたみ・兄弟の追加ができない。
 * @param e - トピックの位置。
 * @returns 中心トピックなら true。
 */
export function isCentral(e: IndexEntry): boolean {
    return e.container === null;
}

/**
 * フリートピックの最上位かを判定する。兄弟を持たず、位置（position）で配置される。
 * @param e - トピックの位置。
 * @returns フリートピックの最上位なら true。
 */
export function isFloatingRoot(e: IndexEntry): boolean {
    return e.parent === null && e.container !== null;
}

/**
 * id のトピックが ancestorId のトピック自身またはその子孫かを、索引の親をたどって判定する。
 * @param index - 現在の文書の索引。
 * @param ancestorId - 祖先候補の ID。
 * @param id - 判定する ID。索引にない ID は false。
 * @returns 自身または子孫なら true。
 */
export function isDescendantOrSelf(index: TopicIndex, ancestorId: string, id: string): boolean {
    for (let cur = index.get(id); cur; cur = cur.parent ? index.get(cur.parent.id) : undefined) {
        if (cur.node.id === ancestorId) return true;
    }
    return false;
}

/**
 * 索引の親をたどり、条件を満たす最も近い祖先（自身を含まない）を返す。
 * @param index - 現在の文書の索引。
 * @param id - 起点のトピック ID。
 * @param accept - 祖先を受け入れる条件。
 * @returns 条件を満たす祖先の位置。なければ undefined。
 */
export function closestAncestor(index: TopicIndex, id: string, accept: (entry: IndexEntry) => boolean): IndexEntry | undefined {
    const start = index.get(id);
    for (let cur = start?.parent ? index.get(start.parent.id) : undefined; cur; cur = cur.parent ? index.get(cur.parent.id) : undefined) {
        if (accept(cur)) return cur;
    }
    return undefined;
}

/**
 * 現在の木を走査してトピックの親を探す。索引は文書を変更した後 commit まで古いため、変更途中ではこちらを使う。
 * @param root - 探索を始める中心トピック。
 * @param node - 対象のトピック。
 * @returns 親。見つからなければ null。
 */
export function findParent(root: Topic, node: Topic): Topic | null {
    for (const c of root.children) {
        if (c === node) return root;
        const found = findParent(c, node);
        if (found) return found;
    }
    return null;
}
