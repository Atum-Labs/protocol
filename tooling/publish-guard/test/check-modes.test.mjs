// checkPublishable's two split modes, with every child process recorded. `tar` runs
// for real against real tarballs; npm, tsc, node and the package's bins are faked so
// no test touches the registry.
import { describe, it, expect, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, cpSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPublishable } from '../src/check.mjs';
import { makePackage, tempDir, writeFile, cleanupAll, stamped, inlinedRef } from './helpers.mjs';

afterAll(cleanupAll);

const BIN = fileURLToPath(new URL('../bin/publish-guard.mjs', import.meta.url));
const CONSUMER = { moduleFormat: 'cjs', typeCheckLabel: 'test', imports: { '.': ['thing'] } };
const TARBALL_FILES = ['package.json', 'LICENSE', 'README.md', 'THIRD-PARTY-NOTICES.txt', 'dist'];

/** A built package that passes checks 1-4, with its pnpm store inside the package root. */
function builtPackage(manifest = {}) {
  const pkg = makePackage({
    manifest,
    dist: { 'index.js': stamped(inlinedRef('axios', 'axios@1.13.2')) },
    notices: 'axios 1.13.2 MIT\n',
  });
  writeFile(
    pkg.root,
    'node_modules/.pnpm/axios@1.13.2/node_modules/axios/package.json',
    JSON.stringify({ name: 'axios', version: '1.13.2', license: 'MIT' }),
  );
  return pkg;
}

/** Pack `files` of `root` into `dest` the way npm lays a tarball out (`package/...`). */
function packTarball(root, dest, { files = TARBALL_FILES, manifest } = {}) {
  const staging = join(tempDir(), 'package');
  mkdirSync(staging);
  for (const f of files) cpSync(join(root, f), join(staging, f), { recursive: true });
  if (manifest) writeFile(staging, 'package.json', JSON.stringify(manifest, null, 2));
  execFileSync('tar', ['-czf', dest, '-C', join(staging, '..'), 'package']);
  return dest;
}

/**
 * Records every child process. `tar` is real; `npm pack` writes a tarball as npm
 * would; tsc, node and bins succeed unless a handler says otherwise.
 */
function recorder({ tsc = () => '', binVersion = '1.0.0' } = {}) {
  const calls = [];
  const exec = (cmd, args, cwd) => {
    const name = basename(cmd);
    calls.push({ name, args, cwd });
    if (name === 'tar') return execFileSync('tar', args, { cwd, stdio: 'pipe' });
    if (name === 'npm' && args[0] === 'pack') {
      const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
      packTarball(
        cwd,
        join(cwd, `${pkg.name.replace('@', '').replace('/', '-')}-${pkg.version}.tgz`),
      );
      return Buffer.from('');
    }
    if (name === 'tsc') return Buffer.from(tsc(cwd));
    if (cmd.includes(join('node_modules', '.bin'))) return Buffer.from(binVersion + '\n');
    return Buffer.from('');
  };
  return { exec, calls };
}

function capture() {
  const out = { log: [], error: [] };
  return {
    out,
    log: (m) => out.log.push(m),
    error: (m) => out.error.push(m),
  };
}

const commands = (calls) => calls.map((c) => [c.name, c.args[0]].join(' '));

describe('checkPublishable skipConsumer', () => {
  it('runs the build checks only: no child process, so nothing packs or installs', () => {
    const { root } = builtPackage();
    const { exec, calls } = recorder();
    const io = capture();
    const ok = checkPublishable({
      pkgRoot: root,
      consumer: CONSUMER,
      skipConsumer: true,
      exec,
      ...io,
    });
    expect(io.out.error).toEqual([]);
    expect(ok).toBe(true);
    expect(calls).toEqual([]);
    expect(io.out.log.join('\n')).toMatch(/tarball and consumer checks skipped/);
  });

  it('still runs the build checks: a sibling runtime dependency fails it', () => {
    const { root } = builtPackage({ dependencies: { '@atum-labs/sibling': 'workspace:*' } });
    const { exec } = recorder();
    const io = capture();
    const ok = checkPublishable({
      pkgRoot: root,
      consumer: CONSUMER,
      skipConsumer: true,
      exec,
      ...io,
    });
    expect(ok).toBe(false);
    expect(io.out.error.join('\n')).toMatch(/in dependencies[\s\S]*@atum-labs\/sibling/);
  });
});

describe('checkPublishable tarball', () => {
  it('installs the given tarball, never packs, and leaves the tarball in place', () => {
    const { root } = builtPackage();
    const tgz = packTarball(root, join(tempDir(), 'given.tgz'));
    const { exec, calls } = recorder();
    const io = capture();
    const ok = checkPublishable({ pkgRoot: root, consumer: CONSUMER, tarball: tgz, exec, ...io });
    expect(io.out.error).toEqual([]);
    expect(ok).toBe(true);
    expect(commands(calls)).not.toContain('npm pack');
    const install = calls.find((c) => c.name === 'npm' && c.args[0] === 'install');
    expect(install.args).toContain(tgz);
    expect(install.args).toContain('typescript@5');
    expect(existsSync(tgz)).toBe(true);
  });

  it('checks the tarball as published: its own name and version, no workspace build needed', () => {
    const { root } = builtPackage();
    const published = {
      name: '@atumlabs/fixture-relabelled',
      version: '2.0.0-rc.1',
      main: 'dist/index.js',
      license: 'Apache-2.0',
      bin: { 'fixture-cli': 'dist/index.js' },
    };
    const tgz = packTarball(root, join(tempDir(), 'relabelled.tgz'), { manifest: published });
    // A checkout without a build: only the config's documentation snippet, which imports the
    // documented name, not the relabelled one.
    const checkout = tempDir();
    writeFile(checkout, 'docs-snippet.ts', `import { thing } from '@atumlabs/fixture';\nthing;\n`);
    let consumerSource;
    let snippetSource;
    const { exec, calls } = recorder({
      tsc: (cwd) => {
        consumerSource = readFileSync(join(cwd, 'consumer.ts'), 'utf8');
        snippetSource = readFileSync(join(cwd, 'snippets-0.ts'), 'utf8');
        return '';
      },
      binVersion: '2.0.0-rc.1',
    });
    const io = capture();
    const ok = checkPublishable({
      pkgRoot: checkout,
      consumer: {
        ...CONSUMER,
        snippetFiles: ['docs-snippet.ts'],
        selfSpecifierAliases: ['@atumlabs/fixture'],
      },
      tarball: tgz,
      exec,
      ...io,
    });
    expect(io.out.error).toEqual([]);
    expect(ok).toBe(true);
    expect(consumerSource).toContain(`from '@atumlabs/fixture-relabelled'`);
    expect(snippetSource).toContain(`from '@atumlabs/fixture-relabelled'`);
    expect(calls.some((c) => c.name === 'fixture-cli')).toBe(true);
    expect(io.out.log.join('\n')).toMatch(
      /@atumlabs\/fixture-relabelled@2\.0\.0-rc\.1 is publishable/,
    );
  });

  it('fails a tarball that lacks a required file', () => {
    const { root } = builtPackage();
    const tgz = packTarball(root, join(tempDir(), 'no-license.tgz'), {
      files: TARBALL_FILES.filter((f) => f !== 'LICENSE'),
    });
    const { exec } = recorder();
    const io = capture();
    const ok = checkPublishable({ pkgRoot: root, consumer: CONSUMER, tarball: tgz, exec, ...io });
    expect(ok).toBe(false);
    expect(io.out.error.join('\n')).toMatch(/missing a required file: LICENSE/);
  });

  it('fails when the consumer type-check fails', () => {
    const { root } = builtPackage();
    const tgz = packTarball(root, join(tempDir(), 'given.tgz'));
    const { exec } = recorder({
      tsc: () => {
        throw Object.assign(new Error('tsc'), {
          stdout: Buffer.from("consumer.ts: Module has no exported member 'thing'"),
        });
      },
    });
    const io = capture();
    const ok = checkPublishable({ pkgRoot: root, consumer: CONSUMER, tarball: tgz, exec, ...io });
    expect(ok).toBe(false);
    expect(io.out.error.join('\n')).toMatch(/consumer type-check FAILED[\s\S]*no exported member/);
  });

  it('fails when the tarball cannot be read', () => {
    const { exec } = recorder();
    const io = capture();
    const ok = checkPublishable({
      pkgRoot: tempDir(),
      consumer: CONSUMER,
      tarball: join(tempDir(), 'absent.tgz'),
      exec,
      ...io,
    });
    expect(ok).toBe(false);
    expect(io.out.error.join('\n')).toMatch(/could not read package\/package\.json/);
  });
});

describe('checkPublishable mode combinations', () => {
  it('refuses tarball together with skipConsumer and runs nothing', () => {
    const { root } = builtPackage();
    const { exec, calls } = recorder();
    const io = capture();
    const ok = checkPublishable({
      pkgRoot: root,
      consumer: CONSUMER,
      skipConsumer: true,
      tarball: join(root, 'x.tgz'),
      exec,
      ...io,
    });
    expect(ok).toBe(false);
    expect(calls).toEqual([]);
    expect(io.out.error.join('\n')).toMatch(/cannot be combined/);
  });

  it.each([[''], [null], [123]])(
    'refuses a tarball that is not a path (%j) and runs nothing',
    (tarball) => {
      const { root } = builtPackage();
      const { exec, calls } = recorder();
      const io = capture();
      const ok = checkPublishable({ pkgRoot: root, consumer: CONSUMER, tarball, exec, ...io });
      expect(ok).toBe(false);
      expect(calls).toEqual([]);
      expect(io.out.error.join('\n')).toMatch(/tarball must be the path to a packed \.tgz/);
    },
  );

  it.each([['false'], [1]])(
    'refuses a skipConsumer that is not a boolean (%j) and runs nothing',
    (skipConsumer) => {
      const { root } = builtPackage();
      const { exec, calls } = recorder();
      const io = capture();
      const ok = checkPublishable({ pkgRoot: root, consumer: CONSUMER, skipConsumer, exec, ...io });
      expect(ok).toBe(false);
      expect(calls).toEqual([]);
      expect(io.out.error.join('\n')).toMatch(/skipConsumer must be true or false/);
    },
  );

  it('default mode packs, installs the packed tarball with typescript@5, and removes it', () => {
    const { root } = builtPackage();
    const { exec, calls } = recorder();
    const io = capture();
    const ok = checkPublishable({ pkgRoot: root, consumer: CONSUMER, exec, ...io });
    expect(io.out.error).toEqual([]);
    expect(ok).toBe(true);
    const tgz = join(root, 'atum-labs-fixture-1.0.0.tgz');
    expect(commands(calls).slice(0, 2)).toEqual(['npm pack', 'tar -tzf']);
    const install = calls.find((c) => c.name === 'npm' && c.args[0] === 'install');
    expect(install.args).toEqual(expect.arrayContaining([tgz, 'typescript@5']));
    expect(calls.some((c) => c.name === 'tsc')).toBe(true);
    expect(calls.some((c) => c.name === 'node')).toBe(true);
    expect(existsSync(tgz)).toBe(false);
  });
});

describe('publish-guard check (CLI)', () => {
  const withConfig = () => {
    const { root } = builtPackage();
    writeFile(
      root,
      'publish-guard.config.mjs',
      `export default ${JSON.stringify({ displayName: 'x', externalDepsNote: 'x', consumer: CONSUMER })};\n`,
    );
    return root;
  };

  it('refuses --tarball together with --skip-consumer', () => {
    const r = spawnSync(
      process.execPath,
      [BIN, 'check', '--cwd', withConfig(), '--tarball', 'x.tgz', '--skip-consumer'],
      { encoding: 'utf8' },
    );
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/cannot be combined/);
  });

  it('passes --tarball through: reads the given tarball instead of packing the checkout', () => {
    const root = withConfig();
    const r = spawnSync(
      process.execPath,
      [BIN, 'check', '--cwd', root, '--tarball', join(tempDir(), 'absent.tgz')],
      { encoding: 'utf8' },
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/could not read package\/package\.json from .*absent\.tgz/);
  });

  it('passes --skip-consumer through: the build checks only, nothing packed or installed', () => {
    const root = withConfig();
    const r = spawnSync(process.execPath, [BIN, 'check', '--cwd', root, '--skip-consumer'], {
      encoding: 'utf8',
    });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/tarball and consumer checks skipped/);
    expect(r.stdout).not.toMatch(/manifest:|consumer type-check/);
  });

  it('refuses extra positional arguments, so a stray value never drops a flag', () => {
    const r = spawnSync(
      process.execPath,
      [BIN, 'check', '--cwd', withConfig(), '--', '--tarball', 'x.tgz'],
      { encoding: 'utf8' },
    );
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/check takes no positional arguments/);
  });

  it.each([
    [['--tarball', ''], /--tarball needs the path/],
    [['--tarball', '', '--skip-consumer'], /cannot be combined/],
  ])('refuses an empty --tarball as a usage error: %j', (flags, message) => {
    const r = spawnSync(process.execPath, [BIN, 'check', '--cwd', withConfig(), ...flags], {
      encoding: 'utf8',
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(message);
    expect(r.stdout).toBe('');
  });
});
