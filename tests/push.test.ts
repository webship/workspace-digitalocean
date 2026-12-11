/**
 * `--push` asks before it deploys (#7), the way the other hosting tools do: it names the app and the
 * source of each component from the app spec, asks `Continue? [y/N]` on the terminal, and only a yes
 * starts `doctl apps create-deployment`. Without a terminal to ask on, nothing is deployed.
 *
 * The hook runs with a stand-in doctl that writes down what it was asked; the terminal is a
 * pseudo-terminal opened by python3, which types the answer. Nothing leaves the temp folder.
 */
import test, { after } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';

const PKG = fs.existsSync(path.join(__dirname, '..', 'package.json')) ? path.join(__dirname, '..') : path.join(__dirname, '..', '..');
const HOOK = path.join(PKG, 'scripts/functions/fun-digitalocean.sh');
const APP = '00000000-0000-0000-0000-00000000000d';
const python = ['python3'].find((t) => spawnSync('sh', ['-c', `command -v ${t}`]).status === 0);
const skip = python ? false : 'python3 is not here';

const temps: string[] = [];
after(() => { for (const d of temps) fs.rmSync(d, { recursive: true, force: true }); });

const SPEC = JSON.stringify([{ id: APP, spec: { name: 'shop', services: [{ name: 'web', github: { repo: 'example/shop', branch: 'main' } }], workers: [{ name: 'queue', image: { registry_type: 'DOCR', repository: 'shop-worker', tag: '1.2' } }] } }]);

function setup(doctlAnswer: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'digitalocean-push-'));
  temps.push(root);
  fs.mkdirSync(path.join(root, 'bin'));
  fs.writeFileSync(path.join(root, 'spec.json'), doctlAnswer);
  fs.writeFileSync(path.join(root, 'bin', 'doctl'), `#!/usr/bin/env bash\necho "$*" >> "${root}/doctl.calls"\ncase "$*" in "apps get"*) cat "${root}/spec.json" ;; esac\nexit 0\n`, { mode: 0o755 });
  return root;
}
const env = (root: string) => ({ ...process.env, PATH: `${path.join(root, 'bin')}:${process.env.PATH}` });
const calls = (root: string) => (fs.existsSync(path.join(root, 'doctl.calls')) ? fs.readFileSync(path.join(root, 'doctl.calls'), 'utf8') : '');
const CMD = `source "${HOOK}" && digitalocean_do_push /nowhere ${APP} production; echo "rc=$?"`;

/** Run the push on a pseudo-terminal, typing `answer` once the question is asked. */
function onTerminal(root: string, answer: string) {
  const py = `
import os, pty, sys, time
pid, fd = pty.fork()
if pid == 0:
    os.execvp("bash", ["bash", "-c", sys.argv[1]])
out = b""; sent = False; t = time.time()
while time.time() - t < 20:
    try: chunk = os.read(fd, 4096)
    except OSError: break
    if not chunk: break
    out += chunk
    if not sent and b"[y/N]" in out:
        os.write(fd, sys.argv[2].encode() + b"\\n"); sent = True
os.waitpid(pid, 0)
sys.stdout.write(out.decode("utf8", "replace"))
`;
  const r = spawnSync(python as string, ['-c', py, CMD, answer], { encoding: 'utf8', env: env(root) });
  return r.stdout;
}

test('the question names the app and the source of each component, and a no deploys nothing', { skip }, () => {
  const root = setup(SPEC);
  const out = onTerminal(root, 'n');
  assert.match(out, new RegExp(`Deploy app shop \\(${APP}\\)`));
  assert.match(out, /service web: example\/shop, branch main/);
  assert.match(out, /worker queue: image DOCR\/shop-worker:1\.2/);
  assert.match(out, /Continue\? \[y\/N\]/);
  assert.match(out, /Not deployed\./);
  assert.match(out, /rc=1/);
  assert.doesNotMatch(calls(root), /create-deployment/);
});

test('a yes starts the deployment and waits for it', { skip }, () => {
  const root = setup(SPEC);
  const out = onTerminal(root, 'y');
  assert.match(out, /rc=0/, out);
  assert.match(calls(root), new RegExp(`^apps create-deployment ${APP} --wait$`, 'm'));
});

test('an empty answer is a no', { skip }, () => {
  const root = setup(SPEC);
  const out = onTerminal(root, '');
  assert.match(out, /Not deployed\./);
  assert.doesNotMatch(calls(root), /create-deployment/);
});

test('without a terminal to ask on, nothing is deployed', { skip }, () => {
  const root = setup(SPEC);
  const r = spawnSync('setsid', ['bash', '-c', CMD], { encoding: 'utf8', env: env(root), input: 'y\n' });
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /Not deployed: no terminal to ask on\./, out);
  assert.doesNotMatch(calls(root), /create-deployment/);
});

test('when the app spec cannot be read, it still asks, and says where the source is', { skip }, () => {
  const root = setup('not json');
  const out = onTerminal(root, 'n');
  assert.match(out, /the app spec could not be read/);
  assert.match(out, /Not deployed\./);
  assert.doesNotMatch(calls(root), /create-deployment/);
});
