/**
 * @fileoverview Extension Development Host 内で実行する統合テスト。scripts/test-extension-host.mjs から呼び出される。
 *
 * 検証する仕様:
 * - 拡張機能が有効化され、新規作成コマンドと表示言語の設定（openMind.language、既定値 auto）が登録されること。
 * - .mindmap ファイルがマインドマップエディタ（Custom Editor）で開け、対応する TextDocument が読み込まれること。
 * 対象外: Webview 内の描画と操作（Extension Host の API からは観測できないため、F5 での実機確認で補う）。
 * 回帰リスク: package.json の main、viewType、activation の不整合、dist/ の出力先変更による起動失敗。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');

/** 拡張機能 ID。package.json の publisher と name を「.」で連結したもの。 */
const EXTENSION_ID = 'MetroSoft-Application.open-mind';
/** package.json の contributes.customEditors[0].viewType。 */
const VIEW_TYPE = 'openMind.editor';

/**
 * 条件が満たされるまで待つ。固定時間の待機で結果を隠さないよう、条件を繰り返し確認する。
 * @param {() => boolean} predicate - 待つ条件。
 * @param {string} message - 時間切れ時のメッセージ。
 * @param {number} [timeoutMs] - 上限時間（ms）。
 * @returns {Promise<void>}
 * @throws 上限時間内に条件が満たされない場合。
 */
async function waitFor(predicate, message, timeoutMs = 10000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('時間切れ: ' + message);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * 統合テストを順に実行する。VS Code のテストランナーが呼び出す。
 * @returns {Promise<void>}
 * @throws いずれかの検証に失敗した場合。
 */
async function run() {
  const extension = vscode.extensions.getExtension(EXTENSION_ID);
  assert.ok(extension, '拡張機能が見つかりません: ' + EXTENSION_ID);
  await extension.activate();
  assert.equal(extension.isActive, true, '拡張機能が有効化されていません。');

  const commands = await vscode.commands.getCommands(true);
  assert.ok(commands.includes('openMind.new'), '新規作成コマンドが登録されていません。');

  const language = vscode.workspace.getConfiguration('openMind').inspect('language');
  assert.equal(language && language.defaultValue, 'auto', '表示言語の設定 openMind.language が既定値 auto で登録されていません。');

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mindmap-ext-it-'));
  try {
    const file = path.join(dir, 'test.mindmap');
    await fs.copyFile(path.resolve(__dirname, '..', '..', 'sample', 'sample.mindmap'), file);
    const uri = vscode.Uri.file(file);
    await vscode.commands.executeCommand('vscode.openWith', uri, VIEW_TYPE);

    await waitFor(() => {
      const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
      return !!tab && tab.input instanceof vscode.TabInputCustom && tab.input.viewType === VIEW_TYPE;
    }, 'マインドマップエディタのタブが開きません。');
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    assert.equal(tab.input.uri.toString(), uri.toString(), '開いた文書が一致しません。');

    const document = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    assert.ok(document, '文書が読み込まれていません。');

    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

module.exports = { run };
