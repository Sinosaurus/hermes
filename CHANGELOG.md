# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.0] - 2027-01-02

### Added

- 新增 `nova-hm publish` 一键发布命令：内部自动完成 bundle 校验、缺失版本上传、按 semver 规则更新正式 tag、清理临时 tag 及断点续跑，主流程简化为“外网 `nova-hm collect` → 内网 `nova-hm publish`”。
- 新增智能 semver tag 策略（`resolvePublishTag`）：新包或高于远端 `latest` 的版本自动更新 `latest`，低于远端 `latest` 时不覆盖 `latest` 并使用语义化分支 tag（`release-<major>` / `release-<major>.<minor>`），同时支持 `--tag <tag>` 显式指定。

### Changed

- 默认放行回环地址、内网/私网 IP 与自定义私服域名的 `http://` registry 并正常使用 `.npmrc` 凭据；已知公网源（`npmjs.org`、`npmmirror.com`、`yarnpkg.com`、`cnpmjs.org`、`npm.pkg.github.com` 等）仍默认禁止明文 HTTP。
- 升级终端交互体验：补齐可视化进度条（`█`/`░`）、百分比与当前包名显示，优化命令标题、已更新 tag 清单和错误修复建议。
- 保留 `plan` / `import` / `promote` / `rollback` 高级分步命令完全兼容。
