# Hermes

`@nova-cbb/hermes` 提供 `nova-hm` 命令，将 npm 包及传递依赖收集成 `bundle/`，带入内网后批量导入私服；也支持从已有 `node_modules` 恢复包。

在线文档：<https://sinosaurus.github.io/hermes/>

## 安装

需要 Node 22.12+、24.x 或 26+（推荐 Node 24）、npm >10（即 npm 11+）和系统 `tar`。

macOS/Linux 可直接运行，Windows 原生环境也支持：

- Windows 需要 npm 11+ 与 GNU tar（推荐使用 Git for Windows 自带的 GNU tar 并加入 `PATH`）。工具会在 Windows 自动追加 `TAR_OPTIONS=--force-local`，并兼容 tar 的 CRLF 文本输出；系统自带的 bsdtar 可能不支持这些 GNU 行为。
- 工具会通过 `npm run` 注入的 `npm_execpath`、当前 Node 安装目录或 `%APPDATA%` 自动探测 `npm-cli.js`。如仍报 `npm_execpath is required`，可运行 `npm run cli -- ...`，或按报错给出的路径设置：

```powershell
$env:npm_execpath='C:\Program Files\nodejs\node_modules\npm\bin\npm-cli.js'
nova-hm --help
```

```sh
npm install -g @nova-cbb/hermes
nova-hm --help
```

需要固定版本时，安装 `@nova-cbb/hermes@0.3.0`。所有默认文件路径相对于运行命令时的当前目录。

## 外网：收集包

在含 `package-lock.json` 或 `npm-shrinkwrap.json`（v2/v3）的业务项目目录执行：

```sh
cd /path/to/project
nova-hm collect
# 需要一次补齐 Windows / Linux / macOS 等跨平台 optionalDependencies 原生包时：
nova-hm collect --all-platforms
```

按包列表收集时，在批次目录创建 `packages.json`，再执行 `nova-hm collect`。列表优先于当前项目锁文件：

```json
["commander@15.0.0", "semver@7.8.5"]
```

只有 `node_modules` 时，在业务项目目录执行：

```sh
nova-hm recover
```

工具自动向上查找最近的安装树，默认从 npm 官方源取得原始包。外部源码/workspace 链接会阻断恢复；恢复输出必须位于原安装树外。无法回源时的显式重打包流程见[恢复手册](https://github.com/Sinosaurus/hermes/blob/main/docs/operations.md#13-仅有-node_modules恢复与发布)。

以上方式默认生成 `./bundle`，不会覆盖已有目录。新批次可换工作目录，或传入 `--out ./bundle-batch-b`。当前目录已有 `resources.json` 时会自动读取资源与审查记录；缺少记录时资源审查保持待完成状态，正式提升 tag 前须完成审查并重新收集新批次。

## 内网：导入私服

先将 Hermes 及其全部运行依赖准备到内网私服，再在内网安装与外网相同版本的工具。以下以 `0.3.0` 为例：

```sh
npm install -g @nova-cbb/hermes@0.3.0 \
  --registry=https://npm.intranet.example/group/
```

业务 `bundle/` 不包含工具自身的依赖；仅带入 Hermes 的 `.tgz` 不能保证断网安装。

带入 `bundle/` 后，在它的父目录按私服要求配置发布凭证，并设置可写托管仓库地址：

```sh
# 推荐：一键校验、上传并按版本号自动更新 tag（内网 http:// 私服默认支持）
nova-hm publish --registry http://10.0.0.10:4873/

# 也可先配置项目级 registry 后直接执行：
npm config set registry http://npm.intranet.example/hosted/ --location=project
nova-hm publish
```

`publish` 自动完成 bundle 校验、缺失版本上传、正式 tag 更新及临时 tag 清理，支持同一 `--run` 断点续跑：

- **HTTP 策略**：默认放行回环地址、内网/私网 IP 与自定义域名的 `http://` 私服（正常使用 `.npmrc` 凭据）；已知公网源（`npmjs.org`、`npmmirror.com` 等）仍默认禁止明文 HTTP。
- **智能 tag 策略**：新包或本次最高版本高于远端 `latest` 时更新为 `latest`；低于远端 `latest` 时不覆盖 `latest`，改为语义化分支 tag（`release-<major>` 或 `release-<major>.<minor>`），也可通过 `--tag <tag>` 显式指定。

需要严格的“先导入临时 tag → 业务验收 → 提升正式 tag / 回滚”分步流程时，仍可使用高级分步命令：

```sh
nova-hm import
```

`import` 自动校验、预检并上传到临时 tag；完成真实业务验收并准备 `acceptance.json` 后，再提升正式 tag；需要恢复 tag 时执行回滚：

```sh
# 实际验收通过后提升正式 tag。
nova-hm promote

# 需要回滚时再执行。
nova-hm rollback
```

已有正式 tag 指向不同版本时，覆盖需要显式 `--overwrite-tags`；正式提升会一次性列出全部覆盖/外部冲突，建议先只读预演：

```sh
# 只读列出 tag 变更、覆盖冲突与外部变更；不要求 acceptance.json，不写 state 或远端
nova-hm promote --dry-run
```

回滚保留已上传版本。目标已有同 `name@version` 但 tarball 字节不同（如仅打包/成员顺序差异）时，`plan`/`import` 默认汇总列出全部冲突并拒绝；确认可复用已有制品后，可给 `plan`/`import` 加 `--reuse-existing`，工具会复用远端正本并记录 `sha256Mismatch`/`remoteSha256`，不会覆盖远端版本。资源审查和[验收记录](https://github.com/Sinosaurus/hermes/blob/main/docs/architecture.md#7-验收契约)必须与实际批次一致。

资源审查完成后，在收集目录的 `resources.json` 写入 `review.status: "reviewed"` 和非空 `review.evidence`（本批无额外资源时可用 `resources: []`），再重新执行 `collect` 生成新 bundle；不要修改已冻结的旧 `manifest.json`。`acceptance.json` 完整字段模板如下（`manifestDigest`、`targets` 原样取自本次 run 的 `identity.json`，端点与该 run 一致）：

```json
{
  "status": "passed",
  "manifestDigest": "identity.json 中的 manifestDigest",
  "writeRegistry": "https://npm.intranet.example/hosted/",
  "readRegistry": "https://npm.intranet.example/group/",
  "targets": [
    {
      "os": "linux",
      "cpu": "x64",
      "node": "v24.21.0",
      "nodeAbi": "137",
      "libc": "glibc"
    }
  ],
  "resourceReview": "reviewed",
  "evidence": [
    "acceptance/install-build-run.log：测试人员/任务、时间、客户端版本及实际安装/构建/运行结果",
    "acceptance/network-and-resources.md：空缓存、外网阻断、被拦截请求、资源路径与摘要、scripts 许可记录"
  ]
}
```

`promote` 失败时会指出具体不匹配字段（`Acceptance record must match: <字段> ...`）；`resourceReview` 或冻结 manifest 内的资源审查仍为 `pending` 时，必须先按上述流程完成审查并重新收集/导入新批次。

## 常用默认值

| 参数                           | 默认行为                                                   |
| ------------------------------ | ---------------------------------------------------------- |
| `--out` / `--bundle`           | `./bundle`；`inventory` 默认只输出结果                     |
| `--run`                        | `./runs/default`；同批次续跑复用，新批次换目录或指定新 run |
| `--node-modules`               | 从当前目录向上查找最近的安装树                             |
| 收集/恢复 `--registry`         | `https://registry.npmjs.org/`                              |
| 发布 `--registry`              | 当前 npm 配置；隐式默认公网源会被阻断                      |
| `--read-registry`              | 同写端点                                                   |
| `--resources` / `--acceptance` | 当前目录已有的 `resources.json` / `./acceptance.json`      |

终端默认显示中文摘要和进度；重定向自动输出完整 JSON，`--json` 可强制 JSON，`--progress none` 关闭进度：

```sh
nova-hm inventory --json
nova-hm import > import-result.json
nova-hm recover --help
```

退出码 `0` 表示完成，`1` 表示失败，`2` 表示有盘点问题或未完成的清理/回滚。

## 详细说明

- [完整参数、资源配置与验收](https://github.com/Sinosaurus/hermes/blob/main/docs/architecture.md)
- [运维与恢复手册](https://github.com/Sinosaurus/hermes/blob/main/docs/operations.md)
- [源码开发与发布](https://github.com/Sinosaurus/hermes/blob/main/docs/development.md)
- [问题反馈](https://github.com/Sinosaurus/hermes/issues)

[MIT License](https://github.com/Sinosaurus/hermes/blob/main/LICENSE)

## 跨平台与外部资源采集增强

新增 `collect --all-platforms`、`resources.json` 的显式 URL + SHA-256 下载、`export-resources` 离线静态目录导出。参见 [跨隔离网采集增强](docs/airgap-enhancements.md)，包括完整流程、支持边界和验收要求。

## HTTP 私服

现有 HTTP 私服可通过 `--allow-http-registry <完整地址>` 显式启用匿名隔离模式。默认仍要求 HTTPS，不通过 HTTP 发送密码或 token；该开关不是“带登录 HTTP 私服”的认证通道，带 token/密码的私服必须使用可信 HTTPS（或在受控环境中建立 HTTPS/SSH 回环隧道）。

匿名 HTTP 模式使用隔离的临时 npm 配置，并拒绝运行目录及其任意祖先目录中的 `.npmrc`（包括 `~/.npmrc`）；不需要删除或清空 `HOME`，请改用不在含 `.npmrc` 目录树下的工作目录（如 `/tmp/hermes-clean` 或 `C:\hermes-clean`），并显式传入 `--bundle`、`--run`、`--registry`。报错会给出具体被拒绝的 `.npmrc` 路径。参见 [HTTP 接入与真实验收](docs/http-registry.md)。
