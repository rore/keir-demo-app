import { execFileSync } from 'node:child_process';
import { digest } from '../src/extension-catalog.mjs';
import { DAYMARK_PACKET_PIN } from '../src/preparation-packet.mjs';

// Find the exact packet even when Core has published a newer edition.
const manifest = 'docs/agents/keir-authoring-skill-v3.json';
const git = (...args) => execFileSync('git', ['-C', process.argv[2], ...args]);
const revisions = git('log', '--diff-filter=AM', '--format=%H', 'HEAD', '--', manifest).toString().split('\n');
const revision = revisions.find(id => id && digest(git('show', `${id}:${manifest}`)) === DAYMARK_PACKET_PIN);
if (!revision) throw new Error('The Core checkout does not contain the authoring packet pinned by Daymark.');
console.log(revision);
