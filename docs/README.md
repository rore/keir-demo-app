# Daymark documentation

Daymark is a task-management demo of [Keir](https://github.com/rore/keir-core). Its task rules are examples of what a host can expose, not built-in Keir features.

Start at the top, and go deeper when you need more detail.

## 1. See it

- [Walkthrough](customization-walkthrough.md): from a request to a running extension, with screenshots

## 2. Use it

- [Run Daymark](../README.md#run-locally)
- [Create and change customizations](ai-authoring.md), and set up the AI provider
- [Rules in a Team project](team-rules.md)
- [Manage your local data](running.md): backups, reset and problems

## 3. Understand how it's built

For developers embedding Keir in their own application, or changing Daymark.

- [How Daymark uses Keir](read-extension-lifecycle.md): from a request to a saved result
- [Inside the app](native-task-app-design.md): sessions, data, permissions and Team projects
- [Task API reference](task-api.md)
- [Map of the source code](../src/README.md)

To learn about Keir itself, read [Inside Keir](https://github.com/rore/keir-core/blob/main/docs/inside-keir.md).

## For people working on Daymark

[Contributing](../CONTRIBUTING.md) · [Tests](../tests/README.md) · [Exact package versions](package-provenance.md) · [Design notes and history](../CONTRIBUTING.md#design-and-history)
