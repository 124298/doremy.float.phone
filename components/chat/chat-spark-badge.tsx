"use client";

// 「续火花」徽章：火苗图标 + 连续天数，显示在聊天页顶栏 / 会话列表上。
//
// - 文案与状态全部来自 lib/chat-spark.ts（本地记录），本组件只负责画。
// - 样式走一次性注入的 <style>（不碰全局 chat.css）：淡粉/奶油色，体积小巧，
//   不拦点击、不占布局位置（inline-flex）。
// - 通过 useSyncExternalStore 订阅：收到新消息或跨天后自动刷新。

import { useEffect, useSyncExternalStore } from "react";
import { getChatSparkSnapshotKey, getChatSparkSummary, subscribeChatSpark } from "@/lib/chat-spark";

const STYLE_ID = "chat-spark-badge-style";

const CHAT_SPARK_CSS = `
.chat-spark-badge {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 7px 1px 5px;
  border-radius: 999px;
  border: 1px solid transparent;
  font-size: calc(10.5px * var(--app-text-scale, 1));
  font-weight: 600;
  line-height: 1.55;
  white-space: nowrap;
  vertical-align: middle;
  user-select: none;
  -webkit-user-select: none;
  pointer-events: none;
}
.chat-spark-badge--header { margin-left: 6px; }
.chat-spark-badge--list { flex: 0 0 auto; margin-left: 5px; padding: 0 6px 0 4px; }

.chat-spark-badge[data-state="lit"] {
  color: #b8556a;
  background: linear-gradient(135deg, #fff3f7 0%, #ffe6ee 100%);
  border-color: #f8d5e0;
  box-shadow: 0 1px 6px rgba(214, 128, 150, .18);
}
.chat-spark-badge[data-state="pending"] {
  color: #a89894;
  background: #f7f2ef;
  border-color: #ece3de;
}
.chat-spark-badge[data-state="cold"] {
  color: #bcb1ad;
  background: #f5f1ee;
  border-color: #ebe2de;
}

.chat-spark-icon {
  flex: 0 0 auto;
  display: block;
  width: 12px;
  height: 12px;
  color: #b7aca7;
}
.chat-spark-badge[data-state="lit"] .chat-spark-icon {
  color: #ff8a5c;
  filter: drop-shadow(0 0 3px rgba(255, 138, 92, .45));
  transform-origin: center bottom;
  animation: chat-spark-flicker 2.4s ease-in-out infinite;
}
.chat-spark-badge[data-state="lit"][data-hot="true"] .chat-spark-icon { animation-duration: 1.7s; }
.chat-spark-badge[data-state="pending"] .chat-spark-icon,
.chat-spark-badge[data-state="cold"] .chat-spark-icon { opacity: .55; }

.chat-spark-badge[data-state="lit"][data-level="2"] .chat-spark-icon { width: 13px; height: 13px; }
.chat-spark-badge[data-state="lit"][data-level="3"] .chat-spark-icon { width: 15px; height: 15px; }
.chat-spark-badge[data-state="lit"][data-level="4"] .chat-spark-icon {
  width: 17px;
  height: 17px;
  filter: drop-shadow(0 0 5px rgba(255, 122, 74, .7));
}
.chat-spark-badge[data-state="lit"][data-level="4"] .chat-spark-text { color: #c03f5c; }

@keyframes chat-spark-flicker {
  0%, 100% { transform: scale(1) translateY(0); filter: drop-shadow(0 0 3px rgba(255, 138, 92, .4)); }
  50% { transform: scale(1.12) translateY(-1px); filter: drop-shadow(0 0 6px rgba(255, 138, 92, .75)); }
}

@media (prefers-reduced-motion: reduce) {
  .chat-spark-badge[data-state="lit"] .chat-spark-icon { animation: none; }
}
`;

function ensureSparkStyle(): void {
    if (typeof document === "undefined") return;
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = CHAT_SPARK_CSS;
    document.head.appendChild(style);
}

export type ChatSparkBadgeProps = {
    /** 会话 ID（私聊即对应一个角色） */
    sessionId: string;
    /** header=聊天页顶栏（文案完整）；list=会话列表（文案更短） */
    variant?: "header" | "list";
};

function SparkFlameIcon() {
    return (
        <svg className="chat-spark-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path
                d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"
                fill="currentColor"
                fillOpacity="0.85"
                stroke="currentColor"
                strokeWidth="1.1"
                strokeLinecap="round"
                strokeLinejoin="round"
            />
        </svg>
    );
}

export function ChatSparkBadge({ sessionId, variant = "header" }: ChatSparkBadgeProps) {
    // 订阅：新消息落库、跨天、清记录都会让快照变化 → 徽章自动刷新
    useSyncExternalStore(
        subscribeChatSpark,
        () => getChatSparkSnapshotKey(sessionId, new Date()),
        () => getChatSparkSnapshotKey(sessionId, new Date()),
    );

    useEffect(() => {
        ensureSparkStyle();
    }, []);

    if (!sessionId) return null;

    const summary = getChatSparkSummary(sessionId);
    const label = variant === "list" ? summary.shortText : summary.text;

    return (
        <span
            className={`chat-spark-badge chat-spark-badge--${variant}`}
            data-state={summary.state}
            data-level={summary.level}
            data-hot={summary.streakDays >= 7 ? "true" : "false"}
            title={summary.detail}
            aria-label={summary.detail}
        >
            <SparkFlameIcon />
            <span className="chat-spark-text">{label}</span>
        </span>
    );
}
