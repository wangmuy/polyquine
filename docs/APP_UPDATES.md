# 应用版本与本地修改（Update / Backup）

解压出来的每个 app 都在 `files/polyapps/<name>/`，并且**可以被编辑**——整个项目的目标就是让 agent 改这些文件。这带来一个在普通 app 里不存在的问题：**重新构建 APK 时，本地的修改该怎么办？**

## 两个标记，回答两个不同的问题

```
files/polyapps/<name>/
  .staged    ← 解压的是哪个 zip（asset zip 的 hash）
  .content   ← 解压出来的内容当时是什么（目录内容的 hash）
```

`.staged` 早就存在。它回答「**zip 变了没有**」。

`.content` 是新增的。它回答「**目录被改过没有**」。

**两者缺一不可**，因为「zip 变了」和「文件被改过」是正交的，而它们的组合决定了正确行为：

| `.staged` vs zip | `.content` vs 实际 | 含义 | 处理 |
|---|---|---|---|
| 相同 | — | 无需更新 | 跳过 |
| 不同 | 相同 | 正常升级，没人在乎 | **自动重新解压** |
| 不同 | 不同 | 版本升级 + 有人改过 | **交给用户决定** |

第三种情况是重点。只有 `.staged` 时它和第二种**无法区分**，而两者的正确处理**正好相反**：

- 强行解压 → 丢掉 agent/用户的工作成果，且是**静默**丢的
- 永不解压 → app 永远停在旧版本

两者都不可接受，所以必须能区分，也必须有第三种处理方式。

## 为什么不自动处理

一开始的设计是「自动备份 + 解压」。改成了**手动**，原因很实际：**一次重新构建会同时影响所有 app**。如果每次都弹一个对话框，或者每次都自动备份，用户会得到一打备份目录和一堆没读过的提示。

所以：

- **无人改过的 app 照常自动升级**（没什么可问的）
- **被改过的 app 留在原地**，首页给出一个 `Update` 按钮

## 首页的表现

| 状态 | 行内按钮 |
|---|---|
| 无待更新 | `Load` |
| 待更新，未改过 | `Load` + `Update`（蓝） |
| 待更新，**被改过** | `Load` + `Update*`（橙，星号提示有修改） |
| `home` 自身待更新 | 只有 `Update`（**没有 Load**） |

`home` 那一行是特例：**「从 home 里加载 home」没有意义**，那个按钮只为承载 Update 而存在。`home` 本身也是可编辑的 app，而它的更新恰恰是最容易让人困惑的——正在显示的这个页面就是待更新的东西。

点 Update 后：

```
Update 'dsh'? Its files were edited.
Backup keeps your changes beside the app; Overwrite discards them.

[ Backup & update ]   [ Overwrite ]   [ Cancel ]
```

三种选择都是显式的，`Cancel` 是其中之一，因为**「以后再说」是重建之后最常见的答案**。备份按钮排在第一位且是蓝色：匆忙的一次点击应当落到**非破坏性**的选项上。

## 备份

选择 Backup 时，当前目录被复制到同级：

```
files/polyapps/dsh.bak.5976fb1a3cfda3fa
```

后缀是**备份时的 `.staged` hash**，所以一眼能看出它对应哪个版本。

**保留最近 3 份**（`MAX_BACKUPS`）。每次重建都留一份会无限增长，而 3 份足够覆盖「改坏了想找回上一版」。

## 一个容易被忽略的兼容问题

`.content` 是这次新增的，所以**已安装的 app 都没有它**。而「标记缺失」和「文件被改过」在数据上无法区分——如果按「缺失即改动」判定，升级后每个 app 都会报「有修改」，第一次点 Update 会看到一屏**从未发生过的**警告。

所以 `ensureExtracted` 在发现 `.staged` 已匹配时会**补写** `.content`（日志 `backfilled content marker for '<name>'`）。语义上是诚实的：**磁盘上现在是什么，就以它为基线**，从这一刻起的改动才可检测。

## 「有没有被记录过」用两个标记共同判断

判断「这是一次全新安装，还是一次版本升级」时，代码看的是**任一标记存在**：

```kotlin
val recorded = getStagedMarker(...).isFile || getContentMarker(...).isFile
```

只看 `.staged` 会误判——标记被删掉（半途而废的卸载、测试）的目录会被当成「全新的」，直接覆盖掉里面可能存在的修改。任一个在，就说明这棵树**曾经被记录过**，值得保护。

## 回归测试

两个测试钉住这一对相反的行为，缺一个就会让另一个悄悄退化：

- `reExtractionRemovesFilesThatLeftTheZip` —— 删掉**两个**标记（首次安装），zip 里不存在的文件必须被清掉。否则被删除的脚本仍能从目录里按名字加载。
- `anEditedAppIsNotOverwrittenByARebuild` —— 只删 `.staged`（保留 `.content`），改动必须存活，且 `listUpdates` 必须报出待更新。

第二个测试的价值在于：**这个 bug 在正常使用中不可见**。app 照样启动，只是跑着用户没写、也没能拿回来的代码。

## 已知限制

- **`.content` 只算内容和相对路径**，不算权限、mtime。`chmod +x` 不会被识别成修改。（`proot` 二进制每次启动都会重新 `setExecutable`，所以这类改动本来也不该算。）
- **备份是完整复制**，所以 `proot`（3.7 MB 二进制 + 28 MB rootfs 解压后）备份一次会明显占空间。实际很少会去更新 proot，但值得知道。
- **改动 `home` 后需要重新渲染才能看到新代码**——`applyUpdate` 在这时会 `Hummer.render(new RootView())`。其他 app 下一次 Load 自然用新版本。

## 改完就能跑：不需要重建 APK

容易误解的一点，值得单独写清楚：**加载路径完全不碰 zip**。

| 引擎 | 谁在加载 | 读什么 |
|---|---|---|
| Hummer 页面 | `RhinoHummerPageComponent.load()` | `File(getAppDir(name), "page.js")` — 磁盘 |
| Rhino app | `ScriptedActivity` → `loadAppScript` | `getAppDir(name)/index.js` — 磁盘 |

`assets/polyapps/*.zip` 只在**解压**时出现。`HummerAppLoader` 的职责是「把 zip 摊到磁盘」，摊完之后它就不参与加载了。

所以两种编辑方式的效果不同：

| 你改的是 | 结果 | 需要重建 APK？ |
|---|---|---|
| `files/polyapps/<app>/` 里的文件 | 重启 app 就生效 | **不需要** |
| `hummerapp-src/` 或 `rhinoapp-src/` 里的源码 | 需要重建，因为要重新打包进 APK | 需要 |

实测（真机，只改磁盘、**不重建 APK**，重启 app 后）：

| 改动 | 引擎 | 结果 |
|---|---|---|
| `files/polyapps/home/index.js` 的标题 → `DISK-EDIT-WORKS` | Hummer | 标题确实变了 |
| `files/polyapps/nativefm/index.js` 的标题 → `RHINO-DISK-EDIT` | Rhino | 标题确实变了 |

两次改动都没有被冲掉，两种引擎都从磁盘读。

**唯一的要求是重新进入 app**：JS 在 `onCreate` 时求值进 scope，已经在运行的页面不会重读文件。`home` 是例外——它的 `applyUpdate` 会 `Hummer.render(new RootView())`，所以能立即刷新。

### 那 Update 按钮解决的是什么

**不是**「改完能不能跑」，而是：

> 新版本 APK 装进来了，磁盘上的本地改动怎么办？

`Update` 出现的唯一条件是 **zip hash 变了**（即重建了 APK）。如果只是编辑磁盘文件、没重建，按钮不会出现，也不需要出现——改动本来就已经生效了。
