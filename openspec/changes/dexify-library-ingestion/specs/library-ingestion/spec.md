# Spec Delta

## Purpose

**English.** Turning Java bytecode into dex **on the device**, so an agent can add a library to one of
this app's apps without a desktop build step, and knowing which libraries can be added this way and which
cannot.

**中文。** 在**设备上**把 Java 字节码转成 dex，让 agent 不必回桌面就能给本项目的某个 app 加库；并说明
哪些库能这样加、哪些不能。

## ADDED Requirements

### Requirement: Java bytecode is converted to dex on device

**English.** The system SHALL convert the `.class` entries of one or more jar files into dex without a
desktop tool, and SHALL produce a dex that the platform can load. Conversion SHALL NOT require resolving
the library's dependencies, because a dex records references by name rather than by resolved class.

**中文。** 系统 SHALL 在无桌面工具的情况下把一个或多个 jar 里的 `.class` 条目转成 dex，且产物 SHALL 能被
平台加载。转换 SHALL NOT 要求解析该库的依赖 —— dex 记录的是按名字的引用，不是已解析的类。

#### Scenario: A jar converts and its classes load

- **WHEN** a caller converts a jar containing compiled Java classes
- **THEN** the system writes a dex file whose content is loadable by a `DexClassLoader`
- **AND** a class from that jar resolves through the resulting loader

**中文场景：jar 转换后其类可加载**

- **WHEN** 调用方转换一个含已编译 Java 类的 jar
- **THEN** 系统写出一个内容可被 `DexClassLoader` 加载的 dex 文件
- **AND** 该 jar 中的某个类能通过产生的加载器解析到

#### Scenario: A reference to a class outside the jar does not fail conversion

- **WHEN** a jar contains classes that reference types not present in any input jar
- **THEN** conversion succeeds and reports no failure for those classes
- **AND** the resulting dex is still produced

**中文场景：引用 jar 之外的类不会导致转换失败**

- **WHEN** jar 中的类引用了任何输入 jar 里都不存在的类型
- **THEN** 转换成功，且不把这些类报为失败
- **AND** 仍然产出 dex

### Requirement: Output is a single dex unless the platform limit requires a split

**English.** The system SHALL write one dex file when the converted classes fit within the platform's
method-reference limit, and SHALL split across additional dex files only when they do not. Each extra file
SHALL be named so that a caller can pass the complete set to the loader in a defined order.

**中文。** 当转换出的类在平台方法引用上限之内时，系统 SHALL 只写一个 dex 文件；只有超出时 SHALL 拆成额外
的 dex 文件。每个额外文件的命名 SHALL 让调用方能按确定的顺序把整套交给加载器。

#### Scenario: A library that fits produces one file

- **WHEN** the converted classes stay within the method-reference limit
- **THEN** exactly one dex file is written for that conversion

**中文场景：放得下的库只产出一个文件**

- **WHEN** 转换出的类未超过方法引用上限
- **THEN** 该次转换恰好写出一个 dex 文件

#### Scenario: A library that exceeds the limit is split, not truncated

- **WHEN** the converted classes exceed the method-reference limit
- **THEN** the system writes additional dex files rather than failing or dropping classes
- **AND** it reports that a split happened and how many files were produced

**中文场景：超出上限的库被拆分，而不是被截断**

- **WHEN** 转换出的类超过方法引用上限
- **THEN** 系统写出额外的 dex 文件，而不是失败或丢弃类
- **AND** 它报告发生了拆分以及产出了几个文件

### Requirement: Non-class jar entries are preserved as resources

**English.** The system SHALL copy the jar's non-class entries into the resources directory that the
loader exposes, because a conversion that emits only classes loses files a library may read at runtime.

**中文。** 系统 SHALL 把 jar 的非 class 条目复制到加载器暴露的资源目录，因为只产出类的转换会丢掉库在
运行时可能读取的文件。

#### Scenario: A jar with bundled resources keeps them

- **WHEN** a jar contains files other than classes, such as property files or nested archives
- **THEN** those files are written under the resources directory
- **AND** the conversion reports how many were copied

**中文场景：带打包资源的 jar 会保留它们**

- **WHEN** jar 中含有类之外的文件，例如属性文件或嵌套归档
- **THEN** 这些文件被写到资源目录下
- **AND** 转换报告复制了多少个

### Requirement: Native libraries are reported rather than dropped

**English.** The system SHALL detect native library files inside the input jars and SHALL report them as
something this conversion cannot handle. It MUST NOT silently omit them, because the resulting failure
would appear only at runtime, as an unresolved native symbol with no link back to the conversion.

**中文。** 系统 SHALL 检测输入 jar 里的原生库文件，并 SHALL 把它们报告为本次转换无法处理的内容。系统
MUST NOT 静默忽略它们，因为由此产生的失败只会在运行时出现，表现为无法解析的原生符号，且与转换过程
没有可追溯的联系。

#### Scenario: A jar with a native library is refused with a reason

- **WHEN** an input jar contains a native library file
- **THEN** the conversion reports that the library cannot be added this way
- **AND** it names the entries it found
- **AND** it does not claim the conversion succeeded for that jar

**中文场景：带原生库的 jar 被拒绝并给出原因**

- **WHEN** 某个输入 jar 含有原生库文件
- **THEN** 转换报告该库无法用这种方式加入
- **AND** 它点名所发现的条目
- **AND** 它不声称该 jar 的转换成功

#### Scenario: A jar without native libraries proceeds normally

- **WHEN** none of the input jars contain native library files
- **THEN** conversion proceeds and no native-library warning is emitted

**中文场景：不带原生库的 jar 正常进行**

- **WHEN** 所有输入 jar 都不含原生库文件
- **THEN** 转换继续进行，且不发出原生库警告

### Requirement: A conversion records what produced it

**English.** The system SHALL record, beside the output, which inputs produced it and their content
fingerprints, so a later conversion of a different version cannot be confused with the earlier one.

**中文。** 系统 SHALL 在产物旁边记录是哪些输入产生了它、以及它们的内容指纹，使之后对不同版本的转换
不会与先前那次混淆。

#### Scenario: Re-converting different inputs is distinguishable

- **WHEN** a conversion is repeated with jars whose contents differ from the previous run
- **THEN** the recorded inputs differ from the previous record
- **AND** a caller can tell that the dex on disk was produced from the newer inputs

**中文场景：转换不同输入后可以区分**

- **WHEN** 用内容与上一次不同的 jar 重复一次转换
- **THEN** 记录的输入与上一条记录不同
- **AND** 调用方能判断磁盘上的 dex 是由较新的输入产生的

### Requirement: The capability's boundary for native libraries is explicit

**English.** The system SHALL state, where a caller will see it, that a native library depending on a
platform library cannot be added by conversion and requires rebuilding the APK instead.

**中文。** 系统 SHALL 在调用方看得见的地方说明：依赖平台库的原生库无法通过转换加入，需要改为重打包 APK。

#### Scenario: The boundary is discoverable from the tool

- **WHEN** a caller asks the tool for help, or encounters a refused native library
- **THEN** the reply explains that a platform-dependent native library needs an APK rebuild
- **AND** it does not suggest a conversion option that cannot work

**中文场景：这条边界可以从工具本身发现**

- **WHEN** 调用方查看工具帮助，或遇到被拒绝的原生库
- **THEN** 回复说明带平台依赖的原生库需要重打包 APK
- **AND** 它不提供无法奏效的转换选项
