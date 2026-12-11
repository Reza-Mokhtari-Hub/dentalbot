import type { DentalfyBlock } from "../types.ts";

export interface ContentBlockValidationError {
  index: number;
  path: string;
  blockType: string;
  code: "SUBMISSION_VALIDATION_FAILED";
  message: string;
}

export class DentalfyContentValidationError extends Error {
  public readonly code = "SUBMISSION_VALIDATION_FAILED" as const;
  public readonly errors: ContentBlockValidationError[];

  constructor(errors: ContentBlockValidationError[]) {
    const first = errors[0];
    const summary = first
      ? `Post validation failed: ${first.path}: ${first.message}`
      : "Post validation failed: content blocks are invalid";
    super(summary);
    this.name = "DentalfyContentValidationError";
    this.errors = errors;
  }
}

const ALLOWED_BLOCK_TYPES = new Set<DentalfyBlock["type"]>([
  "text",
  "heading",
  "image",
  "video",
  "pdf",
  "quote",
  "list",
  "divider",
  "html",
  "quiz",
  "code",
]);

function normalizeHeadingLevel(rawLevel: unknown): "h1" | "h2" | "h3" | "h4" {
  if (typeof rawLevel === "number") {
    if (rawLevel === 1) return "h1";
    if (rawLevel === 3) return "h3";
    if (rawLevel >= 4) return "h4";
    return "h2";
  }
  const s = String(rawLevel || "h2").trim().toLowerCase();
  if (s === "h1" || s === "1") return "h1";
  if (s === "h3" || s === "3") return "h3";
  if (s === "h4" || s === "h5" || s === "h6" || s === "4" || s === "5" || s === "6") return "h4";
  return "h2";
}

function nonEmptyString(val: unknown): string {
  return typeof val === "string" ? val.trim() : "";
}

export interface ImageSlotValue {
  query: string;
  altFa: string;
  captionFa?: string;
}

export interface ImageSlotRef {
  blockIndex: number;
  blockId: string;
  query: string;
  altFa: string;
  captionFa: string;
}

/**
 * Normalizes and validates article blocks against the live Dentalfy Post content schema:
 * - Every block MUST have non-empty `id`, valid `type`, and defined non-null `value`
 * - Never invents fake semantic prose when meaningful fields (text/items/code/url/question) are empty
 * - Only accepts transient `image_slot` placeholders when `options.allowImageSlots === true`
 */
export function normalizeAndValidateDentalfyContent(
  rawBlocks: unknown,
  options?: { allowEmpty?: boolean; allowImageSlots?: boolean }
): { ok: true; blocks: DentalfyBlock[]; repairedCount: number } | { ok: false; errors: ContentBlockValidationError[] } {
  if (!Array.isArray(rawBlocks)) {
    return {
      ok: false,
      errors: [
        {
          index: 0,
          path: "content",
          blockType: "unknown",
          code: "SUBMISSION_VALIDATION_FAILED",
          message: "Path `content` must be an array of blocks.",
        },
      ],
    };
  }

  if (rawBlocks.length === 0) {
    if (options?.allowEmpty) {
      return { ok: true, blocks: [], repairedCount: 0 };
    }
    return {
      ok: false,
      errors: [
        {
          index: 0,
          path: "content",
          blockType: "unknown",
          code: "SUBMISSION_VALIDATION_FAILED",
          message: "Path `content` must contain at least one valid block.",
        },
      ],
    };
  }

  const normalized: DentalfyBlock[] = [];
  const errors: ContentBlockValidationError[] = [];
  let repairedCount = 0;

  for (let i = 0; i < rawBlocks.length; i++) {
    const raw = rawBlocks[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push({
        index: i,
        path: `content.${i}.value`,
        blockType: "unknown",
        code: "SUBMISSION_VALIDATION_FAILED",
        message: "Block must be an object with id, type, and value.",
      });
      continue;
    }

    const block = raw as Record<string, unknown>;
    const rawTypeInput = nonEmptyString(block.type).toLowerCase();
    let rawType = rawTypeInput as DentalfyBlock["type"];
    let inferredListType: "ordered" | "unordered" | undefined;
    let inferredHeadingLevel: "h1" | "h2" | "h3" | "h4" | undefined;

    if (rawTypeInput === "paragraph" || rawTypeInput === "p" || rawTypeInput === "markdown") {
      rawType = "text";
    } else if (rawTypeInput === "bullets" || rawTypeInput === "bullet_list" || rawTypeInput === "ul") {
      rawType = "list";
      inferredListType = "unordered";
    } else if (rawTypeInput === "ordered_list" || rawTypeInput === "ol" || rawTypeInput === "numbered_list") {
      rawType = "list";
      inferredListType = "ordered";
    } else if (rawTypeInput === "h1" || rawTypeInput === "h2" || rawTypeInput === "h3" || rawTypeInput === "h4") {
      rawType = "heading";
      inferredHeadingLevel = rawTypeInput;
    }

    const isAllowedSlot = rawType === "image_slot" && Boolean(options?.allowImageSlots);
    if (!rawType || (!ALLOWED_BLOCK_TYPES.has(rawType) && !isAllowedSlot)) {
      errors.push({
        index: i,
        path: `content.${i}.type`,
        blockType: rawType || "unknown",
        code: "SUBMISSION_VALIDATION_FAILED",
        message: `Unsupported block type "${String(block.type || "")}".`,
      });
      continue;
    }

    let typeWasNormalized = rawTypeInput !== rawType;
    const hasOriginalId = Boolean(nonEmptyString(block.id));
    const id = nonEmptyString(block.id) || `b-${i + 1}`;
    if (!hasOriginalId || typeWasNormalized) repairedCount++;
    const rawValue = block.value;

    switch (rawType) {
      case "text": {
        let text = "";
        if (typeof rawValue === "string") {
          text = rawValue.trim();
        } else if (rawValue && typeof rawValue === "object" && !Array.isArray(rawValue)) {
          const obj = rawValue as Record<string, unknown>;
          text = nonEmptyString(obj.text) || nonEmptyString(obj.content) || nonEmptyString(obj.body);
          if (text) repairedCount++;
        } else {
          text = nonEmptyString(block.text) || nonEmptyString(block.content) || nonEmptyString(block.body);
          if (text) repairedCount++;
        }

        if (!text) {
          errors.push({
            index: i,
            path: `content.${i}.value`,
            blockType: "text",
            code: "SUBMISSION_VALIDATION_FAILED",
            message: "Path `value` is required for text block and must be a non-empty string.",
          });
          continue;
        }
        normalized.push({ id, type: "text", value: text });
        break;
      }

      case "heading": {
        let text = "";
        let level: "h1" | "h2" | "h3" | "h4" = inferredHeadingLevel || normalizeHeadingLevel(block.level);
        if (typeof rawValue === "string") {
          text = rawValue.trim();
          if (text) repairedCount++;
        } else if (rawValue && typeof rawValue === "object" && !Array.isArray(rawValue)) {
          const obj = rawValue as Record<string, unknown>;
          text = nonEmptyString(obj.text) || nonEmptyString(obj.title) || nonEmptyString(obj.heading);
          if (obj.level !== undefined) {
            level = normalizeHeadingLevel(obj.level);
            if (typeof obj.level === "number") repairedCount++;
          }
        } else {
          text = nonEmptyString(block.text) || nonEmptyString(block.title) || nonEmptyString(block.heading);
          if (text) repairedCount++;
        }

        if (!text) {
          errors.push({
            index: i,
            path: `content.${i}.value`,
            blockType: "heading",
            code: "SUBMISSION_VALIDATION_FAILED",
            message: "Path `value` is required for heading block with non-empty text.",
          });
          continue;
        }
        normalized.push({ id, type: "heading", value: { text, level } });
        break;
      }

      case "list": {
        let listType: "ordered" | "unordered" =
          inferredListType || (block.listType === "ordered" || block.ordered === true ? "ordered" : "unordered");
        let rawItems: unknown[] = [];

        if (Array.isArray(rawValue)) {
          rawItems = rawValue;
          if (rawItems.length > 0) repairedCount++;
        } else if (rawValue && typeof rawValue === "object") {
          const obj = rawValue as Record<string, unknown>;
          if (obj.listType === "ordered" || obj.ordered === true || obj.type === "ordered") {
            listType = "ordered";
          }
          if (Array.isArray(obj.items)) {
            rawItems = obj.items;
          } else if (Array.isArray(obj.list)) {
            rawItems = obj.list;
            repairedCount++;
          }
        } else if (Array.isArray(block.items)) {
          rawItems = block.items;
          if (rawItems.length > 0) repairedCount++;
        }

        const items = rawItems
          .map((item) => (typeof item === "string" ? item.trim() : nonEmptyString((item as any)?.text)))
          .filter(Boolean);

        if (items.length === 0) {
          errors.push({
            index: i,
            path: `content.${i}.value`,
            blockType: "list",
            code: "SUBMISSION_VALIDATION_FAILED",
            message: "Path `value` is required for list block with non-empty items array.",
          });
          continue;
        }
        normalized.push({ id, type: "list", value: { listType, items } });
        break;
      }

      case "quote": {
        let text = "";
        let author = nonEmptyString(block.author);
        if (typeof rawValue === "string") {
          text = rawValue.trim();
          if (text) repairedCount++;
        } else if (rawValue && typeof rawValue === "object" && !Array.isArray(rawValue)) {
          const obj = rawValue as Record<string, unknown>;
          text = nonEmptyString(obj.text) || nonEmptyString(obj.quote) || nonEmptyString(obj.content);
          author = nonEmptyString(obj.author) || nonEmptyString(obj.source) || author;
        } else {
          text = nonEmptyString(block.text) || nonEmptyString(block.quote);
          if (text) repairedCount++;
        }

        if (!text) {
          errors.push({
            index: i,
            path: `content.${i}.value`,
            blockType: "quote",
            code: "SUBMISSION_VALIDATION_FAILED",
            message: "Path `value` is required for quote block with non-empty text.",
          });
          continue;
        }
        normalized.push({
          id,
          type: "quote",
          value: author ? { text, author } : { text, author: "" },
        });
        break;
      }

      case "html": {
        let code = "";
        if (typeof rawValue === "string") {
          code = rawValue.trim();
          if (code) repairedCount++;
        } else if (rawValue && typeof rawValue === "object" && !Array.isArray(rawValue)) {
          const obj = rawValue as Record<string, unknown>;
          code = nonEmptyString(obj.code) || nonEmptyString(obj.html) || nonEmptyString(obj.content);
          if (!nonEmptyString(obj.code) && code) repairedCount++;
        } else {
          code = nonEmptyString(block.code) || nonEmptyString(block.html) || nonEmptyString(block.content);
          if (code) repairedCount++;
        }

        if (!code) {
          errors.push({
            index: i,
            path: `content.${i}.value`,
            blockType: "html",
            code: "SUBMISSION_VALIDATION_FAILED",
            message: "Path `value` is required for html block with non-empty code.",
          });
          continue;
        }
        normalized.push({ id, type: "html", value: { code } });
        break;
      }

      case "code": {
        let code = "";
        let language = nonEmptyString(block.language) || "text";
        if (typeof rawValue === "string") {
          code = rawValue.trim();
          if (code) repairedCount++;
        } else if (rawValue && typeof rawValue === "object" && !Array.isArray(rawValue)) {
          const obj = rawValue as Record<string, unknown>;
          code = nonEmptyString(obj.code) || nonEmptyString(obj.text) || nonEmptyString(obj.content);
          language = nonEmptyString(obj.language) || language;
        } else {
          code = nonEmptyString(block.code) || nonEmptyString(block.text);
          if (code) repairedCount++;
        }

        if (!code) {
          errors.push({
            index: i,
            path: `content.${i}.value`,
            blockType: "code",
            code: "SUBMISSION_VALIDATION_FAILED",
            message: "Path `value` is required for code block.",
          });
          continue;
        }
        normalized.push({ id, type: "code", value: { code, language } });
        break;
      }

      case "divider": {
        // Production dentalfy.ir stores divider blocks with value: "" (Mixed required: true rejects undefined/null, accepts string).
        if (rawValue === undefined || rawValue === null) {
          repairedCount++;
        }
        const dividerVal =
          typeof rawValue === "string"
            ? rawValue
            : rawValue && typeof rawValue === "object"
            ? rawValue
            : "";
        normalized.push({ id, type: "divider", value: dividerVal });
        break;
      }

      case "image":
      case "video":
      case "pdf": {
        let url = "";
        let extraObj: Record<string, unknown> = {};
        if (typeof rawValue === "string") {
          url = rawValue.trim();
          extraObj = { url };
          if (url) repairedCount++;
        } else if (rawValue && typeof rawValue === "object" && !Array.isArray(rawValue)) {
          const obj = rawValue as Record<string, unknown>;
          url = nonEmptyString(obj.url) || nonEmptyString(obj.src) || nonEmptyString(obj.href);
          extraObj = { ...obj, url };
        } else {
          url = nonEmptyString(block.url) || nonEmptyString(block.src);
          if (url) {
            extraObj = { url };
            repairedCount++;
          }
        }

        if (!url) {
          errors.push({
            index: i,
            path: `content.${i}.value`,
            blockType: rawType,
            code: "SUBMISSION_VALIDATION_FAILED",
            message: `Path \`value\` is required for ${rawType} block with a non-empty url.`,
          });
          continue;
        }
        normalized.push({ id, type: rawType, value: extraObj });
        break;
      }

      case "quiz": {
        if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) {
          errors.push({
            index: i,
            path: `content.${i}.value`,
            blockType: "quiz",
            code: "SUBMISSION_VALIDATION_FAILED",
            message: "Path `value` is required for quiz block.",
          });
          continue;
        }
        const obj = rawValue as Record<string, unknown>;
        const question = nonEmptyString(obj.question);
        const options = Array.isArray(obj.options)
          ? obj.options.map((o) => (typeof o === "string" ? o.trim() : "")).filter(Boolean)
          : [];
        if (!question || options.length < 2) {
          errors.push({
            index: i,
            path: `content.${i}.value`,
            blockType: "quiz",
            code: "SUBMISSION_VALIDATION_FAILED",
            message: "Quiz block value must include question and at least 2 options.",
          });
          continue;
        }
        normalized.push({
          id,
          type: "quiz",
          value: {
            question,
            options,
            correctAnswerIndex: Number.isFinite(Number(obj.correctAnswerIndex))
              ? Number(obj.correctAnswerIndex)
              : 0,
            explanation: nonEmptyString(obj.explanation),
          },
        });
        break;
      }
      case "image_slot": {
        const obj =
          rawValue && typeof rawValue === "object" && !Array.isArray(rawValue)
            ? (rawValue as Record<string, unknown>)
            : block;
        const query =
          nonEmptyString(obj.query) ||
          nonEmptyString(block.query) ||
          nonEmptyString(obj.altFa) ||
          nonEmptyString(block.altFa);
        const altFa =
          nonEmptyString(obj.altFa) ||
          nonEmptyString(obj.alt) ||
          nonEmptyString(block.altFa) ||
          query;
        const captionFa =
          nonEmptyString(obj.captionFa) ||
          nonEmptyString(obj.caption) ||
          nonEmptyString(block.captionFa) ||
          "";
        if (!query) {
          errors.push({
            index: i,
            path: `content.${i}.value`,
            blockType: "image_slot",
            code: "SUBMISSION_VALIDATION_FAILED",
            message: "Path `value.query` is required for image_slot block.",
          });
          continue;
        }
        normalized.push({
          id,
          type: "image_slot",
          value: captionFa ? { query, altFa, captionFa } : { query, altFa },
        });
        break;
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, blocks: normalized, repairedCount };
}

export function extractImageSlotsFromBlocks(blocks: DentalfyBlock[]): ImageSlotRef[] {
  const slots: ImageSlotRef[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (!b || b.type !== "image_slot") continue;
    const v =
      b.value && typeof b.value === "object" && !Array.isArray(b.value)
        ? (b.value as Record<string, unknown>)
        : {};
    const query = nonEmptyString(v.query);
    if (!query) continue;
    slots.push({
      blockIndex: i,
      blockId: b.id || `slot-${i + 1}`,
      query,
      altFa: nonEmptyString(v.altFa) || nonEmptyString(v.alt) || query,
      captionFa: nonEmptyString(v.captionFa) || nonEmptyString(v.caption) || "",
    });
  }
  return slots;
}

export function stripUnresolvedImageSlots(blocks: DentalfyBlock[]): {
  blocks: DentalfyBlock[];
  droppedCount: number;
} {
  let droppedCount = 0;
  const filtered = blocks.filter((b) => {
    if (b && b.type === "image_slot") {
      droppedCount++;
      return false;
    }
    return true;
  });
  return { blocks: filtered, droppedCount };
}

export function assertValidDentalfyContent(
  rawBlocks: unknown,
  options?: { allowEmpty?: boolean; allowImageSlots?: boolean }
): DentalfyBlock[] {
  const res = normalizeAndValidateDentalfyContent(rawBlocks, options);
  if (!res.ok) {
    throw new DentalfyContentValidationError(res.errors);
  }
  return res.blocks;
}

function escapeHtmlBasic(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function parsePipeTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

function isMarkdownTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  return /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$/.test(trimmed);
}

/**
 * Converts section Markdown (H2/H3/H4 headings, ordered/unordered lists, quotes,
 * Markdown/HTML tables, fenced code blocks, dividers, and optional [IMAGE_SLOT: ...] markers)
 * into clean DentalfyBlock objects ready for validation and persistence.
 */
export function markdownToDentalfyBlocks(
  markdown: string,
  options?: { allowImageSlots?: boolean; maxImageSlots?: number; idPrefix?: string }
): DentalfyBlock[] {
  const text = String(markdown || "")
    .replace(/\r\n/g, "\n")
    .replace(/^```(?:markdown|md)?\s*\n/i, "")
    .replace(/\n```\s*$/i, "")
    .trim();
  if (!text) return [];

  const prefix = options?.idPrefix || `md-${crypto.randomUUID().slice(0, 6)}`;
  const allowSlots = Boolean(options?.allowImageSlots);
  const maxSlots = Math.max(0, options?.maxImageSlots ?? 4);
  let slotsAdded = 0;
  let seq = 0;
  const nextId = (tag: string) => `${prefix}-${tag}-${++seq}`;

  const blocks: DentalfyBlock[] = [];
  const lines = text.split("\n");
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // 1. Fenced code blocks
    const fenceMatch = /^```([a-zA-Z0-9_-]*)\s*$/.exec(trimmed);
    if (fenceMatch) {
      const lang = fenceMatch[1] || "text";
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const code = codeLines.join("\n").trim();
      if (code) {
        blocks.push({ id: nextId("code"), type: "code", value: { code, language: lang } });
      }
      continue;
    }

    // 2. HTML <table>...</table> block
    if (/^<table\b/i.test(trimmed)) {
      const htmlLines: string[] = [rawLine];
      if (!/<\/table>/i.test(rawLine)) {
        i++;
        while (i < lines.length) {
          htmlLines.push(lines[i]);
          if (/<\/table>/i.test(lines[i])) {
            i++;
            break;
          }
          i++;
        }
      } else {
        i++;
      }
      const code = htmlLines.join("\n").trim();
      if (code) {
        blocks.push({ id: nextId("tbl"), type: "html", value: { code } });
      }
      continue;
    }

    // 3. Explicit [IMAGE_SLOT: query="...", alt="...", caption="..."] or ![alt](IMAGE_SLOT:query | caption)
    const slotTagMatch = /^\[IMAGE_SLOT:\s*(.+?)\]$/i.exec(trimmed);
    const mdImgSlotMatch = /^!\[([^\]]*)\]\((?:image_slot|slot):([^)]+)\)$/i.exec(trimmed);
    if (slotTagMatch || mdImgSlotMatch) {
      i++;
      if (allowSlots && slotsAdded < maxSlots) {
        let query = "";
        let altFa = "";
        let captionFa = "";
        if (slotTagMatch) {
          const inner = slotTagMatch[1];
          const qm = /query\s*=\s*["“”']([^"“”']+)["“”']/i.exec(inner);
          const am = /alt(?:Fa)?\s*=\s*["“”']([^"“”']+)["“”']/i.exec(inner);
          const cm = /caption(?:Fa)?\s*=\s*["“”']([^"“”']+)["“”']/i.exec(inner);
          query = (qm?.[1] || inner.split("|")[0] || "").trim();
          altFa = (am?.[1] || query).trim();
          captionFa = (cm?.[1] || "").trim();
        } else if (mdImgSlotMatch) {
          const parts = mdImgSlotMatch[2].split("|").map((p) => p.trim());
          query = parts[0] || "";
          captionFa = parts[1] || "";
          altFa = mdImgSlotMatch[1].trim() || query;
        }
        if (query.length >= 4) {
          slotsAdded++;
          blocks.push({
            id: nextId("slot"),
            type: "image_slot",
            value: captionFa ? { query, altFa, captionFa } : { query, altFa },
          });
        }
      }
      continue;
    }

    // 4. Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ id: nextId("div"), type: "divider", value: "" });
      i++;
      continue;
    }

    // 5. Headings (# .. ####)
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const hashes = headingMatch[1].length;
      const level = hashes === 1 ? "h2" : hashes === 2 ? "h2" : hashes === 3 ? "h3" : "h4";
      const headingText = headingMatch[2].replace(/\*\*/g, "").replace(/#+\s*$/, "").trim();
      if (headingText) {
        blocks.push({ id: nextId(level), type: "heading", value: { text: headingText, level } });
      }
      i++;
      continue;
    }

    // 6. Markdown pipe table -> HTML table block
    if (trimmed.includes("|") && i + 1 < lines.length && isMarkdownTableSeparator(lines[i + 1])) {
      const headers = parsePipeTableRow(trimmed);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length) {
        const rowTrim = lines[i].trim();
        if (!rowTrim || !rowTrim.includes("|") || /^#{1,4}\s/.test(rowTrim)) break;
        bodyRows.push(parsePipeTableRow(rowTrim));
        i++;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${escapeHtmlBasic(h)}</th>`).join("")}</tr></thead>`;
      const tbody =
        bodyRows.length > 0
          ? `<tbody>${bodyRows
              .map((row) => `<tr>${row.map((cell) => `<td>${escapeHtmlBasic(cell)}</td>`).join("")}</tr>`)
              .join("")}</tbody>`
          : "";
      blocks.push({
        id: nextId("tbl"),
        type: "html",
        value: { code: `<table>${thead}${tbody}</table>` },
      });
      continue;
    }

    // 7. Blockquote (> ...)
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, "").trim());
        i++;
      }
      const qText = quoteLines.join(" ").trim();
      if (qText) {
        blocks.push({ id: nextId("quote"), type: "quote", value: { text: qText, author: "" } });
      }
      continue;
    }

    // 8. Unordered or ordered lists (- / * / 1. / ۱.)
    const unorderedMatch = /^[-*+•]\s+(.+)$/.exec(trimmed);
    const orderedMatch = /^(?:[0-9]+|[۰-۹]+)[.)]\s+(.+)$/.exec(trimmed);
    if (unorderedMatch || orderedMatch) {
      const listType: "ordered" | "unordered" = orderedMatch ? "ordered" : "unordered";
      const items: string[] = [];
      while (i < lines.length) {
        const cur = lines[i].trim();
        const uM = /^[-*+•]\s+(.+)$/.exec(cur);
        const oM = /^(?:[0-9]+|[۰-۹]+)[.)]\s+(.+)$/.exec(cur);
        const matched = listType === "ordered" ? oM : uM;
        if (!matched) break;
        const itemText = matched[1].trim();
        if (itemText) items.push(itemText);
        i++;
      }
      if (items.length > 0) {
        blocks.push({ id: nextId("list"), type: "list", value: { listType, items } });
      }
      continue;
    }

    // 9. Standard paragraph (join wrapped lines until blank line or structural token)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i].trim();
      if (
        !cur ||
        /^```/.test(cur) ||
        /^<table\b/i.test(cur) ||
        /^\[IMAGE_SLOT:/i.test(cur) ||
        /^!\[[^\]]*\]\((?:image_slot|slot):/i.test(cur) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(cur) ||
        /^#{1,4}\s+/.test(cur) ||
        /^>\s?/.test(cur) ||
        /^[-*+•]\s+/.test(cur) ||
        /^(?:[0-9]+|[۰-۹]+)[.)]\s+/.test(cur) ||
        (cur.includes("|") && i + 1 < lines.length && isMarkdownTableSeparator(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(cur);
      i++;
    }
    const paraText = paraLines.join(" ").trim();
    if (paraText) {
      blocks.push({ id: nextId("p"), type: "text", value: paraText });
    }
  }

  return blocks;
}

/**
 * Serializes DentalfyBlock[] back into concise readable Markdown for section-level
 * independent review and targeted editing.
 */
export function blocksToMarkdown(blocks: DentalfyBlock[]): string {
  const parts: string[] = [];
  for (const b of blocks || []) {
    if (!b) continue;
    const v = (b.value && typeof b.value === "object" ? b.value : {}) as Record<string, any>;
    if (b.type === "heading") {
      const level = String(v.level || "h2").toLowerCase();
      const hashes = level === "h4" ? "####" : level === "h3" ? "###" : "##";
      const txt = String(v.text || (typeof b.value === "string" ? b.value : "")).trim();
      if (txt) parts.push(`${hashes} ${txt}`);
    } else if (b.type === "text") {
      const txt = typeof b.value === "string" ? b.value.trim() : String(v.text || "").trim();
      if (txt) parts.push(txt);
    } else if (b.type === "list") {
      const items = Array.isArray(v.items) ? v.items : [];
      const ordered = v.listType === "ordered";
      const lines = items
        .map((it: any, idx: number) => `${ordered ? `${idx + 1}.` : "-"} ${String(it || "").trim()}`)
        .filter((l: string) => l.length > 3);
      if (lines.length > 0) parts.push(lines.join("\n"));
    } else if (b.type === "quote") {
      const q = String(v.text || "").trim();
      if (q) parts.push(`> ${q}`);
    } else if (b.type === "html") {
      const code = String(v.code || (typeof b.value === "string" ? b.value : "")).trim();
      if (code) parts.push(code);
    } else if (b.type === "code") {
      const code = String(v.code || "").trim();
      const lang = String(v.language || "text").trim();
      if (code) parts.push(`\`\`\`${lang}\n${code}\n\`\`\``);
    } else if (b.type === "divider") {
      parts.push("---");
    } else if (b.type === "image_slot") {
      const q = String(v.query || "").trim();
      const alt = String(v.altFa || q).trim();
      const cap = String(v.captionFa || "").trim();
      if (q) parts.push(`[IMAGE_SLOT: query="${q}" alt="${alt}"${cap ? ` caption="${cap}"` : ""}]`);
    }
  }
  return parts.join("\n\n");
}

