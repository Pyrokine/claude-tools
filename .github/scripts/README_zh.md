# 共用验收与发布候选

[English](./README.md)

发布前，本地环境与 GitHub Actions 执行同一套自动检查，入口为 `validate.mjs`，精确工具版本和两组矩阵统一保存在 [`../validation.json`](../validation.json)

## 每次发版的执行顺序

发版准备完成时，执行者应交付已经生成的本地候选提交和完整 SHA，随后按当次授权执行推送、远端验证与发布

1. 记录实际发布基线、完整变更和模块版本，在独立源码、HOME、依赖与构建目录中准备候选，核对 MCP 与 Extension 实际加载身份
2. 使用下节的共用入口完成 Linux 常规、Linux 最低工具链及 Windows 原生检查，分别保留 setup 和 verify 结果
3. 沿各模块指导的用例 ID 执行 agent 验收，检查公开回执、独立原生观察、文件或页面副作用及资源终态，保留已通过且输入与条件未变的有效证据
4. 对条件用例先取得指导列出的前提，执行者自行准备可用的独立环境，实际前提缺失时记录具体原因；长期限制按对应附录登记，FAIL 和未解释的跳过会阻止发布
5. 完成本次变化所需的评审、版本与双语说明、实际包内容和隐私检查，冻结候选；修复后只重验受影响项目，其他有效证据继续使用
6. 按完整功能生成本地候选提交，核对提交前后的终态内容和文件模式，交付实际 SHA、提交清单、版本、验收摘要、未验证条件和拟执行的远端操作，在此等待对外操作确认

| 类型               | 执行范围                                                                                             | 入口与判据                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 每次发版的适用必验 | 共用自动检查、变更模块的必验用例、实际加载身份、包内容及资源终态                                     | 本页和下表模块指导，按实际候选绑定结果                                       |
| 具备前提时执行     | 官方测试模式联网、GUI／剪贴板、特定 Windows 代理或 rsync profile、原生调试器拒绝及性能测量的触发条件 | 模块用例声明的环境、操作与预期，条件取得后执行，未取得时记录未验证的具体分支 |
| 故障调查           | 上游源码核对、strace／句柄跟踪、隔离变量或启动方式对照                                               | 由实际失败触发，问题解决后保留回归和必要方法，原调查批次保存在任务记录       |

| 模块                     | 可复用指导                                                           | agent 需要完成的调用链                                                                                                                                                 |
| ------------------------ | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chrome Server／Extension | [mcp-chrome/TESTING.md](../../mcp-chrome/TESTING.md)                 | 独立候选的 Extension 与 CDP、公开工具调用、原生状态及截图；CF 官方脚本与跨域控件的成功、失败、重置、阶段确认后的取消和恢复按该指导执行，生产站点与官方测试模式分别记录 |
| SSH                      | [mcp-ssh/TESTING.md](../../mcp-ssh/TESTING.md)                       | 非 root loopback OpenSSH 与 Windows 原生环境、公开同步、权限及代理；先确认实际数据派发，再验证期限、取消、源目标、进程退出和零重传                                     |
| History                  | [mcp-claude-history/TESTING.md](../../mcp-claude-history/TESTING.md) | 可重建的合成数据、实际二进制身份、查询与分页、预算、取消及资源释放；同条件读取量和内存测量按指导的触发条件执行，私有历史使用单独的数据授权                             |

自动脚本覆盖、agent 公开接口验收和条件性原生观察分别记录，安装目录或构建文件存在时继续核对实际消费者加载的版本；单次结果留在源码目录外，各模块指导保存下次可重复执行的方法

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

## 生成本地候选提交并交付

完成适用验收、评审、实际包与说明检查后，按功能将对应源码、测试和文档组织为完整的本地提交，使用公开 author／committer 身份，提交前检查敏感信息和实际待提交内容

整理前保留基线与恢复依据，整理后核对已验收源码的终态内容和文件模式；主工作区按维护约定保留在 `main`，独立候选分支上的提交需完成本地主分支整合，已有用户内容与暂存状态分别保留

记录完整候选 SHA 和基线，检查提交清单及最终工作区状态：

```bash
git log --oneline "$BASE_SHA"..HEAD
git rev-parse HEAD
git diff --stat "$BASE_SHA"..HEAD
git status --short
```

`BASE_SHA` 使用本次已经记录的实际发布基线，交付中列出该 SHA、候选 SHA、各模块版本、有效验收与未验证条件，以及拟推送分支和发布操作
本地内容与模式保持时复用原功能验证；CI、包元数据中的 `gitHead` 和发布输入绑定整理后的实际提交，准备阶段在候选提交交付后停止

## 获准推送后验证同 SHA 的远端候选

取得本次候选 SHA 的 push 及远端验证授权后，将该提交推送到 `origin/main`，再执行非发布 Release 工作流：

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
