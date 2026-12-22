// lib/chat-spark.ts
//
// 「续火花」小模块（纯本地，不依赖任何后端）。
//
// 规则：
// - 按会话（私聊 = 按角色）记录：当天聊天消息数、最后一次聊天的本地日期、连续互动天数。
// - 当天和某个角色聊过至少 1 句 → 当天算「续上」，连续天数 +1（同一天内继续聊只累加句数）。
// - 昨天聊过、今天还没聊 → 火苗还亮着（今日未续），今天之内聊一句就能接着连。
// - 断了一天（最后聊天日期早于昨天）→ 当前火苗熄灭，连续天数归零，历史最高保留。
// - 火苗大小看「当天消息句数」：1~5 句是小火苗，越多等级越高（1~4 级）。
//
// 数据存 kv-db（IndexedDB + 内存缓存），刷新/重开 App 都还在；
// 只是本地记录，不进提示词、不上传，不影响任何上下文 Token。

import { kvGet, kvSet } from "./kv-db";

export const CHAT_SPARK_STORAGE_KEY = "chat-spark-records-v1";

/** 不计入「说了一句」的消息类型：工具调用/结果、系统指令、记忆写入申请等。 */
const IGNORED_MEDIA_TYPES = new Set([
    "tool_call",
    "tool_result",
    "tool_notice",
    "system_instruction",
    "memory_write_request",
]);

export type ChatSparkRecord = {
    /** 最近一次互动的本地日期（YYYY-MM-DD） */
    lastDate: string;
    /** 当前连续互动天数（以 lastDate 为最后一天） */
    streak: number;
    /** 历史最高连续天数（火苗熄灭后也保留） */
    bestStreak: number;
    /** lastDate 当天的有效聊天消息数 */
    dayCount: number;
    updatedAt: string;
};

export type ChatSparkState =
    /** 今天已续：火苗点亮 */
    | "lit"
    /** 昨天聊过、今天还没聊：火苗还没灭，今天之内聊一句就能接上 */
    | "pending"
    /** 断了（或从未聊过）：火苗熄灭 / 未点燃 */
    | "cold";

export type ChatSparkSummary = {
    state: ChatSparkState;
    /** 当前连续天数（已熄灭时为 0） */
    streakDays: number;
    bestStreak: number;
    todayCount: number;
    /** 0 = 未点燃；1~4 = 火苗由小到大 */
    level: number;
    /** 顶栏用的文案 */
    text: string;
    /** 会话列表用的更短文案 */
    shortText: string;
    /** 悬停/长按提示的完整说明 */
    detail: string;
};

/** 火苗等级阈值：当天消息数达到 thresholds[i] 即升到 i+1 级 */
const LEVEL_THRESHOLDS = [1, 6, 15, 30] as const;

type SparkRecordMap = Record<string, ChatSparkRecord>;

function pad2(value: number): string {
    return value < 10 ? `0${value}` : `${value}`;
}

/** 本地日期键（YYYY-MM-DD）。用本地时间而不是 UTC：跨天要对得上用户的作息。 */
export function chatSparkDateKey(date: Date = new Date()): string {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function shiftDateKey(date: Date, days: number): string {
    return chatSparkDateKey(new Date(date.getFullYear(), date.getMonth(), date.getDate() + days));
}

function normalizeRecord(value: unknown): ChatSparkRecord | null {
    if (!value || typeof value !== "object") return null;
    const item = value as Partial<ChatSparkRecord>;
    const lastDate = typeof item.lastDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(item.lastDate) ? item.lastDate : "";
    if (!lastDate) return null;
    const toCount = (input: unknown): number => {
        const num = typeof input === "number" ? input : Number(input);
        return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
    };
    const streak = Math.max(1, toCount(item.streak));
    return {
        lastDate,
        streak,
        bestStreak: Math.max(streak, toCount(item.bestStreak)),
        dayCount: toCount(item.dayCount),
        updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : new Date().toISOString(),
    };
}

// 解析结果按 kv 原始串缓存：kvGet 是内存读，但整份 JSON.parse 每次渲染都做不划算。
let _cache: SparkRecordMap | null = null;
let _cacheRaw: string | null = null;

function loadRecords(): SparkRecordMap {
    const raw = kvGet(CHAT_SPARK_STORAGE_KEY);
    if (_cache && _cacheRaw === raw) return _cache;
    const parsed: SparkRecordMap = {};
    if (raw) {
        try {
            const value: unknown = JSON.parse(raw);
            if (value && typeof value === "object" && !Array.isArray(value)) {
                for (const [sessionId, record] of Object.entries(value as Record<string, unknown>)) {
                    const normalized = normalizeRecord(record);
                    if (normalized) parsed[sessionId] = normalized;
                }
            }
        } catch {
            // 记录损坏就当没有，下一次互动会重新写入；不能因为一份坏 JSON 让聊天出错
        }
    }
    _cache = parsed;
    _cacheRaw = raw;
    return parsed;
}

// ── 订阅（徽章跨天/收到新消息时自动刷新） ──────────────────

const listeners = new Set<() => void>();
// 浏览器里 window.setInterval 返回 number；不能写 ReturnType<typeof setInterval>
// （在装了 @types/node 的工程里它会被解析成 NodeJS.Timeout，赋值直接类型不兼容）。
let dayTimer: number | null = null;

function notifyChatSpark(): void {
    for (const listener of Array.from(listeners)) {
        try {
            listener();
        } catch {
            // 单个徽章报错不该连累其他徽章
        }
    }
}

export function subscribeChatSpark(listener: () => void): () => void {
    listeners.add(listener);
    if (dayTimer === null && typeof window !== "undefined") {
        // 每分钟对一次日期：过了零点，「今日已续」要自动变成「今日未续」
        dayTimer = window.setInterval(() => notifyChatSpark(), 60_000);
    }
    return () => {
        listeners.delete(listener);
        // 用 !== null 判断而不是真值判断：定时器 id 理论上可以是 0
        if (listeners.size === 0 && dayTimer !== null && typeof window !== "undefined") {
            window.clearInterval(dayTimer);
            dayTimer = null;
        }
    };
}

// ── 写入 ─────────────────────────────────────────

/** 记一次互动（一句消息）。同一天累加句数；跨天推进/重置连续天数。 */
export function recordChatSparkMessage(sessionId: string, at: Date = new Date()): void {
    const id = String(sessionId || "").trim();
    if (!id) return;

    const today = chatSparkDateKey(at);
    const yesterday = shiftDateKey(at, -1);
    const records = loadRecords();
    const previous = records[id];

    let next: ChatSparkRecord;
    if (!previous) {
        next = { lastDate: today, streak: 1, bestStreak: 1, dayCount: 1, updatedAt: at.toISOString() };
    } else if (previous.lastDate === today) {
        next = { ...previous, dayCount: previous.dayCount + 1, updatedAt: at.toISOString() };
    } else if (previous.lastDate === yesterday) {
        const streak = previous.streak + 1;
        next = {
            ...previous,
            lastDate: today,
            streak,
            bestStreak: Math.max(previous.bestStreak, streak),
            dayCount: 1,
            updatedAt: at.toISOString(),
        };
    } else {
        // 断了一天以上（或系统时间被往回调）：从 1 重新开始，历史最高保留
        next = {
            ...previous,
            lastDate: today,
            streak: 1,
            bestStreak: Math.max(previous.bestStreak, 1),
            dayCount: 1,
            updatedAt: at.toISOString(),
        };
    }

    const merged: SparkRecordMap = { ...records, [id]: next };
    _cache = merged;
    const raw = JSON.stringify(merged);
    _cacheRaw = raw;
    kvSet(CHAT_SPARK_STORAGE_KEY, raw);
    notifyChatSpark();
}

/** 从一条聊天消息记账：只认用户/角色发出的真实消息，系统与工具消息不算一句。 */
export function recordChatSparkForMessage(message: {
    sessionId: string;
    role: string;
    mediaType?: string;
    createdAt?: string;
}): void {
    if (message.role !== "user" && message.role !== "assistant") return;
    if (message.mediaType && IGNORED_MEDIA_TYPES.has(message.mediaType)) return;
    const parsed = message.createdAt ? new Date(message.createdAt) : new Date();
    recordChatSparkMessage(message.sessionId, Number.isFinite(parsed.getTime()) ? parsed : new Date());
}

// ── 读取 ─────────────────────────────────────────

function levelForCount(count: number): number {
    let level = 0;
    for (let i = 0; i < LEVEL_THRESHOLDS.length; i += 1) {
        if (count >= LEVEL_THRESHOLDS[i]) level = i + 1;
    }
    return level;
}

/** 取某个会话当前的火花状态（按传入时间判断「今天」）。 */
export function getChatSparkSummary(sessionId: string, now: Date = new Date()): ChatSparkSummary {
    const record = loadRecords()[String(sessionId || "")];
    const today = chatSparkDateKey(now);
    const yesterday = shiftDateKey(now, -1);

    if (!record) {
        return {
            state: "cold",
            streakDays: 0,
            bestStreak: 0,
            todayCount: 0,
            level: 0,
            text: "未点燃",
            shortText: "未点燃",
            detail: "还没续过火花，和 TA 聊一句就点燃",
        };
    }

    if (record.lastDate === today) {
        return {
            state: "lit",
            streakDays: record.streak,
            bestStreak: record.bestStreak,
            todayCount: record.dayCount,
            level: levelForCount(record.dayCount),
            text: `已续 ${record.streak} 天`,
            shortText: `${record.streak} 天`,
            detail: `今日已续 · 连续 ${record.streak} 天 · 今天聊了 ${record.dayCount} 句 · 历史最高 ${record.bestStreak} 天`,
        };
    }

    if (record.lastDate === yesterday) {
        return {
            state: "pending",
            streakDays: record.streak,
            bestStreak: record.bestStreak,
            todayCount: 0,
            level: 0,
            text: "今日未续",
            shortText: "未续",
            detail: `今天还没聊 · 已经连续 ${record.streak} 天，今天说一句就能续上`,
        };
    }

    return {
        state: "cold",
        streakDays: 0,
        bestStreak: record.bestStreak,
        todayCount: 0,
        level: 0,
        text: "火苗已熄灭",
        shortText: "未点燃",
        detail: record.bestStreak > 0
            ? `断了一天，火苗熄灭（历史最高 ${record.bestStreak} 天）`
            : "火苗已熄灭",
    };
}

/**
 * 给 useSyncExternalStore 用的稳定快照字符串：
 * 只要状态/天数/句数/等级没变，返回值就完全相同，React 不会无谓重渲染。
 */
export function getChatSparkSnapshotKey(sessionId: string, now: Date = new Date()): string {
    const summary = getChatSparkSummary(sessionId, now);
    return `${summary.state}|${summary.streakDays}|${summary.todayCount}|${summary.bestStreak}|${summary.level}`;
}

/** 清掉某个会话的火花记录（暂未接 UI，留给「清除记录」类功能用）。 */
export function clearChatSparkRecord(sessionId: string): void {
    const records = loadRecords();
    if (!records[sessionId]) return;
    const merged: SparkRecordMap = { ...records };
    delete merged[sessionId];
    _cache = merged;
    const raw = JSON.stringify(merged);
    _cacheRaw = raw;
    kvSet(CHAT_SPARK_STORAGE_KEY, raw);
    notifyChatSpark();
}
