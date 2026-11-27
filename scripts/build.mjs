/**
 * @fileoverview esbuild で Extension Host 用と Webview 用のコードを個別にバンドルし、dist/ へ出力する。
 *
 * 対象環境: Node.js 22.12 以降（npm run build / npm run watch から実行）。
 * 前提条件: npm install 済みで esbuild が利用できること。
 * 出力: dist/extension.js（CommonJS、vscode は外部依存）、dist/webview.js（IIFE、media/index.html から読み込む）。
 * 失敗条件: 型エラーは検出しない（npm run check で検出する）。構文エラーや解決できない import があれば非 0 で終了する。
 * --watch 指定時は開発用に圧縮せずソースマップを付け、変更を監視し続ける。
 */
import * as esbuild from 'esbuild';
import { rm } from 'node:fs/promises';

/** コマンドラインに --watch が指定されているか。 */
const watch = process.argv.includes('--watch');

/**
 * ビルド全体の進行状況。running は実行中のビルド数、initialRemaining は未完了の初回ビルド数
 * （Extension Host 用と Webview 用の 2 つ）。下記プラグインの出力判定にだけ使う。
 */
const buildState = { running: 0, initialRemaining: 2 };

/**
 * ビルドの開始・終了とエラー位置を .vscode/tasks.json の problemMatcher が解釈できる固定形式で出力するプラグイン。
 * watch タスクは「[watch] build finished」を検出して F5 のデバッグ開始を待ち合わせるため、この文言を変えない。
 * 追加の VS Code 拡張機能（esbuild 用 problemMatcher）を不要にする目的で独自に出力する。
 * Extension Host 用と Webview 用のビルドが並行するため、実行中のビルド数と初回ビルドの残り数を数え、
 * すべての初回ビルドが終わり、かつ実行中のビルドがなくなった時点でだけ「finished」を出力する。
 * 開始順によらず、片方だけ終わった時点でデバッグが始まらないようにするため。
 * エラー位置の列は、esbuild の 0 始まりから problemMatcher が想定する 1 始まりへ変換して出力する。
 */
const problemMatcherPlugin = {
  name: 'problem-matcher',
  /**
   * ビルド開始時と終了時の出力を登録する。
   * @param build - esbuild のビルド API。
   */
  setup(build) {
    build.onStart(() => {
      if (buildState.running++ === 0) {
        console.log('[watch] build started');
      }
    });
    build.onEnd((result) => {
      for (const { text, location } of result.errors) {
        console.error(`[ERROR] ${text}`);
        if (location) {
          console.error(`    ${location.file}:${location.line}:${location.column + 1}:`);
        }
      }
      buildState.running--;
      if (buildState.initialRemaining > 0) {
        buildState.initialRemaining--;
      }
      if (buildState.running === 0 && buildState.initialRemaining === 0) {
        console.log('[watch] build finished');
      }
    });
  }
};

/**
 * Extension Host 用のビルド設定。
 * engines.vscode（^1.75.0）の Extension Host は Node.js 16 系のため、target を node16 に合わせる。
 */
const extensionOptions = {
  entryPoints: ['src/extension/extension.ts'],
  bundle: true,
  outfile: 'dist/extension.js',
  platform: 'node',
  format: 'cjs',
  target: 'node16',
  external: ['vscode'],
  sourcemap: watch,
  plugins: [problemMatcherPlugin],
  logLevel: 'info'
};

/**
 * Webview 用のビルド設定。
 * VS Code 1.75 の Webview は Electron 19（Chromium 102 系）のため、target を chrome102 に合わせる。
 */
const webviewOptions = {
  entryPoints: ['src/webview/main.ts'],
  bundle: true,
  outfile: 'dist/webview.js',
  platform: 'browser',
  format: 'iife',
  target: ['chrome102'],
  minify: !watch,
  sourcemap: watch,
  plugins: [problemMatcherPlugin],
  logLevel: 'info'
};

// 古いソースマップや削除済みの出力が残らないよう、毎回 dist を作り直す
await rm('dist', { recursive: true, force: true });

if (watch) {
  const contexts = await Promise.all([esbuild.context(extensionOptions), esbuild.context(webviewOptions)]);
  await Promise.all(contexts.map((ctx) => ctx.watch()));
} else {
  await Promise.all([esbuild.build(extensionOptions), esbuild.build(webviewOptions)]);
}
