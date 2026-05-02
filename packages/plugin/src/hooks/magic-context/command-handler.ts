import type { Database } from "bun:sqlite";
import type { DreamerConfig, SidekickConfig } from "../../config/schema/magic-context";
import {
    type DreamRunResult,
    enqueueDream,
    processDreamQueue,
} from "../../features/magic-context/dreamer";
import { runSidekick } from "../../features/magic-context/sidekick/agent";
import { getCompartments } from "../../features/magic-context/storage";
import type { PluginContext } from "../../plugin/types";
import { sessionLog } from "../../shared";
import { isTuiConnected, pushNotification } from "../../shared/rpc-notifications";
import {
    type PartialRecompRange,
    snapRangeToCompartments,
} from "./compartment-runner-partial-recomp";
import { executeFlush } from "./execute-flush";
import { executeStatus } from "./execute-status";
import type { NotificationParams } from "./send-session-notification";
import { sendUserPrompt } from "./send-session-notification";

/**
 * Track per-session recomp confirmation for Desktop (no dialog available).
 * Stores the timestamp of the first tap and the normalized range argument
 * so switching ranges between taps counts as a new intent requiring fresh
 * confirmation.
 */
interface RecompConfirmation {
    timestamp: number;
    /** Normalized range arg or "" for full recomp. */
    argsKey: string;
}
const recompConfirmationBySession = new Map<string, RecompConfirmation>();
const RECOMP_CONFIRMATION_WINDOW_MS = 60_000;

/** Parse `/ctx-recomp` arguments.
 *
 *  Accepted forms:
 *  - empty / whitespace-only → full recomp
 *  - `<start>-<end>`         → partial recomp with explicit inclusive range
 *
 *  Returns an error object for unparseable or nonsensical inputs. */
export function parseRecompArgs(
    raw: string,
):
    | { kind: "full" }
    | { kind: "partial"; range: PartialRecompRange }
    | { kind: "error"; message: string } {
    const trimmed = raw.trim();
    if (trimmed === "") return { kind: "full" };

    const match = trimmed.match(/^(\d+)\s*-\s*(\d+)$/);
    if (!match) {
        return {
            kind: "error",
            message: `Некорректные аргументы /ctx-recomp: \`${trimmed}\`.\n\nИспользование:\n- \`/ctx-recomp\` — полная пересборка от сообщения 1 до защищённого хвоста\n- \`/ctx-recomp <start>-<end>\` — частичная пересборка диапазона сообщений (например, \`/ctx-recomp 1-11322\`)`,
        };
    }

    const start = Number.parseInt(match[1], 10);
    const end = Number.parseInt(match[2], 10);
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
        return {
            kind: "error",
            message: "Значения диапазона должны быть конечными целыми числами.",
        };
    }
    if (start < 1) {
        return { kind: "error", message: `Начало должно быть >= 1 (получено ${start}).` };
    }
    if (end < start) {
        return {
            kind: "error",
            message: `Конец должен быть >= начала (получено ${start}-${end}).`,
        };
    }

    return { kind: "partial", range: { start, end } };
}

export interface CommandExecuteInput {
    command: string;
    sessionID: string;
    arguments: string;
}

export interface CommandExecuteOutput {
    parts: Array<{ type: string; text?: string }>;
}

const SENTINEL_PREFIX = "__CONTEXT_MANAGEMENT_";

/** Throw sentinel error to prevent OpenCode from forwarding the command to the LLM.
 *  This works in TUI and Desktop. In web mode, the error surfaces as a failure in the
 *  browser UI — that's an OpenCode limitation (no "handled" return path from
 *  command.execute.before). Filed as a known issue. */
function throwSentinel(command: string): never {
    throw new Error(`${SENTINEL_PREFIX}${command.toUpperCase()}_HANDLED__`);
}

/**
 * Execute /ctx-aug: run sidekick to augment the user's prompt with relevant memories,
 * then send the augmented prompt as a real user message.
 */
async function executeAugmentation(
    deps: {
        db: Database;
        sendNotification: (
            sessionId: string,
            text: string,
            params: NotificationParams,
        ) => Promise<void>;
        sidekick?: {
            config: SidekickConfig;
            projectPath: string;
            sessionDirectory?: string;
            client: PluginContext["client"];
        };
    },
    sessionId: string,
    userPrompt: string,
): Promise<never> {
    if (!deps.sidekick?.config) {
        await deps.sendNotification(
            sessionId,
            "## /ctx-aug\n\nSidekick не настроен. Добавьте настройки sidekick в `magic-context.jsonc`, чтобы использовать /ctx-aug.",
            {},
        );
        throwSentinel("CTX-AUG");
    }

    const prompt = userPrompt.trim();
    if (prompt.length === 0) {
        await deps.sendNotification(
            sessionId,
            "## /ctx-aug\n\nИспользование: `/ctx-aug <ваш запрос>`\n\nУкажите запрос, который нужно дополнить контекстом памяти проекта.",
            {},
        );
        throwSentinel("CTX-AUG");
    }

    // Step 1: Show "preparing" notification (hidden from LLM)
    await deps.sendNotification(
        sessionId,
        "Готовлю дополнение контекста... это может занять 2-10 с в зависимости от провайдера sidekick.",
        {},
    );

    // Step 2: Run sidekick
    sessionLog(sessionId, "/ctx-aug: running sidekick");
    const sidekickResult = await runSidekick({
        client: deps.sidekick.client,
        sessionId,
        projectPath: deps.sidekick.projectPath,
        sessionDirectory: deps.sidekick.sessionDirectory,
        userMessage: prompt,
        config: deps.sidekick.config,
    });

    // Step 3: Build augmented prompt
    let augmentedPrompt: string;
    if (sidekickResult) {
        augmentedPrompt = `${prompt}\n\n<sidekick-augmentation>\n${sidekickResult}\n</sidekick-augmentation>`;
        sessionLog(sessionId, `/ctx-aug: sidekick returned ${sidekickResult.length} chars`);
    } else {
        // Sidekick returned nothing — send the prompt as-is with a note
        augmentedPrompt = prompt;
        sessionLog(sessionId, "/ctx-aug: sidekick returned no result, sending prompt as-is");
    }

    // Step 4: Send as a real user prompt (will be processed by the model)
    await sendUserPrompt(deps.sidekick.client, sessionId, augmentedPrompt);

    throwSentinel("CTX-AUG");
}

function summarizeDreamResult(result: DreamRunResult): string {
    const taskLines = result.tasks.map((task: DreamRunResult["tasks"][number]) => {
        const seconds = (task.durationMs / 1000).toFixed(1);
        return task.error
            ? `- ${task.name}: ошибка через ${seconds} с — ${task.error}`
            : `- ${task.name}: завершено за ${seconds} с`;
    });

    return [
        "## /ctx-dream",
        "",
        `Начато: ${new Date(result.startedAt).toISOString()}`,
        `Завершено: ${new Date(result.finishedAt).toISOString()}`,
        `Владелец lease: ${result.holderId}`,
        "",
        "### Задачи",
        ...(taskLines.length > 0 ? taskLines : ["- Задачи не запускались."]),
    ].join("\n");
}

async function executeDreaming(
    deps: {
        db: Database;
        sendNotification: (
            sessionId: string,
            text: string,
            params: NotificationParams,
        ) => Promise<void>;
        dreamer?: {
            config: DreamerConfig;
            projectPath: string;
            client: unknown;
            directory: string;
            executeDream?: (sessionId: string) => Promise<DreamRunResult | null>;
            experimentalUserMemories?: { enabled: boolean; promotionThreshold: number };
            experimentalPinKeyFiles?: {
                enabled: boolean;
                token_budget: number;
                min_reads: number;
            };
        };
    },
    sessionId: string,
): Promise<never> {
    if (!deps.dreamer?.config?.tasks?.length) {
        await deps.sendNotification(
            sessionId,
            "## /ctx-dream\n\nDreamer не настроен для этого проекта.",
            {},
        );
        throwSentinel("CTX-DREAM");
    }

    // dream_queue table is created in initializeDatabase() — no ensureDreamQueueTable needed
    const entry = enqueueDream(deps.db, deps.dreamer.projectPath, "manual");
    if (!entry) {
        await deps.sendNotification(
            sessionId,
            "Dreamer уже поставлен в очередь для этого проекта",
            {},
        );
        throwSentinel("CTX-DREAM");
    }

    await deps.sendNotification(sessionId, "Запускаю dreamer...", {});

    const result = deps.dreamer.executeDream
        ? await deps.dreamer.executeDream(sessionId)
        : await processDreamQueue({
              db: deps.db,
              client: deps.dreamer.client as never,
              tasks: deps.dreamer.config.tasks,
              taskTimeoutMinutes: deps.dreamer.config.task_timeout_minutes,
              maxRuntimeMinutes: deps.dreamer.config.max_runtime_minutes,
              experimentalUserMemories: deps.dreamer.experimentalUserMemories,
              experimentalPinKeyFiles: deps.dreamer.experimentalPinKeyFiles,
          });

    await deps.sendNotification(
        sessionId,
        result
            ? summarizeDreamResult(result)
            : "Dreamer поставлен в очередь, но другой worker уже обрабатывает очередь.",
        {},
    );
    throwSentinel("CTX-DREAM");
}

export function createMagicContextCommandHandler(deps: {
    db: Database;
    protectedTags: number;
    nudgeIntervalTokens?: number;
    executeThresholdPercentage?: number | { default: number; [modelKey: string]: number };
    executeThresholdTokens?: { default?: number; [modelKey: string]: number | undefined };
    historyBudgetPercentage?: number;
    commitClusterTrigger?: { enabled: boolean; min_clusters: number };
    getLiveModelKey?: (sessionId: string) => string | undefined;
    /** Optional live context limit resolver — used for tokens-based threshold display. */
    getContextLimit?: (sessionId: string) => number | undefined;
    onFlush?: (sessionId: string) => void;
    /** Runs /ctx-recomp. When `range` is provided, runs partial recomp over
     *  that range (snapped to enclosing compartment boundaries). When omitted,
     *  runs full recomp from message 1 to the protected tail. */
    executeRecomp?: (
        sessionId: string,
        options?: { range?: PartialRecompRange },
    ) => Promise<string>;
    sendNotification: (
        sessionId: string,
        text: string,
        params: NotificationParams,
    ) => Promise<void>;
    sidekick?: {
        config: SidekickConfig;
        projectPath: string;
        sessionDirectory?: string;
        client: PluginContext["client"];
    };
    dreamer?: {
        config: DreamerConfig;
        projectPath: string;
        client: unknown;
        directory: string;
        executeDream?: (sessionId: string) => Promise<DreamRunResult | null>;
        experimentalUserMemories?: { enabled: boolean; promotionThreshold: number };
        experimentalPinKeyFiles?: {
            enabled: boolean;
            token_budget: number;
            min_reads: number;
        };
    };
}) {
    const isStatusCommand = (command: string): boolean => command === "ctx-status";
    const isFlushCommand = (command: string): boolean => command === "ctx-flush";
    const isRecompCommand = (command: string): boolean => command === "ctx-recomp";
    const isAugCommand = (command: string): boolean => command === "ctx-aug";
    const isDreamCommand = (command: string): boolean => command === "ctx-dream";

    return {
        "command.execute.before": async (
            input: CommandExecuteInput,
            _output: CommandExecuteOutput,
            _params: NotificationParams,
        ): Promise<void> => {
            const isStatus = isStatusCommand(input.command);
            const isFlush = isFlushCommand(input.command);
            const isRecomp = isRecompCommand(input.command);
            const isAug = isAugCommand(input.command);
            const isDream = isDreamCommand(input.command);

            if (!isStatus && !isFlush && !isRecomp && !isAug && !isDream) {
                return;
            }

            const sessionId = input.sessionID;
            let result = "";

            if (isAug) {
                await executeAugmentation(deps, sessionId, input.arguments);
                return; // executeAugmentation throws sentinel internally
            }

            if (isDream) {
                await executeDreaming(deps, sessionId);
                return;
            }

            if (isFlush) {
                result = executeFlush(deps.db, sessionId);
                deps.onFlush?.(sessionId);
            }

            if (isStatus) {
                if (isTuiConnected()) {
                    // In TUI, push an RPC action so the TUI poller shows a native dialog
                    pushNotification("action", { action: "show-status-dialog" }, sessionId);
                    sessionLog(sessionId, "command ctx-status: pushed show-status-dialog to TUI");
                    throwSentinel(input.command);
                }
                const liveModelKey = deps.getLiveModelKey?.(sessionId);
                const liveContextLimit = deps.getContextLimit?.(sessionId);
                const statusOutput = executeStatus(
                    deps.db,
                    sessionId,
                    deps.protectedTags,
                    deps.nudgeIntervalTokens,
                    deps.executeThresholdPercentage,
                    liveModelKey,
                    deps.historyBudgetPercentage,
                    deps.commitClusterTrigger,
                    deps.executeThresholdTokens,
                    liveContextLimit,
                );
                result += result ? `\n\n${statusOutput}` : statusOutput;
            }

            if (isRecomp) {
                const parsedArgs = parseRecompArgs(input.arguments);
                if (parsedArgs.kind === "error") {
                    result = `## Magic Recomp — некорректные аргументы\n\n${parsedArgs.message}`;
                } else if (isTuiConnected()) {
                    // In TUI, push an RPC action so the TUI poller shows a confirmation dialog.
                    // Partial-range args fall through to the full-recomp dialog for now — TUI
                    // range UI is tracked as a phase-2 enhancement; typed args are ignored here.
                    pushNotification("action", { action: "show-recomp-dialog" }, sessionId);
                    sessionLog(sessionId, "command ctx-recomp: pushed show-recomp-dialog to TUI");
                    throwSentinel(input.command);
                } else if (!deps.executeRecomp) {
                    result =
                        "## Magic Recomp\n\n/ctx-recomp недоступен, потому что обработчик recomp не настроен.";
                } else {
                    // Desktop double-tap confirmation (no native dialog available).
                    const argsKey =
                        parsedArgs.kind === "partial"
                            ? `${parsedArgs.range.start}-${parsedArgs.range.end}`
                            : "";
                    const lastConfirmation = recompConfirmationBySession.get(sessionId);
                    const now = Date.now();
                    const confirmationValid =
                        lastConfirmation &&
                        now - lastConfirmation.timestamp < RECOMP_CONFIRMATION_WINDOW_MS &&
                        lastConfirmation.argsKey === argsKey;

                    if (confirmationValid) {
                        // Confirmed — second /ctx-recomp within 60s with same args
                        recompConfirmationBySession.delete(sessionId);
                        if (parsedArgs.kind === "partial") {
                            await deps.sendNotification(
                                sessionId,
                                `## Magic Recomp\n\nЧастичная пересборка запущена для диапазона ${parsedArgs.range.start}-${parsedArgs.range.end}. Сейчас пересобираю соответствующие отсеки (факты не меняются).`,
                                {},
                            );
                            result = await deps.executeRecomp(sessionId, {
                                range: parsedArgs.range,
                            });
                        } else {
                            await deps.sendNotification(
                                sessionId,
                                "## Magic Recomp\n\nПересборка historian запущена. Сейчас пересобираю отсеки и факты из сырой истории сессии.",
                                {},
                            );
                            result = await deps.executeRecomp(sessionId);
                        }
                    } else {
                        // First attempt — show warning
                        recompConfirmationBySession.set(sessionId, {
                            timestamp: now,
                            argsKey,
                        });
                        const compartments = getCompartments(deps.db, sessionId);
                        const compartmentCount = compartments.length;

                        if (parsedArgs.kind === "partial") {
                            // Compute snap preview so the user sees what will actually be replaced.
                            const snap = snapRangeToCompartments(compartments, parsedArgs.range);
                            if ("error" in snap) {
                                // Clear stale confirmation — a snap error is not a pending intent.
                                recompConfirmationBySession.delete(sessionId);
                                result = `## Magic Recomp — ошибка\n\n${snap.error}`;
                            } else {
                                const replaced = snap.rangeCompartments.length;
                                const preserved =
                                    snap.priorCompartments.length + snap.tailCompartments.length;
                                const warningLines = [
                                    "## Требуется подтверждение частичной пересборки",
                                    "",
                                    `Запрошенный диапазон: \`${parsedArgs.range.start}-${parsedArgs.range.end}\``,
                                    `Приведено к границам отсеков: **сообщения ${snap.snapStart}-${snap.snapEnd}**`,
                                    "",
                                    `Будет **пересобрано отсеков: ${replaced}** в приведённом диапазоне.`,
                                    `**Отсеков вне диапазона будет сохранено без изменений: ${preserved}.**`,
                                    "Факты не будут извлекаться заново.",
                                    "",
                                    "Эта операция:",
                                    "- Может занять от нескольких до десятков минут в зависимости от размера диапазона",
                                    "- Использует токены модели historian для каждого фрагмента",
                                    "- Может быть продолжена после прерывания (staging сохраняется при ошибке)",
                                    "",
                                    `**Для подтверждения снова выполните \`/ctx-recomp ${parsedArgs.range.start}-${parsedArgs.range.end}\` в течение 60 секунд.**`,
                                ];
                                result = warningLines.join("\n");
                            }
                        } else {
                            const warningLines = [
                                "## Требуется подтверждение пересборки",
                                "",
                                `Сейчас отсеков: **${compartmentCount}**.`,
                                "Запуск /ctx-recomp **пересоздаст все отсеки и факты** из сырой истории сессии.",
                                "",
                                "Эта операция:",
                                "- Может занять много времени (от минут до часов для длинных сессий)",
                                "- Использует значительный объём токенов модели historian",
                                "- Не может быть корректно прервана после запуска",
                                "",
                                "Совет: чтобы пересобрать только конкретный диапазон сообщений, используйте `/ctx-recomp <start>-<end>` (например, `/ctx-recomp 1-11322`).",
                                "",
                                "**Для подтверждения снова выполните `/ctx-recomp` в течение 60 секунд.**",
                            ];
                            result = warningLines.join("\n");
                        }
                    }
                }
            }

            await deps.sendNotification(sessionId, result, {});
            sessionLog(sessionId, `command ${input.command} handled via command.execute.before`);

            throwSentinel(input.command);
        },
    };
}
