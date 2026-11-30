// A Platform node that does not serve a system contract yet (it lags behind the network's protocol version: right after protocol 15
// activated on testnet about one node in five still answered decision proposal queries this way, and mainnet will do the same while
// its nodes catch up) refuses a query on that contract with "contract not found", and the SDK does not ask another node.

/** The refusal of a node that does not serve the contract yet. */
export const LAGGING_NODE = /contract not found/i;

const message = (e: unknown): string => (e && typeof e === 'object' && 'message' in e ? String((e as { message: unknown }).message) : String(e));

/** `read`, asked again on that refusal only (each request goes to another node), at most `tries` times; any other error at once. */
export async function onAnyNode<T>(read: () => Promise<T>, tries = 5): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await read();
    } catch (e) {
      if (i >= tries || !LAGGING_NODE.test(message(e))) throw e;
    }
  }
}
