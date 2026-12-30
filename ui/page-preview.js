/**
 * 在本地文件渲染的底图上叠加 OCR 文字。底图可缩小，文字坐标始终以服务端页面为准。
 * PDF.js 和渲染资源随工作台一起部署，首次预览 PDF 时才加载。
 */
const pdfAssets = new URL("./vendor/pdfjs/", import.meta.url);
const IMAGE_PREVIEW_MAX_SIDE = 2400;
const FIT_WIDTH = 100;
const MIN_ZOOM = 50;
const MAX_ZOOM = 300;
const ZOOM_STEP = 25;

/** 用左上、右上、左下三个顶点确定方向，把可选中的文字对齐到倾斜的检测框。 */
function createLine(line, measure, fontFamily) {
    if (!line.text || line.box?.length !== 4) return null;
    const [topLeft, topRight, , bottomLeft] = line.box;
    const along = [topRight[0] - topLeft[0], topRight[1] - topLeft[1]];
    const down = [bottomLeft[0] - topLeft[0], bottomLeft[1] - topLeft[1]];
    const width = Math.hypot(...along);
    const height = Math.hypot(...down);
    if (!(width > 0 && height > 0)) return null;

    const box = document.createElement("div");
    box.className = "preview-ocr-line";
    const fontSize = height * 0.78;
    Object.assign(box.style, {
        left: `${topLeft[0]}px`,
        top: `${topLeft[1]}px`,
        width: `${width}px`,
        height: `${height}px`,
        lineHeight: `${height}px`,
        fontSize: `${fontSize}px`,
        transform: `matrix(${along[0] / width}, ${along[1] / width}, ${down[0] / height}, ${down[1] / height}, 0, 0)`,
    });

    const text = document.createElement("span");
    text.textContent = line.text;
    measure.font = `${fontSize}px ${fontFamily}`;
    // 字体与原件可能不同，按浏览器实测宽度横向拉伸以匹配文字框。
    const textWidth = measure.measureText(line.text).width;
    if (textWidth > 0) text.style.transform = `scaleX(${width / textWidth})`;
    box.append(text);
    return box;
}

/** 每次解码独占一个 Worker。取消、成功和失败都会终止它，释放帧缓冲区。 */
function decodeImageFrame(file, frame) {
    const worker = new Worker(new URL("./image-preview-worker.js", import.meta.url));
    let cancel;
    const promise = new Promise((resolve, reject) => {
        cancel = () => reject(new DOMException("Image preview cancelled", "AbortError"));
        worker.addEventListener("message", ({ data }) => {
            if (data.error) reject(new Error(data.error));
            else resolve(data.bitmap);
        }, { once: true });
        worker.addEventListener("error", (event) => reject(event.error || new Error(event.message)), { once: true });
        worker.postMessage({ file, frame });
    }).finally(() => worker.terminate());
    return { promise, cancel };
}

export class PagePreview {
    constructor(root) {
        this.root = root;
        this.title = root.querySelector("#preview-title");
        this.toggle = root.querySelector("#preview-layer-toggle");
        this.status = root.querySelector("#preview-status");
        this.viewport = root.querySelector("#preview-viewport");
        this.sheet = root.querySelector("#preview-sheet");
        this.pageCanvas = root.querySelector("#preview-image");
        this.layer = root.querySelector("#preview-text-layer");
        this.zoomIn = root.querySelector("#preview-zoom-in");
        this.zoomOut = root.querySelector("#preview-zoom-out");
        this.fitWidth = root.querySelector("#preview-fit-width");
        this.zoomValue = root.querySelector("#preview-zoom-value");
        this.source = null;
        this.renderTask = null;
        this.request = 0;
        this.ocrPage = null;
        this.zoom = FIT_WIDTH;
        this.measure = document.createElement("canvas").getContext("2d");
        this.toggle.addEventListener("change", () => this.updateLayer());
        this.zoomIn.addEventListener("click", () => this.setZoom(this.zoom + ZOOM_STEP));
        this.zoomOut.addEventListener("click", () => this.setZoom(this.zoom - ZOOM_STEP));
        this.fitWidth.addEventListener("click", () => this.setZoom(FIT_WIDTH));
        this.resizeObserver = new ResizeObserver(() => this.updateLayer());
        this.resizeObserver.observe(this.sheet);
    }

    /**
     * 切换同一文档的页时复用 PDF 加载任务与缩放比例，切换文件才重置。
     * @param {File | undefined} file 提交时保存的原文件。
     * @param {Object} documentResult 该文件的成功结果。
     * @param {Object} ocrPage 当前页的像素尺寸、文本和行坐标。
     */
    async show(file, documentResult, ocrPage) {
        if (!file) {
            this.reset();
            return;
        }

        // 原生图片解码等任务无法中途取消。每次等待后核对序号，防止旧页覆盖新页。
        const request = ++this.request;
        const newFile = this.source?.file !== file;
        if (newFile) this.zoom = FIT_WIDTH;
        this.clearPage();
        this.root.hidden = false;
        const pdf = documentResult.type === "pdf";
        this.title.textContent = pdf ? "PDF 预览" : "图片预览";
        this.setStatus(pdf ? "正在渲染 PDF 页面…" : "正在加载图片…");

        if (newFile) {
            this.closeDocument();
            this.source = { file, frames: documentResult.pages.length, loadingTask: null };
            if (pdf) this.source.document = this.loadDocument(this.source);
        }

        try {
            const canvas = pdf
                ? await this.renderPDF(this.source, ocrPage, request)
                : await this.renderImage(this.source, ocrPage, request);
            if (request !== this.request || !canvas) return;

            this.displayPage(canvas, ocrPage);
        } catch (error) {
            if (request === this.request) {
                console.warn("Page preview rendering failed", error);
                this.setStatus("无法加载预览。点击上方的识别文本仍可查看结果。");
            }
        } finally {
            if (request === this.request) this.renderTask = null;
        }
    }

    displayPage(canvas, ocrPage) {
        this.ocrPage = ocrPage;
        this.pageCanvas.replaceChildren(canvas);
        this.layer.style.width = `${ocrPage.width}px`;
        this.layer.style.height = `${ocrPage.height}px`;
        const fontFamily = getComputedStyle(this.layer).fontFamily;
        const lines = ocrPage.lines.map((line) => createLine(line, this.measure, fontFamily)).filter(Boolean);
        this.layer.replaceChildren(...lines);
        this.toggle.disabled = !lines.length;
        this.viewport.hidden = false;
        this.viewport.scrollLeft = 0;
        this.viewport.scrollTop = 0;
        this.setStatus();
        this.updateZoom();
    }

    setStatus(message = "") {
        this.status.textContent = message;
        this.status.hidden = !message;
    }

    clearPage() {
        this.renderTask?.cancel();
        this.renderTask = null;
        this.ocrPage = null;
        this.pageCanvas.replaceChildren();
        this.layer.replaceChildren();
        this.viewport.hidden = true;
        this.toggle.disabled = true;
        this.layer.hidden = true;
        this.updateZoom();
    }

    closeDocument() {
        const source = this.source;
        this.source = null;
        source?.loadingTask?.destroy().catch(() => {});
    }

    /** 离开当前文件时使未完成的异步任务失效，同时释放 PDF 文档。 */
    reset() {
        this.request += 1;
        this.zoom = FIT_WIDTH;
        this.clearPage();
        this.closeDocument();
        this.root.hidden = true;
    }

    async loadDocument(source) {
        const [pdfjs, data] = await Promise.all([
            import(new URL("pdf.min.mjs", pdfAssets).href),
            source.file.arrayBuffer(),
        ]);
        if (source !== this.source) return null;

        pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdf.worker.min.mjs", pdfAssets).href;
        source.loadingTask = pdfjs.getDocument({
            data,
            cMapUrl: new URL("cmaps/", pdfAssets).href,
            cMapPacked: true,
            standardFontDataUrl: new URL("standard_fonts/", pdfAssets).href,
            wasmUrl: new URL("wasm/", pdfAssets).href,
            iccUrl: new URL("iccs/", pdfAssets).href,
        });
        return source.loadingTask.promise;
    }

    // 按实际显示宽高分别计算比例，窗口或缩放变化时无需重新推理。
    updateLayer() {
        this.layer.hidden = !this.ocrPage || !this.toggle.checked || this.toggle.disabled;
        if (this.layer.hidden) return;

        const { width, height } = this.sheet.getBoundingClientRect();
        this.layer.style.transform = `scale(${width / this.ocrPage.width}, ${height / this.ocrPage.height})`;
    }

    updateZoom() {
        const ready = Boolean(this.ocrPage);
        this.sheet.style.width = `${this.zoom}%`;
        this.zoomValue.textContent = `${this.zoom}%`;
        this.zoomOut.disabled = !ready || this.zoom === MIN_ZOOM;
        this.zoomIn.disabled = !ready || this.zoom === MAX_ZOOM;
        this.fitWidth.disabled = !ready;
        this.fitWidth.setAttribute("aria-pressed", String(this.zoom === FIT_WIDTH));
        this.updateLayer();
    }

    setZoom(value) {
        const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, value));
        if (!this.ocrPage || zoom === this.zoom) return;

        // 先记录视口中心在页面上的相对位置，缩放后通过滚动保持同一阅读位置。
        const viewport = this.viewport.getBoundingClientRect();
        const centerX = viewport.left + this.viewport.clientLeft + this.viewport.clientWidth / 2;
        const centerY = viewport.top + this.viewport.clientTop + this.viewport.clientHeight / 2;
        const before = this.sheet.getBoundingClientRect();
        const pageX = (centerX - before.left) / before.width;
        const pageY = (centerY - before.top) / before.height;

        this.zoom = zoom;
        this.updateZoom();

        const after = this.sheet.getBoundingClientRect();
        this.viewport.scrollLeft += after.left + pageX * after.width - centerX;
        this.viewport.scrollTop += after.top + pageY * after.height - centerY;
    }

    async renderPDF(source, ocrPage, request) {
        const pdf = await source.document;
        if (request !== this.request || !pdf) return null;
        const page = await pdf.getPage(ocrPage.page);
        if (request !== this.request) return null;

        // PDF.js 与服务端 PDFium 的像素取整可能不同，先依照 OCR 尺寸确定视口。
        const original = page.getViewport({ scale: 1 });
        const scale = Math.min(ocrPage.width / original.width, ocrPage.height / original.height);
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(viewport.width));
        canvas.height = Math.max(1, Math.round(viewport.height));
        const task = page.render({
            canvas, viewport, background: "#fff",
            transform: [canvas.width / viewport.width, 0, 0, canvas.height / viewport.height, 0, 0],
        });
        this.renderTask = task;
        try {
            await task.promise;
            return canvas;
        } finally {
            page.cleanup();
        }
    }

    async renderImage(source, ocrPage, request) {
        let bitmap;
        if (source.frames === 1) {
            try {
                bitmap = await createImageBitmap(source.file, { imageOrientation: "from-image" });
            } catch {
                // TIFF 等原生解码失败的单帧图片也交给帧解码 Worker。
            }
        }

        try {
            if (request !== this.request) return null;
            if (!bitmap) {
                // OCR 帧号从 1 开始，Worker 使用从 0 开始的数组下标。
                const task = decodeImageFrame(source.file, ocrPage.page - 1);
                this.renderTask = task;
                bitmap = await task.promise;
            }
            if (request !== this.request) return null;

            const scale = Math.min(1, IMAGE_PREVIEW_MAX_SIDE / Math.max(ocrPage.width, ocrPage.height));
            const canvas = document.createElement("canvas");
            canvas.width = Math.max(1, Math.round(ocrPage.width * scale));
            canvas.height = Math.max(1, Math.round(ocrPage.height * scale));
            const context = canvas.getContext("2d");
            context.fillStyle = "#fff";
            context.fillRect(0, 0, canvas.width, canvas.height);
            context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            return canvas;
        } finally {
            bitmap?.close();
        }
    }
}
