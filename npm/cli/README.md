# DBRaft CLI

The npm launcher runs the matching DBRaft binary for Linux or macOS. It includes database backup and recovery, the coding-agent context timeline, and the read-only MCP server.

```sh
dbraft --version
dbraft context --help
dbraft context run -project PROJECT_ID -task TASK_ID -- go test ./...
dbraft mcp -h
```

- [Context timeline and MCP setup](https://github.com/lelianto/dbraft/blob/main/docs/context-quickstart.md)
- [Remote backup configuration](https://github.com/lelianto/dbraft/blob/main/docs/remote.md)
- [Agent documentation index](https://dbraft.com/llms.txt)
