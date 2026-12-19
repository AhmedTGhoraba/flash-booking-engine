import { Logger } from '@nestjs/common';
import { PollingLoop } from '../../src/workers/polling-loop';

const silent = { error: jest.fn() } as unknown as Logger;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('PollingLoop', () => {
  it('drains immediately while tick reports more work, then waits', async () => {
    let calls = 0;
    const loop = new PollingLoop('t', 10_000, async () => ++calls < 5, silent);
    loop.start();
    await sleep(50);
    await loop.stop();
    expect(calls).toBe(5);
  });

  it('keeps running after a tick throws', async () => {
    let calls = 0;
    const loop = new PollingLoop(
      't',
      5,
      async () => {
        calls++;
        if (calls === 1) throw new Error('boom');
        return false;
      },
      silent,
    );
    loop.start();
    await sleep(60);
    await loop.stop();
    expect(calls).toBeGreaterThan(1);
    expect(silent.error).toHaveBeenCalled();
  });

  it('never runs ticks concurrently', async () => {
    let active = 0;
    let maxActive = 0;
    const loop = new PollingLoop(
      't',
      0,
      async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await sleep(5);
        active--;
        return false;
      },
      silent,
    );
    loop.start();
    await sleep(60);
    await loop.stop();
    expect(maxActive).toBe(1);
  });
});
