# 脚本化 Android 组件 / Scripted Android components

四类 Android 组件（Activity / Service / Receiver / Provider）由 Kotlin proxy 承载，行为写在 Rhino
JS 里。本文说明**哪个脚本被选中**、**能覆写哪些回调**、以及**跨进程调用做到什么程度**。

Four Android components are hosted by Kotlin proxies whose behavior lives in Rhino JS. This covers
which script gets picked, which callbacks can be overridden, and how far cross-process calls go.

## 选择脚本：三个来源 / Which script runs

`ComponentScript.resolve()` 按固定顺序查找：

```
1. Intent extra   extra_script = "history"
2. Intent action  io.github.wangmuy.polyquine.SCRIPT/history
3. Manifest meta-data   io.github.wangmuy.polyquine.SCRIPT = "history"
```

| 来源 | 动态? | 谁用 |
|---|---|---|
| extra | ✅ 每次调用可不同 | Activity、Service、Receiver |
| action | ✅ 每次调用可不同 | Receiver（唯一现实途径）、带 intent-filter 的 Service |
| meta-data | ❌ 编译期写死 | **Provider 唯一途径**、Activity 的默认值 |

**为什么 action 那个前缀不能省**：无前缀的 action 会和系统 action、调用方自己的 action 撞名。只有
以 `io.github.wangmuy.polyquine.SCRIPT/` 开头的 action 才被识别，斜杠后面就是脚本名：

```java
// 从另一个 app 触发本 app 的 history 脚本
Intent i = new Intent("io.github.wangmuy.polyquine.SCRIPT/history");
i.setPackage("io.github.wangmuy.polyquine");
sendBroadcast(i);
```

**优先级的意义**：显式 extra 压过 action（调用方说得更具体），两者都压过 manifest（静态默认值不能
盖掉动态请求）。顺序错了不会有任何报错——组件照常加载**某个**脚本并运行，所以这条顺序有测试钉住。

### 为什么 Provider 天生不能动态

`ContentProvider.onCreate()` 是系统创建的**第一个**回调，此时没有任何 Intent 可读。所以 provider 的
脚本名只能来自 manifest meta-data，**一个 provider 一个 authority 一条声明**。

能动的部分是 `uri`：每次方法调用都带 URI，脚本据此往下分发。所以一个 provider 脚本可以服务多种
行为——这是「不增加 authority 也能暴露多个 provider」的办法。

## 回调覆盖 / Callbacks

每个回调第一个参数是组件自身；未实现的回调按平台默认值走。

### Activity（Kotlin `ScriptedActivity`，21 个 override）

```
onCreate(activity, savedInstanceState)      onSaveInstanceState(activity, outState)
onStart / onRestart / onResume              onRestoreInstanceState(activity, savedInstanceState)
onPause / onStop / onDestroy                onPostCreate(activity, savedInstanceState)
onBackPressed(activity) -> true 表示已处理    onNewIntent(activity, intent)
onActivityResult(activity, req, res, data)  onConfigurationChanged(activity, newConfig)
onRequestPermissionsResult(activity, code, permissions, results)
onWindowFocusChanged(activity, hasFocus)    onAttachedToWindow / onDetachedFromWindow
onLowMemory / onTrimMemory(activity, level) onUserLeaveHint
```

三个**曾经缺失、后果明显**的：

- **`onNewIntent`** —— `singleTop`/`singleTask` 下复用实例时，这是**唯一**带新 Intent 的回调。缺了它，
  第二次启动静默丢失（不报错，界面还是第一次的内容）。
- **`onRequestPermissionsResult`** —— 缺了它，脚本发起的权限请求永远拿不到结果，只能重复请求，
  而系统会把「已回答」的请求直接抑制掉。
- **`onSaveInstanceState` / `onRestoreInstanceState`** —— 进程被回收后无法恢复。

### Service（`ScriptedService`，10 个 override）

```
onCreate(service)
onStartCommand(service, intent, flags, startId) -> START_STICKY 等
onBind(service, intent) -> IBinder 或 null
onUnbind(service, intent) -> true 表示要 onRebind
onRebind / onTaskRemoved / onDestroy
onLowMemory / onTrimMemory(service, level) / onConfigurationChanged(service, newConfig)
```

- **`onStartCommand` 会切换脚本**：如果新的 Intent 指向另一个脚本，代理会关掉旧 scope、加载新的。
  所以一个 `<service>` 可以先后服务多个脚本。名字没变则不重载（中途拆 scope 会丢脚本期望保留的状态）。
- **`onUnbind` 的返回值必须透传**：返回 `false` 会**永久禁用**该客户端的 `onRebind`，吞掉它等于让
  脚本永远学不到重连。

### Receiver（`ScriptedReceiver`）

```
onReceive(receiver, context, intent)
```

生命周期极短：创建 executor → 加载脚本 → 调用 → 销毁，全在一次回调内。需要活过广播的脚本必须
启动 service，不能把状态留在全局变量里。

### Provider（`ScriptedProvider`，14 个 override）

```
onCreate(provider) -> true                  query / insert / update / delete / getType
bulkInsert(provider, uri, valuesArray)      applyBatch(provider, operations)
openFile(provider, uri, mode) -> ParcelFileDescriptor
openAssetFile / openTypedAssetFile          call(provider, method, arg, extras) -> Bundle
getStreamTypes(provider, uri, filter)       refresh(provider, uri, extras, signal)
```

**`openFile` 是最关键的一个**：`ContentResolver.openInputStream()` 走的正是它。没有它，别的 app 能
查到本 provider 的元数据，**但一个字节都读不到**。

## 跨进程 / Cross-process

### 已经能做的

| 方向 | 手段 | 状态 |
|---|---|---|
| 主动调别人 | `Packages.android.content.Intent` + `startActivity` / `startActivityForResult` | ✅ 生产在用（22 处） |
| 读别人数据 | `getContentResolver().query(...)` | ✅ 生产在用 |
| SAF 文件选择 | `startActivityForResult` + `onActivityResult` | ✅ 生产在用（apkmodifier、filetransfer） |
| 被别人调用 | `ContentProvider.call()` / `openFile()` | ✅ 已实现（本变更新增 `openFile`） |
| 被别人调用 | `Service.onBind` 返回 Binder | ✅ **已验证可行**，见下 |

### 用 JS 手写 IBinder：没有 AIDL 也能做

不需要预定义 `.aidl`。脚本可以继承 `android.os.Binder` 并在 JS 里实现 `onTransact`：

```javascript
var binder = new JavaAdapter(Packages.android.os.Binder, {
    onTransact: function (code, data, reply, flags) {
        // 手工解包：data.readString() / reply.writeString(...)
        reply.writeString("pong:" + code);
        return true;
    }
});
```

**真机已验证**（`ScriptedBinderTest`，4 例）：

- `JavaAdapter(Binder)` 产出的对象**确实是** `IBinder`
- `binder.transact(...)` 会调到 JS 里的 `onTransact`
- JS 往 `reply` Parcel 写入的内容，Kotlin 侧能读回（`"from-js:42"`）
- 不实现 `onTransact` 的裸 `Binder` 子类也可用（有些 API 只想要个不透明句柄）

**代价**：`onTransact` 的 `Parcel` 编解码要手写。这不难但是繁琐，而且没有 AIDL 那样的编译期校验 ——
写错包装顺序只会在跨进程时表现为「读到垃圾」，不是编译错误。

### 一个必须知道的坑：`JavaAdapter` 返回**双重包装**

```
raw      = NativeJavaObject
unwrap() = NativeJavaObject      ← 第一次拆不掉
unwrap() = adapter1              ← 这才是真正的 IBinder 子类
```

所以组件 proxy 里 `callReturns(...) as? IBinder` **永远是 null**，而且没有任何报错。修法是
`callReturnsUnwrapped()`（内部拆到底）。`ScriptExplorer` 已对所有返回框架对象的方法都改用后者：
`onBind`、`query`、`openFile`、`openAssetFile`、`openTypedAssetFile`、`getType`、`getStreamTypes`、
`call`、`applyBatch`、`insert`。

返回基本类型的方法不受影响（拆包对基本类型是 no-op）。

## 缺什么 / What is still missing

- **四个组件都是 `exported=true`**。这是刻意的：脚本化组件存在的理由就是能被别处调用，只能被自己进程
  调用的组件没有意义。代价是 `assets/dsh/` 下的脚本对**任何 app** 可达（一个广播就能触发
  `DshWebViewActivity.js`，而它会启动 proot）。目前**没有任何调用方鉴权**：没有自定义权限、
  没有 `checkCallingPermission`。要收紧时，最小改动是给组件加 `android:permission`（signature 级），
  更细的做法是在 `ComponentScript` 里加脚本白名单。
- **没有按 app 隔离权限**：所有脚本共享本 app 的权限，没有 per-script 沙箱。
- **`Parcel` 编解码手写**：见上，可行但容易错，且只有真机才能验证。
- **Provider 的 authority 是固定的** `${applicationId}.scripted`，不能动态新增。

## 相关

- `ComponentScript.kt` —— 脚本选择逻辑
- `ScriptExecutor.callReturnsUnwrapped` —— 为什么需要拆包
- `app/src/androidTest/.../ComponentScriptTest.kt` —— 优先级与 action 解析（15 例）
- `app/src/androidTest/.../ScriptedBinderTest.kt` —— JS 手写 IBinder（4 例）
- [APP_DEPENDENCIES.md](APP_DEPENDENCIES.md) —— 应用到应用的依赖
