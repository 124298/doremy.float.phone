"use client";

// 聊天里的角色 HTML 信件卡片（信封式交互，参考红包卡片的「未拆封 → 收下」流程）。
//
// 交互：
// 1. 气泡里是一张信封卡片：标题 + 来自谁 + 未拆封 / 已收下；点击打开全屏信件弹窗。
// 2. 未收下时弹窗里是信封封面 +「收下信件」按钮；点下后
//    mediaData.status → "received"（写库持久化），聊天流里插入一条系统提示
//    「你已成功接收了…的信件《标题》」。
// 3. 收下后弹窗里是信件正文 + 复制纯文本 / 保存 .html。
//
// 防重复：mediaData.htmlCardReceiptNotice 标记「提示已插过」+ 组件内 ref 守卫 +
// status 已持久化，三处兜底，重复点击 / 组件重挂载都不会再插第二条提示。
//
// 安全边界（与 lib/html-card.ts 配套，两层都不能少）：
// 1. 正文进来之前已在 lib/html-card.ts 洗过一遍（白名单标签 + 白名单内联样式）；
// 2. 这里渲染的 iframe 仍然 sandbox=""（连 allow-scripts 都不给）——即便清洗漏了一处，
//    脚本也不会执行，碰不到宿主页面、IndexedDB 与任何本地数据；
// 3. 保存 / 复制都不经过 iframe，只用本组件手里的纯文本与已组装好的 HTML 字符串。

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, Download, Mail, MailOpen, X } from "lucide-react";
import {
    buildHtmlCardDocument,
    htmlCardToPlainText,
    sanitizeHtmlCardContent,
    sanitizeHtmlCardFileName,
    sanitizeHtmlCardTitle,
} from "@/lib/html-card";
import { pushChatMessage, updateChatMessage, type ChatMessage } from "@/lib/chat-storage";

export type HtmlCardBubbleProps = {
    /** 这条卡片消息（mediaData 里带 htmlCardTitle / htmlCardHtml / status） */
    msg: ChatMessage;
    /** 私聊对象 / 群聊里发消息的角色名（senderName 缺失时的兜底） */
    charName?: string;
    /** 当前用户身份名（用于信封上的署名与系统提示） */
    userName?: string;
    /** 状态写库后把最新消息回传给上层，让气泡立即刷新 */
    onUpdate?: (updated: ChatMessage) => void;
    /**
     * 往聊天流里插一条系统提示（聊天室传入：落库 + 本地列表同步追加）。
     * 缺省时本组件退回自己调 pushChatMessage，保证脱离聊天室单独使用时也能落库。
     */
    onSystemMessage?: (text: string) => void;
};

// 卡片样式随组件注入：信件是独立功能，不该去动全局 chat.css（那个文件被大量气泡共用）。
const HTML_CARD_CSS = `
.chat-html-letter-wrap { display: flex; flex-direction: column; gap: 6px; width: 240px; max-width: 100%; }
.chat-html-letter-card {
  width: 100%; border-radius: 12px; overflow: hidden; cursor: pointer;
  border: 1px solid rgba(243,220,216,.9); background: #fffdfa;
  box-shadow: 0 3px 12px rgba(186,137,137,.18);
  text-align: left; color: inherit;
}
.chat-html-letter-card[data-unread="true"] { animation: chat-html-letter-pulse 1.9s ease-in-out infinite; }
@keyframes chat-html-letter-pulse {
  0%, 100% { box-shadow: 0 3px 12px rgba(186,137,137,.18); }
  50% { box-shadow: 0 0 0 6px rgba(240,168,190,.22); }
}
.chat-html-letter-card-body {
  display: flex; align-items: center; gap: 10px; padding: 12px 14px; min-height: 68px;
  background: linear-gradient(135deg, #ffe9f0 0%, #ffd7e2 100%); color: #8b5263;
}
.chat-html-letter-card[data-received="true"] .chat-html-letter-card-body {
  background: linear-gradient(135deg, #f7f2eb 0%, #efe5d8 100%); color: #8a7763;
}
.chat-html-letter-card-icon {
  flex: 0 0 auto; width: 34px; height: 34px; border-radius: 10px;
  display: inline-flex; align-items: center; justify-content: center;
  background: rgba(255,255,255,.72); color: inherit;
}
.chat-html-letter-card-info { flex: 1 1 auto; min-width: 0; }
.chat-html-letter-card-title {
  display: block;
  font-size: calc(14px * var(--app-text-scale, 1)); font-weight: 600; line-height: 1.35;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.chat-html-letter-card-sub {
  display: block; margin-top: 3px;
  font-size: calc(11px * var(--app-text-scale, 1)); opacity: .72;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.chat-html-letter-card-footer {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 5px 14px; font-size: calc(10.5px * var(--app-text-scale, 1));
  color: #9c8b86; background: #fffdfa; border-top: 1px solid rgba(0,0,0,.04);
}
.chat-html-letter-hint { font-size: calc(10.5px * var(--app-text-scale, 1)); color: #a89a96; padding-left: 2px; }

.chat-html-letter-overlay {
  position: fixed; inset: 0; z-index: 2147483600; padding: 14px;
  background: rgba(38,22,28,.52); display: flex; align-items: center; justify-content: center;
}
.chat-html-letter-panel {
  width: 100%; max-width: 560px; max-height: 92vh; display: flex; flex-direction: column;
  background: #fdf6f1; border-radius: 18px; overflow: hidden;
  box-shadow: 0 20px 60px rgba(0,0,0,.34);
}
.chat-html-letter-head {
  display: flex; align-items: center; gap: 8px; padding: 12px 14px;
  background: #fffdfa; border-bottom: 1px solid rgba(0,0,0,.06); color: #6d514e;
}
.chat-html-letter-head-title {
  flex: 1 1 auto; min-width: 0; font-size: calc(14px * var(--app-text-scale, 1));
  font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.chat-html-letter-close {
  flex: 0 0 auto; border: 0; background: transparent; cursor: pointer;
  color: #8b7b76; padding: 4px; display: inline-flex;
}
.chat-html-letter-body { flex: 1 1 auto; min-height: 0; background: #fdf6f1; }
.chat-html-letter-body iframe { width: 100%; height: 100%; min-height: 52vh; border: 0; display: block; }
.chat-html-letter-actions {
  display: flex; gap: 8px; padding: 12px 14px;
  background: #fffdfa; border-top: 1px solid rgba(0,0,0,.06);
}
.chat-html-letter-cover {
  flex: 1 1 auto; display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 10px; padding: 34px 20px 28px;
  background:
    radial-gradient(120% 90% at 100% 0%, #ffe8ef 0%, rgba(255,232,239,0) 55%),
    radial-gradient(120% 90% at 0% 100%, #fff4e2 0%, rgba(255,244,226,0) 60%),
    #fdf6f1;
}
.chat-html-letter-envelope {
  position: relative; width: 132px; height: 92px; border-radius: 16px;
  display: flex; align-items: center; justify-content: center;
  background: linear-gradient(150deg, #fff7f9, #ffe2ea);
  border: 1px solid #f4d3dc; box-shadow: 0 10px 24px rgba(186,137,137,.22);
  color: #b06a78;
}
.chat-html-letter-envelope::before {
  content: ""; position: absolute; inset: 0; border-radius: 16px; opacity: .7;
  background:
    linear-gradient(135deg, transparent 49.6%, #f2cfd9 49.6%, #f2cfd9 50.4%, transparent 50.4%),
    linear-gradient(45deg, transparent 49.6%, #f2cfd9 49.6%, #f2cfd9 50.4%, transparent 50.4%);
}
.chat-html-letter-cover-title {
  font-size: calc(17px * var(--app-text-scale, 1)); font-weight: 700; color: #8b5263;
  text-align: center; line-height: 1.4; max-width: 100%; word-break: break-word;
}
.chat-html-letter-cover-from { font-size: calc(12px * var(--app-text-scale, 1)); color: #a08a86; }
.chat-html-letter-cover-hint {
  font-size: calc(11px * var(--app-text-scale, 1)); color: #b0a19d; text-align: center; line-height: 1.5;
}
.chat-html-letter-accept { margin-top: 6px; min-width: 168px; }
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

export function HtmlCardBubble({ msg, charName, userName, onUpdate, onSystemMessage }: HtmlCardBubbleProps) {
    // 写库成功/失败都先把这张卡切成「已收下」，避免用户点了没反应
    const [receivedLocally, setReceivedLocally] = useState(false);
    const [modalOpen, setModalOpen] = useState(false);
    const [copied, setCopied] = useState<"plain" | "html" | null>(null);
    const [saveNotice, setSaveNotice] = useState("");
    const acceptGuardRef = useRef(false);

    const rawTitle = msg.mediaData?.htmlCardTitle;
    const rawHtml = msg.mediaData?.htmlCardHtml || "";
    const received = receivedLocally || msg.mediaData?.status === "received";
    const senderIsUser = msg.role === "user";
    const senderName = senderIsUser
        ? (userName || "你")
        : (msg.mediaData?.senderName || msg.senderName || charName || "TA");

    const card = useMemo(() => {
        const title = sanitizeHtmlCardTitle(rawTitle || "未命名信件");
        const content = sanitizeHtmlCardContent(rawHtml);
        return {
            title,
            content,
            documentHtml: buildHtmlCardDocument(title, content),
            plainText: htmlCardToPlainText(content),
        };
    }, [rawTitle, rawHtml]);

    const sizeBytes = useMemo(() => utf8Bytes(card.documentHtml), [card.documentHtml]);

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
                const area = window.document.createElement("textarea");
                area.value = text;
                area.style.position = "fixed";
                area.style.opacity = "0";
                window.document.body.appendChild(area);
                area.select();
                const ok = window.document.execCommand("copy");
                window.document.body.removeChild(area);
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
            const blob = new Blob([card.documentHtml], { type: "text/html;charset=utf-8" });
            const { downloadFile } = await import("@/lib/download-utils");
            await downloadFile(blob, fileName);
            setSaveNotice("已保存");
        } catch {
            // Android WebView 可能直接拦掉 blob 下载：退到「复制全文 + 提示」，不让用户卡死
            const ok = await copyText(card.documentHtml, "html");
            setSaveNotice(ok ? "当前环境不支持直接保存，已改为复制 HTML 源码" : "保存失败，可打开预览后长按选中复制");
        }
    };

    /**
     * 收下信件：
     * 1. status → "received" 写库（updateChatMessage → dbPutMessage → IndexedDB），刷新/重启都在；
     * 2. 气泡就地切成「已收下」（先本地置位，写库失败也不卡阅读）；
     * 3. 聊天流里插一条系统提示，插过一次后打标记，重复点击不会再插。
     */
    const accept = () => {
        if (received || acceptGuardRef.current) return;
        acceptGuardRef.current = true;

        const noticeAlreadySent = msg.mediaData?.htmlCardReceiptNotice === true;
        const nextMediaData: ChatMessage["mediaData"] = {
            ...(msg.mediaData || {}),
            status: "received",
            ...(noticeAlreadySent ? {} : { htmlCardReceiptNotice: true }),
        };
        setReceivedLocally(true);
        let updated: ChatMessage | null = null;
        try {
            updated = updateChatMessage(msg.id, { mediaData: nextMediaData });
        } catch { /* 写库失败也先把界面切过去，不该卡住阅读 */ }
        if (updated) {
            onUpdate?.(updated);
        } else {
            onUpdate?.({ ...msg, mediaData: nextMediaData });
        }

        if (noticeAlreadySent) return;
        const who = userName || "你";
        const notice = senderIsUser
            ? `${who}已成功寄出信件《${card.title}》`
            : `${who}已成功接收了${senderName}的信件《${card.title}》`;
        try {
            if (onSystemMessage) {
                onSystemMessage(notice);
            } else {
                pushChatMessage({
                    sessionId: msg.sessionId,
                    role: "system",
                    content: notice,
                    status: "sent",
                });
            }
        } catch { /* 系统提示写失败不影响阅读这封信 */ }
    };

    const closeModal = () => setModalOpen(false);

    return (
        <div className="chat-html-letter-wrap">
            <style>{HTML_CARD_CSS}</style>
            <div
                className="chat-html-letter-card"
                role="button"
                tabIndex={0}
                data-received={received ? "true" : "false"}
                data-unread={received ? "false" : "true"}
                onClick={(e) => { e.stopPropagation(); setModalOpen(true); }}
                onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setModalOpen(true);
                    }
                }}
            >
                <div className="chat-html-letter-card-body">
                    <span className="chat-html-letter-card-icon" aria-hidden="true">
                        {received ? <MailOpen size={18} /> : <Mail size={18} />}
                    </span>
                    <span className="chat-html-letter-card-info">
                        <span className="chat-html-letter-card-title">《{card.title}》</span>
                        <span className="chat-html-letter-card-sub">
                            {received
                                ? `已收下 · 来自${senderName}`
                                : `${senderName}寄来一封信`}
                        </span>
                    </span>
                </div>
                <div className="chat-html-letter-card-footer">
                    <span>HTML 信件</span>
                    <span>{received ? "已收下" : "未拆封"}</span>
                </div>
            </div>

            {copied && (
                <span className="chat-html-letter-hint">
                    {copied === "plain" ? "已复制纯文本" : "已复制 HTML"}
                </span>
            )}
            {saveNotice && <span className="chat-html-letter-hint">{saveNotice}</span>}

            {modalOpen && typeof window !== "undefined" && createPortal(
                <div
                    className="chat-html-letter-overlay"
                    role="dialog"
                    aria-modal="true"
                    aria-label={`信件：${card.title}`}
                    onClick={(e) => { e.stopPropagation(); if (e.target === e.currentTarget) closeModal(); }}
                >
                    <div className="chat-html-letter-panel" onClick={(e) => e.stopPropagation()}>
                        <div className="chat-html-letter-head">
                            <span aria-hidden="true">{received ? <MailOpen size={17} /> : <Mail size={17} />}</span>
                            <span className="chat-html-letter-head-title">《{card.title}》</span>
                            <button
                                type="button"
                                className="chat-html-letter-close"
                                aria-label="关闭"
                                onClick={closeModal}
                            >
                                <X size={18} />
                            </button>
                        </div>

                        {received ? (
                            <>
                                <div className="chat-html-letter-body">
                                    <iframe
                                        title={`${card.title} · 信件内容`}
                                        sandbox=""
                                        srcDoc={card.documentHtml}
                                    />
                                </div>
                                <div className="chat-html-letter-actions">
                                    <button
                                        type="button"
                                        className="ui-btn ui-btn-outline flex-1"
                                        onClick={() => { void copyText(card.plainText, "plain"); }}
                                    >
                                        {copied === "plain" ? <Check size={15} /> : <Copy size={15} />}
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
                            </>
                        ) : (
                            <div className="chat-html-letter-cover">
                                <div className="chat-html-letter-envelope" aria-hidden="true">
                                    <Mail size={34} strokeWidth={1.6} />
                                </div>
                                <div className="chat-html-letter-cover-title">《{card.title}》</div>
                                <div className="chat-html-letter-cover-from">来自 {senderName}</div>
                                <button
                                    type="button"
                                    className="ui-btn ui-btn-primary chat-html-letter-accept"
                                    onClick={accept}
                                >
                                    收下信件
                                </button>
                                <div className="chat-html-letter-cover-hint">
                                    {formatBytes(sizeBytes)} · 收下后聊天里会留一条接收提示，随时可回看
                                </div>
                            </div>
                        )}
                    </div>
                </div>,
                window.document.body,
            )}
        </div>
    );
}
