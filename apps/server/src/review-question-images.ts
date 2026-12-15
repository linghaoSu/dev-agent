import { createHash } from "node:crypto";

export interface ReviewQuestionImage {
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  data: string;
  sha256: string;
}

const maxImageBytes = 1024 * 1024;
export const maxQuestionImages = 4;

function detectedType(bytes: Buffer): ReviewQuestionImage["mimeType"] | undefined {
  if (bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "image/png";
  if (bytes.subarray(0, 3).toString("hex") === "ffd8ff") return "image/jpeg";
  if (bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
      bytes.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
}

/** Check both HTTP input and private stored data before model delivery.
 * Only the bytes determine the digest. Never echo rejected input in an error. */
export function parseReviewQuestionImages(value: unknown): ReviewQuestionImage[] | undefined {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > maxQuestionImages) return;
  const images: ReviewQuestionImage[] = [];
  let total = 0;
  for (const item of value) {
    if (!item || typeof item !== "object" || typeof item.data !== "string" ||
        item.data.length > 4 * Math.ceil(maxImageBytes / 3)) return;
    const bytes = Buffer.from(item.data, "base64");
    total += bytes.length;
    if (bytes.length > maxImageBytes || total > 2 * maxImageBytes || bytes.toString("base64") !== item.data) return;
    const mimeType = detectedType(bytes);
    if (!mimeType || mimeType !== item.mimeType) return;
    images.push({ mimeType, data: item.data, sha256: createHash("sha256").update(bytes).digest("hex") });
  }
  return images;
}
