#!/usr/bin/env node
import { once } from 'node:events';
import { git } from './src/git.mjs';
import { decodeInvite, Repository } from './src/model.mjs';
import { serve, sync } from './src/network.mjs';
import { MAIN, addComment, propose, push, replyTo, review, revise, topicRef } from './src/workflow.mjs';

const usage = `BaGIT 0.2

  ui [port]                                 Start the loopback workspace (default 8788)
  daemon start [port]                       Start the background workspace and seeding service
  daemon status | url | stop                Inspect or stop the background service
  daemon pause | resume                     Pause or resume background seeding
  daemon seed <repo> | unseed <repo>          Change which repositories are served
  daemon tor <tor-path> [socks] [seed-port]   Run an installed Tor binary under BaGIT
  init [name]                               Create a repository identity
  share <repo> [onion ...]                   Print a share code with peer hints
  join <share-code>                         Enroll a repository locally
  clone <share-code> <directory>            Clone without a working-tree checkout
  fetch [remote]                            Fetch using only the BaGIT Git transport
  serve <port> <repo> [repo ...]             Serve selected repositories to a local Tor daemon
  sync <repo> [onion ...]                    Pull and verify events and snapshots
  topic-ref <repo> <topic>                   Print your writable topic branch name
  status <repo>                             Show local branch tips and conflicts as JSON
  push <repo> [source] [destination]        Save a ref update locally (defaults to HEAD and main)
  propose <repo> <topic> <title>             Open a pull request for your published topic
  revise <repo> <pull-request> <title>       Publish a revision from the same topic branch
  comment <repo> <revision> <text> [path line [reply-id]]
  reply <repo> <comment-id> <text>           Reply in the same review thread
  review <repo> [pull-request]               Show revisions, comments, and merge commits as JSON
  merge <repo> <revision> [source]           Publish a commit that already merges the revision

  BAGIT_HOME       Local state directory (default ~/.bagit)
  BAGIT_SOCKS_PORT Loopback Tor SOCKS5 port (default 9050)`;

function argumentsFor(args, minimum, maximum = minimum) {
  if (args.length < minimum || args.length > maximum) throw new Error('Incorrect arguments. Run node bagit.mjs help.');
}

async function run([command, ...args]) {
  if (!command || ['help', '-h', '--help'].includes(command)) { console.log(usage); return; }
  if (command === 'daemon') {
    const { daemonAction, ensureDaemon, readDaemon, runDaemon, stopDaemon } = await import('./src/daemon.mjs');
    const [verb, ...params] = args;
    if (verb === 'run' || verb === 'start') {
      argumentsFor(params, 0, 1);
      const port = Number(params[0] ?? 0);
      if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('Invalid daemon port');
      if (verb === 'run') await runDaemon(port);
      else console.log((await ensureDaemon(port)).origin);
      return;
    }
    const service = await readDaemon();
    if (!service) throw new Error('BaGIT daemon is stopped. Run bagit daemon start.');
    if (verb === 'url') { argumentsFor(params, 0); console.log(service.origin); }
    else if (verb === 'status') {
      argumentsFor(params, 0);
      const { token, ...status } = service;
      console.log(JSON.stringify(status, null, 2));
    } else if (verb === 'stop') { argumentsFor(params, 0); await stopDaemon(service); console.log('BaGIT daemon stopped'); }
    else if (verb === 'pause' || verb === 'resume') {
      argumentsFor(params, 0);
      console.log(JSON.stringify(await daemonAction(service, 'desktop-pause', { paused: verb === 'pause' })));
    } else if (verb === 'seed' || verb === 'unseed') {
      argumentsFor(params, 1);
      console.log(JSON.stringify(await daemonAction(service, 'serve', { repo: params[0], enable: verb === 'seed' })));
    } else if (verb === 'tor') {
      argumentsFor(params, 1, 3);
      const settings = { torMode: 'managed', torExecutable: params[0], socksPort: Number(params[1] ?? service.socksPort),
        seedPort: Number(params[2] ?? service.seedPort) };
      const updated = await daemonAction(service, 'desktop-settings', { settings });
      console.log(JSON.stringify(updated.tor));
    } else throw new Error('Unknown daemon command. Run bagit help.');
    return;
  }
  if (command === 'ui') {
    argumentsFor(args, 0, 1);
    const { createWorkspace } = await import('./src/workspace.mjs');
    const app = createWorkspace({ port: args[0] ?? 8788 });
    await once(app, 'listening');
    console.log(`BaGIT workspace http://127.0.0.1:${app.address().port}`);
    return;
  }
  if (command === 'init') {
    argumentsFor(args, 0, 1);
    const repo = Repository.create();
    if (args.length) repo.setLocalName(args[0]);
    console.log(repo.id);
    return;
  }
  if (command === 'join') {
    argumentsFor(args, 1);
    const { config } = decodeInvite(args[0]);
    console.log(Repository.enroll(config).id);
    return;
  }
  if (command === 'clone') {
    argumentsFor(args, 2);
    decodeInvite(args[0]);
    git(['clone', '--no-checkout', '--', `bagit::${args[0]}`, args[1]], { bagitRemote: true });
    return;
  }
  if (command === 'fetch') {
    argumentsFor(args, 0, 1);
    git(['fetch', '--no-recurse-submodules', '--', args[0] ?? 'origin'], { bagitRemote: true });
    return;
  }
  if (command === 'serve') {
    argumentsFor(args, 2, Infinity);
    const server = serve(args[0], args.slice(1));
    await once(server, 'listening');
    console.log(`Serving on 127.0.0.1:${server.address().port}`);
    return;
  }
  argumentsFor(args, 1, Infinity);
  const repo = new Repository(args[0]);
  const params = args.slice(1);
  switch (command) {
    case 'share':
      console.log(repo.invite(params.length ? params : repo.config.peers));
      break;
    case 'sync': {
      const peers = params.length ? params : repo.config.peers;
      if (!peers.length) throw new Error('Supply an onion peer or join with a share code containing peer hints');
      let reached = 0;
      for (const peer of new Set(peers)) {
        try { console.log(`${peer}  ${await sync(repo, peer)} new events`); reached += 1; }
        catch (error) { console.error(`${peer}  ${error.message}`); }
      }
      if (!reached) throw new Error('No onion peers could synchronize');
      break;
    }
    case 'topic-ref':
      argumentsFor(params, 1);
      console.log(topicRef(repo.identity().actor, params[0]));
      break;
    case 'status': {
      argumentsFor(params, 0);
      const events = repo.events();
      const refs = [...repo.refs(events)].map(([ref, tips]) => ({ ref, conflict: tips.length > 1,
        tips: tips.map(({ id, body }) => ({ id, commit: body.data.oid })) }));
      console.log(JSON.stringify({ repository: repo.id, events: events.size, refs }, null, 2));
      break;
    }
    case 'push':
      argumentsFor(params, 0, 2);
      console.log(push(repo, params[0] ?? 'HEAD', params[1] ?? MAIN));
      break;
    case 'propose':
      argumentsFor(params, 2);
      console.log(propose(repo, ...params));
      break;
    case 'revise':
      argumentsFor(params, 2);
      console.log(revise(repo, ...params));
      break;
    case 'comment': {
      if (![2, 4, 5].includes(params.length)) throw new Error('Supply a revision and text, optionally a path and line');
      const [revision, text, path = null, line, reply = null] = params;
      console.log(addComment(repo, { revision, text, path, line: path === null ? null : Number(line), reply }));
      break;
    }
    case 'reply': {
      argumentsFor(params, 2);
      const [reply, text] = params;
      console.log(replyTo(repo, reply, text));
      break;
    }
    case 'review':
      argumentsFor(params, 0, 1);
      console.log(JSON.stringify(review(repo, params[0]), null, 2));
      break;
    case 'merge':
      argumentsFor(params, 1, 2);
      console.log(push(repo, params[1] ?? 'HEAD', MAIN, {}, params[0]));
      break;
    default:
      throw new Error('Unknown command. Run node bagit.mjs help.');
  }
}

run(process.argv.slice(2)).catch((error) => {
  console.error(`bagit: ${error.message}`);
  process.exitCode = 1;
});
