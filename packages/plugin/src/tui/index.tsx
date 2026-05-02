/** @jsxImportSource @opentui/solid */
// @ts-nocheck
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { createMemo } from "solid-js"
import type { TuiPlugin, TuiPluginApi, TuiThemeCurrent } from "@opencode-ai/plugin/tui"
import { createSidebarContentSlot } from "./slots/sidebar-content"
import packageJson from "../../package.json"
import { closeRpc, consumeTuiMessages, getCompartmentCount, initRpcClient, loadStatusDetail, requestRecomp, type StatusDetail } from "./data/context-db"
import { detectConflicts } from "../shared/conflict-detector"
import { fixConflicts } from "../shared/conflict-fixer"
import { readJsoncFile } from "../shared/jsonc-parser"
import { getOpenCodeConfigPaths } from "../shared/opencode-config-dir"

const PLUGIN_NAME = "@cortexkit/opencode-magic-context"

function ensureParentDir(filePath: string) {
    mkdirSync(dirname(filePath), { recursive: true })
}

function resolveTuiConfigPath() {
    const configDir = getOpenCodeConfigPaths({ binary: "opencode" }).configDir
    const jsoncPath = join(configDir, "tui.jsonc")
    const jsonPath = join(configDir, "tui.json")

    if (existsSync(jsoncPath)) {
        return jsoncPath
    }

    if (existsSync(jsonPath)) {
        return jsonPath
    }

    return jsonPath
}

function readTuiConfig(filePath: string): Record<string, unknown> | null {
    if (!existsSync(filePath)) {
        return {}
    }

    return readJsoncFile<Record<string, unknown>>(filePath)
}

function hasMagicContextTuiPlugin(): boolean {
    const configPath = resolveTuiConfigPath()
    const config = readTuiConfig(configPath)
    if (!config) {
        return false
    }

    const plugins = Array.isArray(config.plugin)
        ? config.plugin.filter((plugin): plugin is string => typeof plugin === "string")
        : []

    return plugins.some((plugin) => plugin === PLUGIN_NAME || plugin.startsWith(`${PLUGIN_NAME}@`))
}

function addMagicContextTuiPlugin(): { ok: boolean; updated: boolean } {
    const configPath = resolveTuiConfigPath()
    const config = readTuiConfig(configPath)
    if (!config) {
        return { ok: false, updated: false }
    }

    const plugins = Array.isArray(config.plugin)
        ? config.plugin.filter((plugin): plugin is string => typeof plugin === "string")
        : []

    if (plugins.some((plugin) => plugin === PLUGIN_NAME || plugin.startsWith(`${PLUGIN_NAME}@`))) {
        return { ok: true, updated: false }
    }

    plugins.push(PLUGIN_NAME)
    config.plugin = plugins

    ensureParentDir(configPath)
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
    return { ok: true, updated: true }
}

function showConflictDialog(api: TuiPluginApi, directory: string, reasons: string[], conflicts: ReturnType<typeof detectConflicts>["conflicts"]) {
    api.ui.dialog.replace(() => (
            <api.ui.DialogConfirm
            title="Magic Context отключён"
            message={`${reasons.join("\n")}\n\nИсправить эти конфликты автоматически?`}
            onConfirm={() => {
                const actions = fixConflicts(directory, conflicts)
                const actionSummary = actions.length > 0
                    ? actions.map(a => `• ${a}`).join("\n")
                    : "Изменения не требуются"
                // DialogConfirm calls dialog.clear() after onConfirm, so defer the next dialog
                setTimeout(() => {
                    api.ui.dialog.replace(() => (
                        <api.ui.DialogAlert
                            title="Конфигурация исправлена"
                            message={`${actionSummary}\n\nПерезапустите OpenCode, чтобы изменения вступили в силу.`}
                            onConfirm={() => {
                                api.ui.toast({ message: "Перезапустите OpenCode, чтобы включить Magic Context", variant: "warning", duration: 10000 })
                            }}
                        />
                    ))
                }, 50)
            }}
            onCancel={() => {
                api.ui.toast({ message: "Magic Context остаётся отключённым. Запустите: bunx --bun @cortexkit/opencode-magic-context@latest doctor", variant: "warning", duration: 5000 })
            }}
        />
    ))
}

function showTuiSetupDialog(api: TuiPluginApi) {
    api.ui.dialog.replace(() => (
        <api.ui.DialogConfirm
            title="Включить боковую панель Magic Context"
            message={[
                "Magic Context может показывать боковую панель с живой разбивкой контекста,",
                "использованием токенов, статусом historian, количеством записей памяти и информацией dreamer.",
                "",
                "Для этого нужно добавить плагин в конфиг tui.json",
                "(файл настройки TUI-плагинов OpenCode).",
                "",
                "Добавить сейчас?",
            ].join("\n")}
            onConfirm={() => {
                const result = addMagicContextTuiPlugin()
                if (!result.ok) {
                    setTimeout(() => {
                        api.ui.dialog.replace(() => (
                            <api.ui.DialogAlert
                                title="Настройка не удалась"
                                message={'Не удалось автоматически обновить tui.json. Добавьте плагин вручную:\n\n  { "plugin": ["@cortexkit/opencode-magic-context"] }'}
                                onConfirm={() => {
                                    api.ui.toast({ message: "Добавьте плагин в tui.json вручную", variant: "warning", duration: 5000 })
                                }}
                            />
                        ))
                    }, 50)
                    return
                }

                setTimeout(() => {
                    api.ui.dialog.replace(() => (
                        <api.ui.DialogAlert
                            title="Боковая панель включена"
                            message="tui.json обновлён плагином Magic Context.\n\nПерезапустите OpenCode, чтобы увидеть боковую панель."
                            onConfirm={() => {
                                api.ui.toast({ message: "Перезапустите OpenCode, чтобы увидеть боковую панель", variant: "warning", duration: 10000 })
                            }}
                        />
                    ))
                }, 50)
            }}
            onCancel={() => {
                api.ui.toast({ message: "Боковую панель можно добавить позже: bunx --bun @cortexkit/opencode-magic-context@latest doctor", variant: "info", duration: 5000 })
            }}
        />
    ))
}

function fmt(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
    if (n >= 1_000) return `${Math.round(n / 1_000)}K`
    return String(n)
}

function fmtBytes(n: number): string {
    if (n >= 1_048_576) return `${(n / 1_048_576).toFixed(1)} MB`
    if (n >= 1_024) return `${Math.round(n / 1_024)} KB`
    return `${n} B`
}

function relTime(ms: number): string {
    const d = Date.now() - ms
    if (d < 60_000) return "только что"
    if (d < 3_600_000) return `${Math.floor(d / 60_000)} мин назад`
    if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} ч назад`
    return `${Math.floor(d / 86_400_000)} д назад`
}

function getSessionId(api: TuiPluginApi): string | null {
    try {
        const route = api.route.current
        if (route?.name === "session" && route.params?.sessionID) {
            return route.params.sessionID
        }
    } catch {
        // ignore
    }
    return null
}

const R = (props: { t: TuiThemeCurrent; l: string; v: string; fg?: string }) => (
    <box width="100%" flexDirection="row" justifyContent="space-between">
        <text fg={props.t.textMuted}>{props.l}</text>
        <text fg={props.fg ?? props.t.text}>{props.v}</text>
    </box>
)

const StatusDialog = (props: { api: TuiPluginApi; s: StatusDetail }) => {
    const theme = createMemo(() => (props.api as any).theme.current)
    const t = () => theme()
    const s = () => props.s

    const contextLimit = () =>
        s().usagePercentage > 0 ? Math.round(s().inputTokens / (s().usagePercentage / 100)) : 0

    const elapsed = () => (s().lastResponseTime > 0 ? Date.now() - s().lastResponseTime : 0)

    // Token breakdown segments — same colors as sidebar. Kept in sync with
    // slots/sidebar-content.tsx so the status dialog and sidebar read identically.
    const COLORS = {
        // Cool / structured — injected by the plugin into message[0]
        system: "#c084fc",
        compartments: "#60a5fa",
        facts: "#fbbf24",
        memories: "#34d399",
        // Warm / user-facing — chat and tool traffic
        conversation: "#f87171",
        toolCalls: "#fb923c",
        toolDefs: "#f472b6",
    }

    const breakdownSegments = () => {
        const d = s()
        const total = d.inputTokens || 1
        const segs: Array<{ label: string; tokens: number; color: string; detail?: string }> = []

        if (d.systemPromptTokens > 0)
            segs.push({ label: "Система", tokens: d.systemPromptTokens, color: COLORS.system })
        if (d.compartmentTokens > 0)
            segs.push({
                label: "Отсеки",
                tokens: d.compartmentTokens,
                color: COLORS.compartments,
                detail: `(${d.compartmentCount})`,
            })
        if (d.factTokens > 0)
            segs.push({
                label: "Факты",
                tokens: d.factTokens,
                color: COLORS.facts,
                detail: `(${d.factCount})`,
            })
        if (d.memoryTokens > 0)
            segs.push({
                label: "Память",
                tokens: d.memoryTokens,
                color: COLORS.memories,
                detail: `(${d.memoryBlockCount})`,
            })

        if (d.conversationTokens > 0)
            segs.push({ label: "Диалог", tokens: d.conversationTokens, color: COLORS.conversation })
        if (d.toolCallTokens > 0)
            segs.push({ label: "Вызовы tools", tokens: d.toolCallTokens, color: COLORS.toolCalls })
        if (d.toolDefinitionTokens > 0)
            segs.push({ label: "Описания tools", tokens: d.toolDefinitionTokens, color: COLORS.toolDefs })

        return { segs, total }
    }

    const barWidth = 56
    const barSegments = () => {
        const { segs, total } = breakdownSegments()
        if (segs.length === 0) return []

        let widths = segs.map((seg) => Math.max(1, Math.round((seg.tokens / total) * barWidth)))
        let sum = widths.reduce((a, b) => a + b, 0)
        while (sum > barWidth) {
            const maxIdx = widths.indexOf(Math.max(...widths))
            if (widths[maxIdx] > 1) { widths[maxIdx]--; sum-- } else break
        }
        while (sum < barWidth) {
            const maxIdx = widths.indexOf(Math.max(...widths))
            widths[maxIdx]++; sum++
        }

        return segs.map((seg, i) => ({
            chars: "█".repeat(widths[i] || 0),
            color: seg.color,
        }))
    }

    return (
        <box flexDirection="column" width="100%" paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1}>
            {/* Title */}
            <box justifyContent="center" width="100%" marginBottom={1} flexDirection="row" gap={2}>
                <text fg={t().accent}><b>Статус Magic Context</b></text>
                <text fg={t().textMuted}>v{packageJson.version}</text>
            </box>

            {/* Context summary line */}
            <box flexDirection="row" justifyContent="space-between" width="100%">
                <text fg={t().text}>Контекст</text>
                <text fg={s().usagePercentage >= 80 ? t().error : s().usagePercentage >= 65 ? t().warning : t().accent}>
                    <b>{s().usagePercentage.toFixed(1)}%</b> · {fmt(s().inputTokens)} / {contextLimit() > 0 ? fmt(contextLimit()) : "?"} токенов
                </text>
            </box>

            {/* Segmented breakdown bar */}
            <box flexDirection="row">
                {barSegments().map((seg, i) => (
                    <text key={i} fg={seg.color}>{seg.chars}</text>
                ))}
            </box>

            {/* Breakdown legend */}
            <box flexDirection="column">
                {breakdownSegments().segs.map((seg) => {
                    const pct = ((seg.tokens / breakdownSegments().total) * 100).toFixed(1)
                    return (
                        <box key={seg.label} width="100%" flexDirection="row" justifyContent="space-between">
                            <text fg={seg.color}>{seg.label} {seg.detail ?? ""}</text>
                            <text fg={t().textMuted}>{fmt(seg.tokens)} ({pct}%)</text>
                        </box>
                    )
                })}
            </box>

            {/* 2-column layout */}
            <box flexDirection="row" width="100%" marginTop={1} gap={4}>
                {/* Left column */}
                <box flexDirection="column" flexGrow={1} flexBasis={0}>
                    <text fg={t().text}><b>Теги</b></text>
                    <R t={t()} l="Активные" v={`${s().activeTags} (~${fmtBytes(s().activeBytes)})`} />
                    <R t={t()} l="Сброшенные" v={String(s().droppedTags)} />
                    <R t={t()} l="Всего" v={String(s().totalTags)} fg={t().textMuted} />
                    <box marginTop={1}>
                        <text fg={t().text}><b>Очередь операций</b></text>
                    </box>
                    <R t={t()} l="Сбросы" v={String(s().pendingOpsCount)} fg={s().pendingOpsCount > 0 ? t().warning : t().textMuted} />
                    <box marginTop={1}>
                        <text fg={t().text}><b>TTL кеша</b></text>
                    </box>
                    <R t={t()} l="Настроено" v={s().cacheTtl} />
                    <R t={t()} l="Последний ответ" v={s().lastResponseTime > 0 ? `${Math.round(elapsed() / 1000)} с назад` : "никогда"} />
                    <R t={t()} l="Осталось" v={s().cacheExpired ? "истёк" : `${Math.round(s().cacheRemainingMs / 1000)} с`} fg={s().cacheExpired ? t().warning : t().textMuted} />
                    <R t={t()} l="Автовыполнение" v={s().cacheExpired ? "да (истёк)" : `при TTL или ≥${s().executeThreshold}%`} fg={t().textMuted} />
                    <box marginTop={1}>
                        <text fg={t().text}><b>Память</b></text>
                    </box>
                    <R t={t()} l="Активные" v={String(s().memoryCount)} fg={t().accent} />
                    <R t={t()} l="Вставлено" v={String(s().memoryBlockCount)} fg={t().textMuted} />
                </box>
                {/* Right column */}
                <box flexDirection="column" flexGrow={1} flexBasis={0}>
                    <text fg={t().text}><b>Напоминания</b></text>
                    <R t={t()} l="Порог выполнения" v={`${s().executeThreshold}%`} />
                    <R t={t()} l="Точка отсчёта" v={`${fmt(s().lastNudgeTokens)} ток.`} />
                    <R t={t()} l="Интервал" v={`${fmt(s().nudgeInterval)} ток.`} fg={t().textMuted} />
                    <R t={t()} l="Следующее после" v={`${fmt(s().nextNudgeAfter)} ток.`} />
                    {s().lastNudgeBand ? <R t={t()} l="Текущий диапазон" v={s().lastNudgeBand} /> : null}
                    <box marginTop={1}>
                        <text fg={t().text}><b>Детали контекста</b></text>
                    </box>
                    <R t={t()} l="Защищённые теги" v={String(s().protectedTagCount)} fg={t().textMuted} />
                    <R t={t()} l="Субагент" v={s().isSubagent ? "да" : "нет"} fg={t().textMuted} />
                    <box marginTop={1}>
                        <text fg={t().text}><b>Сжатие истории</b></text>
                    </box>
                    <R t={t()} l="Блок истории" v={`~${fmt(s().historyBlockTokens)} ток.`} />
                    {s().compressionBudget != null && (
                        <R t={t()} l="Бюджет" v={`~${fmt(s().compressionBudget!)} ток. (${s().compressionUsage} использовано)`} />
                    )}
                    {s().lastDreamerRunAt && (
                        <R t={t()} l="Dreamer" v={`последний: ${relTime(s().lastDreamerRunAt!)}`} fg={t().textMuted} />
                    )}
                </box>
            </box>

            {/* Error (full width, conditional) */}
            {s().lastTransformError && (
                <box marginTop={1} width="100%">
                    <text fg={t().error}>⚠ {s().lastTransformError}</text>
                </box>
            )}

            {/* Footer */}
            <box marginTop={1} justifyContent="flex-end" width="100%">
                <text fg={t().textMuted}>Esc — закрыть</text>
            </box>
        </box>
    )
}

function getModelKeyFromMessages(api: TuiPluginApi, sessionId: string): string | undefined {
    try {
        const msgs = api.state.session.messages(sessionId)
        // Find the last assistant message with model info
        // AssistantMessage has providerID/modelID as top-level fields
        // UserMessage has model: { providerID, modelID }
        for (let i = msgs.length - 1; i >= 0; i--) {
            const msg = msgs[i] as Record<string, unknown>
            if (msg.role === "assistant" && msg.providerID && msg.modelID) {
                return `${msg.providerID}/${msg.modelID}`
            }
            if (msg.role === "user") {
                const model = msg.model as Record<string, unknown> | undefined
                if (model?.providerID && model?.modelID) {
                    return `${model.providerID}/${model.modelID}`
                }
            }
        }
    } catch {
        // messages not available
    }
    return undefined
}

function showRecompDialog(api: TuiPluginApi) {
    const sessionId = getSessionId(api)
    if (!sessionId) {
        api.ui.toast({ message: "Нет активной сессии", variant: "warning" })
        return
    }

    void getCompartmentCount(sessionId).then((count) => {
        api.ui.dialog.replace(() => (
            <api.ui.DialogConfirm
                title="Подтверждение пересборки"
                message={[
                    `Сейчас отсеков: ${count}.`,
                    "",
                    "Пересборка заново создаст все отсеки и факты из сырой истории.",
                    "Это может занять много времени и использовать значительный объём токенов.",
                    "",
                    "Продолжить?",
                ].join("\n")}
                onConfirm={() => {
                    void requestRecomp(sessionId)
                    api.ui.toast({ message: "Пересборка запрошена — historian скоро запустится", variant: "info", duration: 5000 })
                }}
                onCancel={() => {
                    api.ui.toast({ message: "Пересборка отменена", variant: "info", duration: 3000 })
                }}
            />
        ))
    })
}

function showStatusDialog(api: TuiPluginApi) {
    const sessionId = getSessionId(api)
    if (!sessionId) {
        api.ui.toast({ message: "Нет активной сессии", variant: "warning" })
        return
    }

    const directory = api.state.path.directory ?? ""
    const modelKey = getModelKeyFromMessages(api, sessionId)
    void loadStatusDetail(sessionId, directory, modelKey).then((detail) => {
        api.ui.dialog.replace(() => <StatusDialog api={api} s={detail} />)
    })
}

const tui: TuiPlugin = async (api, _options, meta) => {
    // Initialize RPC client for server communication
    const directory = api.state.path.directory ?? ""
    initRpcClient(directory)

    // Register sidebar slot
    api.slots.register(createSidebarContentSlot(api))

    // Register TUI command palette entries (no slash field — slash commands
    // are registered server-side so there's only one /ctx-* registration).
    // The server detects TUI mode and sends dialog requests via RPC instead
    // of sendIgnoredMessage.
    api.command.register(() => [
        {
            title: "Magic Context: статус",
            value: "magic-context.status",
            category: "Magic Context",
            onSelect() {
                showStatusDialog(api)
            },
        },
        {
            title: "Magic Context: пересборка",
            value: "magic-context.recomp",
            category: "Magic Context",
            onSelect() {
                showRecompDialog(api)
            },
        },
    ])

    // Poll for server→TUI messages: toasts and dialog requests.
    // Single poller because consumeTuiMessages() is destructive (deletes consumed rows).
    const messagePoller = setInterval(() => {
        void consumeTuiMessages().then((messages) => {
            for (const msg of messages) {
                if (msg.type === "toast") {
                    const p = msg.payload
                    api.ui.toast({
                        message: String(p.message ?? ""),
                        variant: (p.variant as "info" | "warning" | "error" | "success") ?? "info",
                        duration: typeof p.duration === "number" ? p.duration : 5000,
                    })
                } else if (msg.type === "action") {
                    const action = msg.payload?.action
                    if (action === "show-status-dialog") {
                        showStatusDialog(api)
                    } else if (action === "show-recomp-dialog") {
                        showRecompDialog(api)
                    }
                }
            }
        }).catch(() => {
            // Intentional: message polling should never crash the TUI
        })
    }, 500)

    // Clean up on dispose
    api.lifecycle.onDispose(() => {
        clearInterval(messagePoller)
        closeRpc()
    })

    const conflictResult = detectConflicts(directory)
    if (conflictResult.hasConflict) {
        showConflictDialog(api, directory, conflictResult.reasons, conflictResult.conflicts)
        return
    }

    // Note: if TUI plugin is loaded, tui.json already has our entry.
    // But if the user added it manually and later removes it, or if they
    // use setup/doctor which handles tui.json, this code is already running.
}

const id = "opencode-magic-context"

export default {
    id,
    tui,
}
