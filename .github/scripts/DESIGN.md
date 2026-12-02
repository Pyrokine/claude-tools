# 共用验收与候选制品设计

## 职责与调用关系

`.github/validation.json` 定义自动验收 profile、四目标 History 构建矩阵和 npm 构建工具链
`validate.mjs` 复用现有 npm、Cargo、Python 测试与打包命令，向本地包装和 `windows-tests.yml` 提供同一入口
`history-artifacts.mjs` 负责构建身份、候选记录和已验收制品的发布消费，供 `release.yml` 与 npm 实际发布门使用
本模块使用 Node 标准库、GitHub Actions artifacts 和既有系统工具

| 消费者              | 输入                                             | 结果                                    |
| ------------------- | ------------------------------------------------ | --------------------------------------- |
| 本地 Linux／Windows | 独立源码、profile、完整基线 SHA、显式 dirty 许可 | 实际工具、源码身份和逐步状态            |
| 跨平台 CI           | 精确检出的 SHA、公共 profile                     | 同一候选的完整自动验收                  |
| 非发布 Release 候选 | `main` 上批准的 SHA、四个构建目标                | 原生 build-info、八份归档、成功候选记录 |
| tag Release         | tag 推送事件的 SHA、同 SHA 成功候选              | 校验并上传原有八份归档                  |
| npm 发布            | 批准 SHA、该次精确 tarball、成功候选             | 既有 OIDC 认证、发布和 registry 核验    |

## 源码与运行身份

本地修改在提交前即可验收，结果分别记录基线 commit、dirty 状态和实际源码快照
同步范围包含源码、测试、锁文件、公共配置和本次新增文件，私有状态、凭证、缓存与输出保存在范围外
运行前后检查源码身份，用于发现同步错误或测试期间改变候选；源码摘要服务于该完整性要求

CI 使用完整 SHA，并核对实际 checkout 和 clean 状态
History 构建复用现有 `MCP_HISTORY_BUILD_*`，正式候选的 commit、提交时间、dirty 和实际原生 `build-info` 保持一致
Linux 容器保留真实非 root passwd home；Windows 保留父 `PSModulePath`，由生产代码完成 Windows PowerShell 5.1 的必要隔离

## 准备、验证与失败

setup 负责依赖准备，verify 负责已准备环境的自动检查，默认 all 连续执行两者
对应准备失败后，下游步骤记录受阻，其他独立检查继续；必需项失败或执行未完成时，整体返回非成功状态
取消和超时保留实际步骤状态与已有日志，并停止本次自有子进程
每次结果只描述已执行的阶段和覆盖，模块的公开 MCP、浏览器与适用原生验收继续遵循 TESTING

## 发布信任边界

非发布候选只有仓库和 Actions 读取权限，构建与验收完成后生成候选记录
记录绑定正式仓库、workflow、main、完整 SHA、run 和 attempt，以及四个目标的构建身份、不可变 artifact ID 和资产摘要
每个目标生成现有 target-triple 归档及相同字节的稳定平台别名，共八份资产

正式 tag 路径按推送事件的 SHA 检出，确认 `origin` 上的 tag 指向该提交，再查询成功候选
下载固定 run 与 artifact ID 的制品，核对来源、attempt、过期状态、完整资产集合和摘要；缺失或不符时停止发布
只有最终上传 job 有 `contents: write`，该阶段校验归档，在上传前再次确认 tag 指向同一提交，不执行下载的二进制

npm 认证 job 保留在 `npm-publish.yml` 及受保护环境 `npm-publish`，构建 job 无 OIDC 发布权限
实际发布要求同 SHA 成功候选，两个开关均为 false 的既有验证保持原使用条件
精确 tarball、`gitHead`、integrity、`latest`、生命周期隔离和真实 OIDC 交换继续由既有路径核验

## 覆盖边界

Linux 容器验证固定 Ubuntu 用户态与工具链，宿主内核差异由实际记录说明
macOS Intel 和 ARM 的成品分别在原生 runner 验证，完整自动运行矩阵和模块指导决定功能覆盖
本地安装、自动测试、agent 驱动验收与正式远端发布分别保留其实际结果，提交和远端操作继续使用当次授权

## 验收入口

`npm run test:validation` 覆盖公共矩阵、执行合同、候选身份、失败路径与制品信任边界
三个本地组合通过公共 runner 验证实际环境，CI 通过相同入口检验批准 SHA
复用候选、输入、工具链和执行条件仍适用的证据；变更后只重验受影响项目
