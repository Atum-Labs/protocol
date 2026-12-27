// The publish workflows' job layout: what each job may hold and run. The rights and
// steps pinned here are what keeps the job that can publish free of installs, so a
// change to any of them has to change this test too. The job that builds what ships
// (pack) and the jobs that hold a write right (publish, tag) are pinned in full.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const PACKAGES = ['payment-gateway-client', 'mppx-atum-escrow', 'x402-atum-escrow'];

const load = (name) =>
  parse(readFileSync(`${REPO}.github/workflows/publish-${name}.yml`, 'utf8'), { merge: false });

const action = (step) => step.uses?.split('@')[0];
const needsOf = (job) => [].concat(job.needs ?? []);
const linesOf = (step) =>
  (step.run ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
const stepNamed = (job, name) => {
  const found = job.steps.filter((s) => s.name === name);
  expect(found, `exactly one step named "${name}"`).toHaveLength(1);
  return found[0];
};

// The publish job's shell, line for line (comments and indentation aside). Every
// line decides what reaches npm or the tag job, so none of it is matched loosely.
const SHA_CHECK = [
  String.raw`if ! [[ "$SHA256" =~ ^[0-9a-f]{64}$ && "$FILENAME" =~ ^[A-Za-z0-9._-]+\.tgz$ ]]; then`,
  'echo "::error::The pack job recorded no tarball name or sha256."',
  'exit 1',
  'fi',
  'cd "$RUNNER_TEMP/tarball"',
  'echo "$SHA256  $FILENAME" | sha256sum -c -',
];
const NPM_VERSION_CHECK = [
  'v=$(npm -v)',
  'echo "npm $v"',
  String.raw`if ! printf '%s\n' 11.5.1 "$v" | sort -V -C; then`,
  'echo "::error::npm $v cannot publish with OIDC; it needs npm 11.5.1 or later."',
  'exit 1',
  'fi',
];
const PUBLISH_SCRIPT = [
  'tgz="$RUNNER_TEMP/tarball/$FILENAME"',
  'if [ "$DRY_RUN" != "false" ]; then',
  'echo "Dry run: nothing is published."',
  'npm publish "$tgz" --dry-run --access "$ACCESS" --ignore-scripts --tag "$DIST_TAG"',
  'elif [ "$ACCESS" = "public" ]; then',
  'npm publish "$tgz" --access public --provenance --ignore-scripts --tag "$DIST_TAG"',
  'echo "published=true" >> "$GITHUB_OUTPUT"',
  'else',
  'npm publish "$tgz" --access restricted --ignore-scripts --tag "$DIST_TAG"',
  'echo "published=true" >> "$GITHUB_OUTPUT"',
  'fi',
];
const PIN = /@[0-9a-f]{40}$/;
const PACK_OUTPUTS = {
  FILENAME: '${{ needs.pack.outputs.filename }}',
  SHA256: '${{ needs.pack.outputs.sha256 }}',
};
const DOWNLOAD_STEP = {
  name: 'Download the tarball',
  uses: 'actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333',
  with: {
    'artifact-ids': '${{ needs.pack.outputs.artifact-id }}',
    path: '${{ runner.temp }}/tarball',
  },
};
const OFFLINE = {
  npm_config_offline: 'true',
  npm_config_cache: '${{ runner.temp }}/npm-offline-cache',
};

/** Replaces `from` with `to` in every string of a parsed workflow value. */
const replaceIn = (value, from, to) =>
  typeof value === 'string'
    ? value.replaceAll(from, to)
    : Array.isArray(value)
      ? value.map((v) => replaceIn(v, from, to))
      : value && typeof value === 'object'
        ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replaceIn(v, from, to)]))
        : value;

/** A job with each step's shell as its lines (comments and indentation aside). */
const asPinned = (job, { dir, name } = {}) => {
  let pinned = {
    ...job,
    steps: job.steps.map((s) => (s.run === undefined ? s : { ...s, run: linesOf(s) })),
  };
  if (dir) pinned = replaceIn(pinned, dir, '<dir>');
  if (name) pinned = replaceIn(pinned, name, '<package>');
  return pinned;
};

// The job that builds what ships and the two jobs that hold a write right, in full:
// every key, action version, input, environment variable and shell line. Any change
// to one of them changes this test.
const PACK_JOB = {
  name: 'Build and pack',
  'runs-on': 'ubuntu-latest',
  'timeout-minutes': 20,
  permissions: { contents: 'read' },
  outputs: {
    filename: '${{ steps.pack.outputs.filename }}',
    sha256: '${{ steps.pack.outputs.sha256 }}',
    'artifact-id': '${{ steps.upload.outputs.artifact-id }}',
  },
  defaults: { run: { 'working-directory': '<dir>' } },
  steps: [
    {
      uses: 'actions/checkout@34e114876b0b11c390a56381ad16ebd13914f8d5',
      with: { 'persist-credentials': false },
    },
    {
      name: 'Validate inputs',
      run: [
        'if ! [[ "$PACKAGE_NAME" =~ ^[a-z0-9][a-z0-9._-]*$ ]]; then',
        `echo "Invalid package_name '$PACKAGE_NAME'. Use lowercase letters, digits, dot, underscore, or dash, starting with a letter or digit."`,
        'exit 1',
        'fi',
        'if [ "$PACKAGE_NAME" = "<package>" ] && [ "$ACCESS" != "public" ]; then',
        'echo "access must be public for ${SCOPE}/$PACKAGE_NAME. Use a distinct package_name for a restricted package."',
        'exit 1',
        'fi',
        'echo "inputs ok: ${SCOPE}/${PACKAGE_NAME} ($ACCESS)"',
      ],
    },
    { uses: 'pnpm/action-setup@b906affcce14559ad1aafd4ab0e942779e9f58b1' },
    {
      name: 'Set up Node',
      uses: 'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020',
      with: { 'node-version': '24.24.0' },
    },
    {
      name: 'Check the branch, dist-tag and release notes',
      'working-directory': '.',
      run: [
        'node tooling/publish-guard/bin/publish-guard.mjs changelog release-check --ref "$GITHUB_REF" --dist-tag "$DIST_TAG" --package-name "$PACKAGE_NAME" --cwd <dir>',
      ],
    },
    {
      name: 'Install workspace',
      'working-directory': '.',
      run: ['pnpm install --frozen-lockfile --ignore-scripts'],
    },
    {
      name: 'Build (bundles the workspace siblings into dist)',
      'working-directory': '.',
      run: ['pnpm --filter "@atum-labs/<package>..." run build'],
    },
    {
      name: 'Verify it bundles without workspace siblings',
      'working-directory': '.',
      env: OFFLINE,
      run: ['node <dir>/scripts/check-publishable.mjs --skip-consumer'],
    },
    {
      name: 'Set the package name for this publish',
      run: ['npm pkg set name="${SCOPE}/${PACKAGE_NAME}"'],
    },
    {
      name: 'Pack the tarball',
      id: 'pack',
      env: OFFLINE,
      run: [
        'dest="$RUNNER_TEMP/tarball"',
        'mkdir -p "$dest"',
        'before=$(find dist -type f -exec sha256sum {} + | LC_ALL=C sort -k2 | sha256sum)',
        'npm pack --ignore-scripts --pack-destination "$dest"',
        'shopt -s nullglob',
        'tgzs=("$dest"/*.tgz)',
        'if [ "${#tgzs[@]}" -ne 1 ]; then',
        'echo "::error::Expected exactly one tarball in $dest, found ${#tgzs[@]}."',
        'exit 1',
        'fi',
        'unpacked="$RUNNER_TEMP/unpacked"',
        'mkdir -p "$unpacked"',
        'tar -xzf "${tgzs[0]}" -C "$unpacked"',
        'after=$(cd "$unpacked/package" && find dist -type f -exec sha256sum {} + | LC_ALL=C sort -k2 | sha256sum)',
        'if [ "$after" != "$before" ]; then',
        'echo "::error::The tarball\'s dist is not the build the checks ran on."',
        'exit 1',
        'fi',
        'filename=$(basename "${tgzs[0]}")',
        'sha256=$(sha256sum "${tgzs[0]}" | cut -d\' \' -f1)',
        'echo "$sha256  $filename"',
        'echo "filename=$filename" >> "$GITHUB_OUTPUT"',
        'echo "sha256=$sha256" >> "$GITHUB_OUTPUT"',
      ],
    },
    {
      name: 'Upload the tarball',
      id: 'upload',
      uses: 'actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02',
      with: {
        name: 'tarball',
        path: '${{ runner.temp }}/tarball/${{ steps.pack.outputs.filename }}',
        'retention-days': 30,
        'if-no-files-found': 'error',
        overwrite: true,
      },
    },
  ],
};
const PUBLISH_JOB = {
  name: 'Publish',
  needs: ['pack', 'verify'],
  'runs-on': 'ubuntu-latest',
  'timeout-minutes': 10,
  permissions: { contents: 'read', 'id-token': 'write' },
  outputs: { published: '${{ steps.publish.outputs.published }}' },
  steps: [
    {
      name: 'Set up Node',
      uses: 'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020',
      with: { 'node-version': '24.24.0' },
    },
    DOWNLOAD_STEP,
    { name: 'Check it is the tarball pack built', env: PACK_OUTPUTS, run: SHA_CHECK },
    { name: 'Check the npm version', run: NPM_VERSION_CHECK },
    {
      name: 'Publish to npm (Trusted Publishing)',
      id: 'publish',
      env: { FILENAME: PACK_OUTPUTS.FILENAME },
      run: PUBLISH_SCRIPT,
    },
  ],
};
const TAG_JOB = {
  name: 'Tag the release',
  needs: 'publish',
  if: "needs.publish.outputs.published == 'true'",
  'runs-on': 'ubuntu-latest',
  'timeout-minutes': 10,
  permissions: { contents: 'write' },
  steps: [
    {
      uses: 'actions/checkout@34e114876b0b11c390a56381ad16ebd13914f8d5',
      with: { ref: '${{ github.sha }}' },
    },
    {
      name: 'Tag the published commit',
      id: 'tag',
      run: [
        'node tooling/publish-guard/bin/publish-guard.mjs tag-release --package-name "$PACKAGE_NAME" --sha "$GITHUB_SHA" --cwd <dir>',
      ],
    },
    {
      name: 'Warn if published but not tagged',
      if: "${{ failure() && steps.tag.outcome != 'failure' }}",
      run: [
        'echo "::error::Published ${SCOPE}/${PACKAGE_NAME} from ${GITHUB_SHA} but did not tag it."',
        'echo "::error::Re-run the failed jobs: the publish is not repeated, only the tag."',
      ],
    },
  ],
};

describe.each(PACKAGES)('publish-%s.yml', (name) => {
  const wf = load(name);
  const { pack, verify, publish, tag } = wf.jobs;

  it('has exactly the pack, verify, publish and tag jobs, read-only by default', () => {
    expect(Object.keys(wf.jobs).sort()).toEqual(['pack', 'publish', 'tag', 'verify']);
    expect(wf.permissions).toEqual({ contents: 'read' });
    for (const job of Object.values(wf.jobs)) expect(job['runs-on']).toBe('ubuntu-latest');
    // No workflow-wide defaults: a default shell without -e would let a failed publish
    // carry on to the steps after it.
    expect(Object.keys(wf).sort()).toEqual(
      ['name', 'run-name', 'on', 'concurrency', 'permissions', 'env', 'jobs'].sort(),
    );
    expect(Object.keys(wf.on)).toEqual(['workflow_dispatch']);
    expect(Object.keys(wf.on.workflow_dispatch.inputs).sort()).toEqual(
      ['package_name', 'access', 'dist_tag', 'dry_run'].sort(),
    );
    expect(wf.concurrency['cancel-in-progress']).toBe(false);
    expect(Object.keys(pack.defaults)).toEqual(['run']);
    expect(Object.keys(pack.defaults.run)).toEqual(['working-directory']);
    expect(Object.keys(wf.env).sort()).toEqual([
      'ACCESS',
      'DIST_TAG',
      'DRY_RUN',
      'PACKAGE_NAME',
      'SCOPE',
    ]);
    expect(Object.keys(pack).sort()).toEqual(
      ['defaults', 'name', 'outputs', 'permissions', 'runs-on', 'steps', 'timeout-minutes'].sort(),
    );
    expect(Object.keys(verify).sort()).toEqual(
      ['name', 'needs', 'permissions', 'runs-on', 'steps', 'timeout-minutes'].sort(),
    );
  });

  it('grants the npm publish right to the publish job only, and repo write to the tag job only', () => {
    expect(publish.permissions).toEqual({ contents: 'read', 'id-token': 'write' });
    expect(pack.permissions).toEqual({ contents: 'read' });
    expect(verify.permissions).toEqual({ contents: 'read' });
    expect(tag.permissions).toEqual({ contents: 'write' });
  });

  it('publish: pinned in full; only the Node toolchain, the artifact and npm publish run', () => {
    expect(asPinned(publish)).toEqual(PUBLISH_JOB);
  });

  it('tag: pinned in full; runs only after a real publish, and only the tag script', () => {
    expect(asPinned(tag, { dir: pack.defaults.run['working-directory'] })).toEqual(TAG_JOB);
  });

  it('pack: pinned in full; lockfile install with scripts off, npm offline while checking and packing', () => {
    expect(asPinned(pack, { dir: pack.defaults.run['working-directory'], name })).toEqual(PACK_JOB);
  });

  it('treats anything but dry_run false as a dry run, the same way everywhere', () => {
    expect(wf.env.DRY_RUN).toBe(
      "${{ github.event.inputs.dry_run == 'false' && 'false' || 'true' }}",
    );
    expect(wf.on.workflow_dispatch.inputs.dry_run).toMatchObject({
      type: 'boolean',
      default: true,
    });
    expect(wf['run-name']).toContain(
      "${{ github.event.inputs.dry_run != 'false' && ' [dry run]' || '' }}",
    );
    expect(wf.concurrency.group).toContain(
      "${{ github.event.inputs.dry_run == 'false' && 'publish' || 'dry-run' }}",
    );
  });

  it('pack and verify: pinned actions, no cache of any kind, no git credentials, no skipped steps', () => {
    for (const job of [pack, verify]) {
      for (const step of job.steps) {
        expect(step).not.toHaveProperty('if');
        expect(step).not.toHaveProperty('continue-on-error');
        expect(step).not.toHaveProperty('shell');
        if (step.uses) expect(step.uses).toMatch(PIN);
      }
      expect(job.steps.map(action).filter((a) => a?.startsWith('actions/cache'))).toEqual([]);
      const checkout = job.steps.find((s) => action(s) === 'actions/checkout');
      expect(checkout.with['persist-credentials']).toBe(false);
      const node = job.steps.find((s) => action(s) === 'actions/setup-node');
      expect(Object.keys(node.with)).toEqual(['node-version']);
    }
  });

  it('verify: the same commit, the upload pack recorded, and the sha256 checked before the consumer checks', () => {
    expect(needsOf(verify)).toEqual(['pack']);
    const checkout = verify.steps.find((s) => action(s) === 'actions/checkout');
    expect(checkout.with).toEqual({ ref: '${{ github.sha }}', 'persist-credentials': false });
    const download = stepNamed(verify, 'Download the tarball');
    expect(download).toEqual(DOWNLOAD_STEP);
    const sha = stepNamed(verify, 'Check it is the tarball pack built');
    expect(sha.env).toEqual(PACK_OUTPUTS);
    expect(linesOf(sha)).toEqual(SHA_CHECK);
    const consumer = stepNamed(verify, 'Check it installs, type-checks and loads as a consumer');
    expect(consumer.env).toEqual({ FILENAME: PACK_OUTPUTS.FILENAME });
    expect(consumer.run.trim()).toMatch(
      /^node tooling\/publish-guard\/bin\/publish-guard\.mjs check --cwd [\w./-]+ --tarball "\$RUNNER_TEMP\/tarball\/\$FILENAME"$/,
    );
    expect(verify.steps.indexOf(download)).toBeLessThan(verify.steps.indexOf(sha));
    expect(verify.steps.indexOf(sha)).toBeLessThan(verify.steps.indexOf(consumer));
  });
});

describe('the three publish workflows', () => {
  it('are the same workflow apart from the package name and directory', () => {
    const [first, ...rest] = PACKAGES.map((name) => {
      const wf = load(name);
      const dir = wf.jobs.pack.defaults.run['working-directory'];
      return replaceIn(replaceIn(wf, dir, '<dir>'), name, '<package>');
    });
    for (const other of rest) expect(other).toEqual(first);
  });
});
