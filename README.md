# MokiDown 官方插件目录

在 MokiDown 插件设置中导入[目录地址](https://raw.githubusercontent.com/hhyufan/mokidown-plugins/main/catalog.json)，或从 [packages](./packages) 下载单个 `.mokiplugin.json` 文件并导入。启用前核对权限。

| 插件 | 入口 | 使用条件 |
| --- | --- | --- |
| 增量同步 | [index.ts](plugins/incremental-sync/src/index.ts) | 授权工作区并填写本机端口，远程服务另需密钥 |
| NovelAI V5 提示词工坊 | [index.js](plugins/novelaiv5-prompt/src/index.js) | 打开 `.naiv5` 文件，默认分级上限为 R-15 |

使用同一系统用户启动 [1.12.0 同步服务](https://github.com/hhyufan/incremental-sync/releases/tag/v1.12.0)，在新版 MokiDown 中启用增量同步，填写 `4319` 或 `4320` 即可自动连接。局域网与公网地址仍需访问密钥。

## 从源码运行

Node.js 22.13+，npm。安装时从 [GitHub Release](https://github.com/hhyufan/create-mokidown-plugin/releases/tag/v2.5.0) 获取锁定的 SDK 和 CLI。增量同步使用 TypeScript 和 SDK 装饰器进行依赖注入。NovelAI V5 使用 JavaScript、JSX 与 SDK 组合函数，使用无 DI 的组合模板。

| 示例 | 创建参数 | 代码路径 |
| --- | --- | --- |
| 增量同步 | `-l ts --di` | [控制器](plugins/incremental-sync/src/controllers) → [同步服务](plugins/incremental-sync/src/services) 与 [历史服务](plugins/incremental-sync/src/services/history.service.ts) → [引擎](plugins/incremental-sync/src/domain) |
| NovelAI V5 | `-l js` | [展示策略](plugins/novelaiv5-prompt/src/services/presentation.js) → [视图注册](plugins/novelaiv5-prompt/src/features/preview.jsx) → [编辑操作](plugins/novelaiv5-prompt/src/features/actions.js) → [JSX 组件](plugins/novelaiv5-prompt/src/views/PromptView.jsx) |

```sh
npm ci
npm test
npm run dev -w plugins/incremental-sync
```

也可以运行 `npm run dev -w plugins/novelaiv5-prompt`。将终端输出的本机地址填入 MokiDown 的插件开发设置。[开发教程与在线演示场](https://www.miaogu.xyz/docs/plugins/)

## 更新目录

修改插件时同步更新 manifest.json 和 package.json 中的版本号，运行 `npm test`，一起提交源码、目录和新包。旧包保留供旧目录引用。目录中的摘要按 `canonical-json-v1` 计算，`SHA256SUMS` 则针对实际下载的文件字节。
