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
