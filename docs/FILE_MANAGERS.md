# 文件管理器：`filemanager`（Hummer）与 `nativefm`（Rhino）

两个应用浏览同一批文件，UI 引擎不同，但**导出/编辑的契约必须一致**，因为用户会在两者之间来回切。

| | `filemanager` | `nativefm` |
|---|---|---|
| 源码 | `hummerapp-src/filemanager/` | `rhinoapp-src/nativefm/` |
| 引擎 | Hummer 声明式（`new View()` / `style`） | Rhino 命令式（`android.widget.*` + `JavaAdapter`） |
| 根目录 | 固定 `filesDir`（`FileBridge`） | 可选择 `files/` `code_cache/` `external` `cache`（`FileService`） |
| 编辑器 | `edit.js`（自己的页面） | **复用** `filemanager/edit.js` |
| 导出 | `FileTransfer`（lib，两者共用） | 同左 |

## 长按菜单

一份 overlay/一个 `AlertDialog`，但**按目标裁剪动作**：

| 目标 | 菜单 |
|---|---|
| 文本文件 | `Edit` `Export` |
| 二进制文件 | `Export` |
| 目录 | `Export` |

**不要用「置灰」表达不可用**。把 `Edit` 置灰让用户去猜为什么点不动；直接不显示才是对的。这也是 `showMenu` 里按 `Native.isTextFile()` 决定 `display: flex/none` 的原因。

文本判定两边一致：**前 512 字节里出现 NUL 就算二进制**（`page.js` 的 `isTextFile` 与 `FileService.isTextFile` 同一启发式）。这条必须一致，否则同一个文件在 A 能编辑、在 B 不能。

### Hummer 侧的两个坑

1. **`style` 必须整体重新赋值**才会触发 Native `setStyle`。改 `btn.style.display = ...` **什么都不发生**，必须 `Object.assign({}, 旧样式, { display: ... })`。
2. **`page.js` 与 `index.js` 不在同一个引擎里**：`page.js` 走 Rhino，`index.js` 走 Hummer/QuickJS。所以 `page.js` **看不到** `index.js` 的 `rootView`，也不能用 `Toast`（那是 Hummer 全局）。回调只能按名字过桥：
   ```js
   activity.getHummerContext().getJsContext().callFunction('onExportFinished', path)
   ```

## 导出：为什么目录不能用 `ACTION_CREATE_DOCUMENT`

`ACTION_CREATE_DOCUMENT` 只创建**一个**文档。目录必须走 `ACTION_OPEN_DOCUMENT_TREE` 拿到树 URI，然后用 `DocumentFile` 在其下逐个 `createDirectory` / `createFile`。

`DocumentsContract` 本身不够——`createDirectory` 这些便利方法在 `androidx.documentfile` 里。**这个依赖原来没被解析进来**（`appcompat` 不会传递它），必须显式声明：

```gradle
implementation 'androidx.documentfile:documentfile:1.0.0'
```

复制实现要点（`FileTransfer.js`）：

- **迭代而非递归**：深目录用递归在脚本引擎里就是栈溢出，而且报错比"文件缺失"更难查。
- **有预算**（`MAX_ENTRIES = 20000`）：否则一个巨大目录会让界面几分钟没有反馈。
- 源目录名作为目标下的**子目录**（`下载/sub/...`），而不是把内容倒进 `下载` 里——后者会覆盖同名兄弟项。
- 编译产物里**不要引用 `R.string.*`**：脚本不该依赖宿主资源。

## 曾经的致命缺陷：`onActivityResult` 从未被转发

这是"导出没反应"的真正原因，而且**修之前 filemanager 的单文件导出一直是坏的**。

`HummerPageActivity` 原来**没有覆写 `onActivityResult`**，于是：

- `page.js` 里 `startActivityForResult` 的调用是好的，SAF 也能正常弹出；
- 用户选完位置后，结果**没人接收**，`finishExport` 从不执行；
- 表现是 **SAF 自己在目标位置创建了一个 0 字节文件**，然后什么都没发生。

实测证据（修之前）：`/data/media/0/下载/note.txt` 存在，`-rw-rw---- 0 字节`。

`RhinoHummerPageComponent.onActivityResult` 其实早就写好了，只是**没有任何调用点**——一段死代码。修法是在 `HummerPageActivity` 里转发。

### 参数顺序：踩了两次

修的时候有两个独立错误，都表现为"静默不工作"：

1. **Kotlin 侧少传 activity**：`bridge?.call(fn, requestCode, resultCode, data)`，而所有其它钩子都是 `(activity, ...)`。页面按直觉写 `function onActivityResult(activity, requestCode, ...)` 时，`requestCode` 被绑到 `activity` 形参上，`requestCode == 1001` 永远为假。
2. **脚本侧忘了同步**：改成 4 参数后，`page.js` 仍写成 3 参数。

统一为 **`(activity, requestCode, resultCode, data)`**，与 `ScriptedActivity` 完全一致（后者一直是 4 参数，`nativefm` 一次就对）。

## 验证

**不要用 `ls /sdcard/...` 判断导出是否成功。** 两个理由，都实测过：

1. adb shell 的 FUSE 视图在这台设备上看不到新建项——**连本来就存在的 `App`、`Photo` 目录也看不到**。
2. 中文 ROM 里 **`Download` 和 `下载` 是两个不同目录**。SAF 返回的树 URI 是 `primary:下载`，而 `content query` 的规范 id 是 `primary:Download`，两者混用会报 `Missing file`，看起来像导出失败。

可靠的验证方式：

```sh
# 真实文件系统（adb 是 root）
ls -la /data/media/0/下载/sub/
cat '/data/media/0/下载/sub/inner.txt'

# 或走 provider
content read --uri 'content://com.android.externalstorage.documents/document/primary%3A下载%2Fsub%2Finner.txt'
```

实测结果（`nfmtest/sub` 含一个 7 字节文件和一个空子目录）：

```
copied=1 failed=0 bytes=7 entries=2
/data/media/0/下载/sub/inner.txt  -> "nested"         ✓
/data/media/0/下载/sub/deeper/    -> 空目录也重建      ✓
/data/media/0/下载/note.txt       -> 与源逐字节一致     ✓
```

## 编辑器复用（`nativefm` → `filemanager/edit.js`）

`nativefm` 不自带编辑器，通过 Hummer 的导航契约打开 `filemanager` 的 `edit.js`：

```js
var page = new Packages.com.didi.hummer.adapter.navigator.NavPage(editJsPath);
page.params = new java.util.HashMap();   // Map<String,Object>，不是 JSONObject
page.params.put("path", path);
intent.putExtra("com.didi.hummer.adapter.navigator.extra.PAGE_MODEL", page);
```

`params` 的类型是 `Map<String, Object>`（`javap` 确认过）。传 `JSONObject` 会在 Hummer 内部 `putExtra` 时抛 `ClassCastException`，位置离调用点很远。

## Copy path

两个管理器的长按菜单都有 `Copy path`，文件**和目录**都有：

| 目标 | 菜单 |
|---|---|
| 文本文件 | `Edit` `Export` `Copy path` |
| 二进制文件 | `Export` `Copy path` |
| 目录 | `Export` `Copy path` |

复制的是**绝对路径**，不是页面内部用的相对路径：相对路径在终端里或别的 app 里没有意义。`filemanager` 的 `FileBridge` 说的是 filesDir 相对路径，所以桥接里先 `resolve()` 再取 `getAbsolutePath()`。

写入剪贴板要 post 到 UI 线程（`setPrimaryClip` 期望主线程）。

**adb 读不到剪贴板**（这台设备没有 `cmd clipboard`），所以两边都额外打一行日志，这是唯一可验证的证据：

```
FileClipboard: copied=[/data/user/0/io.github.wangmuy.dshhumerlauncher/files/nfmtest/note.txt]
```

`nativefm` 走 `setStatus`，直接从状态行读到同样的绝对路径。