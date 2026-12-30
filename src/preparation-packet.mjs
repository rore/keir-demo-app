import { COLLECTION_PACKET_PIN, PACKET_PIN, SETTINGS_PACKET_PIN, SHARED_PACKET_PIN, loadPreparationPacket, readPackagedPreparationPacket as readPackaged,
  readPreparationPacket, isEvaluationPreparationPin, isSettingsPreparationPin, isSharedPreparationPin } from '@keir/authoring/preparation-packet';

export { PACKET_PIN as DAYMARK_PACKET_PIN, SHARED_PACKET_PIN } from '@keir/authoring/preparation-packet';
export { loadPreparationPacket };
export const readPackagedPreparationPacket = (options = { current: true }) => readPackaged(options);
const sharedOptions = { settings: true, shared: true };

export const readDaymarkPreparationPacket = async directory =>
  directory === undefined ? readPackaged(sharedOptions) : readPreparationPacket(directory, sharedOptions);

export const loadDaymarkPreparationPacket = bytes => bytes && loadPreparationPacket(bytes,
  bytes.manifestDigest === PACKET_PIN ? sharedOptions : { current: true });

export const loadPersonalReviewPacket = async () => loadPreparationPacket(
  await readPackaged({ ...sharedOptions, collection: true }) ?? {}, { ...sharedOptions, collection: true });

export const proposalPreparationMatches = (packet, source) => source.preparation ===
  (packet.manifestDigest === COLLECTION_PACKET_PIN && !source.view?.collection ? SHARED_PACKET_PIN : packet.manifestDigest);

export const personalReviewPreparationMatches = (source, configured) =>
  source?.view?.collection
    ? configured && source.preparation === COLLECTION_PACKET_PIN
    : isSharedPreparationPin(source?.preparation)
      || (configured ? isSettingsPreparationPin(source?.preparation) : isEvaluationPreparationPin(source?.preparation));

export const currentReviewSettings = source => [SHARED_PACKET_PIN, COLLECTION_PACKET_PIN].includes(source.preparation);
export const canForkReviewSettings = source => currentReviewSettings(source) || source.preparation === SETTINGS_PACKET_PIN;
