/**
 * `@x402/fetch` is an optional peer dependency, so only the `./fetch` entry may load it: a merchant
 * who does not install it must still be able to import every other entry.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';

const src = fileURLToPath(new URL('.', import.meta.url));

/** The shipped source files with a line of code, not a comment, that matches `pattern`. */
function filesWith(pattern: RegExp): string[] {
  return readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
    .filter((file) =>
      readFileSync(join(src, file), 'utf8')
        .split('\n')
        .some((line) => !/^\s*(\/\/|\/?\*)/.test(line) && pattern.test(line)),
    );
}

describe('the optional @x402/fetch peer', () => {
  it('is loaded only by the fetch entry', () => {
    expect(filesWith(/['"]@x402\/fetch['"]/)).toEqual([join('fetch', 'index.ts')]);
  });

  it('is not reached from another entry through that one', () => {
    expect(filesWith(/['"]\.{1,2}\/(.*\/)?fetch(\/index)?['"]/)).toEqual([]);
  });
});
