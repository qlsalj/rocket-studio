<div align="center">

<img src="src-tauri/icons/128x128.png" width="96" alt="Rocket Studio">

# Rocket Studio

**面向 Shadowrocket 与 Clash / Mihomo 的可视化分流配置工具**

[![CI](https://github.com/qlsalj/rocket-studio/actions/workflows/desktop.yml/badge.svg)](https://github.com/qlsalj/rocket-studio/actions/workflows/desktop.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)

</div>

Rocket Studio 是一款桌面应用，以拓扑图的形式呈现「订阅 → 线路 → 分流」之间的关系，帮助用户编写、检查和维护代理分流配置。同一份项目可同时导出为 Shadowrocket（`.conf`）与 Clash / Mihomo（`.yaml`）配置，也可导入现有配置继续编辑。应用内置 MCP 服务器，支持由 Claude、Codex 等 Agent 直接修改配置，所有改动均可在画布上实时查看与撤销。

![拓扑图](docs/images/topology.jpg)

> 本项目仅提供配置的编排、校验与导出，不提供任何代理节点或网络服务。

---

## 功能特性

- **导入与还原**：识别 Shadowrocket `.conf`、Mihomo YAML 及订阅链接，还原为可编辑的项目，`[General]` 段原样保留。
- **拓扑视图**：以订阅、线路、分流为节点绘制流量走向，支持图层、自由布局与自动排版。
- **分流测试**：输入域名、IP 或 URL，显示命中的分流、规则集条目及完整出口路径；涉及 IP 判断的规则会先行解析 DNS。
- **冲突诊断**：分析规则之间的抢先命中关系，仅在实际出口与预期不一致时提示，并支持将无害的重叠标记为有意为之。
- **例外分流**：可从规则集中选取部分条目，单独指定出口，生成位于原分流之前的例外。
- **链式代理**：在拓扑图上为落地节点指定前置线路；对 Shadowrocket 无法写入配置文件的「代理通过」设置，导出时生成操作清单。
- **双端导出与发布**：导出为本地文件，或发布到用户自己的 Cloudflare Workers，获得固定的订阅链接。
- **Agent 接入（MCP）**：Agent 可读取、解释并修改当前项目；每组改动附带目的说明，可整组撤销。

<table>
<tr>
<td width="50%"><img src="docs/images/route-test.jpg" alt="分流测试"><p align="center">分流测试</p></td>
<td width="50%"><img src="docs/images/agent-intent.jpg" alt="Agent 改动"><p align="center">Agent 改动与意图说明</p></td>
</tr>
</table>

---

## 安装

请从 [Releases](https://github.com/qlsalj/rocket-studio/releases) 下载对应平台的安装包；尚无发布版本时，可参考「开发」一节自行构建。

安装包目前未进行系统代码签名，首次运行时需手动确认：

- **macOS**：在访达中右键点击 `Rocket Studio.app`，选择「打开」；或在「系统设置 → 隐私与安全性」中选择「仍要打开」。
- **Windows**：在 SmartScreen 提示中依次选择「更多信息」→「仍要运行」。
- **Linux**：需安装 WebKitGTK 4.1 与 GTK 3（Ubuntu 24.04：`sudo apt install libwebkit2gtk-4.1-0 libgtk-3-0t64`），提供 `.deb`、`.rpm` 与 AppImage 三种格式。

---

## 快速开始

**导入现有配置**

1. 在首页选择「导入配置」，选择配置文件或粘贴订阅链接。
2. 在「分流」页查看规则顺序：自上而下匹配，首条命中生效，末尾为兜底（FINAL）。
3. 切换到「拓扑」查看整体走向，并在右侧「诊断」中处理提示的问题。
4. 在顶部输入框中输入域名，确认其出口符合预期。

**新建项目**

1. 在「订阅」中添加机场订阅；自建 VPS 以「落地节点」用途添加。
2. 在「线路」中按地区或关键词新建线路，可选择手动选择、自动测速或故障转移。
3. 如需链式代理，在拓扑图中为落地节点新建链路，并指定前置线路。
4. 通过「添加分流」（⌘K / Ctrl+K）搜索规则集、输入域名或粘贴规则集链接，并指定出口。
5. 设置默认线路，作为未命中任何分流时的出口。

**导出**

选择右上角「导出」，指定目标格式（Shadowrocket 或 Mihomo）与方式（本地文件或订阅链接）。使用 Shadowrocket 时，请按导出窗口中的清单完成「代理通过」等手动设置。

---

## 基本概念

| 术语 | 说明 |
|---|---|
| 订阅 | 机场或自建服务器提供的节点列表，分为机场节点与落地节点两种用途。 |
| 线路 | 一组可选出口，支持手动选择、自动测速、故障转移与负载均衡，对应配置中的策略组。 |
| 链路 | 经前置线路转发至落地节点的出口。 |
| 分流 | 由规则集、域名或 IP 规则组成，决定匹配流量使用的线路。 |
| 例外 | 从某条分流中单独指定出口的部分规则，位于原分流之前。 |
| 默认线路 | 未命中任何分流时使用的出口，即配置中的 FINAL。 |
| 草稿 | 独立于主配置的试验副本，确认后可应用到主配置。 |

---

## Agent 接入（MCP）

Rocket Studio 内置 MCP 服务器。启用后，Agent 可以执行如下操作：

- 调整分流出口，例如「Netflix 改走日本线路」；
- 添加规则集与例外，例如「添加该规则集走代理，其中 twimg.com 走香港」；
- 解释匹配结果，例如「x.com 为什么走直连」；
- 构建线路与故障转移，例如「AI 服务优先走美国落地，不可用时回退台湾」。

**启用方式**：通过 ⌘K（Linux / Windows 为 Ctrl+K）打开「Agent 接入」，开启「允许 Agent 访问当前项目」（默认关闭）。面板中提供各客户端的配置示例：

```bash
# Claude Code
claude mcp add rocket-studio -- /path/to/rocket-studio mcp
```

```toml
# Codex：~/.codex/config.toml
[mcp_servers.rocket-studio]
command = "/path/to/rocket-studio"
args = ["mcp"]
```

通过上述命令接入的客户端可以在 Rocket Studio 未打开时正常启动；Agent 调用工具时会提示先打开应用。

支持 Streamable HTTP 的客户端可直接连接 `http://127.0.0.1:47830/mcp`，并在请求头中携带面板显示的令牌。

**改动呈现**：Agent 修改的是当前打开的项目，画布会实时更新并高亮相关卡片。每组改动在拓扑图顶部以意图卡展示其目的与具体步骤，支持定位与整组撤销；改动目的同时记录为对应分流和线路的说明，导出时写入注释。

**访问范围**：Agent 仅能操作当前打开的项目；订阅链接、节点服务器、端口与密码不会提供给 Agent。

---

## 常见问题

**导出后，Shadowrocket 中还需要哪些设置？**
Shadowrocket 的配置文件无法描述链式代理。请按导出窗口中的清单，确认首页已添加相应订阅，并为落地节点设置「代理通过」。

**为什么导出的配置中包含「辅助」分组？**
Shadowrocket 仅能通过 `policy-path` 引用订阅中的节点。当线路需要指定单个订阅节点或组合多个订阅时，会生成辅助分组；导出窗口中会列出各辅助分组的来源与用途。

**分流测试的结果是否等同于实际出口？**
分流测试在本地按配置进行模拟。自动测速、故障转移等线路的最终节点由客户端在运行时决定，测试结果中会予以标注。如需确认实际出口 IP，可使用测试面板中的「查询本机出口 IP」。

---

## 安全说明

- 订阅链接、节点信息与 Cloudflare 凭据保存在系统钥匙串中，项目文件不包含任何密钥；Linux 在钥匙串不可用时改用本机加密存储。
- 导出的配置文件包含机场订阅链接，请勿公开分享。如订阅链接泄露，可在导出窗口中使用「换新链接」使旧链接立即失效。
- Cloudflare 订阅链接包含 32 字节随机路径，仅对代理客户端返回内容。
- MCP 服务默认关闭，仅监听本机地址，需携带令牌访问，并拒绝来自网页的请求。

---

## 开发

技术栈为 Tauri v2（Rust）、React 19、Vite 与 Tailwind CSS 4，画布基于 `@xyflow/react`。配置模型、编译器、导入还原、冲突分析与 MCP 工具位于 `shared/` 目录，由界面与 MCP 共用。设计说明见 [docs/DESIGN.md](docs/DESIGN.md)。

环境要求：Node.js 20.11+、Rust 1.80+，以及 [Tauri v2 系统依赖](https://v2.tauri.app/start/prerequisites/)。

```bash
npm install
npm run dev          # 启动桌面应用（开发模式）
npm run typecheck    # 类型检查
npm test             # 单元测试
cargo test --manifest-path src-tauri/Cargo.toml
npm run build        # 构建当前平台的安装包
```

欢迎提交 Issue 与 Pull Request。修改编译器或导入逻辑时，请同时补充相应测试。

---

## 许可证

本项目以 [MIT](LICENSE) 许可证发布。

分流测试的地区判断使用 [@ip-location-db/asn-country](https://github.com/sapics/ip-location-db) 数据，其中包含 [NRO](https://www.nro.net/) 统计数据（© Number Resource Organization，[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)）。截图中的订阅、节点与域名均为演示数据。

## 免责声明

本项目仅提供代理配置的编排、校验与导出功能，不提供任何代理节点或网络服务。请在遵守当地法律法规的前提下使用。
