import { CameraCapture } from "./camera-capture.js";
import { PagePreview } from "./page-preview.js";

const byId = (id) => document.getElementById(id);
const fileInput = byId("files");
const fileList = byId("file-list");
const dropZone = byId("drop-zone");
const chooseFiles = byId("choose-files");
const clearFiles = byId("clear-files");
const openCamera = byId("open-camera");
const submitButton = byId("submit-ocr");
const uploadError = byId("upload-error");
const resultPanel = byId("result-panel");
const resultContent = byId("result-content");
const resultPlaceholder = byId("result-placeholder");
const downloadJson = byId("download-json");
const resultFile = byId("result-file");
const resultPage = byId("result-page");
const textResult = byId("text-result");
const recognizedText = byId("recognized-text");
const copyText = byId("copy-text");
const pagePreview = new PagePreview(byId("page-preview"));

const maxFiles = 20;
const mib = 1024 * 1024;
const maxFileBytes = 25 * mib;
const maxBatchBytes = 100 * mib;
const supported = /\.(jpe?g|png|webp|bmp|tiff?|pdf)$/i;
let queue = [];
let pending = false;
let result = null;
let entries = [];
let resultFiles = new Map();

const camera = new CameraCapture(openCamera, byId("camera-dialog"), {
    getCapacity: () => ({
        files: maxFiles - queue.length,
        bytes: maxBatchBytes - queue.reduce((sum, file) => sum + file.size, 0),
        maxFileBytes,
    }),
    onConfirm: addFiles,
    onError: showError,
});

function showError(message = "") {
    uploadError.textContent = message;
    uploadError.hidden = !message;
}

function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < mib) return `${(bytes / 1024).toFixed(1)} KiB`;
    return `${(bytes / mib).toFixed(1)} MiB`;
}

function renderQueue() {
    fileList.hidden = queue.length === 0;
    clearFiles.hidden = queue.length === 0;
    clearFiles.disabled = pending;
    chooseFiles.disabled = pending;
    openCamera.disabled = pending;
    submitButton.disabled = pending || queue.length === 0;
    submitButton.firstChild.textContent = pending ? "正在识别…" : "开始识别 ";

    const files = queue.map((file, index) => {
        const item = document.createElement("li");
        const name = document.createElement("span");
        name.className = "file-name";
        name.textContent = file.name;
        name.title = file.name;
        const size = document.createElement("span");
        size.className = "file-size";
        size.textContent = formatSize(file.size);
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "text-button remove-file";
        remove.setAttribute("aria-label", `移除 ${file.name}`);
        remove.textContent = "×";
        remove.disabled = pending;
        remove.addEventListener("click", () => {
            queue.splice(index, 1);
            showError();
            renderQueue();
            (fileList.children[index]?.lastElementChild ?? chooseFiles).focus();
        });
        item.append(name, size, remove);
        return item;
    });
    fileList.replaceChildren(...files);
}

function addFiles(files) {
    if (pending) return;
    const names = new Set(queue.map((file) => file.name));
    let totalSize = queue.reduce((sum, file) => sum + file.size, 0);
    const rejected = new Set();
    for (const file of files) {
        if (!supported.test(file.name)) {
            rejected.add(`“${file.name}”的格式不受支持。`);
        } else if (names.has(file.name)) {
            rejected.add(`“${file.name}”与队列中的文件重名。`);
        } else if (!file.size || file.size > maxFileBytes) {
            rejected.add(`“${file.name}”为空或超过 25 MiB。`);
        } else if (queue.length >= maxFiles || totalSize + file.size > maxBatchBytes) {
            rejected.add("当前批次已达到文件数量或总大小限制。");
        } else {
            names.add(file.name);
            queue.push(file);
            totalSize += file.size;
        }
    }
    showError([...rejected].slice(0, 3).join(" "));
    renderQueue();
}

function updatePlaceholder(title, message) {
    pagePreview.reset();
    resultFiles.clear();
    byId("placeholder-title").textContent = title;
    byId("placeholder-text").textContent = message;
    resultPlaceholder.hidden = false;
    resultContent.hidden = true;
    downloadJson.hidden = true;
}

function selectedPage() {
    return entries[Number(resultFile.value)]?.[1].pages?.[Number(resultPage.value)];
}

function renderPage() {
    const page = selectedPage();
    if (!page) return;
    byId("page-info").textContent = `${page.width} × ${page.height} 像素 · ${page.lines.length} 行`;
    recognizedText.textContent = page.text || "这一页未识别到文字。";
    recognizedText.scrollTop = 0;
    copyText.disabled = !page.text;
    copyText.textContent = "复制本页";

    const [filename, file] = entries[Number(resultFile.value)];
    pagePreview.show(resultFiles.get(filename), file, page);
}

function renderFile() {
    const file = entries[Number(resultFile.value)][1];
    const error = byId("file-error");
    const failed = file.status === "error";
    error.hidden = !failed;
    error.textContent = failed ? file.message : "";
    byId("page-selector").hidden = failed;
    textResult.hidden = failed;
    if (failed) {
        pagePreview.reset();
        return;
    }

    const unit = file.type === "pdf" ? "页" : "帧";
    byId("page-selector-label").textContent = file.type === "pdf" ? "页码" : "帧号";
    resultPage.replaceChildren(...file.pages.map((page, index) => new Option(`第 ${page.page} ${unit}`, index)));
    resultPage.value = "0";
    renderPage();
}

function renderResult(data, files) {
    result = data;
    entries = Object.entries(data.results);
    resultFiles = files;
    textResult.open = false;
    const succeeded = entries.filter(([, file]) => file.status === "ok").length;
    const failed = entries.length - succeeded;
    byId("batch-status").textContent = `已处理 ${entries.length} 个文件 · ${succeeded} 个成功${failed ? ` · ${failed} 个失败` : ""}`;
    resultFile.replaceChildren(...entries.map(([name, file], index) => (
        new Option(file.status === "error" ? `${name}（失败）` : name, index)
    )));
    const firstSuccess = entries.findIndex(([, file]) => file.status === "ok");
    resultFile.value = String(Math.max(0, firstSuccess));
    downloadJson.hidden = false;
    resultPlaceholder.hidden = true;
    resultContent.hidden = false;
    renderFile();
}

chooseFiles.addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", () => {
    addFiles(fileInput.files);
    fileInput.value = "";
});
clearFiles.addEventListener("click", () => {
    queue = [];
    showError();
    renderQueue();
    chooseFiles.focus();
});

// Count nested drag events so moving over the button keeps the drop target highlighted.
let dragDepth = 0;
dropZone.addEventListener("dragenter", (event) => {
    event.preventDefault();
    dragDepth += 1;
    if (!pending) dropZone.classList.add("dragging");
});
dropZone.addEventListener("dragover", (event) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = pending ? "none" : "copy";
});
dropZone.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) dropZone.classList.remove("dragging");
});
dropZone.addEventListener("drop", (event) => {
    event.preventDefault();
    dragDepth = 0;
    dropZone.classList.remove("dragging");
    addFiles(event.dataTransfer.files);
});

byId("ocr-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (pending || !queue.length) return;
    camera.close();
    const form = new FormData();
    const submittedFiles = new Map(queue.map((file) => [file.name, file]));
    for (const file of queue) form.append("files", file);

    pending = true;
    resultPanel.setAttribute("aria-busy", "true");
    renderQueue();
    showError();
    updatePlaceholder("正在识别", `正在处理 ${queue.length} 个文件，请稍候。`);
    try {
        const response = await fetch("/api/v1/ocr", { method: "POST", body: form });
        const data = await response.json().catch(() => null);
        if (!response.ok) {
            throw new Error(typeof data?.detail === "string" ? data.detail : `识别请求失败（${response.status}）。`);
        }
        if (!data?.results || !Object.keys(data.results).length) {
            throw new Error("服务未返回有效的识别结果。");
        }
        renderResult(data, submittedFiles);
    } catch (error) {
        showError(error instanceof TypeError ? "无法连接 OCR 服务，请检查连接后重试。" : error.message);
        updatePlaceholder("识别未完成", "请检查上传区的提示后重试。");
    } finally {
        pending = false;
        resultPanel.removeAttribute("aria-busy");
        renderQueue();
    }
});

resultFile.addEventListener("change", renderFile);
resultPage.addEventListener("change", renderPage);
copyText.addEventListener("click", async () => {
    const page = selectedPage();
    if (!page?.text) return;
    try {
        await navigator.clipboard.writeText(page.text);
        if (selectedPage() === page) copyText.textContent = "已复制";
    } catch {
        const range = document.createRange();
        range.selectNodeContents(recognizedText);
        window.getSelection().removeAllRanges();
        window.getSelection().addRange(range);
        copyText.textContent = "已选中文本";
    }
});

downloadJson.addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(result, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "ocr-results.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
});
