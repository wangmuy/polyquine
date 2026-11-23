# Spec Delta

## Purpose

Turning Java bytecode into dex **on the device**, so an agent can add a library to one of this app's
apps without a desktop build step, and knowing which libraries can be added this way and which cannot.

## ADDED Requirements

### Requirement: Java bytecode is converted to dex on device

The system SHALL convert the `.class` entries of one or more jar files into dex without a desktop tool,
and SHALL produce a dex that the platform can load. Conversion SHALL NOT require resolving the library's
dependencies, because a dex records references by name rather than by resolved class.

#### Scenario: A jar converts and its classes load

- **WHEN** a caller converts a jar containing compiled Java classes
- **THEN** the system writes a dex file whose content is loadable by a `DexClassLoader`
- **AND** a class from that jar resolves through the resulting loader

#### Scenario: A reference to a class outside the jar does not fail conversion

- **WHEN** a jar contains classes that reference types not present in any input jar
- **THEN** conversion succeeds and reports no failure for those classes
- **AND** the resulting dex is still produced

### Requirement: Output is a single dex unless the platform limit requires a split

The system SHALL write one dex file when the converted classes fit within the platform's method-reference
limit, and SHALL split across additional dex files only when they do not. Each extra file SHALL be named so
that a caller can pass the complete set to the loader in a defined order.

#### Scenario: A library that fits produces one file

- **WHEN** the converted classes stay within the method-reference limit
- **THEN** exactly one dex file is written for that conversion

#### Scenario: A library that exceeds the limit is split, not truncated

- **WHEN** the converted classes exceed the method-reference limit
- **THEN** the system writes additional dex files rather than failing or dropping classes
- **AND** it reports that a split happened and how many files were produced

### Requirement: Non-class jar entries are preserved as resources

The system SHALL copy the jar's non-class entries into the resources directory that the loader exposes,
because a conversion that emits only classes loses files a library may read at runtime.

#### Scenario: A jar with bundled resources keeps them

- **WHEN** a jar contains files other than classes, such as property files or nested archives
- **THEN** those files are written under the resources directory
- **AND** the conversion reports how many were copied

### Requirement: Native libraries are reported rather than dropped

The system SHALL detect native library files inside the input jars and SHALL report them as something this
conversion cannot handle. It MUST NOT silently omit them, because the resulting failure would appear only
at runtime, as an unresolved native symbol with no link back to the conversion.

#### Scenario: A jar with a native library is refused with a reason

- **WHEN** an input jar contains a native library file
- **THEN** the conversion reports that the library cannot be added this way
- **AND** it names the entries it found
- **AND** it does not claim the conversion succeeded for that jar

#### Scenario: A jar without native libraries proceeds normally

- **WHEN** none of the input jars contain native library files
- **THEN** conversion proceeds and no native-library warning is emitted

### Requirement: A conversion records what produced it

The system SHALL record, beside the output, which inputs produced it and their content fingerprints, so a
later conversion of a different version cannot be confused with the earlier one.

#### Scenario: Re-converting different inputs is distinguishable

- **WHEN** a conversion is repeated with jars whose contents differ from the previous run
- **THEN** the recorded inputs differ from the previous record
- **AND** a caller can tell that the dex on disk was produced from the newer inputs

### Requirement: The capability's boundary for native libraries is explicit

The system SHALL state, where a caller will see it, that a native library depending on a platform library
cannot be added by conversion and requires rebuilding the APK instead.

#### Scenario: The boundary is discoverable from the tool

- **WHEN** a caller asks the tool for help, or encounters a refused native library
- **THEN** the reply explains that a platform-dependent native library needs an APK rebuild
- **AND** it does not suggest a conversion option that cannot work
