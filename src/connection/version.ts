/**
 * Returns why a MongoDB server version is unsupported, or null when it is supported.
 *
 * Supported: 5.0.14 and newer in 5.0, 6.0.5 and newer in 6.0, and every
 * release from 7.0 on. The 5.0 and 6.0 floors are the first patches whose
 * aggregation optimizer the masking stage can rely on; the 5.1–5.3 and
 * 6.1–6.3 rapid releases never received those fixes.
 */
export function serverVersionProblem(version: string): string | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (match) {
    const [major, minor, patch] = match.slice(1).map(Number) as [number, number, number];
    if (major >= 7) return null;
    if (major === 6 && minor === 0 && patch >= 5) return null;
    if (major === 5 && minor === 0 && patch >= 14) return null;
  }
  return `MongoDB ${version} is not supported. Supported versions are 5.0.14 or newer in 5.0, 6.0.5 or newer in 6.0, and 7.0 or newer.`;
}
