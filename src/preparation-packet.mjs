import { CURRENT_EVALUATION_PACKET_PIN, isEvaluationPreparationPin, loadPreparationPacket,
  readPackagedPreparationPacket as readPackaged, readPreparationPacket } from '@keir/authoring/preparation-packet';

export { PACKET_PIN as DAYMARK_PACKET_PIN } from '@keir/authoring/preparation-packet';
export { loadPreparationPacket };
export const readPackagedPreparationPacket = () => readPackaged({ current: true });

export const readDaymarkPreparationPacket = async directory =>
  directory === undefined ? readPackagedPreparationPacket() : readPreparationPacket(directory, { current: true });

export async function loadPersonalReviewPacket() {
  const bytes = await readPackaged({ evaluation: true, current: true });
  if (!bytes) return null;
  const packet = await loadPreparationPacket(bytes, { current: true });
  return packet?.manifestDigest === CURRENT_EVALUATION_PACKET_PIN ? packet : null;
}

export const personalReviewPreparationMatches = source => isEvaluationPreparationPin(source?.preparation);
