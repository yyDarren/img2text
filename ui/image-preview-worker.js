const maxPixels = 24_000_000;
const maxFrames = 50;

function canvasFor(width, height) {
    if (!(width > 0 && height > 0 && width * height <= maxPixels)) {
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
    const headerLength = bytes[0] === 0x45 && bytes[1] === 0x78 ? 6 : 0;
    try {
        return loadTiffDecoder().decode(bytes.slice(headerLength).buffer)[0]?.t274?.[0] || 1;
    } catch {
        return 1;
    }
}

function orientedBitmap(canvas, orientation) {
    const { width, height } = canvas;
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
        const restore = frame.dispose === "previous" && index !== frameIndex
            ? context.getImageData(left, top, frameWidth, frameHeight)
            : null;
        const bitmap = await createImageBitmap(frame.image, { imageOrientation: "none" });
        if (frame.replace) context.clearRect(left, top, frameWidth, frameHeight);
        context.drawImage(bitmap, left, top);
        bitmap.close();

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
    // The browser decodes each ANMF payload as a standalone WebP image.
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
            frames.push({
                left: littleEndian24(bytes, data) * 2,
                top: littleEndian24(bytes, data + 3) * 2,
                width: littleEndian24(bytes, data + 6) + 1,
                height: littleEndian24(bytes, data + 9) + 1,
                image: webpFrameImage(bytes.subarray(data + 16, end), bytes.subarray(data + 6, data + 9),
                    bytes.subarray(data + 9, data + 12)),
                replace: Boolean(bytes[data + 15] & 2),
                dispose: bytes[data + 15] & 1 ? "background" : null,
            });
        }
        offset = end + (length % 2);
    }
    return composeFrame({ width, height, frames, orientation }, frameIndex);
}

self.addEventListener("message", async ({ data: { file, frame } }) => {
    try {
        if (!Number.isInteger(frame) || frame < 0 || frame >= maxFrames) throw new Error("Invalid image frame");
        const buffer = await file.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        let bitmap;
        if (chunkName(bytes, 8) === "WEBP") {
            bitmap = await decodeWebp(buffer, frame);
        } else if (bytes[0] === 0x89 && chunkName(bytes, 1).startsWith("PNG")) {
            bitmap = await decodeApng(buffer, frame);
        } else if ((bytes[0] === 0x49 && bytes[1] === 0x49) || (bytes[0] === 0x4d && bytes[1] === 0x4d)) {
            bitmap = decodeTiff(buffer, frame);
        } else {
            throw new Error("Unsupported image frame format");
        }
        self.postMessage({ bitmap }, [bitmap]);
    } catch (error) {
        self.postMessage({ error: error.message });
    }
});
