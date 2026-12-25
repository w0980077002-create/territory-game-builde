# TERRITORY

@AGENTS.md

Общие правила для Claude и Codex живут только в `AGENTS.md`. Здесь — только то, что относится к Claude Code.

- Очередь: Issue #567. Взять и довести задачу — навык `next-task`, выпустить — навык `release`.
- Роли: `reviewer` проверяет рискованные изменения, `worker` делает независимый пакет в отдельной копии. Параллельно — только непересекающиеся файлы.
- `.claude/hooks/guard.mjs` не пропускает секреты, прямой push в `main` и `--no-verify`. Не обходить: исправить причину.
- Запуск и карта кода: [docs/DEVELOPMENT_RU.md](docs/DEVELOPMENT_RU.md).
