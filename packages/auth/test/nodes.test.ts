import { describe, expect, it, vi } from 'vitest';
import { onAnyNode } from '../src/nodes.ts';

describe('onAnyNode', () => {
  const lag = { message: "grpc error: code: 'Client specified an invalid argument', message: \"contract not found error: contract not found when querying from value with contract info\"" };
  it('asks again only when a node does not serve the contract yet, at most `tries` times', async () => {
    const read = vi.fn().mockRejectedValueOnce(lag).mockRejectedValueOnce(lag).mockResolvedValue('ok');
    expect(await onAnyNode(read)).toBe('ok');
    expect(read).toHaveBeenCalledTimes(3);
    const other = vi.fn().mockRejectedValue(new Error('timeout'));
    await expect(onAnyNode(other)).rejects.toThrow('timeout');
    expect(other).toHaveBeenCalledTimes(1);
    const always = vi.fn().mockRejectedValue(lag);
    await expect(onAnyNode(always, 3)).rejects.toBe(lag);
    expect(always).toHaveBeenCalledTimes(3);
  });
});
