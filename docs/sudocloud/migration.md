# 从 moss 迁移到 SudoCloud（agent.sudoprivacy.com）

本文是把线上 moss（agent.sudoprivacy.com）切换到 SudoCloud 的操作手册。迁移由一条命令完成，可以重复执行，不会重复导入或覆盖数据。

## 迁移什么、不迁移什么

| 内容 | 处理方式 |
|---|---|
| 用户、手机号身份、客户组（moss 的组织）、邀请码 | 随数据库整体复制。SudoCloud 沿用 moss 的表名和列，原样可用 |
| 钱包流水、充值订单、退款、额度申请、操作审计 | 随数据库复制 |
| 客户的 SudoRouter 账户映射（`billing_external_accounts`） | 随数据库复制 |
| 客户的 SudoRouter Key | moss 存在 Nexus vault 里。迁移命令通过 moss 管理接口逐个读出，用 Router 核对归属后，写入 SudoCloud 的加密存储（`sudocloud_secrets`） |
| 余额 | 不需要迁移，余额一直以 SudoRouter 为准 |
| 登录会话 | 不迁移，切换后客户重新登录一次 |
| 智能体、会话、技能、知识库、企业微信等客户侧数据 | 表还留在数据库里，但 SudoCloud 不再使用 |
| 组织共享计费（组织模型账户） | SudoCloud 不再提供。这类组织的成员在第一次取 `local-runtime` 时，会自动开通个人 SudoRouter 账户 |

## 重复执行是安全的

- **数据库只复制一次。** 复制完成后，目标库里会写入 `sudocloud_migrations` 记录 `moss-database`。再次运行时，看到这条记录就跳过复制。
- **不会覆盖 SudoCloud 自己的库。** 如果目标库已经存在但没有这条记录（例如 SudoCloud 已经单独启动过），命令直接拒绝，不会覆盖。
- **Key 只补缺失的。** 已经在 SudoCloud 里的 Key 不会再读，也不会被替换，所以迁移后客户重置过的 Key 不会被旧 Key 覆盖。
- **每个 Key 写入前先核对归属。** 先在 SudoRouter 列出该客户账户下的 Key，确认掩码匹配才写入。不匹配就记为失败，不写入。
- **失败可以直接重跑。** 退出码 1 表示有 Key 没迁成功，原因会逐个列在输出里。处理后重新运行同一条命令即可，只会补没成功的那些。
- **可以先演练。** `--dry-run` 只检查、不写入：读取并核对 Key，但不写数据库、不写 Key。

## 准备

1. **SudoCloud 运行环境：** 与正式启动 SudoCloud 时相同的配置文件和环境变量（见 `README.md`），至少包括：
   - `SUDOCLOUD_SECRET_KEY`：**务必提前生成并妥善保管**。迁入的 Key 用它加密，丢了就无法解密。
   - `SUDOCLOUD_JWT_SECRET`、`SUDOCLOUD_REDIS_URL`
   - `SUDOROUTER_API_TOKEN` 和配置里的 `sudorouter.baseUrl`：用于核对 Key 归属
   - `SUDOCLOUD_DATA_DIR`（或配置里的 `storage.dataDir`）：目标数据库位于 `<dataDir>/sudocloud.db`，**迁移前这个文件不能存在**
2. **moss 超级管理员账号：** 用户名和密码，用于 moss 原生登录 `POST /api/v1/moss/auth/login`。超级管理员可以切换到每个组织读取成员的 Key，每次读取都会记入 moss 的操作审计。
3. **moss 数据库文件：** 线上 moss 的 `moss.db`（SQLite）。
4. **网络：** 迁移所在的机器要能访问 moss 服务端（可以走内网端口）和 SudoRouter 管理地址。

## 切换步骤

1. **备份。** 按现有发布流程备份 moss 数据目录：`moss.db` 和 Nexus 目录（含 `vault/master.key`）。
2. **停止对外流量，保持 moss 进程运行。** 在入口（Nginx/负载均衡）把 agent.sudoprivacy.com 切到维护页，只保留迁移机器对 moss 内网端口的访问。这样数据库不会再有新写入，而 moss 管理接口仍可以读取 Key。
3. **演练：**
   ```sh
   export MOSS_ADMIN_USERNAME=...  MOSS_ADMIN_PASSWORD=...
   node dist/sudocloud.mjs migrate-moss --moss-db /path/to/moss.db --moss-url http://<moss 内网地址>:43127 --dry-run
   ```
   检查输出：`keys.total` 应约等于开通了个人 SudoRouter 账户的客户数，`failed` 应为空。
4. **正式迁移**（同一条命令，去掉 `--dry-run`）：
   ```sh
   node dist/sudocloud.mjs migrate-moss --moss-db /path/to/moss.db --moss-url http://<moss 内网地址>:43127
   ```
   输出示例：
   ```json
   { "database": "copied", "keys": { "total": 120, "imported": 120, "alreadyPresent": 0, "failed": [] }, "dryRun": false }
   ```
   退出码 1 时，按下文「常见失败」处理后重跑。
5. **启动 SudoCloud 并核对：**
   - 运营后台 `/console` 能看到客户列表；对任意一个客户点「刷新余额」，余额与 SudoRouter 一致；
   - 找一个测试客户登录门户：「复制 Key」得到的 Key 能调通 `GET {modelServiceUrl}/models`；
   - 用 SudoCode 向导完成一次浏览器登录。
6. **切换入口。** agent.sudoprivacy.com 指向 SudoCloud，停止 moss，保留其数据目录作为回滚备份。

## 常见失败

| 输出中的原因 | 处理 |
|---|---|
| `目标数据库已存在且不是由迁移生成的，拒绝覆盖` | 目标 `sudocloud.db` 是 SudoCloud 自己创建的。确认里面没有需要保留的数据后，移走该文件再运行 |
| `moss /api/v1/moss/auth/login 返回 HTTP 401` | moss 管理员用户名或密码不对 |
| `moss ... sudorouter-key/copy 返回 HTTP 404 ... not provisioned` | moss 里这个用户没有 Key。SudoCloud 会在他下次登录、取 `local-runtime` 时自动开户 |
| `Key 与该客户的 SudoRouter 账户不匹配` | moss 中的 Key 不属于记录的 Router 账户（通常是 moss 里的数据不一致）。在 SudoRouter 后台核实后，让客户在门户里「重置 Key」 |
| `用户已不存在` | 账户记录对应的用户已被删除，忽略即可 |
| 未提供 `--moss-url` 或管理员凭证 | 只迁移了数据库。补上参数后重跑，会只补齐 Key |

## 回滚

切换入口之前，moss 一直保持原状：迁移只读取 moss，不写回。回滚的做法是把入口指回 moss、停止 SudoCloud。

切换之后如需回滚：
- 切换后在 SudoCloud 产生的充值和调额，已经实际写到了 SudoRouter，余额不会丢；
- SudoCloud 新增的客户和订单不会出现在 moss 里，需要人工补录。

## 实现与测试

- **实现：** `src/server/sudocloud/migrateMoss.ts`；命令入口在 `src/server/sudocloud/main.ts`（`migrate-moss`）。
- **测试：** `src/server/sudocloud/migrateMoss.node-test.ts`，覆盖以下场景：
  - 首次迁移后客户可直接登录取 Key；
  - 重跑不重复读取；
  - 迁移后重置过的 Key 不被覆盖；
  - 归属不匹配的 Key 被拒绝，重跑只补失败的；
  - 演练不写入；
  - 拒绝覆盖非迁移生成的库。
- **用真实 moss 数据库副本验证过（2026-12-08，ruigu 本地快照）：**
  - 复制成功，重跑跳过；
  - SudoCloud 在该库上启动，创建了运营账号，能列出原有用户和组织。
  - 该快照里没有个人 SudoRouter 账户，Key 迁移部分由上面的测试覆盖。
