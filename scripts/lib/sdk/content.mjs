import fs from "node:fs";
import path from "node:path";

import { DshRuntimeError } from "../dsh.mjs";

export const SUPPORTED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif"
]);

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const EXT_TO_MIME = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"]
]);

function inferMimeFromPath(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return EXT_TO_MIME.get(ext) || null;
}

function encodeImageItem(item, cwd) {
  if (typeof item === "string") {
    const resolved = path.isAbsolute(item) ? item : path.resolve(cwd, item);
    if (!fs.existsSync(resolved)) {
      throw new DshRuntimeError(`ERR_IMAGE_NOT_FOUND: Image file not found at ${resolved}`);
    }
    const mimeType = inferMimeFromPath(resolved);
    if (!mimeType || !SUPPORTED_IMAGE_MIMES.has(mimeType)) {
      throw new DshRuntimeError(`ERR_UNSUPPORTED_IMAGE_MIME: Unsupported image format for ${resolved}`);
    }
    const stat = fs.statSync(resolved);
    if (stat.size > MAX_IMAGE_BYTES) {
      throw new DshRuntimeError(
        `ERR_IMAGE_TOO_LARGE: Image ${resolved} exceeds ${MAX_IMAGE_BYTES} bytes (${stat.size} bytes)`
      );
    }
    const buffer = fs.readFileSync(resolved);
    return {
      type: "image",
      data: buffer.toString("base64"),
      mimeType,
      name: path.basename(resolved)
    };
  }

  if (item && typeof item === "object") {
    if (typeof item.path === "string" && item.path.trim()) {
      const encoded = encodeImageItem(item.path.trim(), cwd);
      return {
        ...encoded,
        ...(item.mimeType && SUPPORTED_IMAGE_MIMES.has(item.mimeType) ? { mimeType: item.mimeType } : {}),
        ...(item.name ? { name: String(item.name) } : {})
      };
    }

    const mimeType = String(item.mimeType || "").trim().toLowerCase();
    if (!SUPPORTED_IMAGE_MIMES.has(mimeType)) {
      throw new DshRuntimeError(`ERR_UNSUPPORTED_IMAGE_MIME: Unsupported image mimeType "${mimeType}"`);
    }
    const data = String(item.data || "").trim();
    if (!data) {
      throw new DshRuntimeError("ERR_IMAGE_EMPTY: Image base64 data is required.");
    }
    const estimatedBytes = Buffer.byteLength(data, "base64");
    if (estimatedBytes > MAX_IMAGE_BYTES) {
      throw new DshRuntimeError(`ERR_IMAGE_TOO_LARGE: Inline image exceeds ${MAX_IMAGE_BYTES} bytes`);
    }
    return {
      type: "image",
      data,
      mimeType,
      ...(item.name ? { name: String(item.name) } : {})
    };
  }

  throw new DshRuntimeError("ERR_UNSUPPORTED_IMAGE_MIME: Invalid image input.");
}

export function buildPromptContentBlocks(input = {}, cwd = process.cwd()) {
  const blocks = [];
  const text = typeof input.text === "string" ? input.text : "";
  if (text.length > 0) {
    blocks.push({ type: "text", text });
  }
  const images = Array.isArray(input.images) ? input.images : [];
  for (const image of images) {
    blocks.push(encodeImageItem(image, cwd));
  }
  return blocks;
}
