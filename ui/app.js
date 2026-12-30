/**
 * 工作台入口。选择、拖放、拍照共用一个队列和一套校验规则。
 * 提交期间锁定队列，收到响应后把原始数据和文件快照交给结果区。
 */
import { CameraCapture } from "./camera-capture.js";
import { renderResult, updatePlaceholder } from "./results.js";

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

// 与后端 contracts.py 的批次限制保持一致。扩展名检查只用于提前提示。
const MAX_FILES = 20;
const MIB = 1024 * 1024;
const MAX_FILE_BYTES = 25 * MIB;
const MAX_BATCH_BYTES = 100 * MIB;
const SUPPORTED_EXTENSION = /\.(jpe?g|png|webp|bmp|tiff?|pdf)$/i;
let queue = [];
let pending = false;

const camera = new CameraCapture(openCamera, byId("camera-dialog"), {
    getCapacity: remainingCapacity,
    onConfirm: addFiles,
    onError: showError,
});

function showError(message = "") {
    uploadError.textContent = message;
    uploadError.hidden = !message;
}

/** 相机打开和确认前都需要考虑主队列已占用的空间。 */
function remainingCapacity() {
    const usedBytes = queue.reduce((sum, file) => sum + file.size, 0);
    return { files: MAX_FILES - queue.length, bytes: MAX_BATCH_BYTES - usedBytes, maxFileBytes: MAX_FILE_BYTES };
}

/** 按输入顺序逐个尝试加入队列，保留有效文件，最多展示三条不同的拒绝原因。 */
function addFiles(files) {
    if (pending) return;
    const names = new Set(queue.map((file) => file.name));
    let remainingBytes = remainingCapacity().bytes;
    const rejected = new Set();
    for (const file of files) {
        if (!SUPPORTED_EXTENSION.test(file.name)) {
            rejected.add(`“${file.name}”的格式不受支持。`);
        } else if (names.has(file.name)) {
            rejected.add(`“${file.name}”与队列中的文件重名。`);
        } else if (!file.size || file.size > MAX_FILE_BYTES) {
            rejected.add(`“${file.name}”为空或超过 25 MiB。`);
        } else if (queue.length >= MAX_FILES || file.size > remainingBytes) {
            rejected.add("当前批次已达到文件数量或总大小限制。");
        } else {
            names.add(file.name);
            queue.push(file);
            remainingBytes -= file.size;
        }
    }
    showError([...rejected].slice(0, 3).join(" "));
    renderQueue();
}

function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < MIB) return `${(bytes / 1024).toFixed(1)} KiB`;
    return `${(bytes / MIB).toFixed(1)} MiB`;
}

function renderQueue() {
    fileList.hidden = queue.length === 0;
    clearFiles.hidden = queue.length === 0;
    clearFiles.disabled = pending;
    chooseFiles.disabled = pending;
    openCamera.disabled = pending;
    submitButton.disabled = pending || queue.length === 0;
    submitButton.firstChild.textContent = pending ? "正在识别…" : "开始识别 ";

    fileList.replaceChildren(...queue.map(createQueueItem));
}

function createQueueItem(file, index) {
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
}

async function submitBatch(event) {
    event.preventDefault();
    if (pending || !queue.length) return;
    camera.close();
    const form = new FormData();
    // 文件名在队列中唯一，与返回的 results 键一一对应。
    const submittedFiles = new Map(queue.map((file) => [file.name, file]));
    for (const file of queue) form.append("files", file);

    pending = true;
    resultPanel.setAttribute("aria-busy", "true");
    renderQueue();
    showError();
    updatePlaceholder("正在识别", `正在处理 ${queue.length} 个文件，请稍候。`);
    try {
        const data = await requestOcr(form);
        renderResult(data, submittedFiles);
    } catch (error) {
        showError(error instanceof TypeError ? "无法连接 OCR 服务，请检查连接后重试。" : error.message);
        updatePlaceholder("识别未完成", "请检查上传区的提示后重试。");
    } finally {
        pending = false;
        resultPanel.removeAttribute("aria-busy");
        renderQueue();
    }
}

/** 保留服务返回的错误详情，无法解析响应时使用对应状态码提示。 */
async function requestOcr(form) {
    const response = await fetch("/api/v1/ocr", { method: "POST", body: form });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
        throw new Error(typeof data?.detail === "string" ? data.detail : `识别请求失败（${response.status}）。`);
    }
    if (!data?.results || !Object.keys(data.results).length) {
        throw new Error("服务未返回有效的识别结果。");
    }
    return data;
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

// 在拖放区和子按钮之间移动时也会触发进入和离开，通过计数避免高亮闪烁。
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

byId("ocr-form").addEventListener("submit", submitBatch);
