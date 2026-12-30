/** A path as a shell reads it back as one argument. */
export function shellArg(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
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
