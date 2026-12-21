---
name: data
description: Manage agent shared SQLite databases safely using list_tables, query_data, execute_data, and delete_table within strict sandbox authorizer rules.
triggers:
  - "query data"
  - "create table"
  - "agent database"
  - "store structured records"
steps:
  - "Inspect existing tables with list_tables before creating new schemas."
  - "Execute parameterized SQL via execute_data or query_data within the 256 MiB and 8-DB caps."
  - "Never attempt ATTACH, load_extension, or unauthorized PRAGMAs."
  - "Summarize returned rows with exact column values."
---

# Managed Data Skill

Provides structured persistence for agents via `src/tools/agent-db-sandbox.js`.
All DDL/DML runs under SQLite `setAuthorizer` restrictions and table-creator ownership enforcement.
