/**
 * @fileoverview Extension Development Host 内で実行する統合テスト。scripts/test-extension-host.mjs から呼び出される。
 *
 * 検証する仕様:
 * - 拡張機能が有効化され、新規作成コマンドと表示言語の設定（openMind.language、既定値 auto）が登録されること。
 * - エクスプローラーの右クリックメニューからの新規作成（openMind.newInFolder）が、選んだフォルダにファイルを作って開き、既存のファイルを上書きしないこと。
 * - .openmind ファイルがマインドマップエディタ（Custom Editor）で開け、対応する TextDocument が読み込まれること。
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
    const file = path.join(dir, 'test.openmind');
    const fixture = { version: 1, layout: 'mindmap', theme: 'classic', root: { id: 'root', text: 'Test map', children: [] } };
    await fs.writeFile(file, JSON.stringify(fixture), 'utf8');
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
    await checkNewInFolder(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/**
 * エクスプローラーの右クリックメニューの「新しいマインドマップ...」（openMind.newInFolder）を検証する。
 * 名前の入力欄は自動で操作できないため、コマンドの第 2 引数でファイル名を渡す。
 * フォルダに作られて Open-Mind で開くこと、拡張子 .openmind を補うこと、ファイルを選んだときは同じフォルダに作ること、
 * 同じ名前のファイルを上書きしないことを確かめる。
 * @param {string} dir - 作成先にする一時フォルダ。
 * @returns {Promise<void>}
 * @throws いずれかの検証に失敗した場合。
 */
async function checkNewInFolder(dir) {
  const commands = await vscode.commands.getCommands(true);
  assert.ok(commands.includes('openMind.newInFolder'), '右クリックメニュー用の新規作成コマンドが登録されていません。');

  // フォルダを右クリックして、拡張子を省略した名前で作る
  await vscode.commands.executeCommand('openMind.newInFolder', vscode.Uri.file(dir), 'from-folder');
  const created = path.join(dir, 'from-folder.openmind');
  const text = await fs.readFile(created, 'utf8');
  const doc = JSON.parse(text);
  assert.ok(doc.root && doc.root.text, '新規ファイルに中心トピックがありません。');
  assert.equal(doc.root.children.length, 4, '新規ファイルの主トピックが 4 つではありません。');
  await waitFor(() => {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    return !!tab && tab.input instanceof vscode.TabInputCustom && tab.input.viewType === VIEW_TYPE
      && tab.input.uri.fsPath.toLowerCase() === created.toLowerCase();
  }, '新規作成したファイルがマインドマップエディタで開きません。');
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');

  // ファイルを右クリックした場合は、そのファイルと同じフォルダに作る
  await vscode.commands.executeCommand('openMind.newInFolder', vscode.Uri.file(created), 'beside-file.openmind');
  await fs.access(path.join(dir, 'beside-file.openmind'));
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');

  // 同じ名前のファイルがある場合は上書きしない
  await fs.writeFile(created, 'keep', 'utf8');
  await vscode.commands.executeCommand('openMind.newInFolder', vscode.Uri.file(dir), 'from-folder');
  assert.equal(await fs.readFile(created, 'utf8'), 'keep', '既存のファイルが上書きされました。');
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
}

module.exports = { run };
