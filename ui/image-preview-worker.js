/**
 * 为预览解码指定帧。TIFF 直接读目标页，APNG 和 WebP 要按顺序合成到目标帧。
 * 每个 Worker 只服务一次请求，帧索引从 0 开始，解码后将位图所有权移交主线程。
 */
const MAX_PIXELS = 24_000_000;
const MAX_FRAMES = 50;

function canvasFor(width, height) {
    if (!(width > 0 && height > 0 && width * height <= MAX_PIXELS)) {
        throw new Error("Image preview dimensions are out of range");
    }
    return new OffscreenCanvas(width, height);
}

function loadTiffDecoder() {
    if (!self.UTIF) importScripts("./vendor/image-frames/pako-inflate.min.js", "./vendor/image-frames/utif.js");
    return self.UTIF;
}

function exifOrientation(bytes) {
    if (!bytes?.length) return 1;
    // 部分格式带有 6 字节的 Exif 头，UTIF 从后面的 TIFF 目录开始读取方向。
    const headerLength = bytes[0] === 0x45 && bytes[1] === 0x78 ? 6 : 0;
    try {
        return loadTiffDecoder().decode(bytes.slice(headerLength).buffer)[0]?.t274?.[0] || 1;
    } catch {
        return 1;
    }
}

function orientedBitmap(canvas, orientation) {
    const { width, height } = canvas;
    // 对齐后端 ImageOps.exif_transpose。方向 5 到 8 需要交换画布宽高。
    const transforms = {
        2: [-1, 0, 0, 1, width, 0],
        3: [-1, 0, 0, -1, width, height],
        4: [1, 0, 0, -1, 0, height],
        5: [0, 1, 1, 0, 0, 0],
        6: [0, 1, -1, 0, height, 0],
        7: [0, -1, -1, 0, height, width],
        8: [0, -1, 1, 0, 0, width],
    };
    if (!transforms[orientation]) return canvas.transferToImageBitmap();

    const rotated = orientation >= 5 ? canvasFor(height, width) : canvasFor(width, height);
    const context = rotated.getContext("2d");
    context.setTransform(...transforms[orientation]);
    context.drawImage(canvas, 0, 0);
    return rotated.transferToImageBitmap();
}

function decodeTiff(buffer, frameIndex) {
    const tiff = loadTiffDecoder();
    const frames = tiff.decode(buffer);
    const frame = frames[frameIndex];
    if (!frame) throw new Error("TIFF frame is missing");

    const canvas = canvasFor(frame.t256[0], frame.t257[0]);
    tiff.decodeImage(buffer, frame, frames);
    const rgba = tiff.toRGBA8(frame);
    const pixels = new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength);
    canvas.getContext("2d").putImageData(new ImageData(pixels, canvas.width, canvas.height), 0, 0);
    return orientedBitmap(canvas, frame.t274?.[0]);
}

/** 动画帧可能只包含变化区域，必须保留之前各帧处置后的画布内容。 */
async function composeFrame({ width, height, frames, orientation }, frameIndex) {
    const canvas = canvasFor(width, height);
    const context = canvas.getContext("2d");
    if (!frames[frameIndex]) throw new Error("Animated image frame is missing");

    for (let index = 0; index <= frameIndex; index += 1) {
        const frame = frames[index];
        const { left, top, width: frameWidth, height: frameHeight } = frame;
        if (!(frameWidth > 0 && frameHeight > 0 && left >= 0 && top >= 0 &&
            left + frameWidth <= width && top + frameHeight <= height)) {
            throw new Error("Animated image frame is outside the canvas");
        }
        // previous 要在绘制前保存被覆盖的区域，background 则在绘制后清空该区域。
        const restore = frame.dispose === "previous" && index !== frameIndex
            ? context.getImageData(left, top, frameWidth, frameHeight)
            : null;
        const bitmap = await createImageBitmap(frame.image, { imageOrientation: "none" });
        if (frame.replace) context.clearRect(left, top, frameWidth, frameHeight);
        context.drawImage(bitmap, left, top);
        bitmap.close();

        // 目标帧展示绘制完成时的画面，不执行仅为下一帧准备的清理动作。
        if (index === frameIndex) break;
        if (restore) context.putImageData(restore, left, top);
        if (frame.dispose === "background") context.clearRect(left, top, frameWidth, frameHeight);
    }
    return orientedBitmap(canvas, orientation);
}

const chunkName = (bytes, offset) => String.fromCharCode(...bytes.subarray(offset, offset + 4));

function decodeApng(buffer, frameIndex) {
    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);
    const stillImage = [bytes.subarray(0, 8)];
    // IDAT 早于首个 fcTL 时，独立封面占第 0 帧，动画库返回的帧序列不含封面。
    let defaultImage = false;
    let hasFrameControl = false;
    let orientation = 1;
    for (let offset = 8; offset + 12 <= bytes.length;) {
        const length = view.getUint32(offset);
        const end = offset + length + 12;
        if (end > bytes.length) throw new Error("Invalid PNG chunk length");
        const type = chunkName(bytes, offset + 4);
        if (type === "fcTL") hasFrameControl = true;
        if (type === "IDAT" && !hasFrameControl) defaultImage = true;
        if (type === "eXIf") orientation = exifOrientation(bytes.subarray(offset + 8, end - 4));
        if (frameIndex === 0 && !["acTL", "fcTL", "fdAT"].includes(type)) stillImage.push(bytes.subarray(offset, end));
        offset = end;
    }
    if (defaultImage && frameIndex === 0) {
        return createImageBitmap(new Blob(stillImage, { type: "image/png" }), { imageOrientation: "from-image" });
    }

    importScripts("./vendor/image-frames/apng.js");
    const png = self["apng-js"].default(buffer);
    if (png instanceof Error) throw png;
    const frames = png.frames.map((frame) => ({
        left: frame.left,
        top: frame.top,
        width: frame.width,
        height: frame.height,
        image: frame.imageData,
        replace: frame.blendOp === 0,
        dispose: [null, "background", "previous"][frame.disposeOp],
    }));
    return composeFrame({ width: png.width, height: png.height, frames, orientation }, frameIndex - Number(defaultImage));
}

function littleEndian24(bytes, offset) {
    return bytes[offset] + bytes[offset + 1] * 256 + bytes[offset + 2] * 65536;
}

function webpFrameImage(bytes, widthMinusOne, heightMinusOne) {
    // 为 ANMF 载荷补齐独立 WebP 头，交由浏览器解码。透明通道还需要 VP8X 头。
    const hasAlphaChunk = chunkName(bytes, 0) === "ALPH";
    const header = new Uint8Array(hasAlphaChunk ? 30 : 12);
    header.set(new TextEncoder().encode("RIFF"), 0);
    new DataView(header.buffer).setUint32(4, header.length + bytes.length - 8, true);
    header.set(new TextEncoder().encode("WEBP"), 8);
    if (hasAlphaChunk) {
        header.set(new TextEncoder().encode("VP8X"), 12);
        header[16] = 10;
        header[20] = 0x10;
        header.set(widthMinusOne, 24);
        header.set(heightMinusOne, 27);
    }
    return new Blob([header, bytes], { type: "image/webp" });
}

/** ANMF 偏移以两个像素为单位，宽高存储的是实际尺寸减一。 */
function readWebpFrame(bytes, data, end) {
    return {
        left: littleEndian24(bytes, data) * 2,
        top: littleEndian24(bytes, data + 3) * 2,
        width: littleEndian24(bytes, data + 6) + 1,
        height: littleEndian24(bytes, data + 9) + 1,
        image: webpFrameImage(
            bytes.subarray(data + 16, end),
            bytes.subarray(data + 6, data + 9),
            bytes.subarray(data + 9, data + 12),
        ),
        replace: Boolean(bytes[data + 15] & 2),
        dispose: bytes[data + 15] & 1 ? "background" : null,
    };
}

function decodeWebp(buffer, frameIndex) {
    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);
    const frames = [];
    let width;
    let height;
    let orientation = 1;
    for (let offset = 12; offset + 8 <= bytes.length;) {
        const length = view.getUint32(offset + 4, true);
        const data = offset + 8;
        const end = data + length;
        if (end > bytes.length) throw new Error("Invalid WebP chunk length");
        const type = chunkName(bytes, offset);
        if (type === "VP8X") {
            width = littleEndian24(bytes, data + 4) + 1;
            height = littleEndian24(bytes, data + 7) + 1;
        } else if (type === "EXIF") {
            orientation = exifOrientation(bytes.subarray(data, end));
        } else if (type === "ANMF" && frames.length <= frameIndex) {
            if (length < 24) throw new Error("Invalid WebP animation frame");
            frames.push(readWebpFrame(bytes, data, end));
        }
        // RIFF 数据块补齐至偶数字节，块长度本身不含补齐字节。
        offset = end + (length % 2);
    }
    return composeFrame({ width, height, frames, orientation }, frameIndex);
}

function decodeFrame(buffer, frame) {
    const bytes = new Uint8Array(buffer);
    if (chunkName(bytes, 8) === "WEBP") return decodeWebp(buffer, frame);
    if (bytes[0] === 0x89 && chunkName(bytes, 1).startsWith("PNG")) return decodeApng(buffer, frame);

    const littleEndian = bytes[0] === 0x49 && bytes[1] === 0x49;
    const bigEndian = bytes[0] === 0x4d && bytes[1] === 0x4d;
    if (littleEndian || bigEndian) return decodeTiff(buffer, frame);
    throw new Error("Unsupported image frame format");
}

self.addEventListener("message", async ({ data: { file, frame } }) => {
    try {
        if (!Number.isInteger(frame) || frame < 0 || frame >= MAX_FRAMES) throw new Error("Invalid image frame");
        const bitmap = await decodeFrame(await file.arrayBuffer(), frame);
        self.postMessage({ bitmap }, [bitmap]);
    } catch (error) {
        self.postMessage({ error: error.message });
    }
});
