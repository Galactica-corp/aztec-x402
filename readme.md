# aztec-x402

x402 payment protocol for Aztec private tokens — HTTP-native micropayments settled with private transfers.

This monorepo implements the [x402 protocol](https://www.x402.org) for [Aztec](https://aztec.network), allowing any HTTP API to be payment-gated using private stablecoin transfers. Private settlement hides the buyer and merchant addresses from chain observers. In the commitment flow the payment amount is published in the completion log. With the inference-money USDC a buyer can pay under a reference (`ref`) instead, which keeps the amount off chain. See [What is and isn't hidden](#what-is-and-isnt-hidden).

## Protocol Flow

The x402 protocol uses a 3-phase commitment-based payment flow:

```mermaid
sequenceDiagram
    participant Client as Client (Alice)
    participant Server as Server + Middleware
    participant Node as Aztec Node
    participant Chain as Aztec Chain

    Client->>Server: GET /api/weather/london
    Server-->>Client: 402 + PAYMENT-REQUIRED<br/>{asset, amount, payTo, nonce}

    Client->>Server: GET /api/weather/london<br/>X-402-PREPARE: {nonce, senderAddress}

    Note over Server: initialize_transfer_commitment(bob, alice)
    Server->>Node: Create commitment (partial note)
    Node->>Chain: Submit prepare tx
    Chain-->>Node: Tx settled
    Server-->>Client: 402 + {nonce, commitment}

    Note over Client: transfer_private_to_commitment<br/>(alice, commitment, amount, 0)
    Client->>Node: Complete transfer using commitment
    Node->>Chain: Submit finalize tx
    Chain-->>Node: Tx settled

    Client->>Server: GET /api/weather/london<br/>PAYMENT-SIGNATURE: {senderAddr, txHash, nonce}

    Note over Server: Validate nonce (anti-replay)
    Server->>Node: getTxReceipt(txHash) + getTxEffect(txHash)

    Note over Server: Consume nonce + record txHash
    Server-->>Client: 200 OK + weather data<br/>PAYMENT-RESPONSE: {tx, payer}
```

### Commitment Pattern — Structural Recipient Verification

The server creates the commitment via `initialize_transfer_commitment(serverAddr, clientAddr)` on the [AIP-20 standard token contract](https://github.com/AztecProtocol/aztec-standards). This provides two guarantees:

1. **Recipient is bound**: the partial note's `to` = server's address — the client can only complete the transfer TO the server
2. **Completer is bound**: only the specified client address can call `transfer_private_to_commitment` for this commitment

This closes the "who did the payment go to?" verification gap that exists with direct `transfer_in_private`.

### What is and isn't hidden

The commitment binds who can complete the note and who receives it. It does not hide the amount. `transfer_private_to_commitment` finishes the partial note with `PartialUintNote::complete_from_private`, and that call publishes the amount.

**Chain observers** see the token contract and the amount. `complete_from_private` writes `[siloed tag, storage slot, amount]` into the transaction's private logs, and those fields are part of the posted transaction data. The storage slot is the token's `private_balances` slot, a constant of the contract, so the amount is recognizable without knowing the commitment. The buyer address stays inside the validity commitment `H(commitment, completer)`. The merchant address stays inside `H(owner, randomness)`.

**The merchant** sees the buyer's Aztec address. The client sends it in `X-402-PREPARE` and again in `PAYMENT-SIGNATURE`, because `initialize_transfer_commitment(merchant, buyer)` has to name the completer. The merchant also knows the amount, from the 402 price and from that log.

**The buyer** sees the merchant address (`payTo`) and the price.

The other payment modes of the inference-money USDC change this:

- **`ref`**: the buyer pays with `pay_private` and hands the encrypted note to the merchant with the retry instead of publishing it. No completion log is written, so chain observers see neither the amount nor the merchant. The merchant sees the amount but not the buyer's Aztec address, because there is no prepare step.
- **`split`**: Ethereum shows the buyer's address and a round deposit amount, never the merchant or the price. The merchant learns the buyer's Ethereum address from the deposit.

### Facilitator Model

In this demo the API provider runs the facilitator inside its own server process. That is different from the common EVM x402 shape where a merchant can ask an external facilitator to verify a prepared payment. For Aztec private payments, the receiver's Aztec account creates the commitment first, so the facilitator needs access to the merchant/server Aztec wallet or to an explicitly delegated service that can create commitments for that merchant. A third-party facilitator is possible later, but it must own that delegation and the retry/rate-limit policy around prepare transactions.

## Supported Tokens

A merchant picks the token it is paid in by setting a route's `asset` to the token's address. Nothing else is configured: the server and the buyer each read the contract's class id from the node and use the matching token adapter. A contract of any other class is refused (`unsupported_token`).

| Kind | Token | Rules | Getting it |
|------|-------|-------|------------|
| `aip20` | The standard token from [`@aztec-foundation/aztec-standards`](https://github.com/AztecProtocol/aztec-standards) | Anyone may pay anyone | Faucet (Dripper). On testnet: `tUSDC` |
| `inference-money` | The bridged USDC of [inference-money](https://github.com/Galactica-corp/inference-money) (`@galactica-net/inference-money-core`): the same token plus a merchant list | A user may only pay a listed merchant, so the server's account must be on the list; a request takes one payment | Bridged from Ethereum USDC. On testnet: `USDC`, at the address the SDK ships |

Both build on `initialize_transfer_commitment(to, completer)`: the server opens a request, the client pays it, and the server verifies the same completion log. The adapters live in `packages/agent/src/aztec/tokens/` (exported from `@galactica-net/x402-agent/aztec`); `adapter.ts` says how to add a kind. Artifacts come from the two npm packages; no token source is checked in here. The canonical `tUSDC` address is the V3 address the SDK derives from the aztec-standards artifact.

A server that cannot sell in its token (for inference-money: its account is not a listed merchant) fails at start, `RealFacilitatorAztecSigner.assertCanSell`, not at a buyer's first request.

Merchants moving from AIP-20 to the inference-money USDC (alone or next to AIP-20): [docs/inference-money-merchant-guide.md](docs/inference-money-merchant-guide.md).

## API Notes

Notable points about the Aztec SDK surface this code relies on:

- **`send()`** returns `{ receipt, offchainEffects, offchainMessages }` — txHash is on `receipt.txHash`, not top-level
- **`simulate()`** returns `{ result: Field, offchainEffects, offchainMessages }` — the AIP-20 `initialize_transfer_commitment` returns a raw `Field` (commitment)
- **`offchainMessages`** is preferred when populated; the current fallback still extracts the commitment from `simulate()`
- **Receipts** are a lifecycle union: `status` is block inclusion (`proposed`/`checkpointed`/`proven`/`finalized`), `executionResult` is success/revert — `"success"` is not a status
- **Log lookups** go through `getPrivateLogsByTags` / `getPublicLogsByTags`, which take a query object and return `LogResult[][]`
- **Contract artifacts** must match the SDK/network generation

## Testnet Status

The demo targets Aztec public testnet. The default node is `https://aztec-testnet.drpc.org`. Override with `NODE_URL` when you need a different node:

```bash
NODE_URL=https://aztec-testnet.drpc.org \
AZTEC_NETWORK=aztec:testnet \
USE_SPONSORED_FPC=true \
bun run ./packages/demo/src/aztec/setup.ts
```

With `TOKEN=inference` the testnet setup uses the inference-money deployment the SDK ships instead of deploying a token. Two steps need others: the token's merchant admin lists the server account (setup prints the command and checks the listing), and the payer is funded from Sepolia USDC. Set `FUNDING_L1_KEY` to a Sepolia key holding USDC and ETH, for example in a gitignored `.env`; the payer's first claim binds it to that key's address for good.

To test on testnet without that admin, set `INFERENCE_INSTANCE=own`: setup then deploys a test bridge of its own on Sepolia and the Aztec testnet (the SDK's `deployTestBridge`, with a freely mintable mock USDC), lists the server itself and funds the payer with minted mock USDC, so `FUNDING_L1_KEY` needs only Sepolia ETH. The deployer's secret (bridge owner and merchant admin) is kept in `DATA_DIR/inference-admin-secret` and the manifest next to `deploy.json`; a rerun reuses both. `bun run e2e:split` then runs against that instance.

```bash
DATA_DIR=packages/demo/.data/testnet TOKEN=inference INFERENCE_INSTANCE=own FUNDING_L1_KEY=0x… bun run setup
DATA_DIR=packages/demo/.data/testnet FUNDING_L1_KEY=0x… bun run e2e:split
```

## Mainnet

`@galactica-net/inference-money-core` 1.0.0 ships the inference-money deployment on Aztec mainnet (`MAINNET_MANIFEST`), and the agent and merchant support it with `network: "mainnet"` / `--network mainnet` (`aztec:mainnet`). The demo scripts stay on testnet. Mainnet has no fee sponsor: merchants pay their own transactions from Fee Juice (the merchant list is public anyway), and buyers pay theirs, which names the buyer's account as the fee payer of each payment. The agent CLI does that only after the user agrees (`config set publicFees true`). A private fee payer (a USDC-paid fee contract) can be added later through the SDK's `{ paymentMethod }` fee option. The contracts are not audited yet, and mainnet lists no merchants yet: see the [merchant guide](docs/inference-money-merchant-guide.md#mainnet).

## Running a Local Network

```bash
# Install Aztec 6.0.0 tooling
VERSION=6.0.0 bash -i <(curl -sL https://install.aztec.network/6.0.0)

# Start a local Aztec network
aztec start --local-network

# Then set up one of the two tokens, start the server, and pay
bun run setup:sandbox             # AIP-20: deploys a token and a faucet, mints to the payer
bun run setup:sandbox:inference   # inference-money USDC: see below
bun run server:sandbox
bun run demo:sandbox
bun run e2e:sandbox               # opens, pays and verifies a request, and checks the token's refusals
# inference-money only:
bun run e2e:split                 # pays from L1 in one deposit, claims, collects the change (local only)
bun run e2e:http                  # server and agent CLI as processes: ref and split payments, crashes, restarts
bun run e2e:instances             # two merchant instances on one store: the lease, consolidating each other's payments
```

For the inference-money USDC the server offers three payments per 402: `ref` (private amount: a private transfer under a reference, its proof handed over with the retry), `split` (one Ethereum deposit, when the server knows an L1 RPC) and the commitment flow. The server is built with `createMerchant()` from `@galactica-net/x402-agent/aztec`, which also runs the background jobs (replaying stored proofs, consolidating, claiming split deposits); its wallet (`pxe/`) and payment store (`x402-state.sqlite`) live under `DATA_DIR` (default `packages/demo/.data`, git-ignored), the folder a deployment must keep on persistent storage. See the [merchant guide](docs/inference-money-merchant-guide.md#2b-private-amounts-and-payment-from-ethereum-ref-and-split). The inference-money repository's `bun run net:up` brings up a matching local network (anvil and an Aztec 6.0.0 node).

`setup:sandbox:inference` deploys an inference-money bridge of its own on the local network (Permit2 and a mock USDC on the local L1, then portal, router, token and bridge), lists the server as a merchant, and funds the payer with a private deposit. It needs the local L1 RPC (`L1_RPC_URL`, default `http://localhost:8545`) and keeps the deployment in `inference-manifest.json` next to `deploy.json`. Both setups write the token to `deploy.json`; the server and client need no other switch.

## Anti-Replay Protection

For `ref` and `split` payments, a reference is an HMAC of the nonce and the quoted terms under the server's secret: a proof is accepted only for the nonce, route and price it was quoted for, and the store marks each reference served once (one atomic insert), across restarts and every process sharing the store. The commitment flow keeps the in-memory defense below.

The middleware uses a two-layer defense against payment replay attacks for the commitment flow:

**Layer 1 — Nonce (middleware):** Each 402 response includes a server-generated UUID v7 nonce in `extra.nonce`. The client echoes it back automatically via `accepted.extra`. The nonce is one-shot (consumed on use) and expires after `maxTimeoutSeconds`. This binds each payment to a specific 402 challenge.

**Layer 2 — txHash Set (facilitator):** The facilitator records every settled txHash. Even if a nonce is somehow bypassed, the same txHash cannot be used twice. Defense-in-depth.

Both layers take ownership of the payment before the first `await` (nonce is removed from the pending map; an in-flight txHash is claimed with a retryable reason). Overlapping requests cannot both succeed, and a stalled verify cannot lock a payer out of their own payment.

### Load testing

`bun run demo:replay` pays once sequentially, then stamps a **second** prepared `PAYMENT-SIGNATURE` onto 100 distinct unpaid resources at once. Exactly one stampede request may return 200; the rest must be 402 with a replay reason. Mutated payloads (truncated base64, flipped `txHash` against its own nonce/prepare, dropped or replaced nonce, empty header) must all fail.

Override the burst size with `REPLAY_CONCURRENCY`. The script talks to `SERVER_URL` (default `http://localhost:4402`).

## Package Architecture

```mermaid
graph LR
    subgraph Client Side
        CL["@galactica-net/x402-client<br/><i>wrapFetchWithPayment()</i>"]
        MC["mechanism/client<br/><i>ExactAztecClientScheme</i>"]
    end

    subgraph Server Side
        MW["@galactica-net/x402-middleware<br/><i>createPaymentMiddleware()</i><br/>3-phase flow + nonce lifecycle"]
        MF["mechanism/facilitator<br/><i>ExactAztecFacilitatorScheme</i><br/>Commitment + txHash anti-replay"]
    end

    CO["@galactica-net/x402-core<br/><i>Types, signer interfaces</i>"]

    CL --> MC
    MW --> MF
    MC --> CO
    MF --> CO
    CL -.->|HTTP 402 / 200| MW

    style CL fill:#46d,color:#fff
    style MC fill:#46d,color:#fff
    style MW fill:#d84,color:#fff
    style MF fill:#d84,color:#fff
    style CO fill:#555,color:#fff
```

| Package | Description |
|---------|-------------|
| `@galactica-net/x402-core` | Types, constants, signer abstractions (`ClientAztecSigner`, `FacilitatorAztecSigner`) |
| `@galactica-net/x402-mechanism` | x402 mechanism plugin — client scheme (sign + transfer) and facilitator scheme (verify + settle) |
| `@galactica-net/x402-middleware` | Express-compatible middleware — 3-phase 402 flow, nonce lifecycle, payment verification |
| `@galactica-net/x402-client` | Fetch wrapper — automatic 402 detection, prepare, payment, and retry |
| `@galactica-net/x402-agent` | `aztec-x402` CLI for agents — wallet, spend-capped payments, funding page; PXE wallet, token adapters + client signer |
| `@galactica-net/x402-demo` | Real Aztec demo + mock demo + replay attack test |

## Agent Skill

Any agent harness that runs shell commands can pay with private x402 through the [`aztec-x402` skill](plugins/aztec-x402/skills/aztec-x402/SKILL.md) and the [`aztec-x402` CLI](packages/agent/README.md). In Claude Code:

```text
/plugin marketplace add Galactica-corp/aztec-x402
/plugin install aztec-x402@galactica-x402
```

Install, demo script, and status: [docs/agent-skill.md](docs/agent-skill.md).

## Quick Start

```bash
bun install

# Run tests
bun test

# One-time: deploy accounts + AIP-20 token
# Defaults to public testnet and uses Sponsored FPC for fees
bun run setup

# Start the payment-gated API server
bun run server

# In another shell, run the payment-gated client demo
bun run demo

# Concurrent replay load test (requires a running server)
bun run demo:replay
```

### What happens

1. **`bun run setup`** — generates Schnorr key pairs (`keys.json`), deploys Alice and Bob accounts, deploys the AIP-20 token contract (oUSD), mints 1.0 oUSD to Alice, and writes config to `deploy.json`.

2. **`bun run server`** — starts the local weather API and facilitator. The public hosted demo is not assumed to be current; run the local server against the same `deploy.json` you generated in setup.

3. **`bun run demo`** — Alice pays $0.01 oUSD for a weather resource. The 3-phase flow: (1) client gets 402 with nonce, (2) client sends prepare request with sender address, server creates commitment, (3) client finalizes transfer using commitment, sends txHash to server. Server verifies and returns weather data.

To charge the canonical testnet `tUSDC` that the agent CLI's faucet mints (instead of deploying oUSD), run `bun run setup:tusdc` in place of `bun run setup`.

4. **`bun run demo:replay`** — one sequential payment, then a concurrent replay stampede of a second payment (default 100) and a handful of mutated headers. Exactly one stampede request may succeed; everything else must be 402.

## Known Issues and TODOs

### Simulate/Send Commitment Mismatch

**Status: Known limitation — waiting on Aztec offchain delivery for partial notes.**

`simulate()` and `send()` are independent executions with potentially different randomness. The commitment extracted from `simulate()` may not match the one that goes on-chain via `send()` if Aztec does not return the commitment through `offchainMessages`.

**Mitigations in place:**
- `PXEWallet` uses real account entrypoints for simulation, which aligns randomness with what `send()` does internally — this works in practice on the sandbox but is not a guaranteed fix
- Code is ready to prefer `offchainMessages` when Aztec wires up offchain delivery for partial notes (PR [#20893](https://github.com/AztecProtocol/aztec-packages/pull/20893) added the infrastructure)

**Question for Aztec:** What's the intended pattern for extracting the commitment from an `initialize_transfer_commitment` call? When will `offchainMessages` be populated for partial notes?

### Amount Verification via Completion Log Lookup

When the buyer finalizes a partial note via `transfer_*_to_commitment`, the token
contract emits a completion log keyed by a tag derived from the commitment. The
`value` in that payload is plaintext; see [What is and isn't hidden](#what-is-and-isnt-hidden).

```
log_tag    = poseidon2(commitment ; DOM_SEP__NOTE_COMPLETION_LOG_TAG)
siloedTag  = poseidon2(tokenAddr, log_tag ; PRIVATE_LOG_FIRST_FIELD)
payload    = [siloedTag, storage_slot, value, 0, 0, ...]
```

The facilitator recovers `value` by querying the node for the log with this tag
(`getPrivateLogsByTags` for `complete_from_private`, falling back to
`getPublicLogsByTagsFromContract` for `complete`). The lookup is O(1), keyed by
the unique commitment, and binds the proof to the buyer's tx via `log.txHash` —
so concurrent payments do not interfere with one another and no balance
snapshots are required.

### Payment Attribution

Each 402 challenge includes a server-generated UUID v7 nonce that acts as the invoice/correlation ID. The nonce binds each payment to a specific request and is tracked by the middleware throughout the 3-phase flow. For external invoice correlation, the server can map nonces to its own invoice system via the `extra` field.

### Other TODOs

- [ ] Consume offchain messages when Aztec wires up partial note delivery
- [x] Add `offchain_receive()` client-side hook when offchain messages are populated
- [x] Switch to the published AIP-20 npm package
- [ ] E2e integration test in CI (`bun run e2e:sandbox` runs it by hand against a local network)
- [ ] Fund the agent with inference-money USDC from Ethereum (`aztec-x402 fund`); until then that token reaches a wallet only through inference-money's own tooling

## Development

```bash
bun install
bun test        # Run all tests
bun run build   # Build all packages
```

## Publishing to npm

Public packages live under `packages/` (`x402-core`, `x402-mechanism`, `x402-client`, `x402-middleware`, `x402-agent`). They depend on each other via `workspace:*`. **Use `bun publish`, not `npm publish`** — npm leaves `workspace:*` in the published `package.json`, which breaks installs for consumers.

`bun publish` / `bun pm pack` resolve `workspace:*` from **`bun.lock`**, not from the current `package.json` versions. After bumping versions, refresh the lockfile or you will publish stale dependency versions.

```bash
# 1. Bump version in each public package's package.json (and optionally the root)

# 2. Sync lockfile workspace versions (required after every bump)
bun update
bun install

# 3. Build
bun run build

# 4. Pack every public package, install the tarballs outside the repo, and import
#    each export under Bun and Node. This fails when a `bun` entry imports a source
#    file the tarball omits, or when a tarball contains tests, fixtures, or secrets.
#    `bun publish` runs it again via prepublishOnly.
bun run check:pack

# 5. Verify rewritten deps before publishing (optional; check:pack also does this)
cd packages/client
bun pm pack
tar -xOf galactica-net-x402-client-<version>.tgz package/package.json
# dependencies should be concrete semver (e.g. "1.3.1"), not "workspace:*"

# 6. Log in with npm. Bun has no login command (`bun npm login` is a missing
#    script, and this Bun version has no `bun pm login`). `bun publish` uses
#    the credentials `npm login` writes.
npm login
npm whoami

# 7. Publish each public package with Bun, in dependency order
cd packages/core && bun publish
cd ../mechanism && bun publish
cd ../client && bun publish
cd ../middleware && bun publish
cd ../agent && bun publish
```

Commit the updated `bun.lock` with the version bump. npm versions are immutable — if a release is broken, bump and publish a new version.

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `NODE_URL` | `https://aztec-testnet.drpc.org` on testnet, `http://localhost:8080` on the sandbox | Aztec node endpoint |
| `AZTEC_NETWORK` | `aztec:sandbox` | CAIP-2 network id |
| `TOKEN` | `aip20` | Which token `setup` prepares: `aip20` or `inference` |
| `L1_RPC_URL` | `http://localhost:8545`, a public Sepolia RPC on testnet | L1 RPC, used by `TOKEN=inference` |
| `FUNDING_L1_KEY` | — | Testnet `TOKEN=inference` only: Sepolia key with USDC and ETH that funds the payer |
| `USE_SPONSORED_FPC` | — | Set to `true` to use Sponsored FPC for gas fees on public networks |
| `SERVER_URL` | `http://localhost:4402` | x402 demo server endpoint (client only) |
| `REPLAY_CONCURRENCY` | `100` | Concurrent replay burst size (`demo:replay` only) |

## Design Decisions

- **Commitment-based transfers** — server creates commitment (partial note) binding the recipient, client completes the transfer. Provides structural recipient verification.
- **AIP-20 standard token** — uses the [`@aztec-foundation/aztec-standards`](https://github.com/AztecProtocol/aztec-standards) token which natively supports the `completer` parameter for cross-party commitment flows.
- **3-phase HTTP flow** — initial 402 → prepare (server creates commitment) → payment (client finalizes + proves)
- **Commitment-tagged completion log** — server verifies the buyer's payment by looking up the unique completion log emitted by `PartialUintNote::complete{_from_private}`, keyed by the commitment. Concurrent payments are safe.
- **Server = facilitator** — no separate facilitator service; the server verifies and settles payments directly
- **Nonce in `extra` field** — flows through the protocol without any client-side code changes
- **UUID v7 nonces** — time-ordered for debuggability, expire after `maxTimeoutSeconds`
- **PXEWallet over EmbeddedWallet** — uses real account entrypoints for simulation, avoiding the stub-account mismatch that causes different commitments between simulate and send
