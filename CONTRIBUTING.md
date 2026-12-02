# Contributing

Thank you for contributing to the Atum Protocol.

## Contributor License Agreement

A change from outside Atum can land only after its author is covered by a
signed Contributor License Agreement (CLA):

- **Individuals** sign the [Individual CLA](./cla/individual-v1.md). The CLA
  check on the pull request links to the signing page.
- **Companies** sign the [Corporate CLA](./cla/corporate-v1.md) and list the
  people allowed to contribute for them in its Schedule A. Send the signed form
  and any later Schedule A updates to legal@atumlabs.xyz.

If your employer owns rights in your contribution, you need its permission or
waiver, or a Corporate CLA that covers you.

Atum designates this repository as a Work under both CLAs. The CLA covers
contributions to the Atum-managed projects Atum designates this way. It does not
cover independent implementations of Atum interfaces.

The CLA provides rights only in covered contributions. It does not remove
third-party license obligations or revoke existing Apache/MIT rights.

## How an outside change lands

Every commit merged here must be signed by a key Atum has approved, so a pull
request from a fork cannot pass the required signature check by itself. Once
your CLA is in place and the change is reviewed, a maintainer recommits it on a
branch in this repository, keeps each contributor as the author of their own
commits, signs them and merges that branch. Your pull request is then closed with a link to the merged one.

## What to include

- Disclose any third-party components in your pull request and their licenses.
  Material you cannot license under the CLA must be identified separately and
  marked "Third-Party Material - Not a Contribution".
- Do not include confidential information, credentials, keys or secrets.

## Licensing

[LICENSING.md](./LICENSING.md) lists which license applies to each path.

## Style

Follow the contributing guide nearest to the code you change. The Solana
programs have theirs in
[contracts/svm/source/docs/development/contributing.md](./contracts/svm/source/docs/development/contributing.md),
and some packages under `schemas/` have a `CONTRIBUTING.md` next to them.
