---
"@rfkit/json-rpc-websocket": patch
---

将静态检查与格式化工具链从 Biome 迁移至 `oxlint` + `oxfmt`，解除 `vite` / `@changesets/cli` 精确版本锁定，并将 `git diff --check`、静态检查、格式检查及类型与运行时验证统一纳入 `validate` / `validate:release` 门禁。