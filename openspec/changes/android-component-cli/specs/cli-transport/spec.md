# Spec Delta

## MODIFIED Requirements

### Requirement: Every sandbox CLI can reach its capability without privilege

A CLI whose purpose is to be called from inside the sandbox SHALL have a route that works without Shizuku, or
SHALL state in its own help that it cannot.

A CLI SHALL NOT claim a fallback it does not implement.

Where a CLI's **capability** varies by route — some operations reachable unprivileged and others not — the CLI
SHALL report which route answered each operation, and SHALL NOT present a privilege-gated operation as though it
were available unprivileged.

设计给沙箱内调用的 CLI MUST 有不需要 Shizuku 的通道，或在自身帮助里写明做不到。CLI MUST NOT 声称自己实现了
没有实现的回退。当 CLI 的**能力**随通道变化时 —— 部分操作无特权可达、部分不可达 —— CLI MUST 报告每个操作由哪条
通道回答，且 MUST NOT 把需要特权的操作呈现为无特权可用。

#### Scenario: A capability previously reachable only over the provider

- **WHEN** `apkmodifier` or `dexify` is invoked on a device with no `rish`
- **THEN** it answers over its socket
- **AND** `apkmodifier --help` does not describe a socket it lacks

#### Scenario: A CLI that genuinely cannot work without privilege

- **WHEN** a CLI's underlying operation requires a permission the app cannot hold
- **THEN** it reports that plainly, naming the privilege
- **AND** it does not present the requirement as a transport problem

#### Scenario: A capability that differs by route

- **WHEN** a CLI exposes operations of which some need privilege and some do not
- **THEN** each reply names the route that answered it
- **AND** an operation answered with privilege is distinguishable from the same operation answered without
