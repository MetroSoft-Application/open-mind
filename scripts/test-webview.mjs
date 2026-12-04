/**
 * @fileoverview Webview（dist/webview.js）の操作を、Chrome / Edge のヘッドレスで実際に動かして検証する回帰テスト。
 *
 * 対象環境: Windows / macOS / Linux の Node.js 22.12 以降。npm run test:webview（ビルド後に実行）から呼ぶ。
 * 前提条件: npm run build 済みであること。Chrome または Edge がインストールされていること（環境変数 OPEN_MIND_BROWSER でも指定可）。
 * 検証する仕様: キー操作（追加・削除・挿入・並べ替え・折りたたみ・移動・編集・IME の最初のキー・保存）、クリップボード、
 *   リンク（検証・Link マーク・Alt+クリック・二重に開かない）、注釈のクリック編集、関連線の作成、ドラッグ（子への移動・フリートピック化）、
 *   空ファイルの初期化と読み込み失敗の表示。結果は Host へ送るメッセージ（edit、error、openLink、save）と選択状態で判定する。
 * 方法: テストごとに srcdoc の iframe を作り、VS Code API の代わりに送信メッセージを記録する関数を注入する。Date.now は手動で進める
 *   時計に置き換え、ダブルクリック判定を決定的にする。新規トピックの ID は乱数のため、本文と構造だけを検証する。
 * 対象外: media/index.html の CSP は file: からスクリプトを読み込むために外すため、CSP の動作はこのテストでは検証しない。
 *   Edge は環境によって --dump-dom が何も出力しないため Chrome を優先する。Chrome がなく Edge でも結果を取得できない場合は、
 *   OPEN_MIND_BROWSER に動作するブラウザの実行ファイルを指定する。
 * 失敗条件: ブラウザが見つからない、結果を取得できない、1 件でも検証に失敗した場合は非 0 で終了する。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** リポジトリのルート。 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 使用するブラウザ。環境変数で指定がなければ OS ごとの既定の場所を探す。 */
const browser = [
    process.env.OPEN_MIND_BROWSER,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'
].find((p) => p && existsSync(p));

/** テストの入力にする小さな文書。a の子 3 つ、b、c とその子、a1 を囲む枠を持つ。 */
const BASE_DOC = {
    version: 1, layout: 'mindmap', theme: 'rainbow',
    boundaries: [{ id: 'bx', topicIds: ['a1'], text: 'BX' }],
    root: {
        id: 'r', text: 'Root', children: [
            { id: 'a', text: 'A', children: [{ id: 'a1', text: 'A1' }, { id: 'a2', text: 'A2', note: 'memo' }, { id: 'a3', text: 'A3' }] },
            { id: 'b', text: 'B', link: 'https://example.com/b' },
            { id: 'c', text: 'C', children: [{ id: 'c1', text: 'C1' }] }
        ]
    }
};

/** iframe 内で使う補助関数。t は検証、doc() は最後に送った文書を返す。 */
const HELPERS = String.raw`
const q = (s) => document.querySelector(s);
const canvas = q('#canvas');
const svgRoot = q('#mindmap');
const wait = (ms = 0) => new Promise((r) => setTimeout(r, ms));
function t(ok, message) { if (!ok) throw new Error(message); }
function eq(actual, expected, message) {
    const a = JSON.stringify(actual), e = JSON.stringify(expected);
    if (a !== e) throw new Error(message + ': expected ' + e + ' but got ' + a);
}
function posted(type) { return __posted.filter((m) => m.type === type); }
function doc() { const edits = posted('edit'); t(edits.length > 0, 'no edit was posted'); return JSON.parse(edits[edits.length - 1].text); }
function find(node, id) { if (node.id === id) return node; for (const c of node.children || []) { const f = find(c, id); if (f) return f; } return null; }
function texts(node) { return (node.children || []).map((c) => c.text); }
function selected() { return [...document.querySelectorAll('#layer-nodes .node.selected')].map((e) => e.getAttribute('data-id')); }
function key(k, o = {}) {
    const target = o.target || document.activeElement || document.body;
    const e = new KeyboardEvent('keydown', { key: k, code: o.code || '', keyCode: o.keyCode || 0, ctrlKey: !!o.ctrl, shiftKey: !!o.shift, altKey: !!o.alt, bubbles: true, cancelable: true });
    target.dispatchEvent(e);
    return e;
}
function type(text) { const el = document.activeElement; el.value = text; el.dispatchEvent(new Event('input', { bubbles: true })); }
function nodeEl(id) { return document.querySelector('#layer-nodes .node[data-id="' + CSS.escape(id) + '"]'); }
function center(el) { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }
function down(el, x, y, o = {}) {
    __advance(o.dt === undefined ? 1000 : o.dt);
    el.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: x, clientY: y, pointerId: 1, bubbles: true, cancelable: true, ctrlKey: !!o.ctrl, altKey: !!o.alt }));
}
function up(x, y) { svgRoot.dispatchEvent(new PointerEvent('pointerup', { button: 0, clientX: x, clientY: y, pointerId: 1, bubbles: true })); }
function move(x, y) { svgRoot.dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y, pointerId: 1, bubbles: true })); }
function click(id, o = {}) { const el = nodeEl(id).querySelector('rect'); const c = center(el); down(el, c.x, c.y, o); up(c.x, c.y); }
function drag(id, x, y) { const el = nodeEl(id).querySelector('rect'); const c = center(el); down(el, c.x, c.y); for (let i = 1; i <= 6; i++) move(c.x + (x - c.x) * i / 6, c.y + (y - c.y) * i / 6); up(x, y); }
function clip(kind, text) { const dt = new DataTransfer(); if (text !== undefined) dt.setData('text/plain', text); canvas.dispatchEvent(new ClipboardEvent(kind, { clipboardData: dt, bubbles: true, cancelable: true })); return dt.getData('text/plain'); }
`;

/** テスト本体。キーはテスト名（検証する仕様）、値は iframe 内で実行する async 関数の本体。input を省略すると BASE_DOC を使う。 */
const TESTS = [
    { name: 'Tab で子を追加して入力し、Enter で確定すると文書に反映されて新しいトピックを選択する', body: `
        click('a'); key('Tab'); type('新規'); key('Enter');
        const a = find(doc().root, 'a'); eq(texts(a), ['A1', 'A2', 'A3', '新規'], '子の並び'); eq(selected(), [a.children[3].id], '選択');` },
    { name: 'Enter は後ろ、Shift+Enter は前に兄弟を追加する', body: `
        click('a2'); key('Enter'); type('後'); key('Enter'); click('a2'); key('Enter', { shift: true }); type('前'); key('Enter');
        eq(texts(find(doc().root, 'a')), ['A1', '前', 'A2', '後', 'A3'], '兄弟の並び');` },
    { name: 'Delete は子孫ごと削除し、選択を次の兄弟、なければ前の兄弟、なければ親へ移す', body: `
        click('a2'); key('Delete'); eq(texts(find(doc().root, 'a')), ['A1', 'A3'], '削除後'); eq(selected(), ['a3'], '次の兄弟');
        key('Delete'); eq(selected(), ['a1'], '前の兄弟'); key('Delete'); eq(selected(), ['a'], '親');
        click('c'); key('Delete'); t(!find(doc().root, 'c1'), '子孫も削除する');` },
    { name: '中心トピックは Delete・Ctrl+Delete・切り取りで削除しない', body: `
        click('r'); key('Delete'); key('Delete', { ctrl: true }); eq(clip('cut'), '', '切り取らない');
        eq(posted('edit').length, 0, '文書を変更しない');` },
    { name: 'Ctrl+Delete はトピックだけを削除して子を同じ位置へ繰り上げ、最初の子を選択する', body: `
        click('a'); key('Delete', { ctrl: true }); eq(texts(doc().root), ['A1', 'A2', 'A3', 'B', 'C'], '繰り上げ'); eq(selected(), ['a1'], '選択');` },
    { name: 'Ctrl+Enter は親トピックを挿入し、元のトピックをその子にする', body: `
        click('b'); key('Enter', { ctrl: true }); type('親'); key('Enter');
        const d = doc().root; eq(texts(d), ['A', '親', 'C'], '挿入位置'); eq(texts(d.children[1]), ['B'], '元のトピック');` },
    { name: 'Alt+上下は兄弟の中で並べ替え、端より先へは動かさない', body: `
        click('a1'); key('ArrowUp', { alt: true }); eq(posted('edit').length, 0, '先頭より前へは動かない');
        key('ArrowDown', { alt: true }); key('ArrowDown', { alt: true }); key('ArrowDown', { alt: true });
        eq(texts(find(doc().root, 'a')), ['A2', 'A3', 'A1'], '末尾まで移動');` },
    { name: '- で折りたたみ + で展開し、折りたたみで隠れた選択は表示中の祖先へ移る', body: `
        click('a'); key('-'); t(find(doc().root, 'a').collapsed === true, '折りたたみ'); t(!nodeEl('a1'), '子を隠す');
        key('+'); t(!find(doc().root, 'a').collapsed, '展開');
        click('a2'); q('[data-toggle="a"]').dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1, bubbles: true, cancelable: true }));
        eq(selected(), ['a'], '祖先を選択');` },
    { name: '矢印キーは展開方向へ子、反対方向へ親に移り、子がなければ画面上の近いトピックへ移る', body: `
        click('a'); const side = nodeEl('a').getBoundingClientRect().left > nodeEl('r').getBoundingClientRect().left ? 'Right' : 'Left';
        key('Arrow' + side); t(['a1', 'a2', 'a3'].includes(selected()[0]), '子へ移動');
        key('Arrow' + (side === 'Right' ? 'Left' : 'Right')); eq(selected(), ['a'], '親へ移動');
        key('ArrowDown'); t(selected().length === 1 && selected()[0] !== 'a', '下のトピックへ移動');` },
    { name: 'F2 の編集を Esc で取り消すと文書を変えず、Space は既存テキストの末尾から追記する', body: `
        click('a1'); key('F2'); type('取消'); key('Escape'); eq(posted('edit').length, 0, '取消');
        key(' '); const ed = q('#node-editor'); eq([ed.value, ed.selectionStart], ['A1', 2], '末尾にカーソル');
        type('A1+'); key('Enter'); eq(find(doc().root, 'a1').text, 'A1+', '追記');` },
    { name: '文字キーは置き換え入力を始め、IME の最初のキーは既定動作を止めずに空の編集欄を開く', body: `
        click('a1'); key('x'); eq(q('#node-editor').value, 'x', '置き換え'); key('Escape', { target: q('#node-editor') });
        click('a2'); const e = key('Process', { keyCode: 229 }); t(!e.defaultPrevented, '既定動作を残す');
        eq([document.activeElement.id, q('#node-editor').value], ['node-editor', ''], '空の編集欄');` },
    { name: '編集中の Ctrl+S は入力途中の内容を文書へ反映してから保存を依頼する', body: `
        click('a1'); key('F2'); type('保存前'); key('s', { ctrl: true, target: q('#node-editor') });
        const i = __posted.findIndex((m) => m.type === 'save'); t(i > 0, 'save を送る');
        eq(JSON.parse(__posted.slice(0, i).filter((m) => m.type === 'edit').pop().text).root.children[0].children[0].text, '保存前', '保存前に反映');` },
    { name: 'コピーと貼り付けは構造（メモ）ごと ID を振り直して複製し、インデント付きテキストは木として取り込む', body: `
        click('a'); const text = clip('copy'); eq(text, 'A\\n\\tA1\\n\\tA2\\n\\tA3', 'テキスト');
        click('b'); clip('paste', text); const pasted = find(doc().root, 'b').children[0];
        eq([pasted.text, texts(pasted), pasted.children[1].note], ['A', ['A1', 'A2', 'A3'], 'memo'], '構造');
        t(pasted.id !== 'a' && pasted.children[0].id !== 'a1', 'ID を振り直す');
        click('c1'); clip('paste', '- x\\n  - y\\nz'); eq(texts(find(doc().root, 'c1')), ['x', 'z'], '最上位'); `},
    { name: '不正なリンクは保存せずエラーを送り、有効なリンクは保存する', body: `
        click('a1'); q('#btn-link').click(); type('javascript:alert(1)'); key('Enter');
        eq(posted('error').length, 1, 'エラー'); eq(document.activeElement.id, 'annotation-editor', '入力欄を維持');
        type('https://example.com/x'); key('Enter'); eq(find(doc().root, 'a1').link, 'https://example.com/x', '保存');` },
    { name: 'Link マークは押すとリンクを開き、ダブルクリックの 2 回目では二重に開かない。Alt+クリックでも開く', body: `
        const mark = q('[data-annotation-kind="link"][data-annotation-id="b"]'); const c = center(mark);
        down(mark, c.x, c.y); down(mark, c.x, c.y, { dt: 100 }); eq(posted('openLink').length, 1, '二重に開かない');
        down(mark, c.x, c.y, { dt: 1000 }); eq(posted('openLink').length, 2, '間隔を空ければ再度開く');
        const r = center(nodeEl('b').querySelector('rect')); down(nodeEl('b').querySelector('rect'), r.x, r.y, { alt: true });
        eq(posted('openLink').map((m) => m.url), ['https://example.com/b', 'https://example.com/b', 'https://example.com/b'], 'Alt+クリック');` },
    { name: '描画された囲み枠のラベルを押すとその位置で編集でき、Enter で保存する', body: `
        const label = q('[data-annotation-kind="boundary"] [data-annotation-text]'); const c = center(label);
        down(label, c.x, c.y); eq([document.activeElement.id, q('#annotation-editor').value], ['annotation-editor', 'BX'], '編集欄');
        type('BX2'); key('Enter'); eq(doc().boundaries[0].text, 'BX2', '保存');` },
    { name: '2 つ選択して関連線ボタンを押すと関連線を作る', body: `
        click('a1'); click('c1', { ctrl: true }); q('#btn-relationship').click();
        const rel = doc().relationships; eq([rel.length, rel[0].from, rel[0].to], [1, 'c1', 'a1'], '主選択から追加選択へ');` },
    { name: '兄弟でないトピックの中央へのドラッグは子への移動、兄弟の上へは並べ替え、列から離れた背景へはフリートピック化になる', body: `
        const c = center(nodeEl('c').querySelector('rect')); drag('a3', c.x, c.y); eq(texts(find(doc().root, 'c')), ['C1', 'A3'], '子へ移動');
        const a1 = nodeEl('a1').querySelector('rect').getBoundingClientRect(); drag('a2', a1.left + a1.width / 2, a1.top + 2);
        eq(texts(find(doc().root, 'a')), ['A2', 'A1'], '兄弟の前へ並べ替え');
        // ドロップ先は、すべてのトピックより下で、主トピックの列から離れた左端寄りの背景にする（フォントや OS による配置の差に左右されない）
        const box = svgRoot.getBoundingClientRect();
        const below = Math.max(...[...document.querySelectorAll('#layer-nodes .node')].map((n) => n.getBoundingClientRect().bottom)) + 40;
        const drop = { x: box.left + 20, y: Math.min(below, box.bottom - 10) };
        t(!document.elementFromPoint(drop.x, drop.y)?.closest('.node'), 'ドロップ先が背景であること');
        drag('b', drop.x, drop.y);
        const f = doc().floating; eq([f.length, f[0].text], [1, 'B'], 'フリートピック'); t(Number.isFinite(f[0].position.x), '位置を持つ');` },
    { name: '空のファイルは既定の中心トピックと主トピック 4 つで初期化して送る', input: '', body: `
        const d = doc(); eq(d.root.children.length, 4, '主トピック'); t(!!d.root.text, '中心トピック');` },
    { name: '読み込めない文書はエラーを表示して描画しない', input: '{ "version": 1, ', body: `
        t(!q('#error-overlay').hidden, 'エラー表示'); t(!!q('#error-message').textContent, '理由'); eq(document.querySelectorAll('#layer-nodes .node').length, 0, '描画しない');` }
];

/**
 * テスト 1 件分の iframe の HTML を作る。
 * @param test - テスト。
 * @param index - 番号（結果の報告に使う）。
 * @returns HTML。
 */
function frameHtml(test, index) {
    const media = path.join(root, 'media');
    let html = readFileSync(path.join(media, 'index.html'), 'utf8').replace(/<meta http-equiv="Content-Security-Policy"[\s\S]*?>/, '');
    html = html.split('{{language}}').join('ja').split('{{nonce}}').join('n')
        .split('{{styleUri}}').join(pathToFileURL(path.join(media, 'main.css')).href)
        .split('{{scriptUri}}').join(pathToFileURL(path.join(root, 'dist', 'webview.js')).href);
    const input = test.input !== undefined ? test.input : JSON.stringify(BASE_DOC, null, 2) + '\n';
    const json = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
    const prelude = `<script>
window.__posted = [];
let __t = 1700000000000; Date.now = () => (__t += 1); window.__advance = (ms) => { __t += ms; };
window.acquireVsCodeApi = () => ({ postMessage: (m) => window.__posted.push(JSON.parse(JSON.stringify(m))), getState: () => undefined, setState() {} });
Element.prototype.setPointerCapture = function () {}; Element.prototype.releasePointerCapture = function () {}; Element.prototype.hasPointerCapture = function () { return false; };
</script>`;
    const run = `<script>
${HELPERS}
(async () => {
    try {
        window.dispatchEvent(new MessageEvent('message', { data: { type: 'update', text: ${json(input)} } }));
        await wait(20);
        await (async () => { ${test.body} })();
        await wait(20);
        parent.__report(${index}, null);
    } catch (err) {
        parent.__report(${index}, String(err && err.stack || err));
    }
})();
</script>`;
    return html.replace(/<script nonce="n" src="([^"]+)"><\/script>/, (m) => prelude + m + run);
}

/**
 * すべてのテストの iframe を並べた親ページを作る。結果は __result 要素に JSON で書く。
 * @returns HTML。
 */
function pageHtml() {
    const esc = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    const frames = TESTS.map((test, i) => `<iframe style="width:1000px;height:700px;border:0" srcdoc="${esc(frameHtml(test, i))}"></iframe>`).join('\n');
    return `<!DOCTYPE html><html><body><script>
const results = new Array(${TESTS.length}).fill(undefined);
/** 結果を書き出す。全件そろったとき、または時間切れ（構文エラーや停止で報告されないテストがある）のときに 1 回だけ呼ぶ。 */
let written = false;
const write = () => {
    if (written) return;
    written = true;
    const pre = document.createElement('pre'); pre.id = '__result';
    pre.textContent = JSON.stringify(results.map((r) => r === undefined ? '結果が報告されませんでした（構文エラーまたは停止）' : r));
    document.body.appendChild(pre);
};
window.__report = (i, error) => {
    results[i] = error;
    if (results.every((r) => r !== undefined)) write();
};
setTimeout(write, 30000);
</script>${frames}</body></html>`;
}

if (!browser) {
    console.error('Chrome または Edge が見つかりません。環境変数 OPEN_MIND_BROWSER にブラウザの実行ファイルを指定してください。');
    process.exit(2);
}
if (!existsSync(path.join(root, 'dist', 'webview.js'))) {
    console.error('dist/webview.js がありません。先に npm run build を実行してください。');
    process.exit(2);
}
const tmp = mkdtempSync(path.join(os.tmpdir(), 'open-mind-webview-test-'));
try {
    const file = path.join(tmp, 'tests.html');
    writeFileSync(file, pageHtml());
    const dom = execFileSync(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
        `--user-data-dir=${path.join(tmp, 'profile')}`, '--window-size=1100,800', '--allow-file-access-from-files',
        '--virtual-time-budget=60000', '--dump-dom', pathToFileURL(file).href],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 180000, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /<pre id="__result">([\s\S]*?)<\/pre>/.exec(dom);
    if (!m) throw new Error('テスト結果を取得できませんでした（ブラウザがページを実行できなかった可能性があります）。');
    const results = JSON.parse(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
    let failed = 0;
    TESTS.forEach((test, i) => {
        if (results[i] === null) {
            console.log(`  OK ${test.name}`);
        } else {
            failed++;
            console.log(`  NG ${test.name}\n      ${String(results[i]).split('\n')[0]}`);
        }
    });
    console.log(`\nWebview の操作テスト: ${TESTS.length - failed} 件合格、${failed} 件失敗（${path.basename(browser)}）`);
    process.exitCode = failed ? 1 : 0;
} finally {
    rmSync(tmp, { recursive: true, force: true });
}
