/**
 * Normalize the externally-routable OpenDesign base URL configuration.
 *
 * `OD_PUBLIC_BASE_URL` is used for both OAuth callbacks and browser-facing
 * links returned by the MCP tools. Invalid values are ignored so local dev
 * keeps falling back to the request origin / loopback port.
 */
export function configuredPublicBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const value = env.OD_PUBLIC_BASE_URL?.trim();
  if (!value || !/^https?:\/\//i.test(value)) return null;
  return value.replace(/\/+$/u, '');
}

/**
 * Resolve the daemon's public base URL for an inbound request: configured
 * public URL first, then the request's own origin, then the local port.
 */
export function requestPublicBaseUrl(
  req: { protocol?: string; get?: (name: string) => string | undefined },
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = configuredPublicBaseUrl(env);
  if (configured) return configured;
  const proto = req.protocol || 'http';
  const host = typeof req.get === 'function' ? req.get('host') : undefined;
  if (!host) return `http://localhost:${env.OD_PORT ?? '7456'}`;
  return `${proto}://${host}`;
}
