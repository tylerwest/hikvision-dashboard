import {
  asArray,
  asRecord,
  child,
  booleanValue,
  numberValue,
  type XmlRecord,
} from '../../isapi/xml.js';
import { ensureRecord, readPoints, readScale } from './shared.js';
import type { EditorDescriptor, FieldDraft, FieldEditorDocument } from './types.js';

export const fieldEditor: EditorDescriptor<FieldEditorDocument, FieldDraft> = {
  path: (channel) => `/ISAPI/Smart/FieldDetection/${channel}`,

  read(document, channel, hash) {
    const root = asRecord(asRecord(document).FieldDetection);
    const list = asRecord(child(root, 'FieldDetectionRegionList'));
    return {
      kind: 'field',
      channel,
      hash,
      enabled: booleanValue(child(root, 'enabled')) ?? false,
      scale: readScale(root),
      regions: asArray<XmlRecord>(list.FieldDetectionRegion).map((region) => ({
        id: numberValue(child(region, 'id')) ?? 0,
        sensitivityLevel: numberValue(child(region, 'sensitivityLevel')) ?? 50,
        timeThreshold: numberValue(child(region, 'timeThreshold')) ?? 0,
        objectOccupation: numberValue(child(region, 'objectOccupation')) ?? 1,
        points: readPoints(child(region, 'RegionCoordinatesList'), 'RegionCoordinates'),
      })),
    };
  },

  apply(document, draft) {
    const root = ensureRecord(document, 'FieldDetection');
    root.enabled = String(draft.enabled);
    const list = ensureRecord(root, 'FieldDetectionRegionList');
    list.FieldDetectionRegion = draft.regions.map((region, index) => ({
      '@_version': '1.0',
      id: String(region.id || index + 1),
      sensitivityLevel: String(region.sensitivityLevel),
      timeThreshold: String(region.timeThreshold),
      objectOccupation: String(region.objectOccupation),
      RegionCoordinatesList: {
        RegionCoordinates: region.points.map((point) => ({
          positionX: String(point.x),
          positionY: String(point.y),
        })),
      },
    }));
    return document;
  },
};
