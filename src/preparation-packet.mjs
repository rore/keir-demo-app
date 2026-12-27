import { readPackagedPreparationPacket, readPreparationPacket } from '@keir/authoring/preparation-packet';

export { PACKET_PIN as DAYMARK_PACKET_PIN, loadPreparationPacket, readPackagedPreparationPacket }
  from '@keir/authoring/preparation-packet';

export const readDaymarkPreparationPacket = async directory =>
  directory === undefined ? readPackagedPreparationPacket() : readPreparationPacket(directory);
