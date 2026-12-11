# 共用验收与发布候选

[English](./README.md)

发布前，本地环境与 GitHub Actions 执行同一套自动检查，入口为 `validate.mjs`，精确工具版本和两组矩阵统一保存在 [`../validation.json`](../validation.json)

## 验证本地候选

在符合所选 profile 的环境中准备源码副本，各环境分别保存源码、HOME、依赖、构建输出和结果

| Profile          | 环境                      | 覆盖                                       |
| ---------------- | ------------------------- | ------------------------------------------ |
| `linux-current`  | 常规 Ubuntu 与固定工具链  | POSIX、原生 OpenSSH 与常规工具链           |
| `linux-minimum`  | Ubuntu 22.04 与最低工具链 | 支持的 Node、Rust 和 Python 最低版本       |
| `windows-native` | Windows Server 2025       | Git Bash、原生 PowerShell、权限与并发 DACL |
| `macos-native`   | 原生 ARM64 macOS runner   | macOS 运行与文件系统行为                   |

在仓库根目录准备依赖，再验证相同源码，下面的示例包含尚未提交的改动：

```bash
SHA=$(git rev-parse HEAD)
RESULT_DIR=$(mktemp -d)
npm run validate -- --profile linux-current --expected-commit "$SHA" \
  --allow-dirty --phase setup --output "$RESULT_DIR/setup.json"
CARGO_NET_OFFLINE=true npm run validate -- --profile linux-current --expected-commit "$SHA" \
  --allow-dirty --phase verify --output "$RESULT_DIR/verify.json"
```

准备阶段需要访问依赖源，在已准备的 Linux 容器中关闭网络后执行验证阶段，检查离线行为
`--phase all` 为默认值，执行准备和验证两个阶段；setup 结果覆盖依赖准备，verify 或 all 结果覆盖实际执行的自动检查

验证已提交的干净候选时省略 `--allow-dirty`，CI 要求完整 expected SHA 与实际检出的源码相同
结果保存在源码目录外，记录基线 commit、dirty 状态、源码身份、预期与实际工具、各步骤及最终状态；源码快照改变后，重新执行受影响检查
Windows 读取句柄短时占用报告时，验收会等待并重试替换；持续无法写入时，验收报错结束，保留上次完整的 JSON

自动检查包括会话修复测试、Elenchus contract、LF、History 测试／lint／构建／打包、Chrome Server 与 Extension、仓库格式和 SSH 测试／lint／打包
准备步骤失败时，对应下游记录受阻，独立检查继续执行；任一必需项失败，命令以失败结束

### 原生环境要求

Linux OpenSSH 测试使用专用非 root 账户、可用的 passwd home、`sshd`、`rsync` 和 `strace`，实际账户 home 与测试进程 HOME 同时隔离
测试创建自己的 loopback 服务与信任记录，[`Dockerfile.validation`](./Dockerfile.validation) 准备这些依赖及独立 Chrome
通过 `CHROME_PATH` 启用原生 CDP 用例，用例使用临时浏览器 profile 和本地页面；Linux CI 准备 OpenSSH 工具并检查 Chrome 可执行文件，再启动验收

Windows 从 PowerShell 7 启动验收，PATH 中提供 Git Bash 与固定工具链，保留父进程 `PSModulePath`
Windows CI 从 PowerShell 7 启动 Git Bash，并把 `CHROME_PATH` 指向 runner 上安装的 Chrome
检查覆盖生产代码对 Windows PowerShell 5.1 的隔离、受控模块路径冲突，以及原生 History 权限与导出
Node 和 Python 使用 Windows profile 的版本，Unix profile 可以使用不同的 Python patch 版本

Linux 容器共享宿主内核，每次记录实际 OS、编译器与已安装工具；macOS 原生覆盖由配置的云端主机执行
agent 驱动的 MCP 与浏览器验收继续按各模块 `TESTING.md` 执行，核对实际加载的构建身份和最终结果

## 正式发布前生成候选

本地验收完成，并取得候选 commit、push 及远端验证授权后，在已批准的 `main` 提交上执行非发布 Release 工作流：

```bash
gh workflow run release.yml \
  --repo Pyrokine/claude-tools \
  --ref main \
  -f expected_commit=APPROVED_FULL_SHA
```

该路径执行共用跨平台检查和四个 History 目标构建，Linux musl、macOS Intel、macOS ARM64 与 Windows MSVC 分别在匹配的原生主机执行所产二进制的 `build-info`
记录的版本、commit、target、profile、timestamp 和 dirty 必须与候选输入相符

每个目标保留 target-triple 归档与稳定平台别名，两份归档字节相同
成功候选记录绑定仓库、workflow、SHA、run、attempt、目标身份、不可变 artifact ID 和资产摘要；候选路径只有读取权限，保存 Actions artifacts，此时不创建 tag 或 Release

取得适用的发布和 tag 授权后，工作流按 tag 推送事件的 SHA 检出源码，核对 `origin` 上的 tag 仍指向同一提交，再选择该提交的成功候选
工作流按不可变 ID 下载并核对八份归档，上传前再次校验 tag；候选缺失、过期或身份不符时停止发布，恢复该 SHA 的完整成功候选后再重试

npm 工作流保留独立的 tarball 构建检查和 OIDC 发布 job，开启任一发布开关时，要求批准 SHA 的成功 Release 候选
两个开关均为 false 时，既有包检查和真实 OIDC 验证可独立执行；授权、registry 验证及 tag 顺序见[维护者发布指导](../../README_zh.md#维护者-npm-发布)

## 维护共用入口

```bash
node .github/scripts/validate.mjs --matrix tests
node .github/scripts/validate.mjs --matrix history
npm run test:validation
```

矩阵命令向 CI 和本地包装提供 JSON，`--module mcp-chrome` 或 `--module mcp-ssh` 为 npm build job 复用对应模块检查，使用 `npmBuild` 工具版本，只要求该模块实际使用的工具
检查命令在共用 runner 修改，工具链版本在 `validation.json` 修改

README 和模块 TESTING 保存可复用指导，执行日志、失败、SKIP、时间和清理记录保存在当前任务或环境的结果目录；信任关系和失败处理见 [DESIGN.md](./DESIGN.md)
