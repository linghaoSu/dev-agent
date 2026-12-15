import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { parseReviewQuestionImages, readReviewQuestionImages, sealReviewQuestionImages } from "../apps/server/src/review-question-images.ts";

const image = (mimeType: string, header: string, size = 32) => {
  const bytes = Buffer.alloc(size);
  bytes.write(header, "hex");
  return { mimeType, data: bytes.toString("base64") };
};
const png = image("image/png", "89504e470d0a1a0a");
const jpeg = image("image/jpeg", "ffd8ff");
const webp = image("image/webp", "524946460000000057454250");

it("checks private image signatures and derives the digest from bytes in original order", () => {
  expect(parseReviewQuestionImages(null)).toEqual([]);
  const items = [png, jpeg, webp, jpeg];
  expect(parseReviewQuestionImages(items.map(item => ({ ...item, sha256: "client" })))).toEqual(items.map(item => ({
    ...item, sha256: createHash("sha256").update(Buffer.from(item.data, "base64")).digest("hex"),
  })));
  for (const invalid of [png, [null], [webp, { ...png, mimeType: "image/jpeg" }],
    [{ ...png, data: png.data + " " }], [image("image/svg+xml", "3c737667")], [png, png, jpeg, jpeg, webp]]) {
    expect(parseReviewQuestionImages(invalid)).toBeUndefined();
  }
});

it("caps decoded bytes per image and per private question", () => {
  const full = image("image/jpeg", "ffd8ff", 1024 * 1024);
  expect(parseReviewQuestionImages([full, full])).toHaveLength(2);
  expect(parseReviewQuestionImages([full, full, png])).toBeUndefined();
  expect(parseReviewQuestionImages([image("image/jpeg", "ffd8ff", 1024 * 1024 + 1)])).toBeUndefined();
});

it("binds encrypted image data to the owner, question and view", () => {
  const key = Buffer.alloc(32, 3);
  const scope = { questionId: "q", viewId: "v", gitlabUserId: 3 };
  const images = parseReviewQuestionImages([png])!;
  const stored = sealReviewQuestionImages(images, key, scope);
  expect(stored).not.toContain(png.data);
  expect(readReviewQuestionImages(stored, key, scope)).toEqual(images);
  expect(readReviewQuestionImages(null, undefined, scope)).toEqual([]);
  expect(readReviewQuestionImages(images, key, scope)).toBeUndefined();
  expect(readReviewQuestionImages(stored, undefined, scope)).toBeUndefined();
  for (const wrong of [{ questionId: "other" }, { viewId: "other" }, { gitlabUserId: 4 }]) {
    expect(readReviewQuestionImages(stored, key, { ...scope, ...wrong })).toBeUndefined();
  }
});
