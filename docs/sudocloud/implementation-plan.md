# moss → SudoCloud 实施计划（sudocloud 分支）

范围依据：`docs/sudocloud/mosswork-opc-product-alignment.md` §4.1。用户决定（2026-12-07）：
客户侧功能在本分支直接删除（只影响 sudocloud 分支），前端一并改造。

## 目标形态

一个精简的 Node 服务（`src/server/sudocloud/`），只装配 SudoCloud 需要的服务：

| 能力 | 来源 |
|---|---|
| 手机号 + 验证码登录、邀请码注册、刷新、登出 | compat `identityService`（保留） |
| 管理员密码登录 | compat `loginAdminByPassword`（保留） |
| 设备码登录（RFC 8628） | 新增 `deviceAuthorization` |
| 开通 Router 账户和 Key、`local-runtime` | `sudorouterAccountService`、`clientRuntime`（保留） |
| 重置 Key | 新增 |
| 账户概览（余额、已用，以 new-api 为准） | 新增 `GET /api/v1/account`，读 new-api |
| 充值（富友）、充值记录、退款、额度申请 | compat billing（保留） |
| 用量（new-api 日志） | compat legacyUsage 的 external 路径（保留） |
| 运营后台：客户、冻结、邀请码、调额、充值订单、系统配置、审计 | compat admin（保留子集） |
| 启动额度 | 默认 0（Router 侧负责）；邀请码上可选显式赠送 |

删除：会话/运行时、智能体、技能、目录、Dify、QMS、企业微信、Cabin、Zone、MCP、Wiki、外部 Provider、
部门与组织共享计费（organization billing / model-account）、CAS、配置项（config items / auth proxy）、
Electron `ui/`、旧 `admin/`，以及只被它们引用的代码。

前端：新的 `web/`（Vite + React）：
- 客户门户 `/`：登录/注册、概览、充值、用量、Key（复制/重置）
- 设备授权页 `/device`
- 运营后台 `/console`

## 步骤与状态

- [x] A1 精简服务入口与装配（`src/server/sudocloud/`）
- [x] A2 新接口：设备码、Key 查看/重置、账户概览、local-runtime
- [x] A3 启动额度默认 0（Router 侧 `QuotaForNewUser` 负责）；去掉组织共享计费；人工调额总是写 Router；冻结/删除同步停用 Router 用户
- [x] B  删除不可达代码（2296 个文件），package.json/tsconfig/构建/测试脚本重写
- [x] B2 Dockerfile、CI、README、示例部署配置
- [x] C  新前端 `web/`：客户门户、设备授权页、运营后台
- [x] D  sudostack bootstrap：浏览器设备码登录（默认）、终端验证码登录兼容 SudoCloud 与旧 moss、余额显示
- [x] E  本地测试环境与端到端验证（见下）

## 验证

| 层级 | 内容 | 结果 |
|---|---|---|
| 单元 / 集成 | `npm test`：保留的 moss 测试 + SudoCloud 新测试（内存 SQLite、假 Router） | 通过 |
| 接口 e2e | 本地 SudoRouter（sudoprivacy/new-api rc.2，上游 api.sudorouter.ai）+ Redis + SudoCloud：注册、余额、local-runtime、真实模型调用扣费、用量、Key 重置、设备码全流程、冻结/解冻、人工调额 | 53 项通过 |
| 浏览器 e2e | Playwright：运营登录、建客户组和邀请码、客户注册、复制/重置 Key、设备授权页、二维码充值（富友 mock）到账、用量页、冻结/解冻、调额、配置、日志 | 16 项通过 |
| 部署 e2e | Linux 控制端容器运行向导 → 浏览器授权 → 部署助手经 SSH 把 Docker 和 Mosswork 装到目标容器 → 健康检查 → Mosswork 真实对话（gpt-5.4）计费到该客户的 SudoRouter 账户 | 通过（中途一次 github.com 网络超时，助手正确报错，重试后完成） |
| sudostack | `tools/deploy/hosted` 单元测试（Python 3.9 / 3.12） | 通过 |

## 后续（需要决定或外部条件）

- 生产数据迁移：moss 的 Router Key 存在 Nexus vault，迁到 SudoCloud 需要一次性导出到 `sudocloud_secrets`（或逐个重置 Key）。
- PostgreSQL / 多实例：当前只支持 SQLite 单实例。
- 本机部署模式：scode 命名空间沙箱会回收后台安装任务（只影响「控制端即目标机」）。可选方案：ops 助手关闭 `sandbox.namespaceRestrictions`，或在有 systemd 的主机上用 `systemd-run` 启动任务。
- 真实短信、富友真实商户联调。
