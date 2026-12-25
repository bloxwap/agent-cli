import { AgentCliError } from '../errors/index.js';
import { mapNetworkError } from '../errors/mappers.js';
export async function jsonRequest(
  url: string,
  body?: unknown,
  fetcher: typeof fetch = fetch,
) {
  let response: Response;
  try {
    response = await fetcher(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw mapNetworkError(error);
  }
  if (
    response.redirected ||
    (response.status >= 300 && response.status < 400)
  )
    throw new AgentCliError(
      'POLICY_REJECTED',
      'HTTP redirects are forbidden on API requests',
      { status: response.status },
    );
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new AgentCliError(
      'NETWORK_ERROR',
      'Response body could not be decoded',
      { outcome: body === undefined ? undefined : 'unknown' },
      false,
    );
  }
  if (!response.ok)
    throw {
      ...(data && typeof data === 'object' && !Array.isArray(data)
        ? data
        : { message: String(data) }),
      status: response.status,
    };
  return data;
}
export const hlEndpoint = (network: 'mainnet' | 'testnet') =>
  `https://api${network === 'testnet' ? '.hyperliquid-testnet' : '.hyperliquid'}.xyz`;
export async function hlInfo<T>(
  network: 'mainnet' | 'testnet',
  type: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  return (await jsonRequest(`${hlEndpoint(network)}/info`, {
    type,
    ...params,
  })) as T;
}
