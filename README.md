# Feishu Agent Bridge（飞书 → MausBot 桥接服务）

一个本机常驻的小服务：通过飞书官方 `WSClient` 长连接收消息，转给 MausBot（调用本机 `openmausbot` 命令行），再把回复发回同一个飞书话题。不需要公网服务器或内网穿透。

## 工作方式

1. 允许名单里的人在群里 @机器人（或私聊机器人）发一条消息。
2. 服务把它发给 MausBot 的一个**新对话**（`openmausbot send <bot> - --task new`），等待处理完（`openmausbot wait`），然后在原消息下的话题里回一张卡片。
3. 之后在**同一个话题**里回复，会接着同一个 MausBot 对话（`--task <对话 ID>`）。话题和对话的对应关系存在本地文件里，服务重启后照样接得上。
4. MausBot 需要有人批准时，服务回复「请到 MausBot 里批准」，**不会替任何人批准**；批准后回到话题里接着说即可。
5. 命令行出错（没登录、bot 名不对、找不到 `openmausbot`）时，卡片上会写明是哪一步、退出码和排查方向。
6. 不在允许名单里的人发的消息一律忽略，不回复。允许名单为空时，谁的消息都不回。

## 准备

- Node.js 22+ 和 npm。
- 本机装好并登录 `openmausbot` 命令行（`openmausbot bots` 能列出你的 bot）。
- 一个飞书开放平台（或国际版 Lark）的企业自建应用：
  1. 「应用能力」开启 **机器人**。
  2. 「权限管理」开通 `im:message`、`im:message.p2p_msg:readonly`、`im:message.group_at_msg:readonly`、`im:message:send_as_bot`。想在话题里不 @ 也能续聊，再开通「获取群组中所有消息」（`im:message.group_msg`）；不开的话，话题里每条也要 @机器人。
  3. 「事件与回调 → 事件配置」选择 **使用长连接接收事件**，添加 `im.message.receive_v1`。用确认模式或「停止」按钮时，在「回调配置」选择长连接并添加 `card.action.trigger`。
  4. 创建版本并发布。
- 1Password CLI（`op`），以及一个名为 `feishu-bridge` 的 1Password Environment，里面放两个变量：`FEISHU_APP_ID`、`FEISHU_APP_SECRET`。

## 配置

凭据**只从环境变量**读取：`FEISHU_APP_ID`、`FEISHU_APP_SECRET`。配置文件里如果出现 `appId`、`appSecret` 等凭据字段，服务会拒绝启动。

其余设置放在配置文件里，默认路径 `~/.feishu-bridge/config.json`，可用环境变量 `FEISHU_BRIDGE_CONFIG` 指定别的路径。从示例开始：

```sh
mkdir -p ~/.feishu-bridge
cp examples/config.example.json ~/.feishu-bridge/config.json
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `bot` | `""` | 回复用的 MausBot bot 名称或 ID。留空表示**幕僚长**（启动时用 `openmausbot bots` 找到标记为 Chief of Staff 的 bot）。换别的 bot 就填它的名称或 ID。 |
| `allowedOpenIds` | `[]` | 允许和机器人说话的飞书 `open_id` 列表。示例里是空的占位：**为空时谁的消息都不回**，启动日志会警告。`open_id` 可在飞书开放平台的 API 调试台用这个应用查询。 |
| `openmausbotPath` | `"openmausbot"` | `openmausbot` 可执行文件，填命令名（从 `PATH` 找）或完整路径。 |
| `waitTimeout` | `"30m"` | 每条消息最多等 MausBot 多久（`openmausbot wait --timeout`）。超时会提示去 MausBot 里看结果。 |
| `stateFile` | `"~/.feishu-bridge/threads.json"` | 话题 ↔ MausBot 对话的对应表。同一个文件同时只能被一个服务使用。 |
| `domain` | `"feishu"` | `feishu`（飞书）或 `lark`（国际版）。 |

可选环境变量：`FEISHU_BRIDGE_CONFIRM=1` 时，每条消息先发一张确认卡，发起人点「确认」后才转给 MausBot。

## 启动

```sh
npm ci
npm run build
FEISHU_BRIDGE_OP_ENVIRONMENT=<feishu-bridge 这个 Environment 的 ID> examples/start-with-op.sh
```

`examples/start-with-op.sh` 用 `op run --environment` 把两个飞书凭据注入到服务进程的环境变量里，不落盘、不打印。Environment ID 在 1Password 应用的 Developer → View Environments 里复制。

不用 1Password 时，自己导出这两个环境变量后运行 `npm start` 也可以。

启动成功会打印 `Started for bot …`。退出码：启动失败或飞书连接彻底断开时为 1；收到 SIGINT/SIGTERM 正常停止时为 0。

## 开机自启（launchd，可选）

仓库里只放了模板 `examples/feishu-bridge.plist.example`，不会自动安装。需要时自己：

1. 复制到 `~/Library/LaunchAgents/local.feishu-bridge.plist`，把 `__REPO_DIR__`、`__HOME__`、`__OP_ENVIRONMENT_ID__` 换成实际值，按需调整 `PATH`（要能找到 `node`、`op`、`openmausbot`）。
2. 后台进程没法让 1Password 应用弹窗解锁，需要一个只能读 `feishu-bridge` Environment 的服务账号：把它的令牌存进 `~/.feishu-bridge/op-token` 并 `chmod 600`。令牌不要写进 plist 或仓库。
3. 用 `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.feishu-bridge.plist` 加载；日志在 `~/Library/Logs/feishu-bridge.log`。

模板设置为：异常退出（退出码 1）30 秒后自动重启，正常停止（退出码 0）不重启。

## 开发

```sh
npm run typecheck
npm test        # 全部离线：假飞书事件 + 假 openmausbot，不连真实飞书
npm run build   # 生成 dist/feishu-bridge.mjs
```

## 隐私与数据流向

- 飞书/Lark 处理消息和卡片；消息正文交给你本机的 `openmausbot`，由 MausBot 和它用到的模型提供商处理。
- 服务自己只写一个文件：话题 ↔ 对话的对应表（`stateFile`），里面没有消息内容。
- 日志会过滤 App Secret；不要把凭据写进配置文件、仓库或日志。

本项目以 MIT 许可发布。飞书和 Lark 的名称及标识属于各自权利人；本项目不是它们的官方产品。
