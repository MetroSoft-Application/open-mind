/**
 * @fileoverview マインドマップ文書（.openmind）のデータ型と、Extension Host と Webview の双方で使う純粋な変換処理。
 *
 * 実行境界: shared（Extension Host と Webview の両方からバンドルされる）。DOM・VS Code API・Node API に依存しない。
 * 主要な入出力: JSON テキスト <-> MindmapDoc（囲み枠・要約・関連線を含む）、インデント付きテキスト <-> Topic。
 * 副作用: normalizeDoc は渡されたオブジェクトをその場で書き換える。それ以外は新しい値を返す。
 * 不変条件: 未知のキーは保存時に保持する。保存形式は 2 スペースインデントの JSON に末尾改行 1 つを付ける。
 */

/** 文書が取り得るレイアウト。先頭が既定値。 */
export const LAYOUTS = ['mindmap', 'logic', 'org'] as const;

/** レイアウトの識別子。 */
export type LayoutId = (typeof LAYOUTS)[number];

/** 文書が取り得るテーマ。Webview 側の配色定義と同じキー集合を保つ。 */
export const THEME_IDS = ['classic', 'rainbow', 'business', 'dark'] as const;

/** テーマの識別子。 */
export type ThemeId = (typeof THEME_IDS)[number];

/** 新規文書とテーマ欠落・不正値の補完に使う既定テーマ。既存文書の有効なテーマは変更しない。 */
export const DEFAULT_THEME_ID: ThemeId = 'rainbow';

/** トピックの個別スタイル。値は `#rrggbb` 形式のみ有効で、それ以外は描画時に無視される。 */
export interface TopicStyle {
    /** 塗り色。 */
    fill?: string;
    /** 文字色。 */
    color?: string;
    /** 将来のキーや手書きのキーを保持するための拡張領域。 */
    [key: string]: unknown;
}

/**
 * トピック（ノード）。normalizeDoc を通過した後は id・text・children が必ず存在する。
 * 定義外のキーも保存時にそのまま書き戻す。
 */
export interface Topic {
    /** 文書内で一意な識別子。 */
    id: string;
    /** 表示テキスト。改行を含み得る。 */
    text: string;
    /** 子トピック。 */
    children: Topic[];
    /** 旧ファイル互換のマーカー ID。編集 UI と描画からは外しているが、正規化後も文字列値を保持して保存する。 */
    markers?: string[];
    /** メモ。空の場合は保存しない。 */
    note?: string;
    /** トピックに付ける短いラベル。空の場合は保存しない。 */
    label?: string;
    /** http(s) または mailto のリンク。無効な値は読み込み時に除去する。 */
    link?: string;
    /** トピック内に埋め込む画像。 */
    image?: TopicImage;
    /** 個別スタイル。空の場合は保存しない。 */
    style?: TopicStyle;
    /** 折りたたみ状態。true の場合のみ保存する。中心トピックは常に false。 */
    collapsed?: boolean;
    /**
     * フリートピックの位置。中心トピックの中心を原点とする座標で、トピックの左端・縦方向の中央を指す。
     * フリートピック（MindmapDoc.floating の要素）だけが持ち、木の中のトピックでは保存しない。
     */
    position?: TopicPosition;
    /** 定義外のキーを保持するための拡張領域。 */
    [key: string]: unknown;
}

/** トピック画像。外部ファイルを参照せず PNG を文書に埋め込む。 */
export interface TopicImage {
    /** Base64 の PNG data URL。 */
    data: string;
    /** 保存画像の幅（px）。 */
    width: number;
    /** 保存画像の高さ（px）。 */
    height: number;
    /** 任意指定の表示上の長辺（px）。未指定なら既定の枠内に収める。 */
    displaySize?: number;
}

/** 保存する画像の最大辺（px）。 */
export const MAX_TOPIC_IMAGE_SIZE = 1024;

/** フリートピックの位置（px）。 */
export interface TopicPosition {
    /** 中心トピックの中心からの横方向の距離。 */
    x: number;
    /** 中心トピックの中心からの縦方向の距離。 */
    y: number;
}

/** マインドマップ文書全体。 */
export interface MindmapDoc {
    /** 形式のバージョン。数値でない場合は 1 に正規化する。 */
    version: number;
    /** レイアウト。不正値は `mindmap` に正規化する。 */
    layout: LayoutId;
    /** テーマ。欠落・不正値は `rainbow` に正規化する。 */
    theme: ThemeId;
    /** 中心トピック。 */
    root: Topic;
    /**
     * フリートピック（XMind の Floating Topic）。中心トピックとつながらない独立したトピックの木で、position を必ず持つ。
     * 空の場合は保存しない。旧形式（キーなし）の文書はフリートピックなしとして読む。
     */
    floating?: Topic[];
    /** 選択したトピックとその全子孫を既定で囲む枠。存在しない ID は描画時に無視する。 */
    boundaries?: MapAnnotation[];
    /** 選択したトピック群に付ける要約。 */
    summaries?: MapAnnotation[];
    /** 二つのトピックを結ぶ関連線。 */
    relationships?: MapRelationship[];
    /** 定義外のキーを保持するための拡張領域。 */
    [key: string]: unknown;
}

/** トピック ID の集合に付ける囲み枠または要約。囲み枠は各 ID を起点に子孫も表示へ含める。 */
export interface MapAnnotation {
    /** 文書内の識別子。 */
    id: string;
    /** 対象トピック ID。 */
    topicIds: string[];
    /** 表示する文言。空でもよい。 */
    text: string;
}

/** 二つのトピック間の関連線。 */
export interface MapRelationship {
    /** 文書内の識別子。 */
    id: string;
    /** 始点のトピック ID。 */
    from: string;
    /** 終点のトピック ID。 */
    to: string;
    /** 線に付ける文言。 */
    text: string;
}

/** 保存時に既知として扱うトピックのキー。これ以外のキーは末尾にそのまま書き戻す。 */
const NODE_KEYS = ['id', 'text', 'position', 'markers', 'note', 'label', 'link', 'image', 'style', 'collapsed', 'children'];

/** 位置の値が不正なフリートピックを並べるときの縦の間隔（px）。位置が重ならないようにする。 */
const FALLBACK_FLOATING_STEP = 60;

/**
 * 値が配列でないオブジェクトかを判定する。
 * @param value - 判定する値。
 * @returns null・配列・プリミティブでなければ true。
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * レイアウト識別子として有効かを判定する。
 * @param value - 判定する値。
 * @returns LAYOUTS に含まれる文字列なら true。
 */
export function isLayoutId(value: unknown): value is LayoutId {
    return (LAYOUTS as readonly unknown[]).includes(value);
}

/**
 * テーマ識別子として有効かを判定する。
 * Object.prototype のキー（`constructor` など）を有効と誤判定しないよう、配列で照合する。
 * @param value - 判定する値。
 * @returns THEME_IDS に含まれる文字列なら true。
 */
export function isThemeId(value: unknown): value is ThemeId {
    return (THEME_IDS as readonly unknown[]).includes(value);
}

/**
 * 外部リンクに許可する URL かを判定する。制御文字と空白を拒否し、HTTP(S) はホストを必須にする。
 * @param value - 文書または入力欄の値。
 * @returns VS Code の外部リンクとして開ける URL なら true。
 */
export function isSafeLink(value: unknown): value is string {
    if (typeof value !== 'string' || /[\u0000-\u0020]/.test(value)) return false;
    try {
        const url = new URL(value);
        return (url.protocol === 'http:' || url.protocol === 'https:') ? !!url.hostname
            : url.protocol === 'mailto:' && !!url.pathname;
    } catch {
        return false;
    }
}

/**
 * 外部 URL や SVG を拒否し、埋め込み PNG と有効な寸法だけを受け付ける。
 * @param value - 文書中の画像候補。
 * @returns 有効な PNG data URL と整数寸法を持つ場合は true。
 */
export function isTopicImage(value: unknown): value is TopicImage {
    if (!isPlainObject(value) || typeof value.data !== 'string' ||
        !value.data.startsWith('data:image/png;base64,iVBORw0KGgo') || value.data.length > 8 * 1024 * 1024 ||
        typeof value.width !== 'number' || typeof value.height !== 'number' ||
        !Number.isInteger(value.width) || !Number.isInteger(value.height) ||
        value.width < 1 || value.height < 1 || value.width > MAX_TOPIC_IMAGE_SIZE || value.height > MAX_TOPIC_IMAGE_SIZE) return false;
    if (value.displaySize !== undefined && !isTopicImageDisplaySize(value.displaySize)) return false;
    const base64 = value.data.slice('data:image/png;base64,'.length);
    return base64.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(base64);
}

/**
 * 画像の表示上の長辺として保存可能な値かを調べる。
 * @param value - 表示サイズの候補。
 * @returns 1〜1024 の整数なら true。
 */
function isTopicImageDisplaySize(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_TOPIC_IMAGE_SIZE;
}

/**
 * 保存画像の縦横比を保った表示寸法を計算する。既定は 280×200px の枠内に収める。
 * @param image - 保存画像。
 * @param displaySize - ドラッグ中の表示長辺。省略時は保存済みの長辺を使用する。
 * @returns 表示幅と高さ（マップ座標）。
 */
export function topicImageDisplayDimensions(image: TopicImage, displaySize = image.displaySize): { width: number; height: number } {
    const scale = displaySize === undefined
        ? Math.min(1, 280 / image.width, 200 / image.height)
        : displaySize / Math.max(image.width, image.height);
    return { width: image.width * scale, height: image.height * scale };
}

/**
 * 右下ハンドルの移動量を画像の対角線に投影し、縦横比を維持した表示長辺を求める。
 * @param width - ドラッグ開始時の表示幅。
 * @param height - ドラッグ開始時の表示高さ。
 * @param dx - 横方向の移動量（マップ座標）。
 * @param dy - 縦方向の移動量（マップ座標）。
 * @returns 表示長辺（整数 px）。通常の最小値は 24、最大値は 1024。
 */
export function resizedTopicImageSize(width: number, height: number, dx: number, dy: number): number {
    const longest = Math.max(width, height);
    const factor = 1 + (dx * width + dy * height) / (width * width + height * height);
    return Math.max(Math.min(24, Math.max(1, Math.round(longest))),
        Math.min(MAX_TOPIC_IMAGE_SIZE, Math.round(longest * factor)));
}

/**
 * 新しいトピック ID を生成する。暗号強度は不要で、文書内の衝突回避だけを目的とする。
 * @returns `n` で始まる英数字の ID。
 */
export function genId(): string {
    return 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/**
 * 改行コードを LF に統一する。
 * Webview は常に LF で送るが、CRLF の文書では挿入時に CRLF へ変換されるため、比較前に揃える目的で使う。
 * @param text - 任意の改行コードを含むテキスト。
 * @returns CRLF と CR を LF に置き換えたテキスト。
 */
export function normalizeLineEndings(text: string): string {
    return text.replace(/\r\n?/g, '\n');
}

/**
 * 子を持たない新しいトピックを作る。
 * @param text - 表示テキスト。空や未指定の場合は空文字。
 * @param idFactory - ID の生成関数。既定は genId。
 * @returns 新しいトピック。
 */
export function newNode(text?: string, idFactory: () => string = genId): Topic {
    return { id: idFactory(), text: text || '', children: [] };
}

/**
 * 既定文書に入れるトピックの文言。表示言語の辞書（messages の topics）から渡す。
 */
export interface DefaultTopicTexts {
    /** 中心トピックのテキスト。 */
    central: string;
    /**
     * 主トピックのテキストを作る関数。
     * @param n - 1 から始まる番号。
     * @returns 主トピックのテキスト。
     */
    main: (n: number) => string;
}

/**
 * 新規作成時・空ファイル読込時の既定文書を作る。中心トピックと主トピック 4 つを持つ。
 * @param texts - トピックの文言。表示言語に合わせて呼び出し側が渡す。
 * @param idFactory - ID の生成関数。Extension Host では crypto 由来の ID を渡す。
 * @returns 既定の文書。
 */
export function createDefaultDoc(texts: DefaultTopicTexts, idFactory: () => string = genId): MindmapDoc {
    const root = newNode(texts.central, idFactory);
    for (let i = 1; i <= 4; i++) {
        root.children.push(newNode(texts.main(i), idFactory));
    }
    return { version: 1, layout: 'mindmap', theme: DEFAULT_THEME_ID, root };
}

/**
 * normalizeDoc が拒否した理由。利用者向けの文言は表示言語に合わせて呼び出し側が選ぶ。
 * notObject は最上位が JSON オブジェクトでない、noRoot は root がない、topicNotObject はトピックがオブジェクトでない。
 */
export type MindmapFormatErrorCode = 'notObject' | 'noRoot' | 'topicNotObject';

/**
 * .openmind の内容がマインドマップとして読めない場合のエラー。
 * message は開発者向けの英語で、利用者には code から表示言語の文言を引いて表示する。
 */
export class MindmapFormatError extends Error {
    /**
     * @param code - 拒否した理由。
     */
    constructor(readonly code: MindmapFormatErrorCode) {
        super('Invalid mind map: ' + code);
        this.name = 'MindmapFormatError';
    }
}

/**
 * JSON.parse の結果を検証し、描画できる形へその場で正規化する。
 *
 * - id がないトピックには木の位置から決定的な ID（`p0.1.2` 形式）を付け、再読込で選択が外れないようにする。
 * - 重複した id は genId で振り直す。
 * - text は文字列化し、不正な旧形式 markers・note・label・link・style は削除する。既存の markers は保持し、collapsed は真偽値に揃える。
 * - 注釈の配列は形を検査し、不正な要素を除く。参照先 ID が存在しない場合も読み込みは継続する。
 * - 中心トピックは折りたたみ不可とし、layout・theme・version の不正値は既定値に戻す。
 * - floating は配列でなければ削除する。各要素はトピックと同じ規則で正規化し（ID は `f0.1` 形式で補完）、
 *   position が有限の数値の x・y を持たなければ中心トピックの下に縦に並べた位置を与える。
 *   木の中のトピックが持つ position は意味がないため削除する。
 * @param raw - JSON.parse の結果。
 * @returns 正規化済みの同じオブジェクト。
 * @throws MindmapFormatError 最上位・root・トピックがオブジェクトでない場合。
 */
export function normalizeDoc(raw: unknown): MindmapDoc {
    if (!isPlainObject(raw)) {
        throw new MindmapFormatError('notObject');
    }
    if (!isPlainObject(raw.root)) {
        throw new MindmapFormatError('noRoot');
    }
    const seen = new Set<string>();
    /**
     * トピックを再帰的に正規化する。
     * @param n - 正規化するトピック候補。
     * @param path - 中心トピックからの位置（例: `0.2.1`）。ID の決定的な補完に使う。
     */
    const fix = (n: unknown, path: string): void => {
        if (!isPlainObject(n)) {
            throw new MindmapFormatError('topicNotObject');
        }
        if (typeof n.id !== 'string' || n.id === '') {
            // id のない手書きファイルでも再読込のたびに選択が外れないよう、位置から決定的に付与する
            n.id = 'p' + path;
        }
        if (seen.has(n.id as string)) {
            n.id = genId();
        }
        seen.add(n.id as string);
        n.text = typeof n.text === 'string' ? n.text : (n.text == null ? '' : String(n.text));
        if (!Array.isArray(n.children)) {
            n.children = [];
        }
        if (n.markers !== undefined && !Array.isArray(n.markers)) {
            delete n.markers;
        }
        if (n.markers) {
            n.markers = (n.markers as unknown[]).filter((m) => typeof m === 'string');
        }
        if (n.note !== undefined && typeof n.note !== 'string') {
            delete n.note;
        }
        if (n.label !== undefined && typeof n.label !== 'string') {
            delete n.label;
        }
        if (n.link !== undefined && !isSafeLink(n.link)) {
            delete n.link;
        }
        // 表示寸法だけが不正な場合は画像本体を残して既定寸法に戻す。
        if (isPlainObject(n.image) && !isTopicImageDisplaySize(n.image.displaySize)) delete n.image.displaySize;
        if (n.image !== undefined && !isTopicImage(n.image)) {
            delete n.image;
        }
        if (n.style !== undefined && !isPlainObject(n.style)) {
            delete n.style;
        }
        n.collapsed = n.collapsed === true;
        // 位置はフリートピックの最上位だけが持つ。木の中で持っていても描画に使わないため削除する
        delete n.position;
        (n.children as unknown[]).forEach((c, i) => fix(c, path + '.' + i));
    };
    fix(raw.root, '0');
    if (raw.floating !== undefined && !Array.isArray(raw.floating)) {
        delete raw.floating;
    }
    if (Array.isArray(raw.floating)) {
        (raw.floating as unknown[]).forEach((n, i) => {
            const position = isPlainObject(n) ? n.position : undefined;
            fix(n, 'f' + i);
            const t = n as Record<string, unknown>;
            t.position = isValidPosition(position)
                ? { x: position.x, y: position.y }
                : { x: 0, y: FALLBACK_FLOATING_STEP * (i + 2) };
        });
    }
    // 中心トピックは折りたたみ不可
    raw.root.collapsed = false;
    if (!isLayoutId(raw.layout)) {
        raw.layout = 'mindmap';
    }
    if (!isThemeId(raw.theme)) {
        raw.theme = DEFAULT_THEME_ID;
    }
    if (typeof raw.version !== 'number') {
        raw.version = 1;
    }
    for (const key of ['boundaries', 'summaries'] as const) {
        if (raw[key] !== undefined) {
            raw[key] = Array.isArray(raw[key]) ? raw[key].filter((item): item is MapAnnotation =>
                isPlainObject(item) && typeof item.id === 'string' && Array.isArray(item.topicIds) &&
                item.topicIds.every((id: unknown) => typeof id === 'string') && typeof item.text === 'string') : [];
        }
    }
    if (raw.relationships !== undefined) {
        raw.relationships = Array.isArray(raw.relationships) ? raw.relationships.filter((item): item is MapRelationship =>
            isPlainObject(item) && typeof item.id === 'string' && typeof item.from === 'string' &&
            typeof item.to === 'string' && typeof item.text === 'string') : [];
    }
    return raw as MindmapDoc;
}

/**
 * フリートピックの位置として有効かを判定する。
 * @param value - 判定する値。
 * @returns x と y が有限の数値なら true。
 */
function isValidPosition(value: unknown): value is TopicPosition {
    return isPlainObject(value) && Number.isFinite(value.x) && Number.isFinite(value.y);
}

/**
 * トピックを保存用のプレーンオブジェクトへ変換する。
 * 既知キーは id, text, position, markers, note, label, link, image, style, collapsed の順に並べ、未知キーを続け、children を最後に置く。markers は旧形式互換のため保持する。
 * position はフリートピックだけが持つ。
 * 空の markers・note・style と false の collapsed は出力しない。
 * @param n - 変換するトピック。
 * @returns JSON.stringify に渡すオブジェクト。
 */
export function serializeNode(n: Topic): Record<string, unknown> {
    const o: Record<string, unknown> = { id: n.id, text: n.text };
    if (n.position) {
        o.position = { x: n.position.x, y: n.position.y };
    }
    if (n.markers && n.markers.length) {
        o.markers = n.markers.slice();
    }
    if (n.note) {
        o.note = n.note;
    }
    if (n.label) {
        o.label = n.label;
    }
    if (n.link) {
        o.link = n.link;
    }
    if (isTopicImage(n.image)) {
        o.image = { data: n.image.data, width: n.image.width, height: n.image.height,
            ...(n.image.displaySize !== undefined ? { displaySize: n.image.displaySize } : {}) };
    }
    if (n.style && Object.keys(n.style).length) {
        o.style = Object.assign({}, n.style);
    }
    if (n.collapsed) {
        o.collapsed = true;
    }
    // 未知のキーは保持する
    for (const k of Object.keys(n)) {
        if (!NODE_KEYS.includes(k)) {
            o[k] = n[k];
        }
    }
    if (n.children.length) {
        o.children = n.children.map(serializeNode);
    }
    return o;
}

/**
 * 文書を保存形式のテキストへ変換する。
 * version, layout, theme, 注釈を含む追加キー, root, floating の順に並べ、2 スペースインデントと末尾改行で出力する。
 * floating が空の場合は出力しないため、フリートピックを使わない文書の保存形式は変わらない。
 * @param d - 変換する文書。
 * @returns LF 改行の JSON テキスト。
 */
export function serializeDoc(d: MindmapDoc): string {
    const o: Record<string, unknown> = { version: d.version, layout: d.layout, theme: d.theme };
    for (const k of Object.keys(d)) {
        if (k !== 'root' && k !== 'floating' && !(k in o)) {
            o[k] = d[k];
        }
    }
    o.root = serializeNode(d.root);
    if (d.floating && d.floating.length) {
        o.floating = d.floating.map(serializeNode);
    }
    return JSON.stringify(o, null, 2) + '\n';
}

/**
 * トピックを深く複製し、自身と子孫すべての ID を振り直す。貼り付けで ID の重複を避けるために使う。
 * @param node - 複製元のトピック。
 * @returns ID を新しくした複製。children がない場合は空配列を補う。
 */
export function cloneWithNewIds(node: Topic): Topic {
    const copy = JSON.parse(JSON.stringify(node)) as Topic;
    /**
     * ID を振り直し、children を補う。
     * @param n - 対象のトピック。
     */
    const walk = (n: Topic): void => {
        n.id = genId();
        if (!Array.isArray(n.children)) {
            n.children = [];
        }
        n.children.forEach(walk);
    };
    walk(copy);
    return copy;
}

/**
 * 子孫の総数を数える。折りたたみ時のバッジ表示に使う。
 * @param node - 起点のトピック。
 * @returns 自身を含まない子孫の数。
 */
export function countDescendants(node: Topic): number {
    let c = 0;
    for (const ch of node.children) {
        c += 1 + countDescendants(ch);
    }
    return c;
}

/**
 * 起点トピックと全子孫の ID を木の順で集め、重複を除く。囲み枠の描画範囲を親子まとめて広げるために使う。
 * @param roots - 起点となるトピック。
 * @returns 起点を含む ID 一覧。複数の起点で重なる部分木は一度だけ含める。
 */
export function collectTopicIdsWithDescendants(roots: readonly Topic[]): string[] {
    const ids: string[] = [];
    const seen = new Set<string>();
    const pending = [...roots].reverse();
    while (pending.length) {
        const node = pending.pop()!;
        if (seen.has(node.id)) {
            continue;
        }
        seen.add(node.id);
        ids.push(node.id);
        for (let i = node.children.length - 1; i >= 0; i--) {
            pending.push(node.children[i]);
        }
    }
    return ids;
}

/**
 * トピックとその親の間に新しいトピックを挿入する（XMind の「親トピックを挿入」）。
 * 新しいトピックは元のトピックの位置に入り、元のトピックはその唯一の子になる。
 * @param parent - 元のトピックの親。
 * @param node - 元のトピック。parent の子でなければ何もしない。
 * @param inserted - 挿入するトピック。既存の子は保持し、末尾に node を加える。
 * @returns 挿入した場合は true。
 */
export function insertParentTopic(parent: Topic, node: Topic, inserted: Topic): boolean {
    const idx = parent.children.indexOf(node);
    if (idx < 0) {
        return false;
    }
    parent.children.splice(idx, 1, inserted);
    inserted.children.push(node);
    return true;
}

/**
 * トピックだけを削除し、その子を同じ位置へ繰り上げる（XMind の「単一トピックを削除」）。
 * @param parent - 削除するトピックの親。
 * @param node - 削除するトピック。parent の子でなければ何もしない。
 * @returns 削除した場合は true。
 */
export function removeTopicKeepChildren(parent: Topic, node: Topic): boolean {
    const idx = parent.children.indexOf(node);
    if (idx < 0) {
        return false;
    }
    parent.children.splice(idx, 1, ...node.children);
    return true;
}

/**
 * 部分木の折りたたみ状態をまとめて設定する。子を持たないトピックは変更しない。
 * @param node - 起点のトピック。
 * @param collapsed - 設定する状態。
 * @param includeSelf - 起点自身も対象にするか。中心トピックは折りたたまないため false を渡す。
 * @returns 1 つでも状態が変わった場合は true。
 */
export function setCollapsedDeep(node: Topic, collapsed: boolean, includeSelf: boolean): boolean {
    let changed = false;
    if (includeSelf && node.children.length && !!node.collapsed !== collapsed) {
        node.collapsed = collapsed;
        changed = true;
    }
    for (const c of node.children) {
        if (setCollapsedDeep(c, collapsed, true)) {
            changed = true;
        }
    }
    return changed;
}

/**
 * トピックをタブインデントのテキストへ変換する。クリップボードへのコピーに使う。
 * トピック内の改行は前後の空白ごと半角空白 1 つに置き換え、1 トピック 1 行にする。
 * @param node - 起点のトピック。
 * @param depth - 起点のインデント段数。
 * @returns LF 区切りのテキスト。
 */
export function toOutline(node: Topic, depth: number): string {
    const lines = ['\t'.repeat(depth) + node.text.replace(/\s*\n\s*/g, ' ')];
    for (const c of node.children) {
        lines.push(toOutline(c, depth + 1));
    }
    return lines.join('\n');
}

/**
 * インデント付きテキストをトピックの木へ変換する。貼り付けに使う。
 * タブは空白 4 つとして数え、行頭の `-`・`*`・`+`・`1.`・`1)` の箇条書き記号を取り除く。空行は無視する。
 * @param text - 任意の改行コードを含むテキスト。
 * @returns 最上位のトピック一覧。空の場合は空配列。
 */
export function parseOutline(text: string): Topic[] {
    const roots: Topic[] = [];
    const stack: { indent: number; node: Topic }[] = [];
    for (const raw of normalizeLineEndings(text).split('\n')) {
        if (!raw.trim()) {
            continue;
        }
        const m = /^[ \t]*/.exec(raw)![0];
        const indent = m.replace(/\t/g, '    ').length;
        const body = raw.slice(m.length).replace(/^([-*+]|\d+[.)])\s+/, '').trim();
        const n = newNode(body);
        while (stack.length && stack[stack.length - 1].indent >= indent) {
            stack.pop();
        }
        if (stack.length) {
            stack[stack.length - 1].node.children.push(n);
        } else {
            roots.push(n);
        }
        stack.push({ indent, node: n });
    }
    return roots;
}
