/**
 * @fileoverview マインドマップ拡張機能のエントリポイント。.openmind 用の Custom Text Editor と新規作成コマンドを登録する。
 *
 * 実行境界: Extension Host（esbuild で dist/extension.js へバンドルする）。
 * 主要な入出力: VS Code の TextDocument（正本）と Webview の postMessage。
 * 副作用: 文書の全体置換・保存、書き出し画像と新規ファイルの書き込み、エラー通知。
 * 表示言語: 通知・ダイアログ・Webview の文言は openMind.language（auto は VS Code の表示言語）に従い、設定変更時は開いている Webview を再読込する。
 * 不変条件: VS Code の TextDocument を正本とし、Webview の編集は WorkspaceEdit で直列に適用する。
 *           自分が送った編集の反映を Webview へ送り返さないことで、入力中の表示が巻き戻らないようにする。
 */
import * as crypto from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { DRAWIO_SVG_EXTENSION } from '../shared/drawio';
import { format, getMessages, resolveLanguage, type Messages, type SupportedLanguage } from '../shared/messages';
import { createDefaultDoc, isSafeLink, normalizeDoc, normalizeLineEndings, serializeDoc } from '../shared/model';
import { exportMarkdown } from '../shared/markdown';
import type { HostToWebviewMessage } from '../shared/protocol';

/** Custom Editor の viewType。package.json の contributes.customEditors と一致させる。 */
const VIEW_TYPE = 'openMind.editor';

/** 設定の名前空間。package.json の contributes.configuration のキー接頭辞と一致させる。 */
const CONFIG_SECTION = 'openMind';

/** 新規作成コマンドの ID。package.json の contributes.commands と一致させる。 */
const NEW_COMMAND = 'openMind.new';

/**
 * エクスプローラーの右クリックメニューから、選んだフォルダに新規作成するコマンドの ID。
 * package.json の contributes.commands と menus（explorer/context）と一致させる。
 */
const NEW_IN_FOLDER_COMMAND = 'openMind.newInFolder';

/** 新規作成するファイルの拡張子。customEditors の filenamePattern と一致させる。 */
const MINDMAP_EXTENSION = '.openmind';

/** ファイル名に使えない文字（Windows の制限に合わせる）と制御文字。 */
const INVALID_FILE_NAME = /[\\/:*?"<>|\u0000-\u001f]/;

/** Webview 由来で、まだ変更イベントで確認していないテキストを保持する上限。超えた分は古い順に捨てる。 */
const MAX_PENDING = 100;

/**
 * Webview から受け取り、適用待ちまたは変更イベント待ちのテキスト。
 * stale は「送信後に別の update を Webview へ通知した」ことを表し、反映後に再通知が必要かの判断に使う。
 */
interface PendingEdit {
    /** Webview が送った LF 改行のテキスト。 */
    text: string;
    /** 送信後に別の内容を Webview へ通知したか。 */
    stale: boolean;
}

/**
 * 現在の表示言語を返す。
 * @returns openMind.language の設定値（auto なら VS Code の表示言語）から決めた言語。未対応の言語は英語。
 */
function currentLanguage(): SupportedLanguage {
    const setting = vscode.workspace.getConfiguration(CONFIG_SECTION).get<string>('language', 'auto');
    return resolveLanguage(setting, vscode.env.language);
}

/**
 * 現在の表示言語の文言辞書を返す。
 * @returns 文言辞書。
 */
function messages(): Messages {
    return getMessages(currentLanguage());
}

/**
 * 新規作成時の既定文書テキストを生成する。Webview 側の空ファイル初期化と同じ構造・同じ文言にする。
 * @param m - トピックの文言に使う辞書。
 * @returns 保存形式の JSON テキスト。
 */
function createDefaultDocText(m: Messages): string {
    /**
     * crypto 由来のトピック ID を生成する。
     * @returns `n` と 12 桁の 16 進数からなる ID。
     */
    const id = (): string => 'n' + crypto.randomBytes(6).toString('hex');
    return serializeDoc(createDefaultDoc({ central: m.topics.central, main: (n) => format(m.topics.mainNumbered, n) }, id));
}

/**
 * 改行を LF に統一した文書本文を返す。
 * Webview は常に LF で送るが、CRLF の文書では挿入時に CRLF へ変換されるため比較前に揃える。
 * @param document - 対象の文書。
 * @returns LF 改行の本文。
 */
function normalizedText(document: vscode.TextDocument): string {
    return normalizeLineEndings(document.getText());
}

/**
 * CSP の script-src に使う nonce を生成する。
 * @returns 英数字のみの乱数文字列。
 */
function getNonce(): string {
    return crypto.randomBytes(16).toString('base64').replace(/[^A-Za-z0-9]/g, '');
}

/**
 * 値がオブジェクトかを判定する。Webview からの未検証メッセージの検査に使う。
 * @param value - 判定する値。
 * @returns null 以外のオブジェクトなら true。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object';
}

/**
 * .openmind 文書を Webview 上のマインドマップとして編集する Custom Text Editor。
 * 同じ文書を複数のエディタで開くことを許可し、各パネルが個別に同期状態を持つ。
 */
class MindmapEditorProvider implements vscode.CustomTextEditorProvider {
    /** 開いているパネル。表示言語の変更時に HTML を作り直すために保持し、破棄時に外す。 */
    private readonly panels = new Set<vscode.WebviewPanel>();

    /**
     * @param context - 拡張機能のコンテキスト。media/ と dist/ の場所の解決に使う。
     */
    constructor(private readonly context: vscode.ExtensionContext) { }

    /**
     * 開いているすべてのパネルの HTML を現在の表示言語で作り直す。
     * Webview は再読込後に ready を送り、文書の最新本文を受け取り直す。表示位置は vscode.setState で引き継がれる。
     */
    async reloadAll(): Promise<void> {
        for (const panel of this.panels) {
            panel.webview.html = await this.getHtml(panel.webview);
        }
    }

    /**
     * パネルに Webview を構成し、文書との双方向同期を開始する。パネル破棄時に購読を解除する。
     * @param document - 編集対象の文書。
     * @param panel - 表示先のパネル。
     */
    async resolveCustomTextEditor(document: vscode.TextDocument, panel: vscode.WebviewPanel): Promise<void> {
        panel.webview.options = {
            enableScripts: true,
            localResourceRoots: [this.mediaRoot(), this.distRoot()]
        };
        this.panels.add(panel);
        panel.webview.html = await this.getHtml(panel.webview);

        // webview が送ったテキストのうち、まだ変更イベントで確認していないもの。
        const pending: PendingEdit[] = [];
        // 編集の適用を直列化する
        let queue: Promise<unknown> = Promise.resolve();

        /**
         * 現在の文書本文を Webview へ通知し、適用待ちの編集をすべて stale にする。
         */
        const postUpdate = (): void => {
            for (const p of pending) {
                p.stale = true;
            }
            const message: HostToWebviewMessage = { type: 'update', text: normalizedText(document) };
            void panel.webview.postMessage(message);
        };

        const changeSub = vscode.workspace.onDidChangeTextDocument(
            /**
             * 文書の変更が自分の送った編集の反映か外部変更かを判定し、外部変更のみ Webview へ通知する。
             * @param e - 変更イベント。
             */
            (e) => {
                if (e.document.uri.toString() !== document.uri.toString()) {
                    return;
                }
                if (e.contentChanges.length === 0) {
                    return;
                }
                const text = normalizedText(document);
                const idx = pending.findIndex((p) => p.text === text);
                if (idx >= 0) {
                    const stale = pending[idx].stale;
                    pending.splice(0, idx + 1);
                    // 自分が送った編集の反映なので通常は webview へ返さない。
                    // ただし途中で別の内容を通知していた場合は、webview が古い内容を表示しているため再通知する。
                    // 後続の適用待ちがある場合はその反映時に通知されるため、途中の状態は送らない
                    if (stale && pending.length === 0) {
                        postUpdate();
                    }
                    return;
                }
                postUpdate();
            }
        );

        const messageSub = panel.webview.onDidReceiveMessage(
            /**
             * Webview からのメッセージを処理する。形式が不正なメッセージは無視する。
             * @param msg - 未検証のメッセージ。
             */
            async (msg: unknown) => {
                if (!isRecord(msg) || typeof msg.type !== 'string') {
                    return;
                }
                switch (msg.type) {
                    case 'ready':
                        postUpdate();
                        break;
                    case 'edit':
                        if (typeof msg.text === 'string') {
                            // 適用待ちの間に届く外部変更を検知できるよう、受信した時点で登録する
                            const entry: PendingEdit = { text: msg.text, stale: false };
                            pending.push(entry);
                            if (pending.length > MAX_PENDING) {
                                pending.splice(0, pending.length - MAX_PENDING);
                            }
                            queue = queue.then(() => this.replaceAll(document, entry, pending, postUpdate)).catch((err) => {
                                void vscode.window.showErrorMessage(format(messages().host.updateFailed, String(err)));
                            });
                        }
                        break;
                    case 'save':
                        // 先行する編集の適用を待ってから保存する
                        queue = queue.then(() => document.save()).catch((err) => {
                            void vscode.window.showErrorMessage(format(messages().host.saveFailed, String(err)));
                        });
                        break;
                    case 'undo':
                        await vscode.commands.executeCommand('undo');
                        break;
                    case 'redo':
                        await vscode.commands.executeCommand('redo');
                        break;
                    case 'export':
                        await this.exportFile(document, msg);
                        break;
                    case 'exportMarkdown':
                        // 先行する Webview の編集を適用してから正本を読み取る。
                        await queue;
                        try {
                            await this.exportMarkdownFile(document);
                        } catch (err) {
                            void vscode.window.showErrorMessage(format(messages().markdown.exportFailed, String(err)));
                        }
                        break;
                    case 'openAsText':
                        await vscode.commands.executeCommand('vscode.openWith', document.uri, 'default');
                        break;
                    case 'openLink':
                        if (isSafeLink(msg.url)) {
                            await vscode.env.openExternal(vscode.Uri.parse(msg.url));
                        }
                        break;
                    case 'error':
                        void vscode.window.showErrorMessage(String(msg.message || messages().host.unknownError));
                        break;
                    default:
                        break;
                }
            }
        );

        panel.onDidDispose(() => {
            this.panels.delete(panel);
            changeSub.dispose();
            messageSub.dispose();
        });
    }

    /**
     * 文書全体を entry.text で置き換える。
     * 内容が同じ場合は変更イベントが発生しないため、ここで適用待ちから外し、必要なら再通知する。
     * @param document - 対象の文書。
     * @param entry - 適用する編集。
     * @param pending - 適用待ちの一覧。entry を含む。
     * @param postUpdate - Webview へ最新本文を通知する関数。
     * @throws applyEdit が拒否された場合。entry は適用待ちから外す。
     */
    async replaceAll(
        document: vscode.TextDocument,
        entry: PendingEdit,
        pending: PendingEdit[],
        postUpdate: () => void
    ): Promise<void> {
        const text = entry.text;
        if (normalizedText(document) === text) {
            // 変更イベントは発生しないため、ここで登録を外す
            const idx = pending.indexOf(entry);
            if (idx >= 0) {
                pending.splice(idx, 1);
            }
            if (entry.stale && pending.length === 0) {
                postUpdate();
            }
            return;
        }
        const edit = new vscode.WorkspaceEdit();
        const fullRange = new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length));
        edit.replace(document.uri, fullRange, text);
        const ok = await vscode.workspace.applyEdit(edit);
        if (!ok) {
            const idx = pending.indexOf(entry);
            if (idx >= 0) {
                pending.splice(idx, 1);
            }
            throw new Error('applyEdit was rejected');
        }
    }

    /**
     * Webview が生成した画像を保存ダイアログで指定された場所へエクスポートする。
     * format は png・svg・drawio（draw.io の図データ入りの SVG）。それ以外の値は svg として扱う。キャンセル時は何もしない。
     * drawio は draw.io が編集可能な図として開けるよう、保存名を必ず `.drawio.svg` で終わらせる
     * （保存ダイアログの拡張子の候補は 1 段の `svg` しか指定できず、利用者が `.svg` だけを付けることがあるため）。
     * 補正後の名前のファイルが既にある場合は、上書きしてよいかを確認し、取り消されたら保存しない。
     * @param document - 既定の保存先とファイル名の基準にする文書。未保存文書では既定の保存先を指定しない。
     * @param msg - 未検証の export メッセージ。data は png なら Base64、svg と drawio なら XML テキスト。
     */
    async exportFile(document: vscode.TextDocument, msg: Record<string, unknown>): Promise<void> {
        const m = messages();
        const imageFormat = msg.format === 'png' ? 'png' : msg.format === 'drawio' ? 'drawio' : 'svg';
        if (typeof msg.data !== 'string' || msg.data.length === 0) {
            void vscode.window.showErrorMessage(m.host.noExportData);
            return;
        }
        const base = path.basename(document.uri.path, path.extname(document.uri.path)) || 'mindmap';
        const extension = imageFormat === 'drawio' ? DRAWIO_SVG_EXTENSION : '.' + imageFormat;
        const defaultUri = document.uri.scheme === 'untitled'
            ? undefined
            : vscode.Uri.joinPath(document.uri, '..', base + extension);
        const filters = imageFormat === 'png'
            ? { [m.host.pngFilter]: ['png'] }
            : imageFormat === 'drawio' ? { [m.host.drawioFilter]: ['svg'] } : { [m.host.svgFilter]: ['svg'] };
        let target = await vscode.window.showSaveDialog({ defaultUri, filters, saveLabel: m.host.exportLabel });
        if (!target) {
            return;
        }
        if (imageFormat === 'drawio' && !target.path.toLowerCase().endsWith(DRAWIO_SVG_EXTENSION)) {
            const name = path.posix.basename(target.path).replace(/\.svg$/i, '');
            target = vscode.Uri.joinPath(target, '..', name + DRAWIO_SVG_EXTENSION);
            // 保存ダイアログの上書き確認は補正前の名前にしか行われないため、補正後の名前が既にあれば改めて確認する
            if (await this.exists(target)) {
                const answer = await vscode.window.showWarningMessage(
                    format(m.host.overwriteConfirm, path.posix.basename(target.path)), { modal: true }, m.host.overwrite);
                if (answer !== m.host.overwrite) {
                    return;
                }
            }
        }
        const bytes = imageFormat === 'png'
            ? Buffer.from(msg.data, 'base64')
            : Buffer.from(msg.data, 'utf8');
        await vscode.workspace.fs.writeFile(target, bytes);
        void vscode.window.showInformationMessage(format(m.host.exported, target.fsPath));
    }

    /**
     * 正本から Markdown と画像を生成し、指定された .md の隣へ保存する。
     * 既存 assets を上書きしないよう空いているフォルダ名を使う。
     * @param document - 書き出すマインドマップ文書。
     */
    async exportMarkdownFile(document: vscode.TextDocument): Promise<void> {
        const m = messages();
        const doc = normalizeDoc(JSON.parse(document.getText()));
        const base = path.posix.basename(document.uri.path, path.posix.extname(document.uri.path)) || 'mindmap';
        const defaultUri = document.uri.scheme === 'untitled'
            ? undefined : vscode.Uri.joinPath(document.uri, '..', base + '.md');
        let target = await vscode.window.showSaveDialog({
            defaultUri, filters: { Markdown: ['md'] }, saveLabel: m.host.exportLabel
        });
        if (!target) return;
        if (!target.path.toLowerCase().endsWith('.md')) {
            target = vscode.Uri.joinPath(target, '..', path.posix.basename(target.path) + '.md');
            if (await this.exists(target)) {
                const answer = await vscode.window.showWarningMessage(
                    format(m.host.overwriteConfirm, path.posix.basename(target.path)), { modal: true }, m.host.overwrite);
                if (answer !== m.host.overwrite) return;
            }
        }
        const assetBase = path.posix.basename(target.path).replace(/\.md$/i, '') + '.assets';
        let assetName = assetBase;
        let directory = vscode.Uri.joinPath(target, '..', assetName);
        const initial = exportMarkdown(doc, assetName, m);
        let result = initial;
        if (initial.images.length) {
            let suffix = 2;
            while (await this.exists(directory)) {
                assetName = assetBase + '-' + suffix++;
                directory = vscode.Uri.joinPath(target, '..', assetName);
            }
            if (assetName !== assetBase) result = exportMarkdown(doc, assetName, m);
            await vscode.workspace.fs.createDirectory(directory);
            // 画像の保存が成功した後に本文を書き込むことで、リンク切れの本文を作らない。
            for (const image of result.images) {
                await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(directory, image.filename), Buffer.from(image.data, 'base64'));
            }
        }
        await vscode.workspace.fs.writeFile(target, Buffer.from(result.text, 'utf8'));
        void vscode.window.showInformationMessage(format(m.host.exported, target.fsPath));
    }

    /**
     * ファイルが存在するかを調べる。
     * @param uri - 調べるファイル。
     * @returns 存在すれば true。存在しない、または調べられない場合は false。
     */
    async exists(uri: vscode.Uri): Promise<boolean> {
        try {
            await vscode.workspace.fs.stat(uri);
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Webview の HTML と CSS の置き場所を返す。
     * @returns 拡張機能内の media/ の URI。
     */
    mediaRoot(): vscode.Uri {
        return vscode.Uri.joinPath(this.context.extensionUri, 'media');
    }

    /**
     * ビルド済みスクリプトの置き場所を返す。
     * @returns 拡張機能内の dist/ の URI。
     */
    distRoot(): vscode.Uri {
        return vscode.Uri.joinPath(this.context.extensionUri, 'dist');
    }

    /**
     * media/index.html を読み込み、CSP ソース・nonce・表示言語・スタイルとスクリプトの URI を埋め込む。
     * Webview は html 要素の lang 属性から表示言語を読み取り、同じ辞書で文言を表示する。
     * スクリプトはビルド済みの dist/webview.js を参照するため、事前に npm run build が必要。
     * @param webview - 表示先の Webview。
     * @returns Webview に設定する HTML。
     */
    async getHtml(webview: vscode.Webview): Promise<string> {
        const mediaRoot = this.mediaRoot();
        const distRoot = this.distRoot();
        const raw = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(mediaRoot, 'index.html'));
        const nonce = getNonce();
        const replacements: Record<string, string> = {
            '{{cspSource}}': webview.cspSource,
            '{{nonce}}': nonce,
            '{{language}}': currentLanguage(),
            '{{styleUri}}': webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'main.css')).toString(),
            '{{scriptUri}}': webview.asWebviewUri(vscode.Uri.joinPath(distRoot, 'webview.js')).toString()
        };
        let html = Buffer.from(raw).toString('utf8');
        for (const key of Object.keys(replacements)) {
            html = html.split(key).join(replacements[key]);
        }
        return html;
    }
}

/**
 * 保存ダイアログで場所を選ばせ、既定内容の .openmind を作成してマインドマップエディタで開く。
 * 既定のトピックの文言は表示言語に合わせる。キャンセル時は何もしない。
 */
async function createNewMindmap(): Promise<void> {
    const m = messages();
    const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
    const target = await vscode.window.showSaveDialog({
        defaultUri: folder ? vscode.Uri.joinPath(folder.uri, 'untitled.openmind') : undefined,
        filters: { [m.host.mindmapFilter]: ['openmind'] },
        saveLabel: m.host.createLabel
    });
    if (!target) {
        return;
    }
    await vscode.workspace.fs.writeFile(target, Buffer.from(createDefaultDocText(m), 'utf8'));
    await vscode.commands.executeCommand('vscode.openWith', target, VIEW_TYPE);
}

/**
 * ファイルかフォルダが存在するかを調べる。
 * @param uri - 調べる場所。
 * @returns 存在すれば true。存在しない、または調べられない場合は false。
 */
async function pathExists(uri: vscode.Uri): Promise<boolean> {
    try {
        await vscode.workspace.fs.stat(uri);
        return true;
    } catch {
        return false;
    }
}

/**
 * 入力されたファイル名に、拡張子 .openmind を補う。前後の空白は取り除く。
 * @param value - 入力されたファイル名。
 * @returns .openmind で終わるファイル名。空なら空文字。
 */
function toMindmapFileName(value: string): string {
    const name = value.trim();
    if (!name) {
        return '';
    }
    return name.toLowerCase().endsWith(MINDMAP_EXTENSION) ? name : name + MINDMAP_EXTENSION;
}

/**
 * 新規作成するファイル名を検査する。
 * @param folder - 作成先のフォルダ。
 * @param value - 入力されたファイル名（拡張子は省略可）。
 * @param m - 文言辞書。
 * @returns 問題があれば利用者向けのメッセージ。問題がなければ undefined。
 */
async function validateNewFileName(folder: vscode.Uri, value: string, m: Messages): Promise<string | undefined> {
    const name = toMindmapFileName(value);
    if (!name || name === MINDMAP_EXTENSION) {
        return m.host.newFileEmpty;
    }
    if (INVALID_FILE_NAME.test(name) || name === '.' || name === '..') {
        return m.host.newFileInvalid;
    }
    if (await pathExists(vscode.Uri.joinPath(folder, name))) {
        return format(m.host.newFileExists, name);
    }
    return undefined;
}

/**
 * フォルダ内で使われていない既定のファイル名を返す（untitled.openmind、untitled-2.openmind …）。
 * @param folder - 作成先のフォルダ。
 * @returns 既存のファイルと重ならないファイル名。
 */
async function availableFileName(folder: vscode.Uri): Promise<string> {
    for (let i = 1; ; i++) {
        const name = 'untitled' + (i === 1 ? '' : '-' + i) + MINDMAP_EXTENSION;
        if (!(await pathExists(vscode.Uri.joinPath(folder, name)))) {
            return name;
        }
    }
}

/**
 * エクスプローラーの右クリックメニューから、選んだ場所に既定内容の .openmind を作成してマインドマップエディタで開く。
 * フォルダを右クリックした場合はそのフォルダに、ファイルを右クリックした場合はそのファイルと同じフォルダに作る。
 * 名前の入力欄では、空の名前・使えない文字・同じ名前のファイルを検査し、拡張子 .openmind は省略できる。
 * 場所が渡されない場合（キーボードショートカットなど）は、保存ダイアログで場所を選ぶ通常の新規作成にする。キャンセル時は何もしない。
 * @param resource - 右クリックした場所。
 * @param fileName - 作成するファイル名。指定すると入力欄を出さずに作成する（統合テストから使う）。
 */
async function createMindmapInFolder(resource?: vscode.Uri, fileName?: string): Promise<void> {
    if (!(resource instanceof vscode.Uri)) {
        await createNewMindmap();
        return;
    }
    const m = messages();
    let folder = resource;
    try {
        const stat = await vscode.workspace.fs.stat(resource);
        if (!(stat.type & vscode.FileType.Directory)) {
            folder = vscode.Uri.joinPath(resource, '..');
        }
    } catch {
        folder = vscode.Uri.joinPath(resource, '..');
    }
    let value = fileName;
    if (typeof value !== 'string') {
        const initial = await availableFileName(folder);
        value = await vscode.window.showInputBox({
            prompt: m.host.newFilePrompt,
            value: initial,
            // 拡張子を除いた名前の部分を選択した状態にし、すぐに名前を打ち替えられるようにする
            valueSelection: [0, initial.length - MINDMAP_EXTENSION.length],
            validateInput: (v) => validateNewFileName(folder, v, m)
        });
        if (value === undefined) {
            return;
        }
    }
    const problem = await validateNewFileName(folder, value, m);
    if (problem) {
        void vscode.window.showErrorMessage(problem);
        return;
    }
    const target = vscode.Uri.joinPath(folder, toMindmapFileName(value));
    await vscode.workspace.fs.writeFile(target, Buffer.from(createDefaultDocText(m), 'utf8'));
    await vscode.commands.executeCommand('vscode.openWith', target, VIEW_TYPE);
}

/**
 * 拡張機能を有効化し、Custom Editor、新規作成コマンド（コマンドパレット用とエクスプローラーの右クリックメニュー用）、表示言語の設定変更の監視を登録する。
 * 登録は context.subscriptions で破棄される。非表示時も編集中の状態を保つため retainContextWhenHidden を有効にする。
 * @param context - 拡張機能のコンテキスト。
 */
export function activate(context: vscode.ExtensionContext): void {
    const provider = new MindmapEditorProvider(context);
    context.subscriptions.push(
        vscode.window.registerCustomEditorProvider(VIEW_TYPE, provider, {
            webviewOptions: { retainContextWhenHidden: true },
            supportsMultipleEditorsPerDocument: true
        })
    );
    context.subscriptions.push(vscode.commands.registerCommand(NEW_COMMAND, createNewMindmap));
    context.subscriptions.push(vscode.commands.registerCommand(NEW_IN_FOLDER_COMMAND, createMindmapInFolder));
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(
        /**
         * 表示言語の設定が変わったら、開いているエディタの文言を切り替える。
         * @param e - 設定変更イベント。
         */
        (e) => {
            if (e.affectsConfiguration(CONFIG_SECTION + '.language')) {
                void provider.reloadAll();
            }
        }
    ));
}

/**
 * 拡張機能の無効化処理。登録済みのリソースは context.subscriptions で破棄されるため、追加の処理はない。
 */
export function deactivate(): void { }
