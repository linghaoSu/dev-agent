import { crc32, inflateSync } from "node:zlib";

export const browserPngLimit = 1_048_576;

// Only Chromium's 8-bit, non-interlaced RGB/RGBA screenshots. Reject ancillary
// text, profiles, animation, trailing streams and unbounded decompression.
export function validBrowserScreenshot(png) {
  if (png.length > browserPngLimit || png.toString("hex", 0, 8) !== "89504e470d0a1a0a") return false;
  const data = [];
  let stride = 0;
  let height = 0;
  let srgb = false;
  for (let pos = 8; pos + 12 <= png.length;) {
    const size = png.readUInt32BE(pos);
    const end = pos + 8 + size;
    if (end + 4 > png.length || crc32(png.subarray(pos + 4, end)) !== png.readUInt32BE(end)) return false;
    const name = png.toString("latin1", pos + 4, pos + 8);
    const bytes = png.subarray(pos + 8, end);
    if (pos === 8) {
      if (name !== "IHDR" || size !== 13 || bytes[8] !== 8 || ![2, 6].includes(bytes[9]) || bytes.readUIntBE(10, 3) !== 0) return false;
      const width = bytes.readUInt32BE(0);
      height = bytes.readUInt32BE(4);
      if (!width || !height || width > 4096 || height > 4096 || width * height > 4_194_304) return false;
      stride = width * (bytes[9] === 2 ? 3 : 4) + 1;
    } else if (name === "sRGB" && !srgb && !data.length && size === 1 && bytes[0] <= 3) {
      srgb = true;
    } else if (name === "IDAT" && data.length < 512) {
      data.push(bytes);
    } else if (name === "IEND" && !size && end + 4 === png.length && data.length) {
      const compressed = Buffer.concat(data);
      const expected = stride * height;
      try {
        const { buffer, engine } = inflateSync(compressed, { info: true, maxOutputLength: expected });
        if (buffer.length !== expected || engine.bytesWritten !== compressed.length) return false;
        for (let i = 0; i < expected; i += stride) if (buffer[i] > 4) return false;
        return true;
      } catch {
        return false;
      }
    } else {
      return false;
    }
    pos = end + 4;
  }
  return false;
}
