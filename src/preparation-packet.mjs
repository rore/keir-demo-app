import { EVALUATION_PACKET_PIN, loadPreparationPacket, readPackagedPreparationPacket,
  readPreparationPacket, supportsEvaluation } from '@keir/authoring/preparation-packet';

export { PACKET_PIN as DAYMARK_PACKET_PIN, loadPreparationPacket, readPackagedPreparationPacket }
  from '@keir/authoring/preparation-packet';

export const readDaymarkPreparationPacket = async directory =>
  directory === undefined ? readPackagedPreparationPacket() : readPreparationPacket(directory);

export async function loadPersonalReviewPacket() {
  const bytes = await readPackagedPreparationPacket({ evaluation: true });
  if (!bytes) return null;
  const packet = await loadPreparationPacket(bytes);
  return supportsEvaluation(packet) && packet.manifestDigest === EVALUATION_PACKET_PIN ? packet : null;
}

export const personalReviewPreparationMatches = source => source?.preparation === EVALUATION_PACKET_PIN;
