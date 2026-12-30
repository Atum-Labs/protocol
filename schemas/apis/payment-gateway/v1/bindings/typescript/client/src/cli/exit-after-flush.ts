/**
 * Exits once stdout and stderr have handed the OS everything written to them so far.
 *
 * `process.exit` alone can cut off output still queued for a pipe, which Node writes asynchronously
 * on some platforms (macOS among them), so a script reading the JSON a command printed would get a
 * truncated document. A write of nothing queues behind everything before it, so its callback runs
 * once they are out; it runs with an error instead when the stream has failed, which ends the wait
 * just the same.
 */
export async function exitAfterFlush(
  code: number,
  streams: Pick<NodeJS.WritableStream, 'write'>[] = [process.stdout, process.stderr],
  exit: (code: number) => never = process.exit,
): Promise<never> {
  await Promise.all(
    streams.map((stream) => new Promise<void>((resolve) => stream.write('', () => resolve()))),
  );
  return exit(code);
}
