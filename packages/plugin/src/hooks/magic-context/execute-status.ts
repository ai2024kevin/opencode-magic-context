import type { Database } from "bun:sqlite";
import {
    DEFAULT_EXECUTE_THRESHOLD_PERCENTAGE,
    DEFAULT_NUDGE_INTERVAL_TOKENS,
} from "../../config/schema/magic-context";
import { getCompartments, getSessionFacts } from "../../features/magic-context/compartment-storage";
import { parseCacheTtl } from "../../features/magic-context/scheduler";
import { getPendingOps } from "../../features/magic-context/storage";
import { getOrCreateSessionMeta } from "../../features/magic-context/storage-meta";
import { getTagsBySession } from "../../features/magic-context/storage-tags";
import { getErrorMessage } from "../../shared/error-message";
import { sessionLog } from "../../shared/logger";
import {
    getProactiveCompartmentTriggerPercentage,
    POST_DROP_TARGET_RATIO,
} from "./compartment-trigger";
import { resolveExecuteThresholdDetail } from "./event-resolvers";
import { formatBytes } from "./format-bytes";
import {
    formatRollingNudgeBand,
    getRollingNudgeBand,
    getRollingNudgeIntervalTokens,
} from "./nudge-bands";
import { estimateTokens } from "./read-session-formatting";

function formatExecuteThreshold(
    thresholdPercentage: number,
    mode: "tokens" | "percentage",
    contextLimit: number,
): string {
    if (mode === "tokens" && contextLimit > 0) {
        const tokens = Math.floor((thresholdPercentage / 100) * contextLimit);
        return `${tokens.toLocaleString()} токенов (${thresholdPercentage.toFixed(1)}% из ${contextLimit.toLocaleString()}) [режим токенов]`;
    }
    if (contextLimit > 0) {
        const tokens = Math.floor((thresholdPercentage / 100) * contextLimit);
        return `${thresholdPercentage}% (${tokens.toLocaleString()} из ${contextLimit.toLocaleString()})`;
    }
    return `${thresholdPercentage}%`;
}

export function executeStatus(
    db: Database,
    sessionId: string,
    protectedTags: number,
    nudgeIntervalTokens: number = DEFAULT_NUDGE_INTERVAL_TOKENS,
    executeThresholdPercentageConfig:
        | number
        | { default: number; [modelKey: string]: number } = DEFAULT_EXECUTE_THRESHOLD_PERCENTAGE,
    liveModelKey?: string,
    historyBudgetPercentage?: number,
    commitClusterTrigger?: { enabled: boolean; min_clusters: number },
    executeThresholdTokens?: { default?: number; [modelKey: string]: number | undefined },
    contextLimit?: number,
): string {
    // Single source of truth — resolver tells us both the effective percentage AND
    // which config source won (tokens vs percentage). Previously /ctx-status
    // reimplemented the token-match check here and missed progressive base-model
    // lookup (e.g. `openai/gpt-5.4-fast` → `openai/gpt-5.4`), causing display drift.
    const thresholdDetail = resolveExecuteThresholdDetail(
        executeThresholdPercentageConfig,
        liveModelKey,
        DEFAULT_EXECUTE_THRESHOLD_PERCENTAGE,
        {
            tokensConfig: executeThresholdTokens,
            contextLimit,
            sessionId,
        },
    );
    const executeThresholdPercentage = thresholdDetail.percentage;
    const thresholdMode: "tokens" | "percentage" = thresholdDetail.mode;
    try {
        const meta = getOrCreateSessionMeta(db, sessionId);
        const tags = getTagsBySession(db, sessionId);
        const pendingOps = getPendingOps(db, sessionId);

        const activeTags = tags.filter((t) => t.status === "active");
        const droppedTags = tags.filter((t) => t.status === "dropped");
        const totalBytes = activeTags.reduce((sum, t) => sum + t.byteSize, 0);

        let ttlMs: number;
        try {
            ttlMs = parseCacheTtl(meta.cacheTtl);
        } catch (error) {
            sessionLog(
                sessionId,
                `invalid cache_ttl "${meta.cacheTtl}" in ctx-status; falling back to default 5m`,
                error,
            );
            ttlMs = parseCacheTtl("5m");
        }
        const elapsed = Date.now() - meta.lastResponseTime;
        const remainingMs = Math.max(0, ttlMs - elapsed);
        const cacheExpired = remainingMs === 0 && meta.lastResponseTime > 0;

        const currentBand = getRollingNudgeBand(
            meta.lastContextPercentage,
            executeThresholdPercentage,
        );
        const nudgeInterval = getRollingNudgeIntervalTokens(nudgeIntervalTokens, currentBand);
        const proactiveCompartmentTrigger = getProactiveCompartmentTriggerPercentage(
            executeThresholdPercentage,
        );

        const displayContextLimit =
            contextLimit && contextLimit > 0
                ? contextLimit
                : meta.lastContextPercentage > 0
                  ? Math.round(meta.lastInputTokens / (meta.lastContextPercentage / 100))
                  : 0;

        const lines: string[] = [
            "## Статус Magic Context",
            "",
            `**Сессия:** ${sessionId}`,
            `**Счётчик тегов:** ${meta.counter}`,
            "",
            "### Теги",
            `- Активные: ${activeTags.length} (~${formatBytes(totalBytes)})`,
            `- Сброшенные: ${droppedTags.length}`,
            `- Всего: ${tags.length}`,
            "",
            "### Очередь операций",
            `- Сбросы: ${pendingOps.length}`,
            `- Всего в очереди: ${pendingOps.length}`,
            "",
            ...(meta.lastTransformError
                ? ["### Последняя ошибка преобразования", `- ${meta.lastTransformError}`, ""]
                : []),
            "### TTL кеша",
            `- Настроено: ${meta.cacheTtl}`,
            `- Последний ответ: ${meta.lastResponseTime > 0 ? `${Math.round(elapsed / 1000)} с назад` : "никогда"}`,
            `- Осталось: ${cacheExpired ? "истёк" : `${Math.round(remainingMs / 1000)} с`}`,
            `- Очередь выполнится автоматически: ${cacheExpired ? "да (кеш истёк)" : `когда истечёт TTL или контекст будет >= ${executeThresholdPercentage}%`}`,
            "",
            "### Напоминания о сжатии",
            `- Порог выполнения: ${formatExecuteThreshold(executeThresholdPercentage, thresholdMode, displayContextLimit)}`,
            `- Точка отсчёта: ${meta.lastNudgeTokens.toLocaleString()} токенов`,
            `- Эффективный интервал: ${nudgeInterval.toLocaleString()} токенов`,
            `- Следующее напоминание после: ${(meta.lastNudgeTokens + nudgeInterval).toLocaleString()} токенов`,
            `- Текущий диапазон: ${formatRollingNudgeBand(currentBand)}`,
            `- Последний сработавший диапазон: ${formatRollingNudgeBand(meta.lastNudgeBand)}`,
            `- Последние входные токены: ${meta.lastInputTokens.toLocaleString()} токенов`,
            "",
            `**Защищённые теги:** ${protectedTags}`,
            `**Сессия субагента:** ${meta.isSubagent}`,
        ];

        if (meta.lastContextPercentage > 0 || meta.lastInputTokens > 0) {
            lines.push(
                "",
                "### Использование контекста",
                `- Последний процент: ${meta.lastContextPercentage.toFixed(1)}%`,
                `- Последние входные токены: ${meta.lastInputTokens.toLocaleString()}`,
                `- Определённый лимит контекста: ${displayContextLimit > 0 ? displayContextLimit.toLocaleString() : "неизвестно"}`,
                `- Проактивная оценка отсеков: ${proactiveCompartmentTrigger}%`,
                `- Цель после сброса для historian: ${(executeThresholdPercentage * POST_DROP_TARGET_RATIO).toFixed(0)}% (${executeThresholdPercentage}% * ${POST_DROP_TARGET_RATIO})`,
                `- Триггер кластеров коммитов: ${commitClusterTrigger?.enabled !== false ? `включён (мин. ${commitClusterTrigger?.min_clusters ?? 3} кластера)` : "отключён"}, триггер размера хвоста: > 3x бюджета отсеков`,
            );
        }

        // History Compression section — show current block size vs budget
        const compartments = getCompartments(db, sessionId);
        const facts = getSessionFacts(db, sessionId);
        let historyBlockTokens = 0;
        for (const c of compartments) {
            historyBlockTokens += estimateTokens(
                `<compartment start="${c.startMessage}" end="${c.endMessage}" title="${c.title}">\n${c.content}\n</compartment>\n`,
            );
        }
        for (const f of facts) {
            historyBlockTokens += estimateTokens(`* ${f.content}\n`);
        }

        const budgetTokens =
            historyBudgetPercentage && displayContextLimit > 0
                ? Math.floor(
                      displayContextLimit *
                          (Math.min(executeThresholdPercentage, 80) / 100) *
                          historyBudgetPercentage,
                  )
                : null;
        const budgetUsage = budgetTokens
            ? ((historyBlockTokens / budgetTokens) * 100).toFixed(0)
            : null;

        lines.push(
            "",
            "### Сжатие истории",
            `- Отсеки: ${compartments.length}`,
            `- Факты: ${facts.length}`,
            `- Блок истории: ~${historyBlockTokens.toLocaleString()} токенов`,
            ...(budgetTokens
                ? [
                      `- Бюджет сжатия: ~${budgetTokens.toLocaleString()} токенов (использовано ${budgetUsage}%)`,
                      `- Компрессор запускается: когда блок истории превышает бюджет после запуска historian`,
                  ]
                : [`- Бюджет сжатия: не настроен (history_budget_percentage не задан)`]),
        );

        if (pendingOps.length > 0) {
            lines.push("", "### Операции в очереди");
            for (const op of pendingOps) {
                lines.push(`- §${op.tagId}§ → ${op.operation}`);
            }
        }

        return lines.join("\n");
    } catch (error) {
        sessionLog(sessionId, "ctx-status failed:", error);
        return `Ошибка: не удалось прочитать статус контекста. ${getErrorMessage(error)}`;
    }
}
