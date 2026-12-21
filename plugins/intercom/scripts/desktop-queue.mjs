import {deliveryConfig} from './delivery-core.mjs';
import {lstatSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {homedir, tmpdir} from 'node:os';
import {join} from 'node:path';
import {deliverQueueMessage} from '../scripts/queue-writer.mjs';

const BINARY = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
// Developer ID Application, OpenAI team, and the bundled CLI's signed identifier.
const REQUIREMENT = 'identifier "codex" and anchor apple generic and ' +
  'certificate 1[field.1.2.840.113635.100.6.2.6] and ' +
  'certificate leaf[field.1.2.840.113635.100.6.1.13] and ' +
  'certificate leaf[subject.OU] = "2DC432GLL2"';
const environment = () => ({HOME: homedir(),
  CODEX_HOME: process.env.CODEX_HOME || join(homedir(), '.codex'),
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: tmpdir(), LANG: 'en_US.UTF-8'});
let binaryKey = null;

export function isSafeQueueExecutable(stat, userId = process.getuid()) {
  return stat.isFile() && (Number(stat.uid) === 0 || Number(stat.uid) === userId) &&
    !(Number(stat.mode) & 0o022) && Boolean(Number(stat.mode) & 0o111);
}

function executableKey() {
  const stat = lstatSync(BINARY, {bigint: true});
  if (!isSafeQueueExecutable(stat))
    throw Error('Unsafe bundled queue executable');
  return [stat.dev, stat.ino, stat.size, stat.mode, stat.uid, stat.ctimeNs, stat.mtimeNs].join(':');
}

function supportsText(schema) {
  return schema?.oneOf?.some(item => item.properties?.type?.enum?.includes('text') &&
    item.properties.text?.type === 'string' && item.properties.text_elements?.type === 'array' &&
    item.required?.every(name => ['type', 'text', 'text_elements'].includes(name)));
}

export function supportsQueue(request, response) {
  const method = request.oneOf?.find(item => item.properties?.method?.enum?.includes('thread/queue/add'));
  const params = request.definitions?.ThreadQueueAddParams;
  const result = response.definitions?.QueuedSubmission;
  return Boolean(method?.properties.params?.$ref === '#/definitions/ThreadQueueAddParams' &&
    params?.properties?.threadId?.type === 'string' &&
    params.required?.every(name => ['threadId', 'clientUserMessageId', 'input'].includes(name)) &&
    response.properties?.queuedSubmission?.$ref === '#/definitions/QueuedSubmission' &&
    response.required?.includes('queuedSubmission') && result?.properties?.id?.type === 'string' &&
    ['id', 'input', 'clientUserMessageId'].every(name => result.required?.includes(name)) &&
    [params, result].every(shape => shape.properties.clientUserMessageId?.type === 'string' &&
      shape.properties.input?.type === 'array' && shape.properties.input.items?.$ref === '#/definitions/UserInput') &&
    supportsText(request.definitions.UserInput) && supportsText(response.definitions.UserInput));
}

function trustedBinary() {
  const current = executableKey();
  if (binaryKey === current) return current;
  const root = mkdtempSync(join(tmpdir(), 'intercom-queue-check-'));
  const options = {cwd: root, timeout: 10000, stdio: 'ignore',
    env: {HOME: root, CODEX_HOME: root, TMPDIR: root, PATH: '/usr/bin:/bin:/usr/sbin:/sbin'}};
  try {
    try {
      execFileSync('/usr/bin/codesign', ['--verify', '--strict', '-R=' + REQUIREMENT, BINARY], options);
    } catch {
      throw Error('Bundled queue executable failed OpenAI signature verification');
    }
    if (current !== executableKey()) throw Error('Queue executable changed during signature verification');
    const out = join(root, 'schema');
    try {
      execFileSync(BINARY, ['app-server', 'generate-json-schema', '--experimental', '--out', out], options);
      const schema = name => JSON.parse(readFileSync(join(out, name + '.json'), 'utf8'));
      if (!supportsQueue(schema('ClientRequest'), schema('v2/ThreadQueueAddResponse')))
        throw Error('Incompatible queue schema');
    } catch {
      throw Error('Bundled executable does not expose a compatible queue submission protocol');
    }
    if (current !== executableKey()) throw Error('Queue executable changed during protocol verification');
    binaryKey = current;
    return current;
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
}

export function desktopQueueStatus(threadId) {
  try {
    const config = deliveryConfig(threadId);
    if (!config || config.idleQueue !== true) return {state: 'disabled'};
    trustedBinary();
    return {state: 'enrolled_queue_configured', threadId,
      afterMessageId: config.afterMessageId, loadedNow: 'unknown'};
  } catch (error) { return {state: 'unavailable', error: error.message}; }
}

export function loadDesktopQueue(threadId) {
  const initial = deliveryConfig(threadId);
  if (!initial || initial.idleQueue !== true) return null;
  return {...initial, async deliver(target, notice, guard = () => true) {
    const current = deliveryConfig(target);
    if (!current || current.idleQueue !== true || JSON.stringify(current) !== JSON.stringify(initial))
      throw Error('Intercom queue enrollment/configuration changed before invocation');
    const verified = trustedBinary();
    return deliverQueueMessage({binary: BINARY, cwd: homedir(), threadId: target,
      prompt: notice, timeoutMs: 15000, env: environment()}, () => verified === executableKey() && guard());
  }};
}
