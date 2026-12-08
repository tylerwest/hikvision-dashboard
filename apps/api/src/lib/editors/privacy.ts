import {
  asArray,
  asRecord,
  child,
  booleanValue,
  numberValue,
  type XmlRecord,
} from '../../isapi/xml.js';
import { ensureRecord, readPoints, readScale } from './shared.js';
import type { EditorDescriptor, PrivacyDraft, PrivacyEditorDocument } from './types.js';

export const privacyEditor: EditorDescriptor<PrivacyEditorDocument, PrivacyDraft> = {
  path: (channel) => `/ISAPI/ContentMgmt/InputProxy/channels/${channel}/video/privacyMask`,

  read(document, channel, hash) {
    const root = asRecord(asRecord(document).PrivacyMask);
    const list = asRecord(child(root, 'PrivacyMaskRegionList'));
    return {
      kind: 'privacy',
      channel,
      hash,
      enabled: booleanValue(child(root, 'enabled')) ?? false,
      scale: readScale(root),
      regions: asArray<XmlRecord>(list.PrivacyMaskRegion).map((region) => ({
        id: numberValue(child(region, 'id')) ?? 0,
        points: readPoints(child(region, 'RegionCoordinatesList'), 'RegionCoordinates'),
      })),
    };
  },

  apply(document, draft) {
    const root = ensureRecord(document, 'PrivacyMask');
    root.enabled = String(draft.enabled);
    const list = ensureRecord(root, 'PrivacyMaskRegionList');
    const template = asArray<XmlRecord>(list.PrivacyMaskRegion)[0];
    list.PrivacyMaskRegion = draft.regions.map((region, index) => ({
      ...(template ? { '@_version': template['@_version'] ?? '1.0' } : { '@_version': '1.0' }),
      id: String(region.id || index + 1),
      enabled: 'true',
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
