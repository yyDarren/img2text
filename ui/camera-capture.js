/**
 * 管理相机弹窗、视频流和待确认照片。确认后由主队列再次统一校验文件。
 * 每次打开和关闭都会递增 session，过期的授权或编码回调不能写入新会话。
 */
const JPEG_QUALITY = 0.92;

function cameraError(error) {
    switch (error.name) {
        case "NotFoundError":
        case "OverconstrainedError":
            return "没有检测到可用相机，请连接相机或选择本地文件。";
        case "NotAllowedError":
        case "SecurityError":
            return "无法访问相机，请在浏览器中允许本页面使用相机。";
        case "NotReadableError":
        case "AbortError":
            return "相机无法打开，请确认相机未被其他应用占用后重试。";
        default:
            return "相机打开失败，请重试或选择本地文件。";
    }
}

function stopTracks(stream) {
    stream?.getTracks().forEach((track) => track.stop());
}

/** 按视频原始分辨率取帧，避免把预览窗口的缩放带入识别。 */
function encodePhoto(video) {
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d").drawImage(video, 0, 0);
    return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY));
}

export class CameraCapture {
    /**
     * @param {HTMLButtonElement} trigger 上传区的拍照按钮。
     * @param {HTMLDialogElement} dialog 取景和照片确认弹窗。
     * @param {Object} options 提供队列剩余容量、确认和报错回调。
     */
    constructor(trigger, dialog, { getCapacity, onConfirm, onError }) {
        this.trigger = trigger;
        this.dialog = dialog;
        this.getCapacity = getCapacity;
        this.onConfirm = onConfirm;
        this.onError = onError;
        this.video = dialog.querySelector("#camera-video");
        this.status = dialog.querySelector("#camera-status");
        this.feedback = dialog.querySelector("#camera-feedback");
        this.closeButton = dialog.querySelector("#close-camera");
        this.captureButton = dialog.querySelector("#capture-photo");
        this.confirmButton = dialog.querySelector("#confirm-photos");
        this.photoList = dialog.querySelector("#camera-photo-list");
        this.photoCount = dialog.querySelector("#camera-photo-count");
        this.empty = dialog.querySelector("#camera-empty");
        this.photos = [];
        this.stream = null;
        this.session = 0;
        this.sequence = 0;
        this.requesting = false;
        this.capturing = false;

        trigger.addEventListener("click", () => this.open());
        this.closeButton.addEventListener("click", () => this.close());
        dialog.querySelector("#cancel-camera").addEventListener("click", () => this.close());
        dialog.addEventListener("cancel", (event) => {
            event.preventDefault();
            this.close();
        });
        this.video.addEventListener("loadeddata", () => {
            if (this.stream) this.setStatus();
            this.updateButtons();
        });
        this.captureButton.addEventListener("click", () => this.capture());
        this.confirmButton.addEventListener("click", () => {
            if (this.confirmButton.disabled) return;
            const files = this.photos.map((photo) => photo.file);
            this.close();
            this.onConfirm(files);
        });
        window.addEventListener("pagehide", () => this.close());
    }

    setStatus(message = "") {
        this.status.textContent = message;
        this.status.hidden = !message;
    }

    setFeedback(message = "") {
        this.feedback.textContent = message;
        this.feedback.hidden = !message;
    }

    // 主队列尚未包含弹窗中的照片，需要再减去这些照片占用的容量。
    remainingCapacity() {
        const capacity = this.getCapacity();
        return {
            files: capacity.files - this.photos.length,
            bytes: capacity.bytes - this.photos.reduce((total, photo) => total + photo.file.size, 0),
            maxFileBytes: capacity.maxFileBytes,
        };
    }

    updateButtons() {
        const { files, bytes } = this.remainingCapacity();
        this.captureButton.disabled = !this.stream || this.video.readyState < this.video.HAVE_CURRENT_DATA ||
            !this.video.videoWidth || this.capturing || files < 1 || bytes < 1;
        this.confirmButton.disabled = this.capturing || this.photos.length === 0;
    }

    prepareOpen() {
        if (this.trigger.disabled || this.dialog.open || this.requesting) return false;
        this.onError("");
        const { files, bytes } = this.getCapacity();
        if (files < 1 || bytes < 1) {
            this.onError("本批次已达到文件数量或总大小限制。");
            return false;
        }
        if (!window.isSecureContext) {
            this.onError("浏览器仅允许在 HTTPS 或本机 localhost 页面使用相机，请切换地址或选择本地文件。");
            return false;
        }
        if (!navigator.mediaDevices?.getUserMedia || !this.dialog.showModal) {
            this.onError("当前浏览器不支持相机拍照，请选择本地文件。");
            return false;
        }
        return true;
    }

    async open() {
        if (!this.prepareOpen()) return;

        const session = ++this.session;
        this.requesting = true;
        this.trigger.setAttribute("aria-busy", "true");
        try {
            const stream = await navigator.mediaDevices.getUserMedia({
                audio: false,
                video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1440 } },
            });
            // 等待浏览器授权时，用户可能已提交队列。迟到的流也要主动关闭。
            if (session !== this.session || this.trigger.disabled) {
                stopTracks(stream);
                return;
            }
            const capacity = this.getCapacity();
            if (capacity.files < 1 || capacity.bytes < 1) {
                stopTracks(stream);
                this.onError("本批次已达到文件数量或总大小限制。");
                return;
            }

            this.startPreview(stream);
            await this.video.play();
            if (this.stream === stream) {
                this.setStatus();
                this.updateButtons();
            }
        } catch (error) {
            if (session !== this.session) return;
            if (this.dialog.open && !this.stream) return;
            this.close();
            this.onError(cameraError(error));
        } finally {
            if (session === this.session) {
                this.requesting = false;
                this.trigger.removeAttribute("aria-busy");
            }
        }
    }

    startPreview(stream) {
        this.stream = stream;
        this.setStatus("正在加载相机画面…");
        this.trigger.focus();
        this.dialog.showModal();
        this.video.srcObject = stream;
        // 摄像头断开只停止取景，已经拍下的照片仍可确认。
        for (const track of stream.getVideoTracks()) {
            track.addEventListener("ended", () => {
                if (this.stream !== stream) return;
                this.stopStream();
                this.setStatus("相机已断开。已拍照片仍可确认。");
                this.updateButtons();
            }, { once: true });
        }
    }

    async capture() {
        if (!this.dialog.open || this.captureButton.disabled) return;
        const session = this.session;
        this.capturing = true;
        this.setFeedback();
        this.updateButtons();
        try {
            const blob = await encodePhoto(this.video);
            if (session !== this.session || !this.dialog.open) return;
            if (!blob?.size) throw new Error("Empty photo");

            this.addPhoto(blob);
        } catch {
            if (session === this.session) this.setFeedback("未能保存这张照片，请重新拍照。");
        } finally {
            if (session === this.session) {
                this.capturing = false;
                this.updateButtons();
            }
        }
    }

    /** 编码后才能按实际字节数判断单张和整批大小是否超限。 */
    addPhoto(blob) {
        const capacity = this.remainingCapacity();
        if (blob.size > capacity.maxFileBytes) {
            this.setFeedback("这张照片超过单个文件 25 MiB 的限制。");
            return;
        }
        if (blob.size > capacity.bytes) {
            this.setFeedback("这张照片会使本批次超过 100 MiB，请移除部分照片后重试。");
            return;
        }

        const extension = blob.type === "image/jpeg" ? "jpg" : "png";
        const file = new File([blob], `拍照-${Date.now()}-${++this.sequence}.${extension}`, { type: blob.type });
        this.photos.push({ file, url: URL.createObjectURL(file) });
        this.renderPhotos();
        const { files, bytes } = this.remainingCapacity();
        if (files < 1 || bytes < 1) this.setFeedback("本批次已达到文件数量或总大小限制。");
    }

    renderPhotos() {
        this.photoCount.textContent = String(this.photos.length);
        this.empty.hidden = this.photos.length > 0;
        this.photoList.replaceChildren(...this.photos.map((photo, index) => {
            const item = document.createElement("li");
            const image = document.createElement("img");
            image.src = photo.url;
            image.alt = `第 ${index + 1} 张照片`;
            const remove = document.createElement("button");
            remove.type = "button";
            remove.className = "camera-remove";
            remove.setAttribute("aria-label", `移除第 ${index + 1} 张照片`);
            remove.textContent = "×";
            remove.addEventListener("click", () => this.removePhoto(index));
            item.append(image, remove);
            return item;
        }));
    }

    removePhoto(index) {
        URL.revokeObjectURL(this.photos[index].url);
        this.photos.splice(index, 1);
        this.setFeedback();
        this.renderPhotos();
        this.updateButtons();
        const next = this.photoList.children[index]?.lastElementChild
            ?? this.photoList.lastElementChild?.lastElementChild;
        const fallback = this.captureButton.disabled ? this.closeButton : this.captureButton;
        (next ?? fallback).focus();
    }

    stopStream() {
        const stream = this.stream;
        this.stream = null;
        stopTracks(stream);
        if (this.video.srcObject) {
            this.video.pause();
            this.video.srcObject = null;
        }
    }

    /** 取消、确认、页面离开和提交均走此路径，统一释放媒体轨道和缩略图 URL。 */
    close() {
        this.session += 1;
        this.requesting = false;
        this.capturing = false;
        this.trigger.removeAttribute("aria-busy");
        this.stopStream();
        if (this.dialog.open) this.dialog.close();
        for (const photo of this.photos) URL.revokeObjectURL(photo.url);
        this.photos = [];
        this.setFeedback();
        this.renderPhotos();
        this.updateButtons();
    }
}
