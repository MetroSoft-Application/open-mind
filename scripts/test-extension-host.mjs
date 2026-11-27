/**
 * @fileoverview VS Code（Extension Development Host）を起動して統合テスト（test/integration/index.cjs）を実行し、
 * 結果を終了コードへ反映する。
 *
 * 対象環境: Node.js 22.12 以降。初回は @vscode/test-electron が VS Code を .vscode-test/ へダウンロードする。
 * 前提条件: npm run build で dist/ が生成済みであること（npm run test:extension はビルドを先に実行する）。
 * 失敗条件: テストの失敗、VS Code の起動・ダウンロードの失敗で非 0 終了する。
 * 副作用: 一時ディレクトリに専用のユーザーデータと拡張機能ディレクトリを作り、終了時に削除する。
 * 環境変数 MINDMAP_TEST_VSCODE_EXECUTABLE_PATH を指定すると、ダウンロードせずにその VS Code を使う。
 */
import { runTests } from '@vscode/test-electron';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// VS Code 内のターミナルから実行した場合に、起動する VS Code が Node として動作しないようにする
delete process.env.ELECTRON_RUN_AS_NODE;

/** 利用者の設定や拡張機能の影響を受けないよう、テスト専用のプロファイルを作る場所。 */
const profileRoot = await mkdtemp(path.join(os.tmpdir(), 'mindmap-ext-vscode-'));
try {
  await runTests({
    version: 'stable',
    vscodeExecutablePath: process.env.MINDMAP_TEST_VSCODE_EXECUTABLE_PATH || undefined,
    extensionDevelopmentPath: path.resolve('.'),
    extensionTestsPath: path.resolve('test/integration/index.cjs'),
    launchArgs: [
      `--user-data-dir=${path.join(profileRoot, 'data')}`,
      `--extensions-dir=${path.join(profileRoot, 'extensions')}`,
      '--disable-extensions',
      '--skip-welcome',
      '--skip-release-notes'
    ]
  });
  console.log('Extension Host の起動、コマンド登録、マインドマップエディタでの表示を確認しました。');
} catch (error) {
  console.error('統合テストに失敗しました:', error);
  process.exitCode = 1;
} finally {
  await rm(profileRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }).catch((error) => {
    console.warn(`テスト用プロファイルを削除できませんでした: ${error}`);
  });
}
