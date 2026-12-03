import { createBundle, verifyBundle } from './git.mjs';
import { actorId, hash } from './model.mjs';

export const MAIN = 'refs/heads/main';

export function topicRef(actor, topic) {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(topic)) throw new Error('Use a lowercase topic name');
  return `refs/heads/people/${actorId(actor)}/${topic}`;
}

export function push(repo, source, ref, options = {}, merge = null, dryRun = false) {
  const { actor } = repo.identity();
  if (ref === MAIN ? actor !== repo.config.owner : !ref.startsWith(`refs/heads/people/${actorId(actor)}/`)) {
    throw new Error('Only the maintainer can push main; contributors push to their own topic branches');
  }
  const { oid, bytes } = createBundle(source, options);
  const previous = repo.refTip(repo.events(), ref);
  if (previous?.body.data.oid === oid && merge === null) return previous.id;
  const data = (events) => ({ ref, oid, bundle: hash(bytes), previous: repo.refTip(events, ref)?.id ?? null, merge });
  if (dryRun) {
    const events = repo.events();
    const ancestors = repo.validate({ body: { actor, type: 'ref', data: data(events) } }, events);
    verifyBundle(bytes, oid, ancestors);
    return null;
  }
  return repo.publish('ref', data, bytes);
}

export function propose(repo, topic, title) {
  return repo.publish('proposal', (events, actor) => {
    const update = repo.refTip(events, topicRef(actor, topic));
    if (!update) throw new Error('Push the topic branch before opening a pull request');
    return { previous: null, root: null, title, update: update.id };
  });
}

export function revise(repo, root, title) {
  return repo.publish('proposal', (events) => {
    const revisions = repo.proposalTips(events, root);
    if (revisions.length !== 1) throw new Error('Expected a pull request with one current revision');
    const previous = revisions[0];
    const branch = events.get(previous.body.data.update).body.data.ref;
    const update = repo.refTip(events, branch);
    return { previous: previous.id, root, title, update: update.id };
  });
}

export function addComment(repo, { revision, text, path = null, line = null, reply = null }) {
  return repo.publish('comment', () => ({ revision, text, path, line, reply }));
}

export function replyTo(repo, reply, text) {
  return repo.publish('comment', (events) => {
    const parent = events.get(reply);
    if (parent?.body.type !== 'comment') throw new Error('Comment not found');
    const { revision, path, line } = parent.body.data;
    return { revision, path, line, reply, text };
  });
}

export function review(repo, root, events = repo.events()) {
  const merged = new Map();
  for (const tip of repo.refTips(events, MAIN)) {
    for (let update = tip; update; update = events.get(update.body.data.previous)) {
      const revision = update.body.data.merge;
      if (!revision) continue;
      if (!merged.has(revision)) merged.set(revision, new Set());
      merged.get(revision).add(update.body.data.oid);
    }
  }
  const comments = new Map();
  for (const event of events.values()) {
    if (event.body.type !== 'comment') continue;
    const { revision } = event.body.data;
    if (!comments.has(revision)) comments.set(revision, []);
    comments.get(revision).push({ id: event.id, author: actorId(event.body.actor), ...event.body.data });
  }
  return [...events.values()].filter(({ id, body }) => body.type === 'proposal' && (!root || (body.data.root || id) === root))
    .map(({ id, body }) => {
      const { data } = body;
      const update = events.get(data.update).body.data;
      return { id, pullRequest: data.root || id, previous: data.previous, title: data.title, branch: update.ref,
        commit: update.oid, mergedBy: [...(merged.get(id) || [])], comments: comments.get(id) || [] };
    });
}
