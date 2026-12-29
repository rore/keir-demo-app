import { PACKET_PIN, SETTINGS_PACKET_PIN, SHARED_PACKET_PIN, loadPreparationPacket, readPackagedPreparationPacket as readPackaged,
  readPreparationPacket, isEvaluationPreparationPin, isSettingsPreparationPin, isSharedPreparationPin } from '@keir/authoring/preparation-packet';

export { PACKET_PIN as DAYMARK_PACKET_PIN, SHARED_PACKET_PIN } from '@keir/authoring/preparation-packet';
export { loadPreparationPacket };
export const readPackagedPreparationPacket = (options = { current: true }) => readPackaged(options);
const sharedOptions = { settings: true, shared: true };

export const readDaymarkPreparationPacket = async directory =>
  directory === undefined ? readPackaged(sharedOptions) : readPreparationPacket(directory, sharedOptions);

export const loadDaymarkPreparationPacket = bytes => bytes && loadPreparationPacket(bytes,
  bytes.manifestDigest === PACKET_PIN ? sharedOptions : { current: true });

export const loadPersonalReviewPacket = async () => loadDaymarkPreparationPacket(await readPackaged(sharedOptions));

export const personalReviewPreparationMatches = (source, configured) =>
  isSharedPreparationPin(source?.preparation)
  || (configured ? isSettingsPreparationPin(source?.preparation) : isEvaluationPreparationPin(source?.preparation));

export const currentReviewSettings = source => source.preparation === SHARED_PACKET_PIN;
export const canForkReviewSettings = source => currentReviewSettings(source) || source.preparation === SETTINGS_PACKET_PIN;
