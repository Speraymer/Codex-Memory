# 来源与版权

本插件采用 MIT 许可，完整条款见 `LICENSE`。

`plugins/global-memory/runtime/core.mjs`、`source.mjs` 共享自 `Speraymer/dsh-yu-memory`，版权为 Copyright (c) 2026 Speraymer。Codex 适配层提供 SQLite 事务、消息证据、项目路由、原生 hooks 和 MCP 工具。共享文件的修改仍保留 MIT 许可。

`runtime/词典.txt`、`runtime/词频.txt` 来自 DSH 插件的数据资产，其原始数据为 [jieba](https://github.com/fxsjy/jieba) 的 `extra_dict/dict.txt.small`。原版权为 Copyright (c) 2013 Sun Junyi，MIT 许可。词条及词频资产的处理说明和完整许可逐字保存在 `词典-来源.txt`，安装包内另附 `plugins/global-memory/licenses/词典-来源.txt`。

DSH 上游附带的 Yuuyuko 与 Xia Chen 两份 MIT 声明完整保存在 `licenses/DSH-UPSTREAM-NOTICE.md`，插件子目录同样携带该文件。这些声明保留上游原文；原文中的 `lib/词典-来源.txt` 在本包对应上述词典来源文件。

Node.js、SQLite 和 Codex 是运行环境，不包含在此插件发布包中。本插件不包含用户记忆库、历史聊天、凭据或第三层记忆图。
