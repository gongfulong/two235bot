# two235bot

在自己的 Cloudflare 账号上搭一个 Telegram 私聊客服机器人。访客私聊机器人，你会在 Telegram 收到转发的消息。对那条消息点「回复」，机器人就会把答复送回对应访客。每个部署服务一个机器人和一位管理员。

作者为 [gongfulong](https://github.com/gongfulong)，采用 [MIT 许可证](LICENSE)。

## 从零部署

准备一个 Telegram 账号和一个 Cloudflare 账号。运行时使用一个 Worker 和一个 D1 数据库。Cloudflare 提供的 `workers.dev` 地址即可使用，整个部署可以在控制台里完成。

### 1. 创建自己的 Telegram 机器人

在 Telegram 打开官方 [@BotFather](https://t.me/BotFather)，发送 `/newbot`，按提示设置名称和用户名。保存 BotFather 给你的 Token。然后打开刚创建的机器人，点「开始」，用将来接收客服消息的账号发一条私聊。[Telegram 官方创建指南](https://core.telegram.org/bots/tutorial#obtain-your-bot-token)

接下来需要**管理员个人账号的数字 ID**。如果已经知道，直接进入下一步。如果是刚创建的机器人，可以在自己的电脑上用 Python 3 运行下面的命令，粘贴 Token 后按回车。命令通过 Telegram 官方接口读取刚才的私聊，Token 输入时隐藏。核对名字，将它前面的数字记为 `ADMIN_ID`。如果没有输出，再给机器人发一条消息后重试。这种查询方式适用于尚未启用 Webhook 的机器人。

```sh
python -c "import getpass,json,urllib.request as u; token=getpass.getpass('Bot Token: '); updates=json.load(u.urlopen('https://api.telegram.org/bot'+token+'/getUpdates'))['result']; print([(m['chat']['id'],m['chat'].get('first_name','')) for item in updates if (m:=item.get('message')) and m['chat']['type']=='private'])"
```

### 2. 部署 Worker 并绑定 D1

1. 打开 Cloudflare 的 **Workers & Pages**，创建一个 Hello World Worker 并部署，记下它的 HTTPS 地址。
2. 进入这个 Worker 的 **Edit code / 编辑代码**。打开仓库中的 [worker.mjs](worker.mjs)，复制完整源码，替换默认代码并部署。使用控制台部署时只需这一个文件。
3. 在 **D1 SQL Database** 创建数据库，名称自定，例如 `two235-support`。回到 Worker 的 **Bindings / 绑定**，添加 D1 绑定。**变量名填写 `DB`**，数据库选刚创建的那个。[Cloudflare D1 官方指南](https://developers.cloudflare.com/d1/get-started/)

### 3. 填写变量和定时任务

在 Worker 的 **Settings → Variables and Secrets** 添加下面的配置，保存并部署。Token 和设置密钥都选 **Secret**，只填到自己的 Worker。

| 名称 | 类型 | 填写内容 |
| --- | --- | --- |
| `BOT_TOKEN` | Secret | BotFather 给你的完整 Token |
| `ADMIN_ID` | Text | 接收客服消息的个人账号数字 ID |
| `WEBHOOK_SECRET` | Secret | 自己生成的 32–256 位随机密钥，可含字母、数字、下划线和短横线。保存好，下一步登录设置页时使用 |
| `WELCOME_TEXT` | Text，可选 | 访客发送 `/start` 时收到的欢迎语，支持换行 |

有 Python 的电脑可以用下面这条命令生成设置密钥。

```sh
python -c "import secrets; print(secrets.token_urlsafe(32))"
```

在 **Settings → Trigger Events → Cron Triggers** 添加 `* * * * *`。Worker 会每分钟检查一次等待重试的消息。正常消息由 Telegram Webhook 收到后立即处理。[Cloudflare 定时触发器说明](https://developers.cloudflare.com/workers/configuration/cron-triggers/)

### 4. 初始化并验证

1. 在浏览器打开**自己的 Worker 地址加上 `/setup`**。例如 Worker 地址是 `https://my-bot.example.workers.dev`，就打开 `https://my-bot.example.workers.dev/setup`。根路径返回 404 属于预期行为。
2. 填入 `WEBHOOK_SECRET`，选择「初始化数据库」，点击「执行所选操作」。看到「数据库已就绪」后，再填一次密钥，选择「启用机器人」并执行。启用操作会把这个机器人的 Webhook 指向当前 Worker，并清空它的默认聊天简介。迁移正在运行的旧机器人时，先安排切换并停止旧程序。
3. 看到「机器人运行中」后，请朋友用另一个 Telegram 账号给机器人发一句「测试」。你应当收到转发。**对这条转发点「回复」**，发送「收到」，请朋友确认。管理员直接在聊天框里发一条新消息时，机器人会提示选择回复对象。

## 日常使用和排查

| 操作或现象 | 说明 |
| --- | --- |
| 访客发送 `/start` | 收到欢迎语。后续私聊会转给管理员 |
| 管理员发送 `/help` 或 `/status` | 查看使用方法，或查看转发、待处理和失败计数 |
| 管理员收不到消息 | 确认管理员已在 Telegram 对机器人点过「开始」，并检查 `ADMIN_ID`。测试访客收发需要第二个账号 |
| 设置页提示检查配置 | 核对 D1 绑定名 `DB`、三个必填变量和密钥长度，然后重新部署 |
| 设置页显示 Webhook 地址不匹配 | 用计划长期使用的 Worker 地址打开 `/setup` 再执行「启用机器人」，并检查旧程序是否还在修改 Webhook |

D1 保存转发消息和访客之间的对应关系，供引用回复使用。待处理消息暂存正文，成功后清空队列正文。Telegram 暂时无法投递时会重试。如果 Telegram 已经收到消息、而 Worker 在记账前中断，重试可能产生重复消息。

## 本地测试

使用 Node.js 24，在仓库目录运行以下命令。测试使用内存 SQLite 和模拟的 Telegram API，无需真实账号或 Token。

```sh
node --test test_worker.mjs
```
