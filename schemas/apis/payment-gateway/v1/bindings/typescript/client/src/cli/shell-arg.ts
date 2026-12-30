/**
 * A value as a shell reads it back as one argument. Plain values stay as they are, others are
 * single-quoted, and one holding a control character is written in `$'...'` form with each such
 * character escaped, so a printed command can neither run a second command nor move the cursor
 * over what it shows.
 */
export function shellArg(value: string): string {
  if (/^[\w@%+=:,./-]+$/.test(value)) return value;
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  const control = /[\u0000-\u001f\u007f-\u009f]/g;
  // eslint-disable-next-line no-control-regex -- as above
  if (!/[\u0000-\u001f\u007f-\u009f]/.test(value)) return `'${value.replace(/'/g, `'\\''`)}'`;
  const escaped = value
    .replace(/[\\']/g, (c) => `\\${c}`)
    // Byte by byte in UTF-8, so the shell reads back the same text whatever its locale.
    .replace(control, (c) =>
      [...Buffer.from(c, 'utf8')].map((b) => `\\x${b.toString(16).padStart(2, '0')}`).join(''),
    );
  return `$'${escaped}'`;
}

/** What `--credential` and `--envelope-domain` were given as, when they were. */
export interface CredentialOptions {
  credential: string;
  envelopeDomain: string;
}

/**
 * The two options as a command line reads them back, ` --credential <file> --envelope-domain <did>`,
 * or nothing without them. A retry or a later award needs them as in the first run.
 */
export function credentialFlags(options: CredentialOptions | undefined): string {
  return options
    ? ` --credential ${shellArg(options.credential)} --envelope-domain ${shellArg(options.envelopeDomain)}`
    : '';
}

/**
 * The clause a retry hint ends with. A request's own proof is part of what identifies it, so a retry
 * with the same request id but another proof, or none, is a different request: with the options, it
 * says to keep them; without, to leave them out.
 */
export function keepProofNote(options: CredentialOptions | undefined): string {
  return options
    ? '; keep --credential and --envelope-domain as in this run, since a retry with another proof, or none, is a different request'
    : '; leave out --credential, as this run did, since a retry that adds a proof is a different request';
}

/**
 * The gateway a command was pointed at, when `--gateway` or `GATEWAY_URL` chose one, or `undefined`
 * when it runs against the built-in default. A printed follow-up command names a chosen gateway, so
 * running it from another shell reaches the gateway that holds the request. A login or a query in
 * the URL is replaced by a placeholder: hints are printed on ordinary runs, and a secret kept in
 * `GATEWAY_URL` must not reach a log through them.
 *
 * @param flag - the `--gateway` option as given
 * @param resolved - the URL the client resolved, `client.request.config.BASE`
 */
export function chosenGateway(
  flag: string | undefined,
  resolved: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!flag && !env.GATEWAY_URL) return undefined;
  let url: URL;
  try {
    url = new URL(resolved);
  } catch {
    return resolved;
  }
  if (!url.username && !url.password && !url.search) return resolved;
  const login = url.username || url.password ? '<login>@' : '';
  return `${url.protocol}//${login}${url.host}${url.pathname}${url.search ? '?<query>' : ''}`;
}

/** ` --gateway <url>`, quoted for the shell, or nothing for the default gateway. */
export function gatewayFlag(gateway: string | undefined): string {
  return gateway ? ` --gateway ${shellArg(gateway)}` : '';
}
