# Statement service

Review only. This package runs in Bun. The exported manual and nightly handlers are the only entry points. Run the package tests with `bun test`. There is no UI or external service. The in-memory directory and outbox implement the service contracts.

A run processes one UTC day. Workspace IDs are unique slugs. The directory contains all workspaces. Usage counts are nonnegative integers. Metering writes a row only when someone uses the service.
