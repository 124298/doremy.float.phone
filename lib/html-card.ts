// 角色发送的 HTML 信件 / 日记卡片：解析、消毒、默认模板。
//
// 设计边界（重要，不要放宽）：
// - 模型产出的 HTML 只当"内容"看，绝不当代码执行。这里采用白名单式清洗：
//   保留排版类标签与内联样式，剥掉一切能执行或能联网的东西。
// - 即便清洗后，渲染端仍然用 sandbox=""（不带 allow-scripts）的 iframe 承载，
//   双重保险：清洗漏掉一处也不会波及宿主页面与本地数据。

export const HTML_CARD_MAX_LENGTH = 12000;
export const HTML_CARD_TITLE_MAX_LENGTH = 40;
export const HTML_CARD_PLAIN_MAX_LENGTH = 4000;

/** 允许出现的标签：都是纯排版语义，没有一个能发起请求或执行脚本。 */
const ALLOWED_TAGS = new Set([
    "div", "section", "article", "aside", "header", "footer", "main",
    "p", "span", "br", "hr", "strong", "b", "em", "i", "u", "s", "del", "ins",
    "small", "sub", "sup", "mark", "blockquote", "q", "cite", "abbr", "time",
    "h1", "h2", "h3", "h4", "h5", "h6",
    "ul", "ol", "li", "dl", "dt", "dd",
    "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption", "colgroup", "col",
    "figure", "figcaption", "img", "code", "pre", "kbd", "samp",
]);

/** 连同内容一起丢弃的标签：留着里面文字没意义，且容易残留半截结构。 */
const DROP_WITH_CONTENT_TAGS = new Set([
    "script", "style", "iframe", "object", "embed", "applet", "noscript", "template",
    "svg", "canvas", "audio", "video", "source", "track", "map", "area", "portal",
    "form", "input", "textarea", "select", "option", "button",
    "link", "meta", "base", "title", "head",
]);

/** 允许的样式属性（只留下排版与配色，去掉一切能引用外部资源/执行表达式的）。 */
const ALLOWED_STYLE_PROPS = new Set([
    "color", "background", "background-color", "background-image",
    "border", "border-color", "border-width", "border-style", "border-radius",
    "border-top", "border-right", "border-bottom", "border-left",
    "border-top-color", "border-bottom-color", "border-left-color", "border-right-color",
    "border-top-left-radius", "border-top-right-radius", "border-bottom-left-radius", "border-bottom-right-radius",
    "box-shadow", "text-shadow", "opacity",
    "font", "font-family", "font-size", "font-weight", "font-style", "line-height",
    "letter-spacing", "text-align", "text-decoration", "text-transform", "text-indent",
    "white-space", "word-break", "overflow-wrap", "word-spacing",
    "margin", "margin-top", "margin-right", "margin-bottom", "margin-left",
    "padding", "padding-top", "padding-right", "padding-bottom", "padding-left",
    "width", "max-width", "min-width", "height", "max-height", "min-height",
    "display", "flex", "flex-direction", "flex-wrap", "gap", "row-gap", "column-gap",
    "align-items", "align-self", "justify-content", "justify-items", "order",
    "grid-template-columns", "grid-template-rows", "grid-gap",
    "position", "top", "right", "bottom", "left", "z-index",
    "list-style", "list-style-type", "list-style-position",
    "vertical-align", "table-layout", "border-collapse", "border-spacing",
    "overflow", "box-sizing", "transform", "writing-mode",
]);

const STYLE_VALUE_BLOCKLIST = /url\s*\(|expression\s*\(|javascript:|@import|behavior\s*:|-moz-binding/i;

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

/** 标题安全过滤：去掉控制字符与可能破坏标签的字符，限制长度。 */
export function sanitizeHtmlCardTitle(input: unknown): string {
    const raw = typeof input === "string" ? input : String(input ?? "");
    const cleaned = raw
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/[<>]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, HTML_CARD_TITLE_MAX_LENGTH);
    return cleaned || "未命名信件";
}

/** 文件名安全过滤：去掉各系统非法字符，保留中文。 */
export function sanitizeHtmlCardFileName(title: string): string {
    const base = (title || "信件")
        .replace(/[\\/:*?"<>|]/g, "_")
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, HTML_CARD_TITLE_MAX_LENGTH);
    const safe = base || "信件";
    return /\.html?$/i.test(safe) ? safe : `${safe}.html`;
}

function sanitizeStyleValue(value: string): string | null {
    if (STYLE_VALUE_BLOCKLIST.test(value)) return null;
    // 切掉注释与换行，避免用 `/* */` 拼接绕过关键词检查。
    const normalized = value.replace(/\/\*[\s\S]*?\*\//g, "").replace(/[\r\n]+/g, " ").trim();
    if (!normalized) return null;
    if (STYLE_VALUE_BLOCKLIST.test(normalized)) return null;
    return normalized;
}

function sanitizeInlineStyle(style: string): string {
    const declarations = style.split(";");
    const kept: string[] = [];
    for (const declaration of declarations) {
        const idx = declaration.indexOf(":");
        if (idx <= 0) continue;
        const prop = declaration.slice(0, idx).trim().toLowerCase();
        if (!ALLOWED_STYLE_PROPS.has(prop)) continue;
        const value = sanitizeStyleValue(declaration.slice(idx + 1));
        if (value === null) continue;
        kept.push(`${prop}:${value}`);
    }
    return kept.join(";");
}

/** 只允许 data: 图片；http(s) 与外链一律丢弃，避免卡片偷偷联网或泄露浏览行为。 */
function sanitizeImageSrc(src: string): string | null {
    const value = src.trim();
    if (!/^data:image\/(png|jpeg|jpg|gif|webp|avif|bmp);base64,[a-z0-9+/=\s]+$/i.test(value)) return null;
    return value;
}

function sanitizeHref(href: string): string | null {
    const value = href.trim();
    if (/^#[\w\-.:]*$/.test(value)) return value;
    if (/^https?:\/\//i.test(value)) return value;
    return null;
}

/** 把任一元素的属性过滤后写回（DOM 层面解析，避免正则漏判）。 */
function sanitizeElementAttributes(element: Element): void {
    const attrs = Array.from(element.attributes);
    for (const attr of attrs) {
        const name = attr.name.toLowerCase();
        const value = attr.value;
        // 事件处理器一律剥掉（onclick / onerror / onload …）
        if (name.startsWith("on")) {
            element.removeAttribute(attr.name);
            continue;
        }
        if (name === "style") {
            const next = sanitizeInlineStyle(value);
            if (next) element.setAttribute("style", next);
            else element.removeAttribute("style");
            continue;
        }
        if (name === "class" || name === "id" || name === "lang" || name === "dir") {
            element.removeAttribute(attr.name);
            continue;
        }
        if (element.tagName === "IMG" && (name === "src" || name === "data-src")) {
            const safe = sanitizeImageSrc(value);
            if (safe) element.setAttribute("src", safe);
            else element.removeAttribute("src");
            continue;
        }
        if ((element.tagName === "A" || element.tagName === "BLOCKQUOTE" || element.tagName === "Q" || element.tagName === "DEL" || element.tagName === "INS")
            && (name === "href" || name === "cite")) {
            const safe = sanitizeHref(value);
            if (safe) element.setAttribute(attr.name, safe);
            else element.removeAttribute(attr.name);
            continue;
        }
        if (name === "title" || name === "alt" || name === "datetime") {
            element.setAttribute(attr.name, value.slice(0, 200));
            continue;
        }
        if (name === "colspan" || name === "rowspan") {
            if (/^\d{1,2}$/.test(value)) element.setAttribute(attr.name, value);
            else element.removeAttribute(attr.name);
            continue;
        }
        element.removeAttribute(attr.name);
    }
}

/**
 * 清洗角色产出的 HTML 片段。
 * 依赖 DOMParser（浏览器/WebView 都有）；解析失败时退回纯文本，绝不原样放行。
 */
export function sanitizeHtmlCardContent(input: string): string {
    const clipped = String(input ?? "").slice(0, HTML_CARD_MAX_LENGTH);
    if (typeof DOMParser === "undefined") return `<p>${escapeHtml(clipped)}</p>`;

    let doc: Document;
    try {
        // DOMParser 解析出的文档是惰性的：不会执行脚本、不会加载图片。
        doc = new DOMParser().parseFromString(`<body>${clipped}</body>`, "text/html");
    } catch {
        return `<p>${escapeHtml(clipped)}</p>`;
    }

    const body = doc.body;
    if (!body) return `<p>${escapeHtml(clipped)}</p>`;

    // 先干掉连同内容一起丢弃的标签（从最内层开始，避免破坏父节点遍历）。
    for (const tag of Array.from(DROP_WITH_CONTENT_TAGS)) {
        for (const node of Array.from(body.querySelectorAll(tag))) {
            node.remove();
        }
    }

    const walk = (parent: Element): void => {
        for (const node of Array.from(parent.children)) {
            const tag = node.tagName.toLowerCase();
            if (!ALLOWED_TAGS.has(tag)) {
                // 未知标签：保留其子节点内容，把标签本身拆掉（例如 <font> 之类）。
                const fragment = doc.createDocumentFragment();
                while (node.firstChild) fragment.appendChild(node.firstChild);
                node.replaceWith(fragment);
                continue;
            }
            sanitizeElementAttributes(node);
            walk(node);
        }
    };
    walk(body);

    // 再扫一遍残留（拆标签后新露出的子节点），保证没有漏网的可执行标签。
    if (body.querySelector("script, iframe, object, embed")) {
        return `<p>${escapeHtml(clipped)}</p>`;
    }

    return body.innerHTML.trim();
}

/** 从 HTML 提取纯文本（用于"复制纯文本"与列表预览）。 */
export function htmlCardToPlainText(html: string): string {
    if (typeof DOMParser === "undefined") {
        return html.replace(/<[^>]*>/g, "").slice(0, HTML_CARD_PLAIN_MAX_LENGTH);
    }
    try {
        const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
        const text = (doc.body?.textContent || "")
            .replace(/\u00a0/g, " ")
            .replace(/[ \t]+\n/g, "\n")
            .replace(/\n{3,}/g, "\n\n")
            .trim();
        return text.slice(0, HTML_CARD_PLAIN_MAX_LENGTH);
    } catch {
        return html.replace(/<[^>]*>/g, "").slice(0, HTML_CARD_PLAIN_MAX_LENGTH);
    }
}

/** 淡粉 / 奶油风信件模板：角色只填正文也能得到一张像样的纸。 */
export function buildHtmlCardDocument(title: string, contentHtml: string): string {
    const safeTitle = escapeHtml(sanitizeHtmlCardTitle(title));
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${safeTitle}</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    background: #fdf6f1;
    background-image:
      radial-gradient(120% 90% at 100% 0%, #ffe8ef 0%, rgba(255,232,239,0) 55%),
      radial-gradient(120% 90% at 0% 100%, #fff4e2 0%, rgba(255,244,226,0) 60%);
    font-family: "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", system-ui, sans-serif;
    color: #4a3b3a;
    line-height: 1.85;
    padding: 18px 16px 22px;
  }
  .letter {
    max-width: 560px;
    margin: 0 auto;
    background: #fffdfa;
    border: 1px solid #f2dcd8;
    border-radius: 18px;
    box-shadow: 0 10px 26px rgba(186, 137, 137, 0.16);
    padding: 22px 20px 20px;
  }
  .letter-title {
    font-size: 17px;
    font-weight: 700;
    letter-spacing: 0.02em;
    color: #b06a78;
    margin: 0 0 4px;
  }
  .letter-rule {
    height: 1px;
    margin: 12px 0 16px;
    background: linear-gradient(90deg, #f4cfd6, rgba(244, 207, 214, 0));
  }
  .letter-body { font-size: 14.5px; white-space: pre-wrap; word-break: break-word; }
  .letter-body p { margin: 0 0 12px; }
  .letter-body h1, .letter-body h2, .letter-body h3 { margin: 18px 0 10px; font-size: 15.5px; color: #b06a78; }
  .letter-body blockquote {
    margin: 12px 0; padding: 8px 12px;
    border-left: 3px solid #f0c7cf;
    background: #fff6f7;
    color: #7a6360;
    border-radius: 0 10px 10px 0;
  }
  .letter-body em { color: #b06a78; font-style: normal; }
  .letter-body hr { border: 0; border-top: 1px dashed #eddcda; margin: 16px 0; }
  .letter-body ul, .letter-body ol { padding-left: 20px; margin: 0 0 12px; }
  .letter-body table { border-collapse: collapse; width: 100%; font-size: 13px; }
  .letter-body th, .letter-body td { border: 1px solid #f0e0dd; padding: 6px 8px; text-align: left; }
  .letter-body img { max-width: 100%; height: auto; border-radius: 10px; }
</style>
</head>
<body>
  <article class="letter">
    <h1 class="letter-title">${safeTitle}</h1>
    <div class="letter-rule"></div>
    <div class="letter-body">${contentHtml}</div>
  </article>
</body>
</html>`;
}

export type HtmlCardPayload = {
    /** 已清洗的正文片段（只含静态标签与内联样式） */
    content: string;
    /** 组装好的完整 HTML 文档（供保存 .html 与 iframe 预览） */
    document: string;
    /** 纯文本版本（供复制与列表预览） */
    plainText: string;
    title: string;
};
