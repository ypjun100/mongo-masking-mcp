const REQUIRED_MAJOR = 24;

/**
 * Returns why this Node version cannot run the server, or null when it can.
 *
 * MCP clients often launch `node` from their own PATH, which can be an older
 * install than the one the server was built for; failing here gives a clear
 * message instead of a confusing crash deep inside a dependency.
 */
export function nodeVersionProblem(version: string): string | null {
  const major = Number.parseInt(version.split(".")[0] ?? "", 10);
  if (Number.isInteger(major) && major >= REQUIRED_MAJOR) return null;
  return (
    `mongo-masking-mcp requires Node ${REQUIRED_MAJOR} or newer, but it was started with Node ${version}. ` +
    `Register the server with the absolute path of a Node ${REQUIRED_MAJOR} executable.`
  );
}
