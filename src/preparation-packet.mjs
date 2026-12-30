import { CONFIGURED_REVIEW_PACKET_PIN, PACKET_PIN, REVIEW_TEXT_PACKET_PIN, SETTINGS_PACKET_PIN, SHARED_PACKET_PIN, loadPreparationPacket,
  readPackagedPreparationPacket as readPackaged, readPreparationPacket, isCollectionPreparationPin, isEvaluationPreparationPin,
  isSettingsPreparationPin, isSharedPreparationPin, preparationPinForView } from '@keir/authoring/preparation-packet';

export { PACKET_PIN as DAYMARK_PACKET_PIN, SHARED_PACKET_PIN } from '@keir/authoring/preparation-packet';
export { loadPreparationPacket };
export const readPackagedPreparationPacket = (options = { current: true }) => readPackaged(options);
const sharedOptions = { settings: true, shared: true };

export const readDaymarkPreparationPacket = async directory =>
  directory === undefined ? readPackaged(sharedOptions) : readPreparationPacket(directory, sharedOptions);

export const loadDaymarkPreparationPacket = bytes => bytes && loadPreparationPacket(bytes,
  bytes.manifestDigest === PACKET_PIN ? sharedOptions : { current: true });

export const loadPersonalReviewPacket = async () => {
  const options = { ...sharedOptions, collection: 'v12' };
  return loadPreparationPacket(await readPackaged(options) ?? {}, options);
};

export const proposalPreparationMatches = (packet, source) =>
  source.preparation === preparationPinForView(packet, source.view, source.params !== undefined,
    source.programs.some(({ source }) => JSON.parse(source).language === 'keir/5'));

export const personalReviewPreparationMatches = (source, configured, ranked = false) =>
  ranked || source?.preparation === REVIEW_TEXT_PACKET_PIN
    ? ranked && configured && !!source.view?.collection && source.preparation === REVIEW_TEXT_PACKET_PIN
    : source?.view?.collection
    ? configured && isCollectionPreparationPin(source.preparation)
    : isSharedPreparationPin(source?.preparation)
      || (configured ? source?.preparation === CONFIGURED_REVIEW_PACKET_PIN || isSettingsPreparationPin(source?.preparation)
        : isEvaluationPreparationPin(source?.preparation));

export const currentReviewSettings = source => source.preparation === SHARED_PACKET_PIN || isCollectionPreparationPin(source.preparation);
export const canForkReviewSettings = source => currentReviewSettings(source) || source.preparation === SETTINGS_PACKET_PIN;
