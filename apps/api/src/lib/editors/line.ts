import {
  asArray,
  asRecord,
  child,
  booleanValue,
  numberValue,
  textValue,
  type XmlRecord,
} from '../../isapi/xml.js';
import { ensureRecord, readPoints, readScale } from './shared.js';
import type { EditorDescriptor, LineDraft, LineEditorDocument, LineItemDocument } from './types.js';

export const lineEditor: EditorDescriptor<LineEditorDocument, LineDraft> = {
  path: (channel) => `/ISAPI/Smart/LineDetection/${channel}`,

  read(document, channel, hash) {
    const root = asRecord(asRecord(document).LineDetection);
    const list = asRecord(child(root, 'LineItemList'));
    return {
      kind: 'line',
      channel,
      hash,
      enabled: booleanValue(child(root, 'enabled')) ?? false,
      scale: readScale(root),
      items: asArray<XmlRecord>(list.LineItem).map((item) => ({
        id: numberValue(child(item, 'id')) ?? 0,
        enabled: booleanValue(child(item, 'enabled')) ?? false,
        sensitivityLevel: numberValue(child(item, 'sensitivityLevel')) ?? 50,
        direction: directionValue(textValue(child(item, 'directionSensitivity'))),
        points: readPoints(child(item, 'CoordinatesList'), 'Coordinates'),
      })),
    };
  },

  apply(document, draft) {
    const root = ensureRecord(document, 'LineDetection');
    root.enabled = String(draft.enabled);
    const list = ensureRecord(root, 'LineItemList');
    list.LineItem = draft.items.map((item, index) => ({
      '@_version': '1.0',
      id: String(item.id || index + 1),
      enabled: String(item.enabled),
      sensitivityLevel: String(item.sensitivityLevel),
      directionSensitivity: item.direction,
      CoordinatesList: {
        Coordinates: item.points.map((point) => ({
          positionX: String(point.x),
          positionY: String(point.y),
        })),
      },
    }));
    return document;
  },
};

function directionValue(value: string | undefined): LineItemDocument['direction'] {
  return value === 'left-right' || value === 'right-left' ? value : 'any';
}
