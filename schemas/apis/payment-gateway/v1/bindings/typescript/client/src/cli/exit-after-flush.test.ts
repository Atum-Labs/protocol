// The commands that print JSON exit only once what they printed has left for the OS, so a script
// reading it through a pipe never gets a cut-off document.
import { exitAfterFlush } from './exit-after-flush';

/** A stream whose writes complete only when the test says so, as a pipe with a slow reader does. */
function slowStream() {
  const callbacks: ((error?: Error | null) => void)[] = [];
  return {
    callbacks,
    stream: {
      write: (_chunk: string, callback?: (error?: Error | null) => void) => {
        callbacks.push(callback!);
        return false;
      },
    } as unknown as Pick<NodeJS.WritableStream, 'write'>,
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('exitAfterFlush', () => {
  it('exits with the code once every stream has written what was queued before it', async () => {
    const out = slowStream();
    const err = slowStream();
    const exits: number[] = [];

    const exited = exitAfterFlush(3, [out.stream, err.stream], (code) => {
      exits.push(code);
      return undefined as never;
    });

    await tick();
    expect(exits).toEqual([]);
    out.callbacks[0]();
    await tick();
    expect(exits).toEqual([]);
    err.callbacks[0]();
    await exited;
    expect(exits).toEqual([3]);
  });

  it('still exits when a stream has failed', async () => {
    const out = slowStream();
    const exits: number[] = [];

    const exited = exitAfterFlush(1, [out.stream], (code) => {
      exits.push(code);
      return undefined as never;
    });
    out.callbacks[0](new Error('EPIPE'));
    await exited;

    expect(exits).toEqual([1]);
  });
});
