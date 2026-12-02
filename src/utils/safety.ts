export function sanitizeClientUrl(
  url: unknown,
  options: { allowDataImage?: boolean; allowDataPdf?: boolean } = {}
): string {
  if (typeof url !== "string") return "";
  const trimmed = url.trim();
  if (!trimmed || /[\u0000-\u001F\u007F]/.test(trimmed)) return "";
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("javascript:") || lower.startsWith("vbscript:") || lower.startsWith("data:text/html")) {
    return "";
  }
  if (options.allowDataImage && /^data:image\/(png|jpeg|jpg|gif|webp);base64,[a-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed;
  }
  if (options.allowDataPdf && /^data:application\/pdf;base64,[a-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed;
  }
  if (lower.startsWith("data:")) return "";
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return trimmed;
    }
  } catch {
    return "";
  }
  return "";
}

export function toSafeVideoEmbedUrl(rawUrl: unknown): string {
  const clean = sanitizeClientUrl(rawUrl);
  if (!clean || clean.startsWith("/")) return "";
  try {
    const parsed = new URL(clean);
    const host = parsed.hostname.toLowerCase();
    if (host.includes("youtube.com") || host.includes("youtu.be") || host.includes("youtube-nocookie.com")) {
      const videoId =
        parsed.searchParams.get("v") ||
        (host === "youtu.be" ? parsed.pathname.slice(1).split("/")[0] : parsed.pathname.split("/").pop());
      if (videoId && /^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
        return `https://www.youtube-nocookie.com/embed/${videoId}`;
      }
      return "";
    }
    if (host.includes("aparat.com")) {
      const hash = parsed.pathname.split("/v/")[1]?.split("/")[0] || parsed.pathname.split("/").pop();
      if (hash && /^[a-zA-Z0-9_-]{4,24}$/.test(hash)) {
        return `https://www.aparat.com/video/video/embed/videohash/${hash}/vt/frame`;
      }
      return "";
    }
    if (host === "vimeo.com" || host === "player.vimeo.com") {
      const id = parsed.pathname.split("/").pop();
      if (id && /^\d{4,15}$/.test(id)) {
        return `https://player.vimeo.com/video/${id}`;
      }
      return "";
    }
  } catch {
    return "";
  }
  return "";
}

export function sanitizeStaticHtml(rawHtml: string): string {
  if (!rawHtml || typeof rawHtml !== "string") return "";
  if (typeof DOMParser === "undefined") {
    return rawHtml
      .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, "")
      .replace(/on\w+\s*=/gi, "data-removed-event=")
      .replace(/javascript:/gi, "blocked:");
  }

  const doc = new DOMParser().parseFromString(rawHtml, "text/html");
  const blockedTags = new Set([
    "SCRIPT", "IFRAME", "OBJECT", "EMBED", "FORM", "INPUT", "BUTTON",
    "TEXTAREA", "SELECT", "LINK", "META", "BASE", "SVG", "MATH"
  ]);

  const walkAndClean = (node: Element) => {
    const children = Array.from(node.children);
    for (const child of children) {
      if (blockedTags.has(child.tagName.toUpperCase())) {
        child.remove();
        continue;
      }
      // Strip inline event handlers and unsafe URIs
      for (const attr of Array.from(child.attributes)) {
        const name = attr.name.toLowerCase();
        const val = attr.value.trim();
        if (name.startsWith("on") || name === "srcdoc") {
          child.removeAttribute(attr.name);
          continue;
        }
        if ((name === "href" || name === "src" || name === "poster" || name === "action") && val) {
          const safe = sanitizeClientUrl(val, { allowDataImage: name === "src" });
          if (!safe) {
            child.removeAttribute(attr.name);
          } else {
            child.setAttribute(attr.name, safe);
          }
        }
      }
      if (child.tagName.toUpperCase() === "A") {
        child.setAttribute("rel", "noopener noreferrer nofollow");
        if (child.getAttribute("target") === "_blank") {
          child.setAttribute("target", "_blank");
        }
      }
      walkAndClean(child);
    }
  };

  walkAndClean(doc.body);
  return doc.body.innerHTML;
}

export async function parseJsonResponse<T = any>(res: Response): Promise<T | null> {
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  if (!ct.includes("application/json")) return null;
  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

