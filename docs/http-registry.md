# HTTP 私服接入与真实验收

HTTP 支持用于内网私服迁移，不等于传输安全。**公网环境请务必使用 HTTPS**；内网受信任网络中默认放行非公网 `http://` 私服，本工具不调整服务器、网络或证书设置。

## 默认 HTTP 策略与显式授权

- **默认放行**：回环地址（`localhost` / `127.0.0.1` / `[::1]`）、内网/私网 IP 与自定义私服域名的 `http://` registry 默认可直接访问，并正常使用 `.npmrc` 与凭据；在交互终端中会给出温和的内网明文提示。
- **默认拦截**：已知公网源（`npmjs.org`、`npmmirror.com`、`npm.taobao.org`、`yarnpkg.com`、`cnpmjs.org`、`npm.pkg.github.com`）的 `http://` 地址默认拒绝，须改用 `https://`，或显式传入 `--allow-http-registry`（匿名隔离模式）。URL 中内嵌账号密码、query、fragment 仍严格禁止。

内网私服一键发布示例：

```sh
nova-hm publish --bundle ./bundle --registry http://10.0.0.10:4873/
```

如需以匿名隔离模式显式放行特定 HTTP 端点，可使用 `--allow-http-registry`：

```sh
nova-hm plan --bundle ./bundle \
  --registry http://registry.npmjs.org/ \
  --allow-http-registry http://registry.npmjs.org/
```

`collect`、`recover`、`plan`、`import`、`promote`、`rollback` 使用同一授权规则。续跑及读取已保存 run 时仍需重新提供开关；不能由 bundle 或 run 文件自行授权网络端点。其他地址、协议、端口和路径不自动获准。显式资源清单的远程下载保持原 HTTPS 策略。

HTTP 模式使用隔离的匿名 npm 配置，不继承用户认证配置；它会从运行目录逐级向上检查，拒绝运行目录及其任意祖先目录中的 `.npmrc`（包括 `~/.npmrc`），避免项目级或用户级配置绕过隔离。**该模式不用于带登录凭据的 HTTP 私服**：带 token/密码时请改用有证书校验的 HTTPS（或在受控环境中建立 HTTPS/SSH 回环隧道），不要期待通过 `--allow-http-registry` 发送凭据。

无需删除 `~/.npmrc` 或清空 `HOME`；请把 `--bundle`、`--run` 指向实际路径，并在不在含 `.npmrc` 目录树下的独立工作目录执行，例如：

```sh
mkdir -p /tmp/hermes-clean
cd /tmp/hermes-clean
nova-hm import \
  --bundle /path/to/bundle \
  --run /path/to/runs/http-check \
  --registry http://62.234.19.31:4873/ \
  --allow-http-registry http://62.234.19.31:4873/
```

Windows 可使用不在用户主目录下的 `C:\hermes-clean`。如果无法避开 `.npmrc` 又需要认证，说明当前 HTTP 匿名模式不适用，必须改走 HTTPS。拒绝报错会给出具体被命中的 `.npmrc` 路径。匿名 HTTP 发布还拒绝含 `publishConfig` 的制品，防止包内配置重新引入认证或更改端点；不会改写第三方包来绕过检查。npm 自身的下载重定向机制仍存在，精确端点授权不是完整网络沙箱，网络出口应由部署环境另行限制。这个模式不用于认证发布：遇到 `ENEEDAUTH`、401 或 403 时停下，改用有证书校验的 HTTPS 端点后走正常认证流程，不要写入虚假 token 或关闭 SSL 校验。

## 是否需要静态服务器

- 纯 npm 包及其 registry 依赖：npm 私服负责元数据和 tarball，不另需静态服务器。
- Electron、Playwright 浏览器及厂商安装器等额外文件：可能需要内网静态地址，也可能按厂商规定预置本地缓存。需按实际包及版本决定，不能只看 npm 安装成功。
- `export-resources` 导出暂存目录和 `resource-map.json`，不会上传或部署服务。可以复用现有 Nginx/对象存储，不必新增机器。

## 验收边界

真实验收分开记录：网络可达、元数据查询、tarball 下载、冻结批次校验、导入预检、写入及回读、空缓存安装、业务运行、tag 提升/回滚。前一项成功不能代表后一项成功。

HTTP 内容即使有哈希校验，也不能保证未受中间人篡改：可信摘要需通过独立可信渠道确认。工具验证的是已冻结批次的内容一致性，不代替供应商信任、漏洞审查或目标平台运行验收。

本工具按明确包规格、项目 npm 锁或已有安装树收集；并非全 npm 历史镜像，也没有按发布时间扫描整个 registry 的增量爬取器。此前全量历史同步讨论不能作为当前已实现能力。

## 2026-11-16 真实端点验证记录

环境：Linux x64、Node 24.22.1、npm 11.19.0。端点为用户提供的 `http://62.234.19.31:4873/`。测试只使用随机命名、无业务内容的独立夹具 `nova-hermes-smoke-366275c9@0.0.0-test.20261116`，没有上传用户源码或凭据。

| 步骤                                                   | 实际结果                                                              |
| ------------------------------------------------------ | --------------------------------------------------------------------- |
| 匿名 `GET /-/ping`                                     | HTTP 200，响应 `{}`                                                   |
| 默认 CLI `plan`（不带授权）                            | exit 1，拒绝非回环 HTTP                                               |
| 显式 HTTP 授权后 `plan`                                | exit 0；完成目标元数据及冲突预检                                      |
| 显式 HTTP 授权后 `import`                              | exit 1，`Publishing failed ... (ENEEDAUTH)`；认证阻碍，不宣称上传成功 |
| 失败后查询测试包                                       | HTTP 404，未观察到该版本发布                                          |
| 真实 tarball 回读、空缓存安装、业务启动、tag 提升/回滚 | 因发布认证阻碍未执行，仍待验收                                        |

批次冻结摘要：`0a4c4d838b30aded7a8c3f9253c03960724ab75a607bda22504503acb06822cd`。初次匿名 CLI 预检因运行环境需要代理而返回 `ENETUNREACH`，随后补充**仅允许无认证信息的 HTTP(S) 代理**后重试通过；没有通过附带凭据绕过问题。含认证的代理配置会被拒绝。

**结论：HTTP 匿名接入及真实预检通过；真实发布/消费验收受认证阻碍，不能标记为完整结项。** npm 客户端本次报告 `ENEEDAUTH`，这不能单独证明服务器允许或禁止匿名 PUT，也不能据此更改服务端认证策略。下一步提供有证书校验的 HTTPS registry 端点，在受控认证环境中完成真实发布、精确版本回读和空缓存消费验证。请勿在聊天或明文 HTTP 中提供密码/token。

### 本地工程验证

同日 `npm run check` 全通过：类型检查、lint、格式检查、构建、10 个文件共 **87 项测试**、VitePress 文档构建。文档构建有大 chunk 提示，非构建失败。测试覆盖端点精确授权、异步隔离、npm 用户/环境凭据不外发、项目 `.npmrc` 拒绝、认证代理与包内 `publishConfig` 拒绝，以及 HTTP 计划/导入/tag 提升/回滚再次授权。

另将构建产物 `npm pack` 成本地 tgz，在空临时消费目录和新缓存中联网安装生产依赖，安装后的 `nova-hm --help`、`--version` 通过；该验证不是用户私服安装，也不是断网验收。冻结测试 bundle 的 `verify` 通过；已有 run 执行 `promote` 而未再次授权 HTTP 时被拒绝，没有发生 tag 变更。

## 2026-11-18 复核与认证验收入口

复核 PR #2 的提交 `5addfcb`：仍为草稿、未合并；本次没有向真实私服写入包或 tag，也没有发送凭据。匿名 HTTP `/-/ping` 仍返回 200。对相同 IP 和端口尝试 HTTPS 时，证书校验报告名称与 IP 不匹配，因此连接未通过；没有使用 `-k` 或关闭证书校验。此结果不能证明服务器已有可用的 HTTPS registry。

继续认证验收有两种路径：

1. **已有可信 HTTPS 地址**：提供 registry 的正式 HTTPS URL；使用受控环境中已有的认证。不要把 token 发到聊天。证书、自签 CA 信任和 URL 主机名必须匹配，不使用 `strict-ssl=false`。
2. **在有 SSH 权限的电脑上建立本地隧道**：由管理员确认服务器 SSH 用户、主机指纹及 registry 的服务器侧回环监听地址后，执行下列模板（`SSH_USER` 为占位符，不是实际账号）：

   ```sh
   ssh -N -o ExitOnForwardFailure=yes \
     -L 127.0.0.1:14873:127.0.0.1:4873 SSH_USER@62.234.19.31
   ```

   隧道只监听本机回环地址。另开终端确认 `http://127.0.0.1:14873/-/ping`，再使用 registry 的受支持登录方式认证；不要把已有公网 HTTP 地址上的认证配置复制过来。Hermes 命令使用 `--registry http://127.0.0.1:14873/`，**不加** `--allow-http-registry`，后者会主动启用匿名隔离。该模板未经服务器实际验证，不应假定服务器已经开放 SSH 或该端口回环可达。

无论选择哪条路径，先检查元数据中的 `dist.tarball` 与跳转目标，确保下载和回读不会逃回公网明文地址；如果私服仍广告原 HTTP IP 地址，应停下让管理员修正对外 URL，而不是扩大允许列表或绕过校验。

验收使用独立随机包名，按 `verify → plan → import → 精确版本/摘要回读 → 新目录和空缓存安装 → 夹具运行 → acceptance → promote → rollback` 执行并记录。`acceptance` 必须基于实际结果、与 bundle 摘要及读写端点一致，不能预填通过。`rollback` 只恢复 tag，不删除已经发布的版本。更换端点必须使用新的 run 目录，不能伪装旧 run 的目标地址。

**本次状态仍为等待安全认证通道，不能以公网 HTTP ping 成功或本地测试代替真实发布验收。** 纯 npm 包仍无需另建静态服务器；只有额外二进制/安装器资源才需按实际包评估现有静态服务或本地缓存。

本次工程复测环境为 Linux x64 / Node 24.22.3：默认 npm 11.9.0 因打包版本门槛导致 4 项集成测试失败；安装隔离的 npm 11.19.0 后，`npm run check` 全通过（10 文件、87 项测试，以及类型、lint、格式、构建、文档）。未改锁文件或放宽版本门槛。本地临时 registry 测试不代表用户私服认证验收通过。

## 2026-11-19 隔离功能验收与提示优化

本轮没有使用公网 HTTP 凭据，也没有修改用户私服。使用真实 Verdaccio 6.11.3 的两个本机回环实例（独立存储、均无 uplinks）验证：三层依赖 collect/verify/plan/import、3 包发布及摘要回读、重复导入上传 0/复用 3、新空缓存安装及夹具运行、tag 冲突保护/提升/回滚、篡改制品拒绝。生命周期脚本未执行。这是隔离功能验证，不代替用户私服认证验收。

终端输出新增操作下一步、npm 平台与非 npm 静态资源边界；修正初始 ETA 的非有限值提示。`collect/recover/verify` 的 JSON 保留原字段并增加 `coverage`，`manifest.targets` 仍仅代表采集机记录。使用 `--all-platforms` 即可补充 registry 声明的可选依赖；8 个常用 OS/CPU/libc 组合只显示元数据匹配计数，不代表目标实机安装已验证。

另外用真实无上游 Verdaccio 夹具收集了 8 个平台可选包和 3 个普通包，并收录/导出 1 个本地静态夹具文件；每个常用组合匹配 1 个平台声明。静态导出生成资源路径和环境变量映射，未部署静态服务器，也没有下载或运行真实 Electron/Playwright 二进制。对实际产品仍需准备版本对应资源清单及目标 OS 验收。
