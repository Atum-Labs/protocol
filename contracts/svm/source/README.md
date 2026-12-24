# Solana Escrow

A secure and flexible escrow program on Solana, designed to hold funds in a program-controlled
account, enabling multi-party authorization for fund release or refund based on off-chain Ed25519
signatures.

## Features

- **Multi-party Authorization**: Separate roles for depositor, reserver, and releaser
- **Delegated Deposits**: Off-chain signers can authorize deposits on behalf of authorities
- **Protocol-Bound Signatures**: Escrow messages are domain-separated by program ID, `cluster_id`, and on-chain schema version
- **Replay Protection**: Bitmap-based mechanism prevents duplicate transactions
- **Exact Settlement**: `release` settles only the intended deposit amount and returns surplus to the depositor
- **PDA Support**: Program Derived Addresses as depositors, settlers, and recipients
- **Fulfillment Proxy**: Token transfer program with deadline and replay protection

## Prerequisites

| Tool    | Version   | Notes                                                                                                                                                      |
| ------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rust    | 1.89+     | Via [rustup](https://rustup.rs)                                                                                                                            |
| Solana  | **4.4.2** | `sh -c "$(curl -sSfL https://release.anza.xyz/v4.4.2/install)"` |
| Anchor  | 1.2.2     | `cargo install anchor-cli --version 1.2.2 --locked`. Builds SBPF v3, the only version clusters accept for new deploys and upgrades |
| Node.js | 18+       |                                                                                                                                                            |
| pnpm    | 10.x      | `npm install -g pnpm`                                                                                                                                      |

## Quick Start

```bash
# Clone repository
git clone git@github.com:Atum-Labs/solana-escrow.git
cd solana-escrow

# Install dependencies
pnpm install

# Sync program IDs with local keypairs (required after fresh clone)
anchor keys sync

# Build programs
anchor build

# Run tests
anchor test --validator legacy
```

## Documentation

Full documentation is available in the [docs/](docs/) directory:

- **[Getting Started](docs/getting-started/quickstart.md)** - Setup and configuration
- **[Architecture](docs/architecture/overview.md)** - System design and security model
- **[Programs](docs/programs/escrow.md)** - Instruction reference
- **[Development](docs/development/setup.md)** - Local setup and testing
- **[Deployment](docs/operations/deployment.md)** - Production deployment guide

## Program IDs

| Program           | ID                                             |
| ----------------- | ---------------------------------------------- |
| Escrow            | `F9mjwmRfYWVUJPwSm3ygG7c9Pq2JF2eqpHC6MpVffV85` |
| Fulfillment Proxy | `679cgQsBfvGLbeJutpRmJvEZtx5pWsXxwN6cGJggMjSx` |

## Architecture Overview

```mermaid
sequenceDiagram
    participant Authority
    participant DelegateSigner as Delegate Signer
    participant EscrowContract as Escrow Contract
    participant Reserver
    participant Releaser

    Authority->>EscrowContract: create_delegate(delegate_signer, mint, capacity)
    DelegateSigner->>EscrowContract: deposit(payment_id, ...)
    Reserver->>EscrowContract: reserve(payment_id)
    Releaser->>EscrowContract: release(payment_id) or refund(payment_id)
```

## Contributing

See the [Contributing Guidelines](docs/development/contributing.md) for details on code style,
testing requirements, and pull request process.

## License

MIT. See [LICENSING.md](../../../LICENSING.md) for the license of each path.
