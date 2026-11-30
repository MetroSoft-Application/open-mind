/**
 * @fileoverview README 用の画像を、実機の VS Code のウィンドウ全体で撮影する。
 * VSIX を一時プロファイルの VS Code に通常の拡張機能としてインストールし（開発ホストは使わない）、サイドバーを閉じた
 * 1280x800 のウィンドウで撮影用の文書を 1 つずつ Open-Mind で開き、タイトルバーからステータスバーまでを PNG に保存する。
 *
 * 使い方: node capture.mjs <VSIX> <撮影用の文書のフォルダ> <出力フォルダ>
 * 出力: SHOTS の各ファイル（resources/ と同じ名前）と capture.json（日時、VS Code、ウィンドウの大きさ、タイトル、拡張機能の版）。
 * 環境変数:
 *   OPENMIND_SHOT_VSCODE    - 使う Code.exe。省略時はリポジトリの .vscode-test にある最新の VS Code。
 *   OPENMIND_PLAYWRIGHT_FROM - playwright-core を解決できる package.json。省略時は markdown-easy-visual-editor のもの。
 *   OPENMIND_SHOT_PORT       - VS Code のリモートデバッグのポート。省略時は 9338。使用中なら中止する。
 * 前提: Windows。利用者の VS Code のプロファイルは使わず、最後に起動した VS Code を終了して一時フォルダを消す。
 * 失敗条件: インストールの失敗、Webview が開かない、ウィンドウの大きさやタイトルが想定と違う場合は非 0 で終了する。
 */
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [vsix, fixturesDir, outDir] = process.argv.slice(2);
if (!vsix || !fixturesDir || !outDir) throw new Error('usage: node capture.mjs <vsix> <fixturesDir> <outDir>');

/** 撮影する画像。file は resources/ の名前。hero はプロパティパネルを開き、select のトピックを選んだ状態で撮る。 */
const SHOTS = [
  { fixture: 'hero.openmind', file: 'image1.png', hero: true, select: 'dev' },
  { fixture: 'mindmap.openmind', file: 'readme-mindmap.png' },
  { fixture: 'logic.openmind', file: 'readme-logic.png' },
  { fixture: 'org.openmind', file: 'readme-org.png' },
  { fixture: 'floating.openmind', file: 'readme-floating.png' },
  { fixture: 'annotations.openmind', file: 'readme-annotations.png' },
  { fixture: 'image.openmind', file: 'readme-image.png' }
];
/** ウィンドウの内側の大きさ。サイドバーを閉じればツールバーとステータスバーが最後まで収まり、README で縮小しても読める。 */
const WINDOW = { width: 1280, height: 800 };
/** 起動する VS Code のリモートデバッグのポート。OPENMIND_SHOT_PORT で変えられる。 */
const PORT = Number(process.env.OPENMIND_SHOT_PORT || 9338);
// 既に使われているポートだと別のプロセスへ接続してしまうため、起動前に確かめて中止する
if (await fetch(`http://127.0.0.1:${PORT}/json/version`).then(() => true, () => false)) {
  throw new Error(`ポート ${PORT} は使用中です。OPENMIND_SHOT_PORT で別のポートを指定してください。`);
}

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
/**
 * 使う VS Code の Code.exe を返す。
 * @returns {string} パス。
 */
function findCode() {
  if (process.env.OPENMIND_SHOT_VSCODE) return process.env.OPENMIND_SHOT_VSCODE;
  const base = path.join(repo, '.vscode-test');
  // 版番号は文字列ではなく数値として比べる（1.99.0 より 1.148.0 を新しいと判断する）
  const ver = (d) => d.replace('vscode-win32-x64-archive-', '').split('.').map(Number);
  const newer = (a, b) => { const x = ver(a); const y = ver(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] || 0) - (y[i] || 0); return 0; };
  const dirs = existsSync(base) ? readdirSync(base).filter((d) => d.startsWith('vscode-win32-x64-archive-')).sort(newer) : [];
  if (!dirs.length) throw new Error('.vscode-test に VS Code がありません。npm run test:extension で取得するか OPENMIND_SHOT_VSCODE を指定してください。');
  return path.join(base, dirs.at(-1), 'Code.exe');
}
const CODE = findCode();
/**
 * code.cmd が呼び出す cli.js を返す。版ごとに「<コミット>/resources/app/out/cli.js」または「resources/app/out/cli.js」にある。
 * code.cmd をシェル経由で呼ぶと引用符の扱いで止まることがあるため、Code.exe と cli.js を直接起動する。
 * @returns {string} パス。
 */
function findCli() {
  const dir = path.dirname(CODE);
  const candidates = [path.join(dir, 'resources', 'app', 'out', 'cli.js'),
    ...readdirSync(dir).map((d) => path.join(dir, d, 'resources', 'app', 'out', 'cli.js'))];
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error('cli.js が見つかりません: ' + dir);
  return found;
}
const CLI = findCli();
const PLAYWRIGHT_FROM = process.env.OPENMIND_PLAYWRIGHT_FROM || 'E:/source/markdown-easy-visual-editor/package.json';
let chromium;
try {
  ({ chromium } = createRequire(PLAYWRIGHT_FROM)('playwright-core'));
} catch {
  throw new Error(`playwright-core を ${PLAYWRIGHT_FROM} から解決できません。SKILL.md の「環境」に従い OPENMIND_PLAYWRIGHT_FROM を指定してください。`);
}

await mkdir(outDir, { recursive: true });
const root = await mkdtemp(path.join(os.tmpdir(), 'openmind-readme-'));
const ws = path.join(root, 'workspace');
const data = path.join(root, 'data');
const ext = path.join(root, 'ext');
await mkdir(ws, { recursive: true });
for (const f of await readdir(fixturesDir)) await copyFile(path.join(fixturesDir, f), path.join(ws, f));
await mkdir(path.join(data, 'User', 'globalStorage'), { recursive: true });
await writeFile(path.join(data, 'User', 'settings.json'), JSON.stringify({
  'workbench.colorTheme': 'Default Light Modern',
  'workbench.startupEditor': 'none',
  'workbench.secondarySideBar.defaultVisibility': 'hidden',
  'chat.disableAIFeatures': true,
  // 更新の通知（タイトルバーの Update ボタンと設定アイコンのバッジ）が写り込まないよう、更新確認を止める
  'update.mode': 'none',
  'extensions.autoCheckUpdates': false,
  // 新しいウィンドウは直前のウィンドウの大きさを引き継ぐ。直前の状態は下の storage.json で WINDOW の大きさにしておく
  'window.newWindowDimensions': 'inherit',
  // README と同じ英語で表示する
  'openMind.language': 'en'
}));
// Electron では CDP からウィンドウの大きさを変えられないため、VS Code が保存するウィンドウ状態を先に書いておく
await writeFile(path.join(data, 'User', 'globalStorage', 'storage.json'), JSON.stringify({
  windowsState: { lastActiveWindow: { uiState: { mode: 1, x: 40, y: 40, ...WINDOW } }, openedWindows: [] }
}));
const env = { ...process.env };
// VS Code 内のターミナルから実行すると VS Code が Node として起動してしまうため消す
delete env.ELECTRON_RUN_AS_NODE;
delete env.VSCODE_DEV;
/**
 * VS Code の CLI を実行する（code.cmd と同じく ELECTRON_RUN_AS_NODE を付けて Code.exe で cli.js を動かす）。
 * @param {string[]} args - 引数。
 * @returns {import('node:child_process').SpawnSyncReturns<string>} 結果。
 */
const cli = (args) => spawnSync(CODE, [CLI, '--user-data-dir', data, '--extensions-dir', ext, ...args],
  { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 120000 });
const inst = cli(['--install-extension', path.resolve(vsix), '--force']);
if (inst.status !== 0) throw new Error('install failed: ' + inst.stdout + inst.stderr + (inst.error || ''));
console.log('installed', CODE);

const proc = spawn(CODE, [
  `--user-data-dir=${data}`, `--extensions-dir=${ext}`,
  '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust',
  `--remote-debugging-port=${PORT}`, '--new-window', ws
], { stdio: 'ignore', env });

/**
 * 条件が満たされるまで待つ。
 * @param {() => Promise<boolean>} fn - 条件。
 * @param {number} [ms] - 上限時間。
 */
async function until(fn, ms = 60000) {
  const start = Date.now();
  for (;;) {
    try { if (await fn()) return; } catch { /* 起動途中は再試行する */ }
    if (Date.now() - start > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 300));
  }
}

const log = { date: new Date().toISOString(), vsix: path.resolve(vsix), code: CODE, window: WINDOW, shots: SHOTS.map((s) => s.file) };
let browser;
try {
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  console.log('connected');
  let page;
  await until(async () => {
    page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().includes('workbench'));
    return !!page && (await page.locator('.explorer-folders-view .monaco-list-row').count()) > 0;
  });
  await page.waitForTimeout(1500);
  log.size = await page.evaluate(() => ({ innerWidth: window.innerWidth, innerHeight: window.innerHeight }));
  log.title = await page.title();
  log.extensions = cli(['--list-extensions', '--show-versions']).stdout.trim();
  if (log.size.innerWidth !== WINDOW.width || log.size.innerHeight !== WINDOW.height) throw new Error('window size: ' + JSON.stringify(log.size));
  if (log.title.includes('Extension Development Host')) throw new Error('development host: ' + log.title);

  // 7 枚とも同じ構成にし、ツールバーとステータスバーが切れない幅を確保するため、サイドバーを閉じて撮る
  await page.keyboard.press('Control+B');
  await page.waitForTimeout(800);

  for (const shot of SHOTS) {
    // サイドバーを閉じているため、Quick Open で開く
    await page.keyboard.press('Control+P');
    await page.waitForTimeout(500);
    await page.keyboard.type(shot.fixture);
    await page.waitForTimeout(800);
    await page.keyboard.press('Enter');
    let frame;
    await until(async () => {
      // 閉じた文書のフレームは位置の取得が返らなくなるため、切り離し済みのものを除き、取得にも時間制限を付ける
      for (const f of page.frames()) {
        if (f.isDetached() || !(await f.locator('#toolbar').count().catch(() => 0))) continue;
        const box = await f.locator('#canvas').boundingBox({ timeout: 1000 }).catch(() => null);
        if (box && box.width > 0) { frame = f; return true; }
      }
      return false;
    });
    await page.waitForTimeout(1500);
    if (shot.hero && !(await frame.locator('#prop-panel').isVisible())) {
      // パネルを先に開き、狭くなったキャンバスに合わせて全体表示する
      await frame.locator('#btn-properties').click();
      await page.waitForTimeout(800);
    }
    await frame.locator('#btn-fit').click();
    await page.waitForTimeout(500);
    if (shot.select) {
      await frame.locator(`.node[data-id="${shot.select}"]`).first().click();
    } else {
      // キャンバスの余白をクリックして選択を外し、マップだけが見える状態にする
      const c = await frame.locator('#canvas').boundingBox();
      await page.mouse.click(c.x + 8, c.y + c.height - 8);
    }
    // ボタン操作で横にスクロールしたツールバーを、開いた直後と同じ左端の位置へ戻す
    await frame.evaluate(() => { document.getElementById('toolbar').scrollLeft = 0; });
    await page.waitForTimeout(800);
    await page.screenshot({ path: path.join(outDir, shot.file) });
    console.log('captured', shot.file);
    log[shot.file] = { zoom: (await frame.locator('#zoom-label').textContent().catch(() => null)) };
    await page.keyboard.press('Control+W');
    await page.waitForTimeout(800);
  }
  await writeFile(path.join(outDir, 'capture.json'), JSON.stringify(log, null, 2) + '\n');
  console.log('ok', log.title, log.extensions);
} finally {
  if (browser) await browser.close().catch(() => {});
  proc.kill();
  await new Promise((r) => setTimeout(r, 1500));
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }).catch(() => {});
}
