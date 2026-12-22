import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { basename, extname, join, relative } from "node:path";

import { PDFiumLibrary } from "@hyzyla/pdfium";
import { XMLParser } from "fast-xml-parser";
import jpeg from "jpeg-js";
import JSZip from "jszip";
import mammoth from "mammoth";
import { PNG } from "pngjs";

import type { BusinessWikiConfig } from "./contracts.js";
import { atomicWrite, sha256 } from "./util.js";

declare const BUSINESS_WIKI_OSS_PDFIUM_WASM_BASE64: string;

function pdfiumWasm(): ArrayBuffer {
  const encoded = typeof BUSINESS_WIKI_OSS_PDFIUM_WASM_BASE64 === "string" ? BUSINESS_WIKI_OSS_PDFIUM_WASM_BASE64 : "";
  const bytes = encoded
    ? Buffer.from(encoded, "base64")
    : readFileSync(createRequire(import.meta.url).resolve("@hyzyla/pdfium/pdfium.wasm"));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export const TEXT_SUFFIXES = new Set([
  ".md", ".txt", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".csv", ".tsv", ".log",
  ".py", ".js", ".jsx", ".ts", ".tsx", ".java", ".go", ".rs", ".sh", ".sql", ".css", ".scss", ".html", ".htm",
]);
export const DOCUMENT_SUFFIXES = new Set([".pdf", ".docx", ".pptx", ".xlsx"]);
export const IMAGE_SUFFIXES = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tiff", ".svg"]);
export const SUPPORTED_SUFFIXES = new Set([...TEXT_SUFFIXES, ...DOCUMENT_SUFFIXES, ...IMAGE_SUFFIXES]);

/** Name for format detection on verified, already stored evidence only.
 * Never infer a type from untrusted metadata or widen directory discovery.
 */
export function storedMediaName(path: string): string {
  const name = basename(path);
  return SUPPORTED_SUFFIXES.has(name.toLowerCase()) ? "source" + name : name;
}

export interface VisualAsset {
  asset_id: string;
  stored_path: string;
  locator: string;
  media_type: "image/png" | "image/jpeg" | "image/webp" | "image/svg+xml" | "image/gif" | "image/tiff" | "image/bmp";
  width: number;
  height: number;
  sha256: string;
  region?: { x: number; y: number; width: number; height: number };
  parent_asset_id?: string;
}

export interface MediaExtraction {
  text: string;
  metadata: Record<string, unknown> & { visual_assets?: VisualAsset[] };
}

export const MAX_EXTRACTED_CHARS = 16_000_000;

function boundedText(text: string): { text: string; metadata: Record<string, unknown> } {
  return { text: text.slice(0, MAX_EXTRACTED_CHARS), metadata: {
    text_total_chars: text.length, text_truncated: text.length > MAX_EXTRACTED_CHARS,
  } };
}

function decodeText(data: Uint8Array): string {
  for (const encoding of ["utf-8", "gb18030", "latin1"] as const) {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(data);
    } catch {
      // Try the next encoding.
    }
  }
  return new TextDecoder("utf-8").decode(data);
}

function stripHtml(value: string): string {
  return value
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function collectText(value: unknown, output: string[]): void {
  if (typeof value === "string" || typeof value === "number") {
    const text = String(value).trim();
    if (text) output.push(text);
  } else if (Array.isArray(value)) for (const item of value) collectText(item, output);
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (!key.startsWith("@_")) collectText(item, output);
    }
  }
}

function naturalName(left: string, right: string): number {
  return left.localeCompare(right, undefined, { numeric: true });
}

function mediaType(filename: string): VisualAsset["media_type"] {
  const suffix = extname(filename).toLocaleLowerCase();
  if (suffix === ".jpg" || suffix === ".jpeg") return "image/jpeg";
  if (suffix === ".webp") return "image/webp";
  if (suffix === ".svg") return "image/svg+xml";
  if (suffix === ".gif") return "image/gif";
  if (suffix === ".tif" || suffix === ".tiff") return "image/tiff";
  if (suffix === ".bmp") return "image/bmp";
  return "image/png";
}

async function persistVisual(
  config: BusinessWikiConfig,
  rawDirectory: string,
  name: string,
  bytes: Uint8Array,
  locator: string,
  options: { region?: VisualAsset["region"]; parent?: string } = {},
): Promise<VisualAsset | null> {
  const dimensions = imageDimensions(bytes, name);
  const safeName = name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "asset.png";
  const path = join(rawDirectory, "visual", safeName);
  atomicWrite(path, bytes, 0o400);
  const digest = sha256(bytes);
  return {
    asset_id: `asset-${sha256(`${digest}\u0000${locator}`).slice(0, 24)}`,
    stored_path: relative(config._brain_home, path),
    locator,
    media_type: mediaType(name),
    width: dimensions.width,
    height: dimensions.height,
    sha256: digest,
    ...(options.region ? { region: options.region } : {}),
    ...(options.parent ? { parent_asset_id: options.parent } : {}),
  };
}

interface RasterImage {
  width: number;
  height: number;
  data: Uint8Array;
}

function encodePng(image: RasterImage): Buffer {
  const png = new PNG({ width: image.width, height: image.height });
  png.data = Buffer.from(image.data);
  return PNG.sync.write(png);
}

function decodeRaster(bytes: Uint8Array, filename = "image.png"): RasterImage | null {
  const suffix = extname(filename).toLocaleLowerCase();
  try {
    if (suffix === ".png" || (bytes[0] === 0x89 && bytes[1] === 0x50)) {
      const image = PNG.sync.read(Buffer.from(bytes));
      return { width: image.width, height: image.height, data: image.data };
    }
    if (suffix === ".jpg" || suffix === ".jpeg" || (bytes[0] === 0xff && bytes[1] === 0xd8)) {
      const image = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true });
      return { width: image.width, height: image.height, data: image.data };
    }
  } catch {
    return null;
  }
  return null;
}

function imageDimensions(bytes: Uint8Array, filename: string): { width: number; height: number } {
  const raster = decodeRaster(bytes, filename);
  if (raster) return { width: raster.width, height: raster.height };
  const suffix = extname(filename).toLocaleLowerCase();
  if (suffix === ".gif" && bytes.length >= 10) {
    return { width: (bytes[6] ?? 0) | ((bytes[7] ?? 0) << 8), height: (bytes[8] ?? 0) | ((bytes[9] ?? 0) << 8) };
  }
  if (suffix === ".svg") {
    const text = new TextDecoder().decode(bytes.slice(0, 16_384));
    const width = Number(/\bwidth=["']([\d.]+)/i.exec(text)?.[1] ?? 0);
    const height = Number(/\bheight=["']([\d.]+)/i.exec(text)?.[1] ?? 0);
    const viewBox = /\bviewBox=["'][^"']*?([\d.]+)[ ,]+([\d.]+)["']/i.exec(text);
    return { width: width || Number(viewBox?.[1] ?? 0), height: height || Number(viewBox?.[2] ?? 0) };
  }
  return { width: 0, height: 0 };
}

async function regionAssets(
  config: BusinessWikiConfig,
  rawDirectory: string,
  parent: VisualAsset,
  bytes: Uint8Array,
  maximumAssets: number,
): Promise<VisualAsset[]> {
  if (parent.width < 700 || parent.height < 500 || maximumAssets <= 0) return [];
  const image = decodeRaster(bytes, parent.stored_path);
  if (!image) return [];
  const definitions = [
    ["top-left", 0, 0, 0.5, 0.5],
    ["top-right", 0.5, 0, 0.5, 0.5],
    ["bottom-left", 0, 0.5, 0.5, 0.5],
    ["bottom-right", 0.5, 0.5, 0.5, 0.5],
  ] as const;
  const results: VisualAsset[] = [];
  for (const [name, x, y, width, height] of definitions.slice(0, maximumAssets)) {
    const sourceX = Math.floor(parent.width * x);
    const sourceY = Math.floor(parent.height * y);
    const sourceWidth = Math.max(1, Math.floor(parent.width * width));
    const sourceHeight = Math.max(1, Math.floor(parent.height * height));
    const cropped = Buffer.alloc(sourceWidth * sourceHeight * 4);
    for (let row = 0; row < sourceHeight; row += 1) {
      const sourceStart = ((sourceY + row) * image.width + sourceX) * 4;
      const sourceEnd = sourceStart + sourceWidth * 4;
      cropped.set(image.data.subarray(sourceStart, sourceEnd), row * sourceWidth * 4);
    }
    const rendered = encodePng({ width: sourceWidth, height: sourceHeight, data: cropped });
    const child = await persistVisual(
      config,
      rawDirectory,
      `${parent.asset_id}-${name}.png`,
      rendered,
      `${parent.locator}#region=${name}`,
      { region: { x, y, width, height }, parent: parent.asset_id },
    );
    if (child) results.push(child);
  }
  return results;
}

async function extractZipDocument(
  config: BusinessWikiConfig,
  data: Uint8Array,
  suffix: string,
  rawDirectory: string,
  imageStart = 0,
): Promise<MediaExtraction> {
  const zip = await JSZip.loadAsync(data);
  const parser = new XMLParser({ ignoreAttributes: false, processEntities: false });
  const chunks: string[] = [];
  if (suffix === ".docx") {
    const result = await mammoth.extractRawText({ buffer: Buffer.from(data) });
    if (result.value.trim()) chunks.push(`## Document\n\n${result.value.trim()}`);
  } else {
    const prefixes = suffix === ".pptx" ? ["ppt/slides/slide"] : ["xl/sharedStrings.xml", "xl/worksheets/sheet"];
    const names = Object.keys(zip.files).filter((name) => prefixes.some((prefix) => name.startsWith(prefix)) && name.endsWith(".xml")).sort(naturalName);
    for (const name of names) {
      try {
        const xml = await zip.file(name)?.async("string");
        if (!xml) continue;
        const values: string[] = [];
        collectText(parser.parse(xml), values);
        if (values.length === 0) continue;
        const number = /(?:slide|sheet)(\d+)\.xml$/i.exec(name)?.[1];
        const label = suffix === ".pptx" ? `Slide ${number ?? name}` : name.includes("sharedStrings") ? "Shared strings" : `Sheet ${number ?? name}`;
        chunks.push(`## ${label}\n\n${values.join("\n")}`);
      } catch {
        // One corrupt XML part does not hide the remaining document.
      }
    }
  }
  const mediaPrefix = suffix === ".docx" ? "word/media/" : suffix === ".pptx" ? "ppt/media/" : "xl/media/";
  const mediaNames = Object.keys(zip.files).filter((name) => name.startsWith(mediaPrefix) && !zip.files[name]?.dir).sort(naturalName);
  const visualAssets: VisualAsset[] = [];
  const visualBudget = Number((config.multimedia as Record<string, unknown> | undefined)?.max_visual_assets_per_batch ?? 32);
  if (!Number.isFinite(visualBudget)) throw new Error("invalid visual budget");
  const imageEnd = Math.min(mediaNames.length, imageStart + Math.max(1, Math.floor(Math.min(48, visualBudget) / 5)));
  for (const [offset, name] of mediaNames.slice(imageStart, imageEnd).entries()) {
    const index = imageStart + offset;
    const bytes = await zip.file(name)?.async("uint8array");
    if (!bytes) continue;
    const locator = suffix === ".pptx" ? `embedded-image:${index + 1}` : suffix === ".xlsx" ? `workbook-image:${index + 1}` : `document-image:${index + 1}`;
    const asset = await persistVisual(config, rawDirectory, `${index + 1}-${basename(name)}`, bytes, locator);
    if (asset) {
      visualAssets.push(asset);
      visualAssets.push(...(await regionAssets(config, rawDirectory, asset, bytes, Math.min(4, 48 - visualAssets.length))));
    }
  }
  const extracted = boundedText(chunks.join("\n\n"));
  return {
    text: extracted.text,
    metadata: {
      ...extracted.metadata,
      extraction_version: 2,
      locator_scheme: suffix === ".pptx" ? "slide" : suffix === ".xlsx" ? "sheet" : "section",
      visual_assets: visualAssets,
      embedded_image_count: mediaNames.length,
      processed_images: imageEnd,
      image_next: imageEnd < mediaNames.length ? imageEnd : null,
      truncated_images: imageEnd < mediaNames.length,
    },
  };
}

async function extractPdf(
  config: BusinessWikiConfig,
  data: Uint8Array,
  rawDirectory: string,
  startPage = 1,
): Promise<MediaExtraction> {
  const multimedia = config.multimedia && typeof config.multimedia === "object" ? (config.multimedia as Record<string, unknown>) : {};
  if (!Number.isFinite(Number(multimedia.max_pdf_pages ?? 24)) || !Number.isFinite(Number(multimedia.max_visual_assets_per_batch ?? 32))) throw new Error("invalid PDF page or visual budget");
  const library = await PDFiumLibrary.init({ wasmBinary: pdfiumWasm() });
  let document: Awaited<ReturnType<typeof library.loadDocument>>;
  try { document = await library.loadDocument(data.slice()); }
  catch (error) { library.destroy(); throw error; }
  // Keep every rendered page and its regions inside one visual review budget.
  const visualLimit = Math.max(5, Math.min(Number(multimedia.max_visual_assets_per_batch ?? 32), 48));
  const maximumPages = Math.max(1, Math.min(Number(multimedia.max_pdf_pages ?? 24), 100, Math.floor(visualLimit / 5)));
  const textChunks: string[] = [];
  const visualAssets: VisualAsset[] = [];
  const pageCount = document.getPageCount();
  const lastPage = Math.min(pageCount, startPage + maximumPages - 1);
  try {
    for (let pageNumber = startPage; pageNumber <= lastPage; pageNumber += 1) {
      const page = document.getPage(pageNumber - 1);
      const text = page.getText().trim();
      textChunks.push(`<!-- page:${pageNumber} -->\n\n## Page ${pageNumber}\n\n${text}`);
      if (visualAssets.length >= 48) continue;
      const original = page.getOriginalSize();
      const scale = Math.min(2, Math.max(1, 1600 / Math.max(1, original.originalWidth)));
      const renderedPage = await page.render({ scale, colorSpace: "BGRA" });
      const rendered = encodePng({ width: renderedPage.width, height: renderedPage.height, data: renderedPage.data });
      const parent = await persistVisual(config, rawDirectory, `page-${pageNumber}.png`, rendered, `page:${pageNumber}`);
      if (parent) {
        visualAssets.push(parent);
        visualAssets.push(...(await regionAssets(config, rawDirectory, parent, rendered, Math.min(4, 48 - visualAssets.length))));
      }
    }
  } finally {
    document.destroy();
    library.destroy();
  }
  const extracted = boundedText(textChunks.join("\n\n"));
  return {
    text: extracted.text,
    metadata: {
      ...extracted.metadata,
      extraction_version: 2,
      locator_scheme: "page",
      page_count: pageCount,
      page_start: startPage,
      rendered_pages: lastPage,
      pdf_next_page: lastPage < pageCount ? lastPage + 1 : null,
      truncated_pages: lastPage < pageCount,
      text_extraction: textChunks.some((chunk) => /## Page \d+\n\n\S/.test(chunk)) ? "available" : "visual-only",
      visual_assets: visualAssets,
    },
  };
}

async function extractImage(
  config: BusinessWikiConfig,
  data: Uint8Array,
  filename: string,
  rawDirectory: string,
  storedPath: string,
): Promise<MediaExtraction> {
  const dimensions = imageDimensions(data, filename);
  const digest = sha256(data);
  const parent: VisualAsset = {
    asset_id: `asset-${sha256(`${digest}\u0000image:full`).slice(0, 24)}`,
    stored_path: storedPath,
    locator: "image:full",
    media_type: mediaType(filename),
    width: dimensions.width,
    height: dimensions.height,
    sha256: digest,
  };
  const visualAssets = [parent, ...(await regionAssets(config, rawDirectory, parent, data, 4))];
  return {
    text: "",
    metadata: {
      locator_scheme: "image-region",
      width: dimensions.width,
      height: dimensions.height,
      needs_visual_inspection: true,
      visual_assets: visualAssets,
    },
  };
}

export async function extractMedia(
  config: BusinessWikiConfig,
  data: Uint8Array,
  filename: string,
  rawDirectory: string,
  storedPath: string,
  options: { pdfStartPage?: number; imageStart?: number } = {},
): Promise<MediaExtraction> {
  const suffix = extname(filename).toLocaleLowerCase();
  const base = { suffix, size_bytes: data.byteLength, extraction_version: 2 };
  if (TEXT_SUFFIXES.has(suffix)) {
    const decoded = decodeText(data);
    const result = boundedText(suffix === ".html" || suffix === ".htm" ? stripHtml(decoded) : decoded);
    return { text: result.text, metadata: { ...base, ...result.metadata } };
  }
  if ([".docx", ".pptx", ".xlsx"].includes(suffix)) {
    const extracted = await extractZipDocument(config, data, suffix, rawDirectory, options.imageStart ?? 0);
    return { text: extracted.text, metadata: { ...base, ...extracted.metadata } };
  }
  if (suffix === ".pdf") {
    const extracted = await extractPdf(config, data, rawDirectory, options.pdfStartPage ?? 1);
    return { text: extracted.text, metadata: { ...base, ...extracted.metadata } };
  }
  if (IMAGE_SUFFIXES.has(suffix)) {
    const extracted = await extractImage(config, data, filename, rawDirectory, storedPath);
    return { text: extracted.text, metadata: { ...base, ...extracted.metadata } };
  }
  throw new Error(`unsupported source type: ${suffix || "<none>"}`);
}

export function mimeType(filename: string): string {
  const suffix = extname(filename).toLocaleLowerCase();
  const values: Record<string, string> = {
    ".md": "text/markdown", ".txt": "text/plain", ".json": "application/json", ".jsonl": "application/x-ndjson",
    ".html": "text/html", ".htm": "text/html", ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
    ".bmp": "image/bmp", ".tiff": "image/tiff", ".svg": "image/svg+xml",
  };
  return values[suffix] ?? (TEXT_SUFFIXES.has(suffix) ? "text/plain" : "application/octet-stream");
}
