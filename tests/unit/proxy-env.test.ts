import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('terminal proxy uses the configured listener and round-trips the shell environment', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'hihop-env-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const run = (script: string) =>
    execFileSync('sh', ['-eu', '-c', script], {
      env: {
        PATH: process.env.PATH,
        HIHOP_HOME: home,
        HIHOP_NODE: process.execPath,
      },
      encoding: 'utf8',
    });
  const cli = '"$HIHOP_NODE" scripts/hihop.mjs proxy';
  run(`eval "$(${cli} on)"; test "$https_proxy" = http://127.0.0.1:1080`);
  const file = path.join(home, 'config.json');
  await writeFile(file, JSON.stringify({ socks: { host: '::', port: 4321 } }));
  run(`
    export HTTPS_PROXY='old $(exit 1) value' https_proxy='' no_proxy=example.test NO_PROXY=test.local
    eval "$(${cli} on)"
    eval "$(${cli} on)"
    test "$http_proxy" = 'socks5h://[::1]:4321' && test "$HTTP_PROXY" = "$http_proxy"
    test "$https_proxy" = 'http://[::1]:4321' && test "$HTTPS_PROXY" = "$https_proxy"
    test "$all_proxy" = "$http_proxy" && test "$ALL_PROXY" = "$all_proxy"
    test "$no_proxy" = 'localhost,127.0.0.1,::1,example.test,test.local'
    test "$NO_PROXY" = "$no_proxy"
    sh -eu -c 'test "$HTTPS_PROXY" = "http://[::1]:4321"'
    eval "$(${cli} off)"; eval "$(${cli} off)"
    test "$HTTPS_PROXY" = 'old $(exit 1) value'; test "$https_proxy" = ''
    test "\${http_proxy+x}\${HTTP_PROXY+x}\${all_proxy+x}\${ALL_PROXY+x}" = ''
    test "$no_proxy" = example.test; test "$NO_PROXY" = test.local
  `);
  await writeFile(file, '{bad');
  assert.equal(
    run(
      `export https_proxy=keep; if eval "$(${cli} on 2>/dev/null)"; then exit 1; fi; printf %s "$https_proxy"`,
    ),
    'keep',
  );
});
