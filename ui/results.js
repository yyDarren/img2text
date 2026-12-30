/**
 * 结果区从整批响应逐级定位文件和页面，负责文字展示、复制和下载。
 * PagePreview 使用提交时保留的本地文件渲染底图，无需向服务端再次请求文件。
 */
import { PagePreview } from "./page-preview.js";

const byId = (id) => document.getElementById(id);
const resultContent = byId("result-content");
const resultPlaceholder = byId("result-placeholder");
const downloadJson = byId("download-json");
const resultFile = byId("result-file");
const resultPage = byId("result-page");
const textResult = byId("text-result");
const recognizedText = byId("recognized-text");
const copyText = byId("copy-text");
const pagePreview = new PagePreview(byId("page-preview"));

// 导出保留原始响应，文件选择器按结果顺序索引，预览则用文件名关联原件。
let result = null;
let entries = [];
let resultFiles = new Map();

/** 进入等待或失败状态时，取消旧预览并解除对上批本地文件的引用。 */
export function updatePlaceholder(title, message) {
    pagePreview.reset();
    resultFiles.clear();
    byId("placeholder-title").textContent = title;
    byId("placeholder-text").textContent = message;
    resultPlaceholder.hidden = false;
    resultContent.hidden = true;
    downloadJson.hidden = true;
}

/**
 * @param {{results: Object}} data 服务返回的整批结果。
 * @param {Map<string, File>} files 本次提交的文件快照，不受后续队列编辑影响。
 */
export function renderResult(data, files) {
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
    // 混合批次优先显示首个成功文件，全部失败时保留第一条错误供查看。
    const firstSuccess = entries.findIndex(([, file]) => file.status === "ok");
    resultFile.value = String(Math.max(0, firstSuccess));
    downloadJson.hidden = false;
    resultPlaceholder.hidden = true;
    resultContent.hidden = false;
    renderFile();
}

function renderFile() {
    const [, file] = selectedEntry();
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

// 下拉框保存从 0 开始的数组下标。page.page 是服务返回的页码或帧号，从 1 开始。
function selectedEntry() {
    return entries[Number(resultFile.value)];
}

function selectedPage() {
    return selectedEntry()?.[1].pages?.[Number(resultPage.value)];
}

function renderPage() {
    const page = selectedPage();
    if (!page) return;
    byId("page-info").textContent = `${page.width} × ${page.height} 像素 · ${page.lines.length} 行`;
    recognizedText.textContent = page.text || "这一页未识别到文字。";
    recognizedText.scrollTop = 0;
    copyText.disabled = !page.text;
    copyText.textContent = "复制本页";

    const [filename, file] = selectedEntry();
    pagePreview.show(resultFiles.get(filename), file, page);
}

async function copyCurrentPage() {
    const page = selectedPage();
    if (!page?.text) return;
    try {
        await navigator.clipboard.writeText(page.text);
        // 写剪贴板期间用户可能已翻页，旧操作不能覆盖新页面的按钮文案。
        if (selectedPage() === page) copyText.textContent = "已复制";
    } catch {
        // 浏览器拒绝写剪贴板时保留文本选区，方便手动复制。
        const range = document.createRange();
        range.selectNodeContents(recognizedText);
        window.getSelection().removeAllRanges();
        window.getSelection().addRange(range);
        copyText.textContent = "已选中文本";
    }
}

function downloadResults() {
    const blob = new Blob([JSON.stringify(result, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "ocr-results.json";
    link.click();
    // 让浏览器先接管下载请求，再释放临时 URL。
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

resultFile.addEventListener("change", renderFile);
resultPage.addEventListener("change", renderPage);
copyText.addEventListener("click", copyCurrentPage);
downloadJson.addEventListener("click", downloadResults);
