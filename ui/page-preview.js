// PDF.js 6.5.438 and its rendering assets are served with the frontend.
const pdfAssets = new URL("./vendor/pdfjs/", import.meta.url);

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
    const textWidth = measure.measureText(line.text).width;
    if (textWidth > 0) text.style.transform = `scaleX(${width / textWidth})`;
    box.append(text);
    return box;
}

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
        this.source = null;
        this.renderTask = null;
        this.request = 0;
        this.ocrPage = null;
        this.measure = document.createElement("canvas").getContext("2d");
        this.toggle.addEventListener("change", () => this.updateLayer());
        this.resizeObserver = new ResizeObserver(() => this.updateLayer());
        this.resizeObserver.observe(this.sheet);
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
    }

    closeDocument() {
        const source = this.source;
        this.source = null;
        source?.loadingTask?.destroy().catch(() => {});
    }

    reset() {
        this.request += 1;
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

    updateLayer() {
        this.layer.hidden = !this.ocrPage || !this.toggle.checked || this.toggle.disabled;
        if (this.layer.hidden) return;

        const { width, height } = this.sheet.getBoundingClientRect();
        this.layer.style.transform = `scale(${width / this.ocrPage.width}, ${height / this.ocrPage.height})`;
    }

    async renderPDF(source, ocrPage, request) {
        const pdf = await source.document;
        if (request !== this.request || !pdf) return null;
        const page = await pdf.getPage(ocrPage.page);
        if (request !== this.request) return null;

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
                // TIFF and other images without native browser decoding use the frame worker.
            }
        }

        try {
            if (request !== this.request) return null;
            if (!bitmap) {
                const task = decodeImageFrame(source.file, ocrPage.page - 1);
                this.renderTask = task;
                bitmap = await task.promise;
            }
            if (request !== this.request) return null;

            const scale = Math.min(1, 2400 / Math.max(ocrPage.width, ocrPage.height));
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

    async show(file, documentResult, ocrPage) {
        if (!file) {
            this.reset();
            return;
        }

        const request = ++this.request;
        this.clearPage();
        this.root.hidden = false;
        const pdf = documentResult.type === "pdf";
        this.title.textContent = pdf ? "PDF 预览" : "图片预览";
        this.setStatus(pdf ? "正在渲染 PDF 页面…" : "正在加载图片…");

        if (this.source?.file !== file) {
            this.closeDocument();
            this.source = { file, frames: documentResult.pages.length, loadingTask: null };
            if (pdf) this.source.document = this.loadDocument(this.source);
        }

        try {
            const canvas = pdf
                ? await this.renderPDF(this.source, ocrPage, request)
                : await this.renderImage(this.source, ocrPage, request);
            if (request !== this.request || !canvas) return;

            this.ocrPage = ocrPage;
            this.pageCanvas.replaceChildren(canvas);
            this.layer.style.width = `${ocrPage.width}px`;
            this.layer.style.height = `${ocrPage.height}px`;
            const fontFamily = getComputedStyle(this.layer).fontFamily;
            const lines = ocrPage.lines.map((line) => createLine(line, this.measure, fontFamily)).filter(Boolean);
            this.layer.replaceChildren(...lines);
            this.toggle.disabled = !lines.length;
            this.viewport.hidden = false;
            this.viewport.scrollTop = 0;
            this.setStatus();
            this.updateLayer();
        } catch (error) {
            if (request === this.request) {
                console.warn("Page preview rendering failed", error);
                this.setStatus("无法加载预览。点击上方的识别文本仍可查看结果。");
            }
        } finally {
            if (request === this.request) this.renderTask = null;
        }
    }
}
