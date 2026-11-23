# Tasks

> **English + 简体中文.** Each task states its requirement in English, then the same requirement in Chinese,
> then what was actually verified. **双语。** 每条任务先英文、再中文，最后是实际验证结果。

## 1. Establish the signing baseline 建立签名基线

- [x] 1.1 Reinstall the current build once so the device's signing key matches the build output's. **中文：** 重装一次当前构建，使设备签名密钥与构建产物一致。 Measured: the signing key is `D:\Users\11102377\.android\debug.keystore` (SHA-256 `7A:A1:54:BA:…`), NOT the `USERPROFILE` keystore — `gradlew signingReport` is what identifies it, and the device's `26136e93` is PackageManager's own digest rather than a certificate fingerprint, which is why matching on it misled earlier. After reinstall the device, the build output and that keystore all agree on `7aa154ba`. **验证：** 重装后设备、构建产物与该 keystore 三者一致于 `7aa154ba`；此前误以为匹配的 `43a7cc53` 是另一个 keystore。

- [x] 1.2 Confirm the APK-rebuild route works end to end: `merge` → `manifest edit` → `sign` → install. **中文：** 确认重打包链路端到端可用。 The final `install` step does not go through the uid-0 service on this ROM — the vendor security component kills that process — so the verified route is the SAF export added to apkmodifier: pick a destination, the APK lands in the user's chosen place, and tapping it hands off to the system installer. **验证：** `merge`/`edit`/`sign` 全部成功（versionName 改为 `9.9.9-rebuild`，产出 46 MB 已签名 APK）；`exported 46464168 bytes to content://com.android.providers.downloads.documents/document/798`；宿主 `pm install` 同一文件亦返回 `Success`，证明 APK 本身有效。

## 2. The conversion function 转换函数

- [x] 2.1 Add `rhinoapp-src/dexify/` with a `polyapp.json` declaring `"render": "rhino"` and no `dependencies`, plus an `index.js` that renders the app's state. **中文：** 建立 dexify app 骨架，状态面板形式。 **验证：** 首页出现 `dexify`，打开后面板显示 `dx: available`（说明 `dalvik-dx` 在该 scope 可达）以及 `apkmodifier/dex/` 下已转换的两个库。

- [x] 2.2 Implement `lib/Dexify.js` that converts jar paths into dex under a target directory, following `DexGeneratedClassLoader.convertToDex`'s call sequence with `DexOptions.minSdkVersion = 26`. **中文：** 实现转换核心，沿用已验证的调用序列。 `getMethodItems` does not exist on this dx build, so the method figure is a documented estimate from class size rather than a member count. **验证：** `lifecycle-livedata-2.0.0` → `ok=true classes=10 methods=443 elapsedMs=133`，8516 字节，`DexClassLoader` 成功加载 `androidx.lifecycle.ComputableLiveData`。

- [x] 2.3 Split across additional dex files when the method-reference limit is reached instead of failing or dropping classes, naming them `base.dex`, `base.2.dex`, … in that order. **中文：** 达到方法数上限时拆分而非失败或丢类，按此顺序命名。 **验证：** Guava 32.0.1（2014 类）→ `split=true files=3`，产出 `guava.dex` 965980 B + `guava.2.dex` 987772 B + `guava.3.dex` 644568 B，`classes=2014`（无丢失），8787 ms。先试的 `kotlin-compiler-embeddable`（57 MB）被正确拒绝为 `native-library`，顺带验证了任务 3.1。

- [x] 2.4 Copy each jar's non-class entries into `dex/resources/` using the existing `ExternalDexLoader.RESOURCES_DIR` convention and report how many were copied. **中文：** 用既有约定保留非 class 条目并报告数量。 **验证：** `hamcrest-core-1.3`（45 类 + 1 个非 class 条目）→ `resources=1`，`dex/resources/LICENSE.txt` 1509 字节且路径保留。`META-INF/` 有意排除 —— 实测 `META-INF copied? false` —— 因为它的摘要描述的是 jar，不是替代它的 dex。

## 3. Refusing what cannot work 拒绝不可行的输入

- [x] 3.1 Detect native library entries in the input jars and fail that conversion with a message naming the entries, without writing a partial dex. **中文：** 检测原生库并点名拒绝，不留下残缺 dex。 **验证：** 用「1 个 class + `META-INF/native/freebsd32/libjansi.so`」构造的 jar：`reason=native-library`，回复列出该条目名与大小，`dex files=0` 且 `resources dir created? false` —— 拒绝发生在任何写入之前。

- [x] 3.2 Make that refusal name the APK-rebuild route as the alternative, and repeat the boundary in `dexify --help`. **中文：** 拒绝消息与 `--help` 都说明重打包路线。 **验证：** `--help` 含 `NATIVE LIBRARIES CANNOT BE ADDED THIS WAY` 段并列出 `apkmodifier merge -> sign -> install`；拒绝消息同样指向该路线。

## 4. Recording what produced a conversion 记录转换来源

- [x] 4.1 Write a record beside the output holding each input's identity and content fingerprint, in the spirit of `ensureAppDex`'s `specFile`. **中文：** 在产物旁记录输入标识与内容指纹。 **验证：** 同一 base 名 `rec` 先后转换两个不同 jar —— A 记录 `a.jar 45024 bytes sha256 66fdef91e9739348`（45 类，37472 字节 dex），B 记录 `b.jar 10245 bytes sha256 4b278b784d0718a3`（10 类，8516 字节 dex）。指纹不同，所以输出文件名未变也能区分过期与新鲜的 dex。

## 5. The CLI

- [x] 5.1 Add `rhinoapp-src/dexify/assets/dexify` (LF line endings) with `convert --app --jar… [--name]`, `check`, `list` and `app-dir`, printing one JSON object and reaching the app over `content call`. **中文：** 实现 CLI，四个子命令，JSON 输出，经 provider 到达 app。 **验证：** `--help` 正常输出；`app-dir --app dexify` 返回真实路径且 `exists:true`；真实转换返回 `ok=true classes=45 resources=1` 并产出 `probe.dex`。

- [x] 5.2 Make failures name their cause, each with its own exit code (0 ok, 1 ran-and-failed, 2 bad usage, 126 unreachable, 127 starting). **中文：** 每种失败各自具名并各自退出码。 **验证：** 缺 `--app`、缺 `--jar`、未知命令均返回 `reason:"usage"` 且 exit 2；不存在的 jar 返回 `reason:"bad-jar"` 并点名路径，exit 1；不存在的 app 返回 `reason:"no-app-dir"`，exit 1。

- [x] 5.3 Register `dexify` in `polyquine-clis`. **中文：** 注册到沙盒 PATH 安装器。 **验证：** 沙盒内安装器列出 `dexify`；`which dexify` 解析到 `/usr/local/bin/dexify`；`dexify --help` 可输出；`dexify app-dir --app dexify` 返回 app 路径 —— PATH 入口与 provider 传输在沙盒内都成立。

## 6. Verification with a real library 用真实库验证

- [x] 6.1 Obtain `okhttp-4.12.0.jar`, `okio-jvm-3.6.0.jar` and `kotlin-stdlib-1.9.24.jar` from Maven Central using node's `https` from inside the sandbox. **中文：** 用 node 的 https 从 Maven Central 取三个 jar。 **验证：** 三个文件分别 789531、359580、1718956 字节。`node` 本身需先安装（`NodeBootstrap.ensure`：`node ready false -> true`，二进制 123446736 字节），因为重装把它清掉了 —— 这本身就是一个值得知道的前提。

- [x] 6.2 Convert the three jars together. **中文：** 三个 jar 一起转换。 **验证：** `ok=true classes=1402 split=true`，产出 `net.dex` 1405168 B、`net.2.dex` 1654356 B、`net.3.dex` 679668 B，6272 ms，文件数来自实际写入而非预估。首次尝试返回 `ok=false`，唯一「失败」是 `META-INF/versions/9/module-info.class`（`unknown tag byte: 13`）—— 它是 Java 9 模块描述符，dx 无法解析；现在显式跳过并报告 `skippedModules`，使「被忽略」与「没有问题」可区分。

- [x] 6.3 Activate the produced dex through `ExternalDexLoader` and confirm `Packages.okhttp3.OkHttpClient` resolves as a class. **中文：** 经 ExternalDexLoader 加载并确认 OkHttp 类可用。 **验证：** `activate` 装入全部三个文件；`Packages.okhttp3.OkHttpClient` 显示为 `[JavaClass okhttp3.OkHttpClient]` 而非 `JavaPackage`；客户端构造成功；`GET https://example.com` 返回 `200` 与 577 字符响应体。首次用 `http://` 时失败于 `UnknownServiceException: CLEARTEXT communication ... not permitted` —— 那是 Android 在 target 28 下的网络安全策略，不是转换问题，因为客户端、请求构造器与平台探测此前都已跑过。

- [x] 6.4 Not needed: 6.3 passed. **中文：** 不需要降级 —— 6.3 已通过。 The `AndroidPlatform` hazard in design D7 did not bite — OkHttp detected the platform and used the system TLS stack, and the HTTPS round trip completed. Recorded rather than deleted, because the fact that this fallback was unnecessary is itself the answer the design asked for. **说明：** 保留此项而非删除，因为「这个退路不必要」本身就是设计想得到的答案。

- [x] 6.5 Write down what the OkHttp attempt established, whichever way it went. **中文：** 记录 OkHttp 实测的结论。 **验证：** 记录在 `docs/DEXIFY.md` 的「What was measured」中 —— 三 jar 转换（1402 类、3 dex）与完成的 HTTPS 请求，以及此前那次 cleartext 失败及其为何是网络策略而非转换问题。

## 7. Documentation 文档

- [x] 7.1 Add `docs/DEXIFY.md` covering the conversion call sequence, why `minSdkVersion` must be raised, the split rule, the resources convention, and the native-library boundary with the measurements behind it. **中文：** 编写 DEXIFY.md，覆盖调用序列、minSdkVersion 必要性、拆分规则、资源约定与原生库边界及其实测依据。 **验证：** 文中每个数字都来自任务 2–6 记录的一次实际运行；另含 `META-INF`/`module-info` 排除、manifest、已知限制与如何用 node 取 jar。

- [x] 7.2 Extend `docs/CLI_FOR_AGENTS.md` with a `dexify` section written from the caller's side. **中文：** 在面向 agent 的 CLI 指南中加入 dexify 小节（从调用者视角写）。 **验证：** 已加入能力表、三个命令、两个易错点（「要传全部依赖」「`.so` 会被拒绝」）、如何用 node 取 jar、以及 OkHttp 实测结果；`DEXIFY.md` 已加入 See-also 列表。

- [x] 7.3 Note the new app in `AGENTS.md` and add the measured conclusions to `REFERENCE.md`. **中文：** 在 AGENTS.md 记录新 app 的易错点，并在 REFERENCE.md 增加实测结论。 **验证：** AGENTS.md 记录四点（`minSdkVersion` 陷阱与缺失的 `getMethodItems`、为何拒绝原生库及背后的 namespace 实测、为何跳过 `module-info.class`、为何不复制 `META-INF/`）；REFERENCE.md 新增三条结论。

## 8. Regression 回归

- [x] 8.1 Run the full existing suite and confirm nothing regressed. **中文：** 跑全量测试确认无回归。 **验证：** `OK (190 tests)` —— 与本次改动前相同的数量，符合预期：dexify 是 JS，不在 instrumented 测试覆盖范围内。
