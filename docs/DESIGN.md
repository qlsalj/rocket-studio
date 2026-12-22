# Rocket Studio 桌面版设计书

> 版本 v1 · 2026-12
> 读者：负责实现的工程师（含 AI 实现者）。本文是实现依据；与旧代码冲突时以本文为准。
> 本文所有“必须 / 不得”是硬性要求，“建议”可以按实际情况调整，但要在 PR 里说明。

---

## 0. 给实现者的话

1. 按第 16 节的里程碑顺序做，每个里程碑结束时第 14 节对应的测试必须全绿。
2. **第 7 节的黄金样例是验收标准**：编译器的输出必须和黄金文件逐字节一致（第 7.4、7.5 节）。不要“改进”黄金文件的格式来迁就实现；确实需要改时单独提交并说明原因。
3. 第 17 节列出的问题需要真机确认，实现时按本文给的默认方案做，并保留开关，不要自行改设计。
4. 不确定的地方，在代码里写 `// DESIGN-QUESTION: ...` 并继续，不要卡住。
5. 不得把订阅链接、节点密码等密钥写进日志、项目文件、localStorage 或错误信息。

---

## 1. 目标与范围

### 1.1 一句话

一个跨平台桌面应用：导入订阅，用可视化方式规划**链路**（落地节点经前置代理组出去）和**分流**（任意规则或规则集指向任意出口），一键生成**小火箭（Shadowrocket）**和 **Clash（Mihomo 内核）**两种配置；也能导入已有的两种配置，并还原出订阅、链路和分流。

### 1.2 要做

- 桌面端：macOS（Apple Silicon 与 Intel）、Windows 10 及以上、Linux（AppImage 和 deb）。基于 **Tauri v2**。
- 两个输出目标：
  - Shadowrocket `.conf`
  - Mihomo YAML。参考客户端是 **Clash Verge Rev**，支持一键导入。
- 导入：Shadowrocket `.conf` 和 Mihomo / Clash YAML，来源可以是文件、URL 或粘贴。
- 订阅管理：拉取、解析节点、显示流量和到期时间、定时刷新。
- 链路：落地节点 + 前置策略组（前置可以是多个订阅里按关键词筛出的节点，配 fallback 或 url-test 等方式）。
- 分流：自由添加规则或规则集，选择出口；多出口时可选自动选择方式（见 4.6 和 13.5）。
- 校验、规则测试器、出口 IP 探测（沿用现有能力）。

### 1.3 不做（v1）

- 网页版。现有 Express 服务在 M2 结束时删除。
- 内置代理内核，也就是不负责实际跑代理。
- 手机端。
- 账号或云同步。
- 编辑 MITM、脚本等高级段落：只做原样保留（passthrough）。

---

## 2. 名词

| 名词 | 含义 |
|---|---|
| 订阅 Subscription | 一个订阅链接。按用途分为**落地**（自己的 VPS）和**机场**，用途只影响 UI 默认值和编译方式 |
| 节点 Node | 订阅里的一条代理服务器，也可以是手动添加的 |
| 节点筛选 NodeFilter | 从若干订阅中按关键词或正则挑出一批节点 |
| 策略组 Policy | select、url-test、fallback 或 load-balance 组，成员可以是节点筛选、节点、其他策略组、链路或内置策略 |
| 链路 Chain | 落地节点 + 前置（via）。流量先进前置，再到落地，从落地出去。小火箭里叫“代理通过”，Mihomo 里是 `dialer-proxy` |
| 出口 Exit | 路由可以指向的东西：链路、策略组、节点，或 DIRECT / REJECT |
| 路由 Route | 一组匹配条件（规则、规则集或预设）加一个出口。按顺序匹配 |
| 最终 Final | 都没匹配上时的出口：小火箭写 `FINAL`，Mihomo 写 `MATCH` |
| 目标 Target | 输出格式：`shadowrocket` 或 `mihomo` |

---

## 3. 技术栈与目录

### 3.1 技术栈

- **壳**：Tauri v2。Rust stable 1.80 以上。
- **前端**：
  - 保留 React 19、Vite 6、Tailwind 4、lucide-react。
  - 新增依赖：
    - `@tauri-apps/api`
    - `@tauri-apps/plugin-dialog`
    - `@tauri-apps/plugin-opener`
    - `@tauri-apps/plugin-window-state`
    - `yaml`（eemeli/yaml，解析和生成 YAML，保留注释）
    - `fflate`（压缩元数据）
    - `@xyflow/react`（拓扑画布）
    - `@dnd-kit/core` 和 `@dnd-kit/sortable`（路由拖拽排序）
- **引擎**：现有 `shared/` 下的 TypeScript 引擎全部保留并复用：
  - `parser`、`serializer`、`validator`、`matcher`、`node-parser`、`shadowrocket-spec`、`github-catalog`
  - 新增模型、编译器和导入器，见 3.2。
- **Rust 依赖**：
  - `reqwest`（rustls-tls，以及 `socks`）
  - `tokio`
  - `serde` / `serde_json`
  - `keyring` v3（系统钥匙串）
  - `hickory-resolver`
  - `axum`（局域网发布服务）
  - `rand`、`base64`、`thiserror`、`if-addrs`
- **测试**：vitest（已有）和 `cargo test`。

### 3.2 目录（目标状态）

```
src-tauri/
  Cargo.toml
  tauri.conf.json
  capabilities/default.json
  src/main.rs
  src/lib.rs                 # 注册 commands 与插件
  src/commands/net.rs        # fetch_text, resolve_domain, probe_exit_ip
  src/commands/secrets.rs    # secret_get / secret_set / secret_delete
  src/commands/projects.rs   # project_list / load / save / delete
  src/commands/publish.rs    # 局域网发布 + 本机一次性链接
  src/commands/mihomo.rs     # （M4）mihomo -t 校验
src/                         # React UI（第 13 节）
shared/                      # 现有引擎，保持不动或小改
shared/model/                # 意图模型：types.ts defaults.ts ops.ts
shared/compile/              # mihomo.ts shadowrocket.ts filters.ts names.ts rulesets.ts
shared/import/               # detect.ts mihomo.ts shadowrocket.ts
shared/subscription/         # parse.ts（URI 列表 / Clash YAML）userinfo.ts
shared/meta.ts               # 元数据块编码与解码
shared/__golden__/           # 黄金样例（第 7 节）
server/                      # M2 结束时删除
```

前端不得直接 `fetch` 外网。所有网络请求都走 Rust command（CSP 也会禁止前端直连，见 12.3）。

---

## 4. 意图模型（核心）

项目文件保存的是**意图**，不是某一种配置文本。两种目标配置都从意图编译出来。类型放在 `shared/model/types.ts`，必须和下面一致（可以加字段，不能改语义）。

```ts
export interface Project {
  schemaVersion: 1;
  id: string;                    // uuid
  name: string;
  createdAt: string;             // ISO
  updatedAt: string;
  subscriptions: Subscription[];
  manualNodes: ManualNode[];
  policies: Policy[];
  chains: Chain[];
  routes: Route[];               // 有序，越靠前越优先
  final: ExitRef;
  settings: ProjectSettings;
  passthrough: Passthrough;      // 导入时不认识的内容，原样带回
}

// ---------- 订阅与节点 ----------
export type SubscriptionKind = 'landing' | 'airport';

export interface Subscription {
  id: string;
  name: string;                  // 唯一，用作 Mihomo provider 名
  kind: SubscriptionKind;
  urlSecretRef: string;          // 钥匙串里的键；项目文件里不存 URL
  userAgent?: string;            // 默认 'clash.meta'
  updateIntervalHours: number;   // 默认 24
  /** 小火箭里这个订阅怎么用，见 6.2 */
  shadowrocketMode: 'policy-path' | 'app';   // landing 默认 'app'，airport 默认 'policy-path'
  cache?: {
    fetchedAt: string;
    nodes: CachedNode[];         // 只存元数据，不存密码
    userInfo?: { upload?: number; download?: number; total?: number; expire?: number };
    error?: string;
  };
}

export interface CachedNode {
  name: string;                  // 已经过 sanitizeNodeName
  rawName?: string;              // 订阅原样给的名字，仅在 sanitize 改动过时保存；Mihomo 精确 filter 用它
  type: string;                  // ss / vmess / trojan / vless / hysteria2 / tuic / ...
  server?: string;
  port?: number;
  region?: string;               // inferRegionFromNodeName
}

export interface ManualNode {
  id: string;
  name: string;
  uriSecretRef: string;          // 完整 URI 放钥匙串
  meta: CachedNode;
}

/** 节点引用：订阅里的某个节点，或某个手动节点 */
export type NodeRef =
  | { kind: 'sub'; subscriptionId: string; nodeName: string }
  | { kind: 'manual'; manualNodeId: string };

// ---------- 节点筛选 ----------
export interface NodeFilter {
  subscriptionIds: string[];     // 至少 1 个
  /** 关键词组之间是“且”，组内关键词是“或”。按字面匹配，不区分大小写。最多 3 组 */
  keywordGroups: string[][];
  excludeKeywords: string[];     // 命中任意一个就排除
  /** 高级：手写正则。填了就忽略 keywordGroups。必须兼容 RE2（见 5.4） */
  includeRegex?: string;
  excludeRegex?: string;
}

// ---------- 策略组 ----------
export type PolicyType = 'select' | 'url-test' | 'fallback' | 'load-balance';

export interface HealthCheck {
  url: string;                   // 默认 'http://www.gstatic.com/generate_204'
  intervalSec: number;           // 默认 300
  timeoutMs: number;             // 默认 5000
  toleranceMs: number;           // 默认 50（只有 url-test 用）
  lazy: boolean;                 // 默认 true（只有 Mihomo 用）
}

export type PolicyMember =
  | { kind: 'filter'; filter: NodeFilter }
  | { kind: 'node'; node: NodeRef }
  | { kind: 'policy'; policyId: string }
  | { kind: 'chain'; chainId: string }
  | { kind: 'builtin'; name: BuiltinExitName };

export interface Policy {
  id: string;
  name: string;
  type: PolicyType;
  members: PolicyMember[];       // 有序（fallback 按这个顺序）
  healthCheck: HealthCheck;
  loadBalanceStrategy?: 'consistent-hashing' | 'round-robin' | 'sticky-sessions'; // Mihomo
  /** 为某条路由自动创建的出口组（见 4.6）。删除那条路由时提示一起删 */
  autoForRouteId?: string;
  role?: 'front' | 'exit' | 'general';   // 只影响 UI 摆放，不影响编译
  ui?: { x: number; y: number; collapsed?: boolean };
}

// ---------- 链路 ----------
export interface Chain {
  id: string;
  name: string;                  // 出口名，例如“TW 出口”；不得与任何节点名相同（见 10）
  landing: NodeRef;              // 落地节点
  via: ExitRef;                  // 前置：通常是一个 Policy，也可以是单个节点
  ui?: { x: number; y: number };
}

// ---------- 出口引用 ----------
// PROXY 是小火箭的内置策略：App 首页当前选中的节点。Mihomo 没有对应物，
// 编译 Mihomo 时若有引用，生成一个名为 PROXY 的 select 组（use 全部机场订阅 + 链路 + 手动节点）。
// 没被别处引用的机场订阅也会为它生成 provider；其中没有链接的直接略过，不报错。
// 前置会绕回 PROXY 的链路（前置是含 PROXY 的组）不放进这个组，避免 PROXY → 链路 → … → PROXY 的环。
export type BuiltinExitName = 'DIRECT' | 'REJECT' | 'PROXY';

export type ExitRef =
  | { kind: 'builtin'; name: BuiltinExitName }
  | { kind: 'policy'; policyId: string }
  | { kind: 'chain'; chainId: string }
  | { kind: 'node'; node: NodeRef };

// ---------- 路由 ----------
export type RouteMatch =
  | { kind: 'ruleset'; ruleSetId: string; noResolve?: boolean }        // 规则集库条目（见 5.5）
  | { kind: 'rule'; type: RuleType; value: string; noResolve?: boolean }
  | { kind: 'preset'; preset: 'cn' | 'lan' }                           // 按目标展开（见 5.6）
  | { kind: 'raw'; target: 'shadowrocket' | 'mihomo'; line: string };  // 导入时无法建模的规则，只给对应目标

export type RuleType =
  | 'DOMAIN' | 'DOMAIN-SUFFIX' | 'DOMAIN-KEYWORD' | 'DOMAIN-WILDCARD' | 'DOMAIN-REGEX'
  | 'IP-CIDR' | 'IP-CIDR6' | 'IP-ASN' | 'GEOIP' | 'GEOSITE'
  | 'DST-PORT' | 'PROCESS-NAME' | 'USER-AGENT' | 'URL-REGEX';

export interface Route {
  id: string;
  name: string;                  // 例如“AI 服务”，只给 UI 用，会写进注释
  matches: RouteMatch[];         // 任意一个匹配就命中；编译时每个 match 生成一行规则
  target: ExitRef;
  enabled: boolean;
  note?: string;
  /** 用户确认“这是预期的”的遮蔽（见 10.1）。指纹变化（上游规则集更新出新的重叠）时重新提醒 */
  acceptedShadows?: { byRouteId: string; fingerprint: string }[];
  /** 例外路由（见 4.7）：挂在某条父路由上，永远紧挨着排在父路由上方 */
  exceptionOf?: string;
}

export interface RuleSetEntry {   // 项目里用到的规则集（从库里复制一份，可以自定义）
  id: string;
  name: string;
  category?: string;
  shadowrocketUrl?: string;
  mihomo?: { url: string; behavior: 'classical' | 'domain' | 'ipcidr'; format: 'yaml' | 'text' | 'mrs' };
  /** 锁定到某个 Git 提交（见 10.1.6）。有值时编译输出的是锁定后的 URL */
  pin?: { ref: string; pinnedAt: string; originalShadowrocketUrl?: string; originalMihomoUrl?: string };
}

export interface ProjectSettings {
  ruleSets: RuleSetEntry[];
  defaultHealthCheck: HealthCheck;
  ipv6: boolean;                                  // 默认 false
  shadowrocket: { generalOverrides: Record<string, string>; generalBase?: 'template' | 'imported' }; // imported：只写回原配置的 [General]
  mihomo: { base: 'strict-default' | 'minimal'; overrides: Record<string, unknown> };
}

export interface Passthrough {
  shadowrocket?: {
    general?: { key: string; value: string }[];   // 不在 generalOverrides 里的 [General] 项
    sections?: { name: string; lines: string[] }[]; // [Host] [URL Rewrite] [MITM] [Script] ...
  };
  mihomo?: Record<string, unknown>;               // 不认识的顶层键，例如 tun、sniffer、hosts
}
```

### 4.1 关键设计取舍（实现时不要改）

- **出口统一用名字暴露**：
  - 链路编译成一个以 `Chain.name` 命名的组，路由永远指向这个名字。
  - 两种目标的规则行因此只有出口名不同，测试器也能复用（见 13.7）。
- **订阅 URL 不进项目文件**：
  - 项目文件可以放心备份和分享。
  - 在另一台电脑打开时，提示补全缺失的订阅链接（见 12.1）。
- **节点缓存只存元数据**：
  - 编译时，两种目标都通过“订阅链接 + 名字筛选”引用节点，不需要节点密码。
  - 手动节点是唯一例外，见 5.3 和 6.3。

### 4.2 ID 与名字

- 所有 `id` 用 `crypto.randomUUID()`。
- 名字（订阅、策略组、链路）在项目内**全局唯一**，包括与内置策略名和任何缓存节点名不冲突。冲突由校验器报错（见 10）。
- UI 在创建时自动加后缀 ` 2`、` 3` 去重。

### 4.3 模型操作

- 所有修改通过 `shared/model/ops.ts` 里的纯函数完成：`(project, args) => project`。
- UI 只调用这些函数，撤销和重做直接复用现有 `App.tsx` 的 `history {past, present, future}` 模式。
- 删除被引用的对象时，ops 返回 `{ project, warnings }`，不静默断引用。

### 4.4 节点筛选的语义（两端和预览必须一致）

`compileNodeFilter(filter): { include: string; exclude?: string }`，放在 `shared/compile/filters.ts`：

1. 每个关键词先做正则转义，再在 `keywordGroups` 的每组内用 `|` 连接，得到 `(?:a|b)`。
2. 组之间是“且”的关系。为了兼容 RE2，**不用前瞻**，而是生成所有排列，用 `.*` 连接后再用 `|` 合并。最多 3 组，也就是最多 6 种排列。
   - 小火箭的 `policy-regex-filter` 也按各部分自己的大小写规则拼：两部分都带 `(?i)`（或根本没有分大小写的字母，如 `.*`、`香港`）时用整体 `(?i)`，即原来的格式；都不带时不加；一个带一个不带时，只给带的那部分写成 `(?i:...)`。
   - 应用自己测试、预览这些正则时（`compileShadowrocketRegex`），局部的 `(?i:...)`、`a(?-i)B` 依赖 JS 引擎的 RegExp modifiers。Node 22 和部分 WebView 没有它，这时不能把 `i` 提升成整条正则的标志，而是把作用域里的字母展开成 `[hH]`、字符类补上另一种大小写、`(?s:...)` 里的 `.` 写成 `[\s\S]`；局部 `m` 无法表达时报错。
   - 导入还原成关键词时要守住大小写：关键词总是按 `(?i)` 编译，所以没有 `(?i)` 的正则只有在关键词里没有区分大小写的字母（如 `香港`、`01`）时才还原成关键词，否则保留为正则。
   - 不同组的关键词互相包含或首尾重叠时（`HK` 和 `HK01`、`ABC` 和 `BCD`），`.*` 要求两处出现不重叠，会漏掉 `HK01` 这样的节点。所以再追加能同时满足两组的合并串（`HK01`、`ABCD`）作为备选；3 组时再加“合并串 + 第三组”的排列和三者的合并串。没有重叠时输出与原来完全相同。导入还原时按排列解析出关键词组，再重新编译比对整串。
3. 整体加上前缀 `(?i)`。
4. 如果有 `excludeKeywords`，同样转义后生成 `(?i)(?:x|y)`。

例子：`keywordGroups = [["港","HK","日本","JP"],["专线"]]` 编译为：

```
(?i)(?:(?:港|HK|日本|JP).*(?:专线)|(?:专线).*(?:港|HK|日本|JP))
```

预览、导入还原和编译**必须共用这个函数**。预览用现有的 `compileShadowrocketRegex(include)` 在 JS 里匹配缓存的节点名。

### 4.5 默认值

`shared/model/defaults.ts` 导出 `createEmptyProject()` 和 `DEFAULT_HEALTH_CHECK`，取值见 4 节注释。

### 4.6 多出口目标与“选择方式”

一条路由（包括 Final）可以在 UI 里选多个出口：

- **选 1 个**：`target` 直接指向它。
- **选 2 个或以上**：ops 自动创建一个 `Policy`：
  - 名字 `"<路由名> 出口组"`，`role: 'exit'`，`autoForRouteId = route.id`
  - `members` 依次为选中的出口
  - `target` 指向这个组
- **选择方式**（`Policy.type`）按路由里规则集的 `category` 给默认值：

| 类别 | 默认方式 | 原因 |
|---|---|---|
| AI、金融、账号、Apple ID 等对 IP 敏感的服务 | `fallback` | 出口 IP 稳定，主用挂了才切，避免频繁换 IP 触发风控 |
| 流媒体 | `select` | 解锁区域由人决定 |
| 其他 | `url-test`（容差 50ms） | 自动选最快的，用容差防止来回跳 |

- 用户可以在路由卡片上直接切换方式（见 13.5）。
- 两端都支持这四种方式。小火箭还有 `random`：
  - 只在导入时保留。
  - 编译 Mihomo 时转成 `load-balance` + `round-robin`，并给出警告。
  - UI 不提供 `random` 选项。
- 对链路做测速时，测的是整条链（前置 + 落地）的延迟，在 UI 的提示里说明这一点。

### 4.7 例外：让规则集里的某几条改走别的出口

**需求**：规则集整体走 A，但其中某一条或几条要走 B。例如 `Microsoft.list` 走 PROXY，但其中的 `DOMAIN-SUFFIX,bing.com` 要走美西出口。

**做法**：第一个命中生效，所以把这几条单独拿出来，做成一条**例外路由**，放在父路由上方：

- 例外路由是普通的 `Route`：
  - `exceptionOf = 父路由 id`
  - `matches` 是被拆出来的具体规则（`kind: 'rule'`，从规则集原始行解析而来）
  - `target` 是新出口
  - 默认名字是「<父路由名> 例外」
- 排序约束由 ops 保证：
  - 例外永远紧挨在父路由上方，多个例外按创建顺序排列。
  - 拖动父路由时，例外跟着一起移动。
  - 例外不能单独拖到别处；要“脱离父路由”，在菜单里操作，之后就变成一条普通路由。
- 删除父路由时，一起删除它的例外，同样有撤销 toast。
- 同一个父路由下，指向同一出口的例外合并成一条路由，在里面追加 match。
- 编译：例外就是普通规则行，自然排在父路由的 `RULE-SET` 行前面。两个目标都不需要特殊语法。
- 上游维护：
  - 上游删除了被拆出的条目时，例外依然有效，因为它是独立的规则。
  - 此时在例外上标 info：“规则集中已不再包含此条”，让用户决定是否保留。
- 例外只是遮蔽分析（10.1）的一种“预期遮蔽”：分析时，例外对父路由的遮蔽不报问题。

---

## 5. 编译到 Mihomo

`compileMihomo(project, secrets): { yaml: string; warnings: CompileIssue[] }`，放在 `shared/compile/mihomo.ts`。`secrets` 是 `Record<secretRef, string>`，打开项目时从钥匙串读出，只放在内存里。

### 5.1 输出结构与顺序（固定，保证黄金文件稳定）

```
# rocket-studio-meta: v1 <payload>        ← 第 9 节
<base 设置>                                ← 5.7
dns: ...
proxies:          （只有存在手动节点时才输出）
proxy-providers:
proxy-groups:
rule-providers:
rules:
<passthrough.mihomo 的其余顶层键>
```

- 用 `yaml` 库的 `Document` API 生成。
- 引号规则：
  - 键不加引号。
  - 用户可控或可能含特殊字符的字符串一律双引号，包括：名字、URL、路径、正则、规则行、DNS 地址、`use` 和 `proxies` 列表项、`dialer-proxy` 的值。
  - 固定关键字值不加引号，包括：`type`、`behavior`、`format`、`mode`、`log-level`、`enhanced-mode`、`strategy`。
  - 数字和布尔值不加引号。
  - 用 `yaml` 的 `Scalar` 并设置 `type = 'QUOTE_DOUBLE'` 来实现。
- 缩进 2，行宽不折行（`lineWidth: 0`）。
- 数组用块样式；`use` 和 `proxies` 这类短数组也用块样式，不用 flow。

### 5.2 订阅 → proxy-providers

每个被引用到的订阅（出现在某个 NodeFilter 里，或作为链路的落地）生成一个 provider：

```yaml
proxy-providers:
  机场A:
    type: http
    url: "<订阅 URL>"
    path: "./providers/<subscription.id>.yaml"
    interval: <updateIntervalHours*3600>
    health-check:
      enable: true
      url: "<defaultHealthCheck.url>"
      interval: <defaultHealthCheck.intervalSec>
```

如果订阅设置了 `userAgent`，provider 加上 `header: { User-Agent: ["<ua>"] }`。

### 5.2.1 规则直接指向订阅里的单个节点

Mihomo 的规则不能直接写 provider 里的节点名。分流或兜底的出口是订阅节点时，生成一个和节点同名的 `select` 组（`use: [订阅]`，`filter: ^节点名$`），规则行写法不变。两个订阅里有同名节点都被用作出口，或节点名和某个组重名时，这个组改名为 `节点名 · 订阅名`，规则行写这个名字，各自走到对应订阅的节点。策略组里手选的节点同理：同一个组里选了两个订阅的同名节点时，隐藏子组叫 `组名 · 节点名 · 订阅名`，否则仍是 `组名 · 节点名`。这些自动生成的隐藏组名不会占用用户起的名字：如果已有策略组叫 `Auto · 1`，`Auto` 的第一个隐藏子组就叫 `Auto · 1 (2)`。

### 5.3 链路 → 专用 provider + 出口组

对每个 `Chain`，按落地节点的来源分两种情况。

**落地节点来自订阅（`landing.kind === 'sub'`）**：

```yaml
proxy-providers:
  "<chain.name> · 落地":
    type: http
    url: "<落地订阅 URL>"
    path: "./providers/<chain.id>.yaml"
    interval: <同订阅>
    filter: "^<escapeRegex(nodeName)>$"
    override:
      dialer-proxy: "<via 的出口名>"
proxy-groups:
  - name: "<chain.name>"
    type: select
    use:
      - "<chain.name> · 落地"
```

**落地节点是手动节点（`landing.kind === 'manual'`）**：

- 把节点 URI 转成 Mihomo 代理对象，放进 `proxies:`。
- 在这个代理对象上加 `dialer-proxy: "<via>"`。
- 出口组成员用 `proxies: [节点名]`。
- 用 `shared/subscription/parse.ts` 做 URI → Mihomo 代理对象的转换，支持 ss、vmess、trojan、vless（含 reality）、hysteria2、tuic；不支持的协议报错。

`via` 的出口名取法：

- `policy` 取组名。
- `chain` 取链路名（允许多级链）。
- `node` 不能直接引用订阅节点，编译时自动包一个 `select` 组，命名为 `"<chain.name> · 前置"`。

### 5.4 策略组与筛选

- `Policy` 编译为一项 `proxy-groups`：

  ```yaml
  - name: "<name>"
    type: <type>
    url / interval / timeout / tolerance / lazy   # 按类型输出
    strategy: <loadBalanceStrategy>               # 仅 load-balance
  ```

  - 健康检查参数只对 url-test、fallback、load-balance 输出。
  - `timeout` 单位是毫秒。
- 成员按类型编译：
  - `filter` 成员 → `use: [订阅名...]` + `filter: <include>` + `exclude-filter: <exclude>`。
  - 其他成员 → `proxies: [...]`。
- **一个组里最多一个 filter 成员**。多个 filter 成员时：
  - 每个 filter 生成一个隐藏子组：`"<组名> · <n>"`，带 `hidden: true`，类型与父组相同。
  - 父组的 `proxies` 依次引用这些子组。
- Mihomo 的 `filter` 是 Go 的 RE2 引擎。校验器必须拒绝以下写法，因为 RE2 不支持：
  - `(?=` 、 `(?!` 、 `(?<=` 、 `(?<!`
  - 反向引用 `\1` 到 `\9`
  - 原子组 `(?>`
  - 占有量词 `*+` 、 `++` 、 `?+`

### 5.5 路由 → rules 与 rule-providers

- `ruleset` 匹配会在 `rule-providers` 里生成一项，键为规则集名，`path: "./rules/<ruleSetId>.<ext>"`，`interval: 86400`。然后输出规则：

  ```
  RULE-SET,<键>,<出口>[,no-resolve]
  ```

- 如果规则集没有 `mihomo` 字段：
  - 退回用 `shadowrocketUrl`，按 `behavior: classical`、`format: text` 生成。
  - 同时给出警告：小火箭的 `.list` 可能含有 Mihomo 不认识的行，比如 USER-AGENT。
- `rule` 匹配原样输出 `TYPE,value,出口[,no-resolve]`。以下类型只有小火箭支持，跳过并警告：`USER-AGENT`、`URL-REGEX`。
- `raw` 匹配只输出 `target === 'mihomo'` 的那些。
- 规则集库：`shared/github-catalog.ts` 的 `CatalogRuleSet` 增加 `mihomo?` 字段。
  - blackmatrix7 的条目用这个模板：
    `https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/<Name>/<Name>.yaml`，配合 `behavior: classical`、`format: yaml`。
  - ACL4SSR 和 Loyalsoldier 按各自仓库的 Clash 版本填写。
  - **M1 必须写一个脚本** `scripts/check-catalog.ts`：对所有 URL 发 HEAD 或 GET 请求，确认返回 200，确认 yaml 里有 `payload:`。失败的条目删掉 `mihomo` 字段。

### 5.6 预设

| 预设 | Mihomo | Shadowrocket |
|---|---|---|
| `lan` | `IP-CIDR,192.168.0.0/16,<出口>,no-resolve` 等 RFC1918、链路本地、回环地址段（共 6 行，见 `shared/compile/presets.ts`） | 同左（IP-CIDR 行相同） |
| `cn` | `GEOSITE,CN,<出口>` + `GEOIP,CN,<出口>,no-resolve` | `RULE-SET,<ACL4SSR ChinaDomain.list>,<出口>` + `GEOIP,CN,<出口>,no-resolve` |

`GEOIP,CN` 必须带 `no-resolve`：没被国内域名列表收录的域名不得触发本地 DNS 解析，否则会造成 DNS 泄露。这类域名会落到后面的规则（通常是 Final 的代理出口），仍然可以访问，只是不走直连。（2026-12 联调时由校验器发现）

### 5.7 基础设置与 DNS

`settings.mihomo.base === 'strict-default'` 时输出以下内容，再与 `overrides` 浅合并：

```yaml
mixed-port: 7890
allow-lan: false
mode: rule
log-level: info
ipv6: false
unified-delay: true
tcp-concurrent: true
dns:
  enable: true
  ipv6: false
  enhanced-mode: fake-ip
  fake-ip-range: "198.18.0.1/16"
  fake-ip-filter:
    - "*.lan"
    - "+.local"
  default-nameserver:
    - "223.5.5.5"
    - "119.29.29.29"
  nameserver:
    - "https://223.5.5.5/dns-query"
    - "https://doh.pub/dns-query"
```

`ipv6` 取 `settings.ipv6`。Clash Verge Rev 会用自己的端口等设置覆盖这些值，这是正常的。

### 5.8 Final

规则最后一行固定为 `MATCH,<出口>`。

---

## 6. 编译到 Shadowrocket

`compileShadowrocket(project, secrets): { conf: string; checklist: ChecklistItem[]; warnings: CompileIssue[] }`，放在 `shared/compile/shadowrocket.ts`。

做法：

1. 先构造现有的 `ShadowrocketConfig`（`shared/types.ts`）。
2. 用现有的 `serializeShadowrocketConf` 序列化。
3. 在开头加上元数据行（第 9 节）。
4. 对结果跑一遍现有的 `validateShadowrocketConfig`，把问题映射回模型对象（按名字对应）显示出来。

### 6.1 [General]

`[General]` 取 `DEFAULT_STRICT_TEMPLATE` 的 `[General]` 段，依次叠加 `generalOverrides` 和 `passthrough.shadowrocket.general`，`ipv6` 取 `settings.ipv6`。

导入来的项目（`settings.shadowrocket.generalBase = 'imported'`）不用模板：只输出原配置自己的 `[General]` 键，按原顺序，不补任何默认值；原配置没有 `ipv6` 行、而 `ipv6` 仍是关闭时，也不写这一行。

### 6.2 订阅在小火箭里的两种用法

| `shadowrocketMode` | 含义 | 生成方式 |
|---|---|---|
| `policy-path`（机场默认） | 订阅链接写进配置，组自己拉节点 | `组名 = <type>, policy-path=<URL>, policy-regex-filter=<正则>, ...` |
| `app`（落地默认） | 用户在小火箭 App 里添加这个订阅，配置里按**节点名**引用 | 组成员直接写节点名，或者只写 `policy-regex-filter=<正则>`（不写 policy-path，会在 App 的全部节点里筛选） |

落地订阅必须用 `app` 模式，因为“代理通过”只能在 App 的节点上设置（6.4）。

### 6.3 策略组与筛选

`filter` 成员按订阅拆开处理：

- **筛选只涉及 1 个订阅，且该订阅是 policy-path 模式**：直接写成组参数：`policy-path=<URL>, policy-regex-filter=<srRegex>`。
- **筛选涉及 N 个订阅（N ≥ 2）**：
  - 每个订阅生成一个子组 `"<组名> · <订阅名>"`，类型与父组相同，带各自的 policy-path 和正则。
  - 父组成员依次引用这些子组，健康检查参数与父组相同。
  - 语义与 Mihomo 略有差别：变成两级 fallback 或 url-test。在导出对话框里加一条提示说明。

`srRegex` 的生成：小火箭用 ICU 正则，没有单独的排除参数，所以把排除写成前瞻：

```
include 无 exclude：   (?i)(?:<include 去掉 (?i)>)
include + exclude：    (?i)^(?!.*(?:<exclude 去掉 (?i)>)).*(?:<include 去掉 (?i)>)
```

其他规则：

- `app` 模式订阅的 `filter` 成员：只输出 `policy-regex-filter`，并警告“会匹配 App 内所有订阅的节点”。
- `node` 成员输出节点名。手动节点写进 `[Proxy]` 段，名字 = `ManualNode.name`，值来自钥匙串里的 URI，转换方法沿用现有的 `parseProxyDefinitionLine` 反向逻辑。`[Proxy]` 行按逗号切分，没有转义写法，所以字段值（如密码）里带逗号或换行时不输出这一行，改报 `UNSUPPORTED_MANUAL_NODE` 错误，提示里只写字段名、不写值。同理，vmess / vless / trojan 只写得出 TCP 和 WebSocket 传输，ss 插件只写得出 obfs；gRPC、HTTP/2 等其他传输或插件也报这个错误，而不是悄悄导出成连不上的普通 TCP 节点。
- 健康检查参数：`url=`、`interval=`（秒）、`timeout=`（秒，向上取整）、`tolerance=`（毫秒，仅 url-test）。
- `load-balance` 的 `loadBalanceStrategy` 忽略，并警告。

### 6.4 链路 → 出口组 + App 内“代理通过”清单

小火箭的配置文件没有链式代理语法，链路由用户在 App 里设置。编译时做三件事：

1. 生成出口组：`<chain.name> = select, <落地节点名>`。落地订阅必须是 `app` 模式，否则报错，并在报错里提供“一键改为 app 模式”的快速修复。
2. 前置组照常生成（6.3），名字就是 `via` 的出口名。
3. 往 `checklist` 里加一项：

```ts
{ kind: 'proxy-via',
  text: '在小火箭首页找到节点「TW VPS」→ 点 ⓘ → 代理通过 → 选择「TW 前置」',
  landingNodeName: 'TW VPS', viaName: 'TW 前置' }
```

还要生成一项“添加订阅”清单：每个 `app` 模式的订阅都要提醒用户在 App 里添加。清单里只显示订阅名，不显示 URL；提供“复制链接”按钮。

### 6.5 路由

- `ruleset` 匹配：`RULE-SET,<shadowrocketUrl>,<出口>[,no-resolve]`。没有 `shadowrocketUrl` 时报错。
- `rule` 匹配：以下类型只有 Mihomo 支持，跳过并警告：`GEOSITE`、`PROCESS-NAME`、`DOMAIN-REGEX`。
- `raw` 匹配只输出 `target === 'shadowrocket'` 的那些。
- 每条路由前输出一行注释 `# <route.name>`，让手机上看配置也能读懂。例外路由的注释写成 `# <route.name>（例外：<父路由名>）`。
- 最后一行：`FINAL,<出口>`。

### 6.6 passthrough

`passthrough.shadowrocket.sections` 原样输出在 `[Rule]` 之后，按导入时的顺序。

---

## 7. 黄金样例：VPS 落地 + 机场前置

这是产品要支持的标准用法，也是验收基准。文件放在 `shared/__golden__/`：

- `vps-airport.project.json`
- `vps-airport.secrets.json`（测试用的假链接）
- `vps-airport.mihomo.yaml`
- `vps-airport.shadowrocket.conf`
- `vps-airport.checklist.json`

### 7.1 场景

- 订阅：
  - 「我的 VPS」（落地）：含节点 `TW VPS`、`美西 VPS`。
  - 「机场A」（机场）：含节点 `香港 IPLC 专线 01`、`日本 IEPL 专线 02`、`美国 专线 03`、`香港 普通 04`。
  - 「机场B」（机场）：含节点 `US 专线 A1`、`US 普通 A2`。
- 前置：
  - 「TW 前置」：fallback，取机场A 中名字含“港/HK/日本/JP”且含“专线”的节点。
  - 「美西 前置」：fallback，取机场A 和机场B 中名字含“美国/US”且含“专线”的节点。
- 链路：
  - 「TW 出口」= TW VPS 经 TW 前置。
  - 「美西 出口」= 美西 VPS 经 美西 前置。
- 分流（按顺序）：
  1. 局域网 → DIRECT（预设 lan）
  2. AI 服务（规则集 OpenAI、Claude，可以是任意规则集）→ 美西 出口
  3. 国内 → DIRECT（预设 cn）
  4. Final → TW 出口

### 7.2 假密钥（secrets.json）

```json
{
  "sec-vps": "https://vps.example.com/sub?token=VVV",
  "sec-a":   "https://a.example.com/sub?token=AAA",
  "sec-b":   "https://b.example.com/sub?token=BBB"
}
```

### 7.3 项目要点

`project.json` 由实现者照 7.1 写出来，要求：

- id 用固定字符串，比如 `sub-vps`、`pol-tw-front`、`chain-tw`、`route-ai`。
- 时间戳固定为 `2026-01-01T00:00:00.000Z`。
- 两个前置策略组都用默认健康检查，`intervalSec: 300`。

### 7.4 期望的 Mihomo 输出（vps-airport.mihomo.yaml）

```yaml
# rocket-studio-meta: v1 <由实现生成，测试时只比对行首前缀>
mixed-port: 7890
allow-lan: false
mode: rule
log-level: info
ipv6: false
unified-delay: true
tcp-concurrent: true
dns:
  enable: true
  ipv6: false
  enhanced-mode: fake-ip
  fake-ip-range: "198.18.0.1/16"
  fake-ip-filter:
    - "*.lan"
    - "+.local"
  default-nameserver:
    - "223.5.5.5"
    - "119.29.29.29"
  nameserver:
    - "https://223.5.5.5/dns-query"
    - "https://doh.pub/dns-query"
proxy-providers:
  机场A:
    type: http
    url: "https://a.example.com/sub?token=AAA"
    path: "./providers/sub-a.yaml"
    interval: 86400
    health-check:
      enable: true
      url: "http://www.gstatic.com/generate_204"
      interval: 300
  机场B:
    type: http
    url: "https://b.example.com/sub?token=BBB"
    path: "./providers/sub-b.yaml"
    interval: 86400
    health-check:
      enable: true
      url: "http://www.gstatic.com/generate_204"
      interval: 300
  TW 出口 · 落地:
    type: http
    url: "https://vps.example.com/sub?token=VVV"
    path: "./providers/chain-tw.yaml"
    interval: 86400
    filter: "^TW VPS$"
    override:
      dialer-proxy: "TW 前置"
  美西 出口 · 落地:
    type: http
    url: "https://vps.example.com/sub?token=VVV"
    path: "./providers/chain-usw.yaml"
    interval: 86400
    filter: "^美西 VPS$"
    override:
      dialer-proxy: "美西 前置"
proxy-groups:
  - name: "TW 前置"
    type: fallback
    url: "http://www.gstatic.com/generate_204"
    interval: 300
    timeout: 5000
    lazy: true
    use:
      - "机场A"
    filter: "(?i)(?:(?:港|HK|日本|JP).*(?:专线)|(?:专线).*(?:港|HK|日本|JP))"
  - name: "美西 前置"
    type: fallback
    url: "http://www.gstatic.com/generate_204"
    interval: 300
    timeout: 5000
    lazy: true
    use:
      - "机场A"
      - "机场B"
    filter: "(?i)(?:(?:美国|US).*(?:专线)|(?:专线).*(?:美国|US))"
  - name: "TW 出口"
    type: select
    use:
      - "TW 出口 · 落地"
  - name: "美西 出口"
    type: select
    use:
      - "美西 出口 · 落地"
rule-providers:
  OpenAI:
    type: http
    behavior: classical
    format: yaml
    url: "https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/OpenAI/OpenAI.yaml"
    path: "./rules/bm7-openai.yaml"
    interval: 86400
  Claude:
    type: http
    behavior: classical
    format: yaml
    url: "https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Clash/Claude/Claude.yaml"
    path: "./rules/bm7-claude.yaml"
    interval: 86400
rules:
  - "IP-CIDR,10.0.0.0/8,DIRECT,no-resolve"
  - "IP-CIDR,172.16.0.0/12,DIRECT,no-resolve"
  - "IP-CIDR,192.168.0.0/16,DIRECT,no-resolve"
  - "IP-CIDR,127.0.0.0/8,DIRECT,no-resolve"
  - "IP-CIDR,169.254.0.0/16,DIRECT,no-resolve"
  - "IP-CIDR6,fe80::/10,DIRECT,no-resolve"
  - "RULE-SET,OpenAI,美西 出口"
  - "RULE-SET,Claude,美西 出口"
  - "GEOSITE,CN,DIRECT"
  - "GEOIP,CN,DIRECT,no-resolve"
  - "MATCH,TW 出口"
```

说明：

- 这个场景里没有手动节点，所以不输出 `proxies:`。
- provider 的 `path` 统一用 id：订阅 provider 是 `./providers/<subscription.id>.yaml`，链路 provider 是 `./providers/<chain.id>.yaml`。黄金项目里两条链路的 id 分别是 `chain-tw` 和 `chain-usw`。
- rule-provider 的键用 `RuleSetEntry.name`，path 用 `RuleSetEntry.id`。
- 从目录复制规则集时，`name` 取目录名字里 ` / ` 前面的部分，并去掉首尾空格。例如 “OpenAI / ChatGPT” 变成 “OpenAI”，“Claude / Anthropic” 变成 “Claude”。
- 名字重复时，加后缀 ` 2`。

### 7.5 期望的 Shadowrocket 输出（vps-airport.shadowrocket.conf，只列出关键段落）

```ini
# rocket-studio-meta: v1 <...>
[General]
...（DEFAULT_STRICT_TEMPLATE 的 [General]，ipv6 = false）

[Proxy Group]
TW 前置 = fallback,policy-path=https://a.example.com/sub?token=AAA,policy-regex-filter=(?i)(?:(?:港|HK|日本|JP).*(?:专线)|(?:专线).*(?:港|HK|日本|JP)),url=http://www.gstatic.com/generate_204,interval=300,timeout=5
美西 前置 · 机场A = fallback,policy-path=https://a.example.com/sub?token=AAA,policy-regex-filter=(?i)(?:(?:美国|US).*(?:专线)|(?:专线).*(?:美国|US)),url=http://www.gstatic.com/generate_204,interval=300,timeout=5
美西 前置 · 机场B = fallback,policy-path=https://b.example.com/sub?token=BBB,policy-regex-filter=(?i)(?:(?:美国|US).*(?:专线)|(?:专线).*(?:美国|US)),url=http://www.gstatic.com/generate_204,interval=300,timeout=5
美西 前置 = fallback,美西 前置 · 机场A,美西 前置 · 机场B,url=http://www.gstatic.com/generate_204,interval=300,timeout=5
TW 出口 = select,TW VPS
美西 出口 = select,美西 VPS

[Rule]
# 局域网
IP-CIDR,10.0.0.0/8,DIRECT,no-resolve
...（同 Mihomo 的 6 行）
# AI 服务
RULE-SET,https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/OpenAI/OpenAI.list,美西 出口
RULE-SET,https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/rule/Shadowrocket/Claude/Claude.list,美西 出口
# 国内
RULE-SET,https://raw.githubusercontent.com/ACL4SSR/ACL4SSR/master/Clash/ChinaDomain.list,DIRECT
GEOIP,CN,DIRECT,no-resolve
FINAL,TW 出口
```

- 逗号两侧是否加空格、参数的顺序，都以现有 `serializeProxyGroup` 的输出为准。上面只是示意，生成黄金文件时用实际序列化结果，并人工核对语义。
- 序列化器必须为新输出的 `policy-path` 和 `policy-regex-filter` 处理好正则里的逗号：正则里不得出现英文逗号；如果出现，校验器报错。

### 7.6 期望的清单（checklist.json）

```json
[
  { "kind": "add-subscription", "subscriptionName": "我的 VPS" },
  { "kind": "proxy-via", "landingNodeName": "TW VPS", "viaName": "TW 前置" },
  { "kind": "proxy-via", "landingNodeName": "美西 VPS", "viaName": "美西 前置" }
]
```

### 7.7 往返测试

1. 导入 7.4 的 YAML，得到的项目等价于 7.3（比较时忽略 id、ui、时间戳）。
2. 导入 7.5 的 conf：
   - 有元数据时，完全还原。
   - 删掉元数据行后，按 8.3 的推断规则：
     - 订阅：只能还原机场A 和机场B，因为 VPS 订阅不在配置里。会提示用户补充 VPS 订阅链接。
     - 前置组：还原为策略组。
     - 链路：出口组「TW 出口 = select, TW VPS」只有一个成员，所以提示“可能是链路出口”，让用户确认，并选择它的前置。
     - 分流：全部还原。

---

## 8. 导入

入口函数是 `importConfig(text, hint?) → ImportResult`：

```ts
interface ImportResult {
  project: Project;
  secrets: Record<string, string>;       // 新出现的订阅 URL、节点 URI → 由 UI 写入钥匙串
  findings: ImportFinding[];             // 需要用户确认或补全的事项
  source: 'shadowrocket' | 'mihomo';
  restoredFromMeta: boolean;
}
```

### 8.1 格式识别（`detect.ts`）

- 能解析成 YAML 对象，并且含有 `proxies`、`proxy-groups`、`proxy-providers` 或 `rules` 中任意一个 → `mihomo`。
- 含有 `[Rule]` 或 `[Proxy Group]` 等方括号段落 → `shadowrocket`。
- 都不是 → 当成订阅内容（节点列表），提示“这看起来是订阅，要作为订阅添加吗？”

### 8.2 Mihomo → 模型

| YAML | 模型 |
|---|---|
| `proxy-providers.X`（http） | `Subscription`，按 URL 去重。`kind` 的推断：被某个带 `override.dialer-proxy` 的 provider 使用的 URL → `landing`，其余 → `airport` |
| provider 带 `override.dialer-proxy: G` 和 `filter: ^name$` | `Chain`，落地为 `{sub, nodeName: name}`，`via` 为组 G。如果 filter 不是精确名字，生成 finding，让用户在节点列表里选落地 |
| 普通 provider 自带 `filter` / `exclude-filter`，被组 `use` | 这些 provider 单独成一条筛选成员（同样的 provider 筛选合在一起），和组自己的筛选取交集：关键词形式直接合并成“且”；两条排除正则用 `|` 合并；两条包含正则没法不用前瞻合成 RE2，只保留 provider 的，并生成 finding `provider-filter` 提醒检查 |
| provider 是 `type: file` 或 `inline` | finding：无法作为订阅使用，节点转成手动节点（inline）或跳过（file） |
| `proxies` 里的一项 | `ManualNode`，URI 存入 secrets。用 `parse.ts` 做 Mihomo 对象 → URI 的转换 |
| `proxies` 里带 `dialer-proxy` 的一项 | 再加一个 `Chain`（落地为这个手动节点） |
| `proxy-groups` | `Policy`。`use` + `filter` + `exclude-filter` → 一个 filter 成员：先试着把正则反解析成 `keywordGroups`（能识别 4.4 的生成形式就反解析），失败就放进 `includeRegex` |
| 只含一个 provider（链路专用 provider）的 select 组 | 不单独建 Policy，它就是该 Chain 的出口：`chain.name` 取组名 |
| `type: relay` 组 | 转换成 Chain：最后一个成员是落地，前面的成员合成 via。生成 finding，说明 relay 在 Mihomo 里已废弃，导出时会改用 dialer-proxy |
| `rule-providers` + `RULE-SET,X,T` | 在 `settings.ruleSets` 里加一个条目（URL 与目录匹配时复用目录 id），加一个 route match |
| 相邻且出口相同的规则 | 合并成一条 Route，名字取规则集名或“自定义规则” |
| `GEOSITE,CN,DIRECT` 紧跟 `GEOIP,CN,DIRECT` | 预设 `cn` |
| 6 行私有地址段 | 预设 `lan` |
| `MATCH,T` | `final` |
| 其他规则类型 | 能对应到 `RuleType` 的转成 `rule`，否则转成 `raw`（target 为 mihomo） |
| 其余顶层键 | 白名单内的键（见 5.7）合并进 `settings.mihomo.overrides`，其余放进 `passthrough.mihomo` |

### 8.3 Shadowrocket → 模型

先用现有的 `parseShadowrocketConf` 解析成 `ShadowrocketConfig`，再提升为模型：

| conf | 模型 |
|---|---|
| 组带 `policy-path=URL` | 订阅：按 URL 去重，`shadowrocketMode: 'policy-path'`，`kind: 'airport'`，名字从 URL 的域名生成，可以改。组 → Policy + filter 成员（正则按 8.2 的方式反解析，同时识别 6.3 的排除前瞻形式） |
| `"<P> · <订阅名>"` 子组 + 父组 P 依次引用它们 | 合并回一个带多订阅 filter 的 Policy P（识别 6.3 生成的形式） |
| 组成员或规则目标是 `PROXY`（且没有同名组） | 内置出口 `{ kind: 'builtin', name: 'PROXY' }`，不是节点 |
| 组成员是节点名，且不在 `[Proxy]` 里 | 来自 App 订阅的节点：建一个占位订阅「App 内订阅」（`shadowrocketMode: 'app'`，没有 URL），节点放进它的缓存。只差大小写的节点名合并成一个，优先用 `[Rule]` 里的写法（规则多半是在 App 里点出来的，用的是真实节点名）。只有某个节点像链路出口（单节点 select 组）时它才是 `landing`，否则是 `airport`。没有链接对小火箭导出没有影响，只是 Mihomo 导出需要：校验给 `target: 'mihomo'` 的 warning，不算错误 |
| `[Proxy]` 段的行 | `ManualNode` |
| 只有一个成员（节点名）的 select 组 | finding：“组「X」可能是链路出口，请选择它在小火箭里设置的『代理通过』” → 用户选了就建 Chain，跳过就保留为普通 Policy |
| `RULE-SET,URL,T` | 规则集条目（URL 匹配目录就复用）+ route match |
| `FINAL,T` | `final` |
| 一组单条规则紧挨在 `RULE-SET,X,T1` 上方，出口不是 T1，并且这些规则都能在 X 的内容里找到 | 标记为 X 所在路由的例外（`exceptionOf`）。需要先拉取 X；拉取失败就当普通路由处理。Mihomo 导入同理 |
| `[General]` | 已知键（含 `ipv6`）全部按原顺序 → `generalOverrides`，其余 → `passthrough.shadowrocket.general`；`generalBase = 'imported'`，导出时原样写回，不加模板默认值 |
| 其他段落 | `passthrough.shadowrocket.sections` |

### 8.4 元数据优先

1. 如果文件第一行是 `# rocket-studio-meta: v1 ...`，先解码。
2. 计算配置正文（去掉第一行）的 SHA-256，和元数据里的 `bodyHash` 比较：
   - **一致**：直接用元数据里的模型。订阅 URL 从正文里补回：Mihomo 从 provider url 取，小火箭从 policy-path 取。`restoredFromMeta = true`。
   - **不一致**（文件被手动改过）：用推断导入（8.2 或 8.3），然后用元数据里的模型补全链路、订阅 kind、路由名和 UI 位置（按名字对应），再加一条 finding：“配置在外部被修改过，已按文件内容为准”。

---

## 9. 元数据块

```
# rocket-studio-meta: v1 <base64url(deflateRaw(utf8(JSON)))>
```

JSON 的结构：

```json
{ "v": 1,
  "bodyHash": "<sha256 hex of the config body after this line>",
  "project": <Project，去掉所有 *SecretRef 对应的值，subscription.cache 也去掉> }
```

- 必须是单行，放在文件第一行。
- 编码和解码函数放在 `shared/meta.ts`，用 `fflate.deflateSync` 和 `inflateSync`。
- **元数据里不得出现任何 URL 或密钥**：测试时用黄金样例的 secrets 字符串做全文搜索，结果必须为 0。
- 元数据超过 200 KB 时不写，并给出警告。

---

## 10. 校验（模型层）

放在 `shared/model/validate.ts`，返回 `ModelIssue { severity, code, message, ref: {kind, id}, target?: 'shadowrocket'|'mihomo', fix?: ModelFix }`。

| code | 级别 | 条件 |
|---|---|---|
| `NAME_DUPLICATE` | error | 订阅、策略组、链路的名字之间重复，或与内置策略重名 |
| `NAME_COLLIDES_NODE` | error | 策略组或链路的名字等于某个缓存节点名（例如把链路命名为「TW VPS」） |
| `NAME_INVALID_CHARS` | error | 名字含 `,` `=` `[` `]`、换行或控制字符 |
| `FILTER_EMPTY` | error | 筛选在当前缓存中匹配到 0 个节点（缓存为空时降为 warning） |
| `FILTER_FEW` | warning | fallback 或 url-test 只匹配到 1 个节点 |
| `REGEX_INVALID` | error | 手写正则在 JS 中编译失败 |
| `REGEX_NOT_RE2` | error（target 为 mihomo） | 含有 RE2 不支持的写法（见 5.4） |
| `REGEX_HAS_COMMA` | error（target 为 shadowrocket） | 正则含英文逗号 |
| `CHAIN_LANDING_MISSING` | warning | 落地节点不在订阅缓存里 |
| `CHAIN_CYCLE` | error | via 的展开结果包含链路自己或落地节点（DFS 检测，策略组之间互相引用也要查） |
| `CHAIN_LANDING_NOT_APP` | error（target 为 shadowrocket） | 落地订阅不是 `app` 模式；快速修复：改为 app 模式 |
| `REF_DANGLING` | error | 引用了不存在的对象 |
| `RULESET_NO_TARGET_URL` | error 或 warning | 规则集缺少对应目标的 URL：Shadowrocket 缺失时为 error；Mihomo 缺失时为 warning，会退回用 text |
| `RULE_TARGET_ONLY` | info | 规则只在一个目标里生效（例如 PROCESS-NAME 只在 Mihomo，USER-AGENT 只在小火箭） |
| `ROUTE_UNREACHABLE` | warning | 路由排在一条必定命中的规则之后，或者完全被前面的路由覆盖（只检查完全相同的 match） |
| `UNUSED_POLICY` | warning | 策略组没有被任何分流、Final、策略组或链路用到，多半是改到一半（自动多出口组除外） |
| `UNUSED_CHAIN` | warning | 链路建好了，但没有分流、Final 或策略组在用。只报完全没被引用的，所以没被用的链路，它的前置组不会再报一次 |
| `SUB_NO_SECRET` | error | 订阅缺少 URL（例如在新电脑上打开） |
| `POLICY_EMPTY` | error | 策略组没有成员 |
| `RULE_SHADOWED` | warning | 本路由的规则被上方出口不同的路由抢先命中（10.1） |
| `RULE_REDUNDANT` | info | 本路由的规则被上方出口相同的路由覆盖，属于无害的重复（10.1） |
| `RULE_PARTIAL_OVERLAP` | info | 部分重叠，通常是有意为之的例外（10.1） |
| `RULESET_UNSUPPORTED_LINES` | warning | 规则集里有当前目标不支持的行，例如 Surge 专用类型（10.1.2） |
| `RULESET_FETCH_FAILED` | warning | 规则集拉取失败，无法分析也无法预览 |
| `RULESET_TOO_LARGE` | warning（target 为 shadowrocket） | 行数超过 `IOS_RULESET_MEMORY_LINE_LIMIT` |

现有的 `validateShadowrocketConfig` 继续对编译后的小火箭配置运行，结果显示在导出面板里。

### 10.1 规则重叠与遮蔽分析

**为什么要做：**

- 规则从上到下匹配，第一个命中的生效。
- 规则集多半直接引用 GitHub 上别人维护的 `.list`，体积大，彼此常有重叠。例如：
  - `Microsoft.list` 和 `Ai_other.list` 都可能包含 Copilot、Bing 的域名。
  - `Apple.list` 和 `AppleIntelligence.list` 有交集。
  - 国内直连列表里混进了某个海外 AI 服务的 CDN。
- 上游更新还可能在你什么都没改的情况下引入新的冲突。

这些问题光看规则列表看不出来，所以由应用分析并提示。

代码放在 `shared/analysis/`，在 Web Worker（`analysis.worker.ts`）里运行。

#### 10.1.1 输入

- 按当前“预览目标”分析：两个目标用的规则集 URL 和内容可能不同。
- 把路由逐条展开成具体条目 `Entry { routeId, source: {ruleSetId?|preset?|rule}, type, value, raw }`：
  - `rule`：直接取。
  - `ruleset`：取缓存的内容，解析方法见 10.1.2。
  - `preset`：`lan` 展开成 CIDR 条目；`cn` 里的 GEOSITE 和 GEOIP 标为不透明。
- Final 不参与分析。

#### 10.1.2 规则集内容解析（`ruleset-parse.ts`）

**支持的格式：**

- 经典文本（Surge、Shadowrocket、Clash 的 classical text）：每行 `TYPE,value[,options]`。
  - 忽略空行，以及以 `#`、`//`、`;` 开头的注释行。
- 纯域名列表（DOMAIN-SET）：`.example.com` 当作 SUFFIX，`example.com` 当作 DOMAIN。
- Clash YAML 的 `payload:`：
  - `behavior: classical`：按经典文本解析。
  - `behavior: domain`：`+.x` 当作 SUFFIX，`*.x` 当作 WILDCARD，其他当作 DOMAIN。
  - `behavior: ipcidr`：当作 IP-CIDR 或 IP-CIDR6。
- `mrs` 二进制格式：整个规则集标为不透明，给出 info。

**支持情况统计：**

- 逐行检查规则类型当前目标是否支持，统计后产生 `RULESET_UNSUPPORTED_LINES`，在规则集详情里列出这些行。
- 例子：从 GitHub 引用 Surge 目录下的 `.list` 给小火箭用，里面可能有小火箭不认识的类型。

#### 10.1.3 覆盖关系 `covers(a, b)`（a 在上，b 在下）

返回值是 `full`、`partial`、`none` 或 `unknown`：

| b 的类型 | a 的类型与条件 | 结果 |
|---|---|---|
| DOMAIN `d` | DOMAIN 与 `d` 相等；SUFFIX `s` 且 `d == s` 或 `d` 以 `.s` 结尾；KEYWORD `k` 且 `d` 包含 `k`；WILDCARD 或 DOMAIN-REGEX 匹配 `d` | full |
| SUFFIX `t` | SUFFIX `s` 且 `t == s` 或 `t` 以 `.s` 结尾；KEYWORD `k` 且 `t` 包含 `k` | full |
| SUFFIX `t` | DOMAIN 等于 `t` 或以 `.t` 结尾；SUFFIX 是 `t` 的子域 | partial |
| KEYWORD `w` | KEYWORD `k` 且 `w` 包含 `k` | full |
| KEYWORD `w` | DOMAIN 或 SUFFIX 包含 `w` | partial |
| IP-CIDR(6) `n` | CIDR 包含 `n` | full |
| IP-CIDR(6) `n` | CIDR 被 `n` 包含，或与 `n` 有交集 | partial |
| 任意类型 | 两条规则规范化后的字符串完全相同（类型、值都相同，选项除外） | full |
| GEOIP、GEOSITE、IP-ASN、AND/OR/NOT、URL-REGEX、USER-AGENT、PROCESS-NAME、DST-PORT | 其他情况 | unknown，不报 |

- 域名比较前统一转小写，并去掉末尾的点。
- 域名类规则和 IP 类规则之间不做比较。

#### 10.1.4 算法与性能

从上到下遍历路由。每个条目**先查询**它是否已被前面的路由覆盖，**再插入**索引。索引只记录“第一个占据者”，与先匹配先生效的语义一致。

索引的结构：

| 数据 | 结构 |
|---|---|
| DOMAIN | `Map` |
| SUFFIX | 按标签倒序的字典树：`com → microsoft → copilot`，节点上记录占据它的路由 |
| KEYWORD、WILDCARD、REGEX | 数组线性扫描；KEYWORD 超过 500 条时改用 Aho-Corasick |
| CIDR | IPv4 用 `number`、IPv6 用 `bigint`，存成“按起点排序、互不重叠”的区间表并带占据者，二分查找；插入时只登记尚未被占据的部分 |

**性能要求：**

- 20 万条目的总量，在普通笔记本上 1 秒内完成。
- 带一个基准测试（`analysis.bench.test.ts`），CI 上的阈值放宽到 5 秒。

**何时运行：**

- 路由或规则集内容变化后，防抖 500ms 再运行。
- 结果按（路由顺序 + 各规则集内容的 sha256）缓存。

#### 10.1.5 结果与分类

按（下方路由 L，上方路由 E）汇总：`full` 数量、`partial` 数量，并各保留最多 50 条样例，每条样例记录双方的来源（规则集名和原始行）。分类如下：

| 条件 | 问题 |
|---|---|
| E 与 L 出口不同，且 `full > 0` | `RULE_SHADOWED`（warning）：“Microsoft 中有 23 条会先被「AI 服务」命中，走 AI 而不是 PROXY” |
| E 与 L 出口相同，且 `full > 0` | `RULE_REDUNDANT`（info） |
| `partial > 0` | `RULE_PARTIAL_OVERLAP`（info） |
| L 的所有可分析条目都被完全覆盖 | `ROUTE_UNREACHABLE`（warning，替代第 10 节原来的简单判断） |

- 指纹 = sha256（排序后的被遮蔽条目 raw 列表 + E.id）。
- 如果 `L.acceptedShadows` 里有相同的 `(E.id, 指纹)`，这项问题降为 info，并显示“已确认”。

#### 10.1.6 规则集缓存、更新与锁定

- 用 Rust 的 `ruleset_fetch` 拉取（第 11 节）：
  - 内容缓存在应用缓存目录。
  - 带 ETag 和 Last-Modified 条件请求。
  - 应用运行时每 24 小时刷新一次。
- 内容的 sha256 变化时重新分析，并和上一次的结果比较。出现新的遮蔽时，发系统通知，并在问题列表里标“新”：“规则集 Ai_other 更新后，新增 12 条与「Microsoft」冲突”。
- **锁定版本**（可选，针对 `raw.githubusercontent.com/<o>/<r>/<branch>/<path>` 和 `cdn.jsdelivr.net/gh/<o>/<r>@<ref>/<path>` 两种 URL）：
  - 用 `github_resolve_commit` 查到该路径最新的提交 SHA，把 URL 里的分支替换成 SHA，写入 `pin`。
  - 锁定后，上游再怎么改，手机和电脑拉到的都是同一份内容。
  - “更新到最新”时，先显示行数增减和会新增的冲突，确认后再换 SHA。
  - 在冲突详情里点“这是预期的”时，顺带建议锁定版本。
- 粘贴 `github.com/.../blob/...` 链接时，用现有的 `normalizeGitHubUrl` 转成 raw 链接。

---

## 11. Rust 后端（Tauri commands）

所有 command 都返回 `Result<T, AppError>`，`AppError` 序列化为 `{ code, message }`。message 里不得包含 URL 的查询串：记录或返回 URL 时，统一用 `redact_url()` 把 query 改成 `?…`。

| command | 参数 | 返回 | 说明 |
|---|---|---|---|
| `fetch_text` | `{ url, userAgent?, maxBytes?=20MB, timeoutMs?=20000 }` | `{ status, text, subscriptionUserinfo? }` | 只允许 http 和 https；流式读取，超过上限就中止；最多 5 次重定向，重定向后仍然只允许 http 和 https；解析 `subscription-userinfo` 响应头 |
| `resolve_domain` | `{ host }` | `{ ips: string[] }` | 用 hickory 和系统 DNS，超时 5 秒 |
| `probe_exit_ip` | `{ proxyPort }` | `ExitProbeResult` | 通过 `http://127.0.0.1:<port>` 代理请求 `http://ip-api.com/json/?lang=zh-CN`，移植 `server/index.ts` 里的现有逻辑 |
| `secret_set` / `secret_get` / `secret_delete` | `{ projectId, key, value? }` | | 用 keyring，service 为 `rocket-studio`，account 为 `<projectId>/<key>` |
| `secret_get_many` | `{ projectId, keys }` | `Record<key,string>` | 打开项目时一次性读出 |
| `project_list` | | `{ id, name, updatedAt, path }[]` | 读取应用数据目录 `projects/*.rsproj.json` |
| `project_load` / `project_save` / `project_delete` | | | 保存时先写临时文件再 rename，保证原子写入；保存前用 serde 校验 `schemaVersion` |
| `project_export` / `project_import_file` | | | 配合 dialog 选择路径；导出的项目文件不含密钥 |
| `write_text_file` | `{ path, text }` | | 只允许写入用户刚刚通过 save dialog 选择的路径：Rust 端记住最近一次 dialog 返回的路径，不匹配就拒绝 |
| `publish_lan_start` | `{ text, fileName, ttlSec?=600, bindIp }` | `{ url, expiresAt }` | 见 11.1 |
| `publish_lan_stop` | | | |
| `publish_loopback_once` | `{ text, fileName, ttlSec?=120 }` | `{ url }` | 只绑定 127.0.0.1，下载一次后立即失效；给 Clash Verge Rev 一键导入用 |
| `ruleset_fetch` | `{ url, force? }` | `{ text, sha256, fetchedAt, changed }` | 缓存在应用缓存目录，带 ETag 和 Last-Modified；大小上限 20MB |
| `github_resolve_commit` | `{ owner, repo, ref, path }` | `{ sha }` | 请求 `api.github.com/repos/{o}/{r}/commits?path=&sha=&per_page=1`，不带认证；遇到限流返回可读的错误 |
| `list_lan_ips` | | `{ name, ip }[]` | 用 if-addrs，只返回私有网段的 IPv4 |
| `mihomo_check`（M4） | `{ yaml }` | `{ ok, output }` | 在 PATH 里找到 `mihomo` 才可用；写入临时目录后执行 `mihomo -t -d <tmp> -f <file>` |

### 11.1 局域网发布

- 用 axum，绑定在 `bindIp:0`（随机端口）。路径为 `/<32 字节随机 token 的 base64url>/<fileName>`。
- 只响应这一个路径的 GET 请求，其他请求一律返回 404。响应头：`Content-Type: text/plain; charset=utf-8`、`Cache-Control: no-store`。
- TTL 到期或调用 stop 后关闭监听。同一时间只有一个发布。
- **只允许发布小火箭配置。** Mihomo 配置只能走 `publish_loopback_once` 或保存为文件。
- UI 必须明确提示：配置里含有机场订阅链接，局域网内知道这个链接的人都能下载，到期自动失效。

### 11.2 Clash Verge Rev 一键导入

1. 调用 `publish_loopback_once` 拿到 `http://127.0.0.1:<port>/<token>/rocket-studio.yaml`。
2. 用 opener 打开 `clash://install-config?url=<encodeURIComponent(url)>&name=<encodeURIComponent(projectName)>`。
3. 如果 Verge 没有安装，或者 120 秒内没有来下载，UI 提示改用“保存文件后在 Verge 里导入本地文件”。

---

## 12. 安全

### 12.1 密钥

- 订阅 URL、手动节点 URI 只存在系统钥匙串里；内存里由 `useSecrets()` store 持有。项目文件和 localStorage 都不存。
- 在另一台电脑打开项目时，`SUB_NO_SECRET` 会报错，订阅卡片显示“补全链接”输入框。
- 日志用 `tauri-plugin-log` 时，必须在 JS 和 Rust 两端都过滤 URL 的 query。

### 12.2 导出物也是秘密

- Mihomo YAML 和 `policy-path` 模式的小火箭配置都含订阅 URL。导出对话框要显示一个“含订阅链接”的标记。
- “复制到剪贴板”之后，30 秒后提示是否清空剪贴板（可选功能）。

### 12.3 Tauri 配置

- `tauri.conf.json` 的 CSP：

  ```
  default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src ipc: http://ipc.localhost
  ```

- capabilities 只放这些：
  - 自定义 commands
  - `dialog:allow-open`、`dialog:allow-save`
  - `opener:allow-open-url`，scope 为 `clash://*` 和 `https://github.com/*`
  - `window-state:default`
- 不启用 shell 插件，不启用 fs 插件，文件读写全部走自定义 command。
- 外部订阅内容（节点名等）在 UI 里一律当文本渲染，不得使用 `dangerouslySetInnerHTML`。节点名在入模型前已经过 `sanitizeNodeName`。

---

## 13. 界面与交互

整体沿用现有的浅色、克制的工作台风格（上一版 UI 重设计的风格），并跟随系统的深色模式。v1 只做中文。

### 13.1 窗口与菜单

- 原生菜单：
  - 文件：新建、打开、导入配置、导出、最近项目
  - 编辑：撤销、重做
  - 视图：分流、拓扑、显示或隐藏右栏
  - 帮助
- 快捷键：

| 操作 | 快捷键 |
|---|---|
| 撤销 / 重做 | ⌘/Ctrl+Z、⇧⌘/Ctrl+Shift+Z |
| 保存 | ⌘/Ctrl+S（其实一直在自动保存，按下只是给出确认提示） |
| 导出 | ⌘/Ctrl+E |
| 新增路由 | ⌘/Ctrl+K |
| 删除选中对象 | Delete |

- 窗口位置和大小由 window-state 插件记忆。最小尺寸 1100×700。
- 自动保存：修改后 800ms 防抖写入；标题栏显示“已保存”或“保存中”。关窗口或退出时先立刻保存还在防抖里的修改；保存失败就不关窗口，提示可以重试或选择不保存关闭。返回首页同理。

### 13.2 首页

- 最近项目列表：名字、更新时间、订阅数、路由数。
- 两个大按钮（不做场景向导：产品是通用的编辑器，不绑定某一种用法）：
  1. **新建项目**（主按钮）：直接进编辑器。空状态里给出三步提示：添加订阅 → 在落地节点上点「+链路」并选前置 → 添加分流。
  2. **导入配置**：可以拖放文件、选文件、粘贴文本或输入 URL；自动识别格式（8.1）。
- 导入完成后，如果有 findings，进入 13.9 的“导入确认”面板。

### 13.3 编辑器布局（三栏）

```
┌ 顶栏：项目名 ▾ · 撤销/重做 · [预览目标: 小火箭 | Mihomo] · 校验徽标(✕2 ⚠3) · [导出] ┐
├────────────┬──────────────────────────────────────────┬────────────────┤
│ 左栏 280px │ 中栏：Tab [分流] [拓扑]                  │ 右栏 340px     │
│ 订阅       │                                          │ 检查器（选中项）│
│ 规则集库   │                                          │ 问题列表        │
│            │                                          │ 测试器          │
└────────────┴──────────────────────────────────────────┴────────────────┘
```

### 13.4 左栏：订阅

- 订阅卡片显示：
  - 名字
  - 落地或机场徽标
  - 节点数
  - 流量条（已用 / 总量）
  - 到期日（7 天内到期标橙色）
  - 刷新按钮
  - 最近一次错误
- 点击卡片展开节点列表：按地区分组（`inferRegionFromNodeName`），可以搜索；每个节点显示协议标签。
- 节点可以拖到中栏：
  - 拖到某个出口上 → 加为成员。
  - 拖到空白处 → 新建链路，这个节点作为落地。
- “添加订阅”：
  1. 粘贴 URL，选择“机场”或“自建落地（VPS）”。选项下面一句话说明区别：机场是服务商的订阅，节点可直接用，也可作为连 VPS 时经过的“前置”跳板；落地是自建服务器，流量最终从这里出去，通常要经机场节点中转（链路）。
  2. 立刻拉取并显示节点预览。
  3. 确认后保存，URL 写入钥匙串。
- 规则集库：
  - 沿用 `GitHubRuleSetModal` 的分类浏览，但改成左栏的折叠面板。
  - 条目可以拖到中栏的某条路由（追加 match），或拖到空白处（新建路由）。

### 13.5 中栏：分流（默认视图）

用户心里的“一个规则或规则集就是一个框”，在这里实现。

- 纵向有序列表，每条路由是一张卡片。卡片左侧是拖拽手柄（dnd-kit），顺序就是优先级。
- 卡片的内容：

```
┌──────────────────────────────────────────────────────────────┐
│ ⠿  AI 服务                                    → [美西 出口 ▾] │
│    [OpenAI ×] [Claude ×] [+ 添加]                              │
│    （多出口时）方式：[故障转移 ▾]  主用 美西 出口 · 备用 TW 出口   │
└──────────────────────────────────────────────────────────────┘
```

- 出口下拉框：
  - 可以搜索；分组显示：链路、策略组、DIRECT / REJECT、节点。
  - 支持多选：勾选第二个出口时，卡片上出现“方式”下拉框（4.6）。
  - 方式的选项文案：手动选择、自动选择（延迟最低）、故障转移（按顺序）、负载均衡。每一项都带一句说明。
  - 默认值按 4.6 的表格。AI 类默认“故障转移”，下拉框旁边用灰字写原因。
  - 多出口时可以拖动芯片调整顺序（fallback 依赖这个顺序）。
- match 芯片：
  - 规则集显示名字，悬停显示 URL 和行数（复用现有的 inspect-ruleset 逻辑，经 `ruleset_fetch` 获取）。**点击芯片打开规则集浏览器**（13.11）。
  - 单条规则显示 `DOMAIN-SUFFIX google.com`。
  - 只在一个目标里生效的芯片带小标记（「仅 Mihomo」）。
- “添加路由”（⌘K）是一个命令面板：
  - 可以搜索规则集，也可以直接输入域名、IP 或 CIDR，自动识别成规则类型。
  - **粘贴规则集链接**（`.list` / `.txt` / `.conf` / `.yaml` / `.mrs`）：整份当作一个 RULE-SET，而不是把链接的主机名当成域名规则。链接能对上规则集库（如 blackmatrix7 的 `…/Shadowrocket/Twitter/Twitter.list`）就用库里的条目（含 Mihomo 对应的 Clash yaml 与推荐出口）；项目里已有同一链接的规则集就复用它；否则新建一个规则集（名字取文件名，Mihomo 侧对 blackmatrix7 链接自动换成 `/Clash/…yaml`，其他 `.list` 以 classical text 引用）。
  - **批量输入**：一次粘贴或输入多条域名 / IP / CIDR / `TYPE,VALUE`，用逗号、顿号、分号、空格或换行分隔，生成“N 条规则”一项，选中后一条分流里放进这 N 条规则（去重；识别不了的项会列出来，不会进规则）。批量里的单个词（没有点）不算域名，以免把“apple music”这样的搜索词当成规则；只有空格分隔时，全部都能识别才算批量。粘贴多行时，`#` 和 `//` 开头的注释行会被丢掉。
  - 可以多选，最后选择出口，一次生成一条路由。
  - **新分流自动放到正确位置**：新分流加在末尾。若加入后它的规则**全部**会先被上方某条出口不同的分流命中（例如先有整份 Twitter 规则集走代理，再加“其中几个域名直连”），它永远不会生效，此时自动把它移到最早覆盖它的那条分流上面，并弹出可撤销的提示“已把「X」放到「Y」上面……”。**自动上移只改规则顺序，不动拓扑画布**：出口卡片默认按规则顺序排列，上移会改变这个顺序时，把移动前的出口顺序记进 `project.layout.overview.exitOrder`，卡片原地不动（拖放过的卡片本来就固定）；之后新增的出口卡片排在后面。用户点“自动排版”才按新的规则顺序重排（同时忘掉手动位置）。卡片里的分流芯片仍按规则顺序列出，因为芯片顺序表示优先级。只覆盖了一部分时**不自动移动**，弹出提示“「X」中有 N 条会先被上方的「Y」命中，不走你选的出口。建议上移到它上面”，带一键“移到上面”，若上移会反过来抢走上方分流的规则，提示里写明条数；覆盖它的分流出口相同（无害冗余）时什么都不做。**上移会让上方某条分流完全失效时不提示**：那说明上方是一条更窄的例外（例如 twimg.com 单独走某节点、写在整份 Twitter 规则集上面），现有顺序本来就对。冲突徽标照常显示（10.1）。
  - 判断依赖规则集内容：新分流引用了还没下载的规则集时，先在后台下载，下载完（或失败）再做上面的判断；下载失败的规则集不参与判断。
- **新加的规则集在后台下载一次**：无论从“添加分流”、规则集库还是分流卡片上的“+ 添加”加入项目，规则集只要还没缓存就立刻在后台拉取，规则集浏览器（例外）和冲突检查马上可用；失败时弹出错误提示。打开或导入项目时不批量下载（一次新增超过 3 个也不自动下载），以免一下子发出几十个请求。
  - 目标出口的默认值：全是直连类（局域网、国内预设等）→ DIRECT；全是拒绝类 → REJECT；否则先找名字和规则集推荐对得上的组（OpenAI 推荐“AI”，就选名为 AI 的组；已加入项目的规则集沿用目录里的推荐；推荐只是“PROXY”时（Twitter、GitHub 等）直接用 **PROXY**，不去套第一个恰好是“AI”之类专用组），再是第一条链路、第一个策略组，都没有时是 **PROXY**，**不会默默落到 DIRECT**。
  - 目标出口是 DIRECT、而所选规则里有通常需要代理的（OpenAI 等）时，出口下方显示黄色提示“「OpenAI」通常需要经代理访问，当前目标出口为 DIRECT（直连）”，带一键“改为 …”。从 DIRECT 卡片上点“新建分流”时也会提示。
- 列表底部固定显示 **Final** 卡片：不能拖动，可以选出口（也支持多选和方式）。
- 某条路由有问题时，卡片左边框标红或橙色，悬停显示问题。
- **例外**（4.7）：显示在父路由卡片内部、规则芯片下方的缩进区，例如 `↳ 例外 2 条 → 美西 出口`，可以展开或收起。
  - 例外的出口可以直接改。
  - 例外里的单条规则可以删除；删光了，这条例外也就删了。
  - 视觉上让人一眼看出“这几条从规则集里拿出来、改走别处”。
- **冲突徽标**（10.1）：卡片右上角显示，例如 `⚠ 23 条被「AI 服务」抢先`、`冗余 5`、`已确认`。点击后右栏打开“冲突详情”（13.7）。
  - 拖动排序时，列表实时显示新顺序会造成的冲突数变化，比如在卡片上闪现 `+12 / −23`，松手前就能看到后果。

### 13.6 中栏：拓扑

拓扑有两种视图，右上角切换，默认「概览」。

**概览（默认）**：按“流量去哪”归类，而不是一条规则一个节点。导入一份几十条分流、几十个组的真实配置，画布上也只有十来张卡片、十来条线。

```
分流 → 出口（一张卡片，分流列在卡片里）→ 子策略组 / 链路 → 节点来源（订阅、手动节点）
```

左上角图例按这个顺序写“分流 → 出口 → 子策略组 → 节点来源”，旁边的 ⓘ 展开操作说明（不再在画布上常驻提示，免得盖住卡片）。图例和右侧工具条（搜索、+ 策略组、+ 订阅、概览 / 详细）在同一条栏里，画布变窄时换行；适配视图时卡片从这条栏下方开始排。

- **出口卡片**：每个出口一张：策略组、链路、单个节点、DIRECT / PROXY / REJECT。
  - 卡片里用芯片列出“走此出口的分流”，按规则顺序；芯片前用小字标出规则类型（规则集 / 后缀 / 域名 / 关键词 / IP / GeoIP，多种混在一起是“混合”）；兜底显示为虚线芯片“FINAL（兜底）”，例外分流带“例外”前缀，有冲突的分流带红点，停用的划线。
  - 成员完全一样的组（同方式、同一组成员）合成一张卡片，标题用组名：“AI、Google 等 15 个”，副标题“15 个策略组，成员相同”；卡片上列出组名，每个组名后面标着走它的分流条数。组名最多先显示 8 个，其余收在「全部 N 个」按钮里，点开可以展开、收起。点组名会只看这个组：卡片只列走这个组的分流（“只看「AI」· 1 条分流”），右侧检查器同时打开这个组；再点一次组名，或者点「显示全部」，就回到全部分流。这只是看的方式，不改配置。检查器里，策略组的「使用情况」会列出走这个组的每条分流，以及各自用到的规则集，点规则集名就能打开规则集浏览器，看里面的每条规则。
  - 卡片顺序按它第一条分流的位置，从上往下读大致就是规则顺序。
- **连线只表示“由什么组成”**：出口 → 它包含的子组 / 链路的前置 → 订阅。分流本身没有连线。组里可选的 DIRECT / PROXY / REJECT 写在卡片底部（“含 PROXY”），不画线。
  - **共用的子组不逐条画线**：一个组被 3 个及以上的组列为成员时（机场模板里每个应用组都带的 Auto、Fallback），它是“大家都能选的一个选项”，不是各组自己的组成部分。这些线不画，用到它的组在底部写“含 Auto / Fallback / PROXY”；它自己的卡片照常显示，连着它的订阅，并注明“N 个组把它列为可选项”。叠起来的卡片按里面的组数计数。
  - **本地网络卡片**：放在订阅那一列，表示直连流量不经过任何节点、从本机所在的网络出去。DIRECT 卡片和成员里有 DIRECT 的组用虚线连到它。
  - **PROXY 的虚线**：PROXY 卡片用虚线连到机场订阅，表示它走的是小火箭首页当前选中的那个节点，节点来自这些订阅。
  - 这两种虚线只用来画图，配置里没有对应的东西：不能断开、不能改接，往「本地网络」上连线会提示“要直连请把分流拖到 DIRECT，或在组里加入 DIRECT”。
  - **链路的位置**：落地节点在画布上某张 VPS 卡里的链路，就画成那一行，不单独画卡片（见下）。只有落地在手动节点、或 VPS 卡不在当前图层上的链路，才有自己的卡片：分流直接用到的放在出口列；同时又是某个组的成员时，和组一样放到中间列，免得线从出口列往回连。
- **布局自动**：子组和订阅放在指向它们的卡片的平均高度，往下推开避免重叠（这两列卡片之间留 36px，够连线从中间穿过）；用实测高度排版，卡片不会叠在一起。连线从卡片之间的空隙走，不从卡片底下穿过（`src/ui/edgeRouting.ts`）。
- **只有一个来源时不画订阅列**：整个项目只有一个普通来源（一个机场订阅，或只有手动节点）时，订阅卡片和指向它的连线都不画；用到它的卡片底部多一行“节点来源：App 内订阅”（单个节点卡片本来就写了“订阅：…”，不重复）。有两个及以上来源，或有任何落地订阅（链路要从它的节点创建）时，订阅列照常显示。这一列被收起时，它的手动位置和分身保留但不显示，来源变多后原样出现。
- **经 VPS 落地的链路**：一条链路就是「某个前置 + VPS 里的某个节点」，VPS 卡上那一行已经把两样都画出来了，所以**那一行就是这条链路**，不再另画一张链路卡。按配置顺序从左到右读：机场 → 前置 → VPS 那一行 → 用它的组。前置的线接在这一行左边；这一行右边的圆点连到把它列为成员的组。右边的圆点可以直接拖（或点一下再点目标）到某个组，把这条链路加进去，排在组里第一个。点这一行在右栏打开这条链路（改名、换前置、换落地）。分流直接用这条链路时，分流芯片显示在这一行下面；分流也能拖到这一行上，改为直接走它。所以一眼看出哪个前置接哪台落地；前置按它接的行从上往下排，线不交叉。悬停一条链路只点亮它自己那一行的前置，不会把这台 VPS 的所有前置都点亮。行上的线和别的线一样能右键断开、拖动改接，断开的是链路的前置。分流直接用到、又给别人当成员的组（比如既是 twing 的出口、又是中转节点1 的前置的「HK 前置」），和其他前置放在同一列，不放到最右的出口列。
- **连线分散接入**：一张卡片有多条线进出时，每条线有自己的接点，沿卡片左 / 右边均匀排开，按另一端的高度排序，所以十几条线汇到同一个订阅时是扇形而不是一把扫帚；进线超过 3 条的卡片按条数加高（每条 18px）。
- **字号**：卡片标题 14px，芯片、说明 12px，分区标题 11px；适配视图的最小缩放 0.7，缩小后芯片也不低于约 8px。
- 交互：
  - 点分流芯片：右栏打开这条分流。点卡片：打开组 / 链路 / 订阅。
  - **把分流芯片拖到另一张出口卡片上，就是改走那里**，带撤销。拖到叠起来的卡片上：落在组名上就是那个组；落在卡片其他地方，卡片上弹出“移到哪个策略组？”，列出全部组名（大按钮）供选择。
  - **「移到…」**：在分流芯片上右键（触屏长按 0.5 秒）弹出出口列表（策略组、链路、DIRECT / PROXY / REJECT，超过 8 项时带筛选框），当前出口打勾不可选，选中即改走那里，带撤销。触屏上 HTML5 拖放不可用，靠这个改出口；桌面上拖放照旧。
  - 悬停卡片：高亮它的上下游，其余变淡。
  - **搜索**（工具条）：按分流名称、规则集名称 / 链接 / 分类、规则值匹配分流，按名称匹配策略组、链路、订阅。命中的芯片和组名描边高亮，命中卡片及其下游点亮、其余变淡；下拉列出“分流 → 实际出口”（叠起来的卡片写出具体组名，如“Netflix → NETFLIX”），点一条定位到卡片并打开分流；回车定位到第一个命中，Esc 清空。
- **自由摆放**：卡片可以拖动，松手后位置存进项目（`project.layout.overview.positions`，按卡片键，如 `policy:<id>`、`sub:<id>`）；没拖过的卡片照常自动排版。位置只影响画布，不影响编译出的配置（元数据头里会带上，导出再导入后保留）。有手动位置时工具条出现“自动排版”，一键忘掉这些位置。自动排版的卡片会**避开**拖放过的卡片和分身：先摆好有位置的卡片，自动卡片在本列遇到它们时整体下移，不重叠。连线始终由配置算出，与卡片放在哪无关。
- **分身**：有线接入的卡片（子策略组、链路、订阅等）悬停时出现“放一张分身”按钮，或在空白处双击菜单里选。分身是同一个对象的另一张卡片（虚线“分身”标记，可单独移除），位置由用户摆放并保存（`layout.overview.aliases`）。每条线接到离它起点最近的那一张（向左的距离按两倍算），所以把“App 内订阅”的分身放到画布下方，下方出口的线就不必横穿整张图。分身不显示分流芯片、落地节点和“新建分流”，组成它的连线仍从原卡片出发；点击、拖放分流、搜索和悬停高亮都按原对象处理。
- **在此处添加**：双击画布空白处弹出菜单：新建策略组、为每个还没做成链路的落地节点“新建链路”、添加订阅、放一张分身。新卡片出现后放在双击的位置（2 分钟内有效）。也可以把落地订阅卡片里的节点行直接拖到空白处，在松手的位置创建链路。
- 没有任何分流用到的组放在中间列最下面，标“未被引用”。
- 落地订阅卡片列出它的节点；未做成链路的节点旁有“创建链路”：以该节点为落地、经前置策略组（没有就新建“机场前置”，故障转移，成员为全部机场订阅）创建链路，这一行随即变成这条链路（行尾写“→ 出口名”）。
- 文案用正式书面语（“分流”“暂无分流”“更新”“创建链路”），不用口语化说明。
- 左栏可收起为 40px 的窄栏（顶栏按钮或左栏标题旁的按钮），状态记在本机。
- DIRECT 和 REJECT 卡片始终显示（无分流时显示“暂无分流”），方便把广告、追踪类分流直接拖进 REJECT。
- **1-2-3 引导**：只要“① 添加订阅（有订阅或手动节点）② 新建策略组（有非自动生成的组或链路）③ 新建分流（有分流）”还有没完成的，画布上就显示这三步，已完成的打勾，下一步高亮，点击即执行。全新项目显示在画布上方中间、带一句说明；做了一部分时缩成底部中间的一条。三步都完成后不再显示。
- **新建策略组**（工具条“+ 策略组”）：成员默认是“全部机场订阅”的节点筛选（没有机场订阅时用全部订阅），右栏直接展开筛选器，填关键词（如“香港”）即可，默认排除“剩余流量 / 到期”这类信息节点（信息节点也不出现在出口和落地的下拉里）。地区芯片（香港 / 台湾 / 日本 / 新加坡 / 美国）加入的是整组别名，和落地向导一样（“美国”= 美国、美國、US、United States、🇺🇸），所以“🇺🇸 US 01”这类名字也能命中；“上游入口”里点选的链路接在已有成员后面，先点的是主用；项目里还没有任何订阅或手动节点时，不建空组，而是提示“策略组需要节点”并打开左栏的添加订阅。检查器里这个入口叫“按订阅 / 关键词挑节点”，用强调色。
- 右栏的分流检查器里，“目标出口”可以直接改：和分流列表同一个可搜索选择器，能选策略组、链路、DIRECT / REJECT / PROXY 或某一个节点；点名称是换成它，勾复选框是多选（自动生成多出口组）。

**详细**：每条分流一个节点，从左到右分四列，适合做例外、看规则集内容：

```
路由 → 出口（链路/策略组/单个节点）→ 前置 / 子组 → 订阅 / 直连 / 代理 / 拒绝
```

- **子组**：没有路由直接用、只被别的组当成员的组，放在第三列，这样边始终从左往右走。
- **终点**：DIRECT / PROXY / REJECT 和订阅一样是路径的终点，放在最后一列订阅下面。
- 直接指向单个节点的分流（例如 `DOMAIN-SUFFIX,example.com,🇭🇰 HK 01`）有自己的“单个节点”卡片，连到节点所在的订阅。
- 链路节点画成“落地 ⇐ 前置”的胶囊，边用虚线表示 dialer-proxy。
- 交互：
  - 从路由节点的手柄拖到出口，就是改目标。
  - 点击节点，右栏显示它的检查器。
  - 悬停某个出口，高亮所有用到它的路由和它的整条上游。
- 用户拖动后的位置保存到 `ui.x/y`；“重新排列”按钮清空这些位置。
- **规则集节点可以展开**：
  - 展开后显示一个可搜索的虚拟列表，内容同 13.11，高度固定 320px。
  - 把其中一条或多条规则（按住 ⌘/Ctrl 多选）**拖到另一个出口节点上**，就创建例外（4.7）。
  - 松手时弹出小确认框：“将 bing.com 等 3 条改走「美西 出口」”，带撤销。
  - 例外在画布上画成一条从规则集节点分出的细线，指向新出口，线上标出条数。

### 13.7 右栏

**检查器**（按选中对象显示）：

- 策略组：
  - 名字、方式、健康检查（折叠）、成员列表（可拖动排序）。
  - filter 成员的编辑器：
    - 订阅多选。
    - 关键词组：用芯片输入，组与组之间显示“且”。
    - 常用芯片：香港、台湾、日本、新加坡、美国、专线、IPLC、IEPL。
    - 排除关键词。
    - “高级：手写正则”开关，打开后显示编译出的 include 和 exclude，可以直接编辑。
    - **实时预览**：匹配到的节点列表加数量，未匹配的灰显，可以展开。改关键词后 100ms 内刷新。
- 链路：
  - 落地节点选择器（来自落地订阅）。
  - 前置：选择已有策略组，或者“新建前置”（直接内嵌上面的 filter 编辑器）。
  - 出口名。
  - 小火箭说明：“需要在 App 里设置代理通过”。
- 订阅：名字、kind、小火箭用法（policy-path 或 app，附说明）、UA、刷新间隔、补全或替换链接。

**问题列表**：

- 模型层校验和编译层警告，按 error、warning、info 分组。
- 点击跳到对应对象；有快速修复的显示“修复”按钮。

**测试器**：

1. 输入域名、URL 或 IP。
2. 按当前“预览目标”编译。
3. 用现有的 `testRuleMatch` 匹配。Mihomo 目标也先编译成等价的小火箭配置再匹配，但规则按 Mihomo 实际生成的来：去掉 USER-AGENT、URL-REGEX 和小火箭原始规则，保留 DOMAIN-REGEX、只有 Mihomo 链接的规则集，以及本地能判断的 Mihomo 原始规则（DOMAIN 类、IP-CIDR、DST-PORT 等）；GEOSITE、PROCESS-NAME 和其余 Mihomo 原始规则标为“不确定”。
4. 显示结果：命中的路由，加上完整路径，例如“出口 美西 出口 → 落地 美西 VPS ⇐ 前置 美西 前置（候选 2 个节点）”。
5. 显示“同时还会命中、但被遮蔽的规则”，例如“Microsoft（Microsoft.list: `DOMAIN-SUFFIX,bing.com` → PROXY）”。需要扩展 `testRuleMatch`：首个命中之后继续匹配，返回 `shadowed[]`。
6. 沿用现有的“解析 DNS 后重测”按钮。

**冲突详情**（从路由卡片徽标进入）：

- 按上方路由分组，每组显示条目表格：
  - 条目
  - 本路由的来源和出口
  - 抢先命中的来源和出口
- 每组提供三个操作：
  1. **移到它上面**：把本路由移到 E 之上。确认前显示反向影响：“移动后，「AI 服务」有 8 条会被本路由抢先”。
  2. **添加例外**：勾选条目（默认全选），在 E 之上新建路由「<L 名字> 例外」，包含这些具体规则，出口为 L 的出口。
  3. **这是预期的**：写入 `acceptedShadows`，徽标变灰。

### 13.8 （已移除）向导

原先这里是“VPS 落地 + 机场前置”的 4 步向导。它把一种具体用法做成了首页入口，和“通用编辑器”的定位冲突，已删除。同样的配置在编辑器里完成：添加订阅 → 落地节点「+链路」（自动建一个故障转移前置组，可在属性里改）→ 添加分流。7.1 的黄金项目仍是编译器和导入器的验收基准。

### 13.9 导入确认

列出 findings，每一项都给出操作：

- **补全订阅链接**：输入框。
- **疑似链路出口**：选择前置，或标记为“不是链路”。
- **这些组可以合并（可选）**：3 个及以上的手动选择组成员完全一样（机场模板里每个应用一个组、都列全部节点）时提示一次，可以填一个名字合并成一个组：留下第一个组并改名，其余删除，原来指向它们的分流、Final、组成员和链路前置都改指向留下的组。卡片上写明代价：合并后这些应用只能一起切换节点。默认不合并，点「保持分开」即可。
- **无法建模的规则**：显示原文，标明“将原样保留给 <目标>”。

全部处理完，或者点“稍后处理”，就进入编辑器。没处理的项进入问题列表。

### 13.10 导出对话框

- 顶部 Tab：小火箭 | Mihomo。
- 左侧：带行号、只读的预览（简单语法高亮），和上次导出的差异（加减行计数，可以展开 diff）。
- 右侧：
  - 警告列表。
  - 「含订阅链接」标记。
  - 操作按钮：
    - 小火箭：保存文件、复制、局域网发布（显示二维码和倒计时，二维码复用现有的 `qrcode`）。
    - Mihomo：保存文件、复制、一键导入 Clash Verge Rev。
  - 小火箭清单（6.4）：可以勾选的步骤列表，勾选状态按项目保存。
  - **发布为订阅链接（Cloudflare）**，两个 Tab 都显示：
    - 方式：Workers + KV，放在用户自己的 Cloudflare 账号里。第一次发布时建 KV 命名空间 `rocket-studio-subs`、上传 Worker `rocket-studio-subs`（绑定 `SUBS`）并打开它的 workers.dev 路由；之后每次发布都覆盖上传 Worker（脚本在 `src-tauri/src/commands/cf_worker.js`），已有的命名空间按名字复用。
    - 凭据：用户填 Account ID 和 API 令牌（自定义令牌，只要「帐户 · Workers 脚本 · 编辑」和「帐户 · Workers KV 存储 · 编辑」）。保存前先拿它查一次 workers.dev 子域和 KV 列表，通过才存进钥匙串（`__cloudflare__` 作用域）。令牌不回传给前端。账号还没有 workers.dev 子域时提示先在后台打开一次 Workers。
    - 链接：每个项目一个 32 字节随机串（base64url），存在钥匙串里该项目下。小火箭 `…/<串>/shadowrocket.conf`，Mihomo `…/<串>/mihomo.yaml`，一次发布两个都更新；某个格式为空时删掉它的内容。KV 键为 `sha256(串):格式`。
    - Worker 只对对应客户端的 User-Agent 返回（小火箭：含 `Shadowrocket`；Mihomo：含 `mihomo` / `clash` / `stash`），带 `Cache-Control: no-store`；其余一律同样的 404，不区分原因。
    - 手动发布：「发布」/「发布更新」；本机只记已发布内容的哈希，改过配置后提示「配置在这之后改过，还没发布」。「换新链接」生成新串、写入后删掉旧串的内容；「停止发布」删掉内容和本机记录。两个都要再点一次确认。「从钥匙串删除令牌」不影响已发布的链接。
    - 账号绑定：发布时把所用的 Account ID 记在该项目下。之后换成别的账号时，「发布更新」「换新链接」「停止发布」都拒绝执行（`CF_ACCOUNT_MISMATCH`），提示先换回原账号；否则会去新账号里删键并清掉本机记录，而链接在原账号里仍可访问。原账号用不了时，面板给「只在本机忘掉这个链接」（`cf_forget_publication`，不碰 Cloudflare），并提示到原账号后台删掉 Worker。
- 导出成功后记录 `lastExport[target] = hash`，下次用来显示差异。

### 13.11 规则集浏览器

从路由卡片的规则集芯片、左栏规则集库或拓扑里的规则集节点都能打开。打开位置：右栏，或者宽度不够时用抽屉。

**头部**：

- 名字、URL（可复制）、来源仓库。
- 行数、最后拉取时间、锁定状态（10.1.6）。
- “刷新”和“锁定”按钮。

**列表**：

- 虚拟滚动，支持 10 万行以上。
- 每行显示规则类型、值和状态标签：
  - **生效**
  - **被遮蔽**：显示被哪条路由抢先，可点击跳转
  - **已拆为例外**：显示新出口
  - **本目标不支持**：灰色显示
- 支持搜索（值的子串）和按类型、状态筛选。
- 顶部统计：`共 1,234 条 · 生效 1,190 · 被遮蔽 23 · 例外 3 · 不支持 18`。

**操作**：

- 选中一行或多行（支持 Shift 连选；“全选当前搜索结果”方便批量处理，比如搜 `bing` 后全选）。
- 点“改走…” → 选择出口 → 创建例外（4.7）。这和拓扑里拖拽的效果相同。
- 每行的右键菜单：
  - 改走…
  - 复制规则
  - 在测试器中测试（填入一个示例域名，SUFFIX 就填它本身）

**测试器联动**：测试结果里命中的规则集行可以点击，打开浏览器并定位到那一行。

### 13.12 体验细节（必须做）

- 拖动卡片、摆放分身都记进撤销记录：误拖一下按 ⌘Z（Ctrl+Z）就回去，⇧⌘Z 重做。

- **视觉克制**：中性灰配色，强调色只给主操作（添加分流、导出）、当前选中和拖放反馈；红/黄/绿只表示真实状态（错误、提醒），不做装饰。次要操作（拖动手柄、停用、删除、`+ 添加`、规则旁的 ×）悬停或选中时才出现。右栏默认收起，选中对象时打开。问题计数只算当前配置格式的问题（`ModelIssue.target` 不符的隐藏）。

- 所有异步操作（拉订阅、拉规则集、发布）都有加载状态和可读的错误提示（不暴露 URL）。错误提示带“重试”按钮。
- 删除操作不弹确认框，改用 5 秒的“已删除 · 撤销”toast。被引用的对象删除前要说明影响，例如“3 条路由正在使用它”。
- 空状态都有引导文字和对应按钮：没有订阅时提示“添加订阅”，没有路由时提示“添加第一条分流”。
- 订阅按 `updateIntervalHours` 在后台刷新，只在应用运行时刷新。刷新后如果有链路的落地节点消失，发通知并在问题列表里提示。
- 键盘可达：所有下拉框和命令面板都支持方向键和回车。

---

### 13.13 图层

**需求**：拓扑图不止一块画板。用户想要一块放流媒体、一块放工作、一块专门写新规则；每块只放自己挑的卡片，各摆各的；同一个策略组可以出现在好几块里；底下始终是同一份配置。

- **模型**：`layout.overview.boards: { id, name, cards: 卡片 key[], positions? }[]`。只是摆放，不进编译结果。
  - 「全部」是原来的画布（`positions`、分身、冻结的出口顺序），永远在，不存进 `boards`。
  - 卡片 key 和概览一致（`policy:`、`stack:`、`chain:`、`builtin:`、`node:`、`sub:`）。对象删掉后 key 留着、渲染时跳过，撤销删除后卡片会回到原处。
- **当前图层**不算编辑：按项目记在 localStorage，不进撤销记录。记住的图层不存在了（被删、被撤销）就回到「全部」。
- **图层里显示什么**：
  - 只显示放进来的卡片，只画两端都在本层的连线。
  - 没摆过的卡片按 出口 → 子策略组 → 节点来源 自动排，避开手动摆过的卡片（和「全部」同一套排法，13.6）。
  - 分身只在「全部」里有，图层里不显示。
  - 卡片连着不在本层的卡片时，标题旁有「↗ N」。点开列出这些卡片，每张可以「去「X」」：切到含有它的其他图层（没有就去「全部」），定位并闪一下。也可以「放进来」或「全部放进来」。
- **操作**：
  - 顶部图层栏：「全部」、各图层、「+ 图层」。新建后立刻切过去，并打开「添加卡片」列表（按列分组，可筛选，可全部加入）。
  - 双击标签改名；「⋯」里有重命名、删除图层。
  - 删除图层只删摆放，卡片和配置不变；提示里的「撤销」只把这个图层放回原位置，之后的其他修改保留。
  - 双击空白处，多一节「把已有卡片放到这里」。
  - 卡片悬停时有「×」：从本层移除，不影响配置。
  - 拖动只改本层的位置；「自动排版」只清本层的位置，不影响「全部」和其他图层。
- **新卡片进哪层**：任何编辑（用户的或 Agent 的）带来的新卡片，都进「全部」和当前图层。进当前图层时不带位置，由本层自动排版找空位，不挪已经摆好的卡片（`adoptNewCards`，在 App 的 `commitProject` 和 Agent 的提交里各做一次，重复执行不会多加）。
- **Agent 也能管图层**：用 19.3 的图层工具。和其他修改一样，每次是一步撤销，更新 Agent 通知。Agent 往用户正在看的图层里放卡片时，新卡片淡入；移出时，卡片在原位置淡出。
- **草稿图层**：另起一版、改好再一键覆盖回主图层。拉进来的卡片只带**彼此之间**的连线：「全部加入」就是主图层原样的一份；单独拉一个组进来，它是空的，连什么自己拖。没改过的卡片不算改动，覆盖时不会动主图层里的它。
- **与分身的关系**：分身保留，以后推荐用图层。分身解决“同一张卡片在一块画板上出现两次”，图层解决“按主题分开看”。

## 14. 测试与验收

### 14.1 单元测试（vitest）

- `filters.test.ts`：
  - 4.4 的例子。
  - 排除。
  - 转义：节点名里的 `.()+[]` 等字符。
  - 3 组排列。
  - 生成的 include 在 JS 里匹配结果正确。
  - 生成结果不含 RE2 不支持的写法。
- `compile.mihomo.test.ts`、`compile.shadowrocket.test.ts`：
  - 黄金样例逐字节对比（元数据行只比较前缀 `# rocket-studio-meta: v1 `）。
  - 多 filter 成员拆成子组。
  - 手动节点。
  - 多级链。
  - 多出口路由自动建组。
- `import.*.test.ts`：7.7 的往返测试；Mihomo 的 relay 组；小火箭子组合并；推断出的 findings。
- `meta.test.ts`：
  - 编码后再解码结果相等。
  - 不含任何 secrets 字符串。
  - 正文被改动后能检测到。
- `validate.model.test.ts`：第 10 节每个 code 至少一个用例。
- `analysis.test.ts`：
  - 夹具：
    - `Ai_other` 含 `DOMAIN-SUFFIX,bing.com`。
    - `Microsoft` 含 `DOMAIN-SUFFIX,bing.com`、`DOMAIN-SUFFIX,microsoft.com`、`DOMAIN,copilot.microsoft.com`。
  - 断言：
    - AI 在上时，Microsoft 有 1 条 full 遮蔽。
    - 交换顺序后，Ai_other 的那 1 条被遮蔽。
    - 后加一条 `DOMAIN-SUFFIX,microsoft.com` 同出口路由时，判为 redundant。
  - 其他用例：
    - 10.1.3 表格的每一行。
    - CIDR 包含和交叉（v4 和 v6）。
    - Clash domain payload。
    - mrs 判为不透明。
    - 指纹变化后重新提醒。
- `analysis.bench.test.ts`：见 10.1.4。
- `exceptions.test.ts`：
  - 创建例外后，例外排在父路由正上方。
  - 拖动父路由，例外跟着移动。
  - 同一出口的例外自动合并。
  - 删除父路由时一起删除例外。
  - 两个目标的编译结果里，例外行都在 `RULE-SET` 行之前。
  - 导入时能把这种结构认回例外。
  - 遮蔽分析不把例外报成问题。
- 现有的 19 个测试必须保持通过。

### 14.2 Rust（cargo test）

- `fetch_text`：大小上限；拒绝 file、ftp 等协议；重定向到非 http 协议时拒绝。
- `redact_url`。
- `publish`：错误的 token 返回 404；TTL 到期后关闭；loopback 版本只能下载一次。

### 14.3 CI：真实内核校验

在 GitHub Actions 里下载固定版本的 mihomo（Linux amd64），对 7.4 的输出执行 `mihomo -t`。执行前先用脚本把 http provider 改成 `type: file`，指向 `shared/__golden__/fixtures/` 下的假节点文件，避免 CI 访问网络。

### 14.4 手工验收清单（M4，真机）

- [ ] Clash Verge Rev 一键导入后，「TW 出口」的连接日志显示链路经过 TW 前置。
- [ ] 小火箭导入配置，按清单设置代理通过后，访问 chat.openai.com 走「美西 出口」。
- [ ] 第 17 节的每个问题都有结论，并写回本文。

---

## 15. 打包与发布

- `.github/workflows/desktop.yml` 在基础检查通过后，使用 Tauri CLI 并行构建 macOS 通用版、Windows x64 和 Linux x86_64。各平台单独上传安装包和更新签名。
- `.github/workflows/windows-smoke.yml` 在 Windows 虚拟机上静默安装本次构建的 EXE，使用系统辅助功能接口操作真实窗口。独立运行该工作流会复测已发布的 v0.1.3 基准包。测试只用离线示例，并保留分流、拓扑和导出窗口截图七天。
- Windows 测试通过后，汇总任务校验所有更新包的签名及签名中包含的版本号，统一生成 `latest.json` 和 `SHA256SUMS`。只有推送匹配版本号的 `v*` 标签才会使用正式密钥、创建草稿 Release 并回读比对文件。手动运行与打包流程变更的 PR 使用临时密钥演练。
- macOS 使用临时签名并检查两种架构，尚未做 Apple 公证。Windows 安装程序尚无 Authenticode 签名。
- 应用标识 `com.rocketstudio.app`，产品名 Rocket Studio。
- `package.json` 的脚本：
  - `dev`：`tauri dev`
  - `build`：`tauri build`
  - `web:dev`：`vite`（只给 Tauri 用）
  - `test`
  - `typecheck`

---

## 16. 里程碑

| 里程碑 | 内容 | 完成标准 |
|---|---|---|
| **M1 引擎** | `shared/model`、`compile`、`import`、`meta`、`subscription/parse`、模型校验、`shared/analysis`（10.1）、catalog 增加 Mihomo 字段和检查脚本 | 14.1 全部测试通过，黄金文件定稿；不涉及 UI |
| **M2 桌面壳** | 建立 Tauri 工程，实现第 11 节的 commands（mihomo_check 除外）、钥匙串、项目存储，删除 `server/`，前端调用全部改为 invoke | 三个平台都能 `tauri dev` 启动；14.2 通过；README 更新 |
| **M3 界面** | 13.2 到 13.12，包括分流列表、多出口方式、例外与规则集浏览器、冲突徽标与冲突详情、检查器、测试器、导入确认、导出 | 用 Playwright 驱动 `vite` 预览页，mock 掉 invoke：导入 7.5 后完成 findings，得到等价项目 |
| **M4 交付** | 拓扑视图、局域网发布、Verge 一键导入、`mihomo_check`、CI 打包、14.3 | 14.3 和 14.4 通过，三个平台安装包可以下载 |

---

## 17. 需要真机确认的问题（按默认方案实现，并保留开关）

| # | 问题 | 默认方案 | 备选方案 |
|---|---|---|---|
| Q1 | 小火箭的 fallback 或 url-test 组能否同时用 `policy-path` 和 `policy-regex-filter` | 能 | 退回 `app` 模式：用户在 App 里添加机场订阅，配置只写 regex |
| Q2 | 小火箭的“代理通过”能否选择配置文件里定义的策略组（「TW 前置」） | **已确认（2026-12）：能选代理分组** | 无需备选，按默认方案实现 |
| Q3 | 小火箭配置里的组能否用节点名引用 App 订阅里的节点 | 能 | 出口组改为 `policy-regex-filter=^TW VPS$`（不带 policy-path） |
| Q4 | Mihomo 的 `dialer-proxy` 指向 fallback 组时，运行时是否按组的当前选择生效（有 issue #1616 报告说指向 select 组时不生效） | **本地已验证（2026-12，mihomo v1.19.35）**：通过 provider `override.dialer-proxy` 指向 fallback、select、url-test 组，流量都先经过前置再到落地；fallback 会跳过坏节点。还需要在 Clash Verge Rev 实机上确认一次 | 改成在前置组外面再包一层：落地 provider 的 `dialer-proxy` 指向一个单成员 select 组 → 前置组；如果仍然不行，就给每个前置候选节点生成一个落地副本，再用 fallback 组合（体积大，作为最后手段） |
| Q5 | Mihomo 的 provider `override.dialer-proxy` 是否在 Clash Verge Rev 当前内核版本中可用 | 可用 | 落地节点改成内联到 `proxies`（需要节点 URI，配置里会含落地节点密码） |
| Q6 | blackmatrix7 的 Clash 目录下 `<Name>.yaml` 是否都是 classical payload | 部分确认：OpenAI 和 Claude 的 `rule/Clash/<Name>/<Name>.yaml` 都存在（HTTP 200）。其余条目以 `scripts/check-catalog.ts` 的结果为准 | 检查脚本逐个确认；不是的条目改用 `_Classical.yaml` 或 text |
| Q7 | 拉取订阅时用的 UA（默认 clash.meta）拿到的节点名，是否与小火箭自己拉取时一致 | 一致 | 订阅设置里允许配置“小火箭 UA”，预览时用它再拉一次 |
| Q8 | Clash Verge Rev 通过 `clash://install-config` 下载时能否访问 127.0.0.1（是否走了系统代理） | 能 | 改用“保存文件 + 在 Verge 里导入本地文件”的引导 |

确认结论后，更新本表，并删除对应的备选代码路径。

---

## 18. 与现有代码的关系

| 现有 | 去向 |
|---|---|
| `shared/*.ts` 引擎 | 保留；小火箭编译器在其上构建 |
| `shared/engine.test.ts` | 保留 |
| `server/index.ts` | M2 结束时删除，能力迁移到第 11 节的 commands |
| `src/components/RightRulePanel.tsx` | 测试器逻辑抽成 hook，在新右栏复用 |
| `src/components/ApplyRocketModal.tsx` | 二维码和发布部分迁移到导出对话框 |
| `src/components/GitHubRuleSetModal.tsx` | 改成左栏的规则集库 |
| `src/components/TopologyCanvas.tsx`、`LeftPanel.tsx`、`ChainFallbackModal.tsx`、`ImportModal.tsx` | 由新界面替换，可以参考其中的交互；M3 完成后删除 |
| `src/components/AdvancedSectionsView.tsx`、`SourcePreviewView.tsx` | 改为只读的“高级段落”查看器（passthrough），放在导出对话框的次级 Tab |
| `src/App.tsx` 的 history 模式 | 复用到项目级别的撤销和重做 |

## 19. Agent 接入（MCP）

**需求**：用户对 Claude、Codex 这类 Agent 说一句话（“Netflix 改走日本组”“把这个 list 加进来走代理，twimg 例外走香港”“为什么 x.com 走了直连”），Agent 直接读写当前项目，不用在画布上点。

### 19.1 形态

- **应用自己是 MCP 服务器**，修改作用在**打开着的项目**上，走同一份撤销历史。应用没开时没有可改的东西，Agent 会得到明确提示，而不是去改磁盘上的文件（那样会和窗口里的状态打架）。
- **传输**：
  - 应用在 `127.0.0.1` 上提供 Streamable HTTP（`POST /mcp`，只返回 JSON，不开 SSE 流），默认端口 47830，被占用时换随机端口。
  - `rocket-studio mcp` 是 **stdio 桥**：给“按进程启动 MCP 服务器”的客户端（Claude Code、Codex、Claude 桌面版）用。它每条消息都从应用数据目录的 `mcp.json` 读端口和令牌，再转发给应用；客户端每次启动都会拉起这个桥，所以应用没开或开关关着时，桥自己应答 `initialize`、`ping` 和 `tools/list`（工具列表和说明取自 `mcp-bridge-cache.json`，是上次连上应用时存下的，不含项目数据；没有缓存就返回空列表），不让客户端报连接失败。只有 `tools/call` 会返回 `isError` 结果，提示用户打开 Rocket Studio 并在命令面板中开启「Agent 接入」。应用打开后，如果工具列表与已给出的不同，桥发送 `notifications/tools/list_changed`。应用开着但窗口卡住时，握手最多等 5 秒，之后同样由桥应答。
- **流程**：Rust 收到请求 → 发事件给窗口 → 窗口里 `shared/mcp/protocol.ts` 处理（`initialize`、`tools/list`、`tools/call`、`ping`）→ `mcp_respond` 交回 Rust → HTTP 响应。工具全部写在 TS 里，直接复用模型 ops、冲突分析、测试器和编译器。
- **开关**：按 ⌘K（Windows / Linux 为 Ctrl+K）或点顶栏项目名，在命令面板或项目菜单中选择「Agent 接入」。「允许 Agent 访问当前项目」默认关闭；开启状态记在 localStorage，下次启动自动恢复。面板给出 Claude Code、Codex、Claude 桌面版、HTTP 四种接入写法（路径取当前可执行文件），以及令牌（默认打码，可显示、可重置）。

### 19.2 安全

- 只监听 `127.0.0.1`；必须带 `Authorization: Bearer <令牌>`（32 字节随机，常量时间比较）。
- 拒绝带 `Origin` 的请求（网页），`Host` 必须是 `127.0.0.1:<端口>` 或 `localhost:<端口>`（防 DNS rebinding）。
- `mcp.json` 权限 0600；关闭开关时把端口清零但保留令牌，已配置的 HTTP 客户端下次仍可用；“重置令牌”让旧令牌立即失效。
- **不交给 Agent 的东西**：订阅链接、手动节点 URI、节点服务器 / 端口 / 密码。`list_nodes` 只给名字、协议、地区；`export_config` 用 `https://redacted.invalid/<订阅名>` 占位订阅链接、略去手动节点，并去掉 `rocket-studio-meta` 元数据行（里面压缩着整个项目，含手动节点的服务器和端口），导入时原样保留的段落里的凭据（`[MITM]` 的 `ca-p12`、`ca-passphrase`，Mihomo 的 `secret`、`authentication` 等密码 / 证书 / 密钥类字段）显示为 `<redacted>`，完整文件只能由用户在应用里导出。`add_subscription` 接收链接后直接存进钥匙串，之后不再出现。

### 19.3 工具

| 工具 | 作用 |
|---|---|
| `get_overview` | 项目概况：数量、FINAL、当前预览格式、问题数 |
| `list_routes` | 按优先级列出分流：位置、id、名字、出口、匹配条件、例外归属 |
| `list_exits` | 策略组（类型、成员、筛选命中的节点数）、链路、DIRECT/REJECT/PROXY |
| `list_subscriptions` / `list_nodes` | 订阅与节点名（不含链接和服务器） |
| `search_rulesets` | 规则集库和项目里的规则集 |
| `check_conflicts` | 模型校验 + 遮蔽分析；列出还没下载、无法分析的规则集 |
| `explain` | 某个域名 / IP / URL 会命中哪条分流、哪条规则、最终出口，上方有无法离线判断的规则时提示 |
| `export_config` | 小火箭 / Mihomo 配置预览（脱敏） |
| `add_route` | 新建分流；匹配可写域名、IP/CIDR、`TYPE,VALUE`、规则集链接、规则集名或库 id、`preset:cn`/`preset:lan`；先下载规则集，再按 13.5 自动放到能生效的位置（同样只改规则顺序、不动画布）；名字自动去重；已有分流用同一规则集时提醒改那条 |
| `update_route` | 改出口、名字、启用，增删匹配 |
| `move_route` | 移到某条分流上面，或第 N 位 |
| `delete_route` | 删除（连同例外） |
| `add_exception` | 规则集里某几条改走别的出口（4.7） |
| `set_final_exit` | 兜底出口 |
| `create_policy_group` | 按订阅 + 关键词（如 `日本\|JP`）建策略组，或列出成员 |
| `update_policy_group` | 改已有策略组：加成员（可放到最前面）、移除成员、把某个成员排到第一（手动选择组的默认项）、改方式、改名；会造成循环引用、清空成员或重名时拒绝 |
| `add_subscription` / `refresh_subscription` | 添加订阅并拉取节点 / 刷新 |
| `list_layers` | 图层列表（哪个是用户正在看的、各层有哪些卡片）和所有可放的卡片 |
| `create_layer` | 新建图层，可同时放入卡片；重名自动加序号；不切换用户正在看的图层 |
| `rename_layer` / `delete_layer` | 改名 / 删除图层（只删摆放，卡片和配置不变） |
| `add_to_layer` / `remove_from_layer` | 把卡片放进 / 移出图层；放进来的不带位置，由该层自动排版找空位，不动已摆好的卡片 |

- **卡片和图层的名字**：卡片可以写策略组 / 链路 / 节点 / 订阅的名字、DIRECT / REJECT / PROXY，或卡片 key。成员相同、合成一张卡的几个策略组，写其中任何一个都指向这张卡。「全部」不能作为图层修改。
- **名字解析**：分流、出口都可以用名字或 id。精确匹配优先，其次唯一的部分匹配；对不上或有歧义时**报错并列出候选**，不猜。出口也接受 DIRECT / REJECT / PROXY（及“直连 / 拒绝 / 代理”）和节点全名；几个订阅里有同名节点时必须写成「订阅名 / 节点名」，只写节点名会报错并列出这几个写法，不会默认选第一个。
- **每次修改 = 一步撤销**：写工具返回下一个项目，窗口用 `commitProject` 提交，并在 Agent 通知里显示修改摘要。工具执行期间用户若改了项目，这次修改不应用，并告诉 Agent 重新读取后再试。
- 返回给 Agent 的是 JSON 文本；写工具同时返回这条分流现在的问题（遮蔽等），方便 Agent 接着处理。

### 19.4 实时看到 Agent 在改什么

**需求**：像在 PS 里看别人操作一样，Agent 一动，画布上就能看出它刚动了哪里。

- 窗口提交 Agent 的修改时，同时广播一次 `{修改前, 修改后}`（`src/lib/agentActivity.ts`）。只广播 Agent 的修改：用户自己的操作发生在他正看着的地方，不需要提示。
- `shared/analysis/overviewChanges.ts` 的 `diffOverview` 比较前后两次概览，得出：
  - 新出现、消失、内容变了的卡片。“内容”包括走它的分流、策略组 / 链路 / 订阅本身；订阅只比节点名，刷新回来同样的节点不算变化。
  - 新增、修改、换了出口或换了位置的分流（含 FINAL）。移动只标真正挪动的那条：取前后顺序的最长公共子序列，被跳过的分流不算。
  - 新出现的连线。
  - 只改画布布局（如冻结出口顺序）不算变化。
- 拓扑概览的高亮在最后一次修改后保留 5 秒，连续修改按首尾差异合并显示：
  - 改过的卡片用高对比度描边标记，合并卡片显示改过的组名。
  - 高亮改过的分流标签和落地节点行。
  - 高亮新连线。拆分策略组时按原组比对，排除已有连线。
  - 新卡片淡入；消失的卡片在原位置留一个“影子”淡出。
  - **普通编辑保留缩放和平移**。进入图层、主动定位、适应画布或自动排版时才调整视野。
  - 系统开启“减少动态效果”时，保留静态描边。
- 改动全在当前视野外时，画布左下角（缩放按钮旁，右下角留给提示）出现“卡片名 · 不在当前视野 · 定位”，8 秒后自动消失。点击才移到那里，并再闪一次。
- **分流列表**：
  - 被改的分流（例外算在它所属的规则集分流上）和 FINAL 闪一圈描边。
  - 改动不在可视范围时，底部提供「定位」，点击滚动过去并再闪一次。
  - 详细拓扑不做动画。
- **在图层里**：Agent 新建的卡片进当前图层，按 13.13 找空位、淡入。改动全不在本层时，提示写“不在这个图层”，点击切到「全部」并定位。
- **撤销提示**：
  - 连续修改共用一条通知，按修改次数展开明细，展开时暂停自动关闭。
  - 撤销提示里的「撤销上一步」撤的是撤销记录里的最后一步，所以只在 Agent 这次修改仍是最新一步时才执行（比较时忽略保存时间戳）。
  - 之后已有别的修改时，改为提示用 ⌘Z（Ctrl+Z）逐步撤销，不会误撤用户自己的修改。

### 19.5 已定的边界

- **只作用于打开着的项目**：不提供列出 / 打开其他项目的工具，Agent 不能切换用户正在看的项目。
- **应用没开就什么都不给**：不提供离线的只读访问。
- **删除不弹确认**：`delete_route` 直接执行。和其他修改一样，弹出可撤销的提示，可以一键撤销。
