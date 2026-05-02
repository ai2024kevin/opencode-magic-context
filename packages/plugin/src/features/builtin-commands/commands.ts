import type { BuiltinCommandConfig } from "./types";

export function getMagicContextBuiltinCommands(): BuiltinCommandConfig {
    return {
        "ctx-status": {
            template: "ctx-status",
            description: "Показать статус Magic Context, очередь, TTL кеша и отладочную информацию",
        },
        "ctx-recomp": {
            template: "ctx-recomp",
            description:
                "Пересобрать отсеки и факты из сырой истории без публикации частичных результатов",
        },
        "ctx-flush": {
            template: "ctx-flush",
            description: "Немедленно выполнить все ожидающие операции Magic Context",
        },
        "ctx-aug": {
            template: "ctx-aug",
            description: "Дополнить запрос контекстом памяти проекта через агента sidekick",
        },
        "ctx-dream": {
            template: "ctx-dream",
            description: "Запустить скрытое обслуживание dreamer для этого проекта сейчас",
        },
    };
}
