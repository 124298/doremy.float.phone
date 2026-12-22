"use client";

// 聊天里的角色 HTML 信件 / 日记卡片。
//
// 安全边界（与 lib/html-card.ts 配套，两层都不能少）：
// 1. 进来之前正文已在 lib/html-card.ts 洗过一遍（白名单标签 + 白名单内联样式）；
// 2. 这里渲染的 iframe 仍然 sandbox=""（连 allow-scripts 都不给）——即便清洗漏了一处，
//    脚本也不会执行，碰不到宿主页面、IndexedDB 与任何本地数据。
// 3. 保存 / 复制都不经过 iframe，只用本组件手里的纯文本与已组装好的 HTML 字符串。

import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Copy, Download, FileText, X } from "lucide-react";
import {
    buildHtmlCardDocument,
    htmlCardToPlainText,
    sanitizeHtmlCardContent,
    sanitizeHtmlCardFileName,
    sanitizeHtmlCardTitle,
} from "@/lib/html-card";

export type HtmlCardBubbleProps = {
    /** 卡片标题（角色给的信件/日记名字） */
    title: string;
    /** 角色产出的正文 HTML（未清洗，交给本组件清洗） */
    html: string;
    /** 气泡内是否默认展开（默认折叠：只有一行标题，点开才看正文） */
    defaultExpanded?: boolean;
};

// 卡片气泡的样式直接随组件注入：卡片是独立功能，不该去动全局 chat.css
// （那个文件被大量聊天组件共用，改它会牵连到别的气泡）。
const HTML_CARD_CSS = `
.chat-html-card-wrap { display: flex; flex-direction: column; gap: 8px; max-width: min(320px, 100%); }
.chat-html-card {
  display: flex; align-items: center; gap: 10px;
  padding: 10px 12px; border-radius: 14px;
  background: #fffaf7; border: 1px solid #f3dcd8;
  box-shadow: 0 2px 10px rgba(186,137,137,.14);
  text-align: left; width: 100%; color: #4a3b3a;
}
.chat-html-card-icon {
  flex: 0 0 auto; width: 32px; height: 32px; border-radius: 10px;
  display: inline-flex; align-items: center; justify-content: center;
  background: #ffeef2; color: #b06a78;
}
.chat-html-card-info { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.chat-html-card-title {
  font-size: calc(13.5px * var(--app-text-scale, 1)); font-weight: 600;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.chat-html-card-meta { font-size: calc(10.5px * var(--app-text-scale, 1)); opacity: .6; }
.chat-html-card-open {
  flex: 0 0 auto; border: 0; border-radius: 999px; cursor: pointer;
  padding: 5px 10px; font-size: calc(11px * var(--app-text-scale, 1));
  background: #ffe3ea; color: #b06a78;
}
.chat-html-card-inline {
  border-radius: 14px; overflow: hidden; border: 1px solid #f3dcd8; background: #fffdfa;
}
.chat-html-card-inline iframe { width: 100%; height: 280px; border: 0; display: block; background: #fffdfa; }
.chat-html-card-hint { font-size: calc(10.5px * var(--app-text-scale, 1)); opacity: .65; padding-left: 2px; }
.chat-html-card-modal {
  position: fixed; inset: 0; z-index: 2147483600;
  background: rgba(0,0,0,.5); display: flex; align-items: center; justify-content: center; padding: 14px;
}
.chat-html-card-modal-panel {
  width: 100%; max-width: 560px; max-height: 92vh; display: flex; flex-direction: column;
  background: var(--c-page-body-bg, #f1f2f6); border-radius: 18px; overflow: hidden;
  box-shadow: 0 18px 50px rgba(0,0,0,.3);
}
.chat-html-card-modal-head {
  display: flex; align-items: center; justify-content: space-between;
  gap: 10px; padding: 12px 14px; border-bottom: 1px solid rgba(0,0,0,.06);
}
.chat-html-card-modal-title {
  font-size: calc(14px * var(--app-text-scale, 1)); font-weight: 700;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.chat-html-card-modal-close {
  border: 0; background: transparent; cursor: pointer; color: inherit; opacity: .6; padding: 4px;
}
.chat-html-card-modal-body { flex: 1 1 auto; min-height: 0; background: #fdf6f1; }
.chat-html-card-modal-body iframe { width: 100%; height: 100%; min-height: 46vh; border: 0; display: block; }
.chat-html-card-modal-actions { display: flex; gap: 8px; padding: 12px 14px; border-top: 1px solid rgba(0,0,0,.06); }
`;

function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** UTF-8 字节数：中文一个字 3 字节，不能用 String.length 冒充文件大小。 */
function utf8Bytes(text: string): number {
    try {
        return new TextEncoder().encode(text).length;
    } catch {
        return text.length * 3;
    }
}

export function HtmlCardBubble({ title, html, defaultExpanded = false }: HtmlCardBubbleProps) {
    const [expanded, setExpanded] = useState(defaultExpanded);
    const [modalOpen, setModalOpen] = useState(false);
    const [copied, setCopied] = useState<"plain" | "html" | null>(null);
    const [saveNotice, setSaveNotice] = useState("");

    const card = useMemo(() => {
        const safeTitle = sanitizeHtmlCardTitle(title);
        const content = sanitizeHtmlCardContent(html);
        const document = buildHtmlCardDocument(safeTitle, content);
        const plainText = htmlCardToPlainText(content);
        return { title: safeTitle, content, document, plainText };
    }, [title, html]);

    const sizeBytes = useMemo(() => utf8Bytes(card.document), [card.document]);

    useEffect(() => {
        if (!copied) return;
        const timer = window.setTimeout(() => setCopied(null), 1800);
        return () => window.clearTimeout(timer);
    }, [copied]);

    useEffect(() => {
        if (!saveNotice) return;
        const timer = window.setTimeout(() => setSaveNotice(""), 2600);
        return () => window.clearTimeout(timer);
    }, [saveNotice]);

    const copyText = async (text: string, kind: "plain" | "html") => {
        try {
            await navigator.clipboard.writeText(text);
            setCopied(kind);
            return true;
        } catch {
            // WebView 有时禁用异步剪贴板：退回 execCommand 兜底
            try {
                const area = document.createElement("textarea");
                area.value = text;
                area.style.position = "fixed";
                area.style.opacity = "0";
                document.body.appendChild(area);
                area.select();
                const ok = document.execCommand("copy");
                document.body.removeChild(area);
                if (ok) setCopied(kind);
                return ok;
            } catch {
                return false;
            }
        }
    };

    const saveFile = async () => {
        const fileName = sanitizeHtmlCardFileName(card.title);
        try {
            const blob = new Blob([card.document], { type: "text/html;charset=utf-8" });
            const { downloadFile } = await import("@/lib/download-utils");
            await downloadFile(blob, fileName);
            setSaveNotice("已保存");
        } catch {
            // Android WebView 可能直接拦掉 blob 下载：退到"复制全文 + 提示"，不让用户卡死
            const ok = await copyText(card.document, "html");
            setSaveNotice(ok ? "当前环境不支持直接保存，已改为复制 HTML 源码" : "保存失败，可展开预览后长按选中复制");
        }
    };

    const previewSrcDoc = card.document;

    return (
        <div className="chat-html-card-wrap">
            <style>{HTML_CARD_CSS}</style>
            <div
                className="chat-html-card"
                role="button"
                tabIndex={0}
                onClick={(e) => { e.stopPropagation(); setExpanded(v => !v); }}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setExpanded(v => !v); } }}
                style={{ cursor: "pointer" }}
            >
                <span className="chat-html-card-icon" aria-hidden="true">
                    <FileText size={16} />
                </span>
                <span className="chat-html-card-info">
                    <span className="chat-html-card-title">{card.title}</span>
                    <span className="chat-html-card-meta">HTML 卡片 · {formatBytes(sizeBytes)}</span>
                </span>
                <button
                    type="button"
                    className="chat-html-card-open"
                    onClick={(e) => { e.stopPropagation(); setModalOpen(true); }}
                >
                    展开预览
                </button>
            </div>

            {expanded && (
                <div className="chat-html-card-inline">
                    <iframe
                        title={`${card.title} · 预览`}
                        sandbox=""
                        srcDoc={previewSrcDoc}
                        scrolling="yes"
                    />
                </div>
            )}

            {copied && <span className="chat-html-card-hint">{copied === "plain" ? "已复制纯文本" : "已复制 HTML"}</span>}
            {saveNotice && <span className="chat-html-card-hint">{saveNotice}</span>}

            {modalOpen && typeof document !== "undefined" && createPortal(
                <div
                    className="chat-html-card-modal"
                    role="dialog"
                    aria-modal="true"
                    aria-label={`${card.title} 预览`}
                    onClick={(e) => { e.stopPropagation(); if (e.target === e.currentTarget) setModalOpen(false); }}
                >
                    <div className="chat-html-card-modal-panel">
                        <div className="chat-html-card-modal-head">
                            <span className="chat-html-card-modal-title">{card.title}</span>
                            <button
                                type="button"
                                className="chat-html-card-modal-close"
                                aria-label="关闭"
                                onClick={() => setModalOpen(false)}
                            >
                                <X size={18} />
                            </button>
                        </div>
                        <div className="chat-html-card-modal-body">
                            <iframe
                                title={`${card.title} · 全屏预览`}
                                sandbox=""
                                srcDoc={previewSrcDoc}
                                scrolling="yes"
                            />
                        </div>
                        <div className="chat-html-card-modal-actions">
                            <button
                                type="button"
                                className="ui-btn ui-btn-outline flex-1"
                                onClick={() => { void copyText(card.plainText, "plain"); }}
                            >
                                <Copy size={15} />
                                {copied === "plain" ? "已复制" : "复制纯文本"}
                            </button>
                            <button
                                type="button"
                                className="ui-btn ui-btn-primary flex-1"
                                onClick={() => { void saveFile(); }}
                            >
                                <Download size={15} />
                                {saveNotice ? saveNotice : "保存 .html"}
                            </button>
                        </div>
                    </div>
                </div>,
                document.body,
            )}
        </div>
    );
}
