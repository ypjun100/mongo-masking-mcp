# Mongo Masking MCP

Mongo Masking MCP is a read-only MongoDB MCP server that masks configured fields before returning data to agents. Select connections by name and connect directly, through a SOCKS5 proxy, or through an SSH jump server. Masking preserves a few characters at each end of a value, for example `12345678` becomes `12****78`.

## Requirements

- Node.js 24
- OpenSSH 7.3 or later for SSH jump servers

## Installation

```sh
git clone https://github.com/ypjun100/mongo-masking-mcp.git
cd mongo-masking-mcp
npm install
npm run build
```

## Registration

Add the server to your MCP client configuration. Use the absolute path to your Node.js 24 executable. The server exits if started with an older version.

```json
{
  "mcpServers": {
    "mongo-masking": {
      "command": "/absolute/path/to/node24/bin/node",
      "args": ["/absolute/path/to/mongo-masking-mcp/dist/mcp/main.js", "--config", "/absolute/path/to/config.yaml"],
      "env": {
        "PROD_MONGO_URI": "mongodb://user:password@prod.internal:27017",
        "SOCKS_PASSWORD": "replace-me"
      }
    }
  }
}
```

Save the server configuration as `config.yaml` at the path used above.

```yaml
connections:
  - name: prod
    uri: ${PROD_MONGO_URI}
    databases:
      app:
        collections:
          users: [email, phone, contact.address]
        views:
          user_summary: [email] # Only registered views are readable. [] approves a view without masking.
      analytics: # Readable without masking rules.
    proxy:
      ssh: { host: prod-bastion } # A Host from ~/.ssh/config.
  - name: staging
    uri: mongodb://staging.internal:27017
    databases:
      app:
    proxy:
      socks5: { host: 127.0.0.1, port: 1080, username: me, password: "${SOCKS_PASSWORD}" }
limits: # Optional. Defaults shown.
  defaultLimit: 20
  maxLimit: 100
  maxResponseBytes: 102400
  maxTimeMS: 30000
ssh: # Optional.
  sshPath: /usr/bin/ssh
  configFile: ~/.ssh/config
  knownHostsFile: ~/.ssh/known_hosts
```

- `${NAME}` reads a value from the environment.
- Restart the server to apply configuration changes.
- Connection names must be unique.

## SSH Setup

- The server uses OpenSSH on the machine that runs it and reads your `~/.ssh/config` and `~/.ssh/known_hosts` by default. It uses the same connection settings as `ssh` in your terminal.
- Add the jump servers' host keys to `known_hosts` in advance. The server never adds keys to this file.
- Load passphrase-protected keys into ssh-agent or the macOS Keychain before connecting.

## Cautions

- Fields without masking rules are returned as stored.
- Agents with shell or file access can read database credentials. Use a read-only database account.
- Include every sensitive field in the output of a registered view in that view's masking rules.
