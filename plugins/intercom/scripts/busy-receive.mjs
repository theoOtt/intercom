import {DatabaseSync} from 'node:sqlite';
import {deliveryConfig, UUID, busyTurnRecord, acknowledgeCodexReceive, deliveryNotice,
  reserveBusyRow} from './delivery-core.mjs';

let raw = '';
for await (const chunk of process.stdin) {
  raw += chunk;
  if (raw.length > 1024 * 1024) process.exit(2);
}
const event = JSON.parse(raw || '{}');
if (event.agent_id || event.hook_event_name !== 'PostToolUse' ||
    event.tool_name !== 'mcp__intercom__receive' ||
    !UUID.test(event.session_id || '') || !UUID.test(event.turn_id || '')) process.exit(0);
const config = deliveryConfig(event.session_id);
if (!config || config.busyHooks !== true) process.exit(0);
const db = new DatabaseSync(config.database);
const identity = 'codex:' + event.session_id;
db.exec('PRAGMA busy_timeout=100');
let chosen;
try {
  db.exec('BEGIN IMMEDIATE');
  // The bridge normally confirms the bounded fetch before this hook runs.
  // Keep the fallback equally strict, including ordering and exact input/output,
  // without tying acknowledgement to a marker or the original reservation turn.
  const proof = event.tool_response?.structuredContent?.intercom_receive;
  if (event.tool_response?.isError !== true && proof?.reader_identity === identity &&
      Number.isSafeInteger(proof.message_id) && proof.message_id === event.tool_input?.message_id &&
      proof.message_id > config.afterMessageId) {
    acknowledgeCodexReceive(db, identity, proof.message_id);
  }
  const active = busyTurnRecord(db, identity);
  if (active?.turn_id !== event.turn_id || active.generation !== config.generation) {
    db.exec('COMMIT'); process.exit(0);
  }
  db.prepare('UPDATE intercom_busy_turns SET last_safe_at=?,lease_until=? WHERE identity=?')
    .run(Date.now(), Date.now() + 5000, identity);
  // A second already-arrived item can be handed off at this same safe point.
  chosen = reserveBusyRow(db, identity, event.turn_id, config);
  db.exec('COMMIT');
} catch (error) {
  try { db.exec('ROLLBACK'); } catch {}
  throw error;
} finally { db.close(); }
if (chosen) process.stdout.write(JSON.stringify({hookSpecificOutput: {
  hookEventName: 'PostToolUse', additionalContext: deliveryNotice(chosen)
}}));
