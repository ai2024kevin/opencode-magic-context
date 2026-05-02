import type { Database } from "bun:sqlite";
import {
    clearPersistedStickyTurnReminder,
    getPendingOps,
    removePendingOp,
    updateTagStatus,
} from "../../features/magic-context/storage";
import { getErrorMessage } from "../../shared/error-message";
import { sessionLog } from "../../shared/logger";

export function executeFlush(db: Database, sessionId: string): string {
    try {
        const pendingOps = getPendingOps(db, sessionId);

        if (pendingOps.length === 0) {
            return "Нет ожидающих операций для выполнения.";
        }

        let dropped = 0;

        db.transaction(() => {
            for (const op of pendingOps) {
                updateTagStatus(db, sessionId, op.tagId, "dropped");
                removePendingOp(db, sessionId, op.tagId);
                dropped++;
            }
        })();

        const parts: string[] = [];
        if (dropped > 0) parts.push(`сброшено: ${dropped}`);

        if (dropped > 0) {
            clearPersistedStickyTurnReminder(db, sessionId);
        }

        return `Выполнено: ${parts.join(", ")}. Изменения вступят в силу на следующем сообщении.`;
    } catch (error) {
        sessionLog(sessionId, "ctx-flush failed:", error);
        return `Ошибка: не удалось выполнить операции контекста. ${getErrorMessage(error)}`;
    }
}
