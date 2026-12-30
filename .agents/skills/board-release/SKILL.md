---
name: board-release
description: |
  Release a new version of @zhuxixi/pi-agent-board using scripts/release.mjs:
  run precheck, preview CHANGELOG, bump version and open release PR, merge with
  a merge commit (never squash), create the GitHub Release to trigger npm OIDC
  publishing, and verify publish.yml succeeds.
  Triggers on: "发版", "发布版本", "发个新版本", "release", "bump version",
  "new version", "board-release".
---

# Board Release Skill

面向 `@zhuxixi/pi-agent-board` 仓库的发版编排技能，统一调用仓内确定性脚本 `scripts/release.mjs`（规范详阅 `docs/RELEASE.md`），避免手工改 `CHANGELOG.md`、颠倒 `npm version` 顺序或误用 squash 合并导致孤儿 tag。

## 适用范围与核心铁律

- **仅在 `pi-agent-board` 仓库根目录的干净 `main` 分支执行**：`scripts/release.mjs` 要求当前分支为 `main`、工作区无脏文件且与 `origin/main` 同步（`ahead == 0`、`behind == 0`）。
- **版本档位规则**：有 `feat` 提交升 `minor`；仅 `fix` / `perf` 升 `patch`；破坏性变更升 `major`；也可显式传 `X.Y.Z`。
- **严禁 squash 合并发版 PR**：`npm version` 打的 `v<version>` tag 指向发版分支上的 bump commit，**必须使用 merge commit（`gh pr merge <PR> --merge`）**；squash 合并会孤立 tag，导致后续 `finish` 拒绝发版且污染下一版 changelog 区间。
- **不要手工 `npm publish`**：正常路径是由 `finish` 创建 GitHub Release 触发 `.github/workflows/publish.yml` 经 npm Trusted Publishing（OIDC）带 provenance 自动发布。

## 执行流程

### Step 1：只读门禁与预览（确认后再写）

1. 运行只读前置检查：
   ```bash
   node scripts/release.mjs precheck
   ```
   若 `ok: false`，逐条向用户汇报 `failures`（如脏文件、落后/领先 `origin/main`、已有未合 `release/*` PR、无功能性提交、孤儿 tag）并停下处理，不得绕过。
2. 按 `v<last>..HEAD` 中的 conventional commits 选择档位（`patch` / `minor` / `major` / `X.Y.Z`），运行只读预览：
   ```bash
   node scripts/release.mjs prepare <bump> --dry-run
   ```
3. 向用户展示当前版本、新版本号、基线 tag 与 `changelog_preview`，**获得明确许可后再进入 Step 2**（若用户已在指令中明确授权直接按流程发版则无需重复拦截）。

### Step 2：准备版本提交并创建发版 PR

```bash
node scripts/release.mjs prepare <bump>
node scripts/release.mjs open-pr <version>
```

- `prepare` 自动完成：生成 `CHANGELOG.md` 新段并提交 `docs(changelog): add <version> section` → 执行 `npm version <bump>`（生成 bump commit 与 annotated tag `v<version>`）→ 切至 `release/v<version>` 分支。
- `open-pr` 自动完成：推送 `release/v<version>` 与 `v<version>` tag，并创建标题为 `chore: release <version>` 的 PR。

### Step 3：等待 CI 全绿并以 merge commit 合并

1. 监听发版 PR 的全部 CI 检查（`Test (Node 22)`、`Test (Node 24)`、`Owner approval policy`）：
   ```bash
   gh pr checks <PR_NUM> --watch --interval 30
   ```
2. CI 全绿后，**以 merge commit 合并**（禁止 `--squash`）：
   ```bash
   gh pr merge <PR_NUM> --merge --delete-branch
   ```

### Step 4：创建 GitHub Release 并核验 npm 发布

1. 执行收尾命令，校验 tag 祖先关系与 CHANGELOG 无并发漏项，创建 GitHub Release 并同步本地 `main`：
   ```bash
   node scripts/release.mjs finish <version> --sync-main
   ```
2. 清理本地临时 `release/v<version>` 分支（如仍存在）：
   ```bash
   git branch -d release/v<version> 2>/dev/null || true
   ```
3. 跟踪 `.github/workflows/publish.yml` 直到 `success`：
   ```bash
   gh run list --workflow=publish.yml --limit 3
   gh run watch <RUN_ID> --exit-status
   ```
   若需核对 npm 注册表，可查 `npm view @zhuxixi/pi-agent-board@<version> version --registry=https://registry.npmjs.org`（注意：发布后数分钟内根路径元数据可能短暂 404，属索引延迟，切勿重复发布）。

## 异常与恢复

- **孤儿 tag（`finish` 报错 `not an ancestor of origin/main`）**：多因误用 squash 合并导致。按 `docs/RELEASE.md` 将 tag 重指到 `origin/main` 上内容等价的提交后再重跑 `finish`（需先向用户确认 force-push tag）。
- **并发 PR 抢跑导致 CHANGELOG 漏项（`finish` 报错 missing PR）**：另开 `docs(changelog)` PR 将漏掉的 `(#N)` 补入顶段并合入 `main` 后，重新执行 `node scripts/release.mjs finish <version> --sync-main`。
- **`publish.yml` 失败**：切勿删除重建 Release，直接用 `gh workflow run publish.yml -f tag=v<version>` 或在 Actions 页面对同一 tag 重跑。
