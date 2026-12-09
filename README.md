# Feishu Agent Bridge（飞书 → MausBot 桥接服务）

一个本机常驻的小服务：通过飞书官方 `WSClient` 长连接收消息，转给 MausBot（调用本机 `openmausbot` 命令行），再把回复发回同一个飞书话题。不需要公网服务器或内网穿透。

## 工作方式

1. 允许名单里的人在群里 @机器人（或私聊机器人）发一条消息。
2. 服务先在原消息下的话题里发一张「处理中」卡片，同时把消息发给 MausBot 的一个**新对话**（`openmausbot send <bot> - --task new`），等它处理完（`openmausbot wait`）后，把回复**更新到这张卡片上**。
3. 之后在**同一个飞书话题**里回复，会接着同一个 MausBot 对话（`--task <对话 ID>`）。话题以飞书返回的话题号（`thread_id`）为准；话题号和对话的对应关系存在本地文件里，服务重启后照样接得上。
   - 不在话题里的消息算新的开头：普通群里的引用回复（没有话题）、私聊里话题外的新消息，都会另开一个对话，群里仍需 @机器人。
   - 同一个话题里上一条还没处理完（包括新对话还在建立）时，新消息会排队，回一句「已排队」，等上一条结束后按顺序接着发给同一个对话，不会另开对话。队列只存在当前进程里，不写盘：服务正常停止（SIGTERM/SIGINT，包括重启）时，还没发出的每条排队消息不会再发给 MausBot，服务会尝试在原话题发送提示「桥正在停止（重启），这条没有送到 MausBot，请稍后重发」，需要发送者重发；进程被强杀或崩溃时来不及提示，排队消息会直接丢失。
   - 话题和对话的对应没能写进状态文件（比如 `stateFile` 所在目录不能写入）时，卡片会报错并写明对话 ID；在存好之前，这个话题里的新消息不会发给 MausBot，也不会另开对话。修好目录权限后在话题里再发一条即可接上。
   - 第一条消息发送结果不明时，会在原话题提示待核对，不会另开新对话。
4. MausBot 需要有人批准时，服务回复「请到 MausBot 里批准」，**不会替任何人批准**；批准后回到话题里接着说即可。
5. 命令行出错（没登录、bot 名不对、找不到 `openmausbot`）时，卡片上会写明是哪一步、退出码和排查方向。日志只记命令阶段、退出码和错误类别，不记命令输出和消息内容。
6. 发起人可以点卡片上的「停止」：服务**不再等这条回复**（卡片显示「已停止等待回复」），但 MausBot 里的任务可能还在继续，结果可以到 MausBot 里查看。
7. 不在允许名单里的人发的消息一律忽略，不回复。允许名单为空时，谁的消息都不回。

## 准备

- Node.js 22+ 和 npm。
- 本机装好并登录 `openmausbot` 命令行（`openmausbot bots` 能列出你的 bot）。
- 一个飞书开放平台（或国际版 Lark）的企业自建应用：
  1. 「应用能力」开启 **机器人**。
  2. 「权限管理」开通 `im:message`、`im:message.p2p_msg:readonly`、`im:message.group_at_msg:readonly`、`im:message:send_as_bot`。想在群的话题里不 @ 也能续聊，再开通 `im:message.group_msg`（权限名「获取群组中所有消息」）；不开的话，话题里每条也要 @机器人。
  3. 「事件与回调 → 事件配置」选择 **使用长连接接收事件**，添加 `im.message.receive_v1`。用确认模式或「停止」按钮时，在「回调配置」选择长连接并添加 `card.action.trigger`。
  4. 创建版本并发布。
- 1Password CLI（`op`），以及下面两种存放飞书凭据的方式之一（`FEISHU_APP_ID`、`FEISHU_APP_SECRET`）：
  - 一个名为 `feishu-bridge` 的 1Password Environment，里面放这两个变量；
  - 或者普通 1Password 条目里的两个字段，启动时用 `op://` 引用取出。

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

### 从旧版环境变量迁移

旧版用环境变量的两项设置，服务**已不再读取**，要搬进配置文件：

| 旧环境变量 | 配置文件字段 | 例子 |
|---|---|---|
| `FEISHU_BRIDGE_ALLOWED_OPEN_IDS=ou_a,ou_b`（逗号分隔） | `allowedOpenIds` | `"allowedOpenIds": ["ou_a", "ou_b"]` |
| `FEISHU_DOMAIN=lark` | `domain` | `"domain": "lark"`（不写就是 `"feishu"`） |

搬好后把这两个旧变量从启动环境（shell 配置、plist 等）里删掉，免得以为还在生效。允许名单只按配置文件算：没搬过去的话，配置里的 `allowedOpenIds` 为空，谁的消息都不回。

## 启动

先构建：

```sh
npm ci
npm run build
```

再用 `examples/start-with-op.sh` 启动。它用 `op run` 把两个飞书凭据注入到服务进程的环境变量里，不落盘、不打印。凭据来源二选一，用下面其中一个环境变量指定：

| 环境变量 | 凭据来源 | 实际执行 |
|---|---|---|
| `FEISHU_BRIDGE_OP_ENVIRONMENT` | 1Password Environment | `op run --environment <ID> -- node dist/feishu-bridge.mjs` |
| `FEISHU_BRIDGE_OP_ENV_FILE` | 只含 `op://` 引用的 env 文件 | `op run --env-file <文件> -- node dist/feishu-bridge.mjs` |

**两个都设了，脚本直接报错退出，不会挑一个用**；两个都没设，也报错并列出这两种用法。`FEISHU_BRIDGE_OP_ENV_FILE` 指向的文件不存在或读不了时，同样报错退出。

凭据只认选定的这个来源：脚本会先清掉当前 shell 里已有的 `FEISHU_APP_ID` / `FEISHU_APP_SECRET`，来源里缺哪项，服务就报缺哪项并拒绝启动，不会用上旧应用的凭据。

### 用法一：1Password Environment

设置 `feishu-bridge` 这个 Environment 的 ID（在 1Password 应用的 Developer → View Environments 里复制，替换单引号里的文字，**保留单引号**），然后启动：

```sh
export FEISHU_BRIDGE_OP_ENVIRONMENT='粘贴 Environment ID'
examples/start-with-op.sh
```

### 用法二：1Password 条目的 op:// 引用

建一个 env 文件（例如 `~/.feishu-bridge/op.env`），**只写 `op://` 引用，不写真实值**。把 `<Vault>`、`<item>`、`<field>` 换成你放飞书凭据的保险库、条目和字段名（可在 1Password 里对字段点「Copy Secret Reference」得到完整引用）：

```dotenv
FEISHU_APP_ID=op://<Vault>/<item>/<field>
FEISHU_APP_SECRET=op://<Vault>/<item>/<field>
```

```sh
chmod 600 ~/.feishu-bridge/op.env
export FEISHU_BRIDGE_OP_ENV_FILE="$HOME/.feishu-bridge/op.env"
examples/start-with-op.sh
```

文件里只有引用，真实值由 `op run` 在启动时从 1Password 读出，只进服务进程的环境变量。

不用 1Password 时，自己导出这两个环境变量后运行 `npm start` 也可以。

启动成功会打印 `Started for bot …`。退出码：启动失败或飞书连接彻底断开时为 1；收到 SIGINT/SIGTERM 正常停止时为 0。

## 开机自启（launchd，可选）

仓库里只放了模板 `examples/feishu-bridge.plist.example`，不会自动安装。**是否安装由 Kinso 决定**；本仓库和代为干活的 agent 都不会自行安装或加载它。

模板的行为（加载前先看清）：

- **加载即启动**：模板设了 `RunAtLoad`，`launchctl bootstrap` 加载的那一刻服务就会启动并连上飞书，之后每次登录也会自动启动。
- **非零退出会被重启**：`KeepAlive` 里 `SuccessfulExit=false`，启动失败、飞书连接断开等非零退出都会被 launchd 重新拉起；收到 SIGINT/SIGTERM 正常停止（退出码 0）不重启。
- **30 秒是启动节流间隔**（`ThrottleInterval`）：launchd 两次启动之间至少隔 30 秒。不是「退出后固定等 30 秒」：上次启动已超过 30 秒就会立即重启，刚启动就失败的会等到满 30 秒再拉起。启动失败的配置会这样每 30 秒左右重试一次，直到修好或卸载。

决定安装时：

1. 复制到 `~/Library/LaunchAgents/local.feishu-bridge.plist`，把 `__REPO_DIR__`、`__HOME__`、`__OP_ENVIRONMENT_ID__` 换成实际值，按需调整 `PATH`（要能找到 `node`、`op`、`openmausbot`）。用「用法二」（`op://` 引用）时，把 `EnvironmentVariables` 里的 `FEISHU_BRIDGE_OP_ENVIRONMENT` 换成 `FEISHU_BRIDGE_OP_ENV_FILE`（两个只能留一个，见下面的示例）。
2. 后台进程没法让 1Password 应用弹窗解锁，需要一个服务账号：用法一给它只读 `feishu-bridge` Environment 的权限，用法二给它只读放飞书凭据那个保险库的权限。把它的令牌存进 `~/.feishu-bridge/op-token` 并 `chmod 600`。令牌不要写进 plist、env 文件或仓库。
3. 用 `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.feishu-bridge.plist` 加载（**会立即启动**）；日志在 `~/Library/Logs/feishu-bridge.log`。
4. 停止当前会话里的服务：`launchctl bootout gui/$(id -u)/local.feishu-bridge`。这只卸下当前登录会话里的服务，plist 还在 `~/Library/LaunchAgents/`，下次登录会再启动。
5. 彻底卸载：先做第 4 步，再把 `~/Library/LaunchAgents/local.feishu-bridge.plist` 移走或删掉（例如 `rm ~/Library/LaunchAgents/local.feishu-bridge.plist`），之后登录不会再启动。

用法二（`op://` 引用）的 plist 示例：只调用启动脚本，不含任何凭据，`__REPO_DIR__`、`__HOME__` 照样换成实际值。

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>local.feishu-bridge</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>__REPO_DIR__/examples/start-with-op.sh</string>
  </array>
  <key>WorkingDirectory</key>
  <string>__REPO_DIR__</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>FEISHU_BRIDGE_OP_ENV_FILE</key>
    <string>__HOME__/.feishu-bridge/op.env</string>
    <key>OP_SERVICE_ACCOUNT_TOKEN_FILE</key>
    <string>__HOME__/.feishu-bridge/op-token</string>
    <key>FEISHU_BRIDGE_CONFIG</key>
    <string>__HOME__/.feishu-bridge/config.json</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>__HOME__/Library/Logs/feishu-bridge.log</string>
  <key>StandardErrorPath</key>
  <string>__HOME__/Library/Logs/feishu-bridge.log</string>
</dict>
</plist>
```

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
