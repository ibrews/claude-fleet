# Five-minute Fleet handoff demo

Run this in a new clone of Fleet with Git and Node.js 18 or later. The demo uses a throwaway Git repo and a bus on loopback. Every run uses a fresh challenge.

```sh
npm run demo:handoff
```

To put a model on the receiving end, run the following on macOS or Linux with a current, signed-in Codex CLI. Codex receives the synthetic task and verified context, reads the fixture, and returns two fields and the run challenge. The adapter records the acknowledgment after verifying that response.

```sh
npm run demo:handoff -- --codex
```

Set `FLEET_DEMO_CODEX_MODEL` to select a specific model available to your account.

## 0:00–1:00 · Send to a specific session

The sender commits a five-field handoff packet and a tiny source file in Git. The packet names the goal, prior decisions, the source, evidence, and one next check. The bus message carries the packet's exact Git commit and SHA-256. `SEND` shows the message ID and queued state.

## 1:00–2:00 · See listener delivery

The receiver polls as `receiver/review`. `RECEIVE` shows that the bus delivered the message. At this point the receipt has a delivery timestamp and an empty acknowledgment timestamp. The demo also checks that acknowledgment requires the addressed session’s credential.

## 2:00–3:00 · Open the pinned context

`CONTEXT` shows the exact packet revision and `VERIFY` shows its digest. The demo checks that a wrong digest fails. The receiver reads `dispatch.json` from the same commit. The demo edits the working copy after committing so either receiver must use the pinned bytes to pass.

## 3:00–4:00 · Verify the receiver's response

`PROOF` prints the response returned by the scripted receiver or Codex. It contains a fresh challenge plus the route and payload from the fixture. The adapter compares it with the expected values before it sends an acknowledgment.

## 4:00–5:00 · Read the acknowledgment

`RECEIPT` contains the same message ID, addressed session, delivery time, acknowledgment time, and response. The demo repeats the acknowledgment request and verifies that the bus retains the original response.

Use the [Session Bus setup](16-session-bus.md#git-pinned-handoffs-and-explicit-receipts) to send your own packet between sessions.
