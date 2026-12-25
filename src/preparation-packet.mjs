import { digest, json } from './extension-catalog.mjs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

export const DAYMARK_PACKET_PIN = 'sha256:6054974140d4ec56be8fa55450d7ccfd753f0b3e4cf364490ea3459f9db35422';
const profile = { language: 'keir/3', model: 'keir-dcm/4', producer: 'keir-compiler-java/0.5.0', bundle: 'keir-mini-app/1' };
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const matches = (bytes, pin) => bytes instanceof Uint8Array && bytes.length > 0 && bytes.length <= 65536
  && bytes.length === pin?.bytes && digest(bytes) === `sha256:${pin.sha256}`;

export async function readDaymarkPreparationPacket(directory) {
  if (!directory) return null;
  const read = async (path, limit = 65536) => {
    const file = await open(join(directory, path), 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > limit) throw new Error('Invalid packet file');
      const bytes = Buffer.alloc(limit + 1);
      let size = 0;
      while (size < bytes.length) {
        const { bytesRead } = await file.read(bytes, size, bytes.length - size, null);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size > limit) throw new Error('Invalid packet file');
      return bytes.subarray(0, size);
    } finally { await file.close(); }
  };
  try {
    const [manifestBytes, skillBytes, referenceBytes, toolBytes, semanticsBytes, reviewBytes] = await Promise.all([
      read('docs/agents/keir-authoring-skill-v3.json', 4096), read('docs/agents/keir-authoring-skill-v3.md'),
      read('docs/specs/language.md'), read('authoring/prepare-candidate-v3.mjs'),
      read('authoring/host-semantics.mjs'), read('authoring/review.mjs'),
    ]);
    return { manifestBytes, skillBytes, referenceBytes, toolBytes, semanticsBytes, reviewBytes, manifestDigest: DAYMARK_PACKET_PIN };
  } catch { return null; }
}

// The trusted manifest digest is selected by the host, outside the packet.
export async function loadPreparationPacket({ manifestBytes, manifestDigest, skillBytes, referenceBytes, toolBytes, semanticsBytes, reviewBytes }) {
  try {
    if (!(manifestBytes instanceof Uint8Array) || manifestBytes.length > 4096 || digest(manifestBytes) !== manifestDigest) return null;
    const manifest = JSON.parse(utf8.decode(manifestBytes));
    if (manifest.edition !== 3 || manifest.protocol !== 'keir-authoring-preparation/1' || json(manifest.profile) !== json(profile)
        || !matches(skillBytes, manifest) || !matches(referenceBytes, manifest.reference) || !matches(toolBytes, manifest.tools)
        || !matches(semanticsBytes, manifest.semantics) || !matches(reviewBytes, manifest.review)) return null;
    const instructions = `${utf8.decode(skillBytes)}\n\n${utf8.decode(referenceBytes)}`;
    const load = bytes => import(`data:text/javascript;base64,${Buffer.from(bytes).toString('base64')}`);
    const { correctsOnly, replacesOnly, prepareCandidateTool, readCandidate } = await load(toolBytes);
    const { readHostSemantics, undescribedUse } = await load(semanticsBytes);
    const { alteredPrograms, changedExamples, reviewPrograms, verifyExamples } = await load(reviewBytes);
    if (typeof readCandidate !== 'function' || typeof correctsOnly !== 'function' || prepareCandidateTool?.(null)?.name !== 'prepare_candidate'
        || typeof readHostSemantics !== 'function' || typeof undescribedUse !== 'function'
        || typeof alteredPrograms !== 'function' || typeof changedExamples !== 'function' || typeof replacesOnly !== 'function' || typeof reviewPrograms !== 'function' || typeof verifyExamples !== 'function') return null;
    return { instructions, correctsOnly, replacesOnly, changedExamples, prepareCandidateTool, readCandidate, readHostSemantics, undescribedUse, reviewPrograms, alteredPrograms, verifyExamples, manifestDigest };
  } catch { return null; }
}
