/**
 * @fileoverview トピックに埋め込んだ画像の操作（プレビュー、削除ボタン、リサイズハンドル、貼り付け・ファイル選択からの取り込み）。
 *
 * 実行境界: Webview。リサイズ中は文書を変えず、表示寸法だけを layout.ts のプレビューで差し替え、ポインターを離したときに確定する。
 * 副作用: 画像のプレビュー用ダイアログの表示、Canvas による PNG への変換、文書の画像の変更。
 */
import { isTopicImage, MAX_TOPIC_IMAGE_SIZE, resizedTopicImageSize, type Topic, type TopicImage } from '../shared/model';
import { setRelationshipSource } from './annotations';
import {
    $, canvasEl, consume, imagePreview, imagePreviewClose, imagePreviewContent, isActivationKey, M, nodeElement,
    svg, svgEl, vscode
} from './dom';
import { IMAGE_GAP, type NodeLayout } from './layout';
import { closePopovers, flushNote, flushProps } from './panels';
import { commit, render, updateSelectionVisual } from './render';
import { select } from './selection';
import { NO_NODE_DOWN, state, view } from './state';
import { finishEditing } from './text-editor';
import { applyTransform, ensureVisible } from './view';

/**
 * 画像の保存データをモーダルで表示する。トピック寸法・ズーム倍率・文書は変更しない。
 * @param id - 画像を持つトピック ID。
 */
export function openImagePreview(id: string): void {
    const node = state.index.get(id)?.node;
    if (!node?.image || imagePreview.open) return;
    closePopovers();
    imagePreviewContent.src = node.image.data;
    imagePreviewContent.style.setProperty('--image-preview-ratio', String(node.image.width / node.image.height));
    imagePreviewContent.alt = node.text || M.props.previewImage;
    imagePreview.showModal();
    imagePreviewClose.focus();
}

/**
 * 画像にホバーしたときだけ現れる削除ボタンを画像の右上に置く。
 * ボタン自体への移動でも表示を保ち、キーボードでフォーカスした場合にも操作できる。
 * @param parent - 画像と削除ボタンを含むグループ。
 * @param info - 画像を持つトピックの配置情報。
 * @param imageX - 画像の左端。
 * @param imageY - 画像の上端。
 */
export function drawImageRemoveButton(parent: SVGGElement, info: NodeLayout, imageX: number, imageY: number): void {
    const radius = 9;
    const x = imageX + info.imageW - Math.min(radius, info.imageW / 2);
    const y = imageY + Math.min(radius, info.imageH / 2);
    const button = svg('g', { class: 'topic-image-remove', role: 'button', tabindex: 0, 'aria-label': M.props.removeImage }, parent);
    svg('title', null, button).textContent = M.props.removeImage;
    svg('circle', { cx: x, cy: y, r: radius, class: 'topic-image-remove-bg' }, button);
    svg('path', {
        d: `M ${x - 3.5} ${y - 3.5} L ${x + 3.5} ${y + 3.5} M ${x + 3.5} ${y - 3.5} L ${x - 3.5} ${y + 3.5}`,
        class: 'topic-image-remove-mark', fill: 'none', 'pointer-events': 'none'
    }, button);
    // 画像の削除操作をトピック選択・ドラッグ・ダブルクリック編集へ伝えない
    button.addEventListener('pointerdown', (event) => {
        if (event.button === 0) consume(event);
    });
    /**
     * 編集中の内容を確定してから画像を削除し、キャンバスへ戻る。
     */
    const remove = (): void => {
        if (!finishEditing()) return;
        removeTopicImage(info.node.id);
        canvasEl.focus();
    };
    button.addEventListener('click', (event) => {
        consume(event);
        remove();
    });
    button.addEventListener('keydown', (event) => {
        if (!isActivationKey(event)) return;
        consume(event);
        remove();
    });
}

/**
 * 画像の右下にリサイズハンドルを置く。ドラッグで縦横比を保って拡大縮小し、矢印キー（Shift で大きく）でも変えられる。
 * @param parent - 画像のグループ。
 * @param info - 画像を持つトピックの配置情報。
 * @param imageX - 画像の左端。
 * @param imageY - 画像の上端。
 */
export function drawImageResizeHandle(parent: SVGGElement, info: NodeLayout, imageX: number, imageY: number): void {
    const x = imageX + info.imageW;
    const y = imageY + info.imageH;
    const handle = svg('g', { class: 'topic-image-resize', role: 'button', tabindex: 0, 'aria-label': M.props.resizeImage }, parent);
    svg('title', null, handle).textContent = M.props.resizeImage;
    svg('rect', { x: x - 8, y: y - 8, width: 12, height: 12, rx: 2, class: 'topic-image-resize-bg' }, handle);
    svg('path', {
        d: `M ${x - 5} ${y + 1} L ${x + 1} ${y - 5} M ${x - 1} ${y + 1} L ${x + 1} ${y - 1}`,
        class: 'topic-image-resize-mark', fill: 'none', 'pointer-events': 'none'
    }, handle);
    handle.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        consume(event);
        if (state.pointer || state.imageResize || !info.node.image || !finishEditing()) return;
        flushProps();
        flushNote();
        const current = state.layout.get(info.node.id);
        if (!current || !current.node.image) return;
        if (state.relationshipSourceId) setRelationshipSource(null);
        select(current.node.id);
        canvasEl.focus();
        state.lastNodeDown = NO_NODE_DOWN;
        state.imageResize = {
            node: current.node, image: current.node.image, pointerId: event.pointerId,
            startX: event.clientX, startY: event.clientY, width: current.imageW, height: current.imageH,
            scale: view.scale, tx: view.tx, ty: view.ty,
            anchorX: current.x + (current.w - current.imageW) / 2,
            anchorY: current.y + current.ls.padY + current.textRowH + IMAGE_GAP
        };
        svgEl.setPointerCapture(event.pointerId);
        canvasEl.classList.add('resizing-image');
        updateSelectionVisual();
    });
    handle.addEventListener('keydown', (event) => {
        if (!['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'].includes(event.key)) return;
        consume(event);
        const current = state.layout.get(info.node.id);
        if (!current?.node.image) return;
        const sign = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
        const step = event.shiftKey ? 32 : 8;
        const longest = Math.max(current.imageW, current.imageH);
        current.node.image.displaySize = resizedTopicImageSize(current.imageW, current.imageH,
            sign * step * current.imageW / longest, sign * step * current.imageH / longest);
        commit();
        nodeElement(info.node.id)?.querySelector<SVGGElement>('.topic-image-resize')?.focus();
    });
}

/**
 * ドラッグ中の表示寸法で再配置し、画像左上が画面上で動かないようにパン位置を補正する。
 * 動き始め（3px 未満）は寸法を変えず、クリックだけで画像が変わらないようにする。
 * @param event - キャプチャ中のポインターイベント。
 */
export function updateImageResize(event: PointerEvent): void {
    const resize = state.imageResize;
    if (!resize || resize.pointerId !== event.pointerId) return;
    const dx = (event.clientX - resize.startX) / resize.scale;
    const dy = (event.clientY - resize.startY) / resize.scale;
    if (resize.size === undefined && Math.hypot(event.clientX - resize.startX, event.clientY - resize.startY) < 3) return;
    const size = resizedTopicImageSize(resize.width, resize.height, dx, dy);
    if (resize.size === size) return;
    resize.size = size;
    render();
    const info = state.layout.get(resize.node.id);
    if (!info) return;
    view.tx = resize.tx + (resize.anchorX - (info.x + (info.w - info.imageW) / 2)) * resize.scale;
    view.ty = resize.ty + (resize.anchorY - (info.y + info.ls.padY + info.textRowH + IMAGE_GAP)) * resize.scale;
    applyTransform();
}

/**
 * リサイズを確定するか取り消す。確定時だけ表示寸法を保存し、Undo の単位をドラッグ 1 回にする。
 * @param cancelled - Esc・ポインターキャンセルなどで取り消す場合は true。
 */
export function finishImageResize(cancelled: boolean): void {
    const resize = state.imageResize;
    if (!resize) return;
    state.imageResize = null;
    canvasEl.classList.remove('resizing-image');
    if (svgEl.hasPointerCapture(resize.pointerId)) svgEl.releasePointerCapture(resize.pointerId);
    const target = state.index.get(resize.node.id)?.node;
    if (!cancelled && target === resize.node && target.image === resize.image && resize.size !== undefined) {
        resize.image.displaySize = resize.size;
        commit();
    } else {
        view.tx = resize.tx;
        view.ty = resize.ty;
        render();
    }
}

/**
 * 指定トピックから画像だけを削除して文書へ反映する。
 * @param id - 画像を削除するトピック ID。
 */
export function removeTopicImage(id: string): void {
    const target = state.index.get(id);
    if (!target?.node.image) return;
    delete target.node.image;
    commit();
}

/**
 * 画像を PNG に変換してトピックに保存する（貼り付けとファイル選択の共通処理）。最大辺を MAX_TOPIC_IMAGE_SIZE に縮小する。
 * 読み込み中に対象が削除・再読み込みされた場合は別トピックへ保存しない。
 * @param file - ラスター画像。20MB を超える場合と未対応の形式は失敗として扱う。
 * @param target - 操作開始時に選択していたトピック。
 * @param failureMessage - 読み込めなかったときに表示する文言。既定は貼り付け用、ファイル選択からは挿入用を渡す。
 */
export async function pasteTopicImage(file: File, target: Topic, failureMessage: string = M.errors.imagePasteFailed): Promise<void> {
    const currentDoc = state.doc;
    try {
        if (file.size > 20 * 1024 * 1024 || !/^image\/(png|jpeg|webp|gif|bmp)$/.test(file.type)) throw new Error('Unsupported image');
        const bitmap = await createImageBitmap(file);
        let image: TopicImage;
        try {
            const ratio = Math.min(1, MAX_TOPIC_IMAGE_SIZE / bitmap.width, MAX_TOPIC_IMAGE_SIZE / bitmap.height);
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(bitmap.width * ratio));
            canvas.height = Math.max(1, Math.round(bitmap.height * ratio));
            const context = canvas.getContext('2d');
            if (!context) throw new Error('Canvas unavailable');
            context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            image = { data: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height };
        } finally {
            bitmap.close();
        }
        if (state.doc !== currentDoc || state.index.get(target.id)?.node !== target) return;
        if (!isTopicImage(image)) throw new Error('Invalid image data');
        target.image = image;
        commit();
        if (state.selectedId === target.id) ensureVisible(target.id);
    } catch {
        vscode.postMessage({ type: 'error', message: failureMessage });
    }
}

/**
 * 画像のプレビュー用ダイアログの操作を登録する。
 * main.ts から初期化時に 1 回だけ呼ぶ。登録した処理は Webview の寿命の間保持し、明示的に解除しない。
 */
export function installImageHandlers(): void {
    imagePreviewClose.addEventListener('click', () => imagePreview.close());
    imagePreview.addEventListener('click', (event) => {
        if (event.target === imagePreview) imagePreview.close();
    });
    imagePreview.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') return;
        consume(event);
        imagePreview.close();
    });
    // ネイティブ dialog の閉鎖時に後処理し、キャンバスに操作を戻す
    imagePreview.addEventListener('close', () => {
        if (imagePreview.open) return;
        imagePreviewContent.removeAttribute('src');
        imagePreviewContent.alt = '';
        canvasEl.focus();
    });
}
