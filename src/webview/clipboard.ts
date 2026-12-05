/**
 * @fileoverview トピックのコピー・切り取り・貼り付けと、画像の貼り付け。
 *
 * 実行境界: Webview。クリップボードにはタブインデントのテキストを書き、直前にコピーした構造（メモ・スタイル等）は内部に保持する。
 * 不変条件: 中心トピックは切り取らない。貼り付けたトピックの ID は振り直す。
 */
import { cloneWithNewIds, parseOutline, toOutline, type Topic } from '../shared/model';
import { deleteTopics } from './commands';
import { imagePreview, isTextInput, M, vscode } from './dom';
import { pasteTopicImage } from './images';
import { commit } from './render';
import { selected, selectedEntries, setSingleSelection } from './selection';
import { state } from './state';
import { type IndexEntry, isCentral, isDescendantOrSelf } from './topic-index';
import { ensureVisible } from './view';

/** 直前にコピー・切り取りしたトピック。テキストが一致する貼り付けでは構造ごと複製する。 */
interface ClipboardEntry {
    /** クリップボードへ書いたテキスト。 */
    text: string;
    /** コピーしたトピックの複製（文書内の順）。 */
    nodes: Topic[];
}

/** 直前にコピー・切り取りしたトピック。 */
let clipboard: ClipboardEntry | null = null;

/**
 * キャンバス上でクリップボード操作を扱うかを判定する。編集中・画像プレビュー中・入力欄では既定の動作に任せる。
 * @param e - クリップボードイベント。
 * @returns 扱う場合は true。
 */
function clipboardAllowed(e: ClipboardEvent): boolean {
    return !!(state.doc && !state.editing && !imagePreview.open && !isTextInput(e.target) && state.selectedId);
}

/**
 * コピー・切り取りの対象を返す。XMind と同じく選択中のすべてのトピックを対象にし、
 * 選択中の別のトピック（中心トピックを含む）の子孫は、その祖先の部分木に含まれるため除く。
 * @returns 対象の位置。文書内の順（索引の登録順は木の前順）に並べる。
 */
function clipboardEntries(): IndexEntry[] {
    const entries = selectedEntries();
    const top = entries.filter((e) => !entries.some((o) => o !== e && isDescendantOrSelf(state.index, o.node.id, e.node.id)));
    const order = [...state.index.keys()];
    return top.sort((a, b) => order.indexOf(a.node.id) - order.indexOf(b.node.id));
}

/**
 * トピックをクリップボードへタブインデントのテキストで書き込み、構造（メモ・スタイル等）も内部に保持する。
 * @param e - クリップボードイベント。
 * @param entries - 書き込むトピックの位置。
 */
function writeClipboard(e: ClipboardEvent, entries: IndexEntry[]): void {
    const text = entries.map((en) => toOutline(en.node, 0)).join('\n');
    clipboard = { text, nodes: entries.map((en) => JSON.parse(JSON.stringify(en.node)) as Topic) };
    e.clipboardData!.setData('text/plain', text);
    e.preventDefault();
}

/**
 * コピー・切り取り・貼り付けを登録する。
 * main.ts から初期化時に 1 回だけ呼ぶ。登録した処理は Webview の寿命の間保持し、明示的に解除しない。
 */
export function installClipboardHandlers(): void {
    document.addEventListener('copy',
        /**
         * 選択中のトピックを子孫ごとインデント付きテキストとしてコピーし、構造も内部に保持する。
         * @param e - クリップボードイベント。
         */
        (e) => {
            if (clipboardAllowed(e)) writeClipboard(e, clipboardEntries());
        });
    document.addEventListener('cut',
        /**
         * 選択中のトピックをコピーしてから削除する。中心トピックを含む場合は切り取らない（中心トピックは削除できないため）。
         * 削除後の選択は主選択の位置から決める。
         * @param e - クリップボードイベント。
         */
        (e) => {
            if (!clipboardAllowed(e)) return;
            const entries = clipboardEntries();
            if (entries.some(isCentral)) return;
            writeClipboard(e, entries);
            entries.sort((a, b) => (a.node.id === state.selectedId ? -1 : b.node.id === state.selectedId ? 1 : 0));
            deleteTopics(entries);
        });
    document.addEventListener('paste',
        /**
         * 画像は主選択の中に埋め込み、テキストは主選択の子として貼り付ける。
         * 直前にコピーしたトピックと同じテキストなら構造（メモ・スタイル等）ごと ID を振り直して複製し、それ以外はインデント付き
         * テキストとして取り込む。フリートピックをコピーした場合も、貼り付け先は木の中なので位置は持たせない。
         * @param e - クリップボードイベント。
         */
        (e) => {
            const data = e.clipboardData;
            const target = selected();
            if (!clipboardAllowed(e) || !data || !target) return;
            const imageItem = Array.from(data.items).find((item) => item.kind === 'file' && item.type.startsWith('image/'));
            const imageFile = imageItem?.getAsFile() || Array.from(data.files).find((file) => file.type.startsWith('image/'));
            if (imageItem || imageFile) {
                e.preventDefault();
                if (imageFile) void pasteTopicImage(imageFile, target.node);
                else vscode.postMessage({ type: 'error', message: M.errors.imagePasteFailed });
                return;
            }
            const text = data.getData('text/plain');
            let nodes: Topic[];
            if (clipboard && (text === clipboard.text || !text) && data.types.includes('text/plain')) {
                nodes = clipboard.nodes.map(cloneWithNewIds);
                nodes.forEach((n) => delete n.position);
            } else if (text) {
                nodes = parseOutline(text);
            } else {
                return;
            }
            if (!nodes.length) return;
            e.preventDefault();
            target.node.children.push(...nodes);
            target.node.collapsed = false;
            setSingleSelection(nodes[0].id);
            commit();
            ensureVisible(nodes[0].id);
        });
}
