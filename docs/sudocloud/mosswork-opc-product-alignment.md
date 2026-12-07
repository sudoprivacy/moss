# Sudo Enterprise 最新产品形态讨论稿

> 版本：2026-11-17 讨论稿；2026-11-26 修订：SudoRouter 支持两种接入方式（客户私有部署 / 直连官方托管 SudoRouter）
>
> 用途：用于与Ethan、产品和研发对齐 Sudo Enterprise 的产品边界、用户流程和第一版实现范围。
>
> 状态：本文是产品与架构讨论稿，不等同于已接受的 ADR、已发布能力或已完成的客户验收。

---

## 一、执行摘要

Ethan希望解决的核心问题是：

> 许多潜在客户拥有 Mac mini、DGX Spark 等设备，但没有 AI 基础设施和开发能力，不知道如何把这些设备组织成可用的本地 AI 环境。

他们希望客户只需要：

```text
下载一个 SudoCode
    ↓
启动并登录 SudoCloud
    ↓
获得模型使用授权和 SudoRouter Key
    ↓
初始化本地 SudoCode + Nexus
    ↓
添加 Mac mini、DGX Spark 等设备
    ↓
自动安装和注册节点
    ↓
部署 Mosswork
（直连官方托管 SudoRouter，或按需部署私有 SudoRouter 和本地模型 Runtime）
    ↓
打开 Mosswork App 或 Web UI
    ↓
创建和使用智能体
```

这个方向是可实现的，但准确的产品定义不是“给 Mosswork 加一个安装按钮”，而是：

> **Sudo Enterprise 是一个由 SudoCloud 授权、由 SudoCode Bootstrap 编排、由 Nexus 连接设备、由 SudoRouter（客户私有部署，或我们官方托管的 SudoRouter）统一提供模型、由 Mosswork 提供 App/Web AI 工作体验的本地 AI 基础设施产品。**

推荐的产品边界如下：

```text
SudoCloud
  官方运营、账户和模型授权平台

SudoCode
  本地 Bootstrap、Agent 引擎和节点运行时

Nexus
  节点身份、通信、Session、存储和协作底座

SudoRouter
  模型统一出口：官方托管或客户私有部署

Mosswork
  客户侧 Server、App、Web UI 和智能体工作平台
```

---

## 二、对之前方案的关键修正

### 1. moss Repo 的产品角色调整为 SudoCloud

原有 `moss` Repo 不再作为客户侧 Mosswork 控制面，而是调整为官方运营平台 `sudocloud` 的基础。

它只负责「我们和客户之间」的事：客户是谁、能用什么模型、用了多少、付了多少钱。当前范围（2026-12-07 收窄，详见 4.1）：

```text
客户账户（邀请码注册，不区分企业和个人）
SudoRouter 账户和 Key 下发
充值入账（余额以 new-api 为准）
用量查看
设备码登录等对外 API
运营后台
```

企业内部的组织架构（部门、员工、角色、登录策略、员工额度）归 Mosswork，不在 SudoCloud。

它不负责客户本地的：

```text
局域网拓扑
节点数量
节点角色
GPU 位置
本地 Nexus 编排
本地 Mosswork 部署计划
```

SudoCloud 主要回答：

> 这个账户是否有资格使用我们的产品、模型和发行资源？

### 2. Mosswork 替代原有 WebUI 和 SudoWork

客户侧的用户产品统一由 `mosswork` 提供，包含：

```text
Mosswork Server
Mosswork App
Mosswork Web UI
Agent/智能体管理
Session
工具和知识库
权限和审计
SudoCode/Nexus Runtime 接入
SudoRouter 配置
```

客户不应再分别理解：

```text
旧 WebUI
SudoWork
Moss 控制面
SudoCode 控制台
```

客户看到的应该是一个统一的 Mosswork 产品入口。

### 3. Mac mini 和 DGX Spark 是第一版正式目标

第一版不再只面向抽象的 Linux Server，而是正式支持：

```text
Mac mini
DGX Spark
```

但两者承担的角色可以不同：

```text
Mac mini
  Bootstrap、Mosswork App/Web UI、可选 SudoCode Node

DGX Spark
  Linux Control Plane、GPU Compute、SudoCode Runtime、本地模型
```

### 4. 在线和离线安装都要支持

“上传签名安装包”不应理解为用户手动在网页中上传文件。

准确的产品行为是：

```text
Bootstrap 自动获取正确版本的安装包
    ↓
自动传输或让目标节点自动下载
    ↓
目标节点再次验证签名和 SHA256
    ↓
自动安装
```

只有在目标设备完全隔离、没有任何网络入口时，才需要使用 USB 或硬盘等离线介质。

---

## 三、产品总体架构

```text
                         SudoCloud
              官方运营和模型授权平台
        账户 / 订阅 / SudoRouter Key / 制品授权
                              │
                    登录、激活、下载授权
                              │
        ┌─────────────────────▼─────────────────────┐
        │              客户本地 Sudo Enterprise       │
        │                                             │
        │  Mac mini                                   │
        │  ├── SudoCode Bootstrap                     │
        │  ├── Nexus Client/Node                      │
        │  ├── Mosswork App                           │
        │  └── Mosswork Web UI                        │
        │                                             │
        │  Linux Control Plane                        │
        │  ├── Mosswork Server                        │
        │  ├── Nexus                                  │
        │  ├── SudoRouter（可选，私有模式）           │
        │  └── PostgreSQL/运行时存储                  │
        │                                             │
        │  DGX Spark                                  │
        │  ├── SudoCode Runtime                       │
        │  ├── Nexus Node                             │
        │  ├── GPU Runtime                            │
        │  └── 本地模型服务                           │
        └─────────────────────────────────────────────┘
```

核心运行链路：

```text
Mosswork App / Web UI
        ↓
Mosswork Server
        ↓
Nexus / SudoCode Runtime
        ↓
SudoRouter
  ├── 托管模式：官方托管 SudoRouter → 云模型
  └── 私有模式：客户本地 SudoRouter
        ├── DGX Spark 本地模型
        └── 上游为托管 SudoRouter → 云模型
```

客户也可以完全不部署任何 SudoRouter，Mosswork 直接接入我们托管的 SudoRouter。

---

## 四、组件职责定义

## 4.1 SudoCloud：官方运营平台

**划界原则：** 数据属于客户企业内部的，归 Mosswork（部署在客户侧，数据不出客户）；涉及我们授权、收费的，归 SudoCloud。SudoCloud 不需要知道客户的员工是谁。

### 已定决策（2026-12-07）

| 事项 | 决定 |
|---|---|
| 收费方式 | 只收模型用量费，不做订阅 |
| 余额 | 以 new-api 为准；SudoCloud 只负责收钱和入账，不维护独立余额账本 |
| 注册方式 | 继续只允许邀请码注册（不开放公开注册） |
| 账户类型 | 不区分企业和个人：一个账户就是一个客户。moss 中没有功能依赖账户类型 |
| 企业认证、发票 | 暂不做 |
| Key | 每个账户一个 SudoRouter Key，部署和 Mosswork 共用；不区分部署专用 Token（第 3 层防逃逸暂缓，见 4.2） |
| 启动额度 | 由 SudoRouter 侧负责；SudoCloud 只假设新注册用户一定有足够完成一次部署的额度 |
| 防刷 | 只允许邀请码注册时不需要额外防刷；保留 moss 现有的短信冷却、每小时上限和注册限流 |

**实现状态（2026-12-07）：** 下表「SudoCloud 负责」的各项已在 moss 的 `sudocloud` 分支实现，客户侧功能已从该分支删除，详见 `docs/sudocloud/implementation-plan.md`。

### 「组织」的拆分

| | 含义 | 归属 |
|---|---|---|
| 客户主体 | 和我们签约、付款的客户（企业或个人）：账户、余额、Key | SudoCloud |
| 企业内部组织 | 部门、员工、岗位、角色、登录策略（短信 / LDAP / OIDC）、员工 Token 额度、员工用量 | Mosswork（main 已具备：部门树、成员和邀请、组织登录策略、`TokenQuotaMiddleware`、用量台账和导出、组织审计） |

moss 现有的「组织 + 员工共享计费」是它作为客户侧控制面时的设计，迁移为 SudoCloud 时去掉。

### SudoCloud 负责（当前范围）

| 模块 | 内容 | moss 现状 |
|---|---|---|
| 账户与登录 | 手机号 + 验证码注册和登录；邀请码必填、一次性，由我们发放；注册人是账户所有者 | 已有（注册接口强制 `invitation_code`，邀请码决定所属组织） |
| | 设备码登录（RFC 8628），供 Bootstrap 使用 | 新增 |
| | 一个账户多人登录（财务、运维等成员） | 后续 |
| SudoRouter 接入 | 注册时开通 Router 账户和 Key | 已有（`ensureUserSudorouterAccount`） |
| | 用登录态取 Key、Router 地址、模型列表 | 已有（`GET /api/v1/client/local-runtime`） |
| | 重置 Key | 新增（现在只有复制） |
| 充值入账 | 在线支付，支付成功后直接给 new-api 加额度；余额从 new-api 读取；充值记录 | 在线支付已有；入账改为直写 new-api |
| 用量查看 | 从 new-api 读取，按模型、日期展示 | 改造 |
| 对外 API | 设备码登录、刷新 Token、`local-runtime`、查余额 | 部分已有 |
| 运营后台 | 客户列表、冻结；邀请码管理；人工调额（写到 new-api）；系统配置；审计 | 部分已有 |

改造时需要处理的两处重叠：

- **重复赠送额度：** moss 邀请码自带初始额度（`createInvitationCodes` 的 `initialQuotaUsd`），注册时会充值。启动额度改由 Router 侧负责后，只能保留一处。
- **积分钱包：** 余额以 new-api 为准后，moss 的积分钱包不再作为余额来源，改造时决定删除或只保留为充值订单记录。

### SudoCloud 不负责

```text
智能体、会话、聊天、技能、知识库、连接器、工作台        → Mosswork
部门、员工目录、企业内部登录（SSO/LDAP）、员工额度      → Mosswork
企业 IM 集成（企业微信 corpapp、msgaudit 等）             → Mosswork
客户有几台机器、哪台是 GPU、Node Plan、本地服务编排       → SudoCode / Nexus
设备注册、节点证书                                        → SudoCode / Nexus
SudoRouter 本身（渠道、模型路由、额度扣减）               → new-api
任何客户业务数据和员工个人信息
```

### 暂不做

```text
账户类型、企业认证、发票
产品订阅
部署环境注册、设备数/环境配额
制品授权（目前制品公开发布，用 SHA256 锁定；出现付费或私有制品时再加）
部署专用 Token（sudostack#163）
启动额度（Router 侧负责）
公开注册和对应的防刷
```

### SudoCloud 的凭证层次

> 当前阶段只使用「账户 Key」一层：每个账户一个 SudoRouter Key，Bootstrap 和 Mosswork 共用。以下四层是远期设计，Node Certificate 由 SudoCode/Nexus 在本地生成和管理，不经过 SudoCloud。

不建议把一个永久的账户 API Key 分发到所有设备。建议分成四层：

```text
账户 API Key
  仅配置在 Bootstrap/控制端

短期 Bootstrap Token
  用于注册、下载或一次性初始化

SudoRouter Environment Key
  用于 Mosswork 直连托管 SudoRouter，或作为客户私有 Router 的云上游渠道凭证

Node Certificate
  每台 Mac mini、DGX Spark 或其他节点独立生成
```

SudoRouter Key 应当是环境或账户范围的受限凭证，而不是：

```text
root 密码
服务器管理员密码
Nexus 节点私钥
所有设备共用的万能 Key
```

---

## 4.2 SudoCode：Bootstrap、Agent 和节点运行时

SudoCode 是统一的软件包，根据运行配置承担不同角色。

```text
SudoCode Bootstrap
  负责首次安装、登录、设备发现和部署编排

SudoCode Node/Runtime
  负责在目标设备上执行本机任务和 Agent Session
```

### Mac mini 上的 SudoCode

```text
启动初始化向导
登录 SudoCloud
初始化本地 Nexus
发现或添加 DGX Spark
生成部署计划
发起远程安装
展示部署进度
启动 Mosswork App
```

### DGX Spark 上的 SudoCode

```text
作为受管节点加入环境
生成节点身份
连接 Nexus
执行本机安装和配置
访问 GPU Runtime
运行本地模型
回报设备状态
```

SudoCode 不应绕过 SudoRouter（托管或私有）直接访问上游厂商模型，也不应把 SudoCloud 账户 Key 长期保存到每台节点。Bootstrap 阶段尚无私有 Router，SudoCode 直接使用托管 SudoRouter。

### SudoCode 的使用范围约束

SudoCode 只做安装和运维；客户的日常对话、智能体和业务会话全部在 Mosswork 中进行。仅靠 `AGENTS.md` 无法强制这一点：它只是提示，用户可以修改或绕过；Key 在本地，也可以被拿到其他客户端直接调用；scode 也没有 `UserPromptSubmit` 一类的输入前 Hook。因此按三层约束：

| 层 | 手段 | 作用 | 强度 |
|---|---|---|---|
| 1. 提示词 | Bootstrap 用固定参数启动 scode：`--system-prompt` 替换默认的通用编程身份，换成运维专用身份；`--append-system-prompt` 写明范围规则和统一拒答话术；`AGENTS.md` 只放 runbook | 挡住正常用户的闲聊和越界请求 | 软约束 |
| 2. 工具与动作 | `--allowedTools` 只开放 bash、read_file、TodoWrite；PreToolUse Hook 只放行 `actions/ops <动作>` 和只读查看，其余命令一律拒绝；凭证由动作脚本自己读取，不经过对话 | 即使被聊偏，也做不了部署以外的事 | 客户端硬约束 |
| 3. 服务端 | SudoCloud 为 Bootstrap 单独签发「部署专用 Token」，不使用用户主 Key：new-api Token 的 `group=bootstrap`、`model_limits` 限定单个模型、额度上限（如 $2–3）、有效期（如 72 小时），可选 `allow_ips`。`bootstrap` 渠道配置 `system_prompt` 加 `system_prompt_override`，由服务端强制注入运维提示词（`claude_handler` 和 `compatible_handler` 已实现） | 换任何客户端都绕不过；越界使用的成本被限定在小额度和短有效期内 | 服务端硬约束 |

**进度（2026-11-27）：** 第 1、2 层已在 MVP 中实现，并经 e2e 验证；第 3 层暂缓（2026-12-01 决定）：new-api 的 `bootstrap` 分组和渠道配置由 Router 项目组排期，进度见 [sudostack#163](https://github.com/sudoprivacy/sudostack/issues/163)。暂缓期间 Bootstrap 使用用户注册时绑定的个人 SudoRouter 账户和 Key，风险以该账户余额为上限；新注册用户的启动额度由 SudoRouter 侧提供（2026-12-07 决定继续只允许邀请码注册）。moss 侧的 SudoCloud 改造在 moss 的 `sudocloud` 分支上进行（从 `dev` 拉出，不动 `ruigu`）。

后续可选：在 SudoRouter 中加入小模型话题判断，在审计中统计「偏离部署话题」的情况（new-api 现有的敏感词功能只能按关键词拦截，不能判断话题）。

原则：密码、SSH 口令、SudoCloud 验证码等秘密不得在对话中输入，因为对话内容会经 Router 发给模型。这类输入由非 LLM 的向导或动作脚本以不回显方式读取。

---

## 4.3 Nexus：本地环境底座

Nexus 负责：

```text
节点身份
mTLS
节点加入和撤销
节点通信
Agent Session
A2A
文件和存储挂载
Secrets/Vault
权限和协作边界
```

Nexus 不负责决定：

```text
部署哪个 Mosswork 版本
哪台设备做 Control Plane
哪台设备运行本地模型
是否安装 SudoRouter
用户创建几个智能体
```

需要严格区分：

```text
Nexus 服务启动
Nexus 身份认证
加入某个环境
成为普通 Agent Node
成为 Raft/控制节点
```

这些不是同一个操作。

第一版不应默认让所有设备成为 Nexus 控制节点或 Raft voter。推荐一个受控的环境入口，其他设备以独立节点身份加入。

---

## 4.4 SudoRouter：统一模型出口

客户侧所有模型调用都经过 SudoRouter，不直连上游厂商。SudoRouter 有两种接入方式，属于部署 Profile 的 `router_mode`，与设备拓扑无关：

| `router_mode` | 含义 | 适用场景 |
|---|---|---|
| `hosted` | 不在客户侧部署 Router，Mosswork/SudoCode 直接连接我们托管的 SudoRouter，地址为 `https://api.sudorouter.ai/v1`（本文档只在此处写明地址；代码中的唯一来源是 sudostack `tools/deploy/hosted/bootstrap.lock.json` 的 `router.baseUrl`） | 只用云模型、没有 GPU 或想最快上线的客户；第一版默认 |
| `private` | 在客户 Control Plane 上部署私有 SudoRouter（new-api），本地模型走本地渠道，云模型以托管 SudoRouter 为上游 | 有 DGX Spark 本地推理、需要本地/云统一路由或内网隔离的客户 |

托管模式：

```text
Mosswork / SudoCode
        ↓
托管 SudoRouter
        ├── GPT
        ├── Claude
        └── 其他云模型
```

私有模式：

```text
Mosswork / SudoCode
        ↓
客户私有 SudoRouter
        ├── DGX Spark 本地模型
        └── 上游为托管 SudoRouter
              ├── GPT
              ├── Claude
              └── 其他云模型
```

私有模式下本地模型路径：

```text
SudoCode / Mosswork
        ↓
客户私有 SudoRouter（local 渠道组）
        ↓
GPUStack/vLLM 或其他本地 Runtime
        ↓
DGX Spark GPU
```

私有模式下云模型路径：

```text
SudoCode / Mosswork
        ↓
客户私有 SudoRouter（external 渠道组）
        ↓
托管 SudoRouter（SudoCloud 授权的 Environment Key）
        ↓
GPT/Claude 等模型
```

Mosswork 应保存的是：

```text
Router 地址（托管 SudoRouter 或客户私有 Router）
受限调用 Token（托管模式为 SudoCloud 下发的 Environment Key；私有模式为本地 Router 签发的 Token）
模型目录
```

两种模式的差异：

```text
计量：托管模式全部用量直接计在托管 SudoRouter；私有模式云模型用量计在上游，本地模型用量只在客户本地
数据边界：托管模式所有提示词都会出网；私有模式本地模型不出网，云模型请求可经出网内容网关
断网：托管模式断网后无可用模型；私有模式本地模型可继续使用
切换：托管 → 私有是一次部署变更（安装 Router 并改 Mosswork 的 Router 地址），不影响账户和智能体
```

不应直接保存所有上游厂商的原始 Key。

---

## 4.5 Mosswork：客户最终使用的产品

Mosswork 是客户侧真正看到和使用的产品，包含：

```text
Mosswork Server
Mosswork App
Mosswork Web UI
企业账号和组织
智能体目录
模型配置
工具和连接器
知识库
Session
任务执行
权限审批
历史和审计
```

客户最终体验应当是：

```text
打开 Mosswork App 或 Web UI
    ↓
创建智能体
    ↓
选择模型和工具
    ↓
选择知识库和运行设备
    ↓
运行任务
    ↓
查看结果、日志和审计
```

客户不应该需要直接操作：

```text
k3s
Nexus Vault
SudoCode service
GPUStack
SudoRouter 内部凭证
```

---

## 五、两种第一版部署拓扑

## 5.1 推荐拓扑：DGX Spark 一体化

如果 DGX Spark 满足 Linux ARM64、存储、内存、GPU Runtime 和 4 KB page 等要求，可以让它同时承担 Control Plane 和 GPU Compute：

```text
Mac mini
├── Bootstrap
├── Mosswork App/Web UI
└── 可选 SudoCode Node

DGX Spark
├── Mosswork Server
├── Nexus
├── SudoRouter（私有模式）
├── SudoCode Runtime
└── GPU/本地模型 Runtime
```

这是最适合第一批客户验证的拓扑：设备少、流程短、能直接体现 DGX Spark 的价值。

## 5.2 分离拓扑：Linux Control Plane + DGX Compute

如果 DGX Spark 不适合同时运行完整控制面，则拆成：

```text
Mac mini
├── Bootstrap
├── Mosswork App/Web UI
└── 可选 SudoCode Node

Linux Control Plane
├── Mosswork Server
├── Nexus
├── SudoRouter（私有模式）
└── PostgreSQL/存储

DGX Spark
├── SudoCode Runtime
├── Nexus Node
└── GPU/本地模型 Runtime
```

两种拓扑都可以选择 `router_mode: hosted` 或 `private`。只使用云模型的客户还可以不接 DGX，只用一台 Linux 主机运行 Mosswork Server，并直连托管 SudoRouter。

当前建议是：

> **第一版正式支持 Mac mini 和 DGX Spark，但底层先支持上述两种明确 Profile，不要一开始承诺任意异构集群。**

---

## 六、完整用户工作流程

## 阶段 1：下载和启动 Bootstrap

用户从官网下载适配 Mac mini 的 SudoCode 安装包。

第一次启动执行：

```text
检查 macOS 和 CPU 架构
检查磁盘和本地端口
检查本机权限
检查已有 SudoCode/Nexus
打开 SudoCloud 登录页面
```

用户不需要先学习 Nexus、k3s 或模型配置。

## 阶段 2：登录 SudoCloud

### 时机：账户和余额必须在 Agent 对话之前就绪

SudoCode 部署助手本身就要调用模型，因此登录、注册、拿 Key 由 Bootstrap 第一步的**非 LLM 向导**完成，之后才进入对话。用户可以提前在 SudoCloud 网页注册，也可以在 Bootstrap 时由向导引导注册，两种方式都需要我们发放的邀请码。注册时 SudoCloud 自动开通 SudoRouter 账户和 Key；启动额度由 SudoRouter 侧赠送，足够完成一次 Bootstrap（SudoCloud 不负责赠送，见 4.1）。支付和充值始终在 SudoCloud 网页完成，不进入终端或 Agent。

moss 现有能力：

| 能力 | 现状 |
|---|---|
| 注册、登录时自动开 SudoRouter 账户和 Key | 已有（`ensureUserSudorouterAccount`，幂等） |
| 注册送初始额度 | 已有，但目前挂在邀请码上（`initial_credit_units`，1000 点 = $1）；今后启动额度改由 Router 侧负责，两处只保留一处 |
| 用登录态取 Key 和模型 | 已有：`GET /api/v1/client/local-runtime`，登录响应中也直接附带 |
| 免邀请码的公开注册 | 无，也不做（2026-12-07 决定继续只允许邀请码注册）；未注册的手机号登录返回 `phone_not_registered` |
| 浏览器授权后自动回传给本地 | 无：需新增设备码流程 |
| 生产环境发短信 | 有腾讯云短信实现，默认发送方式是 `log`，需开启 |
| 充值 | 已有：生产环境当前配置为 `recharge_mode = pay`（在线支付，无需修改），另有额度申请（`credit_application`）；在线支付流程尚未实际验证 |

生产 SudoCloud（`agent.sudoprivacy.com`）的公开配置（`GET /api/v1/system-config`，2026-11-27）：只开放手机号登录，注册需要邀请码，`sudorouter_baseurl` 指向托管 SudoRouter，在线充值已开启。因此 MVP 不改造 moss 也能跑通：登录后从 `local-runtime` 拿到的就是托管 SudoRouter 的 Key。正式对外发布前，需要确认生产环境满足以下条件（MVP 阶段暂不需要确认）：
- 短信真实下发；
- 我们发放邀请码，新注册用户在 Router 侧有启动额度；
- 组织策略允许本地运行（否则返回 `policy_denied`）；
- 组织已配置 `legacy-default` 模型服务（否则返回 `provider_unavailable`）。

### MVP：终端向导 + 邀请码

```text
Start.command
  → 选择「已有账号」或「注册」
  → 手机号 → POST /api/v1/auth/send-code → 不回显输入验证码
  → 登录：POST /api/v1/auth/login {phone, code}
    注册：POST /api/v1/auth/register {phone, code, nickname, invitation_code}
    （验证成功后验证码即被消耗；登录返回 phone_not_registered 时需重新发码再注册）
  → 响应中带 localRuntime.status、sudorouter_key、models、scode_auto_model
    status 非 ready 时：credential_pending 重试；models_unavailable 或余额不足提示去网页充值；policy_denied 联系管理员
  → 用托管 SudoRouter 做一次最小对话预检
  → 写入隔离的 scode 配置，进入对话
兜底：直接粘贴 SudoRouter Key（不回显）
```

我们预先发放邀请码；新用户的启动额度由 Router 侧提供。

### 正式版：设备码授权（RFC 8628，类似 `gh auth login`）

```text
① Bootstrap → POST /api/v1/oauth/device/code {client_id: "sudocode-bootstrap", scope: "runtime"}
   ← device_code（只留在本机）、user_code（如 WDJB-MJHT）、verification_uri、expires_in=600、interval=5
② 终端显示 user_code、网址和二维码；本机有桌面时自动打开浏览器
③ 用户在浏览器（可以是手机）登录，或用邀请码注册
   → 确认页显示发起设备的主机名、IP、时间和 user_code，用户点「授权」
④ Bootstrap 按 interval 轮询 POST /api/v1/oauth/device/token
   authorization_pending 继续等 / slow_down 降频 / access_denied、expired_token 结束 / 成功返回 access_token、refresh_token
⑤ 用 access_token 调 local-runtime（或部署专用 Token 接口）→ 写入 scode
```

- **为什么用设备码而不是本机回调：** SSH 远程机或无桌面的机器也能用；注册、充值、企业单点登录都在网页里完成。
- **安全要求：** `user_code` 短时有效、只能用一次、输入要限频；确认页展示设备信息，防止攻击者把自己发起的码发给受害者授权（钓鱼）；设备令牌只能读 runtime 和 Key。
- **moss 需新增：** 设备码的两个接口和确认页。公开注册和注册赠送额度不做（见 4.1）；部署专用 Token 签发暂缓（见 4.2）。

### 凭证持有

| 凭证 | 存放位置 | 有效期 | 用途 |
|---|---|---|---|
| 短信验证码 | 只在用户手里 | 一次性 | 登录 SudoCloud |
| device_code | 向导进程内存 | 10 分钟 | 换取令牌 |
| access_token / refresh_token | 本地文件（0600，后续改 Keychain） | 小时到天级 | 只能调 SudoCloud API |
| SudoRouter Key / 部署专用 Token | 隔离的 scode 配置 | 部署 Token 短期，主 Key 可吊销后重新拉取 | 只能调模型 |

### SudoCloud 返回的信息

当前范围（4.1）：

```text
account_id
SudoRouter Key
SudoRouter 地址
allowed_models
```

远期如加入环境注册、制品授权、设备注册，再增加 `environment_id`、`artifact_access_token`、`device_enrollment_token`。

Bootstrap 将敏感信息存储在操作系统 Keychain，而不是明文配置文件。

## 阶段 3：初始化 Mac mini

```text
安装/启动 SudoCode
安装/启动本地 Nexus
生成本机密钥和设备 ID
注册 Bootstrap Device
连接 SudoCloud
```

此时 Mac mini 是 Bootstrap 入口，不代表它自动成为完整 Control Plane。

## 阶段 4：添加 DGX Spark

用户可以：

```text
输入 DGX Spark IP/主机名
输入 SSH 信息
在 DGX Spark 上输入一次性加入码
```

也可以扫描用户明确指定的网段：

```text
用户输入 192.168.1.0/24
Bootstrap 只扫描该范围
用户从发现结果中选择设备
```

发现结果应包含：

```text
IP/主机名
操作系统
CPU 架构
GPU 型号和显存
驱动/CUDA 状态
内存和磁盘
SSH/加入通道状态
端口可达性
```

发现设备不等于获得设备权限。用户必须明确确认将设备加入环境。

## 阶段 5：自动获取和下发安装包

“上传签名安装包”不表示用户手动上传文件，而是 Bootstrap 自动处理安装资源。

### 在线模式

```text
Bootstrap 向 SudoCloud 请求目标架构的 Release Manifest
    ↓
下载对应的 SudoCode/Nexus/GPU Runtime Bundle
    ↓
验证 manifest 签名和组件 SHA256
    ↓
通过已授权 SSH/设备通道传输到 DGX Spark
    ↓
DGX Spark 再次验证签名和 SHA256
    ↓
安装
```

也可以让目标设备使用短期下载 Token 自己从制品 CDN 下载，但第一版更建议由 Bootstrap 中转，流程更可控。

### 内网模式

如果 DGX Spark 不能访问公网，但可以访问 Mac mini：

```text
Mac mini 从 SudoCloud 下载并验证 Bundle
    ↓
通过局域网 SSH/SFTP 或设备通道传输
    ↓
DGX Spark 本地验证
    ↓
安装
```

用户仍然不需要手动上传。

### 完全离线模式

如果 DGX Spark 完全没有网络入口：

```text
联网机器下载完整 Offline Bundle
    ↓
验证签名和 SHA256
    ↓
通过 USB/硬盘带到现场
    ↓
在 DGX Spark 上运行离线 Bootstrap
    ↓
再次验证 Bundle
    ↓
安装和初始化
```

完全隔离环境不可能凭空接收软件。此时用户至少需要搬运一次物理介质，或者在现场执行一次初始化。

## 阶段 6：安装 DGX Spark 节点

安装动作由固定的 Action Catalog 执行：

```text
安装 SudoCode
生成节点证书
安装/启动 Nexus Node
加入指定环境
检查 GPU 驱动和 CUDA
安装 GPU Runtime
执行 GPU 健康检查
```

每台设备使用独立节点身份，不共享 SudoCloud 账户 Key。

## 阶段 7：选择部署 Profile

Bootstrap 根据设备能力给出推荐：

```text
推荐：DGX Spark 作为 Control Plane + GPU Compute
```

或者：

```text
推荐：Linux 主机作为 Control Plane
DGX Spark 作为 GPU Compute
```

用户可以用自然语言表达意图：

```text
把 DGX Spark 加入环境，并用它跑本地模型。
```

Bootstrap 生成结构化计划：

```yaml
environment: customer-private
nodes:
  - device: dgx-spark-01
    roles:
      - control-plane
      - gpu-compute
services:
  - mosswork-server
  - nexus
  - sudorouter
  - local-model-runtime
```

## 阶段 8：确认并执行部署计划

系统展示：

```text
目标设备
软件版本
安装组件
所需权限
磁盘和 GPU 资源
网络端口
可能的服务中断
回滚方式
```

用户确认后，Bootstrap 执行固定动作并记录：

```text
operation_id
plan_id
release_manifest
目标设备
实际执行人
每一步结果
日志和摘要
最终 receipt
```

## 阶段 9：部署 Mosswork，配置 SudoRouter

在 Control Plane 上部署：

```text
Mosswork Server
Nexus
PostgreSQL/必要存储
SudoRouter（仅 router_mode: private）
```

托管模式随后配置：

```text
Mosswork 模型服务地址 = 托管 SudoRouter 地址
SudoCloud 下发的 SudoRouter Environment Key
Mosswork 默认模型
```

私有模式随后配置：

```text
私有 Router 的 local 渠道 = DGX Spark 本地模型地址
私有 Router 的 external 渠道 = 托管 SudoRouter + SudoCloud 下发的 Environment Key
Mosswork 模型服务地址 = 私有 Router 地址 + 本地签发的 Token
Mosswork 默认模型
```

## 阶段 10：初始化 Mosswork

Bootstrap 调用 Mosswork 初始化接口：

```text
创建管理员
创建组织
配置默认模型
绑定 SudoRouter（托管或私有）
绑定 Nexus
绑定 SudoCode Runtime
创建默认 Agent
配置 App/Web UI 访问地址
```

完成后打开：

```text
Mosswork App
或
Mosswork Web UI
```

## 阶段 11：客户创建和使用智能体

```text
登录 Mosswork
    ↓
创建智能体
    ↓
选择云模型或 DGX 本地模型
    ↓
选择工具和知识库
    ↓
选择运行节点
    ↓
运行、查看结果和审计
```

客户后续不需要直接维护底层安装命令。

---

## 七、自然语言编排的正确边界

用户可以用自然语言描述意图，但模型不应直接执行任意 root 命令。

推荐链路：

```text
自然语言
    ↓
结构化意图
    ↓
固定 Deployment Plan
    ↓
设备/架构/权限/版本校验
    ↓
用户确认
    ↓
固定 Action Catalog
    ↓
执行、审计和恢复
```

固定 Action 可以包括：

```text
device.inspect
device.authorize
artifact.resolve
artifact.transfer
artifact.verify
scode.install
nexus.enroll
gpu.runtime.install
model.runtime.configure
mosswork.install
sudorouter.configure
healthcheck.run
```

不应允许模型直接生成：

```text
任意下载 URL
任意 root shell
任意文件覆盖
任意防火墙修改
任意 Nexus 控制节点加入
```

---

## 八、在线和离线安装包设计

安装资源应采用固定版本的 Release Bundle，而不是一个不受控的脚本：

```text
sudocode-node-linux-arm64.tar.zst
nexus-runtime-linux-arm64.tar.zst
gpu-runtime-dgx-spark-arm64.tar.zst
mosswork-server-<version>.tar.zst
sudorouter-<version>.tar.zst
manifest.json
manifest.sig
SHA256SUMS
```

Manifest 至少包含：

```json
{
  "release": "enterprise-0.1.0",
  "target": "linux-arm64",
  "profile": "dgx-spark-gpu",
  "components": {
    "sudocode": { "version": "0.2.x", "sha256": "..." },
    "nexus": { "version": "0.8.x", "sha256": "..." },
    "gpu_runtime": { "version": "...", "sha256": "..." }
  },
  "requires": {
    "page_size": 4096,
    "min_disk_gb": 100,
    "min_memory_gb": 32
  }
}
```

验证链路：

```text
验证 manifest 签名
    ↓
验证组件 SHA256
    ↓
验证目标架构和 Profile
    ↓
传输
    ↓
目标设备再次验证
    ↓
安装
```

签名用于证明制品来源，SHA256 用于证明传输完整性，两者不能互相替代。

---

## 九、训练环境和推理环境范围

## 9.1 第一版：先完成推理环境

第一版建议支持：

```text
GPU 发现
驱动和 CUDA 检查
显存检查
模型 Runtime 安装
模型下载或导入
vLLM/GPUStack 启动
SudoRouter 注册
Mosswork 模型配置
模型健康检查
```

## 9.2 后续：独立建设训练 Profile

训练环境还需要：

```text
数据集存储
Checkpoint
多 GPU 调度
CUDA/NCCL
训练任务队列
训练日志
失败恢复
模型产物注册
资源配额
```

因此不要把“安装 Mosswork/SudoRouter”和“完整分布式训练平台”作为同一个 MVP。

---

## 十、第一版建议范围

### 第一版推荐目标

```text
正式支持 Mac mini Bootstrap
正式支持 DGX Spark
支持单个 SudoCloud 账户
支持一个本地 SudoPrivate 环境
支持一个 Linux Control Plane
支持一个 DGX Spark GPU Compute
支持 Mosswork Server/App/Web UI
支持直连托管 SudoRouter使用云模型
支持私有 SudoRouter + DGX Spark 本地推理（云模型以托管 SudoRouter 为上游）
支持手工输入目标设备
支持在线和离线 Bundle
支持固定版本部署计划
支持失败重试和 receipt
```

### 第一版可以暂缓

```text
任意局域网自动接管
Windows 节点
跨云编排
多 Control Plane 高可用
多架构自动调度
完整分布式训练
无人确认的生产部署
任意远程 Shell
自动修改复杂网络和防火墙
```

### 第一版推荐的两种 Profile

```text
profile: dgx-spark-all-in-one
  DGX Spark = Mosswork + Nexus + [私有 SudoRouter] + GPU Runtime
  Mac mini = Bootstrap + App/Web UI

profile: linux-control-plane-plus-dgx
  Linux Server = Mosswork + Nexus + [私有 SudoRouter]
  DGX Spark = SudoCode + Nexus Node + GPU Runtime
  Mac mini = Bootstrap + App/Web UI

每个 Profile 都带一个参数：
  router_mode: hosted   # 直连托管 SudoRouter，不部署 Router
  router_mode: private  # 部署私有 SudoRouter，上游为托管 SudoRouter
```

本地 GPU 模型只能通过私有 SudoRouter 接入。只选 `hosted` 时，DGX Spark 的 GPU 不参与模型服务。

### MVP：通过和 SudoCode 对话完成托管模式单机部署

目标：用户运行一个启动脚本，登录 SudoCloud，然后和 SudoCode 对话，把 Mosswork Server 装到一台 Linux amd64 主机（本机或 SSH 远程机）上，模型直连托管 SudoRouter，最后能登录 Mosswork 正常对话。

**代码位置：`sudostack` repo 的 `tools/deploy/hosted/`**（分支 `feat/hosted-bootstrap-mvp`），发布为独立的 `hosted-bootstrap-vX` release，附带 COS 镜像和 SHA256。放在 sudostack 而不是 sudoprivate，原因有二：一是客户机器需要从公开渠道下载，而 sudoprivate 是私有 repo；二是 sudoprivate 只放部署配置，实现代码放在组件 repo，现有的 macOS 私有部署 bootstrap 也在 sudostack 的 `tools/deploy/` 中，便于以后合并。MVP 不需要修改 moss、sudocode、new-api 和 mosswork，全部使用它们已发布的能力：

| 依赖 | 使用的现有能力 |
|---|---|
| moss（SudoCloud） | 手机号登录和注册、`local-runtime` 取 Key |
| sudocode | v0.2.44 release、`SCODE_GLOBAL_CONFIG_DIR` 隔离配置、`--system-prompt`、`--allowedTools`、settings 中的 PreToolUse Hook |
| mosswork | v0.0.11 release 的 `install-moss-server.sh`；`/api/auth/login`、`/api/admin/providers`、`/api/providers/active-model`、`/api/admin/providers/{id}/test` |
| new-api | 托管 SudoRouter 实例 |

目录组成：

```text
tools/deploy/hosted/
  Start.command / start.sh   双击或命令行入口
  bootstrap.py               非 LLM 向导：预检、下载并校验 scode、登录 SudoCloud 拿 Key、
                             模型预检、写隔离的 scode 配置、按固定参数启动 scode
  bootstrap.lock.json        版本和 SHA256 锁定：scode、mosswork、Router 地址、SudoCloud 地址
  agent/system-prompt.md     运维专用身份和范围规则（第 1 层）
  agent/AGENTS.md            部署 runbook：步骤和每步要确认的内容
  actions/ops                唯一的动作入口：inspect / authorize / docker-install /
                             mosswork-install / mosswork-configure / healthcheck / receipts
  hooks/guard.py             PreToolUse 白名单（第 2 层）
  tests/                     guard 和向导的单元测试
  e2e/                       端到端测试：一次性 Linux amd64 容器作为目标机
```

运行时数据统一放在 `~/.local/share/sudoprivate/hosted-linux/`，包括 `bin/`、`scode-home/`、`workspace/`、`operations/` 回执和 `secrets/`（权限 0600）。

**半自动与全自动：**
- 半自动：`--permission-mode workspace-write`，会改动系统的命令由 scode 原生权限提示逐条确认。
- 全自动：`--auto` 对应 `danger-full-access`，加上预填的 `answers.json`；guard Hook 的白名单照样生效。

**MVP 暂不包含：** 设备码授权、部署专用 Token、私有 Router 与 gpustack、Nexus 入域、离线包与签名、Keychain、arm64 版 Mosswork Server。

**MVP 已知限制：**
- Mosswork 使用 Bootstrap 用户本人的 Key，所有员工的用量都计入这一个账户。
- 目标机需要免密 sudo 或 root，以及已配置好的 SSH 密钥登录；没有密钥时，`authorize` 动作会提示用户在另一个终端运行 `ssh-copy-id`。

**MVP 之后的工作：**
- moss：设备码授权（公开注册不做，赠送额度归 Router 侧，部署专用 Token 暂缓，见 4.1、4.2）。
- mosswork：内置 `sudorouter` provider 预设，以及 arm64 镜像。
- new-api：`bootstrap` 渠道和服务端提示词注入。
- sudostack：把本 profile 纳入 release manifest 并签名。

---

## 十一、跨 Repo 职责建议

| Repo/组件 | 负责内容 |
|---|---|
| `moss`（产品角色为 SudoCloud） | SudoCloud 的服务端代码：客户账户、SudoRouter Key、充值入账、用量查看、对外 API、运营后台（范围见 4.1）。在 `dev` 分支发布 `server-vX.Y.Z`；SudoCloud 改造在 `sudocloud` 分支进行 |
| `sudocloud` | 托管实例（agent.sudoprivacy.com）的部署 profile、验收记录和生产运维流程（发布、回滚、凭证）；不放产品代码，作用与 `sudoprivate` 对称 |
| `sudocode` | Bootstrap、设备预检查、部署计划、本地 Agent Runtime、节点动作执行 |
| `nexus` / `nexus-vfs` | 节点身份、mTLS、环境加入、通信、Session、存储和协作 |
| `sudostack` | 固定版本组合、Release Manifest、安装 Bundle、部署 Profile、验收和 receipt；Bootstrap 向导、运维 Agent 的提示词和 runbook、动作脚本、Guard Hook（MVP 在 `tools/deploy/hosted/`） |
| `sudoprivate` | Sudo Private 客户私有部署的配置和验收测试（不放实现代码） |
| `mosswork` | Server、App、Web UI、智能体、Session、权限、知识库、Runtime Adapter |
| `new-api` / SudoRouter | 托管实例与客户私有实例共用同一代码：模型渠道、Router Key、模型目录、额度和本地/云模型路由 |

关键原则：

```text
SudoCloud 不复制客户本地 Node Plan
Nexus 不承担 Mosswork 产品编排语义
SudoCode 不复制 SudoCloud 的账户授权事实
Mosswork 不直接持有所有上游模型 Key
SudoStack 负责发布组合，不复制各 Repo 的业务定义
```

---

## 十二、主要风险和必须提前解决的问题

### 1. moss 与 mosswork 的产品边界

必须确认：

```text
moss Repo 是否正式改名/转为 SudoCloud
mosswork 是否完全替代原 WebUI/SudoWork
客户侧是否不再部署 moss Repo
```

本文按以下前提编写：

```text
moss → SudoCloud 运营平台
mosswork → 客户侧 Server/App/Web UI
```

### 2. DGX Spark 真实验收

不能只依据 ARM64 manifest，需要在真实 DGX Spark 上验证：

```text
操作系统
CPU 架构
内存页大小
GPU 驱动
CUDA
磁盘
模型 Runtime
Mosswork Server
SudoRouter
本地模型推理
重启恢复
```

### 3. 设备授权与入域

必须区分：

```text
扫描到设备
用户授权设备
安装 SudoCode
生成节点身份
加入 Nexus 环境
获得某个运行角色
```

这些不能由“扫描成功”自动推导。

### 4. 安装结果不确定

远程安装、服务启动和网络调用都可能出现：

```text
请求超时但实际已经安装
连接断开但服务已经启动
响应丢失但部署已经提交
```

因此必须保留：

```text
operation_id
receipt
query/reconcile
unknown 状态
禁止自动重复执行
```

### 5. 云端不可用

需要定义：

| 操作 | SudoCloud 不可用时 |
|---|---|
| 使用已经配置的本地模型（私有模式） | 可以继续，视本地策略决定 |
| 使用云模型（托管模式直连，或私有模式的上游） | 取决于托管 SudoRouter 是否可达；SudoCloud 账户服务不可用时，已签发且未撤销的 Key 可以继续使用 |
| 查看本地状态 | 可以 |
| 已授权的本地 Agent 任务 | 可以有限运行 |
| 新设备加入 | 默认不允许 |
| 新发 SudoRouter Key | 不允许 |
| 修改账户权限 | 不允许 |
| 使用已缓存的离线 Bundle | 可以，但必须在有效期和授权范围内 |

---

## 十三、最终建议

推荐的第一版产品定义：

> **Sudo Enterprise Bootstrap 是一个运行在 Mac mini 等入口设备上的本地 SudoCode 产品。它通过 SudoCloud 完成账户和模型授权，在用户明确授权的范围内添加 DGX Spark 等设备，自动下发并验证固定版本的 SudoCode/Nexus/GPU Runtime，部署 Mosswork Server，直连官方托管 SudoRouter，或按需部署私有 SudoRouter 接入本地及云端模型，并最终打开 Mosswork App/Web UI，让客户直接创建和使用智能体。**

推荐的第一版流程：

```text
Mac mini 下载 SudoCode
    ↓
登录 SudoCloud
    ↓
获得 SudoRouter Key 和制品授权
    ↓
初始化本地 SudoCode + Nexus
    ↓
添加 DGX Spark
    ↓
Bootstrap 自动获取并下发签名 Bundle
    ↓
DGX Spark 验证并安装节点
    ↓
部署 Mosswork + Nexus（私有模式另加 SudoRouter）
    ↓
配置模型：托管模式直连官方 SudoRouter；私有模式配置本地模型 + 云上游
    ↓
启动 Mosswork App/Web UI
    ↓
客户创建智能体
```

最终产品关系是：

```text
SudoCloud
  = 官方账户、授权和模型运营平台

SudoCode
  = 本地 Bootstrap 和 Agent Runtime

Nexus
  = 设备身份和通信底座

SudoRouter
  = 统一模型出口：官方托管，或客户私有部署

Mosswork
  = 客户使用的 App、Web UI、Server 和智能体平台
```

这套形态既符合Ethan希望“客户不需要 AI 基础设施能力也能用起来”的目标，也保留了清晰的安全边界和可分阶段交付的工程路径。
