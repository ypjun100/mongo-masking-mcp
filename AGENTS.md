# Repository Instructions

## Project Scope

This is a read-only MongoDB MCP server that masks configured fields before returning data to agents.

## Runtime and Commands

Use Node.js 24, as specified in `.nvmrc`.

- `npm install` installs dependencies.
- `npm run build` builds the server.
- `npm run typecheck` checks TypeScript types.
- `npm test` runs unit tests in `test/*.test.ts`.
- `npm run test:live` runs the Docker tests in `test/live/*.live.test.ts`. Set `MONGO_IMAGE` to select an image. The default is `mongo:7.0.34-jammy`.

## Source Layout

- `src/mcp/main.ts` is the entry point and checks the Node.js version first.
- `src/mcp/run.ts` connects the MCP server.
- Organize other modules by feature under `src/`.

## Server Rules

- Reserve stdout for MCP messages and write diagnostics only to stderr.
- Pin dependency versions exactly. Use ESM and TypeScript with `NodeNext` and `strict`.
- Return tool failures as `isError` results with safe messages. Never pass through raw MongoDB driver error messages.
- Keep connection addresses and secrets out of MCP responses.
- Keep original values from masked fields out of results, errors, and metadata.
- Keep the internal aggregation pipelines used for masking out of tool descriptions, results, and errors.

## Working Conventions

- Write code, commit messages, and pull requests in English.
- Describe only the change in commit messages. Omit tool credits and `Co-Authored-By` trailers.
- Write tests first when changing behavior.
- Keep `docs/specs/` local. Git ignores this directory.
