import { createInterface } from 'node:readline';
import { git, verifyBundle } from './git.mjs';
import { decodeInvite, Repository } from './model.mjs';
import { sync } from './network.mjs';
import { MAIN, push } from './workflow.mjs';
import { readFileSync } from 'node:fs';

function respond(line = '') { process.stdout.write(`${line}\n`); }

export async function remote(url) {
  const { config } = decodeInvite(url);
  const repo = Repository.enroll(config);
  const gitOptions = { gitDir: process.env.GIT_DIR };
  const lines = createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
  let refs;
  let batch = [];
  const options = { dryRun: false, checkConnectivity: false };
  for await (const line of lines) {
    if (line === 'capabilities') {
      respond('fetch\npush\noption\n');
    } else if (line.startsWith('option ')) {
      const [, name, value] = line.split(' ');
      const key = { 'dry-run': 'dryRun', 'check-connectivity': 'checkConnectivity' }[name];
      if (key && ['true', 'false'].includes(value)) { options[key] = value === 'true'; respond('ok'); }
      else respond('unsupported');
    } else if (line === 'list' || line === 'list for-push') {
      if (line === 'list') {
        let reached = false;
        const failures = [];
        for (const peer of config.peers) {
          try { await sync(repo, peer); reached = true; }
          catch (error) { failures.push(`${peer}: ${error.message}`); }
        }
        if (failures.length) process.stderr.write(`${failures.join('\n')}\n`);
        if (!reached && config.peers.length && !repo.events().size) throw new Error('No reachable onion peer or local copy');
      }
      const events = repo.events();
      refs = new Map();
      for (const [ref, tips] of repo.refs(events)) {
        if (tips.length === 1) refs.set(ref, tips[0]);
        else if (ref === MAIN) repo.refTip(events, MAIN);
        else process.stderr.write(`BaGIT skipped conflicting topic branch ${ref}\n`);
      }
      if (refs.has(MAIN)) respond(`@${MAIN} HEAD`);
      for (const [ref, { body }] of refs) respond(`${body.data.oid} ${ref}`);
      respond();
    } else if (line.startsWith('fetch ') || line.startsWith('push ')) {
      batch.push(line);
    } else if (line === '' && batch.length) {
      if (batch[0].startsWith('fetch ')) {
        for (const request of batch) {
          const [, oid, ref] = request.split(' ');
          const event = refs?.get(ref === 'HEAD' ? MAIN : ref);
          if (!event || event.body.data.oid !== oid) throw new Error('Git requested an unadvertised ref');
          const bundle = repo.bundlePath(event.body.data.bundle);
          verifyBundle(readFileSync(bundle), oid, []);
          git(['bundle', 'unbundle', bundle], gitOptions);
        }
        if (options.checkConnectivity) respond('connectivity-ok');
      } else {
        for (const request of batch) {
          const [source, dest] = request.slice(5).split(':');
          try {
            if (!source || !dest || source.startsWith('+')) throw new Error('Force pushes and deletions are unavailable');
            push(repo, source, dest, gitOptions, null, options.dryRun);
            if (!options.dryRun) process.stderr.write(`Saved ${dest} locally. Peers can retrieve it when this copy is served.\n`);
            respond(`ok ${dest}`);
          } catch (error) {
            respond(`error ${dest} ${error.message.replace(/[\r\n]/g, ' ')}`);
          }
        }
      }
      batch = [];
      respond();
    } else if (line === '') {
      return;
    } else {
      throw new Error(`Unexpected Git helper command ${line}`);
    }
  }
}
